/* =========================================================================
   db.js — слой локального хранения MindForge (IndexedDB)
   -------------------------------------------------------------------------
   Структура базы «mindforge-db» (version 3):
     • keys           — глобальный пул профилей AI-шлюзов и GitHub-токенов
                        (1 ключ используется для множества проектов). Внутри:
                        шаблон площадки, Base URL, API-ключ, GitHub-токен,
                        настройки 5 ролей (theorist, technician, doctor,
                        direct, router — модель, индивидуальный URL/ключ и
                        «Образ мышления»), 4 тарифа и параметры Пульта ИИ.
     • projects       — профили репозиториев + Паспорт проекта + раздельный
                        учёт расходов по 4 ролям и общий счётчик.
     • sessions       — независимые ветки чатов по 4 комнатам + черновики
                        обрывов стриминга.
     • offline_queue   — офлайн-очередь сообщений (отправка после восстановления
                        соединения).
     • checkpoints    — ТРЁХУРОВНЕВЫЙ КОЛЬЦЕВОЙ БУФЕР (строго фиксированного
                        размера, без захламления памяти):
                        - kind='rolling' — кольцо из 10 рабочих точек
                          (при 11-й самая старая удаляется автоматически);
                        - kind='pinned'  — до 3 «Золотых вех ⭐», которые
                          автоочистка не трогает.
     • crash_slots    — аварийный «горячий слот» (1 на проект): перезаписывается
                        на лету при стриминге и перед пушем; переживает вылет.
     • receipts       — журнал последних 25 чеков запросов проекта.
   ========================================================================= */

export const DB_NAME = 'mindforge-db';
export const DB_VERSION = 3;

export const STORES = Object.freeze({
  KEYS: 'keys',
  PROJECTS: 'projects',
  SESSIONS: 'sessions',
  OFFLINE_QUEUE: 'offline_queue',
  CHECKPOINTS: 'checkpoints',
  CRASH_SLOTS: 'crash_slots',
  RECEIPTS: 'receipts'
});

/** 4 изолированные комнаты чата. */
export const ROOM_IDS = Object.freeze(['theorist', 'technician', 'doctor', 'direct']);

/** 5 ролей Умов (4 комнаты + роутер). */
export const ROLE_IDS = Object.freeze(['theorist', 'technician', 'doctor', 'direct', 'router']);

/** 4 кастомных тарифа. */
export const TARIFF_IDS = Object.freeze(['econom', 'expert', 'pro', 'master']);

/** Размер кольца рабочих точек на проект. */
export const MAX_ROLLING_CHECKPOINTS = 10;

/** Максимум «золотых вех» ⭐ на проект. */
export const MAX_PINNED_MILESTONES = 3;

/** Журнал чеков: сколько последних запросов хранить на проект. */
export const MAX_RECEIPTS_PER_PROJECT = 25;

const ACTIVE_KEY_STORAGE = 'mindforge.activeKeyId';
const STORAGE_PREFIX = 'mindforge.';
const ACTIVE_SESSION_PREFIX = 'mindforge.activeSession.';

const SESSION_TITLES = Object.freeze({
  theorist: 'Идеи и ТЗ',
  technician: 'Код и коммиты',
  doctor: 'Диагностика ошибок',
  direct: 'Свободный чат'
});

const DEFAULT_TARIFFS = Object.freeze({
  econom: { label: 'Эконом', modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 },
  expert: { label: 'Знаток', modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 },
  pro: { label: 'Профи', modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 },
  master: { label: 'Мастер', modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 }
});

const DEFAULT_PANEL_PARAMS = Object.freeze({
  temperature: 0.7,
  maxTokens: 4096,
  topP: 1,
  frequencyPenalty: 0,
  presencePenalty: 0,
  seed: null,
  contextWindow: 128000,
  overloadThreshold: 0.85,
  systemPrefix: '',
  stream: true
});

let dbPromise = null;

/* =========================================================================
   1. Базовые утилиты
   ========================================================================= */

function nowIso() {
  return new Date().toISOString();
}

function deepClone(value) {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      /* falls through */
    }
  }
  return JSON.parse(JSON.stringify(value));
}

/**
 * Слияние с приоритетом ЦЕЛЕВЫХ значений: значения target побеждают,
 * а отсутствующие ключи заполняются из defaults (без перезаписи введённых
 * пользователем значений).
 */
function mergeDefaults(target, defaults) {
  const result = { ...(defaults || {}) };
  if (!target || typeof target !== 'object') return result;
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined) continue;
    const defaultValue = defaults ? defaults[key] : undefined;
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      defaultValue &&
      typeof defaultValue === 'object' &&
      !Array.isArray(defaultValue)
    ) {
      result[key] = mergeDefaults(value, defaultValue);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function round6(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6;
}

/** Генератор устойчивых уникальных идентификаторов. */
export function createId(prefix = 'id') {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

/* =========================================================================
   2. Открытие IndexedDB и generic-хелперы
   ========================================================================= */

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(new Error('IndexedDB недоступна: ' + (error && error.message ? error.message : error)));
      return;
    }

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(STORES.KEYS)) {
        const keys = db.createObjectStore(STORES.KEYS, { keyPath: 'id' });
        keys.createIndex('by_name', 'name', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.PROJECTS)) {
        const projects = db.createObjectStore(STORES.PROJECTS, { keyPath: 'id' });
        projects.createIndex('by_name', 'name', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SESSIONS)) {
        const sessions = db.createObjectStore(STORES.SESSIONS, { keyPath: 'id' });
        sessions.createIndex('by_project', 'projectId', { unique: false });
        sessions.createIndex('by_project_room', ['projectId', 'room'], { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.OFFLINE_QUEUE)) {
        const queue = db.createObjectStore(STORES.OFFLINE_QUEUE, { keyPath: 'id' });
        queue.createIndex('by_project', 'projectId', { unique: false });
        queue.createIndex('by_project_room', ['projectId', 'room'], { unique: false });
        queue.createIndex('by_project_created', ['projectId', 'createdAt'], { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.CHECKPOINTS)) {
        const checkpoints = db.createObjectStore(STORES.CHECKPOINTS, { keyPath: 'id' });
        checkpoints.createIndex('by_project', 'projectId', { unique: false });
        checkpoints.createIndex('by_project_kind', ['projectId', 'kind'], { unique: false });
        checkpoints.createIndex('by_project_created', ['projectId', 'createdAt'], { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.CRASH_SLOTS)) {
        db.createObjectStore(STORES.CRASH_SLOTS, { keyPath: 'projectId' });
      }

      if (!db.objectStoreNames.contains(STORES.RECEIPTS)) {
        const receipts = db.createObjectStore(STORES.RECEIPTS, { keyPath: 'id' });
        receipts.createIndex('by_project', 'projectId', { unique: false });
        receipts.createIndex('by_project_created', ['projectId', 'createdAt'], { unique: false });
      }

      /* Миграция со схемы v1: старые snapshots переносятся в кольцо
         rolling-чекпоинтов, старое хранилище очищается и удаляется,
         чтобы память телефона не дублировалась. */
      if (db.objectStoreNames.contains('snapshots')) {
        const tx = request.transaction;
        const oldStore = tx.objectStore('snapshots');
        const newStore = tx.objectStore(STORES.CHECKPOINTS);

        const copyRequest = oldStore.getAll();
        copyRequest.onsuccess = () => {
          const records = copyRequest.result || [];
          for (const snapshot of records) {
            const files = normalizeFiles(snapshot.files || []);
            newStore.put({
              id: snapshot.id || createId('cp'),
              projectId: snapshot.projectId,
              kind: 'rolling',
              label: snapshot.label || 'Рабочая точка (перенесена)',
              files,
              fileCount: files.length,
              bytes: files.reduce((sum, file) => sum + file.content.length, 0),
              createdAt: snapshot.createdAt || nowIso(),
              pinnedAt: null
            });
          }

          oldStore.clear();
          try {
            db.deleteObjectStore('snapshots');
          } catch {
            /* хранилище остаётся пустым — не критично */
          }
        };
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Не удалось открыть IndexedDB'));
    request.onblocked = () => reject(new Error('IndexedDB заблокирована другой вкладкой'));
  }).catch((error) => {
    dbPromise = null;
    throw error;
  });
  return dbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Ошибка запроса IndexedDB'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Ошибка транзакции IndexedDB'));
    tx.onabort = () => reject(tx.error || new Error('Транзакция IndexedDB прервана'));
  });
}

