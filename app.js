/* =========================================================================
   app.js — главный связующий контроллер MindForge
   -------------------------------------------------------------------------
   Порядок запуска (initApp), строго:
     1. ДО обращения к IndexedDB и сети: обработчики кликов на все 4 нижние
        вкладки, меню ☰, 4 комнаты и кнопки шапки — каждый блок в независимом
        try/catch с выводом ошибки в закрываемый красный баннер.
     2. Перехват системной кнопки «Назад» Android (registerBackHandler):
        закрывает открытые модальные окна → drawer; если ничего не открыто —
        событие не поглощается.
     3. Сброс зависших статусов (resetStuckStatuses), восстановление
        черновиков (checkStreamDraft), проверка аварийного crash_slot.
     4. Фоновый наблюдатель сборок GitHub Actions с авто-паузой при
        сворачивании: «✅ Сборка готова!» / плашка «❌ Сборка упала».
   ========================================================================= */

import {
  initChatUI,
  refreshAll,
  checkStreamDraft,
  getChatState,
  insertTextIntoInput,
  setChatRoom,
  openDoctorWithCrashLog
} from './chat-ui.js';

import { initModals, bindDrawerMenu } from './modals.js';
import { initOnboarding } from './onboarding.js';
import { initSettingsUI } from './settings-ui.js';

import {
  resetStuckStatuses,
  listCrashSlots,
  clearCrashSlot,
  getKeyProfile,
  getProject,
  getActiveKeyId
} from './db.js';

import { registerBackHandler } from './net.js';
import { createGitHubClient, createBuildWatcher } from './github.js';

/* =========================================================================
   1. Защита: независимый try/catch для каждого блока привязки
   ========================================================================= */

function safeBind(name, fn) {
  try {
    fn();
    return true;
  } catch (error) {
    const detail =
      error && error.stack
        ? String(error.stack)
        : String((error && error.message) || error);
    if (window.MindForge && typeof window.MindForge.reportFatal === 'function') {
      window.MindForge.reportFatal(`Сбой запуска блока «${name}»`, detail);
    } else {
      console.error(`[MindForge] сбой блока «${name}»`, error);
    }
    return false;
  }
}

function toast(message, type = 'info', timeout) {
  if (window.MindForge && typeof window.MindForge.showToast === 'function') {
    window.MindForge.showToast(message, type, timeout);
  }
}

function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') {
      el.className = value;
    } else if (key === 'text') {
      el.textContent = value;
    } else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) {
      el.setAttribute(key, '');
    } else if (value !== false && value !== null && value !== undefined) {
      el.setAttribute(key, String(value));
    }
  }
  const kids = Array.isArray(children) ? children : [children];
  for (const kid of kids) {
    if (kid === null || kid === undefined) continue;
    if (typeof kid === 'string') {
      el.appendChild(document.createTextNode(kid));
    } else {
      el.appendChild(kid);
    }
  }
  return el;
}

/* =========================================================================
   2. Нижние вкладки: мгновенная визуальная реакция БЕЗ дубля события
   ========================================================================= */

let chatUiActive = false;

function applyViewVisibility(view, nav) {
  if (nav) {
    nav.querySelectorAll('.nav-tab').forEach((t) => {
      const isActive = t.getAttribute('data-view') === view;
      t.classList.toggle('active', isActive);
      t.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
  }

  const viewIds = {
    chat: 'view-chat',
    files: 'view-files',
    minds: 'view-minds',
    projects: 'view-projects'
  };
  for (const [name, id] of Object.entries(viewIds)) {
    const el = document.getElementById(id);
    if (el) el.hidden = name !== view;
  }
}

function bindBottomNav() {
  const nav = document.getElementById('bottom-nav');
  if (!nav) throw new Error('Элемент #bottom-nav не найден в index.html');

  nav.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-view]');
    if (!tab) return;
    const view = tab.getAttribute('data-view');
    if (!['chat', 'files', 'minds', 'projects'].includes(view)) return;

    applyViewVisibility(view, nav);

    if (!chatUiActive) {
      window.dispatchEvent(
        new CustomEvent('mindforge:view-change', { detail: { view } })
      );
    }
  });
}

