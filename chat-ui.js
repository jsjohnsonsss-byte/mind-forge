/* =========================================================================
   chat-ui.js — единый движок чатов MindForge для всех 4 комнат
   -------------------------------------------------------------------------
   • 4 изолированные комнаты (Теоретик, Техник, Доктор, Прямой) с панелью
     улик Доктора и сворачиванием длинных сообщений (>N слов).
   • Умные кнопки: «➔ В ввод Технику» (ТЗ и код передаются ЦЕЛИКОМ),
     «📝 Записать в память», «🔄 Повторить».
   • Карточка файлов: вкладки «📄 Все файлы» / «± Только изменения»,
     валидация, Secret Guard, «▶ Запустить здесь (Превью)», «🚀 Запушить
     в GitHub» и «⏪ Rollback» после успешного коммита.
   • Кнопка «■ Стоп» видна всё время стриминга и жёстко сбрасывает
     зависший запрос — приложение не запирается.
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
  restoreCheckpoint,
  saveCrashSlot,
  clearCrashSlot,
  enqueueOfflineMessage,
  listOfflineQueue,
  removeOfflineMessage,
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

import { createGitHubClient, formatFailureEvidence } from './github.js';

/* =========================================================================
   1. Состояние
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
  currentBranch: 'main',
  cleanSlate: false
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
  bindOfflineQueue();

  const storedTariff = readLocal('mindforge.chat.tariff', 'econom');
  state.activeTariffId = ['econom', 'expert', 'pro', 'master'].includes(storedTariff)
    ? storedTariff
    : 'econom';
  applyTariffSelection();

  loadInputDraft();
  setStreamingUI(false);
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
    'feed-wrap', 'message-feed',
    'jump-controls', 'btn-jump-top', 'btn-jump-bottom',
    'live-status-bar', 'status-indicator', 'status-text', 'status-timer',
    'sse-indicator', 'btn-resume-stream',
    'tariff-strip', 'preflight-cost',
    'context-sensor', 'context-sensor-fill', 'context-sensor-value',
    'btn-trim-context', 'context-basket', 'context-basket-chips',
    'prompt-input-container', 'prompt-input', 'btn-expand-editor',
    'input-actions', 'btn-attach-files', 'expense-counter',
    'expense-room', 'expense-total', 'btn-send', 'btn-queue-offline',
    'btn-stop', 'file-input'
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
   3. Переключение «Отправить» ↔ «Стоп» и жёсткий сброс
   ========================================================================= */

function setStreamingUI(streaming) {
  const sendBtn = elements['btn-send'];
  const stopBtn = elements['btn-stop'];

  if (sendBtn) {
    sendBtn.hidden = streaming;
  }
  if (stopBtn) {
    stopBtn.hidden = !streaming;
  }
}

/** Жёсткий сброс стриминга: останавливает потоки и разблокирует ввод. */
function forceStreamingReset() {
  try {
    stopAllStreams();
  } catch {
    /* ignore */
  }

  state.streaming = false;
  stopStreamTimer();
  updateStatus('idle');
  updateResumeButton();
  setStreamingUI(false);
}

/* =========================================================================
   4. Комнаты
   ========================================================================= */

function bindTabs() {
  const roomTabs = elements['room-tabs'];
  if (!roomTabs) return;

  roomTabs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-room]');
    if (!button) return;
    const room = button.getAttribute('data-room');
    if (ROOM_IDS.includes(room)) {
      switchRoom(room);
    }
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
  if (doctorPanel) {
    doctorPanel.hidden = room !== 'doctor';
  }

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
   5. Рендер ленты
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

  if (!isUser) {
    appendSmartButtons(wrap, message);
  }

  if (message.meta && message.meta.streaming) {
    wrap.classList.add('msg-streaming');
  }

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
    showToastMessage(ok ? 'Скопировано в буфер обмена' : 'Не удалось скопировать', ok ? 'success' : 'error');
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
   6. Сворачивание длинных сообщений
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

    if (plain.parentNode) {
      plain.parentNode.replaceChild(spoiler, plain);
    }
  });
}

function getWordCollapseThreshold() {
  const fromPanel = Number(state.panel && state.panel.wordCollapseThreshold);
  if (Number.isFinite(fromPanel) && fromPanel > 0) return fromPanel;
  return PANEL_DEFAULTS.wordCollapseThreshold;
}

/* =========================================================================
   7. Умные кнопки и карточка файлов
   ========================================================================= */

function appendSmartButtons(wrap, message) {
  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const mkBtn = (text, handler) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-ghost btn-mini';
    btn.textContent = text;
    btn.addEventListener('click', handler);
    return btn;
  };

  actions.appendChild(mkBtn('➔ В ввод Технику', () => handleSendToTechnician(message)));
  actions.appendChild(mkBtn('📝 Записать в память (.md)', () => handleWriteToMemory(message)));
  actions.appendChild(mkBtn('🔄 Повторить', () => handleRetry(message)));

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

  const name = document.createElement('span');
  name.className = 'file-name';
  name.textContent = `${files.length} файл(ов) в ответе`;
  header.appendChild(name);
  card.appendChild(header);

  const tabsRow = document.createElement('div');
  tabsRow.className = 'file-card-actions';
  tabsRow.style.borderTop = '0';
  tabsRow.style.paddingBottom = '2px';

  const tabFiles = document.createElement('button');
  tabFiles.type = 'button';
  tabFiles.className = 'btn btn-ghost btn-mini';
  tabFiles.textContent = `📄 Все файлы (${files.length})`;

  const tabDiff = document.createElement('button');
  tabDiff.type = 'button';
  tabDiff.className = 'btn btn-ghost btn-mini';
  tabDiff.textContent = '± Только изменения';

  tabsRow.appendChild(tabFiles);
  tabsRow.appendChild(tabDiff);
  card.appendChild(tabsRow);

  const filesView = document.createElement('div');
  const validationResult = validateFilesSyntax(files);
  const secretScan = scanFilesForSecrets(files);
  const secretPaths = new Set(secretScan.files.map((f) => f.path));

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

    row.appendChild(pathEl);
    if (secretPaths.has(file.path)) {
      const secretEl = document.createElement('span');
      secretEl.className = 'syntax-state secret-warn';
      secretEl.textContent = '🔑 Секрет';
      row.appendChild(secretEl);
    }
    row.appendChild(stateEl);
    filesView.appendChild(row);
  }
  card.appendChild(filesView);

  const diffView = document.createElement('div');
  diffView.hidden = true;
  const diffPlaceholder = document.createElement('div');
  diffPlaceholder.className = 'form-hint';
  diffPlaceholder.textContent = 'Загружаем отличия от репозитория…';
  diffView.appendChild(diffPlaceholder);
  card.appendChild(diffView);

  const selectTab = (showDiff) => {
    filesView.hidden = showDiff;
    diffView.hidden = !showDiff;
    tabFiles.classList.toggle('btn-primary', !showDiff);
    tabDiff.classList.toggle('btn-primary', showDiff);
    tabFiles.classList.toggle('btn-ghost', showDiff);
    tabDiff.classList.toggle('btn-ghost', !showDiff);
  };

  tabFiles.addEventListener('click', () => selectTab(false));
  tabDiff.addEventListener('click', () => selectTab(true));
  selectTab(false);

  loadDiffsInto(diffView, files, tabDiff);

  const actionsRow = document.createElement('div');
  actionsRow.className = 'file-card-actions';

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'btn btn-secondary btn-mini';
  previewBtn.textContent = '▶ Запустить здесь (Превью)';
  previewBtn.addEventListener('click', async () => {
    try {
      const modals = await import('./modals.js');
      if (modals && typeof modals.openPreviewForFiles === 'function') {
        modals.openPreviewForFiles(files);
      } else {
        showToastMessage('Модуль превью недоступен', 'error');
      }
    } catch (error) {
      showToastMessage(`Не удалось открыть превью: ${error.message}`, 'error');
    }
  });
  actionsRow.appendChild(previewBtn);

  const pushBtn = document.createElement('button');
  pushBtn.type = 'button';
  pushBtn.className = 'btn btn-primary btn-mini';
  pushBtn.textContent = `🚀 Запушить в GitHub (${files.length} файл(ов))`;
  pushBtn.addEventListener('click', () => handlePushFiles(files, card, actionsRow, pushBtn));
  actionsRow.appendChild(pushBtn);

  card.appendChild(actionsRow);

  return card;
}

