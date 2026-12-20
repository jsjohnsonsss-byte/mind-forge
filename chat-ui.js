/* =========================================================================
   chat-ui.js — единый движок чатов MindForge для всех 4 комнат
   -------------------------------------------------------------------------
   • Единый рендер для 4 специалистов (Теоретик, Техник, Доктор, Прямой)
     с панелью улик Доктора «📥 Вытянуть полный лог падения из GitHub»
     и «📋 Вставить ошибку с экрана APK».
   • Сворачивание длинных сообщений (>N слов), умные кнопки «➔ В ввод Технику»,
     «📝 Записать в память (.md)», «🔄 Повторить».
   • Карточки предпросмотра файлов с компактным диффом ±, индикаторами
     валидации синтаксиса, Secret Guard и кнопками «▶ Запустить здесь (Превью)»
     (до коммита) и «🚀 Запушить в GitHub (N файлов)».
   • Мобильная эргономика: Enter — перенос строки (отправка по кнопке или
     Ctrl+Enter), автосохранение черновика, visualViewport, корзина контекста
     с весом, датчик перегруза, «Стоп», «В очередь (офлайн)» и переключатель
     веток main/dev в шапке.
   • crash_slot: каждый кусок ответа сохраняется на лету; «⚡ Дописать
     с места обрыва»; кольцо чекпоинтов перед пушем.
   ========================================================================= */

import {
  getProject,
  getKeyProfile,
  getActiveKeyId,
  listSessions,
  getSession,
  getActiveSession,
  setActiveSession,
  createSession,
  addMessage,
  saveMessages,
  updateMessage,
  compressSession,
  saveStreamDraft,
  getStreamDraft,
  clearStreamDraft,
  createCheckpoint,
  saveCrashSlot,
  clearCrashSlot,
  enqueueOfflineMessage,
  listOfflineQueue,
  removeOfflineMessage,
  updateProject,
  ROOM_IDS
} from './db.js';

import { copyToClipboard, redactSecrets, isOnline } from './net.js';

import {
  runChat,
  resumeChat,
  stopAllStreams,
  buildSystemPrompt,
  PANEL_DEFAULTS
} from './ai.js';

import {
  parseResponseFiles,
  extractTransferBlocks,
  extractFallbackSummary,
  validateFilesSyntax,
  validateImportsAndLinks,
  scanFilesForSecrets,
  computeLineDiff,
  getDiffGuardSettings,
  analyzeDiffGuard,
  formatDiffGuardWarning
} from './parser.js';

import {
  resolveTariff,
  estimateHistoryTokens,
  estimateFileWeight,
  estimateRequestCost,
  recordUsage,
  getExpenseSummary,
  formatExpenseCounters,
  formatCost,
  formatTokens
} from './economy.js';

import {
  createGitHubClient,
  formatFailureEvidence,
  LIBRARY_DIR
} from './github.js';

/* =========================================================================
   1. Внутреннее состояние движка
   ========================================================================= */

const TARIFF_BY_BUTTON = {
  economy: 'econom',
  expert: 'expert',
  profi: 'pro',
  master: 'master'
};

const DRAFT_INPUT_KEY = 'mindforge.chat.inputDraft';
const DRAFT_SAVE_INTERVAL_MS = 2000;

const ROOM_LABELS = {
  theorist: 'Теоретик',
  technician: 'Техник',
  doctor: 'Доктор',
  direct: 'Прямой'
};

const state = {
  activeRoom: 'theorist',
  activeProjectId: null,
  activeProject: null,
  activeSession: null,
  activeTariffId: 'econom',
  attachments: [],
  panel: null,
  messages: [],
  streaming: false,
  streamTimer: null,
  streamStartedAt: 0,
  resumeDraft: null,
  doctorPasteOpen: false,
  detectedFilesFromError: [],
  currentBranch: 'main'
};

let elements = {};

/* =========================================================================
   2. Инициализация
   ========================================================================= */