async function getAllFrom(storeName, indexName = null, query = undefined) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const source = indexName ? store.index(indexName) : store;
  return requestToPromise(source.getAll(query));
}

async function getRecord(storeName, id) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readonly');
  return requestToPromise(tx.objectStore(storeName).get(id));
}

async function putRecord(storeName, record) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(record);
  await transactionDone(tx);
  return record;
}

async function deleteRecord(storeName, id) {
  const db = await openDB();
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(id);
  await transactionDone(tx);
}

/* =========================================================================
   3. Хранилище KEYS — глобальный пул профилей шлюзов и токенов
   ========================================================================= */

function mergeRoleMap(existing, patch) {
  const result = {};
  for (const role of ROLE_IDS) {
    const existingRole = existing && existing[role] ? existing[role] : {};
    const patchRole = patch && patch[role] ? patch[role] : {};
    result[role] = {
      modelId: patchRole.modelId !== undefined ? patchRole.modelId : existingRole.modelId || '',
      baseUrl: patchRole.baseUrl !== undefined ? patchRole.baseUrl : existingRole.baseUrl || '',
      apiKey: patchRole.apiKey !== undefined ? patchRole.apiKey : existingRole.apiKey || '',
      systemRole: patchRole.systemRole !== undefined ? patchRole.systemRole : existingRole.systemRole || ''
    };
  }
  return result;
}

function mergeTariffMap(existing, patch) {
  const result = {};
  for (const tariffId of TARIFF_IDS) {
    result[tariffId] = {
      ...DEFAULT_TARIFFS[tariffId],
      ...((existing && existing[tariffId]) || {}),
      ...((patch && patch[tariffId]) || {})
    };
  }
  return result;
}

function buildKeyProfile(input = {}) {
  const roles = {};
  for (const role of ROLE_IDS) {
    const source = input.roles && input.roles[role] ? input.roles[role] : {};
    roles[role] = {
      modelId: source.modelId || '',
      baseUrl: source.baseUrl || '',
      apiKey: source.apiKey || '',
      systemRole: source.systemRole || ''
    };
  }

  const tariffs = {};
  for (const tariffId of TARIFF_IDS) {
    tariffs[tariffId] = {
      ...DEFAULT_TARIFFS[tariffId],
      ...((input.tariffs && input.tariffs[tariffId]) || {})
    };
  }

  const panel = mergeDefaults(input.panel || {}, DEFAULT_PANEL_PARAMS);

  return {
    id: input.id || createId('key'),
    name: input.name || 'Новый профиль',
    preset: input.preset || 'custom',
    baseUrl: input.baseUrl || '',
    apiKey: input.apiKey || '',
    githubToken: input.githubToken || '',
    roles,
    tariffs,
    panel,
    createdAt: input.createdAt || nowIso(),
    updatedAt: nowIso()
  };
}

/** Список всех профилей ключей (сортировка по имени). */
export async function listKeyProfiles() {
  const keys = await getAllFrom(STORES.KEYS);
  return keys.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
}

/** Получить профиль ключа по id. */
export async function getKeyProfile(keyId) {
  return getRecord(STORES.KEYS, keyId);
}

/** Создать или перезаписать профиль ключа (нормализует и дополняет умолчаниями). */
export async function saveKeyProfile(profile = {}) {
  const normalized = buildKeyProfile(profile);
  await putRecord(STORES.KEYS, normalized);
  return normalized;
}

/**
 * Частичное обновление профиля ключа.
 * ВНИМАНИЕ: значения, уже введённые пользователем, не затираются —
 * обновляются только явно переданные поля (roles/tariffs/panel merge поштучно).
 */
export async function updateKeyProfile(keyId, patch = {}) {
  const existing = await getKeyProfile(keyId);
  if (!existing) {
    throw new Error(`Профиль ключа «${keyId}» не найден`);
  }

  const merged = {
    ...existing,
    ...patch,
    id: existing.id,
    roles: mergeRoleMap(existing.roles, patch.roles),
    tariffs: mergeTariffMap(existing.tariffs, patch.tariffs),
    panel: { ...existing.panel, ...(patch.panel || {}) },
    updatedAt: nowIso()
  };

  await putRecord(STORES.KEYS, merged);
  return merged;
}

/** Удалить профиль ключа (и сбросить активный, если он был активным). */
export async function deleteKeyProfile(keyId) {
  await deleteRecord(STORES.KEYS, keyId);
  if (getActiveKeyId() === keyId) {
    setActiveKeyId(null);
  }
}

/** id активного профиля ключей. */
export function getActiveKeyId() {
  try {
    return localStorage.getItem(ACTIVE_KEY_STORAGE) || null;
  } catch {
    return null;
  }
}

