/* =========================================================================
   app.js — главная точка входа MindForge
   -------------------------------------------------------------------------
   Порядок старта (строго):
     1. Синхронно, ДО обращения к сети: привязка кликов всех 4 нижних
        вкладок, меню ☰ и модальных окон.
     2. Сброс зависших статусов запросов (IndexedDB — локально, не сеть):
        resetStuckStatuses() переводит оборванные сессии в 'idle'.
     3. Инициализация настроек и прочих модулей.
   ========================================================================= */

import { initChatUI } from './chat-ui.js';
import { initModals, bindDrawerMenu } from './modals.js';
import { initOnboarding } from './onboarding.js';
import { initSettingsUI } from './settings-ui.js';
import { resetStuckStatuses } from './db.js';

/* =========================================================================
   1. Точка входа
   ========================================================================= */

function bootstrap() {
  /* ---- Шаг 1: критическая UI-привязка до любых сетевых вызовов ---- */
  try {
    // 4 нижние вкладки, комнаты, зона ввода, тарифы (синхронная привязка)
    initChatUI();
  } catch (error) {
    console.error('[MindForge] ошибка инициализации чата:', error);
  }

  try {
    // Меню ☰ и пункты выдвижного меню (синхронно)
    bindDrawerMenu();
  } catch (error) {
    console.error('[MindForge] ошибка привязки меню:', error);
  }

  try {
    // Шторка памяти, кодекс, файлы, проекты, кнопки шапки
    initModals();
  } catch (error) {
    console.error('[MindForge] ошибка инициализации модальных окон:', error);
  }

  try {
    // Мастер-путеводитель (закрытие модалки + кнопка 🚀 на карточке)
    initOnboarding();
  } catch (error) {
    console.error('[MindForge] ошибка инициализации путеводителя:', error);
  }

  /* ---- Шаг 2: локальные данные (IndexedDB), не сеть ---- */
  resetStuckStatuses()
    .then((fixed) => {
      if (fixed > 0) {
        window.MindForge.showToast(
          `Восстановлено зависших сессий после обрыва: ${fixed}`,
          'info',
          4000
        );
      }
    })
    .catch((error) => {
      console.warn('[MindForge] не удалось сбросить зависшие статусы:', error);
    });

  /* ---- Шаг 3: настройки и сервисные слушатели ---- */
  try {
    initSettingsUI();
  } catch (error) {
    console.error('[MindForge] ошибка инициализации настроек:', error);
  }

  bindServiceListeners();

  window.MindForge.appReady = true;
}

/* =========================================================================
   2. Сервисные слушатели (сеть доступность, глобальные ошибки SDK)
   ========================================================================= */

function bindServiceListeners() {
  window.addEventListener('offline', () => {
    window.MindForge.showToast('Нет соединения с интернетом', 'error', 5000);
  });

  window.addEventListener('online', () => {
    window.MindForge.showToast('Соединение восстановлено', 'success', 3000);
  });

  // Предотвращение случайного ухода со страницы при активном стриме
  window.addEventListener('beforeunload', (event) => {
    if (window.MindForge && window.MindForge.__chatGetState) {
      const chat = window.MindForge.__chatGetState();
      if (chat && chat.streaming) {
        event.preventDefault();
        event.returnValue = '';
      }
    }
  });
}

/* =========================================================================
   3. Запуск
   ========================================================================= */

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