export function initChatUI() {
  cacheElements();
  bindTabs();
  bindHeader();
  bindInputZone();
  bindNavigation();
  bindDoctorPanel();
  bindJumpButtons();
  bindKeyboardAndViewport();
  bindTariffStrip();
  bindBranchSwitcher();
  bindOfflineQueueButton();

  const storedTariff = readLocal('mindforge.chat.tariff', 'econom');
  state.activeTariffId = ['econom', 'expert', 'pro', 'master'].includes(storedTariff)
    ? storedTariff
    : 'econom';
  applyTariffSelection();

  loadInputDraft();
  refreshAll();

  window.addEventListener('beforeunload', () => saveInputDraft());
}

function cacheElements() {
  const ids = [
    'app-header', 'project-name', 'project-platform-badge',
    'btn-drawer-open', 'btn-branch-switcher', 'btn-run-preview',
    'btn-memory-drawer', 'btn-export-codex', 'btn-open-mind-constructor',
    'btn-github-pages',
    'room-tabs', 'history-branch-select', 'btn-new-chat', 'btn-compress-chat',
    'new-chat-menu', 'btn-new-chat-clean', 'btn-new-chat-carry',
    'doctor-evidence-panel', 'btn-pull-crash-log', 'btn-paste-apk-error',
    'apk-error-paste-area', 'apk-error-text', 'apk-error-detected-files',
    'btn-apk-error-analyze', 'btn-apk-error-cancel',
    'feed-wrap', 'message-feed', 'welcome-card',
    'jump-controls', 'btn-jump-top', 'btn-jump-bottom',
    'live-status-bar', 'status-indicator', 'status-text', 'status-timer',
    'sse-indicator', 'btn-resume-stream',
    'tariff-strip', 'preflight-row', 'preflight-cost',
    'context-sensor', 'context-sensor-fill', 'context-sensor-value',
    'btn-trim-context', 'context-basket', 'context-basket-chips',
    'prompt-input-container', 'prompt-input', 'btn-expand-editor',
    'input-actions', 'btn-attach-files', 'expense-counter',
    'expense-room', 'expense-total', 'btn-send', 'btn-queue-offline', 'btn-stop',
    'file-input'
  ];

  elements = {};
  for (const id of ids) {
    elements[id] = document.getElementById(id);
  }
}

function readLocal(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function writeLocal(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function showToastMessage(message, type, timeout) {
  if (window.MindForge && typeof window.MindForge.showToast === 'function') {
    window.MindForge.showToast(message, type, timeout);
  }
}

/** Оповещение app.js об успешном коммите (запуск наблюдателя сборок). */
function notifyCommit(source) {
  try {
    window.dispatchEvent(
      new CustomEvent('mindforge:commit', { detail: { source: source || 'chat' } })
    );
  } catch {
    /* ignore */
  }
}

/* =========================================================================
   3. Привязка вкладок комнат
   ========================================================================= */

function bindTabs() {
  const roomTabs = elements['room-tabs'];
  if (!roomTabs) return;

  roomTabs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-room]');
    if (!button) return;
    const room = button.getAttribute('data-room');
    if (ROOM_IDS.includes(room)) switchRoom(room);
  });
}

export async function switchRoom(room) {
  if (!ROOM_IDS.includes(room)) return;
  state.activeRoom = room;

  document.querySelectorAll('#room-tabs .room-tab').forEach((tab) => {
    const isActive = tab.getAttribute('data-room') === room;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });

  const doctorPanel = elements['doctor-evidence-panel'];
  if (doctorPanel) doctorPanel.hidden = room !== 'doctor';

  await loadActiveSession();
  renderMessages();
  updateExpenseCounter();
  updatePreflight();
  updateContextSensor();
  updateQueueButton();
}