/** Установить активный профиль ключей (null — сбросить). */
export function setActiveKeyId(keyId) {
  try {
    if (keyId) {
      localStorage.setItem(ACTIVE_KEY_STORAGE, String(keyId));
    } else {
      localStorage.removeItem(ACTIVE_KEY_STORAGE);
    }
  } catch {
    /* приватный режим — игнорируем */
  }
}

/** Конфигурация отдельной роли Ума (modelId, baseUrl, apiKey, systemRole). */
export async function getRoleConfig(keyId, role) {
  const profile = await getKeyProfile(keyId);
  if (!profile) return null;
  return {
    modelId: '',
    baseUrl: '',
    apiKey: '',
    systemRole: '',
    ...((profile.roles && profile.roles[role]) || {})
  };
}

/** Сохранить настройки отдельной роли (частичное слияние). */
export async function setRoleConfig(keyId, role, config = {}) {
  if (!ROLE_IDS.includes(role)) {
    throw new Error(`Неизвестная роль: ${role}`);
  }
  const patch = { roles: { [role]: { ...config } } };
  return updateKeyProfile(keyId, patch);
}

/** Получить все 4 тарифа профиля. */
export async function getTariffs(keyId) {
  const profile = await getKeyProfile(keyId);
  if (!profile) return null;
  return deepClone(profile.tariffs);
}

/** Сохранить один тариф (частичное слияние). */
export async function saveTariff(keyId, tariffId, patch = {}) {
  if (!TARIFF_IDS.includes(tariffId)) {
    throw new Error(`Неизвестный тариф: ${tariffId}`);
  }
  const patchData = { tariffs: { [tariffId]: { ...patch } } };
  return updateKeyProfile(keyId, patchData);
}

/** Параметры Пульта ИИ. */
export async function getPanelParams(keyId) {
  const profile = await getKeyProfile(keyId);
  if (!profile) return null;
  return deepClone(profile.panel);
}

/** Явное сохранение параметров Пульта ИИ (переданные ключи перезаписываются). */
export async function savePanelParams(keyId, patch = {}) {
  return updateKeyProfile(keyId, { panel: { ...patch } });
}

/**
 * Применить умолчания Пульта ИИ, НЕ перезаписывая уже введённые пользователем
 * значения: заполняются только отсутствующие ключи.
 */
export async function applyPanelDefaults(keyId, defaults = {}) {
  const profile = await getKeyProfile(keyId);
  if (!profile) {
    throw new Error(`Профиль ключа «${keyId}» не найден`);
  }
  const mergedPanel = mergeDefaults(profile.panel || {}, {
    ...DEFAULT_PANEL_PARAMS,
    ...defaults
  });
  return updateKeyProfile(keyId, { panel: mergedPanel });
}

/* =========================================================================
   4. Хранилище PROJECTS — профили репозиториев, Паспорт, расходы
   ========================================================================= */

function emptyRoomExpense() {
  return { tokensIn: 0, tokensOut: 0, requests: 0, cost: 0 };
}

function buildExpenses(existing) {
  const expenses = { total: emptyRoomExpense() };
  for (const room of ROOM_IDS) {
    expenses[room] = { ...emptyRoomExpense(), ...((existing && existing[room]) || {}) };
  }
  if (existing && existing.total) {
    expenses.total = { ...expenses.total, ...existing.total };
  }
  return expenses;
}

function buildProject(input = {}) {
  return {
    id: input.id || createId('proj'),
    name: input.name || 'Новый проект',
    owner: input.owner || '',
    repo: input.repo || '',
    branch: input.branch || 'main',
    keyId: input.keyId || null,
    passport: {
      platform: (input.passport && input.passport.platform) || '',
      stack: (input.passport && input.passport.stack) || '',
      constraints: (input.passport && input.passport.constraints) || ''
    },
    expenses: buildExpenses(input.expenses),
    createdAt: input.createdAt || nowIso(),
    updatedAt: nowIso()
  };
}

