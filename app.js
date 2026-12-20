/* =========================================================================
   app.js — главный связующий контроллер MindForge
   -------------------------------------------------------------------------
   Порядок запуска (initApp), строго:
     1. ДО обращения к IndexedDB и сети: обработчики кликов на все 4 нижние
        вкладки, меню ☰, 4 комнаты и кнопки шапки — каждый блок в независимом
        try/catch с выводом ошибки в закрываемый красный баннер.
     2. Сброс зависших статусов запросов (clearStaleRunningStates →
        resetStuckStatuses) и восстановление недописанных черновиков ответов,
        если прошлый запрос оборвался при сворачивании приложения.
     3. Единый рабочий цикл: Конструктор Умов, Паспорт проекта, Корзина
        контекста с весом файлов, потоковый приём SSE, «⚡ Дописать с места
        обрыва», проверка синтаксиса JS/JSON до коммита, запись выжимки в .md
        память, «Книга проекта (PROJECT_CODEX.md)» и ссылка GitHub Pages 🌐.
   ========================================================================= */

import {
  initChatUI,
  refreshAll,
  checkStreamDraft,
  getChatState
} from './chat-ui.js';

import {
  initModals,
  bindDrawerMenu,
  renderProjectsView,
  refreshFilesView
} from './modals.js';

import { initOnboarding } from './onboarding.js';
import { initSettingsUI } from './settings-ui.js';
import { resetStuckStatuses } from './db.js';

/* =========================================================================
   1. Защита: независимый try/catch для каждого блока привязки
   ========================================================================= */

function safeBind(name, fn) {
  try {
    fn();
    return true;
  } catch (error) {
    const detail = error && error.stack ? String(error.stack) : String(error && error.message ? error.message : error);
    if (window.MindForge && typeof window.MindForge.reportFatal === 'function') {
      window.MindForge.reportFatal(`Сбой запуска блока «${name}»`, detail);
    } else {
      console.error(`[MindForge] сбой блока «${name}»`, error);
    }
    return false;
  }
}

/** Навешивание обработчиков кликов на 4 нижние вкладки (до любых данных). */
function bindBottomNav() {
  const nav = document.getElementById('bottom-nav');
  if (!nav) throw new Error('Элемент #bottom-nav не найден в index.html');

  nav.addEventListener('click', (event) => {
    const tab = event.target.closest('[data-view]');
    if (!tab) return;
    const view = tab.getAttribute('data-view');
    if (!['chat', 'files', 'minds', 'projects'].includes(view)) return;

    // Мгновенная визуальная реакция без ожидания данных
    nav.querySelectorAll('.nav-tab').forEach((t) => {
      const isActive = t === tab || t.getAttribute('data-view') === view;
      t.classList.toggle('active', isActive);
      t.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });

    const viewIds = { chat: 'view-chat', files: 'view-files', minds: 'view-minds', projects: 'view-projects' };
    for (const [name, id] of Object.entries(viewIds)) {
      const el = document.getElementById(id);
      if (el) el.hidden = name !== view;
    }

    window.dispatchEvent(new CustomEvent('mindforge:view-change', { detail: { view } }));
  });
}

