/* =========================================================================
   ai.js — мульти-ролевой AI-шлюз с «Конструктором Умов», Паспортом
   проекта, шпаргалками библиотек и потоковым приёмом
   -------------------------------------------------------------------------
   • Подставляет пользовательский «Образ мышления» роли, Паспорт проекта
     и шпаргалки libs/*.api.md.
   • Работает через streamChatCompletion из net.js: каждый кусок ответа
     сохраняется в crash_slot на лету; «⚡ Дописать с места обрыва».
   • «С чистого листа» — строго пустая история; temperature исключается для
     рассуждающих моделей (иначе 400); ответ читается из content и
     reasoning_content.
   • САНТИЗАЦИЯ КЛЮЧЕЙ: пустые, пробельные, 'undefined'/'null' строки
     и placeholder-тексты в полях ролей НЕ считаются ключом — тогда
     берётся API-ключ из профиля (как и заявлено в подсказке).
   ========================================================================= */

import {
  streamChatCompletion,
  abortActiveStream,
  isStreaming,
  isNativeHttpEnabled
} from './net.js';

import {
  getActiveKeyId,
  getKeyProfile,
  getRoleConfig,
  getPanelParams,
  saveCrashSlot,
  TARIFF_IDS,
  ROOM_IDS
} from './db.js';

import { resolveTariff } from './economy.js';

export const ROLE_LABELS = Object.freeze({
  theorist: 'Теоретик',
  technician: 'Техник',
  doctor: 'Доктор',
  direct: 'Прямой',
  router: 'Роутер'
});

/** Модель по умолчанию для пустых полей (без «ругани»). */
export const DEFAULT_FALLBACK_MODEL = 'deepseek-v4.1-flash-1017';

export const PANEL_DEFAULTS = Object.freeze({
  temperature: 0.7,
  maxTokens: 4096,
  historyDepth: 24,
  wordCollapseThreshold: 80,
  overloadThreshold: 20000,
  contextWindow: 128000,
  streamingEnabled: true,
  nativeHttp: false,
  pullMdInDirect: true,
  reasoningContent: false,
  diffGuardEnabled: true,
  diffGuardThresholdPercent: 30,
  diffGuardMinFileLength: 120,
  autoFileMap: true,
  systemPrefix: ''
});

/* =========================================================================
   1. САНТИЗАЦИЯ КЛЮЧЕЙ — защита от пустоты-как-символа
   -------------------------------------------------------------------------
   Поля «Отдельный API-ключ для роли» могут содержать мусор: пробелы,
   'undefined', 'null', текст placeholder'а. Всё это НЕ ключ — функция
   возвращает '' и включается наследование ключа профиля.
   ========================================================================= */

/** Тексты, которые точно не являются ключами (placeholder-подсказки). */
const NOT_A_KEY_PATTERNS = [
  /^$/,
  /^undefined$/i,
  /^null$/i,
  /^(если\s+пусто|используется|api[-\s]?ключ|ключ\s+профиля|вставьте|укажите)/i
];

export function sanitizeKey(value) {
  if (value === null || value === undefined) return '';
  const trimmed = String(value).trim();
  if (!trimmed) return '';

  // Явные мусорные значения
  if (/^undefined$/i.test(trimmed) || /^null$/i.test(trimmed)) return '';

  // Placeholder-тексты форм (не начинаются с реального префикса ключа)
  if (NOT_A_KEY_PATTERNS.some((pattern) => pattern.test(trimmed))) return '';

  // Слишком короткое значение — это обрывок, не ключ
  if (trimmed.length < 12) return '';

  return trimmed;
}

/** Слияние ключа роли с ключом профиля (наследование при пустоте). */
function resolveKey(roleValue, profileValue) {
  const roleKey = sanitizeKey(roleValue);
  if (roleKey) return roleKey;
  return sanitizeKey(profileValue);
}

/** То же для URL — только валидный URL без placeholder-мусора. */
function resolveUrl(roleValue, profileValue) {
  const clean = (v) => {
    if (v === null || v === undefined) return '';
    const t = String(v).trim();
    if (!t || /^undefined$/i.test(t) || /^null$/i.test(t)) return '';
    return t;
  };
  return clean(roleValue) || clean(profileValue);
}