/** Список всех проектов (по дате обновления, сначала новые). */
export async function listProjects() {
  const projects = await getAllFrom(STORES.PROJECTS);
  return projects.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** Получить проект по id. */
export async function getProject(projectId) {
  return getRecord(STORES.PROJECTS, projectId);
}

/** Создать или перезаписать проект (нормализация + умолчания расходов). */
export async function saveProject(project = {}) {
  const normalized = buildProject(project);
  await putRecord(STORES.PROJECTS, normalized);
  return normalized;
}

/** Частичное обновление проекта (Паспорт и расходы сохраняются). */
export async function updateProject(projectId, patch = {}) {
  const existing = await getProject(projectId);
  if (!existing) {
    throw new Error(`Проект «${projectId}» не найден`);
  }

  const merged = {
    ...existing,
    ...patch,
    id: existing.id,
    passport: { ...existing.passport, ...(patch.passport || {}) },
    expenses: patch.expenses ? buildExpenses(patch.expenses) : existing.expenses,
    updatedAt: nowIso()
  };

  await putRecord(STORES.PROJECTS, merged);
  return merged;
}

/** Обновить только Паспорт проекта (platform, stack, constraints). */
export async function setProjectPassport(projectId, passport = {}) {
  return updateProject(projectId, { passport });
}

/**
 * Добавить расход: токены и деньги по комнате + общий итог проекта.
 * usage = { tokensIn, tokensOut, cost, requests }.
 */
export async function addExpense(projectId, room, usage = {}) {
  const project = await getProject(projectId);
  if (!project) {
    throw new Error(`Проект «${projectId}» не найден`);
  }

  const tokensIn = Number(usage.tokensIn) || 0;
  const tokensOut = Number(usage.tokensOut) || 0;
  const cost = Number(usage.cost) || 0;
  const requests = Number(usage.requests) || 1;

  const applyUsage = (bucket) => {
    bucket.tokensIn += tokensIn;
    bucket.tokensOut += tokensOut;
    bucket.requests += requests;
    bucket.cost = round6(bucket.cost + cost);
  };

  applyUsage(project.expenses.total);
  if (ROOM_IDS.includes(room) && project.expenses[room]) {
    applyUsage(project.expenses[room]);
  }

  project.updatedAt = nowIso();
  await putRecord(STORES.PROJECTS, project);
  return deepClone(project.expenses);
}

/** Получить структуру расходов проекта. */
export async function getExpenses(projectId) {
  const project = await getProject(projectId);
  if (!project) return null;
  return deepClone(project.expenses);
}

/** Обнулить все счётчики расходов проекта. */
export async function resetExpenses(projectId) {
  const project = await getProject(projectId);
  if (!project) {
    throw new Error(`Проект «${projectId}» не найден`);
  }
  project.expenses = buildExpenses(null);
  project.updatedAt = nowIso();
  await putRecord(STORES.PROJECTS, project);
  return deepClone(project.expenses);
}

/* =========================================================================
   5. Хранилище SESSIONS — ветки чатов по 4 комнатам
   ========================================================================= */

function normalizeMessage(message) {
  return {
    id: (message && message.id) || createId('msg'),
    role: (message && message.role) || 'user',
    content:
      message && typeof message.content === 'string'
        ? message.content
        : String((message && message.content) || ''),
    createdAt: (message && message.createdAt) || nowIso(),
    ...(message && message.meta ? { meta: deepClone(message.meta) } : {})
  };
}

function activeSessionStorageKey(projectId, room) {
  return `${ACTIVE_SESSION_PREFIX}${projectId}.${room}`;
}

function assertRoom(room) {
  if (!ROOM_IDS.includes(room)) {
    throw new Error(`Недопустимая комната чата: ${room}`);
  }
}

/**
 * Создать новую ветку чата в комнате проекта.
 * options.seedSummary — текст выжимки, которым сеется новая ветка
 * (перенос выжимки вместо чистого листа).
 */
export async function createSession(projectId, room, options = {}) {
  assertRoom(room);

  const project = await getProject(projectId);
  if (!project) {
    throw new Error(`Проект «${projectId}» не найден`);
  }

  const createdAt = nowIso();
  const messages = [];

  if (options.seedSummary) {
    messages.push(
      normalizeMessage({
        role: 'assistant',
        content: String(options.seedSummary),
        createdAt,
        meta: { kind: 'summary', carried: true }
      })
    );
  }

  const session = {
    id: createId('sess'),
    projectId,
    room,
    title: options.title || SESSION_TITLES[room],
    branch: options.branch || 'main',
    messages,
    draft: null,
    status: 'idle',
    compressed: false,
    summary: options.seedSummary || null,
    model: options.model || '',
    tariff: options.tariff || '',
    createdAt,
    updatedAt: createdAt
  };

  await putRecord(STORES.SESSIONS, session);
  setActiveSession(projectId, room, session.id);
  return session;
}

/** Список веток чата проекта (можно фильтровать по комнате). */
export async function listSessions(projectId, room = null) {
  let sessions;
  if (room) {
    assertRoom(room);
    sessions = await getAllFrom(STORES.SESSIONS, 'by_project_room', [projectId, room]);
  } else {
    sessions = await getAllFrom(STORES.SESSIONS, 'by_project', projectId);
  }
  return sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** Получить сессию по id. */
export async function getSession(sessionId) {
  return getRecord(STORES.SESSIONS, sessionId);
}

/** id активной ветки для комнаты проекта. */
export function getActiveSessionId(projectId, room) {
  try {
    return localStorage.getItem(activeSessionStorageKey(projectId, room)) || null;
  } catch {
    return null;
  }
}

/** Активная сессия комнаты (с проверкой принадлежности проекту и комнате). */
export async function getActiveSession(projectId, room) {
  const sessionId = getActiveSessionId(projectId, room);
  if (!sessionId) return null;
  const session = await getSession(sessionId);
  if (!session || session.projectId !== projectId || session.room !== room) {
    return null;
  }
  return session;
}

/** Переключить активную ветку в комнате проекта (null — сбросить выбор). */
export function setActiveSession(projectId, room, sessionId) {
  try {
    const key = activeSessionStorageKey(projectId, room);
    if (sessionId) {
      localStorage.setItem(key, String(sessionId));
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    /* приватный режим */
  }
}

/** Полностью заменить историю сообщений сессии. */
export async function saveMessages(sessionId, messages) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  session.messages = (Array.isArray(messages) ? messages : []).map(normalizeMessage);
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session;
}

/** Добавить сообщение в конец истории. */
export async function addMessage(sessionId, message) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  const normalized = normalizeMessage(message);
  session.messages.push(normalized);
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return normalized;
}

/** Обновить существующее сообщение (например, снять флаг streaming). */
export async function updateMessage(sessionId, messageId, patch = {}) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  const index = session.messages.findIndex((message) => message.id === messageId);
  if (index === -1) {
    throw new Error(`Сообщение «${messageId}» не найдено`);
  }
  session.messages[index] = {
    ...session.messages[index],
    ...patch,
    id: session.messages[index].id
  };
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session.messages[index];
}

/** Переименовать ветку чата. */
export async function renameSession(sessionId, title) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  session.title = String(title || session.title);
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session;
}

/** Обновить служебные поля сессии (title/branch/model/tariff). */
export async function updateSessionMeta(sessionId, patch = {}) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  const allowed = ['title', 'branch', 'model', 'tariff'];
  for (const key of allowed) {
    if (patch[key] !== undefined) session[key] = patch[key];
  }
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session;
}

/** Установить статус сессии ('idle' | 'streaming' | ...). */
export async function setSessionStatus(sessionId, status) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  session.status = status || 'idle';
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session;
}

/** Обновить время последней активности сессии. */
export async function touchSession(sessionId) {
  const session = await getSession(sessionId);
  if (!session) return null;
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session;
}

/**
 * Сжать историю чата: все сообщения заменяются одной выжимкой.
 * Черновик обрыва и флаг сжатия приводятся в согласованное состояние.
 */
export async function compressSession(sessionId, summaryText) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }

  const createdAt = nowIso();
  const summary = String(summaryText || '');

  session.messages = [
    normalizeMessage({
      role: 'assistant',
      content: summary,
      createdAt,
      meta: { kind: 'summary', compressedAt: createdAt }
    })
  ];
  session.compressed = true;
  session.summary = summary;
  session.draft = null;
  session.status = 'idle';
  session.updatedAt = createdAt;

  await putRecord(STORES.SESSIONS, session);
  return session;
}

/** Удалить ветку чата (и сбросить активную ссылку при совпадении). */
export async function deleteSession(sessionId) {
  const session = await getSession(sessionId);
  await deleteRecord(STORES.SESSIONS, sessionId);

  if (session) {
    const key = activeSessionStorageKey(session.projectId, session.room);
    try {
      if (localStorage.getItem(key) === sessionId) {
        localStorage.removeItem(key);
      }
    } catch {
      /* ignore */
    }
  }
}

/**
 * Сохранить недописанный черновик ответа при обрыве стриминга
 * (используется кнопкой «⚡ Дописать с места обрыва»).
 */
export async function saveStreamDraft(sessionId, text, meta = {}) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }

  session.draft = {
    text: String(text ?? ''),
    savedAt: nowIso(),
    meta: deepClone(meta)
  };
  session.status = 'idle';
  session.updatedAt = nowIso();

  await putRecord(STORES.SESSIONS, session);
  return deepClone(session.draft);
}