function loadDiffsInto(diffView, files, tabDiff) {
  (async () => {
    if (!state.activeProjectId || !state.activeProject) {
      diffView.textContent = 'Проект не выбран — дифф недоступен.';
      return;
    }

    const keyId = state.activeProject.keyId || getActiveKeyId();
    if (!keyId) {
      diffView.textContent = 'Нет профиля ключа — дифф недоступен.';
      return;
    }

    let profile;
    try {
      profile = await getKeyProfile(keyId);
    } catch {
      return;
    }
    if (!profile || !profile.githubToken) {
      diffView.textContent = 'Нет GitHub-токена — дифф недоступен.';
      return;
    }

    const client = createGitHubClient({
      token: profile.githubToken,
      owner: state.activeProject.owner,
      repo: state.activeProject.repo,
      branch: state.currentBranch || state.activeProject.branch || 'main'
    });

    const diffs = [];
    for (const file of files) {
      try {
        const existing = await client.getFile(file.path);
        if (!existing) continue;
        const diff = computeLineDiff(existing.content, file.content);
        if (diff.changedCount > 0) {
          diffs.push({ path: file.path, diff });
        }
      } catch {
        /* новый файл или недоступен — диффа нет */
      }
    }

    diffView.innerHTML = '';

    if (!diffs.length) {
      tabDiff.textContent = '± Нет изменений';
      const noChanges = document.createElement('div');
      noChanges.className = 'form-hint';
      noChanges.textContent = 'Изменений относительно репозитория нет — все файлы новые.';
      diffView.appendChild(noChanges);
      return;
    }

    const totalAdd = diffs.reduce((sum, d) => sum + d.diff.additions, 0);
    const totalDel = diffs.reduce((sum, d) => sum + d.diff.deletions, 0);
    tabDiff.textContent = `± Только изменения (+${totalAdd}/−${totalDel})`;

    for (const item of diffs) {
      const label = document.createElement('div');
      label.className = 'form-hint';
      label.textContent = item.path;
      diffView.appendChild(label);

      const pre = document.createElement('pre');
      for (const line of item.diff.lines) {
        const span = document.createElement('span');
        span.className = `diff-line diff-${line.type}`;
        span.textContent = line.text;
        pre.appendChild(span);
        pre.appendChild(document.createTextNode('\n'));
      }
      diffView.appendChild(pre);
    }
  })();
}

async function handlePushFiles(files, card, actionsRow, pushBtn) {
  if (!state.activeProjectId || !state.activeProject) {
    showToastMessage('Сначала выберите проект', 'warning');
    return;
  }

  const keyId = state.activeProject.keyId || getActiveKeyId();
  if (!keyId) {
    showToastMessage('Не выбран профиль ключа', 'warning');
    return;
  }

  const profile = await getKeyProfile(keyId);
  if (!profile || !profile.githubToken) {
    showToastMessage('В профиле ключа нет GitHub-токена', 'warning');
    return;
  }

  const secretScan = scanFilesForSecrets(files);
  if (!secretScan.ok) {
    const target = secretScan.files[0];
    showToastMessage(
      `🔑 В файле ${target.path} обнаружен живой ключ — коммит заблокирован. Удалите секрет.`,
      'error',
      8000
    );
    return;
  }

  const validation = validateFilesSyntax(files);
  if (!validation.ok) {
    const errorFile = validation.errors[0];
    const line = errorFile.error && errorFile.error.line ? ` (строка ${errorFile.error.line})` : '';
    const confirmed = window.confirm(
      `⚠️ Синтаксическая ошибка в ${errorFile.path}${line}:\n${errorFile.error.message}\n\nВсё равно запушить в GitHub?`
    );
    if (!confirmed) return;
  }

  const entries = files.map((file) => ({ path: file.path, content: file.content }));

  try {
    const client = createGitHubClient({
      token: profile.githubToken,
      owner: state.activeProject.owner,
      repo: state.activeProject.repo,
      branch: state.currentBranch || state.activeProject.branch || 'main'
    });

    const repoState = await client.getRepoCodeMap();
    const links = validateImportsAndLinks(entries, repoState.paths, {
      repoFilesMap: repoState.filesMap
    });

    if (!links.ok) {
      const parts = [];
      for (const item of links.broken.slice(0, 5)) {
        parts.push(`${item.file} → ${item.target}`);
      }
      for (const violation of links.orderViolations.slice(0, 3)) {
        parts.push(`${violation.file}: ${violation.reason}`);
      }
      const confirmed = window.confirm(
        `⚠️ Оборванные связи или нарушение порядка библиотек:\n${parts.join('\n')}\n\nПродолжить пуш?`
      );
      if (!confirmed) return;
    }
    if (links.orphans.length) {
      showToastMessage(
        `⚠️ Сироты после рефакторинга: ${links.orphans.slice(0, 3).join(', ')}`,
        'warning',
        6000
      );
    }

    const dgSettings = await getDiffGuardSettings(keyId);
    const oldFiles = [];
    for (const file of files) {
      if (repoState.filesMap[file.path] !== undefined) {
        oldFiles.push({ path: file.path, content: repoState.filesMap[file.path] });
      }
    }

    const analysis = analyzeDiffGuard(files, oldFiles, dgSettings);
    if (analysis.triggered) {
      const confirmed = window.confirm(formatDiffGuardWarning(analysis));
      if (!confirmed) {
        showToastMessage('Пуш отменён — вернитесь к полному коду', 'info');
        return;
      }
    }

    let checkpoint = null;
    if (repoState.paths.length) {
      const checkpointFiles = [];
      for (const path of repoState.paths) {
        const content = repoState.filesMap[path];
        if (content !== undefined) {
          checkpointFiles.push({ path, content });
        } else {
          try {
            const file = await client.getFile(path);
            if (file) checkpointFiles.push({ path, content: file.content });
          } catch {
            /* недоступен для снапшота */
          }
        }
      }
      if (checkpointFiles.length) {
        checkpoint = await createCheckpoint(
          state.activeProjectId,
          checkpointFiles,
          'Перед пушем из чата'
        );
      }
    }

    try {
      await saveCrashSlot(
        state.activeProjectId,
        entries.map((entry) => `// ${entry.path}\n${entry.content}`).join('\n\n'),
        { kind: 'push', room: state.activeRoom, fileCount: entries.length }
      );
    } catch {
      /* лучшая попытка */
    }

    pushBtn.disabled = true;
    showToastMessage('Отправка файлов в GitHub…', 'info');

    const commit = await client.commitEntries(
      entries,
      `MindForge: обновление ${files.length} файл(ов) из чата`
    );

    pushBtn.disabled = false;

    if (commit && commit.ok) {
      try {
        await clearCrashSlot(state.activeProjectId);
      } catch {
        /* ignore */
      }

      const rebasedNote = commit.rebased ? ' (выполнен авто-ребейз)' : '';
      showToastMessage(
        `Готово: ${files.length} файл(ов) запушено в GitHub${rebasedNote}`,
        'success'
      );

      if (checkpoint && actionsRow && !actionsRow.querySelector('.btn-rollback')) {
        const rollbackBtn = document.createElement('button');
        rollbackBtn.type = 'button';
        rollbackBtn.className = 'btn btn-warning btn-mini btn-rollback';
        rollbackBtn.textContent = '⏪ Rollback';
        rollbackBtn.addEventListener('click', async () => {
          const confirmed = window.confirm(
            'Откатить проект к состоянию ДО этого пуша? Изменения из карточки будут отменены на GitHub.'
          );
          if (!confirmed) return;

          try {
            const snapshotFiles = await restoreCheckpoint(checkpoint.id);
            await client.rollbackToSnapshot(
              { files: snapshotFiles },
              'MindForge: откат после пуша из чата'
            );
            showToastMessage('Откат выполнен — проект возвращён к состоянию до пуша ✓', 'success');
            rollbackBtn.remove();
            notifyCommit('chat-rollback');
          } catch (error) {
            showToastMessage(`Ошибка отката: ${error.message}`, 'error', 6000);
          }
        });
        actionsRow.insertBefore(rollbackBtn, pushBtn);
      }

      if (state.panel && state.panel.autoFileMap !== false) {
        try {
          await client.rebuildArchitectureMap();
        } catch {
          /* авто-карта необязательна */
        }
      }

      notifyCommit('chat-push');
    } else {
      showToastMessage('Не удалось запушить файлы', 'error');
    }
  } catch (error) {
    showToastMessage(`Ошибка пуша: ${error.message}`, 'error');
    if (pushBtn) pushBtn.disabled = false;
  }
}

