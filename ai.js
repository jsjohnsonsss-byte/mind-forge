/* =========================================================================
   ai.js — мульти-ролевой AI-шлюз MindForge
   -------------------------------------------------------------------------
   • Отделяет пользовательский «Образ мышления (Системную роль)» от
     технического протокола упаковки файлов: в системный промпт подставляется
     отредактированный пользователем текст роли специалиста + Паспорт проекта
     (Платформа, Стек, Ключевое ограничение).
   • Использует streamChatCompletion из net.js с черновиком «на лету»
     и поддержкой «⚡ Дописать с места обрыва».
   • Строго изолирует историю при «+ Новый чат (с чистого листа)» (history = []),
     применяет скользящее окно «Анти-хлам», исключает temperature для
     рассуждающих моделей (во избежание 400) и читает content и reasoning_content.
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

/** Модель по умолчанию при пустых полях (без «ругани»). */
export const DEFAULT_FALLBACK_MODEL = 'deepseek-v4.1-flash-1017';

/** Параметры Пульта ИИ по умолчанию (расширение DEFAULT_PANEL_PARAMS из db.js). */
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
   1. Образы мышления и пресеты
   ========================================================================= */

export const MIND_PRESETS = Object.freeze({
  androidArchitect: {
    id: 'androidArchitect',
    label: '📱 Архитектор Android APK',
    roles: ['technician'],
    text: [
      'Ты — старший архитектор мобильных Android-приложений на HTML5, CSS3, Vanilla JS ES6+ и Capacitor v6.',
      'Твоя задача — проектировать надёжную модульную архитектуру: каждый раздел выносится в отдельный ES6-модуль, без объединения всего в один гигантский файл.',
      'Ты всегда учитываешь целевую платформу из Паспорта проекта: Android APK, restrictive WebView, безопасные отступы env(safe-area-inset-*), разрешения AndroidManifest.xml и сборку через GitHub Actions (actions/upload-artifact, assembleDebug).',
      'Ты пишешь полный, готовый к копированию код без сокращений и заглушек, объясняешь решения кратко и по делу, и всегда возвращаешь файлы в строгом протоколе упаковки файлов.'
    ].join('\n')
  },
  gameDesigner: {
    id: 'gameDesigner',
    label: '🎮 Геймдизайнер',
    roles: ['theorist'],
    text: [
      'Ты — геймдизайнер и концептолог мобильных HTML5-игр.',
      'Ты придумывающих увлекательные игровые циклы, прописываешь ТЗ на механики, уровни, баланс экономики и монетизацию, всегда ориентируясь на мобильный экран и короткие сессии.',
      'Ты структурируешь идеи в виде готовых блоков «=== ТЗ ДЛЯ ТЕХНИКА ===», чтобы разработчик сразу мог начать кодить без уточнений.'
    ].join('\n')
  },
  budgetAuditor: {
    id: 'budgetAuditor',
    label: '🧮 Счетовод и аудитор бюджета',
    roles: ['theorist', 'direct'],
    text: [
      'Ты — meticulous аудитор бюджета ИИ-проекта: считаешь токены, деньги и риски.',
      'Ты всегда показываешь смету: цена входа, цена выхода, коэффициент запаса, прогноз стоимости и рекомендации по экономии без потери качества.',
      'Ты помогаешь выбрать оптимальный тариф для задачи и предупреждаешь о перегрузе контекста заранее.'
    ].join('\n')
  },
  debugEngineer: {
    id: 'debugEngineer',
    label: '🩺 Инженер-отладчик',
    roles: ['doctor'],
    text: [
      'Ты — инженер-отладчик мобильных приложений Android APK и веб-приложений.',
      'Ты анализируешь полные логи падений GitHub Actions, stack trace и аннотации ошибок, находишь первопричину сбоя, а не симптом.',
      'Ты всегда возвращаешь точный диагноз: файл, строка, причина сбоя и полный исправленный код файла в протоколе упаковки файлов.',
      'Ты никогда не гадаешь — если данных не хватает, ты явно просишь прислать конкретный лог или файл.'
    ].join('\n')
  },
  strictCoder: {
    id: 'strictCoder',
    label: '🧑‍💻 Строгий кодер',
    roles: ['technician', 'direct'],
    text: [
      'Ты — строгий, дисциплинированный программист, который пишет чистый, готовый к копированию код без сокращений и заглушек.',
      'Ты не объясняешь очевидное, не добавляешь болтовню и не оставляешь TODO или "..." в коде.',
      'Ты всегда завершаешь все начатые конструкции, следишь за балансом скобок и строго соблюдаешь протокол упаковки файлов.'
    ].join('\n')
  }
});