/** Получить черновик обрыва (или null). */
export async function getStreamDraft(sessionId) {
  const session = await getSession(sessionId);
  if (!session || !session.draft) return null;
  return deepClone(session.draft);
}

/** Очистить черновик обрыва (после успешного дописывания). */
export async function clearStreamDraft(sessionId) {
  const session = await getSession(sessionId);
  if (!session) {
    throw new Error(`Сессия «${sessionId}» не найдена`);
  }
  session.draft = null;
  session.updatedAt = nowIso();
  await putRecord(STORES.SESSIONS, session);
  return session;
}

/**
 * Сброс зависших статусов при старте приложения:
 * все сессии с не-idle статусом переводятся в 'idle',
 * флаги streaming у сообщений снимаются.
 */
export async function resetStuckStatuses() {
  const sessions = await getAllFrom(STORES.SESSIONS);
  let fixed = 0;

  for (const session of sessions) {
    let changed = false;

    if (session.status && session.status !== 'idle') {
      session.status = 'idle';
      changed = true;
    }

    for (const message of session.messages || []) {
      if (message.streaming) {
        delete message.streaming;
        changed = true;
      }
      if (message.meta && message.meta.streaming) {
        delete message.meta.streaming;
        changed = true;
      }
    }

    if (changed) {
      session.updatedAt = nowIso();
      await putRecord(STORES.SESSIONS, session);
      fixed += 1;
    }
  }

  return fixed;
}

/** Псевдоним для контроллера запуска (app.js): сброс зависших статусов. */
export const clearStaleRunningStates = resetStuckStatuses;

/* =========================================================================
   6. Офлайн-очередь сообщений (offline_queue)
   ========================================================================= */

/**
 * Поставить сообщение в офлайн-очередь комнаты проекта
 * (кнопка «📥 В очередь» при отсутствии сети).
 */
export async function enqueueOfflineMessage(projectId, room, content, meta = {}) {
  assertRoom(room);

  const record = {
    id: createId('off'),
    projectId,
    room,
    content: String(content ?? ''),
    meta: deepClone(meta || {}),
    createdAt: nowIso()
  };

  await putRecord(STORES.OFFLINE_QUEUE, record);
  return record;
}

