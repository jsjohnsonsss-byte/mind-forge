/* =========================================================================
   onboarding.js — полноэкранный Мастер-путеводитель MindForge
   -------------------------------------------------------------------------
   5 шагов:
     1. Приветствие и обзор возможностей.
     2. Профиль ключа: шаблон площадки, Base URL, API-ключ, GitHub-токен.
     3. Подключение репозитория GitHub с честной проверкой доступа.
     4. Паспорт проекта: название, платформа, стек, ключевое ограничение.
     5. Финал: обзор и обязательное сохранение keyId в профиле проекта.
   ========================================================================= */

import {
  saveKeyProfile,
  updateKeyProfile,
  getKeyProfile,
  getActiveKeyId,
  setActiveKeyId,
  saveProject
} from './db.js';

import { createGitHubClient } from './github.js';
import { PROVIDER_PRESETS } from './ai.js';
import { switchView, setActiveProject } from './chat-ui.js';

/* =========================================================================
   1. Состояние путеводителя
   ========================================================================= */

const PLATFORM_OPTIONS = [
  'Android APK (Capacitor)',
  'Веб-сайт (HTML5)',
  'PWA',
  'Desktop (Electron)',
  'Telegram Mini App',
  'Игра HTML5',
  'Другое'
];

const guide = {
  step: 0,
  preset: 'aitunnel',
  baseUrl: PROVIDER_PRESETS.aitunnel.baseUrl,
  apiKey: '',
  githubToken: '',
  keyId: null,
  owner: '',
  repo: '',
  branch: 'main',
  access: null,
  projectName: '',
  platform: PLATFORM_OPTIONS[0],
  stack: 'HTML5, CSS3, Vanilla JS ES6+, Capacitor v6',
  constraints: '',
  finished: false
};

const STEP_COUNT = 5;

/* =========================================================================
   2. Утилиты
   ========================================================================= */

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

function field(labelText, control, hint) {
  const wrapper = h('div', { class: 'form-field' });
  if (labelText) {
    wrapper.appendChild(h('label', { text: labelText }));
  }
  wrapper.appendChild(control);
  if (hint) wrapper.appendChild(h('div', { class: 'form-hint', text: hint }));
  return wrapper;
}

/* =========================================================================
   3. Открытие и сброс
   ========================================================================= */

export function openGuide() {
  const modal = document.getElementById('modal-guide');
  if (!modal) return;

  if (guide.finished) {
    resetGuideState();
  }

  modal.hidden = false;
  renderGuideStep();
}

export function resetGuideState() {
  guide.step = 0;
  guide.preset = 'aitunnel';
  guide.baseUrl = PROVIDER_PRESETS.aitunnel.baseUrl;
  guide.apiKey = '';
  guide.githubToken = '';
  guide.keyId = null;
  guide.owner = '';
  guide.repo = '';
  guide.branch = 'main';
  guide.access = null;
  guide.projectName = '';
  guide.platform = PLATFORM_OPTIONS[0];
  guide.stack = 'HTML5, CSS3, Vanilla JS ES6+, Capacitor v6';
  guide.constraints = '';
  guide.finished = false;
}

/* =========================================================================
   4. Рендер текущего шага
   ========================================================================= */

function renderGuideStep() {
  const body = document.getElementById('guide-body');
  if (!body) return;

  body.innerHTML = '';

  // Индикатор шага
  const indicator = h('div', {
    class: 'form-hint',
    text: `Шаг ${guide.step + 1} из ${STEP_COUNT}`
  });
  body.appendChild(indicator);

  switch (guide.step) {
    case 0:
      body.appendChild(buildWelcomeStep());
      break;
    case 1:
      body.appendChild(buildKeyStep());
      break;
    case 2:
      body.appendChild(buildGitHubStep());
      break;
    case 3:
      body.appendChild(buildPassportStep());
      break;
    case 4:
      body.appendChild(buildFinishStep());
      break;
    default:
      break;
  }

  // Навигация
  const nav = h('div', { class: 'paste-area-row', style: 'margin-top:12px;' });

  if (guide.step > 0) {
    nav.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-ghost',
        text: '← Назад',
        onclick: () => {
          guide.step -= 1;
          renderGuideStep();
        }
      })
    );
  }

  if (guide.step < STEP_COUNT - 1) {
    nav.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-primary',
        text: 'Далее →',
        onclick: handleNext
      })
    );
  }

  body.appendChild(nav);
  body.scrollTop = 0;
}