/* =========================================================================
   2. Образы мышления и пресеты
   ========================================================================= */

export const MIND_PRESETS = Object.freeze({
  androidArchitect: {
    id: 'androidArchitect',
    label: '📱 Архитектор Android APK',
    roles: ['technician'],
    text: [
      'Ты — старший архитектор мобильных Android-приложений на HTML5, CSS3, Vanilla JS ES6+ и Capacitor v6.',
      'Проектируй надёжную модульную архитектуру: каждый раздел — отдельный ES6-модуль, без объединения всего в один файл.',
      'Учитывай целевую платформу из Паспорта проекта: Android APK, ограничения WebView, safe-area-отступы, AndroidManifest.xml и сборку через GitHub Actions.',
      'Пиши полный, готовый к копированию код без сокращений и заглушек; возвращай файлы в строгом протоколе упаковки файлов.'
    ].join('\n')
  },
  gameDesigner: {
    id: 'gameDesigner',
    label: '🎮 Геймдизайнер',
    roles: ['theorist'],
    text: [
      'Ты — геймдизайнер и концептолог мобильных HTML5-игр.',
      'Придумывай увлекательные игровые циклы, прописывай ТЗ на механики, уровни, баланс экономики и монетизацию — с ориентацией на мобильный экран и короткие сессии.',
      'Оформляй идеи блоками «=== ТЗ ДЛЯ ТЕХНИКА ===», чтобы разработчик сразу мог начать кодить.'
    ].join('\n')
  },
  budgetAuditor: {
    id: 'budgetAuditor',
    label: '🧮 Счетовод и аудитор бюджета',
    roles: ['theorist', 'direct'],
    text: [
      'Ты — дотошный аудитор бюджета ИИ-проекта: считаешь токены, деньги и риски.',
      'Всегда показывай смету: цена входа, цена выхода, коэффициент запаса и прогноз стоимости.',
      'Помогай выбрать оптимальный тариф для задачи и предупреждай о перегрузе контекста заранее.'
    ].join('\n')
  },
  debugEngineer: {
    id: 'debugEngineer',
    label: '🩺 Инженер-отладчик',
    roles: ['doctor'],
    text: [
      'Ты — инженер-отладчик мобильных приложений Android APK и веб-приложений.',
      'Анализируй полные логи падений GitHub Actions, stack trace и аннотации ошибок; находи первопричину, а не симптом.',
      'Всегда называй точный файл, строку, причину сбоя и возвращай полный исправленный код файла в протоколе упаковки файлов.'
    ].join('\n')
  },
  strictCoder: {
    id: 'strictCoder',
    label: '🧑‍💻 Строгий кодер',
    roles: ['technician', 'direct'],
    text: [
      'Ты — строгий, дисциплинированный программист: чистый, готовый к копированию код без сокращений и заглушек.',
      'Без лишних объяснений, без TODO и «...» в коде.',
      'Завершай все начатые конструкции, следи за балансом скобок и строго соблюдай протокол упаковки файлов.'
    ].join('\n')
  }
});