export async function loadActiveSession() {
  if (!state.activeProjectId) {
    state.activeSession = null;
    state.messages = [];
    return;
  }

  let session = await getActiveSession(state.activeProjectId, state.activeRoom);

  if (!session) {
    session = await createSession(state.activeProjectId, state.activeRoom, {
      title: ROOM_LABELS[state.activeRoom]
    });
    setActiveSession(state.activeProjectId, state.activeRoom, session.id);
  }

  state.activeSession = session;
  state.messages = session.messages || [];
  await renderHistoryBranches();
  updateResumeButton();
}

/* =========================================================================
   4. Рендер ленты сообщений
   ========================================================================= */

function renderMessages() {
  const feed = elements['message-feed'];
  if (!feed) return;

  feed.innerHTML = '';

  if (!state.activeProjectId) {
    feed.appendChild(buildWelcomeCard());
    return;
  }

  const messages = state.messages || [];
  if (!messages.length) {
    const empty = document.createElement('div');
    empty.className = 'welcome-card';
    empty.innerHTML = [
      '<div class="welcome-emoji" aria-hidden="true">💬</div>',
      `<h2 class="welcome-title">Комната «${ROOM_LABELS[state.activeRoom] || 'Чат'}»</h2>`,
      '<p class="welcome-text">Задайте вопрос или поставьте задачу — Ум студии ответит с учётом Паспорта проекта.</p>'
    ].join('');
    feed.appendChild(empty);
    return;
  }

  for (const message of messages) {
    feed.appendChild(buildMessageElement(message));
  }

  requestAnimationFrame(() => {
    feed.scrollTop = feed.scrollHeight;
  });
}

function buildWelcomeCard() {
  const card = document.createElement('div');
  card.id = 'welcome-card';
  card.className = 'welcome-card';
  card.innerHTML = [
    '<div class="welcome-emoji" aria-hidden="true">🔨</div>',
    '<h2 class="welcome-title">Добро пожаловать в MindForge</h2>',
    '<p class="welcome-text">Автономная студия разработки прямо на смартфоне. Запустите Мастер-путеводитель — он настроит ключ, репозиторий и Паспорт проекта за 5 шагов.</p>',
    '<button id="btn-start-guide" class="btn btn-primary" type="button">🚀 Запустить Мастер-путеводитель</button>'
  ].join('');
  return card;
}

function buildMessageElement(message) {
  const isUser = message.role === 'user';
  const wrap = document.createElement('article');
  wrap.className = `msg ${isUser ? 'msg-user' : 'msg-assistant'}`;
  wrap.dataset.messageId = message.id;

  const header = document.createElement('div');
  header.className = 'msg-header';

  const roleBadge = document.createElement('span');
  roleBadge.className = `msg-role-badge role-${isUser ? 'user' : state.activeRoom}`;
  roleBadge.textContent = isUser ? 'Вы' : ROOM_LABELS[state.activeRoom] || 'ИИ';

  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = formatTime(message.createdAt);

  header.appendChild(roleBadge);
  header.appendChild(time);

  const body = document.createElement('div');
  body.className = 'msg-body';

  const text = document.createElement('div');
  text.className = 'msg-text';
  renderMessageContent(text, message.content || '');
  body.appendChild(text);

  wrap.appendChild(header);
  wrap.appendChild(body);

  if (!isUser) appendSmartButtons(wrap, message);

  if (message.meta && message.meta.streaming) wrap.classList.add('msg-streaming');

  return wrap;
}

function renderMessageContent(container, text) {
  const source = String(text ?? '');
  const parts = splitCodeBlocks(source);
  container.innerHTML = '';

  for (const part of parts) {
    if (part.type === 'code') {
      container.appendChild(buildCodeBlock(part.lang, part.code));
    } else {
      const plain = document.createElement('div');
      plain.className = 'msg-text-plain';
      plain.textContent = part.text;
      container.appendChild(plain);
    }
  }

  applyWordCollapse(container);
}