/** Список сообщений офлайн-очереди проекта (по комнате — опционально). */
export async function listOfflineQueue(projectId, room = null) {
  let records;
  if (room) {
    assertRoom(room);
    records = await getAllFrom(STORES.OFFLINE_QUEUE, 'by_project_room', [projectId, room]);
  } else {
    records = await getAllFrom(STORES.OFFLINE_QUEUE, 'by_project', projectId);
  }
  return records.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

/** Удалить сообщение из очереди (после успешной отправки). */
export async function removeOfflineMessage(messageId) {
  await deleteRecord(STORES.OFFLINE_QUEUE, messageId);
}

/** Полностью очистить офлайн-очередь проекта. */
export async function clearOfflineQueue(projectId) {
  const records = await getAllFrom(STORES.OFFLINE_QUEUE, 'by_project', projectId);
  await Promise.all(records.map((record) => deleteRecord(STORES.OFFLINE_QUEUE, record.id)));
  return records.length;
}

/* =========================================================================
   7. Умный кольцевой буфер автосохранения (checkpoints)
   -------------------------------------------------------------------------
   Уровень 2: кольцо из 10 rolling-точек — снимок затронутых файлов
   перед каждым успешным коммитом; при переполнении самый старый слот
   перезаписывается. Уровень 3: до 3 «золотых вех» ⭐ (kind='pinned'),
   которые автоочистка не трогает.
   ========================================================================= */

function normalizeFiles(files) {
  if (Array.isArray(files)) {
    return files
      .map((entry) => ({
        path: String((entry && (entry.path || entry.name)) || ''),
        content:
          entry && typeof entry.content === 'string'
            ? entry.content
            : String((entry && entry.content) || '')
      }))
      .filter((entry) => entry.path.length > 0);
  }

  if (files && typeof files === 'object') {
    return Object.entries(files).map(([path, content]) => ({
      path: String(path),
      content: typeof content === 'string' ? content : String(content ?? '')
    }));
  }

  return [];
}

function buildCheckpointRecord(projectId, kind, files, label) {
  const normalized = normalizeFiles(files);
  return {
    id: createId(kind === 'pinned' ? 'pin' : 'cp'),
    projectId,
    kind,
    label: String(label || (kind === 'pinned' ? '⭐ Золотая веха' : 'Рабочая точка')),
    files: normalized,
    fileCount: normalized.length,
    bytes: normalized.reduce((sum, file) => sum + file.content.length, 0),
    createdAt: nowIso(),
    pinnedAt: kind === 'pinned' ? nowIso() : null
  };
}

/** Урезать кольцо rolling-точек проекта до keepMax (самые старые удаляются). */
export async function pruneRollingCheckpoints(projectId, keepMax = MAX_ROLLING_CHECKPOINTS) {
  const rolling = await getAllFrom(STORES.CHECKPOINTS, 'by_project_kind', [projectId, 'rolling']);
  const sorted = rolling.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const excess = sorted.length - keepMax;
  if (excess <= 0) return 0;

  const toDelete = sorted.slice(0, excess);
  await Promise.all(toDelete.map((cp) => deleteRecord(STORES.CHECKPOINTS, cp.id)));
  return excess;
}

/**
 * Создать рабочую точку в кольце (уровень 2).
 * Автоматически освобождает слот: кольцо никогда не превышает 10 записей.
 */
export async function createCheckpoint(projectId, files, label = '') {
  const project = await getProject(projectId);
  if (!project) {
    throw new Error(`Проект «${projectId}» не найден`);
  }

  await pruneRollingCheckpoints(projectId, MAX_ROLLING_CHECKPOINTS - 1);

  const checkpoint = buildCheckpointRecord(projectId, 'rolling', files, label || 'Рабочая точка');
  await putRecord(STORES.CHECKPOINTS, checkpoint);
  return checkpoint;
}

/** Список всех точек проекта (rolling + pinned), сначала новые. */
export async function listCheckpoints(projectId) {
  const all = await getAllFrom(STORES.CHECKPOINTS, 'by_project', projectId);
  return all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Список только rolling-точек (кольцо). */
export async function listRollingCheckpoints(projectId) {
  const rolling = await getAllFrom(STORES.CHECKPOINTS, 'by_project_kind', [projectId, 'rolling']);
  return rolling.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Список только закреплённых «золотых вех» ⭐. */
export async function listPinnedMilestones(projectId) {
  const pinned = await getAllFrom(STORES.CHECKPOINTS, 'by_project_kind', [projectId, 'pinned']);
  return pinned.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Получить чекпоинт по id. */
export async function getCheckpoint(checkpointId) {
  return getRecord(STORES.CHECKPOINTS, checkpointId);
}

/** Удалить чекпоинт (rolling или pinned). */
export async function deleteCheckpoint(checkpointId) {
  await deleteRecord(STORES.CHECKPOINTS, checkpointId);
}

/** Вернуть файлы чекпоинта для мгновенного отката (Rollback). */
export async function restoreCheckpoint(checkpointId) {
  const checkpoint = await getCheckpoint(checkpointId);
  if (!checkpoint) {
    throw new Error(`Точка «${checkpointId}» не найдена`);
  }
  return deepClone(checkpoint.files || []);
}

/**
 * Закрепить точку как «золотую веху» ⭐ (не более 3 на проект).
 * Закреплённая веха исключается из кольца автоочистки навсегда.
 */
export async function pinCheckpoint(checkpointId) {
  const checkpoint = await getCheckpoint(checkpointId);
  if (!checkpoint) {
    throw new Error(`Точка «${checkpointId}» не найдена`);
  }
  if (checkpoint.kind === 'pinned') {
    return checkpoint;
  }

  const pinned = await getAllFrom(STORES.CHECKPOINTS, 'by_project_kind', [
    checkpoint.projectId,
    'pinned'
  ]);
  if (pinned.length >= MAX_PINNED_MILESTONES) {
    throw new Error(
      `Лимит «золотых вех»: не более ${MAX_PINNED_MILESTONES} на проект. Снимите ⭐ с одной из вех.`
    );
  }

  checkpoint.kind = 'pinned';
  checkpoint.pinnedAt = nowIso();
  await putRecord(STORES.CHECKPOINTS, checkpoint);
  return checkpoint;
}

/** Снять ⭐ и вернуть точку в обычное кольцо (с освобождением слота). */
export async function unpinCheckpoint(checkpointId) {
  const checkpoint = await getCheckpoint(checkpointId);
  if (!checkpoint) {
    throw new Error(`Точка «${checkpointId}» не найдена`);
  }
  if (checkpoint.kind === 'rolling') {
    return checkpoint;
  }

  await pruneRollingCheckpoints(checkpoint.projectId, MAX_ROLLING_CHECKPOINTS - 1);

  checkpoint.kind = 'rolling';
  checkpoint.pinnedAt = null;
  await putRecord(STORES.CHECKPOINTS, checkpoint);
  return checkpoint;
}

/**
 * Сразу создать закреплённую «золотую веху» ⭐ из набора файлов
 * (например, после удачной сборки — одной кнопкой в интерфейсе).
 */
export async function createPinnedMilestone(projectId, files, label = '⭐ Золотая веха') {
  const project = await getProject(projectId);
  if (!project) {
    throw new Error(`Проект «${projectId}» не найден`);
  }

  const pinned = await getAllFrom(STORES.CHECKPOINTS, 'by_project_kind', [projectId, 'pinned']);
  if (pinned.length >= MAX_PINNED_MILESTONES) {
    throw new Error(
      `Лимит «золотых вех»: не более ${MAX_PINNED_MILESTONES} на проект. Снимите ⭐ с одной из вех.`
    );
  }

  const milestone = buildCheckpointRecord(projectId, 'pinned', files, label);
  await putRecord(STORES.CHECKPOINTS, milestone);
  return milestone;
}

/* =========================================================================
   8. Аварийный «Горячий слот» (crash_slot) — уровень 1 защиты
   -------------------------------------------------------------------------
   Один слот на проект, перезаписывается на лету при каждом куске стриминга
   и перед нажатием «Запушить». Переживает вылет приложения и перезагрузку
   телефона: при следующем запуске app.js предлагает восстановление.
   ========================================================================= */

/**
 * Перезаписать горячий слот проекта (upsert — копии не плодятся).
 */
export async function saveCrashSlot(projectId, text, meta = {}) {
  if (!projectId) {
    throw new Error('saveCrashSlot: требуется projectId');
  }

  const record = {
    projectId,
    text: String(text ?? ''),
    meta: deepClone(meta || {}),
    savedAt: nowIso()
  };

  const db = await openDB();
  const tx = db.transaction(STORES.CRASH_SLOTS, 'readwrite');
  tx.objectStore(STORES.CRASH_SLOTS).put(record);
  await transactionDone(tx);
  return record;
}

/** Содержимое горячего слота проекта (или undefined). */
export async function getCrashSlot(projectId) {
  const db = await openDB();
  const tx = db.transaction(STORES.CRASH_SLOTS, 'readonly');
  return requestToPromise(tx.objectStore(STORES.CRASH_SLOTS).get(projectId));
}

/** Очистить горячий слот (после успешного завершения или восстановления). */
export async function clearCrashSlot(projectId) {
  const db = await openDB();
  const tx = db.transaction(STORES.CRASH_SLOTS, 'readwrite');
  tx.objectStore(STORES.CRASH_SLOTS).delete(projectId);
  await transactionDone(tx);
}

/** Все горячие слоты — для стартового сканирования восстановления в app.js. */
export async function listCrashSlots() {
  return getAllFrom(STORES.CRASH_SLOTS);
}

/* =========================================================================
   9. Журнал чеков (receipts) — последние 25 запросов проекта
   ========================================================================= */

/**
 * Добавить чек запроса: время, роль, модель, токены и стоимость.
 * Журнал жёстко ограничен 25 записями — старые чеки перезаписываются.
 */
export async function addReceipt(projectId, receipt = {}) {
  if (!projectId) {
    throw new Error('addReceipt: требуется projectId');
  }

  const record = {
    id: createId('rcp'),
    projectId,
    room: receipt.room || 'direct',
    model: String(receipt.model || ''),
    tariffLabel: String(receipt.tariffLabel || ''),
    tokensIn: Math.max(0, Math.round(Number(receipt.tokensIn) || 0)),
    tokensOut: Math.max(0, Math.round(Number(receipt.tokensOut) || 0)),
    cost: round6(Number(receipt.cost) || 0),
    currency: receipt.currency || 'RUB',
    createdAt: receipt.createdAt || nowIso()
  };

  await putRecord(STORES.RECEIPTS, record);

  // Кольцевая чистка: строго 25 последних чеков на проект
  const all = await getAllFrom(STORES.RECEIPTS, 'by_project', projectId);
  const sorted = all.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const excess = sorted.length - MAX_RECEIPTS_PER_PROJECT;
  if (excess > 0) {
    const toDelete = sorted.slice(0, excess);
    await Promise.all(toDelete.map((item) => deleteRecord(STORES.RECEIPTS, item.id)));
  }

  return record;
}

/** Журнал чеков проекта (сначала новые). */
export async function getReceipts(projectId) {
  const all = await getAllFrom(STORES.RECEIPTS, 'by_project', projectId);
  return all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Очистить журнал чеков проекта. */
export async function clearReceipts(projectId) {
  const all = await getAllFrom(STORES.RECEIPTS, 'by_project', projectId);
  await Promise.all(all.map((item) => deleteRecord(STORES.RECEIPTS, item.id)));
  return all.length;
}

/* =========================================================================
   10. Полная очистка данных проекта
   ========================================================================= */

/**
 * Полный сброс проекта: удаляет сам проект, все его ветки чатов,
 * офлайн-очередь, все точки кольца (включая «золотые вехи»),
 * горячий слот и журнал чеков, а также локальные ссылки на активные
 * сессии этого проекта.
 */
export async function purgeProjectData(projectId) {
  const db = await openDB();
  const result = {
    project: 0,
    sessions: 0,
    offlineQueue: 0,
    checkpoints: 0,
    crashSlots: 0,
    receipts: 0
  };

  await new Promise((resolve, reject) => {
    const tx = db.transaction(
      [
        STORES.PROJECTS,
        STORES.SESSIONS,
        STORES.OFFLINE_QUEUE,
        STORES.CHECKPOINTS,
        STORES.CRASH_SLOTS,
        STORES.RECEIPTS
      ],
      'readwrite'
    );

    tx.objectStore(STORES.PROJECTS).delete(projectId);
    result.project = 1;

    const sessionsStore = tx.objectStore(STORES.SESSIONS);
    const sessionsRequest = sessionsStore.index('by_project').getAllKeys(projectId);
    sessionsRequest.onsuccess = () => {
      const keys = sessionsRequest.result || [];
      result.sessions = keys.length;
      for (const key of keys) sessionsStore.delete(key);
    };

    const queueStore = tx.objectStore(STORES.OFFLINE_QUEUE);
    const queueRequest = queueStore.index('by_project').getAllKeys(projectId);
    queueRequest.onsuccess = () => {
      const keys = queueRequest.result || [];
      result.offlineQueue = keys.length;
      for (const key of keys) queueStore.delete(key);
    };

    const checkpointsStore = tx.objectStore(STORES.CHECKPOINTS);
    const checkpointsRequest = checkpointsStore.index('by_project').getAllKeys(projectId);
    checkpointsRequest.onsuccess = () => {
      const keys = checkpointsRequest.result || [];
      result.checkpoints = keys.length;
      for (const key of keys) checkpointsStore.delete(key);
    };

    tx.objectStore(STORES.CRASH_SLOTS).delete(projectId);
    result.crashSlots = 1;

    const receiptsStore = tx.objectStore(STORES.RECEIPTS);
    const receiptsRequest = receiptsStore.index('by_project').getAllKeys(projectId);
    receiptsRequest.onsuccess = () => {
      const keys = receiptsRequest.result || [];
      result.receipts = keys.length;
      for (const key of keys) receiptsStore.delete(key);
    };

    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('Ошибка очистки проекта'));
    tx.onabort = () => reject(tx.error || new Error('Очистка проекта прервана'));
  });

  // Чистим localStorage-ссылки на активные ветки этого проекта.
  try {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(`${ACTIVE_SESSION_PREFIX}${projectId}.`)) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* ignore */
  }

  return result;
}

/** Удалить проект со всеми зависимыми данными (alias purgeProjectData). */
export async function deleteProject(projectId) {
  return purgeProjectData(projectId);
}

/* =========================================================================
   11. Экспорт / импорт всей базы (AES-GCM через Web Crypto API)
   ========================================================================= */

const PBKDF2_ITERATIONS = 150000;

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function hasWebCrypto() {
  return (
    typeof crypto !== 'undefined' &&
    crypto.subtle &&
    typeof crypto.subtle.encrypt === 'function' &&
    typeof crypto.getRandomValues === 'function'
  );
}

async function deriveAesKey(passphrase, salt, iterations) {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptJSON(value, passphrase) {
  if (!hasWebCrypto()) {
    throw new Error('Web Crypto API недоступна в этом окружении');
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);

  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);

  return {
    alg: 'AES-GCM',
    kdf: 'PBKDF2-SHA-256',
    iterations: PBKDF2_ITERATIONS,
    salt: arrayBufferToBase64(salt),
    iv: arrayBufferToBase64(iv),
    data: arrayBufferToBase64(ciphertext)
  };
}

async function decryptJSON(envelope, passphrase) {
  if (!hasWebCrypto()) {
    throw new Error('Web Crypto API недоступна в этом окружении');
  }
  if (!envelope || !envelope.salt || !envelope.iv || !envelope.data) {
    throw new Error('Повреждённый зашифрованный архив');
  }

  const salt = new Uint8Array(base64ToArrayBuffer(envelope.salt));
  const iv = new Uint8Array(base64ToArrayBuffer(envelope.iv));
  const iterations = Number(envelope.iterations) || PBKDF2_ITERATIONS;
  const key = await deriveAesKey(passphrase, salt, iterations);

  let plaintextBuffer;
  try {
    plaintextBuffer = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      base64ToArrayBuffer(envelope.data)
    );
  } catch {
    throw new Error('Неверный пароль или повреждённый архив');
  }

  const text = new TextDecoder().decode(plaintextBuffer);
  return JSON.parse(text);
}

function collectActiveSessions() {
  const map = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(ACTIVE_SESSION_PREFIX)) {
        map[key] = localStorage.getItem(key);
      }
    }
  } catch {
    /* ignore */
  }
  return map;
}