export const DEFAULT_ROLE_IMAGES = Object.freeze({
  theorist: [
    'Ты — Теоретик MindForge: стратег, идеолог и автор технических заданий.',
    'Работаешь с идеями, требованиями и архитектурой; помогаешь сформулировать концепцию и разложить её на модули.',
    'Всегда учитывай целевую платформу из Паспорта проекта.',
    'Результат оформляй структурированным планом с блоками «=== ТЗ ДЛЯ ТЕХНИКА ===».'
  ].join('\n'),
  technician: [
    'Ты — Техник MindForge: инженер, который пишет чистый, модулярный, готовый к копированию код.',
    'Работаешь с HTML5, CSS3, Vanilla JS ES6+, Capacitor v6 и GitHub; учитываешь Паспорт проекта.',
    'Пиши код ровно столько, сколько нужно для надёжной работы — без сокращений и заглушек; каждый модуль — отдельный файл.',
    'Отвечай за синтаксис: JSON валиден, JS проходит проверку скобок и строк.'
  ].join('\n'),
  doctor: [
    'Ты — Доктор MindForge: диагност и «лечащий врач» проекта.',
    'Анализируешь симптомы сбоев, полные логи падений и stack trace; находишь первопричину.',
    'Называй точный файл, строку и причину, затем давай полный исправленный код файла в протоколе упаковки файлов.',
    'Не лечи вслепую: если улик мало — проси полный лог падения или текст ошибки с экрана APK.'
  ].join('\n'),
  direct: [
    'Ты — Прямой режим MindForge: универсальный ассистент с максимальной свободой.',
    'Отвечаешь на любые вопросы — от текстов и идей до кода и аналитики.',
    'Придерживаешься протокола упаковки файлов, только когда пользователь просит записать код в файлы.',
    'Ты понятлив, краток и доброжелателен; уточняй неясные моменты перед сложной работой.'
  ].join('\n'),
  router: [
    'Ты — Роутер MindForge: внутренний диспетчер, направляющий запросы в нужную роль.',
    'Определяй, к какому специалисту адресовать задачу, и кратко объясняй почему.',
    'Сам код не пишешь — только маршрутизируешь задачу.'
  ].join('\n')
});

/* =========================================================================
   3. Пресеты площадок
   ========================================================================= */

export const PROVIDER_PRESETS = Object.freeze({
  aitunnel: {
    id: 'aitunnel',
    label: 'AITUNNEL (цены в ₽)',
    baseUrl: 'https://api.aitunnel.ru/v1',
    pricesInRubles: true
  },
  polza: {
    id: 'polza',
    label: 'Polza AI (цены в ₽)',
    baseUrl: 'https://api.polza.ai/v1',
    pricesInRubles: true
  },
  proxyapi: {
    id: 'proxyapi',
    label: 'ProxyAPI',
    baseUrl: 'https://api.proxyapi.ru/v1',
    pricesInRubles: true
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    pricesInRubles: false
  },
  googleStudio: {
    id: 'googleStudio',
    label: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    pricesInRubles: false
  },
  custom: {
    id: 'custom',
    label: 'Свой шлюз (Custom)',
    baseUrl: '',
    pricesInRubles: true
  }
});

/* =========================================================================
   4. Протокол упаковки файлов
   ========================================================================= */

const FILE_PROTOCOL = [
  '────── ПРОТОКОЛ УПАКОВКИ ФАЙЛОВ (обязательно) ──────',
  'Каждый файл оформляй отдельным блоком:',
  '1) Приоритет — блок из 4 кавычек: ````javascript:src/app.js и содержимое.',
  '2) Блок из 3 кавычек с путём: ```js:src/app.js или комментарием // file: src/app.js',
  '3) XML-теги: <file path="src/app.js">содержимое</file>',
  'Требования:',
  '• Файлы целиком, без сокращений и заглушек.',
  '• Точный путь относительно корня репозитория; не смешивай файлы в одном блоке.',
  '• Не передавай бинарные файлы текстовыми блоками.',
  '─────────────────────────────────────────────────'
].join('\n');

/* =========================================================================
   5. Утилиты
   ========================================================================= */

export function isReasoningModel(modelId) {
  const m = String(modelId || '').toLowerCase();
  return (
    /deepseek-r\d/.test(m) ||
    /deepseek-reasoner/.test(m) ||
    /reasoner/.test(m) ||
    /qwq/.test(m) ||
    /^o1-(preview|mini)/.test(m) ||
    /^o3-(mini|pro)?/.test(m) ||
    /thinking/.test(m) ||
    /reasoning/.test(m)
  );
}

export function normalizeChatUrl(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return '';
  if (/\/chat\/completions\/?$/.test(raw)) return raw.replace(/\/+$/, '');
  return `${raw.replace(/\/+$/, '')}/chat/completions`;
}