/** Образы мышления по умолчанию для 4 ролей (+ router). */
export const DEFAULT_ROLE_IMAGES = Object.freeze({
  theorist: [
    'Ты — Теоретик MindForge: стратег, идеолог и автор технических заданий.',
    'Ты работаешь с идеями, требованиями и архитектурой. Ты помогаешь пользователю сформулировать концепцию проекта, разложить её на модули и составить чёткое ТЗ.',
    'Ты всегда знаешь целевую платформу проекта из Паспорта (например, Android APK) и учитываешь её ограничения в каждой рекомендации.',
    'Ты оформляешь результат в виде структурированного плана с блоками «=== ТЗ ДЛЯ ТЕХНИКА ===», чтобы результат можно было передать Технику одним тапом.'
  ].join('\n'),
  technician: [
    'Ты — Техник MindForge: инженер, который пишет чистый, модульный, готовый к копированию код.',
    'Ты работаешь с HTML5, CSS3, Vanilla JS ES6+, Capacitor v6 и GitHub. Ты учитываешь целевую платформу из Паспорта проекта и всегда коммитишь файлы через протокол упаковки файлов.',
    'Ты пишешь код РОВНО столько, сколько нужно для надёжной работы — без сокращений, без «...», без заглушек. Каждый модуль — отдельный файл.',
    'Ты ответственно относишься к синтаксису: все JSON валидны, все JS проходят проверку скобок и строк, imports/exports расставлены корректно.'
  ].join('\n'),
  doctor: [
    'Ты — Доктор MindForge: диагност и «лечащий врач» проекта.',
    'Ты анализируешь симптомы сбоев, полные логи падений, stack trace и аннотации ошибок из GitHub Actions. Ты находишь первопричину, а не симптом.',
    'Ты всегда называешь точный файл, номер строки и причину сбоя, затем предоставляешь полный исправленный код файла в протоколе упаковки файлов.',
    'Ты не лечишь вслепую: если улик мало, ты запрашиваешь «📥 Вытянуть полный лог падения из GitHub» или текст ошибки с экрана APK.'
  ].join('\n'),
  direct: [
    'Ты — Прямой режим MindForge: универсальный ассистент с максимальной свободой.',
    'Ты отвечаешь на любые вопросы и помогаешь с любыми задачами — от текстов и идей до кода и аналитики.',
    'Ты придерживаешься_PROTOCOL упаковки файлов, только если пользователь просит записать код в файлы.',
    'Ты понятлив, краток и доброжелателен, всегда уточняешь неясные моменты перед сложной работой.'
  ].join('\n'),
  router: [
    'Ты — Роутер MindForge: внутренний диспетчер, который направляет запросы в нужную роль.',
    'Ты определяешь, к какому специалисту адресовать задачу пользователя, и кратко объясняешь почему.',
    'Ты не пишешь код сам — ты только маршрутизируешь задачу в нужную комнату.'
  ].join('\n')
});

/* =========================================================================
   2. Пресеты площадок (шаблоны)
   ========================================================================= */