/**
 * «➔ В ввод Технику»: ТЗ и код передаются ЦЕЛИКОМ, без вырезания
 * блоков кода и без молчаливой обрезки до 2000 символов.
 */
async function handleSendToTechnician(message) {
  const content = String(message.content || '');

  // 1. Приоритет: блок «=== ТЗ ДЛЯ ТЕХНИКА ===» — передаётся ЦЕЛИКОМ
  const blocks = extractTransferBlocks(content);
  let payload = null;
  let payloadLabel = '';

  if (blocks.taskForTechnician) {
    payload = blocks.taskForTechnician;
    payloadLabel = 'ТЗ Технику';
  } else if (blocks.recipe) {
    payload = blocks.recipe;
    payloadLabel = 'рецепт';
  } else {
    // 2. Если в ответе есть файлы с путями — код передаётся ЦЕЛИКОМ
    const parsed = parseResponseFiles(content);
    if (parsed.knownFiles.length > 0) {
      payload = content;
      payloadLabel = `код (${parsed.knownFiles.length} файл(ов))`;
    } else {
      // 3. Фоллбэк: весь ответ без вырезания кода
      payload = content;
      payloadLabel = 'ответ';
    }
  }

  if (!payload || !payload.trim()) {
    showToastMessage('В ответе нет ТЗ или кода для передачи Технику', 'warning');
    return;
  }

  // Защита от переполнения поля ввода: предупреждение вместо молчаливой обрезки
  const MAX_PAYLOAD = 30000;
  if (payload.length > MAX_PAYLOAD) {
    const proceed = window.confirm(
      `Ответ очень большой (${payload.length} символов). Передать первые ${MAX_PAYLOAD} символов?`
    );
    if (!proceed) return;
    payload = payload.slice(0, MAX_PAYLOAD);
  }

  await switchRoom('technician');
  const input = elements['prompt-input'];
  if (input) {
    input.value = payload;
    input.focus();
    autoResizeInput();
    saveInputDraft();
    showToastMessage(`Передано в ввод Техника: ${payloadLabel} целиком`, 'success');
  }
}

async function handleWriteToMemory(message) {
  if (!state.activeProjectId || !state.activeProject) {
    showToastMessage('Сначала выберите проект', 'warning');
    return;
  }

  const keyId = state.activeProject.keyId || getActiveKeyId();
  if (!keyId) {
    showToastMessage('Не выбран профиль ключа', 'warning');
    return;
  }

  const profile = await getKeyProfile(keyId);
  if (!profile || !profile.githubToken) {
    showToastMessage('Нет GitHub-токена для записи в память', 'warning');
    return;
  }

  const summary = extractPlainSummary(message.content || '');
  if (!summary) {
    showToastMessage('Не удалось извлечь выжимку из ответа', 'warning');
    return;
  }

  try {
    const client = createGitHubClient({
      token: profile.githubToken,
      owner: state.activeProject.owner,
      repo: state.activeProject.repo,
      branch: state.currentBranch || state.activeProject.branch || 'main'
    });

    const devlog = await client.getFile('DEVLOG.md');
    const stamp = new Date().toISOString().slice(0, 10);
    const newEntry = `| ${stamp} | ${summary.replace(/\|/g, '/').slice(0, 500)} | Записано из чата MindForge |\n`;
    const base = devlog && devlog.content
      ? devlog.content
      : '# 📓 DEVLOG.md — журнал решений\n\n| Дата | Решение | Причина |\n| --- | --- | --- |\n';

    await client.commitEntries(
      [{ path: 'DEVLOG.md', content: base + newEntry }],
      'MindForge: запись выжимки решения в DEVLOG.md'
    );

    notifyCommit('memory-write');
    showToastMessage('Выжимка записана в DEVLOG.md и запушена в GitHub', 'success');
  } catch (error) {
    showToastMessage(`Не удалось записать в память: ${error.message}`, 'error');
  }
}

/** Выжимка текста без блоков кода (для записи в DEVLOG — код не нужен). */
function extractPlainSummary(text) {
  const withoutCode = String(text ?? '')
    .replace(/`{3,}[\s\S]*?`{3,}/g, ' ')
    .replace(/`{1,2}[^`\n]*`{1,2}/g, ' ');

  const paragraphs = withoutCode
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 30 && !/^[-=*#]/.test(paragraph));

  return paragraphs.slice(-3).join('\n\n').slice(0, 1500);
}

async function handleRetry(message) {
  if (state.streaming) {
    showToastMessage('Сначала остановите текущий запрос кнопкой «■ Стоп»', 'warning');
    return;
  }

  if (!state.activeSession) {
    showToastMessage('Нет активной ветки чата', 'warning');
    return;
  }

  const messages = state.messages;
  const idx = messages.findIndex((m) => m.id === message.id);
  if (idx === -1) return;

  let userIdx = -1;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      userIdx = i;
      break;
    }
  }
  if (userIdx === -1) {
    showToastMessage('Не найден исходный запрос для повтора', 'warning');
    return;
  }

  const userMessage = messages[userIdx];
  const remaining = messages.slice(0, userIdx + 1);

  await saveMessages(state.activeSession.id, remaining);
  state.messages = remaining;
  renderMessages();

  await sendMessage(userMessage.content, { isRetry: true });
}

/* =========================================================================
   8. Панель Доктора
   ========================================================================= */

function bindDoctorPanel() {
  const pullBtn = elements['btn-pull-crash-log'];
  const pasteBtn = elements['btn-paste-apk-error'];
  const cancelBtn = elements['btn-apk-error-cancel'];
  const analyzeBtn = elements['btn-apk-error-analyze'];
  const textarea = elements['apk-error-text'];

  if (pullBtn) {
    pullBtn.addEventListener('click', handlePullCrashLog);
  }

  if (pasteBtn) {
    pasteBtn.addEventListener('click', () => {
      const area = elements['apk-error-paste-area'];
      if (!area) return;
      const isOpen = !area.hidden;
      area.hidden = isOpen;
      pasteBtn.setAttribute('aria-expanded', String(!isOpen));
      state.doctorPasteOpen = !isOpen;
      if (!isOpen && textarea) textarea.focus();
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      const area = elements['apk-error-paste-area'];
      if (area) area.hidden = true;
      if (pasteBtn) pasteBtn.setAttribute('aria-expanded', 'false');
      state.doctorPasteOpen = false;
    });
  }

  if (analyzeBtn) {
    analyzeBtn.addEventListener('click', handleAnalyzePastedError);
  }

  if (textarea) {
    textarea.addEventListener('input', () => {
      detectFilesFromErrorText(textarea.value);
    });
  }
}

function detectFilesFromErrorText(text) {
  const detected = [];
  const source = String(text || '');

  const patterns = [
    /(?:file|файл)[:=]?\s*["'`]?([\w./-]+\.(?:js|html|css|json|ts|jsx|tsx|mjs|yml|yaml|xml|java|kt|py))["'`]?/gi,
    /([A-Za-z0-9_./-]+\.(?:js|html|css|json|ts|jsx|tsx|mjs|yml|yaml|xml|java|kt|py))/g,
    /at\s+[\w.$]+\s*\(([^)]+\.(?:js|ts|mjs)):\d+/g
  ];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) {
      const path = (match[1] || '').replace(/^\.\//, '').trim();
      if (path && !detected.includes(path)) {
        detected.push(path);
      }
    }
  }

  state.detectedFilesFromError = detected.slice(0, 8);

  const container = elements['apk-error-detected-files'];
  if (!container) return;

  container.innerHTML = '';
  if (!detected.length) {
    const hint = document.createElement('span');
    hint.className = 'form-hint';
    hint.textContent = 'Файлы в ошибке не распознаны — вставьте текст полностью.';
    container.appendChild(hint);
    return;
  }

  for (const path of state.detectedFilesFromError) {
    const chip = document.createElement('span');
    chip.className = 'detected-chip';
    chip.textContent = path;
    container.appendChild(chip);
  }
}