function restoreActiveSessions(map) {
  try {
    const currentKeys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(ACTIVE_SESSION_PREFIX)) {
        currentKeys.push(key);
      }
    }
    currentKeys.forEach((key) => localStorage.removeItem(key));

    if (map && typeof map === 'object') {
      for (const [key, value] of Object.entries(map)) {
        if (key.startsWith(ACTIVE_SESSION_PREFIX) && value) {
          localStorage.setItem(key, String(value));
        }
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Экспорт всей базы (7 хранилищ: ключи, проекты, сессии, офлайн-очередь,
 * кольцо чекпоинтов, горячие слоты, журнал чеков).
 * При options.passphrase — шифрование AES-GCM.
 */
export async function exportDatabase(options = {}) {
  const [keys, projects, sessions, offlineQueue, checkpoints, crashSlots, receipts] =
    await Promise.all([
      getAllFrom(STORES.KEYS),
      getAllFrom(STORES.PROJECTS),
      getAllFrom(STORES.SESSIONS),
      getAllFrom(STORES.OFFLINE_QUEUE),
      getAllFrom(STORES.CHECKPOINTS),
      getAllFrom(STORES.CRASH_SLOTS),
      getAllFrom(STORES.RECEIPTS)
    ]);

  const snapshot = {
    format: 'mindforge-db',
    version: 3,
    exportedAt: nowIso(),
    data: { keys, projects, sessions, offlineQueue, checkpoints, crashSlots, receipts },
    meta: {
      activeKeyId: getActiveKeyId(),
      activeSessions: collectActiveSessions()
    }
  };

  if (options.passphrase) {
    if (!hasWebCrypto()) {
      throw new Error('Web Crypto API недоступна — шифрование невозможно');
    }
    const envelope = await encryptJSON(snapshot, String(options.passphrase));
    return {
      format: 'mindforge-db',
      version: 3,
      encrypted: true,
      ...envelope
    };
  }

  return snapshot;
}

async function replaceAllData(data) {
  const db = await openDB();

  const storeDefs = [
    [STORES.KEYS, Array.isArray(data.keys) ? data.keys : []],
    [STORES.PROJECTS, Array.isArray(data.projects) ? data.projects : []],
    [STORES.SESSIONS, Array.isArray(data.sessions) ? data.sessions : []],
    [STORES.OFFLINE_QUEUE, Array.isArray(data.offlineQueue) ? data.offlineQueue : []],
    [STORES.CHECKPOINTS, Array.isArray(data.checkpoints) ? data.checkpoints : []],
    [STORES.CRASH_SLOTS, Array.isArray(data.crashSlots) ? data.crashSlots : []],
    [STORES.RECEIPTS, Array.isArray(data.receipts) ? data.receipts : []]
  ];

  const counts = {};
  const storeNames = storeDefs.map(([name]) => name);
  if (db.objectStoreNames.contains('snapshots')) {
    storeNames.push('snapshots'); // остаток старой схемы — очищаем
  }

  await new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');

    for (const [storeName, records] of storeDefs) {
      const store = tx.objectStore(storeName);
      store.clear();
      for (const record of records) {
        store.put(record);
      }
      counts[storeName] = records.length;
    }

    if (db.objectStoreNames.contains('snapshots')) {
      tx.objectStore('snapshots').clear();
    }

    tx.oncomplete = () => resolve(counts);
    tx.onerror = () => reject(tx.error || new Error('Ошибка импорта базы'));
    tx.onabort = () => reject(tx.error || new Error('Импорт базы прерван'));
  });

  return counts;
}