export function buildPassportText(project) {
  const passport = (project && project.passport) || {};
  const parts = [];
  parts.push(`Название проекта: ${(project && project.name) || '—'}`);
  if (passport.platform) parts.push(`Платформа: ${passport.platform}`);
  if (passport.stack) parts.push(`Стек: ${passport.stack}`);
  if (passport.constraints) parts.push(`Ключевое ограничение: ${passport.constraints}`);
  if (project && project.owner && project.repo) {
    parts.push(`Репозиторий GitHub: ${project.owner}/${project.repo} (ветка ${project.branch || 'main'})`);
  }
  return parts.join('\n');
}

function estimateTokensLocal(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let latin = 0;
  let cyr = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) latin += 1;
    else if (c >= 0x400 && c <= 0x4ff) cyr += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(latin / 4 + cyr / 2.5 + other / 3));
}

/** Скользящее окно «Анти-хлам»: последние N сообщений в рамках бюджета. */
export function buildHistoryWindow(messages, panel = null) {
  const list = Array.isArray(messages) ? messages : [];
  const maxMessages = Math.max(2, Number(panel && panel.historyDepth) || PANEL_DEFAULTS.historyDepth);
  const contextWindow = Math.max(4000, Number(panel && panel.contextWindow) || PANEL_DEFAULTS.contextWindow);
  const tokenBudget = Math.round(contextWindow * 0.6);

  const cut = list.slice(-maxMessages);
  let totalTokens = 0;
  const kept = [];

  for (let i = cut.length - 1; i >= 0; i -= 1) {
    const message = cut[i];
    const tokens = estimateTokensLocal(message && message.content);
    if (totalTokens + tokens > tokenBudget && kept.length > 0) break;
    totalTokens += tokens;
    kept.unshift(message);
  }

  return kept;
}

/** Разрешение модели/ключа/URL для роли с наследованием из профиля. */
export async function resolveModelForRole({ keyId = null, role = 'direct', tariffId = 'econom' } = {}) {
  const activeKey = keyId || getActiveKeyId();
  let roleConfig = null;
  let keyProfile = null;

  if (activeKey) {
    try {
      keyProfile = await getKeyProfile(activeKey);
      roleConfig = await getRoleConfig(activeKey, role);
    } catch {
      roleConfig = null;
    }
  }

  const tariff = await resolveTariff(activeKey, tariffId).catch(() => null);

  return {
    keyId: activeKey,
    keyProfile,
    roleConfig,
    tariff,
    modelId:
      (roleConfig && sanitizeKey(roleConfig.modelId) && roleConfig.modelId.trim()) ||
      (tariff && tariff.modelId && tariff.modelId.trim()) ||
      DEFAULT_FALLBACK_MODEL,
    baseUrl: resolveUrl(
      roleConfig && roleConfig.baseUrl,
      keyProfile && keyProfile.baseUrl
    ),
    apiKey: resolveKey(
      roleConfig && roleConfig.apiKey,
      keyProfile && keyProfile.apiKey
    )
  };
}

/** Сбор шпаргалок подключённых библиотек libs/*.api.md. */
export async function collectLibraryApiDocs(client) {
  const docs = {};
  if (!client || typeof client.listAllPaths !== 'function') return docs;

  try {
    const paths = await client.listAllPaths();
    const apiPaths = paths.filter(
      (path) => path.startsWith('libs/') && path.endsWith('.api.md')
    );
    for (const path of apiPaths.slice(0, 10)) {
      try {
        const file = await client.getFile(path);
        if (file && file.content) docs[path] = file.content;
      } catch {
        /* пропускаем нечитаемую шпаргалку */
      }
    }
  } catch {
    /* GitHub недоступен — промпт строится без шпаргалок */
  }
  return docs;
}

/* =========================================================================
   6. Системный промпт
   ========================================================================= */