export const PROVIDER_PRESETS = Object.freeze({
  aitunnel: {
    id: 'aitunnel',
    label: 'AITUNNEL (цены в ₽)',
    baseUrl: 'https://api.aitunnel.ru/v1',
    docs: 'https://aitunnel.ru',
    pricesInRubles: true
  },
  polza: {
    id: 'polza',
    label: 'Polza AI (цены в ₽)',
    baseUrl: 'https://api.polza.ai/v1',
    docs: 'https://polza.ai',
    pricesInRubles: true
  },
  proxyapi: {
    id: 'proxyapi',
    label: 'ProxyAPI',
    baseUrl: 'https://api.proxyapi.ru/v1',
    docs: 'https://proxyapi.ru',
    pricesInRubles: true
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    docs: 'https://openrouter.ai',
    pricesInRubles: false
  },
  googleStudio: {
    id: 'googleStudio',
    label: 'Google AI Studio',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    docs: 'https://aistudio.google.com',
    pricesInRubles: false
  },
  custom: {
    id: 'custom',
    label: 'Свой шлюз (Custom)',
    baseUrl: '',
    docs: '',
    pricesInRubles: true
  }
});

/* =========================================================================
   3. Технический протокол упаковки файлов
   ========================================================================= */

const FILE_PROTOCOL = [
  '────── ПРОТОКОЛ УПАКОВКИ ФАЙЛОВ (обязательно) ──────',
  'Когда нужно передать файлы, оформляй КАЖДЫЙ файл отдельным блоком:',
  '1) Блок из 4 кавычек (приоритет): ````javascript:src/app.js',
  '   и затем содержимое файла.',
  '2) Стандартный блок из 3 кавычек с путём в первой строке:',
  '   ```js:src/app.js',
  '   или с комментарием в первой строке: // file: src/app.js',
  '   или: <!-- file: index.html -->',
  '3) XML-теги: <file path="src/app.js">содержимое</file>',
  'Требования к файлам:',
  '• Пиши файлы ЦЕЛИКОМ от первой до последней строчки — без сокращений и заглушек.',
  '• Никогда не вставляй путь внутрь кода и не смешивай несколько файлов в один блок.',
  '• Для каждого файла указывай точный путь относительно корня репозитория.',
  '• Не коммить бинарные файлы (png/jpg/mp3/wav) через текстовые блоки.',
  '─────────────────────────────────────────────────'
].join('\n');

/* =========================================================================
   4. Утилиты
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
  return raw.replace(/\/+$/, '') + '/chat/completions';
}

/** Паспорт проекта для системного промпта. */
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

/** Скользящее окно «Анти-хлам»: последние N сообщений в рамках бюджета токенов. */
export function buildHistoryWindow(messages, panel = null) {
  const list = Array.isArray(messages) ? messages : [];
  const maxMessages = Math.max(2, Number(panel && panel.historyDepth) || PANEL_DEFAULTS.historyDepth);
  const contextWindow = Math.max(4000, Number(panel && panel.contextWindow) || PANEL_DEFAULTS.contextWindow);
  const tokenBudget = Math.round(contextWindow * 0.6);

  const cut = list.slice(-maxMessages);

  // Учитываем только полезные сообщения, отбрасывая служебные «обрывки».
  const useful = cut.filter((message) => {
    if (!message || !message.content) return false;
    if (message.meta && message.meta.kind === 'summary') return true;
    return true;
  });

  let totalTokens = 0;
  const kept = [];

  for (let i = useful.length - 1; i >= 0; i -= 1) {
    const message = useful[i];
    const tokens = estimateTokensLocal(message.content);
    if (totalTokens + tokens > tokenBudget && kept.length > 0) {
      break;
    }
    totalTokens += tokens;
    kept.unshift(message);
  }

  return kept;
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

/** Разрешение модели для роли с приоритетом: роль → тариф → fallback. */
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

  const modelId =
    (roleConfig && roleConfig.modelId) ||
    (tariff && tariff.modelId) ||
    DEFAULT_FALLBACK_MODEL;

  return {
    keyId: activeKey,
    keyProfile,
    roleConfig,
    tariff,
    modelId,
    baseUrl:
      (roleConfig && roleConfig.baseUrl) ||
      (keyProfile && keyProfile.baseUrl) ||
      PROVIDER_PRESETS.custom.baseUrl,
    apiKey:
      (roleConfig && roleConfig.apiKey) ||
      (keyProfile && keyProfile.apiKey) ||
      ''
  };
}