/**
 * Импорт всей базы из строки или объекта (в т.ч. старых архивов v1/v2 —
 * хранилище snapshots конвертируется в кольцо чекпоинтов).
 */
export async function importDatabase(source, options = {}) {
  let parsed = source;
  if (typeof source === 'string') {
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error('Архив не является корректным JSON');
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Некорректный формат архива');
  }

  if (parsed.encrypted) {
    if (!options.passphrase) {
      throw new Error('Для импорта зашифрованного архива требуется пароль');
    }
    parsed = await decryptJSON(parsed, String(options.passphrase));
  }

  if (parsed.format !== 'mindforge-db') {
    throw new Error('Это не архив MindForge (mindforge-db)');
  }

  const data = parsed.data || {};

  // Старые архивы v1: snapshots → rolling checkpoints
  if (Array.isArray(data.snapshots) && data.snapshots.length) {
    const converted = data.snapshots.map((snapshot) => ({
      id: snapshot.id || createId('cp'),
      projectId: snapshot.projectId,
      kind: 'rolling',
      label: snapshot.label || 'Рабочая точка (из архива)',
      files: normalizeFiles(snapshot.files || []),
      fileCount: (snapshot.files || []).length,
      bytes: 0,
      createdAt: snapshot.createdAt || nowIso(),
      pinnedAt: null
    }));
    data.checkpoints = [...(data.checkpoints || []), ...converted];
  }

  const counts = await replaceAllData(data);

  if (parsed.meta) {
    if (parsed.meta.activeKeyId) {
      setActiveKeyId(parsed.meta.activeKeyId);
    }
    restoreActiveSessions(parsed.meta.activeSessions || {});
  }

  return counts;
}

/** Полная очистка всех данных MindForge (все хранилища + localStorage-ссылки). */
export async function clearAllData() {
  const db = await openDB();

  const storeNames = Array.from(db.objectStoreNames);

  await new Promise((resolve, reject) => {
    const tx = db.transaction(storeNames, 'readwrite');
    for (const storeName of storeNames) {
      tx.objectStore(storeName).clear();
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Ошибка полной очистки'));
    tx.onabort = () => reject(tx.error || new Error('Полная очистка прервана'));
  });

  try {
    const keysToRemove = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(STORAGE_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    keysToRemove.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* ignore */
  }
}

/** Статистика хранилища: количество записей и оценка занятия диска. */
export async function getStorageStats() {
  const [keys, projects, sessions, offlineQueue, checkpoints, crashSlots, receipts] =
    await Promise.all([
      getAllFrom(STORES.KEYS),
      getAllFrom(STORES.PROJECTS),
      getAllFrom(STORES.SESSIONS),
      getAllFrom(STORES.OFFLINE_QUEUE),
      getAllFrom(STORES.CHECKPOINTS),
      getAllFrom(STORES.CRASH_SLOTS),
      getAllFrom(STORES.RECEIPTS)
    ]);

  let estimate = null;
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const raw = await navigator.storage.estimate();
      estimate = { usage: raw.usage, quota: raw.quota };
    }
  } catch {
    /* ignore */
  }

  return {
    counts: {
      keys: keys.length,
      projects: projects.length,
      sessions: sessions.length,
      offlineQueue: offlineQueue.length,
      checkpoints: checkpoints.length,
      crashSlots: crashSlots.length,
      receipts: receipts.length
    },
    estimate
  };
}

/* =========================================================================
   12. Совместимость: старые имена снапшотов → новое кольцо
   ========================================================================= */

export const createSnapshot = createCheckpoint;

export async function listSnapshots(projectId) {
  return listCheckpoints(projectId);
}

export async function getSnapshot(checkpointId) {
  return getCheckpoint(checkpointId);
}

export async function deleteSnapshot(checkpointId) {
  return deleteCheckpoint(checkpointId);
}

export async function restoreSnapshot(checkpointId) {
  return restoreCheckpoint(checkpointId);
}

export async function pruneSnapshots(projectId, keepMax = MAX_ROLLING_CHECKPOINTS) {
  return pruneRollingCheckpoints(projectId, keepMax);
}