async function handlePullCrashLog() {
  if (!state.activeProjectId || !state.activeProject) {
    showToastMessage('Сначала выберите проект с GitHub-репозиторием', 'warning');
    return;
  }

  const keyId = state.activeProject.keyId || getActiveKeyId();
  if (!keyId) {
    showToastMessage('Не выбран профиль ключа', 'warning');
    return;
  }

  const profile = await getKeyProfile(keyId);
  if (!profile || !profile.githubToken) {
    showToastMessage('В профиле ключа нет GitHub-токена', 'warning');
    return;
  }

  showToastMessage('Собираем полные улики падения сборки…', 'info', 4000);

  try {
    const client = createGitHubClient({
      token: profile.githubToken,
      owner: state.activeProject.owner,
      repo: state.activeProject.repo,
      branch: state.currentBranch || state.activeProject.branch || 'main'
    });

    const evidence = await client.fetchFullFailureEvidence();
    const text = formatFailureEvidence(evidence);

    const input = elements['prompt-input'];
    if (input) {
      input.value = '📉 Вот полный лог падения последней сборки с GitHub:\n\n' + text;
      input.focus();
      autoResizeInput();
      saveInputDraft();
      showToastMessage('Лог падения извлечён и вставлен в поле ввода', 'success');
    }
  } catch (error) {
    showToastMessage(`Не удалось получить лог: ${error.message}`, 'error');
  }
}

async function handleAnalyzePastedError() {
  const textarea = elements['apk-error-text'];
  if (!textarea || !textarea.value.trim()) {
    showToastMessage('Сначала вставьте текст ошибки', 'warning');
    return;
  }

  const input = elements['prompt-input'];
  if (!input) return;

  const detected = state.detectedFilesFromError.length
    ? `\n\nУпомянутые файлы: ${state.detectedFilesFromError.join(', ')}`
    : '';

  input.value = [
    '🩺 Ошибка с экрана APK:',
    '```',
    textarea.value.trim(),
    '```',
    detected,
    '',
    'Найди первопричину сбоя, назови точный файл и строку, затем предоставь полный исправленный код файла.'
  ].join('\n');

  input.focus();
  autoResizeInput();
  saveInputDraft();

  const area = elements['apk-error-paste-area'];
  if (area) area.hidden = true;
  const pasteBtn = elements['btn-paste-apk-error'];
  if (pasteBtn) pasteBtn.setAttribute('aria-expanded', 'false');
  state.doctorPasteOpen = false;

  showToastMessage('Ошибка вставлена в поле ввода — отправьте запрос Доктору', 'success');
}

/* =========================================================================
   9. Зона ввода
   ========================================================================= */

function bindInputZone() {
  const input = elements['prompt-input'];
  const sendBtn = elements['btn-send'];
  const stopBtn = elements['btn-stop'];
  const attachBtn = elements['btn-attach-files'];
  const fileInput = elements['file-input'];
  const expandBtn = elements['btn-expand-editor'];
  const trimBtn = elements['btn-trim-context'];
  const resumeBtn = elements['btn-resume-stream'];

  if (input) {
    input.addEventListener('input', () => {
      autoResizeInput();
      saveInputDraft();
    });

    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        handleSend();
      }
    });

    input.addEventListener('blur', () => saveInputDraft());
  }

  if (sendBtn) sendBtn.addEventListener('click', handleSend);
  if (stopBtn) stopBtn.addEventListener('click', handleStop);

  if (attachBtn && fileInput) {
    attachBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput.files || []);
      for (const file of files) attachFile(file);
      fileInput.value = '';
    });
  }

  if (expandBtn) expandBtn.addEventListener('click', openFullscreenEditor);
  if (trimBtn) trimBtn.addEventListener('click', handleTrimContext);
  if (resumeBtn) resumeBtn.addEventListener('click', handleResumeStream);
}

function bindKeyboardAndViewport() {
  if (window.visualViewport) {
    const onResize = () => {
      document.documentElement.style.setProperty(
        '--vv-height',
        `${window.visualViewport.height}px`
      );
      const feed = elements['message-feed'];
      if (feed && state.activeSession) {
        feed.scrollTop = feed.scrollHeight;
      }
    };
    window.visualViewport.addEventListener('resize', onResize);
    window.visualViewport.addEventListener('scroll', onResize);
  }
}

function autoResizeInput() {
  const input = elements['prompt-input'];
  if (!input) return;
  input.style.height = 'auto';
  const newHeight = Math.min(input.scrollHeight, window.innerHeight * 0.38);
  input.style.height = `${Math.max(40, newHeight)}px`;
}

function saveInputDraft() {
  const input = elements['prompt-input'];
  if (!input) return;
  writeLocal(DRAFT_INPUT_KEY, input.value);
}

function loadInputDraft() {
  const input = elements['prompt-input'];
  if (!input) return;
  const draft = readLocal(DRAFT_INPUT_KEY, '');
  if (draft) {
    input.value = draft;
    autoResizeInput();
  }
}

function openFullscreenEditor() {
  const modal = document.getElementById('modal-editor');
  const textarea = document.getElementById('editor-fullscreen-textarea');
  const input = elements['prompt-input'];
  if (!modal || !textarea) return;

  textarea.value = input ? input.value : '';
  modal.hidden = false;

  const applyBtn = document.getElementById('btn-editor-apply');
  const closeBtn = document.getElementById('btn-editor-close');

  const onApply = () => {
    if (input) {
      input.value = textarea.value;
      autoResizeInput();
      saveInputDraft();
    }
    modal.hidden = true;
    cleanup();
  };

  const onClose = () => {
    modal.hidden = true;
    cleanup();
  };

  function cleanup() {
    if (applyBtn) applyBtn.removeEventListener('click', onApply);
    if (closeBtn) closeBtn.removeEventListener('click', onClose);
  }

  if (applyBtn) applyBtn.addEventListener('click', onApply);
  if (closeBtn) closeBtn.addEventListener('click', onClose);
}

/* =========================================================================
   10. Вложения и корзина контекста
   ========================================================================= */

async function attachFile(file) {
  if (!file) return;

  try {
    const text = await readFileAsText(file);
    const tariff = await resolveTariff(getActiveKeyId(), state.activeTariffId);
    const weight = estimateFileWeight(text, tariff);

    state.attachments.push({
      name: file.name,
      size: file.size,
      content: text,
      tokens: weight.tokens,
      cost: weight.cost
    });

    renderContextBasket();
    updateContextSensor();
    updatePreflight();
  } catch (error) {
    showToastMessage(`Не удалось прочитать файл: ${error.message}`, 'error');
  }
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('не удалось прочитать файл'));
    reader.readAsText(file);
  });
}