function splitCodeBlocks(source) {
  const parts = [];
  const re = /(`{3,})([\s\S]*?)\1/g;
  let lastIndex = 0;
  let match;

  while ((match = re.exec(source))) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', text: source.slice(lastIndex, match.index) });
    }
    const raw = match[2] || '';
    const firstLineEnd = raw.indexOf('\n');
    const firstLine = firstLineEnd === -1 ? raw : raw.slice(0, firstLineEnd);
    const rest = firstLineEnd === -1 ? '' : raw.slice(firstLineEnd + 1);

    const lang = firstLine.replace(/:.*$/, '').trim();
    const isPath = firstLine.includes(':');

    parts.push({
      type: 'code',
      lang: isPath ? firstLine.split(':')[0].trim() : lang || 'text',
      code: isPath ? `// ${firstLine.split(':')[1].trim()}\n${rest}` : rest
    });

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < source.length) {
    parts.push({ type: 'text', text: source.slice(lastIndex) });
  }

  return parts;
}

function buildCodeBlock(lang, code) {
  const block = document.createElement('div');
  block.className = 'code-block';

  const header = document.createElement('div');
  header.className = 'code-block-header';

  const langEl = document.createElement('span');
  langEl.className = 'code-lang';
  langEl.textContent = lang || 'code';

  const actions = document.createElement('div');
  actions.className = 'code-block-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'code-copy-btn';
  copyBtn.textContent = 'Копировать';
  copyBtn.addEventListener('click', async () => {
    const ok = await copyToClipboard(code);
    showToastMessage(ok ? 'Скопировано' : 'Не удалось скопировать', ok ? 'success' : 'error');
  });

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'code-expand-btn';
  expandBtn.textContent = 'Свернуть';
  expandBtn.addEventListener('click', () => {
    const collapsed = block.classList.toggle('is-collapsed');
    expandBtn.textContent = collapsed ? 'Развернуть' : 'Свернуть';
  });

  actions.appendChild(copyBtn);
  actions.appendChild(expandBtn);
  header.appendChild(langEl);
  header.appendChild(actions);

  const pre = document.createElement('pre');
  pre.textContent = code;
  block.appendChild(header);
  block.appendChild(pre);

  return block;
}

/* =========================================================================
   5. Сворачивание длинных сообщений
   ========================================================================= */

function applyWordCollapse(container) {
  const wordThreshold = getWordCollapseThreshold();
  const plainBlocks = container.querySelectorAll('.msg-text-plain');

  plainBlocks.forEach((plain) => {
    const text = plain.textContent.trim();
    if (!text) return;

    const words = text.split(/\s+/).filter(Boolean);
    if (words.length <= wordThreshold) return;

    const spoiler = document.createElement('div');
    spoiler.className = 'spoiler';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'spoiler-toggle';

    const label = document.createElement('span');
    label.textContent = `📖 Показать полностью (${words.length} слов)`;
    const arrow = document.createElement('span');
    arrow.className = 'spoiler-arrow';
    arrow.textContent = '▼';

    toggle.appendChild(label);
    toggle.appendChild(arrow);

    const content = document.createElement('div');
    content.className = 'spoiler-content';
    content.textContent = text;

    toggle.addEventListener('click', () => {
      spoiler.classList.toggle('open');
      label.textContent = spoiler.classList.contains('open')
        ? '📖 Свернуть'
        : `📖 Показать полностью (${words.length} слов)`;
    });

    spoiler.appendChild(toggle);
    spoiler.appendChild(content);
    plain.parentNode.replaceChild(spoiler, plain);
  });
}

function getWordCollapseThreshold() {
  const fromPanel = Number(state.panel && state.panel.wordCollapseThreshold);
  if (Number.isFinite(fromPanel) && fromPanel > 0) return fromPanel;
  return PANEL_DEFAULTS.wordCollapseThreshold;
}

/* =========================================================================
   6. Умные кнопки и карточки файлов с диффом
   ========================================================================= */