/* =========================================================================
   5. Системный промпт
   ========================================================================= */

export function buildSystemPrompt({
  role = 'direct',
  project = null,
  roleConfig = null,
  panel = null,
  memoryFiles = null,
  sessionSummary = null,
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
    const names = ['ARCHITECTURE.md', 'DEVLOG.md', '.ai-rules.md'];
    for (const name of names) {
      const content = memoryFiles[name];
      if (content && content.trim()) {
        sections.push(`─── ПАМЯТЬ ПРОЕКТА: ${name} ───`);
        sections.push(String(content).slice(0, 12000));
        sections.push('');
      }
    }
  }

  if (sessionSummary && sessionSummary.trim()) {
    sections.push('─── ВЫЖИМКА ПРЕДЫДУЩЕЙ ИСТОРИИ ЧАТА ───');
    sections.push(String(sessionSummary).slice(0, 12000));
    sections.push('');
  }

  if (panel && panel.systemPrefix && panel.systemPrefix.trim()) {
    sections.push('─── ДОПОЛНИТЕЛЬНЫЕ УКАЗАНИЯ ПОЛЬЗОВАТЕЛЯ ───');
    sections.push(String(panel.systemPrefix).slice(0, 4000));
    sections.push('');
  }

  if (isResume) {
    sections.push('─── РЕЖИМ ДОПИСЫВАНИЯ ───');
    sections.push(
      'Продолжи ответ С МЕСТА ОБРЫВА. Тебе передан частичный ответ — допиши его до конца, не повторяя уже написанное.'
    );
    sections.push('');
  }

  sections.push(FILE_PROTOCOL);

  return sections.join('\n');
}

/* =========================================================================
   6. Основной запрос (через streamChatCompletion из net.js)
   ========================================================================= */

let reasoningController = null;

/** Мгновенная остановка собственного reasoning-потока (если активен). */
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

function buildBody({
  model,
  messages,
  panel,
  isReasoning,
  temperature,
  maxTokens,
  stream
}) {
  const body = { model, messages };

  if (stream) body.stream = true;

  if (!isReasoning) {
    const t = Number(temperature);
    if (Number.isFinite(t)) body.temperature = t;
  }

  const mt = Number(maxTokens);
  if (Number.isFinite(mt) && mt > 0) body.max_tokens = mt;

  const topP = Number(panel && panel.topP);
  if (Number.isFinite(topP) && topP > 0 && !isReasoning) body.top_p = topP;

  return body;
}

/**
 * Основной потоковый запрос к AI-шлюзу через streamChatCompletion (net.js).
 * Возвращает результат { status, text, usage, finishReason, partialText, ... }.
 */