function renderContextBasket() {
  const basket = elements['context-basket'];
  const chips = elements['context-basket-chips'];
  if (!basket || !chips) return;

  if (!state.attachments.length) {
    basket.hidden = true;
    chips.innerHTML = '';
    return;
  }

  basket.hidden = false;
  chips.innerHTML = '';

  for (const file of state.attachments) {
    const chip = document.createElement('span');
    chip.className = 'basket-chip';
    chip.textContent = `${file.name} · ${formatTokens(file.tokens)} · ${formatCost(file.cost)}`;

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'chip-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', `Убрать ${file.name} из корзины`);
    remove.addEventListener('click', () => {
      state.attachments = state.attachments.filter((f) => f !== file);
      renderContextBasket();
      updateContextSensor();
      updatePreflight();
    });

    chip.appendChild(remove);
    chips.appendChild(chip);
  }
}

function updateContextSensor() {
  const sensor = elements['context-sensor'];
  const fill = elements['context-sensor-fill'];
  const valueEl = elements['context-sensor-value'];
  const trimBtn = elements['btn-trim-context'];
  if (!sensor || !fill || !valueEl) return;

  const historyTokens = estimateHistoryTokens(state.messages);
  const attachTokens = state.attachments.reduce((sum, f) => sum + f.tokens, 0);
  const totalTokens = historyTokens + attachTokens;

  const threshold =
    Number(state.panel && state.panel.overloadThreshold) || PANEL_DEFAULTS.overloadThreshold;
  const percent = threshold > 0 ? Math.round((totalTokens / threshold) * 100) : 0;

  fill.style.width = `${Math.min(100, percent)}%`;
  valueEl.textContent = `${formatTokens(totalTokens)} (${percent}%)`;

  const overloaded = totalTokens > threshold;
  sensor.classList.toggle('overload', overloaded);
  if (trimBtn) trimBtn.hidden = !overloaded;
}

async function handleTrimContext() {
  if (!state.activeSession) return;

  const messages = state.messages;
  if (messages.length <= 2) {
    showToastMessage('История и так короткая — нечего обрезать', 'info');
    return;
  }

  const keep = messages.slice(-4);
  const summaryText = keep
    .map((m) => `${m.role === 'user' ? 'Пользователь' : 'Ассистент'}: ${String(m.content).slice(0, 200)}`)
    .join('\n');

  await compressSession(state.activeSession.id, summaryText);
  state.messages = (await getSession(state.activeSession.id)).messages;
  renderMessages();
  updateContextSensor();
  showToastMessage('Хвост истории сжат в выжимку', 'success');
}

/* =========================================================================
   11. Полоса тарифов
   ========================================================================= */

function bindTariffStrip() {
  const strip = elements['tariff-strip'];
  if (!strip) return;

  strip.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tariff]');
    if (!button) return;
    const tariffId = TARIFF_BY_BUTTON[button.getAttribute('data-tariff')];
    if (!tariffId) return;
    state.activeTariffId = tariffId;
    writeLocal('mindforge.chat.tariff', tariffId);
    applyTariffSelection();
    updatePreflight();
    updateContextSensor();
    renderContextBasket();
  });
}

function applyTariffSelection() {
  document.querySelectorAll('#tariff-strip [data-tariff]').forEach((btn) => {
    const isActive = TARIFF_BY_BUTTON[btn.getAttribute('data-tariff')] === state.activeTariffId;
    btn.classList.toggle('active', isActive);
  });
}

/* =========================================================================
   12. Переключатель веток main / dev
   ========================================================================= */

function bindBranchSwitcher() {
  const btn = elements['btn-branch-switcher'];
  if (!btn) return;

  btn.addEventListener('click', async () => {
    if (!state.activeProjectId || !state.activeProject) {
      showToastMessage('Сначала выберите проект', 'warning');
      return;
    }

    const keyId = state.activeProject.keyId || getActiveKeyId();
    const profile = keyId ? await getKeyProfile(keyId).catch(() => null) : null;
    if (!profile || !profile.githubToken) {
      showToastMessage('Нет GitHub-токена для работы с ветками', 'warning');
      return;
    }

    const client = createGitHubClient({
      token: profile.githubToken,
      owner: state.activeProject.owner,
      repo: state.activeProject.repo,
      branch: state.currentBranch
    });

    const branches = await client.listBranches().catch(() => []);
    const next = state.currentBranch === 'main' ? 'dev' : 'main';

    if (next === 'dev' && !branches.includes('dev')) {
      const created = confirm(
        'Создать тестовую ветку dev от main? (Изменения можно слить в main одним кликом.)'
      );
      if (!created) return;
      const result = await client.createBranch('dev', 'main');
      if (!result.ok && !result.alreadyExists) {
        showToastMessage(`Не удалось создать ветку dev: ${result.reason || 'ошибка'}`, 'error');
        return;
      }
      state.currentBranch = 'dev';
    } else if (next === 'main' && state.currentBranch === 'dev') {
      const merge = confirm('Слить ветку dev в main одним кликом?');
      if (!merge) return;
      const result = await client.mergeBranch('dev', 'main');
      if (result.ok) {
        showToastMessage('dev успешно слита в main ✓', 'success');
        notifyCommit('merge-dev');
      } else if (result.conflict) {
        showToastMessage('Конфликт слияния — разрешите его на GitHub', 'error', 6000);
        return;
      } else {
        showToastMessage(`Слияние не выполнено: ${result.reason || 'неизвестно'}`, 'error');
        return;
      }
      state.currentBranch = 'main';
    } else {
      state.currentBranch = next;
    }

    btn.textContent = `${state.currentBranch} ▾`;
    showToastMessage(`Активная ветка: ${state.currentBranch}`, 'info');
  });

  btn.textContent = `${state.currentBranch} ▾`;
}

/* =========================================================================
   13. Отправка / Стоп / Resume
   ========================================================================= */

async function handleSend() {
  const input = elements['prompt-input'];
  if (!input) return;

  const text = input.value.trim();
  if (!text) {
    showToastMessage('Введите запрос', 'warning');
    return;
  }

  if (!state.activeProjectId) {
    showToastMessage('Сначала выберите или создайте проект', 'warning');
    return;
  }

  if (state.streaming) {
    showToastMessage('Дождитесь завершения запроса или нажмите «■ Стоп»', 'warning');
    return;
  }

  if (!state.activeSession) {
    await loadActiveSession();
  }

  if (!isOnline()) {
    await enqueueOfflineMessage(state.activeProjectId, state.activeRoom, text, {
      source: 'offline-button'
    });
    input.value = '';
    saveInputDraft();
    autoResizeInput();
    updateQueueButton();
    showToastMessage('Нет сети — сообщение поставлено в офлайн-очередь', 'warning', 4000);
    return;
  }

  input.value = '';
  saveInputDraft();
  autoResizeInput();

  await sendMessage(text, { attachments: [...state.attachments] });
  state.attachments = [];
  renderContextBasket();
  updateContextSensor();
}

function createDraftSaver(sessionId) {
  let lastSavedAt = 0;
  return async (partialText) => {
    const now = Date.now();
    if (now - lastSavedAt < DRAFT_SAVE_INTERVAL_MS || !partialText) return;
    lastSavedAt = now;
    try {
      await saveStreamDraft(sessionId, partialText, {
        room: state.activeRoom,
        reason: 'streaming'
      });
    } catch {
      /* лучшая попытка */
    }
  };
}