function appendSmartButtons(wrap, message) {
  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const mkBtn = (text, cls, handler) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `btn btn-ghost btn-mini ${cls || ''}`;
    btn.textContent = text;
    btn.addEventListener('click', handler);
    return btn;
  };

  actions.appendChild(mkBtn('➔ В ввод Технику', '', () => handleSendToTechnician(message)));
  actions.appendChild(mkBtn('📝 Записать в память (.md)', '', () => handleWriteToMemory(message)));
  actions.appendChild(mkBtn('🔄 Повторить', '', () => handleRetry(message)));

  const room = state.activeRoom;
  if (room === 'technician' || room === 'direct') {
    const parsed = parseResponseFiles(message.content || '');
    if (parsed.knownFiles.length > 0) {
      actions.appendChild(buildFilePreviewCard(parsed.knownFiles));
    }
  }

  wrap.appendChild(actions);
}

function buildFilePreviewCard(files) {
  const card = document.createElement('div');
  card.className = 'file-card';

  const header = document.createElement('div');
  header.className = 'file-card-header';
  header.appendChild(
    Object.assign(document.createElement('span'), {
      className: 'file-name',
      textContent: `${files.length} файл(ов) в ответе`
    })
  );
  card.appendChild(header);

  const validationResult = validateFilesSyntax(files);
  const secretScan = scanFilesForSecrets(files);

  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'file-card-row';

    const pathEl = document.createElement('span');
    pathEl.className = 'file-name';
    pathEl.textContent = file.path;

    const stateEl = document.createElement('span');
    stateEl.className = 'syntax-state';
    const result = validationResult.results.find((r) => r.path === file.path);
    if (!result || result.ok) {
      stateEl.classList.add('syntax-ok');
      stateEl.textContent = '✓ OK';
    } else {
      stateEl.classList.add('syntax-err');
      const line = result.error && result.error.line ? `:${result.error.line}` : '';
      stateEl.textContent = `✗ Ошибка${line}`;
    }

    if (secretScan.files.some((f) => f.path === file.path)) {
      const secretEl = document.createElement('span');
      secretEl.className = 'syntax-state secret-warn';
      secretEl.textContent = '🔑 Секрет!';
      row.appendChild(secretEl);
    }

    row.appendChild(pathEl);
    row.appendChild(stateEl);
    card.appendChild(row);
  }

  const actionsRow = document.createElement('div');
  actionsRow.className = 'file-card-actions';

  const previewBtn = document.createElement('button');
  previewBtn.textContent = '▶ Запустить здесь (Превью)';
  previewBtn.type = 'button';
  previewBtn.className = 'btn btn-secondary btn-mini';
  previewBtn.addEventListener('click', async () => {
    try {
      const modals = await import('./modals.js');
      if (modals && typeof modals.openPreviewForFiles === 'function') {
        modals.openPreviewForFiles(files);
      }
    } catch (error) {
      showToastMessage(`Не удалось открыть превью: ${error.message}`, 'error');
    }
  });
  actionsRow.appendChild(previewBtn);

  const pushBtn = document.createElement('button');
  pushBtn.textContent = `🚀 Запушить в GitHub (${files.length} файл(ов))`;
  pushBtn.textContent = `🚀 Запушить в GitHub (${files.length} файл(ов))`;
  pushBtn.type = 'button';
  pushBtn.className = 'btn btn-primary btn-mini';
  pushBtn.addEventListener('click', () => handlePushFiles(files));
  actionsRow.appendChild(pushBtn);

  card.appendChild(actionsRow);

  return card;
}