function bindRoomTabs() {
  const roomTabs = document.getElementById('room-tabs');
  if (!roomTabs) throw new Error('Элемент #room-tabs не найден в index.html');

  roomTabs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-room]');
    if (!button) return;

    roomTabs.querySelectorAll('.room-tab').forEach((tab) => {
      const isActive = tab === button;
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });

    const room = button.getAttribute('data-room');
    const doctorPanel = document.getElementById('doctor-evidence-panel');
    if (doctorPanel) doctorPanel.hidden = room !== 'doctor';
  });
}

function bindHeaderButtons() {
  const pairs = [
    [
      'btn-drawer-open',
      () => {
        const drawer = document.getElementById('modal-drawer');
        if (drawer) drawer.hidden = false;
      }
    ],
    [
      'btn-drawer-close',
      () => {
        const drawer = document.getElementById('modal-drawer');
        if (drawer) drawer.hidden = true;
      }
    ]
  ];

  for (const [id, handler] of pairs) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', handler);
  }
}

/* =========================================================================
   3. Перехват системной кнопки «Назад» Android
   -------------------------------------------------------------------------
   Порядок поглощения «Назад»: открытое модальное окно → drawer.
   Если ничего не открыто — обработчик возвращает false, и система
   ведёт себя штатно (выход из приложения).
   ========================================================================= */

const MODAL_IDS_IN_CLOSE_ORDER = [
  'modal-preview',
  'modal-editor',
  'modal-crash-recovery',
  'modal-receipts',
  'modal-repo-files',
  'modal-libraries',
  'modal-codex',
  'modal-memory-drawer',
  'modal-mind-constructor',
  'modal-guide',
  'modal-drawer'
];

let backHandlerRegistered = false;

function closeTopModal() {
  for (const id of MODAL_IDS_IN_CLOSE_ORDER) {
    const modal = document.getElementById(id);
    if (modal && !modal.hidden) {
      modal.hidden = true;
      return true;
    }
  }
  return false;
}

function bindBackButton() {
  if (backHandlerRegistered) return;
  backHandlerRegistered = true;

  registerBackHandler(() => {
    // 1. Закрыть верхнее открытое модальное окно
    if (closeTopModal()) {
      return true;
    }

    // 2. Вернуться на вкладку «Чат», если открыта другая
    const chatView = document.getElementById('view-chat');
    if (chatView && chatView.hidden) {
      applyViewVisibility('chat', document.getElementById('bottom-nav'));
      window.dispatchEvent(
        new CustomEvent('mindforge:view-change', { detail: { view: 'chat' } })
      );
      return true;
    }

    // Ничего не открыто — не мешаем системному поведению
    return false;
  });
}

/* =========================================================================
   4. Сброс зависших статусов и восстановление после аварии
   ========================================================================= */

async function clearStaleRunningStates() {
  const fixed = await resetStuckStatuses();

  let draftRestored = false;
  try {
    const draft = await checkStreamDraft();
    draftRestored = Boolean(draft && draft.text);
  } catch (error) {
    console.warn('[MindForge] не удалось восстановить черновик:', error);
  }

  if (fixed > 0) {
    toast(`Восстановлено зависших сессий после обрыва: ${fixed}`, 'info', 4000);
  }
  if (draftRestored) {
    toast('Найден недописанный ответ — нажмите «⚡ Дописать с места обрыва»', 'info', 6000);
  }

  try {
    await scanCrashSlots();
  } catch (error) {
    console.warn('[MindForge] сканирование горячих слотов:', error);
  }
}

async function scanCrashSlots() {
  const slots = await listCrashSlots();
  if (!slots || !slots.length) return;

  const chat = getChatState();
  const activeProjectId = chat ? chat.activeProjectId : null;

  const slot =
    slots.find((item) => item.projectId === activeProjectId) || slots[0];

  if (!slot || !slot.text) return;

  showCrashRecoveryDialog(slot, slots.length);
}

