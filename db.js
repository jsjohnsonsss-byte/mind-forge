/* =========================================================================
   db.js — слой локального хранения MindForge (IndexedDB)
   -------------------------------------------------------------------------
   Структура базы «mindforge-db» (version 1):
     • keys       — глобальный пул профилей AI-шлюзов и GitHub-токенов
                    (1 ключ используется для множества проектов). Внутри профиля
                    хранятся: пресет площадки, Base URL, API-ключ, GitHub-токен,
                    настройки всех 5 ролей (theorist, technician, doctor, direct,
                    router), 4 кастомных тарифа и параметры Пульта ИИ.
     • projects   — профили репозиториев + Паспорт проекта + раздельный учёт
                    расходов токенов и денег по 4 комнатам и общий итог.
     • sessions   — независимые ветки чатов с жёстким разделением по 4 комнатам,
                    черновики обрывов стриминга и статусы выполнения.
     • snapshots  — версии файлов перед коммитами (до 50 на проект) для отката.
   ========================================================================= */

export const DB_NAME = 'mindforge-db';
export const DB_VERSION = 1;

export const STORES = Object.freeze({
  KEYS: 'keys',
  PROJECTS: 'projects',
  SESSIONS: 'sessions',
  SNAPSHOTS: 'snapshots'
});

/** 4 изолированные комнаты чата. */
export const ROOM_IDS = Object.freeze(['theorist', 'technician', 'doctor', 'direct']);

/** 5 ролей Умов (4 комнаты + роутер). */
export const ROLE_IDS = Object.freeze(['theorist', 'technician', 'doctor', 'direct', 'router']);

/** 4 кастомных тарифа. */
export const TARIFF_IDS = Object.freeze(['econom', 'expert', 'pro', 'master']);

const ACTIVE_KEY_STORAGE = 'mindforge.activeKeyId';
const STORAGE_PREFIX = 'mindforge.';
const ACTIVE_SESSION_PREFIX = 'mindforge.activeSession.';
const MAX_SNAPSHOTS_PER_PROJECT = 50;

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