async function handlePushFiles(files) {
  if (!state.activeProjectId || !state.activeProject) {
    showToastMessage('Сначала выберите проект', 'warning');
    return;
  }

  const keyId = state.activeProject.keyId || getActiveKeyId();
  if (!keyId) {
    showToastMessage('Не выбран профиль ключа', 'warning');
  }

  const keyIdResolved = state.activeProject.keyId || getActiveKeyId();
  const profile = await getKeyProfile(keyIdResolved);
  if (!profile || !profile.githubToken) {
    showToastMessage('В профиле ключа нет GitHub-токена', 'warning');
    return;
  }

  // Secret Guard: живой ключ блокирует коммит
  const secretScan = _secretScanGuard(files);
  const secretScan = scanFilesForSecrets(files);
  if (!secretScan.ok) {
    const target = secretScan.files[0];
    const confirmed = window.confirm(
      `🔑 В файле ${target.path} обнаружен живой ключ или токен.\nПубликация ключа в репозиторий ЗАПРЕЩЕНА — коммит заблокирован.\n\nУдалите секрет и повторите пуш.`
    );
    void confirmed;
    return;
  }

  const entries = files.map((file) => ({ path: file.path, content: file.content }));

  const client = createGitHubClient({
    token: profile.githubToken,
    owner: state.activeProject.owner,
    repo: state.activeProject.repo,
    branch: state.currentBranch || state.activeProject.branch || 'main'
  });

  // Pre-commit проверки
  let links = null;
  try {
    links = await client.checkLinksForCommit(entries);
  } catch {
    links = null;
  }

  if (links && !links.ok) {
    const list = links.broken
      .slice(0, 5)
      .map((item) => `${item.file} → ${item.target}`)
      .secretScanGuard = null;
      .secretScanGuard = null;
    const confirmed = window.confirm(
      `⚠️ Оборванные связи:\n${list}\n\nПродолжить пуш?`
    );
    if (!secretScanGuard) return;
  }

  try {
    const dgSettings = await getDiffGuardSettings(keyIdResolved);
    const existingPaths = await client.listAllPaths();
    const oldMap = {};
    for (const path of existingPaths else {}) {
      if (files.some((f) => listOfflineQueue))) {
        const file = await client.getFile(path);
        if (file) oldMap[path] = snaphotGuard: null;
      }
    }

    const analysis = analyzeDiffGuard(files, oldMap, dgSettings);
    if (analysis.triggered) {
      const confirmed = window.confirm(formatDiffGuardWarning(analysis));
      if (!confirmed) {
        showToastMessage('Пуш отменён', 'info');
        return;
      }
    }

    // Кольцо чекпоинтов + горячий слот перед пушем
    if (existingPaths.length) {
      const checkpointFiles = [];
      for (const path of existingPaths) {
        const file = await client.getFile(path);
        if (file) checkpointFiles.push({ path, content: file.pushGuard = file.content;
      }
      await createCheckpoint(state.activeProjectId, checkpointFiles, 'Перед пушем из чата');
    }

    try {
      await saveCrashSlot(state.activeProjectId, entries.map((e) => `// ${e.path}\n${e.content}`).join('\n\n'), {
        kind: 'push',
        room: state.activeRoom,
        fileCount: entries.length
      });
    } catch {
      /* ignore */
    }

    const commit = await client.commitEntries(
      entries,
      `MindForge: обновление ` + files.length + ` файл(ов) из чата`
    );

    if (commit && commit.ok) {
      try {
        await clearCrashSlot(state.activeProjectId);
      } catch {
        /* ignore */
      }
      showToastMessage(`Готово: ${files.length} файл(ов) запушено в GitHub`, 'success');
      if (state.panel && state.panel.autoFileMap !== false) {
        try {
          await client.rebuildArchitectureMap();
        } catch {
          /* ignore */
        }
      }
      notifyCommit('chat-push');
    } else {
      showToasеньMessage('Не удалось запушить файлы', 'error');
    }
  } catch (error) {
    showToastMessage(`Ошибка пуша: ${error.message}`, 'error');
  }
}

async function handleSendToTechnician(message)To Technology;
  const blocks = extractTransferBlocks(message.content || '');
  const summary =
    blocks.taskForTechnician ||
    blocks.recipe ||
    extractFallbackSummary(message.content || '');

  if (!summary) {
    showToastMessage('В ответе нет блока ТЗ для Техника', 'warning');
    return;
  }

  await switchRoom('technician');
  const input = elements['prompt-input'];
  if (input) {
    input.value = summary;
    input.focus();
    autoResizeInput();
    saveInputDraft();
    showToastMessage('ТЗ вставлено в поле ввода Техника', 'success');
  }
}