/* =========================================================================
   5. Шаг 1: Приветствие
   ========================================================================= */

function buildWelcomeStep() {
  const block = h('div', { class: 'v-form' });

  const card = h('div', { class: 'welcome-card', style: 'margin:12px auto;max-width:420px;' });
  card.appendChild(h('div', { class: 'welcome-emoji', text: '🔨' }));
  card.appendChild(h('h2', { class: 'welcome-title', text: 'Добро пожаловать в MindForge' }));
  card.appendChild(
    h('p', {
      class: 'welcome-text',
      text: 'Автономная мобильная студия разработки на смартфоне: 4 изолированных специалиста (Теоретик, Техник, Доктор и Прямый чат), GitHub-коммиты прямо из чата и полный контроль бюджета токенов.'
    })
  );
  block.appendChild(card);

  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Путеводитель за 5 шагов настроит: профиль ключа AI-шлюза, репозиторий GitHub, Паспорт проекта (платформа, стек, ограничения) и сохранит проект с привязкой ключа.'
    })
  );

  const restartRow = h('div', { class: 'paste-area-row' });
  restartRow.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-mini',
      text: '🔄 Начать сначала',
      onclick: () => {
        resetGuideState();
        renderGuideStep();
      }
    })
  );
  block.appendChild(restartRow);

  return block;
}

/* =========================================================================
   6. Шаг 2: Профиль ключа
   ========================================================================= */

function buildKeyStep() {
  const block = h('div', { class: 'v-form' });

  block.appendChild(h('h3', { class: 'settings-title', text: '🔐 Профиль ключа и AI-шлюз' }));
  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Один ключ используется для множества проектов. Выберите шаблон площадки — Base URL подставится автоматически.'
    })
  );

  // Шаблоны площадок
  const presetRow = h('div', { class: 'preset-row', style: 'flex-wrap:wrap;' });
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    const btn = h('button', {
      type: 'button',
      class: `btn btn-mini ${guide.preset === preset.id ? 'btn-primary' : 'btn-secondary'}`,
      text: preset.label
    });
    btn.addEventListener('click', () => {
      guide.preset = preset.id;
      if (preset.baseUrl) guide.baseUrl = preset.baseUrl;
      renderGuideStep();
    });
    presetRow.appendChild(btn);
  }
  block.appendChild(presetRow);

  // Base URL
  const baseUrlInput = h('input', {
    type: 'url',
    value: guide.baseUrl,
    placeholder: 'https://api.example.com/v1'
  });
  baseUrlInput.addEventListener('input', () => {
    guide.baseUrl = baseUrlInput.value.trim();
  });
  block.appendChild(field('Base URL AI-шлюза', baseUrlInput));

  // API-ключ
  const apiKeyInput = h('input', {
    type: 'password',
    value: guide.apiKey,
    placeholder: 'sk-... или ключ площадки'
  });
  apiKeyInput.addEventListener('input', () => {
    guide.apiKey = apiKeyInput.value.trim();
  });
  block.appendChild(field('API-ключ', apiKeyInput));

  // GitHub-токен
  const githubInput = h('input', {
    type: 'password',
    value: guide.githubToken,
    placeholder: 'ghp_... или github_pat_... (нужен для коммитов)'
  });
  githubInput.addEventListener('input', () => {
    guide.githubToken = githubInput.value.trim();
  });
  block.appendChild(
    field(
      'GitHub-токен',
      githubInput,
      'Токен с правами repo и workflow — для коммитов файлов и чтения логов сборок.'
    )
  );

  return block;
}