async function sendMessage(text, options = {}) {
  if (!state.activeSession) {
    showToastMessage('Нет активной ветки чата', 'error');
    return;
  }

  const sessionId = state.activeSession.id;

  const userMessage = await addMessage(sessionId, { role: 'user', content: text });
  state.messages.push(userMessage);

  const panel = state.panel;
  const memoryFiles = await loadMemoryFiles();

  const systemPrompt = buildSystemPrompt({
    role: state.activeRoom,
    project: state.activeProject,
    roleConfig: null,
    panel,
    memoryFiles
  });

  const assistantMessage = await addMessage(sessionId, {
    role: 'assistant',
    content: '',
    meta: { streaming: true }
  });
  state.messages.push(assistantMessage);

  renderMessages();
  updateStatus('pending');
  startStreamTimer();

  const outbound = state.messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(0, -1)
    .map((m) => ({ role: m.role, content: m.content }));

  if (options.attachments && options.attachments.length) {
    const lastUser = [...outbound].reverse().find((m) => m.role === 'user');
    if (lastUser) {
      const attachmentsText = options.attachments
        .map((f) => `--- Файл: ${f.name} ---\n${redactSecrets(f.content)}`)
        .join('\n\n');
      lastUser.content = `${lastUser.content}\n\n${attachmentsText}`;
    }
  }

  const cleanStart = state.cleanSlate;
  const saveDraft = createDraftSaver(sessionId);

  state.streaming = true;
  state.streamStartedAt = Date.now();
  setStreamingUI(true);

  try {
    const result = await runChat({
      projectId: state.activeProjectId,
      sessionId,
      room: state.activeRoom,
      messages: outbound,
      systemPrompt,
      project: state.activeProject,
      tariffId: state.activeTariffId,
      panel,
      memoryFiles,
      emptyHistory: cleanStart,
      callbacks: {
        onToken: (delta, fullText) => {
          updateStreamingMessage(assistantMessage.id, fullText);
          saveDraft(fullText);
        },
        onReasoning: () => updateReasoningIndicator(true),
        onUsage: () => {
          /* usage обрабатывается в onDone */
        },
        onStatus: (status) => {
          if (status === 'receiving') {
            updateStatus('receiving');
          } else if (status === 'watchdog') {
            showToastMessage('Поток замер — черновик сохранён', 'warning');
          }
        },
        onDone: async (payload) => {
          await finalizeAssistantMessage(assistantMessage.id, payload.text, payload.usage);
          updateStatus('done');
        },
        onAbort: async (payload) => {
          await handleStreamBreak(sessionId, payload.partialText || '');
        },
        onError: async (payload) => {
          await handleStreamBreak(sessionId, payload.partialText || '');
          showToastMessage(
            `Ошибка: ${payload.error && payload.error.message ? payload.error.message : 'неизвестная'}`,
            'error',
            5000
          );
        }
      }
    });

    if (result && (result.status === 'aborted' || result.status === 'error')) {
      await handleStreamBreak(sessionId, result.partialText || '');
    }
  } finally {
    state.streaming = false;
    state.cleanSlate = false;
    stopStreamTimer();
    updateStatus('idle');
    updateResumeButton();
    setStreamingUI(false);
  }
}

async function finalizeAssistantMessage(messageId, text, usage) {
  if (!state.activeSession) return;

  await updateMessage(state.activeSession.id, messageId, {
    content: text,
    meta: { streaming: false }
  });

  const local = state.messages.find((m) => m.id === messageId);
  if (local) {
    local.content = text;
    local.meta = { streaming: false };
  }
  renderMessages();

  if (usage) {
    const tokensIn = Number(usage.prompt_tokens) || 0;
    const tokensOut = Number(usage.completion_tokens) || 0;
    const tariff = await resolveTariff(getActiveKeyId(), state.activeTariffId);
    await recordUsage(state.activeProjectId, state.activeRoom, {
      tokensIn,
      tokensOut,
      tariff
    });
    updateExpenseCounter();
  }

  await clearStreamDraft(state.activeSession.id);
  try {
    await clearCrashSlot(state.activeProjectId);
  } catch {
    /* ignore */
  }
  state.resumeDraft = null;
  updateResumeButton();
}

function updateStreamingMessage(messageId, text) {
  const msgEl = document.querySelector(`[data-message-id="${messageId}"]`);
  if (!msgEl) return;
  const textEl = msgEl.querySelector('.msg-text');
  if (!textEl) return;

  textEl.innerHTML = '';
  const plain = document.createElement('div');
  plain.className = 'msg-text-plain';
  plain.textContent = text;
  textEl.appendChild(plain);

  const feed = elements['message-feed'];
  if (feed) feed.scrollTop = feed.scrollHeight;
}

async function handleStreamBreak(sessionId, partialText) {
  if (!partialText) return;

  await saveStreamDraft(sessionId, partialText, {
    room: state.activeRoom,
    reason: 'break'
  });

  try {
    await saveCrashSlot(state.activeProjectId, partialText, {
      kind: 'break',
      room: state.activeRoom,
      sessionId
    });
  } catch {
    /* ignore */
  }

  state.resumeDraft = { text: partialText };
  updateResumeButton();
}

function handleStop() {
  forceStreamingReset();
  showToastMessage('Генерация остановлена', 'info');
}

async function handleResumeStream() {
  if (state.streaming) {
    showToastMessage('Сначала остановите текущий запрос кнопкой «■ Стоп»', 'warning');
    return;
  }

  if (!state.activeSession) {
    showToastMessage('Нет активной ветки чата', 'warning');
    return;
  }

  const sessionId = state.activeSession.id;
  const draft = await getStreamDraft(sessionId);
  if (!draft || !draft.text) {
    state.resumeDraft = null;
    updateResumeButton();
    showToastMessage('Черновик для дописывания пуст', 'warning');
    return;
  }

  const messages = state.messages;
  if (messages.length && messages[messages.length - 1].role === 'assistant') {
    const filtered = messages.slice(0, -1);
    await saveMessages(sessionId, filtered);
    state.messages = filtered;
  }

  const placeholder = await addMessage(sessionId, {
    role: 'assistant',
    content: draft.text,
    meta: { streaming: true, resumed: true }
  });
  state.messages.push(placeholder);

  renderMessages();
  updateStatus('resuming');
  startStreamTimer();

  state.streaming = true;
  setStreamingUI(true);

  const panel = state.panel;
  const memoryFiles = await loadMemoryFiles();
  const saveDraft = createDraftSaver(sessionId);

  try {
    const result = await resumeChat({
      projectId: state.activeProjectId,
      sessionId,
      room: state.activeRoom,
      project: state.activeProject,
      tariffId: state.activeTariffId,
      panel,
      memoryFiles,
      draft: { text: draft.text },
      callbacks: {
        onToken: (delta, fullText) => {
          updateStreamingMessage(placeholder.id, fullText);
          saveDraft(fullText);
        },
        onStatus: (status) => {
          if (status === 'receiving') updateStatus('receiving');
        },
        onDone: async (payload) => {
          await finalizeAssistantMessage(placeholder.id, payload.text, payload.usage);
          updateStatus('done');
        },
        onAbort: async (payload) => {
          await handleStreamBreak(sessionId, payload.partialText || draft.text);
        },
        onError: async (payload) => {
          await handleStreamBreak(sessionId, payload.partialText || draft.text);
          showToastMessage(
            `Ошибка: ${payload.error && payload.error.message ? payload.error.message : 'неизвестная'}`,
            'error',
            5000
          );
        }
      }
    });

    if (result && (result.status === 'aborted' || result.status === 'error')) {
      await handleStreamBreak(sessionId, result.partialText || draft.text);
    }
  } finally {
    state.streaming = false;
    stopStreamTimer();
    updateStatus('idle');
    updateResumeButton();
    setStreamingUI(false);
  }
}

function updateResumeButton() {
  const resumeBtn = elements['btn-resume-stream'];
  if (!resumeBtn) return;
  resumeBtn.hidden = !(state.resumeDraft && state.resumeDraft.text);
}

/* =========================================================================
   14. Офлайн-очередь
   ========================================================================= */

function bindOfflineQueue() {
  const queueBtn = elements['btn-queue-offline'];
  if (queueBtn) {
    queueBtn.addEventListener('click', async () => {
      const input = elements['prompt-input'];
      if (!input || !input.value.trim()) {
        showToastMessage('Введите текст для постановки в очередь', 'warning');
        return;
      }
      if (!state.activeProjectId || !state.activeSession) {
        showToastMessage('Сначала выберите проект', 'warning');
        return;
      }
      await enqueueOfflineMessage(state.activeProjectId, state.activeRoom, input.value.trim(), {
        source: 'manual'
      });
      input.value = '';
      saveInputDraft();
      autoResizeInput();
      updateQueueButton();
      showToastMessage('Сообщение добавлено в офлайн-очередь', 'info');
    });
  }

  window.addEventListener('online', () => flushOfflineQueue());
  window.addEventListener('offline', () => updateQueueButton());
}