function showCrashRecoveryDialog(slot, totalSlots) {
  const modal = document.getElementById('modal-crash-recovery');
  const body = document.getElementById('crash-recovery-body');
  if (!modal || !body) return;

  body.innerHTML = '';

  const preview = String(slot.text || '');
  const previewText = preview.length > 400 ? `${preview.slice(0, 400)}…` : preview;
  const kindLabel =
    slot.meta && slot.meta.kind === 'push'
      ? 'перед пушем файлов в GitHub'
      : 'во время генерации ответа ИИ';

  body.appendChild(
    h('div', {
      class: 'form-hint',
      text: `Найден несохранённый текст (${preview.length} символов) — приложение завершилось ${kindLabel}.`
    })
  );

  body.appendChild(
    h('pre', {
      class: 'doc-content',
      style:
        'white-space:pre-wrap;padding:8px;border:1px solid var(--border-2);border-radius:12px;max-height:34vh;overflow:auto;',
      text: previewText
    })
  );

  if (totalSlots > 1) {
    body.appendChild(
      h('div', {
        class: 'form-hint',
        text: `Всего аварийных слотов: ${totalSlots} (по одному на проект).`
      })
    );
  }

  const actions = h('div', { class: 'paste-area-row', style: 'margin-top:8px;' });

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '♻️ Восстановить в поле ввода',
      onclick: async () => {
        const room = (slot.meta && slot.meta.room) || 'direct';
        try {
          await setChatRoom(room);
        } catch {
          /* комната может быть недоступна — вставляем в текущую */
        }
        insertTextIntoInput(String(slot.text || ''));
        await clearCrashSlot(slot.projectId).catch(() => {});
        modal.hidden = true;
        toast('Несохранённый текст восстановлен в поле ввода', 'success');
      }
    })
  );

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-danger-soft',
      text: '🗑 Удалить слот',
      onclick: async () => {
        await clearCrashSlot(slot.projectId).catch(() => {});
        modal.hidden = true;
        toast('Аварийный слот удалён', 'info');
      }
    })
  );

  body.appendChild(actions);
  modal.hidden = false;

  const closeBtn = document.getElementById('btn-crash-close');
  if (closeBtn) {
    closeBtn.onclick = () => {
      modal.hidden = true;
    };
  }
}

/* =========================================================================
   5. Фоновый наблюдатель сборок GitHub Actions
   ========================================================================= */

let buildWatcher = null;

function stopBuildWatcher() {
  if (buildWatcher) {
    try {
      buildWatcher.stop();
    } catch {
      /* ignore */
    }
    buildWatcher = null;
  }
}

function showBuildFailurePlate(run) {
  const plate = document.getElementById('build-failure-plate');
  const textEl = plate ? plate.querySelector('.build-plate-text') : null;
  if (!plate) return;

  if (textEl) {
    const title = run && run.display_title ? `: ${run.display_title}` : '';
    textEl.textContent = `❌ Сборка упала${title} — разобрать у Доктора`;
  }
  plate.hidden = false;
}

function hideBuildFailurePlate() {
  const plate = document.getElementById('build-failure-plate');
  if (plate) plate.hidden = true;
}

async function resolveProjectToken(project) {
  const keyId = (project && project.keyId) || getActiveKeyId();
  if (!keyId) return null;
  try {
    const profile = await getKeyProfile(keyId);
    return profile && profile.githubToken ? profile.githubToken : null;
  } catch {
    return null;
  }
}

async function startBuildWatcherForActiveProject() {
  stopBuildWatcher();

  const chat = getChatState();
  const projectId = chat ? chat.activeProjectId : null;
  if (!projectId) return;

  let project;
  try {
    project = await getProject(projectId);
  } catch {
    return;
  }
  if (!project || !project.owner || !project.repo) return;

  const token = await resolveProjectToken(project);
  if (!token) return;

  let client;
  try {
    client = createGitHubClient({
      token,
      owner: project.owner,
      repo: project.repo,
      branch: project.branch || 'main'
    });
  } catch {
    return;
  }

  // Базовая линия: завершённый старый запуск не должен вызывать уведомление
  let baselineId = null;
  try {
    const runs = await client.listWorkflowRuns({
      perPage: 1,
      branch: project.branch || 'main'
    });
    const latest = runs && runs[0];
    if (latest && latest.status === 'completed') {
      baselineId = latest.id;
    }
  } catch {
    baselineId = null;
  }

  buildWatcher = createBuildWatcher(client, {
    branch: project.branch || 'main',
    onSuccess: (run) => {
      if (baselineId && run && run.id === baselineId) return;
      hideBuildFailurePlate();
      toast('✅ Сборка готова!', 'success', 5000);
    },
    onFailure: (run) => {
      if (baselineId && run && run.id === baselineId) return;
      showBuildFailurePlate(run);
    },
    onError: () => {
      /* сетевые ошибки наблюдателя молча игнорируем */
    }
  });

  buildWatcher.start();
}