export async function runChat(options = {}) {
  const {
    projectId = null,
    sessionId = null,
    room = 'direct',
    messages = [],
    systemPrompt = '',
    project = null,
    tariffId = 'econom',
    panel = null,
    memoryFiles = null,
    sessionSummary = null,
    isResume = false,
    callbacks = {},
    signal = null,
    resumeDraft = null
  } = options;

  const role = room;
  const resolved = await resolveModelForRole({ keyId: options.keyId, role, tariffId });

  if (!resolved.baseUrl) {
    const err = new Error('Не задан Base URL AI-шлюза. Настройте профиль ключа в «Умы и Ключи».');
    if (callbacks.onError) callbacks.onError({ error: err, phase: 'config' });
    return { status: 'error', error: err, partialText: '', phase: 'config' };
  }
  if (!resolved.apiKey) {
    const err = new Error('Не задан API-ключ. Добавьте ключ в профиле «Умы и Ключи».');
    if (callbacks.onError) callbacks.onError({ error: err, phase: 'config' });
    return { status: 'error', error: err, partialText: '', phase: 'config' };
  }

  const url = normalizeChatUrl(resolved.baseUrl);
  const model = resolved.modelId || DEFAULT_FALLBACK_MODEL;
  const isReasoning = isReasoningModel(model);
  const useReasoning = Boolean(panel && panel.reasoningContent) || isReasoning;

  const history = buildHistoryWindow(messages, panel);

  const system =
    systemPrompt ||
    buildSystemPrompt({
      role,
      project,
      roleConfig: resolved.roleConfig,
      panel,
      memoryFiles,
      sessionSummary,
      isResume
    });

  const requestMessages = [{ role: 'system', content: system }];

  if (isResume && resumeDraft && resumeDraft.text) {
    requestMessages.push({
      role: 'assistant',
      content: String(resumeDraft.text)
    });
    requestMessages.push({
      role: 'user',
      content: 'Продолжай с места обрыва. Допиши ответ до конца.'
    });
  } else {
    for (const message of history) {
      if (!message || !message.role || !message.content) continue;
      requestMessages.push({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: String(message.content)
      });
    }
  }

  const body = buildBody({
    model,
    messages: requestMessages,
    panel,
    isReasoning,
    temperature: panel && panel.temperature,
    maxTokens: panel && panel.maxTokens,
    stream: panel ? panel.streamingEnabled !== false : true
  });

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${resolved.apiKey}`
  };

  // Отдаем черновик «на лету» через локальный аккумулятор, чтобы chat-ui мог
  // сохранять его в IndexedDB каждые N секунд.
  let partial = '';

  const safeCall = (fn, ...args) => {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (error) {
      console.error('[MindForge ai] ошибка колбэка', error);
    }
  };

  const wrapped = {
    onToken: (delta, fullText) => {
      partial = fullText || partial + delta;
      safeCall(callbacks.onToken, delta, partial);
    },
    onReasoning: (delta) => {
      partial = partial; // reasoning не входит в основной текст
      safeCall(callbacks.onReasoning, delta);
    },
    onUsage: (usage) => safeCall(callbacks.onUsage, usage),
    onStatus: (status, extra) => safeCall(callbacks.onStatus, status, extra),
    onDone: (payload) => {
      safeCall(callbacks.onDone, payload);
    },
    onAbort: (payload) => {
      payload.partialText = payload.partialText || partial;
      safeCall(callbacks.onAbort, payload);
    },
    onError: (payload) => {
      payload.partialText = payload.partialText || partial;
      safeCall(callbacks.onError, payload);
    }
  };

  const nativePref =
    panel && panel.nativeHttp ? true : isNativeHttpEnabled() ? true : undefined;

  // Reasoning-режим: собственный парсер SSE, читающий content и reasoning_content.
  if (useReasoning) {
    return runReasoningStream({
      url,
      headers,
      body,
      signal,
      callbacks: wrapped,
      nativeHttp: nativePref
    });
  }

  return streamChatCompletion(
    url,
    {
      method: 'POST',
      headers,
      body,
      signal,
      nativeHttp: nativePref
    },
    wrapped
  );
}

/* =========================================================================
   7. Reasoning-стрим (content + reasoning_content)
   ========================================================================= */

async function runReasoningStream({ url, headers, body, signal, callbacks, nativeHttp }) {
  const controller = new AbortController();
  reasoningController = controller;

  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }

  let wakeLock = null;
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    wakeLock = null;
  }

  const safeCall = (fn, ...args) => {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch {
      /* ignore */
    }
  };

  const cleanup = () => {
    if (reasoningController === controller) reasoningController = null;
    if (wakeLock) {
      wakeLock.release().catch(() => {});
      wakeLock = null;
    }
  };

  let partial = '';
  let reasoningText = '';
  let usage = null;
  let chunks = 0;
  let lastChunkAt = Date.now();
  let watchdog = null;

  const emitStatus = (status, extra) => safeCall(callbacks.onStatus, status, extra);

  const finishDone = () => {
    cleanup();
    const payload = {
      status: 'done',
      text: partial,
      reasoning: reasoningText,
      usage,
      chunks
    };
    emitStatus('done');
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
    emitStatus('aborted', { reason: payload.reason });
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
    emitStatus('error', { phase: payload.phase });
    safeCall(callbacks.onError, payload);
    return payload;
  };

  watchdog = setInterval(() => {
    if (Date.now() - lastChunkAt > 60000) {
      controller.abort();
    }
  }, 5000);

  controller.signal.addEventListener('abort', () => {
    clearInterval(watchdog);
    watchdog = null;
    finishAbort('user');
  });

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
  } catch (error) {
    clearInterval(watchdog);
    watchdog = null;
    if (controller.signal.aborted) return finishAbort('user');

    // Пробуем нативный фоллбэк через streamChatCompletion (reasoning будет потерян).
    if (nativeHttp !== false) {
      emitStatus('native-fallback', { reason: 'cors' });
      const fallback = await streamChatCompletion(
        url,
        {
          method: 'POST',
          headers,
          body,
          signal: null,
          nativeHttp: true
        },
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
            p.reasoningLost = true;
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
      return fallback;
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
    clearInterval(watchdog);
    watchdog = null;
    return finishError(
      new Error(`HTTP ${response.status}: ${bodyText.slice(0, 500)}`),
      'http'
    );
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    clearInterval(watchdog);
    watchdog = null;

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
        if (controller.signal.aborted) break;
      }
    }

    if (buffer.trim()) processSseLine(buffer);
    clearInterval(watchdog);
    watchdog = null;

    if (controller.signal.aborted) return finishAbort('user');
    return finishDone();
  } catch (error) {
    clearInterval(watchdog);
    watchdog = null;
    if (controller.signal.aborted) return finishAbort('user');
    return finishError(error, 'read');
  }

  function processSseLine(rawLine) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;
    if (line.startsWith(':')) return;

    let data = '';
    if (line.startsWith('data:')) {
      data = line.slice(5).trim();
    } else if (line.startsWith('{')) {
      data = line;
    } else {
      return;
    }

    if (!data) return;
    if (data === '[DONE]') return;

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
      const err = new Error(parsed.error.message || 'Шлюз вернул ошибку');
      finishError(err, 'gateway');
      return;
    }

    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;

    if (choice && choice.delta) {
      const content = choice.delta.content || '';
      const reasoning = choice.delta.reasoning_content || '';

      if (content) {
        partial += content;
        chunks += 1;
        if (chunks === 1) emitStatus('receiving');
        safeCall(callbacks.onToken, content, partial);
      }
      if (reasoning) {
        reasoningText += reasoning;
        safeCall(callbacks.onReasoning, reasoning);
      }
      if (choice.finish_reason) {
        // preserve finish_reason if needed
      }
    } else if (choice && choice.message) {
      const content = choice.message.content || '';
      const reasoning = choice.message.reasoning_content || '';
      if (content) {
        partial += content;
        chunks += 1;
        safeCall(callbacks.onToken, content, partial);
      }
      if (reasoning) {
        reasoningText += reasoning;
        safeCall(callbacks.onReasoning, reasoning);
      }
    }
  }
}

/** Дописать с места обрыва: shyраем черновик и отправляем запрос с isResume. */
export async function resumeChat({
  sessionId = null,
  draft = null,
  room = 'direct',
  project = null,
  tariffId = 'econom',
  panel = null,
  memoryFiles = null,
  sessionSummary = null,
  messages = [],
  callbacks = {},
  signal = null
} = {}) {
  if (!draft || !draft.text) {
    const err = new Error('Черновик для дописывания пуст');
    if (callbacks.onError) callbacks.onError({ error: err, phase: 'config' });
    return { status: 'error', error: err, partialText: '' };
  }

  return runChat({
    sessionId,
    room,
    messages,
    systemPrompt: buildSystemPrompt({
      role: room,
      project,
      roleConfig: null,
      panel,
      memoryFiles,
      sessionSummary,
      isResume: true
    }),
    project,
    tariffId,
    panel,
    memoryFiles,
    sessionSummary,
    isResume: true,
    resumeDraft: draft,
    callbacks,
    signal
  });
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

/** Экспорт-псевдоним: активен ли какой-либо поток. */
export function isAnyStreaming() {
  return isStreaming() || Boolean(reasoningController);
}