async function updateQueueButton() {
  const queueBtn = elements['btn-queue-offline'];
  if (!queueBtn) return;

  if (!state.activeProjectId) {
    queueBtn.hidden = true;
    return;
  }

  const queued = await listOfflineQueue(state.activeProjectId, state.activeRoom).catch(() => []);
  const offline = !isOnline();

  queueBtn.hidden = !(offline || queued.length > 0);
  queueBtn.textContent = queued.length
    ? `📥 В очереди: ${queued.length}`
    : '📥 В очередь';
}

async function flushOfflineQueue() {
  if (!state.activeProjectId || state.streaming) return;

  const queued = await listOfflineQueue(state.activeProjectId).catch(() => []);
  if (!queued.length) return;

  showToastMessage(`Сеть восстановлена — отправляем ${queued.length} сообщений из очереди…`, 'info', 4000);

  for (const item of queued) {
    if (state.streaming) break;
    try {
      await switchRoom(item.room);
      await sendMessage(item.content, { fromQueue: true });
      await removeOfflineMessage(item.id);
    } catch (error) {
      showToastMessage(`Сообщение из очереди не отправлено: ${error.message}`, 'error');
      break;
    }
  }

  updateQueueButton();
}

/* =========================================================================
   15. Статус и таймер
   ========================================================================= */

function updateStatus(status) {
  const bar = elements['live-status-bar'];
  if (!bar) return;

  const indicator = elements['status-indicator'];
  const textEl = elements['status-text'];
  const sse = elements['sse-indicator'];

  bar.hidden = status === 'idle';
  bar.classList.toggle('is-error', status === 'error');

  if (indicator) {
    indicator.classList.remove('running', 'error');
    if (status === 'pending' || status === 'receiving' || status === 'resuming') {
      indicator.classList.add('running');
    }
    if (status === 'error') indicator.classList.add('error');
  }

  if (textEl) {
    textEl.textContent = {
      pending: 'Подключение к ИИ…',
      receiving: 'Получаем ответ…',
      resuming: 'Дописываем с места обрыва…',
      done: 'Готово',
      error: 'Ошибка',
      idle: 'Готов к работе'
    }[status] || 'Готов к работе';
  }

  if (sse) {
    sse.hidden = !(status === 'receiving' || status === 'resuming');
  }
}

function startStreamTimer() {
  stopStreamTimer();
  const timerEl = elements['status-timer'];
  if (!timerEl) return;

  state.streamStartedAt = Date.now();
  state.streamTimer = setInterval(() => {
    const seconds = Math.floor((Date.now() - state.streamStartedAt) / 1000);
    const mm = Math.floor(seconds / 60);
    const ss = seconds % 60;
    timerEl.textContent = `${mm}:${String(ss).padStart(2, '0')}`;
  }, 1000);
}

function stopStreamTimer() {
  if (state.streamTimer) {
    clearInterval(state.streamTimer);
    state.streamTimer = null;
  }
}

function updateReasoningIndicator(active) {
  const sse = elements['sse-indicator'];
  if (!sse) return;
  sse.textContent = active ? 'SSE · reasoning' : 'SSE · приём';
}

/* =========================================================================
   16. Pre-flight
   ========================================================================= */

async function updatePreflight() {
  const costEl = elements['preflight-cost'];
  if (!costEl) return;

  const panel = state.panel || {};
  const tariff = await resolveTariff(getActiveKeyId(), state.activeTariffId);

  const attachText = state.attachments.map((f) => f.content).join('\n');
  const systemPromptText = state.activeProject
    ? buildSystemPrompt({ role: state.activeRoom, project: state.activeProject, roleConfig: null, panel })
    : '';

  const estimate = estimateRequestCost(
    {
      systemPrompt: systemPromptText,
      passport: '',
      messages: state.messages,
      attachedFiles: attachText
    },
    tariff
  );

  costEl.textContent = `≈ ${estimate.costFormatted}`;
  updateContextSensor();
}

/* =========================================================================
   17. История веток, «Новый чат», «Сжать чат»
   ========================================================================= */

async function renderHistoryBranches() {
  const select = elements['history-branch-select'];
  if (!select) return;

  if (!state.activeProjectId) {
    select.innerHTML = '<option value="main">main — основная ветка</option>';
    return;
  }

  const sessions = await listSessions(state.activeProjectId, state.activeRoom);
  select.innerHTML = '';

  if (!sessions.length) {
    const option = document.createElement('option');
    option.value = 'main';
    option.textContent = 'main — основная ветка';
    select.appendChild(option);
    return;
  }

  for (const session of sessions) {
    const option = document.createElement('option');
    option.value = session.id;
    option.textContent = `${session.title || 'Ветка'} — ${new Date(session.createdAt).toLocaleDateString('ru-RU')}`;
    option.selected = Boolean(state.activeSession && state.activeSession.id === session.id);
    select.appendChild(option);
  }

  select.onchange = async () => {
    const sessionId = select.value;
    if (!sessionId || sessionId === 'main') return;
    const session = await getSession(sessionId);
    if (session) {
      state.activeSession = session;
      state.messages = session.messages || [];
      setActiveSession(state.activeProjectId, state.activeRoom, session.id);
      renderMessages();
      updateResumeButton();
    }
  };
}

function bindHeader() {
  const newChatBtn = elements['btn-new-chat'];
  const compressBtn = elements['btn-compress-chat'];
  const menu = elements['new-chat-menu'];
  const cleanBtn = elements['btn-new-chat-clean'];
  const carryBtn = elements['btn-new-chat-carry'];

  if (newChatBtn && menu) {
    newChatBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      menu.hidden = !menu.hidden;
    });

    document.addEventListener('click', (event) => {
      if (!menu.hidden && !menu.contains(event.target) && event.target !== newChatBtn) {
        menu.hidden = true;
      }
    });
  }

  if (cleanBtn) {
    cleanBtn.addEventListener('click', () => {
      if (menu) menu.hidden = true;
      createNewChat(false);
    });
  }

  if (carryBtn) {
    carryBtn.addEventListener('click', () => {
      if (menu) menu.hidden = true;
      createNewChat(true);
    });
  }

  if (compressBtn) {
    compressBtn.addEventListener('click', handleCompressChat);
  }
}

async function createNewChat(withSummary) {
  if (!state.activeProjectId) {
    showToastMessage('Сначала выберите проект', 'warning');
    return;
  }

  let summary = null;
  if (withSummary && state.messages.length) {
    summary = extractPlainSummary(
      state.messages.map((m) => `${m.role}: ${m.content}`).join('\n\n')
    );
  }

  const session = await createSession(state.activeProjectId, state.activeRoom, {
    title: `${ROOM_LABELS[state.activeRoom]} — ${new Date().toLocaleString('ru-RU')}`,
    seedSummary: summary
  });

  setActiveSession(state.activeProjectId, state.activeRoom, session.id);
  state.activeSession = session;
  state.messages = session.messages || [];
  state.resumeDraft = null;

  state.cleanSlate = !withSummary;

  await renderHistoryBranches();
  renderMessages();
  updateResumeButton();
  showToastMessage(
    withSummary
      ? 'Новый чат с переносом выжимки итогов создан'
      : 'Новый чат с чистого листа (по .md памяти) создан',
    'success'
  );
}

async function handleCompressChat() {
  if (!state.activeSession) return;

  if (state.messages.length <= 2) {
    showToastMessage('Чат и так короткий — сжимать нечего', 'info');
    return;
  }

  const summaryText = extractPlainSummary(
    state.messages.map((m) => `${m.role}: ${m.content}`).join('\n\n')
  );

  await compressSession(state.activeSession.id, summaryText);
  state.messages = (await getSession(state.activeSession.id)).messages;
  renderMessages();
  showToastMessage('Чат сжат в выжимку', 'success');
}