/* =========================================================================
   6. Сервисные слушатели
   ========================================================================= */

function bindServiceListeners() {
  window.addEventListener('online', () => {
    toast('Соединение восстановлено', 'success', 3000);
  });

  window.addEventListener('offline', () => {
    toast('Нет соединения с интернетом', 'error', 5000);
  });

  window.addEventListener('beforeunload', (event) => {
    try {
      const chat = getChatState();
      if (chat && chat.streaming) {
        event.preventDefault();
        event.returnValue = '';
      }
    } catch {
      /* ignore */
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshAll().catch(() => {});
    }
  });

  const toDoctorBtn = document.getElementById('btn-build-to-doctor');
  if (toDoctorBtn) {
    toDoctorBtn.addEventListener('click', async () => {
      hideBuildFailurePlate();
      try {
        await openDoctorWithCrashLog();
      } catch (error) {
        toast(`Не удалось открыть Доктора: ${error.message}`, 'error');
      }
    });
  }

  const plateClose = document.getElementById('btn-build-plate-close');
  if (plateClose) {
    plateClose.addEventListener('click', hideBuildFailurePlate);
  }

  window.addEventListener('mindforge:commit', () => {
    startBuildWatcherForActiveProject().catch(() => {});
  });
}

/* =========================================================================
   7. initApp — главный стартовый цикл
   ========================================================================= */

export async function initApp() {
  /* ---- Этап 1: критическая UI-привязка ДО IndexedDB и сети ---- */
  safeBind('Нижние вкладки (Чат, Файлы, Умы и Ключи, Проекты)', bindBottomNav);
  safeBind('Переключение 4 комнат', bindRoomTabs);
  safeBind('Кнопки шапки', bindHeaderButtons);
  safeBind('Меню ☰ и шапка чата', bindDrawerMenu);

  /* ---- Этап 2: перехват системной кнопки «Назад» ---- */
  safeBind('Кнопка «Назад» Android', bindBackButton);

  /* ---- Этап 3: инициализация модулей ---- */
  chatUiActive = safeBind('Движок чата', initChatUI);
  safeBind('Модальные окна (Файлы, Память, Кодекс, Проекты, Превью, Чеки)', initModals);
  safeBind('Мастер-путеводитель', initOnboarding);
  safeBind('Конструктор Умов и настройки', initSettingsUI);

  /* ---- Этап 4: зависшие статусы, черновики и аварийные слоты ---- */
  try {
    await clearStaleRunningStates();
  } catch (error) {
    console.warn('[MindForge] сброс зависших статусов:', error);
  }

  /* ---- Этап 5: первичное наполнение интерфейса ---- */
  try {
    await refreshAll();
  } catch (error) {
    console.warn('[MindForge] первичная загрузка чата:', error);
  }

  /* ---- Этап 6: сервисные слушатели и наблюдатель сборок ---- */
  safeBind('Сервисные слушатели (online/offline/visibility/коммиты)', bindServiceListeners);

  try {
    await startBuildWatcherForActiveProject();
  } catch {
    /* наблюдатель опционален */
  }

  window.MindForge.appReady = true;

  setTimeout(() => {
    try {
      const chat = getChatState();
      if (chat && !chat.activeProjectId) {
        toast(
          'Добро пожаловать! Нажмите 🚀 на карточке чата, чтобы настроить студию',
          'info',
          5000
        );
      }
    } catch {
      /* ignore */
    }
  }, 1500);
}

/* =========================================================================
   8. Запуск
   ========================================================================= */

function handleFatalStartup(error) {
  if (window.MindForge && typeof window.MindForge.reportFatal === 'function') {
    window.MindForge.reportFatal(
      'Критический сбой запуска MindForge',
      error && error.stack ? error.stack : String(error)
    );
  }
  console.error('[MindForge] критический сбой запуска:', error);
}

if (document.readyState === 'loading') {
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      initApp().catch(handleFatalStartup);
    },
    { once: true }
  );
} else {
  initApp().catch(handleFatalStartup);
}