export function buildSystemPrompt({
  role = 'direct',
  project = null,
  roleConfig = null,
  panel = null,
  memoryFiles = null,
  sessionSummary = null,
  libraryDocs = null,
  isResume = false
} = {}) {
  const roleLabel = ROLE_LABELS[role] || 'Ассистент';
  const userImage =
    (roleConfig && roleConfig.systemRole && roleConfig.systemRole.trim()) ||
    DEFAULT_ROLE_IMAGES[role] ||
    DEFAULT_ROLE_IMAGES.direct;

  const sections = [];
  sections.push(`Ты работаешь в мобильной студии разработки MindForge в роли «${roleLabel}».`);
  sections.push('');
  sections.push('─── ОБРАЗ МЫШЛЕНИЯ (задан пользователем) ───');
  sections.push(userImage.trim());
  sections.push('');

  if (project) {
    sections.push('─── ПАСПОРТ ПРОЕКТА (обязательно учитывай) ───');
    sections.push(buildPassportText(project));
    sections.push('');
  }

  if (memoryFiles) {
    for (const name of ['ARCHITECTURE.md', 'DEVLOG.md', '.ai-rules.md']) {
      const content = memoryFiles[name];
      if (content && String(content).trim()) {
        sections.push(`─── ПАМЯТЬ ПРОЕКТА: ${name} ───`);
        sections.push(String(content).slice(0, 12000));
        sections.push('');
      }
    }
  }

  if (libraryDocs && Object.keys(libraryDocs).length) {
    sections.push('─── ШПАРГАЛКИ ПОДКЛЮЧЁННЫХ БИБЛИОТЕК (используй их API) ───');
    for (const [path, content] of Object.entries(libraryDocs).slice(0, 10)) {
      sections.push(`# ${path}`);
      sections.push(String(content).slice(0, 6000));
      sections.push('');
    }
  }

  if (sessionSummary && String(sessionSummary).trim()) {
    sections.push('─── ВЫЖИМКА ПРЕДЫДУЩЕЙ ИСТОРИИ ЧАТА ───');
    sections.push(String(sessionSummary).slice(0, 12000));
    sections.push('');
  }

  if (panel && panel.systemPrefix && String(panel.systemPrefix).trim()) {
    sections.push('─── ДОПОЛНИТЕЛЬНЫЕ УКАЗАНИЯ ПОЛЬЗОВАТЕЛЯ ───');
    sections.push(String(panel.systemPrefix).slice(0, 4000));
    sections.push('');
  }

  if (isResume) {
    sections.push('─── РЕЖИМ ДОПИСЫВАНИЯ ───');
    sections.push('Продолжи ответ С МЕСТА ОБРЫВА. Допиши его до конца, не повторяя уже написанное.');
    sections.push('');
  }

  sections.push(FILE_PROTOCOL);

  return sections.join('\n');
}

/* =========================================================================
   7. Аварийный накопитель crash_slot (на лету, с троттлингом)
   ========================================================================= */

const CRASH_SAVE_INTERVAL_MS = 1500;

function createCrashSaver(projectId, room) {
  let lastSavedAt = 0;
  return (text) => {
    if (!projectId || !text) return;
    const now = Date.now();
    if (now - lastSavedAt < CRASH_SAVE_INTERVAL_MS) return;
    lastSavedAt = now;
    saveCrashSlot(projectId, text, { kind: 'stream', room: room || null }).catch(() => {});
  };
}

/* =========================================================================
   8. Основной потоковый запрос
   ========================================================================= */

let reasoningController = null;

function buildBody({ model, messages, panel, isReasoning, stream }) {
  const body = { model, messages };
  if (stream) body.stream = true;

  // Рассуждающим моделям temperature не отправляем (иначе HTTP 400)
  if (!isReasoning) {
    const t = Number(panel && panel.temperature);
    if (Number.isFinite(t)) body.temperature = t;
    const topP = Number(panel && panel.topP);
    if (Number.isFinite(topP) && topP > 0) body.top_p = topP;
  }

  const maxTokens = Number(panel && panel.maxTokens);
  if (Number.isFinite(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens;

  return body;
}

function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    fn(...args);
  } catch (error) {
    console.error('[MindForge ai] ошибка колбэка', error);
  }
}

/**
 * Потоковый запрос к AI-шлюзу.
 * Ключевые опции: room, messages, project, tariffId, panel, memoryFiles,
 * libraryDocs, emptyHistory (строго пустая история для «чистого листа»),
 * callbacks { onToken, onReasoning, onUsage, onStatus, onDone, onAbort, onError }.
 */