async function saveKeyStep() {
  if (!guide.baseUrl) {
    toast('Укажите Base URL AI-шлюза', 'warning');
    return false;
  }
  if (!guide.apiKey) {
    toast('Укажите API-ключ', 'warning');
    return false;
  }

  const presetLabel = (PROVIDER_PRESETS[guide.preset] || PROVIDER_PRESETS.custom).label;

  try {
    const payload = {
      name: `Профиль ${presetLabel}`,
      preset: guide.preset,
      baseUrl: guide.baseUrl,
      apiKey: guide.apiKey,
      githubToken: guide.githubToken
    };

    if (guide.keyId) {
      await updateKeyProfile(guide.keyId, payload);
    } else {
      const saved = await saveKeyProfile(payload);
      guide.keyId = saved.id;
    }

    setActiveKeyId(guide.keyId);
    toast('Профиль ключа сохранён', 'success');
    return true;
  } catch (error) {
    toast(`Не удалось сохранить профиль ключа: ${error.message}`, 'error');
    return false;
  }
}

/* =========================================================================
   7. Шаг 3: Подключение GitHub
   ========================================================================= */

function buildGitHubStep() {
  const block = h('div', { class: 'v-form' });

  block.appendChild(h('h3', { class: 'settings-title', text: '🐙 Подключение репозитория GitHub' }));
  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Укажите существующий репозиторий (пустой или с кодом). Проверка доступа честно подтвердит право записи, включая случай пустого репозитория.'
    })
  );

  const ownerInput = h('input', {
    type: 'text',
    value: guide.owner,
    placeholder: 'имя-пользователя или организация'
  });
  ownerInput.addEventListener('input', () => {
    guide.owner = ownerInput.value.trim();
    guide.access = null;
  });

  const repoInput = h('input', {
    type: 'text',
    value: guide.repo,
    placeholder: 'имя-репозитория'
  });
  repoInput.addEventListener('input', () => {
    guide.repo = repoInput.value.trim();
    guide.access = null;
  });

  const branchInput = h('input', {
    type: 'text',
    value: guide.branch,
    placeholder: 'main'
  });
  branchInput.addEventListener('input', () => {
    guide.branch = branchInput.value.trim() || 'main';
  });

  block.appendChild(field('Владелец (owner)', ownerInput));
  block.appendChild(field('Репозиторий (repo)', repoInput));
  block.appendChild(field('Ветка', branchInput));

  // Проверка доступа
  const checkRow = h('div', { class: 'paste-area-row' });
  const checkBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary',
    text: '🔍 Проверить доступ',
    onclick: checkGitHubAccess
  });
  checkRow.appendChild(checkBtn);
  block.appendChild(checkRow);

  // Результат проверки
  const resultBox = h('div', { class: 'form-hint', id: 'guide-access-result' });
  if (guide.access) {
    resultBox.textContent = formatAccessResult(guide.access);
  } else {
    resultBox.textContent = 'Доступ пока не проверен.';
  }
  block.appendChild(resultBox);

  return block;
}

function formatAccessResult(access) {
  if (!access) return 'Доступ пока не проверен.';
  if (access.ok) {
    return `✅ ${access.reason}${access.isEmpty ? ' (пустой репозиторий — первый коммит создаст файлы)' : ''}`;
  }
  return `❌ ${access.reason}`;
}