/* =========================================================================
   18. Навигация и кнопки прыжка
   ========================================================================= */

function bindNavigation() {
  const nav = document.getElementById('bottom-nav');
  if (!nav) return;

  nav.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-view]');
    if (!tab) return;
    switchView(tab.getAttribute('data-view'));
  });
}

export function switchView(view) {
  const views = ['chat', 'files', 'minds', 'projects'];
  if (!views.includes(view)) return;

  document.querySelectorAll('#bottom-nav .nav-tab').forEach((tab) => {
    const isActive = tab.getAttribute('data-view') === view;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });

  const map = {
    chat: 'view-chat',
    files: 'view-files',
    minds: 'view-minds',
    projects: 'view-projects'
  };

  for (const [name, id] of Object.entries(map)) {
    const el = document.getElementById(id);
    if (el) el.hidden = name !== view;
  }

  window.dispatchEvent(
    new CustomEvent('mindforge:view-change', { detail: { view } })
  );
}

function bindJumpButtons() {
  const topBtn = elements['btn-jump-top'];
  const bottomBtn = elements['btn-jump-bottom'];
  const feed = elements['message-feed'];

  if (topBtn && feed) {
    topBtn.addEventListener('click', () => {
      feed.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  if (bottomBtn && feed) {
    bottomBtn.addEventListener('click', () => {
      feed.scrollTo({ top: feed.scrollHeight, behavior: 'smooth' });
    });
  }
}

/* =========================================================================
   19. Заголовок проекта и расходы
   ========================================================================= */

export async function refreshProjectInHeader() {
  const nameEl = elements['project-name'];
  const badgeEl = elements['project-platform-badge'];
  if (!nameEl || !badgeEl) return;

  if (!state.activeProjectId) {
    nameEl.textContent = 'Проект не выбран';
    badgeEl.textContent = '—';
    badgeEl.setAttribute('data-platform', 'none');
    return;
  }

  const project = await getProject(state.activeProjectId);
  if (!project) {
    nameEl.textContent = 'Проект не выбран';
    badgeEl.textContent = '—';
    badgeEl.setAttribute('data-platform', 'none');
    return;
  }

  state.activeProject = project;
  state.currentBranch = project.branch || 'main';

  nameEl.textContent = project.name || 'Безымянный проект';
  const platform = (project.passport && project.passport.platform) || '';
  badgeEl.textContent = platform || '—';
  badgeEl.setAttribute(
    'data-platform',
    platform ? (platform.toLowerCase().includes('android') ? 'android' : 'web') : 'none'
  );

  const branchBtn = elements['btn-branch-switcher'];
  if (branchBtn) branchBtn.textContent = `${state.currentBranch} ▾`;
}

async function updateExpenseCounter() {
  const roomEl = elements['expense-room'];
  const totalEl = elements['expense-total'];
  if (!roomEl || !totalEl) return;

  if (!state.activeProjectId) {
    roomEl.textContent = formatCost(0);
    totalEl.textContent = formatCost(0);
    return;
  }

  const summary = await getExpenseSummary(state.activeProjectId);
  const counters = formatExpenseCounters(summary, state.activeRoom);
  roomEl.textContent = counters.room;
  totalEl.textContent = counters.total;
}

async function loadMemoryFiles() {
  if (!state.activeProjectId || !state.activeProject) return null;

  const keyId = state.activeProject.keyId || getActiveKeyId();
  if (!keyId) return null;

  try {
    const profile = await getKeyProfile(keyId);
    if (!profile || !profile.githubToken) return null;

    const client = createGitHubClient({
      token: profile.githubToken,
      owner: state.activeProject.owner,
      repo: state.activeProject.repo,
      branch: state.currentBranch || state.activeProject.branch || 'main'
    });

    return await client.getMemoryFiles();
  } catch {
    return null;
  }
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString('ru-RU', {
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

/* =========================================================================
   20. Публичное API
   ========================================================================= */

export async function refreshAll() {
  const activeKeyId = getActiveKeyId();

  if (activeKeyId) {
    try {
      const profile = await getKeyProfile(activeKeyId);
      state.panel = profile && profile.panel ? { ...profile.panel } : { ...PANEL_DEFAULTS };
    } catch {
      state.panel = { ...PANEL_DEFAULTS };
    }
  } else {
    state.panel = { ...PANEL_DEFAULTS };
  }

  await refreshProjectInHeader();
  await loadActiveSession();
  renderMessages();
  updateExpenseCounter();
  updatePreflight();
  updateContextSensor();
  updateResumeButton();
  updateQueueButton();
}

export async function setActiveProject(projectId) {
  state.activeProjectId = projectId;
  state.cleanSlate = false;
  await refreshAll();
}

export function getChatState() {
  return {
    activeRoom: state.activeRoom,
    activeProjectId: state.activeProjectId,
    activeSessionId: state.activeSession ? state.activeSession.id : null,
    activeTariffId: state.activeTariffId,
    currentBranch: state.currentBranch,
    attachments: [...state.attachments],
    panel: state.panel,
    streaming: state.streaming,
    messages: state.messages
  };
}

export async function setChatRoom(room) {
  await switchRoom(room);
}

export function insertTextIntoInput(text) {
  const input = elements['prompt-input'];
  if (!input) return;
  input.value = input.value ? `${input.value}\n\n${text}` : text;
  autoResizeInput();
  saveInputDraft();
  input.focus();
}

export function showChatView() {
  switchView('chat');
}

export function getCurrentRoom() {
  return state.activeRoom;
}

export function getCurrentTariffId() {
  return state.activeTariffId;
}

export function isChatStreaming() {
  return state.streaming;
}

export async function appendSystemNote(text) {
  if (!state.activeSession) return;
  const message = await addMessage(state.activeSession.id, {
    role: 'assistant',
    content: text,
    meta: { kind: 'note' }
  });
  state.messages.push(message);
  renderMessages();
}

export function onPanelUpdated() {
  refreshAll();
}

export async function attachFilesFromRepo(files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) return;

  const tariff = await resolveTariff(getActiveKeyId(), state.activeTariffId);

  for (const file of list) {
    if (!file || !file.path) continue;
    const content = String(file.content ?? '');
    const weight = estimateFileWeight(content, tariff);

    state.attachments.push({
      name: file.path,
      size: content.length,
      content,
      tokens: weight.tokens,
      cost: weight.cost
    });
  }

  renderContextBasket();
  updateContextSensor();
  updatePreflight();
}

export async function checkStreamDraft() {
  if (!state.activeSession) {
    state.resumeDraft = null;
    updateResumeButton();
    return state.resumeDraft;
  }

  try {
    const draft = await getStreamDraft(state.activeSession.id);
    state.resumeDraft = draft && draft.text ? { text: draft.text } : null;
  } catch {
    state.resumeDraft = null;
  }

  updateResumeButton();
  return state.resumeDraft;
}

export async function sendTextToDoctor(text, options = {}) {
  await switchRoom('doctor');
  switchView('chat');

  const input = elements['prompt-input'];
  if (input) {
    input.value = String(text ?? '');
    autoResizeInput();
    saveInputDraft();
    input.focus();
  }

  if (options.toast) {
    showToastMessage(options.toast, options.toastType || 'info', options.toastTimeout);
  }
}

export async function openDoctorWithCrashLog() {
  await switchRoom('doctor');
  switchView('chat');
  await handlePullCrashLog();
}

/* =========================================================================
   21. Глобальная точка доступа к состоянию
   ========================================================================= */

if (typeof window !== 'undefined') {
  window.MindForge = window.MindForge || {};
  window.MindForge.__chatGetState = getChatState;
  // Аварийный сброс зависшего стриминга из консоли: window.MindForge.forceStop()
  window.MindForge.forceStop = forceStreamingReset;
}