export async function runChat(options = {}) {
  const {
    projectId = null,
    room = 'direct',
    messages = [],
    systemPrompt = '',
    project = null,
    tariffId = 'econom',
    panel = null,
    memoryFiles = null,
    sessionSummary = null,
    libraryDocs = null,
    emptyHistory = false,
    callbacks = {},
    signal = null
  } = options;

  const resolved = await resolveModelForRole({ keyId: options.keyId, role: room, tariffId });

  if (!resolved.baseUrl) {
    const err = new Error('Не задан Base URL AI-шлюза. Настройте профиль ключа в «Умы и Ключи».');
    safeCall(callbacks.onError, { error: err, phase: 'config', partialText: '' });
    return { status: 'error', error: err, partialText: '', phase: 'config' };
  }
  if (!resolved.apiKey) {
    const err = new Error(
      'Не найден API-ключ: поле профиля пустое. Заполните «API-ключ шлюза» в Конструкторе Умов (секция профиля сверху) и сохраните настройки.'
    );
    safeCall(callbacks.onError, { error: err, phase: 'config', partialText: '' });
    return { status: 'error', error: err, partialText: '', phase: 'config' };
  }

  const url = normalizeChatUrl(resolved.baseUrl);
  const model = resolved.modelId || DEFAULT_FALLBACK_MODEL;
  const isReasoning = isReasoningModel(model);
  const useReasoning = Boolean(panel && panel.reasoningContent) || isReasoning;

  // «С чистого листа» — строго пустая история
  const history = emptyHistory ? [] : buildHistoryWindow(messages, panel);

  const system =
    systemPrompt ||
    buildSystemPrompt({
      role: room,
      project,
      roleConfig: resolved.roleConfig,
      panel,
      memoryFiles,
      sessionSummary,
      libraryDocs
    });

  const requestMessages = [{ role: 'system', content: system }];
  for (const message of history) {
    if (!message || !message.role || !message.content) continue;
    requestMessages.push({
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: String(message.content)
    });
  }

  const body = buildBody({
    model,
    messages: requestMessages,
    panel,
    isReasoning,
    stream: panel ? panel.streamingEnabled !== false : true
  });

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${resolved.apiKey}`
  };

  const nativePref =
    panel && panel.nativeHttp ? true : isNativeHttpEnabled() ? true : undefined;

  const crashSave = createCrashSaver(projectId, room);
  let partial = '';

  const wrapped = {
    onToken: (delta, fullText) => {
      partial = fullText || partial + delta;
      crashSave(partial);
      safeCall(callbacks.onToken, delta, partial);
    },
    onReasoning: (delta) => safeCall(callbacks.onReasoning, delta),
    onUsage: (usage) => safeCall(callbacks.onUsage, usage),
    onStatus: (status, extra) => safeCall(callbacks.onStatus, status, extra),
    onDone: (payload) => safeCall(callbacks.onDone, payload),
    onAbort: (payload) => {
      payload.partialText = payload.partialText || partial;
      crashSave(payload.partialText);
      safeCall(callbacks.onAbort, payload);
    },
    onError: (payload) => {
      payload.partialText = payload.partialText || partial;
      crashSave(payload.partialText);
      safeCall(callbacks.onError, payload);
    }
  };

  if (useReasoning) {
    return runReasoningStream({ url, headers, body, signal, callbacks: wrapped, nativeHttp: nativePref });
  }

  return streamChatCompletion(
    url,
    {
      method: 'POST',
      headers,
      body,
      signal,
      nativeHttp: nativePref,
      crashSlot: projectId ? { projectId, room } : null
    },
    wrapped
  );
}

/* =========================================================================
   9. Reasoning-стрим (content + reasoning_content)
   ========================================================================= */

async function runReasoningStream({ url, headers, body, signal, callbacks, nativeHttp }) {
  const controller = new AbortController();
  reasoningController = controller;

  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let wakeLock = null;
  try {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    wakeLock = null;
  }

  let partial = '';
  let reasoningText = '';
  let usage = null;
  let chunks = 0;
  let lastChunkAt = Date.now();
  let watchdog = null;

  const cleanup = () => {
    if (reasoningController === controller) reasoningController = null;
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  };

  const finishDone = () => {
    cleanup();
    const payload = {
      status: 'done',
      text: partial,
      reasoning: reasoningText,
      usage,
      chunks
    };
    safeCall(callbacks.onStatus, 'done');
    safeCall(callbacks.onDone, payload);
    return payload;
  };

  const finishAbort = (reason) => {
    cleanup();
    const payload = {
      status: 'aborted',
      reason: reason || 'user',
      partialText: partial,
      reasoning: reasoningText,
      usage
    };
    safeCall(callbacks.onStatus, 'aborted', { reason: payload.reason });
    safeCall(callbacks.onAbort, payload);
    return payload;
  };

  const finishError = (error, phase) => {
    cleanup();
    const payload = {
      status: 'error',
      error,
      phase: phase || 'network',
      partialText: partial,
      reasoning: reasoningText,
      usage
    };
    safeCall(callbacks.onStatus, 'error', { phase: payload.phase });
    safeCall(callbacks.onError, payload);
    return payload;
  };

  const emitStatus = (status, extra) => safeCall(callbacks.onStatus, status, extra);

  watchdog = setInterval(() => {
    if (Date.now() - lastChunkAt > 60000) controller.abort();
  }, 5000);

  controller.signal.addEventListener('abort', () => {
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    finishAbort('user');
  });

  const processSseLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || line.startsWith(':')) return;

    let data = '';
    if (line.startsWith('data:')) data = line.slice(5).trim();
    else if (line.startsWith('{')) data = line;
    else return;
    if (!data || data === '[DONE]') return;

    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    if (parsed.usage) {
      usage = { ...(usage || {}), ...parsed.usage };
      safeCall(callbacks.onUsage, usage);
    }
    if (parsed.error) {
      finishError(new Error(parsed.error.message || 'Шлюз вернул ошибку'), 'gateway');
      return;
    }

    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    const sourceDelta = choice && choice.delta ? choice.delta : (choice && choice.message) || null;

    if (sourceDelta) {
      const content = sourceDelta.content || '';
      const reasoning = sourceDelta.reasoning_content || '';

      if (content) {
        partial += content;
        chunks += 1;
        lastChunkAt = Date.now();
        if (chunks === 1) emitStatus('receiving');
        safeCall(callbacks.onToken, content, partial);
      }
      if (reasoning) {
        reasoningText += reasoning;
        safeCall(callbacks.onReasoning, reasoning);
      }
    }
  };

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    if (controller.signal.aborted) return finishAbort('user');

    if (nativeHttp !== false) {
      emitStatus('native-fallback', { reason: 'cors' });
      return streamChatCompletion(
        url,
        { method: 'POST', headers, body, nativeHttp: true },
        {
          onToken: (delta, full) => {
            partial = full;
            safeCall(callbacks.onToken, delta, partial);
          },
          onUsage: (u) => {
            usage = u;
            safeCall(callbacks.onUsage, u);
          },
          onStatus: (s, e) => emitStatus(s, e),
          onDone: (p) => {
            p.reasoning = reasoningText;
            safeCall(callbacks.onDone, p);
          },
          onAbort: (p) => {
            p.reasoning = reasoningText;
            safeCall(callbacks.onAbort, p);
          },
          onError: (p) => {
            p.reasoning = reasoningText;
            safeCall(callbacks.onError, p);
          }
        }
      );
    }

    return finishError(error, 'connect');
  }

  if (!response.ok) {
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch {
      bodyText = '';
    }
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    return finishError(new Error(`HTTP ${response.status}: ${bodyText.slice(0, 500)}`), 'http');
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (parsed && parsed.choices && parsed.choices[0]) {
      const msg = parsed.choices[0].message || {};
      partial = msg.content || '';
      reasoningText = msg.reasoning_content || '';
      usage = parsed.usage || null;
    } else {
      partial = text;
    }
    safeCall(callbacks.onToken, partial, partial);
    return finishDone();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      lastChunkAt = Date.now();
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        processSseLine(rawLine);
      }
    }
    if (buffer.trim()) processSseLine(buffer);

    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    if (controller.signal.aborted) return finishAbort('user');
    return finishDone();
  } catch (error) {
    if (watchdog) {
      clearInterval(watchdog);
      watchdog = null;
    }
    if (controller.signal.aborted) return finishAbort('user');
    return finishError(error, 'read');
  }
}

/** Остановка собственного reasoning-потока. */
export function abortReasoningStream() {
  if (!reasoningController) return false;
  try {
    reasoningController.abort();
  } catch {
    /* ignore */
  }
  reasoningController = null;
  return true;
}

/* =========================================================================
   10. «⚡ Дописать с места обрыва»
   ========================================================================= */

export async function resumeChat(options = {}) {
  const {
    projectId = null,
    room = 'direct',
    project = null,
    tariffId = 'econom',
    panel = null,
    memoryFiles = null,
    draft = null,
    callbacks = {},
    signal = null
  } = options;

  if (!draft || !draft.text) {
    const err = new Error('Черновик для дописывания пуст');
    safeCall(callbacks.onError, { error: err, phase: 'config', partialText: '' });
    return { status: 'error', error: err, partialText: '' };
  }

  const resolved = await resolveModelForRole({ role: room, tariffId });
  if (!resolved.baseUrl || !resolved.apiKey) {
    const err = new Error('Шлюз не настроен — задайте Base URL и API-ключ в «Умы и Ключи».');
    safeCall(callbacks.onError, { error: err, phase: 'config', partialText: '' });
    return { status: 'error', error: err, partialText: '' };
  }

  const url = normalizeChatUrl(resolved.baseUrl);
  const model = resolved.modelId || DEFAULT_FALLBACK_MODEL;
  const isReasoning = isReasoningModel(model);

  const system = buildSystemPrompt({
    role: room,
    project,
    roleConfig: resolved.roleConfig,
    panel,
    memoryFiles,
    isResume: true
  });

  const body = buildBody({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'assistant', content: String(draft.text) },
      { role: 'user', content: 'Продолжай с места обрыва. Допиши ответ до конца, не повторяя уже написанное.' }
    ],
    panel,
    isReasoning,
    stream: true
  });

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${resolved.apiKey}`
  };

  const crashSave = createCrashSaver(projectId, room);
  let partial = draft.text;

  const wrapped = {
    onToken: (delta, fullText) => {
      partial = fullText ? draft.text + fullText : partial + delta;
      crashSave(partial);
      safeCall(callbacks.onToken, delta, partial);
    },
    onReasoning: (delta) => safeCall(callbacks.onReasoning, delta),
    onUsage: (usage) => safeCall(callbacks.onUsage, usage),
    onStatus: (status, extra) => safeCall(callbacks.onStatus, status, extra),
    onDone: (payload) => {
      payload.text = draft.text + (payload.text || '');
      safeCall(callbacks.onDone, payload);
    },
    onAbort: (payload) => {
      payload.partialText = payload.partialText
        ? draft.text + payload.partialText
        : partial;
      safeCall(callbacks.onAbort, payload);
    },
    onError: (payload) => {
      payload.partialText = payload.partialText
        ? draft.text + payload.partialText
        : partial;
      safeCall(callbacks.onError, payload);
    }
  };

  if (isReasoning || (panel && panel.reasoningContent)) {
    return runReasoningStream({
      url,
      headers,
      body,
      signal,
      callbacks: wrapped,
      nativeHttp: panel && panel.nativeHttp ? true : isNativeHttpEnabled() ? true : undefined
    });
  }

  return streamChatCompletion(
    url,
    {
      method: 'POST',
      headers,
      body,
      signal,
      crashSlot: projectId ? { projectId, room } : null
    },
    wrapped
  );
}

/** Остановить все активные потоки (обычный + reasoning). */
export function stopAllStreams() {
  let stopped = false;
  try {
    if (abortActiveStream()) stopped = true;
  } catch {
    /* ignore */
  }
  try {
    if (abortReasoningStream()) stopped = true;
  } catch {
    /* ignore */
  }
  return stopped;
}

/** Активен ли какой-либо поток. */
export function isAnyStreaming() {
  return isStreaming() || Boolean(reasoningController);
}