async function checkGitHubAccess() {
  if (!guide.owner || !guide.repo) {
    toast('Сначала заполните owner и repo', 'warning');
    return;
  }

  let token = guide.githubToken;
  if (!token && guide.keyId) {
    try {
      const profile = await getKeyProfile(guide.keyId);
      token = profile && profile.githubToken;
    } catch {
      token = null;
    }
  }

  if (!token) {
    toast('Нет GitHub-токена — заполните его на шаге профиля ключа', 'warning');
    guide.step = 1;
    renderGuideStep();
    return;
  }

  const resultBox = document.getElementById('guide-access-result');
  if (resultBox) resultBox.textContent = '⏳ Проверяем доступ…';

  try {
    const client = createGitHubClient({
      token,
      owner: guide.owner,
      repo: guide.repo,
      branch: guide.branch
    });

    guide.access = await client.checkAccess();
    const box = document.getElementById('guide-access-result');
    if (box) box.textContent = formatAccessResult(guide.access);

    if (guide.access.ok) {
      toast('Доступ к репозиторию подтверждён', 'success');
    } else {
      toast('Доступ не подтверждён — проверьте токен и имя репозитория', 'error', 5000);
    }
  } catch (error) {
    guide.access = { ok: false, reason: error.message };
    const box = document.getElementById('guide-access-result');
    if (box) box.textContent = formatAccessResult(guide.access);
    toast(`Ошибка проверки: ${error.message}`, 'error');
  }
}

/* =========================================================================
   8. Шаг 4: Паспорт проекта
   ========================================================================= */

function buildPassportStep() {
  const block = h('div', { class: 'v-form' });

  block.appendChild(h('h3', { class: 'settings-title', text: '🧾 Паспорт проекта' }));
  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Паспорт передаётся каждому специалисту в системный промпт — Теоретик и Техник всегда будут знать целевую платформу и ограничения.'
    })
  );

  const nameInput = h('input', {
    type: 'text',
    value: guide.projectName,
    placeholder: 'Название проекта'
  });
  nameInput.addEventListener('input', () => {
    guide.projectName = nameInput.value.trim();
  });
  block.appendChild(field('Название проекта', nameInput));

  const platformSelect = h('select');
  for (const option of PLATFORM_OPTIONS) {
    const opt = h('option', { value: option, text: option });
    if (option === guide.platform) opt.selected = true;
    platformSelect.appendChild(opt);
  }
  platformSelect.addEventListener('change', () => {
    guide.platform = platformSelect.value;
  });
  block.appendChild(field('Платформа', platformSelect));

  const stackInput = h('input', {
    type: 'text',
    value: guide.stack
  });
  stackInput.addEventListener('input', () => {
    guide.stack = stackInput.value.trim();
  });
  block.appendChild(field('Стек технологий', stackInput));

  const constraintsArea = h('textarea', {
    rows: 3,
    placeholder: 'Например: только Vanilla JS без фреймворков; минимизация веса APK; офлайн-работа'
  });
  constraintsArea.value = guide.constraints;
  constraintsArea.addEventListener('input', () => {
    guide.constraints = constraintsArea.value.trim();
  });
  block.appendChild(field('Ключевое ограничение', constraintsArea));

  return block;
}

/* =========================================================================
   9. Шаг 5: Финал и сохранение
   ========================================================================= */

function buildFinishStep() {
  const block = h('div', { class: 'v-form' });

  block.appendChild(h('h3', { class: 'settings-title', text: '✅ Всё готово к сохранению' }));
  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Проверьте данные. keyId профиля ключа будет обязательно привязан к проекту — все 4 комнаты сразу получат доступ к настроенному шлюзу.'
    })
  );

  const summary = h('div', { class: 'file-card' });

  const rows = [
    ['Профиль ключа', guide.keyId ? 'привязан ✓' : 'НЕ привязан — вернитесь на шаг 2'],
    ['AI-шлюз', guide.baseUrl],
    ['Репозиторий', `${guide.owner || '—'}/${guide.repo || '—'} (${guide.branch})`],
    ['Доступ', guide.access ? (guide.access.ok ? 'подтверждён ✓' : 'не подтверждён') : 'не проверялся'],
    ['Проект', guide.projectName || '—'],
    ['Платформа', guide.platform],
    ['Стек', guide.stack],
    ['Ключевое ограничение', guide.constraints || '—']
  ];

  for (const [label, value] of rows) {
    const row = h('div', { class: 'file-card-header' });
    row.appendChild(h('span', { class: 'file-size', text: label }));
    row.appendChild(h('span', { class: 'file-name', text: value }));
    summary.appendChild(row);
  }

  block.appendChild(summary);

  const saveBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    style: 'min-height:46px;font-size:15px;',
    text: '✅ Сохранить проект и начать работу',
    onclick: finishGuide
  });

  block.appendChild(saveBtn);
  return block;
}