/** Привязка переключения 4 комнат (Теоретик / Техник / Доктор / Прямой). */
function bindRoomTabs() {
  const roomTabs = document.getElementById('room-tabs');
  if (!roomTabs) throw new Error('Элемент #room-tabs не найден в index.html');

  roomTabs.addEventListener('click', (event) => {
    const button = event.target.closest('[data-room]');
    if (!button) return;

    // Мгновенная визуальная реакция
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

/** Привязка кнопок закреплённой шапки (🧠 📚 🎛 🌐 и ☰). */
function bindHeaderButtons() {
  const pairs = [
    ['btn-drawer-open', () => {
      const drawer = document.getElementById('modal-drawer');
      if (drawer) drawer.hidden = false;
    }],
    ['btn-drawer-close', () => {
      const drawer = document.getElementById('modal-drawer');
      if (drawer) drawer.hidden = true;
    }]
  ];

  for (const [id, handler] of pairs) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', handler);
  }
}

/* =========================================================================
   2. Сброс зависших статусов и восстановление черновиков
   ========================================================================= */

async function clearStaleRunningStates() {
  // 1. Все сессии с не-idle статусом → 'idle', флаги streaming сняты
  const fixed = await resetStuckStatuses();

  // 2. Восстановление недописанных черновиков в активной комнате
  let draftRestored = false;
  try {
    const draft = await checkStreamDraft();
    draftRestored = Boolean(draft && draft.text);
  } catch (error) {
    console.warn('[MindForge] не удалось восстановить черновик:', error);
  }

  if (fixed > 0) {
    window.MindForge.showToast(
      `Восстановлено зависших сессий после обрыва: ${fixed}`,
      'info',
      4000
    );
  }
  if (draftRestored) {
    window.MindForge.showToast(
      'Найден недописанный ответ — нажмите «⚡ Дописать с места обрыва»',
      'info',
      6000
    );
  }
}

/* =========================================================================
   3. Сервисные слушатели
   ========================================================================= */

function bindServiceListeners() {
  window.addEventListener('online', () => {
    window.MindForge.showToast('Соединение восстановлено', 'success', 3000);
  });

  window.addEventListener('offline', () => {
    window.MindForge.showToast('Нет соединения с интернетом', 'error', 5000);
  });

  // Защита от случайного ухода при активном стриме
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

  // Возврат из фона: обновляем состояние интерфейса
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshAll().catch(() => {});
    }
  });
}

/* =========================================================================
   4. initApp — главный стартовый цикл
   ========================================================================= */

export async function initApp() {
  /* ---- Этап 1: критическая UI-привязка ДО IndexedDB и сети ---- */
  safeBind('Нижние вкладки (Чат, Файлы, Умы и Ключи, Проекты)', bindBottomNav);
  safeBind('Переключение 4 комнат', bindRoomTabs);
  safeBind('Кнопки шапки', bindHeaderButtons);
  safeBind('Меню ☰ и шапка чата', bindDrawerMenu);

  /* ---- Этап 2: инициализация модулей (локальная привязка слушателей) ---- */
  safeBind('Движок чата', initChatUI);
  safeBind('Модальные окна (Файлы, Память, Кодекс, Проекты)', initModals);
  safeBind('Мастер-путеводитель', initOnboarding);
  safeBind('Конструктор Умов и настройки', initSettingsUI);

  /* ---- Этап 3: зависшие статусы и черновики (IndexedDB, не сеть) ---- */
  try {
    await clearStaleRunningStates();
  } catch (error) {
    console.warn('[MindForge] сброс зависших статусов:', error);
  }

  /* ---- Этап 4: первичное наполнение интерфейса ---- */
  try {
    await refreshAll();
  } catch (error) {
    console.warn('[MindForge] первичная загрузка чата:', error);
  }

  try {
    await renderProjectsView();
  } catch (error) {
    console.warn('[MindForge] первичный рендер проектов:', error);
  }

  /* ---- Этап 5: сервисные слушатели ---- */
  safeBind('Сервисные слушатели (online/offline/visibility)', bindServiceListeners);

  window.MindForge.appReady = true;

  // Мягкая подсказка первым запуском — только если проект не выбран
  setTimeout(() => {
    try {
      const chat = getChatState();
      if (chat && !chat.activeProjectId) {
        window.MindForge.showToast(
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
   5. Запуск
   ========================================================================= */

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    initApp().catch((error) => {
      if (window.MindForge && typeof window.MindForge.reportFatal === 'function') {
        window.MindForge.reportFatal('Критический сбой запуска MindForge', error && error.stack ? error.stack : String(error));
      }
      console.error('[MindForge] критический сбой запуска:', error);
    });
  }, { once: true });
} else {
  initApp().catch((error) => {
    if (window.MindForge && typeof window.MindForge.reportFatal === 'function') {
      window.MindForge.reportFatal('Критический сбой запуска MindForge', error && error.stack ? error.stack : String(error));
    }
    console.error('[MindForge] критический сбой запуска:', error);
  });
}