function roundMoney(value) {
  return Math.round(value * 1e6) / 1e6;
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

      if (!db.objectStoreNames.contains(STORES.SNAPSHOTS)) {
        const snapshots = db.createObjectStore(STORES.SNAPSHOTS, { keyPath: 'id' });
        snapshots.createIndex('by_project', 'projectId', { unique: false });
        snapshots.createIndex('by_project_created', ['projectId', 'createdAt'], { unique: false });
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
    bucket.cost = roundMoney(bucket.cost + cost);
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
 * флаги streaming у сообщений снимаются, черновики сохраняются.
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

/* =========================================================================
   6. Хранилище SNAPSHOTS — версии файлов перед коммитами (Rollback)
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

/**
 * Создать снимок файлов перед коммитом.
 * Автоматически поддерживает лимит: не более 50 снимков на проект
 * (самые старые удаляются).
 */
export async function createSnapshot(projectId, files, label = '') {
  const project = await getProject(projectId);
  if (!project) {
    throw new Error(`Проект «${projectId}» не найден`);
  }

  const normalizedFiles = normalizeFiles(files);
  const bytes = normalizedFiles.reduce((sum, file) => sum + file.content.length, 0);

  // Оставляем место для нового снимка: 49 + 1 = 50 максимум.
  await pruneSnapshots(projectId, MAX_SNAPSHOTS_PER_PROJECT - 1);

  const snapshot = {
    id: createId('snap'),
    projectId,
    files: normalizedFiles,
    label: String(label || ''),
    fileCount: normalizedFiles.length,
    bytes,
    createdAt: nowIso()
  };

  await putRecord(STORES.SNAPSHOTS, snapshot);
  return snapshot;
}

/** Список снимков проекта (сначала новые). */
export async function listSnapshots(projectId) {
  const snapshots = await getAllFrom(STORES.SNAPSHOTS, 'by_project', projectId);
  return snapshots.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Получить снимок по id. */
export async function getSnapshot(snapshotId) {
  return getRecord(STORES.SNAPSHOTS, snapshotId);
}

/** Удалить снимок. */
export async function deleteSnapshot(snapshotId) {
  await deleteRecord(STORES.SNAPSHOTS, snapshotId);
}

/** Вернуть файлы снимка для мгновенного отката (Rollback). */
export async function restoreSnapshot(snapshotId) {
  const snapshot = await getSnapshot(snapshotId);
  if (!snapshot) {
    throw new Error(`Снимок «${snapshotId}» не найден`);
  }
  return deepClone(snapshot.files);
}

/** Урезать старые снимки проекта до значения keepMax (по умолчанию 50). */
export async function pruneSnapshots(projectId, keepMax = MAX_SNAPSHOTS_PER_PROJECT) {
  const snapshots = await getAllFrom(STORES.SNAPSHOTS, 'by_project', projectId);
  const sorted = snapshots.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const excess = sorted.length - keepMax;

  if (excess <= 0) return 0;

  const toDelete = sorted.slice(0, excess);
  await Promise.all(toDelete.map((snapshot) => deleteRecord(STORES.SNAPSHOTS, snapshot.id)));
  return excess;
}

/* =========================================================================
   7. Полная очистка данных проекта
   ========================================================================= */

/**
 * Полный сброс проекта: удаляет сам проект, все его ветки чатов и все снимки,
 * а также локальные ссылки на активные сессии этого проекта.
 */
export async function purgeProjectData(projectId) {
  const db = await openDB();
  const result = { project: 0, sessions: 0, snapshots: 0 };

  await new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORES.PROJECTS, STORES.SESSIONS, STORES.SNAPSHOTS],
      'readwrite'
    );

    const projectsStore = tx.objectStore(STORES.PROJECTS);
    projectsStore.delete(projectId);
    result.project = 1;

    const sessionsStore = tx.objectStore(STORES.SESSIONS);
    const sessionsRequest = sessionsStore.index('by_project').getAllKeys(projectId);
    sessionsRequest.onsuccess = () => {
      const keys = sessionsRequest.result || [];
      result.sessions = keys.length;
      for (const key of keys) {
        sessionsStore.delete(key);
      }
    };

    const snapshotsStore = tx.objectStore(STORES.SNAPSHOTS);
    const snapshotsRequest = snapshotsStore.index('by_project').getAllKeys(projectId);
    snapshotsRequest.onsuccess = () => {
      const keys = snapshotsRequest.result || [];
      result.snapshots = keys.length;
      for (const key of keys) {
        snapshotsStore.delete(key);
      }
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
   8. Экспорт / импорт всей базы (AES-GCM через Web Crypto API)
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
    // Сначала убираем текущие ссылки, затем восстанавливаем из архива.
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
 * Экспорт всей базы.
 * При передаче options.passphrase возвращает зашифрованный конверт
 * (AES-GCM + PBKDF2-SHA-256), иначе — обычный JSON-объект.
 */
export async function exportDatabase(options = {}) {
  const [keys, projects, sessions, snapshots] = await Promise.all([
    getAllFrom(STORES.KEYS),
    getAllFrom(STORES.PROJECTS),
    getAllFrom(STORES.SESSIONS),
    getAllFrom(STORES.SNAPSHOTS)
  ]);

  const snapshot = {
    format: 'mindforge-db',
    version: 1,
    exportedAt: nowIso(),
    data: { keys, projects, sessions, snapshots },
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
      version: 1,
      encrypted: true,
      ...envelope
    };
  }

  return snapshot;
}

async function replaceAllData(data) {
  const db = await openDB();
  const stores = [
    [STORES.KEYS, Array.isArray(data.keys) ? data.keys : []],
    [STORES.PROJECTS, Array.isArray(data.projects) ? data.projects : []],
    [STORES.SESSIONS, Array.isArray(data.sessions) ? data.sessions : []],
    [STORES.SNAPSHOTS, Array.isArray(data.snapshots) ? data.snapshots : []]
  ];

  const counts = {};

  await new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORES.KEYS, STORES.PROJECTS, STORES.SESSIONS, STORES.SNAPSHOTS],
      'readwrite'
    );

    for (const [storeName, records] of stores) {
      const store = tx.objectStore(storeName);
      store.clear();
      for (const record of records) {
        store.put(record);
      }
      counts[storeName] = records.length;
    }

    tx.oncomplete = () => resolve(counts);
    tx.onerror = () => reject(tx.error || new Error('Ошибка импорта базы'));
    tx.onabort = () => reject(tx.error || new Error('Импорт базы прерван'));
  });

  return counts;
}

/**
 * Импорт всей базы из строки или объекта.
 * source — результат exportDatabase (plain JSON или зашифрованный конверт).
 * options.passphrase — пароль для зашифрованного архива.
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

  const counts = await replaceAllData(parsed.data || {});

  if (parsed.meta) {
    if (parsed.meta.activeKeyId) {
      setActiveKeyId(parsed.meta.activeKeyId);
    }
    restoreActiveSessions(parsed.meta.activeSessions || {});
  }

  return counts;
}

/** Полная очистка всех данных MindForge (4 хранилища + localStorage-ссылки). */
export async function clearAllData() {
  const db = await openDB();

  await new Promise((resolve, reject) => {
    const tx = db.transaction(
      [STORES.KEYS, STORES.PROJECTS, STORES.SESSIONS, STORES.SNAPSHOTS],
      'readwrite'
    );
    for (const storeName of [STORES.KEYS, STORES.PROJECTS, STORES.SESSIONS, STORES.SNAPSHOTS]) {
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
  const [keys, projects, sessions, snapshots] = await Promise.all([
    getAllFrom(STORES.KEYS),
    getAllFrom(STORES.PROJECTS),
    getAllFrom(STORES.SESSIONS),
    getAllFrom(STORES.SNAPSHOTS)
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
      snapshots: snapshots.length
    },
    estimate
  };
}