async function finishGuide() {
  // Обязательное сохранение keyId на финальном шаге
  if (!guide.keyId) {
    toast('Сохраните профиль ключа (шаг 2) — keyId обязателен', 'warning', 5000);
    guide.step = 1;
    renderGuideStep();
    return;
  }

  if (!guide.owner || !guide.repo) {
    toast('Укажите репозиторий GitHub (шаг 3)', 'warning', 5000);
    guide.step = 2;
    renderGuideStep();
    return;
  }

  try {
    const project = await saveProject({
      name: guide.projectName || `${guide.owner}/${guide.repo}`,
      owner: guide.owner,
      repo: guide.repo,
      branch: guide.branch,
      keyId: guide.keyId,
      passport: {
        platform: guide.platform,
        stack: guide.stack,
        constraints: guide.constraints
      }
    });

    await setActiveProject(project.id);
    guide.finished = true;

    const modal = document.getElementById('modal-guide');
    if (modal) modal.hidden = true;

    switchView('chat');
    toast(`Проект «${project.name}» создан — добро пожаловать в MindForge!`, 'success', 5000);
  } catch (error) {
    toast(`Не удалось сохранить проект: ${error.message}`, 'error', 6000);
  }
}

/* =========================================================================
   10. Обработчик «Далее»
   ========================================================================= */

async function handleNext() {
  switch (guide.step) {
    case 0:
      guide.step = 1;
      renderGuideStep();
      break;

    case 1: {
      const saved = await saveKeyStep();
      if (saved) {
        guide.step = 2;
        renderGuideStep();
      }
      break;
    }

    case 2:
      if (!guide.owner || !guide.repo) {
        toast('Заполните owner и repo', 'warning');
        return;
      }
      if (!guide.access) {
        toast('Рекомендуем нажать «🔍 Проверить доступ» перед продолжением', 'info', 4000);
      }
      guide.step = 3;
      renderGuideStep();
      break;

    case 3:
      if (!guide.projectName) {
        toast('Укажите название проекта', 'warning');
        return;
      }
      guide.step = 4;
      renderGuideStep();
      break;

    default:
      break;
  }
}

/* =========================================================================
   11. Инициализация
   ========================================================================= */

let onboardingInitialized = false;

export function initOnboarding() {
  if (onboardingInitialized) return;
  onboardingInitialized = true;

  const closeBtn = document.getElementById('btn-guide-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      const modal = document.getElementById('modal-guide');
      if (modal) modal.hidden = true;
    });
  }

  // Кнопка «🚀 Запустить Мастер-путеводитель» на приветственной карточке
  // (карточка пересоздаётся движком чата, поэтому слушаем делегированием)
  document.addEventListener('click', (event) => {
    const target = event.target.closest ? event.target.closest('#btn-start-guide') : null;
    if (target) {
      openGuide();
    }
  });

  // При первом запуске без проектов мягко подсказываем путеводитель
  setTimeout(() => {
    const chat = window.MindForge && window.MindForge.__chatGetState
      ? window.MindForge.__chatGetState()
      : null;
    if (chat && !chat.activeProjectId) {
      // Не открываем автоматически — только мягкий тост, чтобы не раздражать
      window.MindForge.showToast(
        'Добро пожаловать! Нажмите 🚀 на приветственной карточке, чтобы настроить студию',
        'info',
        5000
      );
    }
  }, 1500);
}
