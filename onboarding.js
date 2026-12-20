/* =========================================================================
   onboarding.js — полноэкранный «Мастер старта (Учитель-путеводитель)»
   -------------------------------------------------------------------------
   • 5 шагов в логическом порядке: (1) площадка → Base URL → ключ → ping,
     (2) GitHub-токен и подключение репозитория, (3) инициализация памяти,
     (4) идея и Паспорт проекта, (5) сводка и создание с обязательным keyId.
   • Ping проверяет связь БЕЗ перерисовки шага: результат появляется под
     кнопкой, введённые данные не теряются.
   • На каждом шаге — блок «📖 Подсказка учителя».
   ========================================================================= */

import {
  saveKeyProfile,
  updateKeyProfile,
  getKeyProfile,
  setActiveKeyId,
  saveProject,
  ROLE_IDS
} from './db.js';

import { universalFetch } from './net.js';
import { createGitHubClient, CLEAN_PROJECT_FILES } from './github.js';
import { PROVIDER_PRESETS, DEFAULT_FALLBACK_MODEL } from './ai.js';
import { switchView, setActiveProject } from './chat-ui.js';

/* =========================================================================
   1. Состояние Мастера
   ========================================================================= */

const PLATFORM_OPTIONS = [
  'Android APK на Capacitor',
  'Веб-приложение / Игра',
  'Telegram-бот',
  'Свой стек'
];

const LANGUAGE_OPTIONS = [
  'JavaScript (ES6+)',
  'TypeScript',
  'Python',
  'Kotlin / Java',
  'HTML5 + CSS3 + JS'
];

const STEP_COUNT = 5;

const guide = {
  step: 0,
  preset: 'aitunnel',
  baseUrl: PROVIDER_PRESETS.aitunnel.baseUrl,
  apiKey: '',
  githubToken: '',
  roleModels: {},
  pingResult: null,
  keyId: null,
  owner: '',
  repo: '',
  branch: 'main',
  access: null,
  memoryInitialized: false,
  idea: '',
  projectName: '',
  platform: PLATFORM_OPTIONS[0],
  stack: 'HTML5, CSS3, Vanilla JS ES6+, Capacitor v6',
  language: LANGUAGE_OPTIONS[0],
  constraints: '',
  finished: false
};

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
  if (labelText) wrapper.appendChild(h('label', { text: labelText }));
  wrapper.appendChild(control);
  if (hint) wrapper.appendChild(h('div', { class: 'form-hint', text: hint }));
  return wrapper;
}

const INLINE_INPUT_STYLE =
  'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);';

function teacherHint(text) {
  const details = h('details', {
    class: 'spoiler',
    style: 'border:1px dashed var(--border-2);border-radius:12px;margin:6px 0;'
  });
  details.appendChild(
    h('summary', {
      class: 'spoiler-toggle',
      style: 'cursor:pointer;padding:8px 10px;color:var(--text-2);font-size:12.5px;list-style:none;',
      text: '📖 Подсказка учителя: где взять и как это работает'
    })
  );
  details.appendChild(
    h('div', {
      class: 'spoiler-content',
      style: 'display:block;padding:4px 10px 10px;',
      text
    })
  );
  return details;
}

/* =========================================================================
   3. Открытие / сброс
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
  guide.roleModels = {};
  guide.pingResult = null;
  guide.keyId = null;
  guide.owner = '';
  guide.repo = '';
  guide.branch = 'main';
  guide.access = null;
  guide.memoryInitialized = false;
  guide.idea = '';
  guide.projectName = '';
  guide.platform = PLATFORM_OPTIONS[0];
  guide.stack = 'HTML5, CSS3, Vanilla JS ES6+, Capacitor v6';
  guide.language = LANGUAGE_OPTIONS[0];
  guide.constraints = '';
  guide.finished = false;
}

/* =========================================================================
   4. Каркас шага
   ========================================================================= */

function renderGuideStep() {
  const body = document.getElementById('guide-body');
  if (!body) return;

  body.innerHTML = '';

  const title = document.getElementById('guide-modal-title');
  if (title) {
    title.textContent = `🚀 Мастер-путеводитель · ${guide.step + 1}/${STEP_COUNT}`;
  }

  const stepContent = h('div', { class: 'v-form' });

  switch (guide.step) {
    case 0:
      stepContent.appendChild(buildGatewayStep());
      break;
    case 1:
      stepContent.appendChild(buildGitHubStep());
      break;
    case 2:
      stepContent.appendChild(buildMemoryStep());
      break;
    case 3:
      stepContent.appendChild(buildPassportStep());
      break;
    case 4:
      stepContent.appendChild(buildFinishStep());
      break;
    default:
      break;
  }

  body.appendChild(stepContent);

  const nav = h('div', {
    class: 'input-actions',
    style:
      'position:sticky;bottom:0;background:#10131B;border-top:1px solid var(--border-1);padding:8px 0 calc(4px + env(safe-area-inset-bottom, 0px));margin-top:10px;'
  });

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

  nav.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-mini',
      text: 'Пропустить →',
      onclick: () => {
        if (guide.step < STEP_COUNT - 1) {
          guide.step += 1;
          renderGuideStep();
        }
      }
    })
  );

  if (guide.step < STEP_COUNT - 1) {
    nav.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-primary',
        style: 'margin-left:auto;',
        text: 'Далее →',
        onclick: handleNext
      })
    );
  }

  body.appendChild(nav);
  body.scrollTop = 0;
}

/* =========================================================================
   5. Шаг 1: площадка → Base URL → ключ → ping (без перерисовки)
   ========================================================================= */

function buildGatewayStep() {
  const block = h('div', { class: 'v-form' });
  block.appendChild(h('h3', { class: 'settings-title', text: '🔐 Шаг 1. AI-шлюз и профиль ключа' }));

  block.appendChild(
    teacherHint(
      'Порядок простой: 1) выберите площадку (например, AITUNNEL — цены в рублях) — адрес шлюза подставится сам; 2) вставьте API-ключ, который выдаёт площадка в личном кабинете; 3) нажмите «Ping» — под кнопкой сразу появится честный результат проверки связи. Всё на одном экране, введённое не теряется.'
    )
  );

  // --- 1. Площадка: подставляет Base URL ---
  const presetRow = h('div', { class: 'preset-row', style: 'flex-wrap:wrap;' });
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    const btn = h('button', {
      type: 'button',
      class: `btn btn-mini ${guide.preset === preset.id ? 'btn-primary' : 'btn-secondary'}`,
      text: preset.label
    });
    btn.addEventListener('click', () => {
      guide.preset = preset.id;
      if (preset.baseUrl) {
        guide.baseUrl = preset.baseUrl;
        baseUrlInput.value = preset.baseUrl;
      }
      presetRow.querySelectorAll('.btn').forEach((b) => b.classList.remove('btn-primary'));
      presetRow.querySelectorAll('.btn').forEach((b) => b.classList.add('btn-secondary'));
      btn.classList.remove('btn-secondary');
      btn.classList.add('btn-primary');
    });
    presetRow.appendChild(btn);
  }
  block.appendChild(field('Шаг 1 — площадка AI-шлюза', presetRow));

  // --- 2. Base URL (подставлен площадкой, можно править) ---
  const baseUrlInput = h('input', {
    type: 'url',
    value: guide.baseUrl,
    placeholder: 'https://api.example.com/v1',
    style: INLINE_INPUT_STYLE
  });
  baseUrlInput.addEventListener('input', () => {
    guide.baseUrl = baseUrlInput.value.trim();
  });
  block.appendChild(
    field('Base URL шлюза (подставлен площадкой — можно править)', baseUrlInput)
  );

  // --- 3. API-ключ ---
  const apiKeyInput = h('input', {
    type: 'password',
    value: guide.apiKey,
    placeholder: 'sk-... или ключ площадки',
    style: INLINE_INPUT_STYLE
  });
  apiKeyInput.addEventListener('input', () => {
    guide.apiKey = apiKeyInput.value.trim();
  });
  block.appendChild(
    field('API-ключ шлюза (общий для всех специалистов)', apiKeyInput)
  );

  // --- 4. Ping: результат под кнопкой, БЕЗ перерисовки шага ---
  const pingResult = h('div', {
    class: 'form-hint',
    text: guide.pingResult
      ? (guide.pingResult.ok
        ? `✅ Связь подтверждена: ${guide.pingResult.detail}`
        : `❌ ${guide.pingResult.detail}`)
      : 'Связь с шлюзом пока не проверена.'
  });

  const pingBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary',
    text: '🔊 Ping',
    onclick: async () => {
      if (!guide.baseUrl) {
        toast('Сначала укажите Base URL', 'warning');
        return;
      }

      pingBtn.disabled = true;
      pingResult.textContent = '⏳ Проверяем связь с шлюзом…';

      const headers = guide.apiKey ? { Authorization: `Bearer ${guide.apiKey}` } : {};
      const url = guide.baseUrl.replace(/\/+$/, '') + '/models';

      try {
        const response = await universalFetch(url, {
          method: 'GET',
          headers,
          timeout: 15000,
          retries: 0
        });

        if (response.ok) {
          const models = Array.isArray(response.data && response.data.data)
            ? response.data.data
            : [];
          guide.pingResult = {
            ok: true,
            detail: models.length
              ? `сервер отвечает, доступно моделей: ${models.length}`
              : 'сервер отвечает'
          };
          pingResult.textContent = `✅ Связь подтверждена: ${guide.pingResult.detail}`;
          toast('Связь с AI-шлюзом подтверждена ✓', 'success');
        } else {
          const body = typeof response.data === 'string'
            ? response.data.slice(0, 200)
            : JSON.stringify(response.data).slice(0, 200);
          guide.pingResult = { ok: false, detail: `HTTP ${response.status}: ${body}` };
          pingResult.textContent = `❌ Шлюз ответил ошибкой: HTTP ${response.status}`;
          toast('Шлюз ответил ошибкой — проверьте URL и ключ', 'error', 5000);
        }
      } catch (error) {
        guide.pingResult = { ok: false, detail: error.message };
        pingResult.textContent = `❌ Ping не удался: ${error.message}`;
        toast(`Ping не удался: ${error.message}`, 'error', 5000);
      }

      pingBtn.disabled = false;
    }
  });

  const pingRow = h('div', { class: 'paste-area-row', style: 'align-items:center;gap:8px;' });
  pingRow.appendChild(pingBtn);
  pingRow.appendChild(pingResult);
  block.appendChild(field('Шаг 2 — проверка связи', pingRow));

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

  const roles = {};
  for (const role of ROLE_IDS) {
    roles[role] = {
      modelId: (guide.roleModels[role] || '').trim() || DEFAULT_FALLBACK_MODEL,
      baseUrl: '',
      apiKey: '',
      systemRole: ''
    };
  }

  try {
    const payload = {
      name: `Профиль ${presetLabel}`,
      preset: guide.preset,
      baseUrl: guide.baseUrl,
      apiKey: guide.apiKey,
      githubToken: guide.githubToken,
      roles
    };

    if (guide.keyId) {
      await updateKeyProfile(guide.keyId, payload);
    } else {
      const saved = await saveKeyProfile(payload);
      guide.keyId = saved.id;
    }

    setActiveKeyId(guide.keyId);
    toast('Профиль ключа сохранён ✓', 'success');
    return true;
  } catch (error) {
    toast(`Не удалось сохранить профиль ключа: ${error.message}`, 'error', 6000);
    return false;
  }
}

/* =========================================================================
   6. Шаг 2: GitHub-токен + модели + подключение репозитория
   ========================================================================= */

function buildGitHubStep() {
  const block = h('div', { class: 'v-form' });
  block.appendChild(h('h3', { class: 'settings-title', text: '🐙 Шаг 2. GitHub и модели ролей' }));

  block.appendChild(
    teacherHint(
      'Теперь подключим GitHub — дом вашего кода. Сначала вставьте GitHub-токен (создаётся на github.com → Settings → Developer settings → Personal access tokens с правами repo и workflow), затем укажите Owner (имя пользователя или организации) и Repo (имя репозитория). Кнопка «Проверить доступ» честно подтвердит право записи — пустой репозиторий не вызовет ложной ошибки.'
    )
  );

  // --- GitHub-токен ---
  const githubInput = h('input', {
    type: 'password',
    value: guide.githubToken,
    placeholder: 'ghp_... или github_pat_...',
    style: INLINE_INPUT_STYLE
  });
  githubInput.addEventListener('input', () => {
    guide.githubToken = githubInput.value.trim();
  });
  block.appendChild(
    field('GitHub-токен (права repo и workflow)', githubInput)
  );

  // --- Модели ролей (опционально) ---
  block.appendChild(h('h4', { class: 'role-title', text: '🎯 Модели для ролей (необязательно)' }));
  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: `Оставьте пустым — будет использоваться модель по умолчанию ${DEFAULT_FALLBACK_MODEL}.`
    })
  );

  for (const role of ROLE_IDS) {
    const input = h('input', {
      type: 'text',
      value: guide.roleModels[role] || '',
      placeholder: DEFAULT_FALLBACK_MODEL,
      style: INLINE_INPUT_STYLE
    });
    input.addEventListener('input', () => {
      guide.roleModels[role] = input.value.trim();
    });
    block.appendChild(field(`Модель для роли «${role}»`, input));
  }

  // --- Подключение репозитория ---
  block.appendChild(h('h4', { class: 'role-title', text: '📁 Подключение репозитория' }));

  const ownerInput = h('input', {
    type: 'text',
    value: guide.owner,
    placeholder: 'имя-пользователя или организация',
    style: INLINE_INPUT_STYLE
  });
  ownerInput.addEventListener('input', () => {
    guide.owner = ownerInput.value.trim();
    guide.access = null;
  });

  const repoInput = h('input', {
    type: 'text',
    value: guide.repo,
    placeholder: 'имя-репозитория',
    style: INLINE_INPUT_STYLE
  });
  repoInput.addEventListener('input', () => {
    guide.repo = repoInput.value.trim();
    guide.access = null;
  });

  const branchInput = h('input', {
    type: 'text',
    value: guide.branch,
    placeholder: 'main',
    style: INLINE_INPUT_STYLE
  });
  branchInput.addEventListener('input', () => {
    guide.branch = branchInput.value.trim() || 'main';
  });

  block.appendChild(field('Owner (владелец репозитория)', ownerInput));
  block.appendChild(field('Repo (имя репозитория)', repoInput));
  block.appendChild(field('Ветка', branchInput));

  // --- Проверка доступа: результат под кнопкой ---
  const resultBox = h('div', {
    class: 'form-hint',
    text: guide.access ? formatAccessResult(guide.access) : 'Доступ пока не проверен.'
  });

  const checkRow = h('div', { class: 'paste-area-row', style: 'align-items:center;gap:8px;' });
  checkRow.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary',
      text: '🔍 Проверить доступ',
      onclick: async () => {
        if (!guide.owner || !guide.repo) {
          toast('Сначала заполните Owner и Repo', 'warning');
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
          toast('Нет GitHub-токена — укажите его в поле выше', 'warning', 5000);
          return;
        }

        resultBox.textContent = '⏳ Проверяем доступ…';

        try {
          const client = createGitHubClient({
            token,
            owner: guide.owner,
            repo: guide.repo,
            branch: guide.branch
          });

          guide.access = await client.checkAccess();
          resultBox.textContent = formatAccessResult(guide.access);

          if (guide.access.ok) {
            toast('Доступ к репозиторию подтверждён ✓', 'success');
          } else {
            toast('Доступ не подтверждён — проверьте токен и имя репозитория', 'error', 5000);
          }
        } catch (error) {
          guide.access = { ok: false, reason: error.message };
          resultBox.textContent = formatAccessResult(guide.access);
          toast(`Ошибка проверки: ${error.message}`, 'error', 5000);
        }
      }
    })
  );
  checkRow.appendChild(resultBox);
  block.appendChild(checkRow);

  return block;
}

function formatAccessResult(access) {
  if (!access) return 'Доступ пока не проверен.';
  if (access.ok) {
    return `✅ ${access.reason}${access.isEmpty ? ' (пустой репозиторий — это нормально, первый коммит создаст файлы)' : ''}`;
  }
  return `❌ ${access.reason}`;
}

/* =========================================================================
   7. Шаг 3: Инициализация чистой памяти
   ========================================================================= */

function buildMemoryStep() {
  const block = h('div', { class: 'v-form' });
  block.appendChild(h('h3', { class: 'settings-title', text: '🧠 Шаг 3. Инициализация чистой памяти' }));

  block.appendChild(
    teacherHint(
      'Память проекта — три файла, которые «помнят» всё о проекте между сессиями: ARCHITECTURE.md (устройство проекта и карта файлов), DEVLOG.md (журнал решений) и .ai-rules.md (правила для ИИ). Благодаря им Умы студии всегда знают контекст. Кнопка ниже создаст эти файлы в репозитории одним коммитом — с чистого листа.'
    )
  );

  const statusBox = h('div', {
    class: 'form-hint',
    text: guide.memoryInitialized
      ? '✅ Память инициализирована: ARCHITECTURE.md, DEVLOG.md, .ai-rules.md созданы в репозитории.'
      : 'Файлы памяти пока не созданы.'
  });

  const initBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '🧹 Инициализировать чистую память',
    onclick: async () => {
      if (!guide.owner || !guide.repo) {
        toast('Сначала укажите репозиторий на шаге 2', 'warning');
        guide.step = 1;
        renderGuideStep();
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
        toast('Нет GitHub-токена — вернитесь на шаг 2', 'warning');
        return;
      }

      initBtn.disabled = true;
      try {
        const client = createGitHubClient({
          token,
          owner: guide.owner,
          repo: guide.repo,
          branch: guide.branch
        });

        await client.commitEntries(
          Object.entries(CLEAN_PROJECT_FILES).map(([path, content]) => ({ path, content })),
          'MindForge: инициализация чистой памяти проекта'
        );

        guide.memoryInitialized = true;
        statusBox.textContent =
          '✅ Память инициализирована: ARCHITECTURE.md, DEVLOG.md, .ai-rules.md созданы в репозитории.';
        toast('Память проекта инициализирована ✓', 'success');
      } catch (error) {
        toast(`Не удалось инициализировать память: ${error.message}`, 'error', 6000);
      }
      initBtn.disabled = false;
    }
  });

  block.appendChild(statusBox);
  block.appendChild(initBtn);
  block.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Можно пропустить — память инициализируется автоматически при первой записи или на вкладке «Файлы».'
    })
  );

  return block;
}

/* =========================================================================
   8. Шаг 4: Мини-интервью идеи + Паспорт проекта
   ========================================================================= */

function buildPassportStep() {
  const block = h('div', { class: 'v-form' });
  block.appendChild(h('h3', { class: 'settings-title', text: '💡 Шаг 4. Идея и Паспорт проекта' }));

  block.appendChild(
    teacherHint(
      'Паспорт проекта — «технический паспорт», который получает каждый Ум студии перед работой. Платформа (например, Android APK на Capacitor) говорит Технику, под что писать код и какие особенности учитывать (safe-area-отступы, сборка APK). Ключевое ограничение — например, «только Vanilla JS без фреймворков» — не позволит Уму предложить запретную технологию. Всё это можно поменять в любой момент на вкладке «Проекты».'
    )
  );

  const ideaArea = h('textarea', {
    rows: 3,
    placeholder: 'Опишите идею в двух словах: что делаем, для кого, чем полезно…',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);resize:vertical;'
  });
  ideaArea.value = guide.idea;
  ideaArea.addEventListener('input', () => {
    guide.idea = ideaArea.value.trim();
  });
  block.appendChild(field('💬 Ваша идея (мини-интервью)', ideaArea));

  const nameInput = h('input', {
    type: 'text',
    value: guide.projectName,
    placeholder: 'Название проекта',
    style: INLINE_INPUT_STYLE
  });
  nameInput.addEventListener('input', () => {
    guide.projectName = nameInput.value.trim();
  });
  block.appendChild(field('Название проекта', nameInput));

  const platformSelect = h('select', { style: INLINE_INPUT_STYLE });
  for (const option of PLATFORM_OPTIONS) {
    const opt = h('option', { value: option, text: option });
    if (option === guide.platform) opt.selected = true;
    platformSelect.appendChild(opt);
  }
  platformSelect.addEventListener('change', () => {
    guide.platform = platformSelect.value;
  });
  block.appendChild(
    field(
      'Целевая платформа',
      platformSelect,
      'Теоретик и Техник всегда будут знать, под какую платформу проектировать и писать код.'
    )
  );

  const stackInput = h('input', {
    type: 'text',
    value: guide.stack,
    style: INLINE_INPUT_STYLE
  });
  stackInput.addEventListener('input', () => {
    guide.stack = stackInput.value.trim();
  });
  block.appendChild(field('Стек технологий', stackInput));

  const languageSelect = h('select', { style: INLINE_INPUT_STYLE });
  for (const option of LANGUAGE_OPTIONS) {
    const opt = h('option', { value: option, text: option });
    if (option === guide.language) opt.selected = true;
    languageSelect.appendChild(opt);
  }
  languageSelect.addEventListener('change', () => {
    guide.language = languageSelect.value;
  });
  block.appendChild(field('Язык разработки', languageSelect));

  const constraintsArea = h('textarea', {
    rows: 2,
    placeholder: 'Например: только Vanilla JS без фреймворков; офлайн-работа; минимизация веса APK',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);resize:vertical;'
  });
  constraintsArea.value = guide.constraints;
  constraintsArea.addEventListener('input', () => {
    guide.constraints = constraintsArea.value.trim();
  });
  block.appendChild(field('Ключевое ограничение', constraintsArea));

  return block;
}

/* =========================================================================
   9. Шаг 5: Финальная сводка и создание проекта
   ========================================================================= */

function buildFinishStep() {
  const block = h('div', { class: 'v-form' });
  block.appendChild(h('h3', { class: 'settings-title', text: '✅ Шаг 5. Финальная сводка и создание проекта' }));

  block.appendChild(
    teacherHint(
      'Проверьте данные. При нажатии «Создать проект» профиль ключа (keyId) обязательно привязывается к проекту и сохраняется в памяти приложения — токен и настройки шлюза никогда не «слетят» после завершения Мастера. Ниже работает быстрое создание следующего проекта в 2 клика на базе сохранённого ключа.'
    )
  );

  const summary = h('div', { class: 'file-card' });

  const rows = [
    ['Профиль ключа', guide.keyId ? 'привязан ✓ (сохранится вместе с проектом)' : 'НЕ привязан — вернитесь на шаг 1'],
    ['AI-шлюз', guide.baseUrl],
    ['Ping шлюза', guide.pingResult ? (guide.pingResult.ok ? 'пройден ✓' : 'не пройден') : 'не выполнялся'],
    ['Репозиторий', `${guide.owner || '—'}/${guide.repo || '—'} (${guide.branch})`],
    ['Доступ', guide.access ? (guide.access.ok ? 'подтверждён ✓' : 'не подтверждён') : 'не проверялся'],
    ['Память', guide.memoryInitialized ? 'инициализирована ✓' : 'будет создана при первом коммите'],
    ['Проект', guide.projectName || '—'],
    ['Платформа', guide.platform],
    ['Стек', guide.stack],
    ['Язык', guide.language],
    ['Ключевое ограничение', guide.constraints || '—']
  ];

  for (const [label, value] of rows) {
    const row = h('div', { class: 'file-card-header' });
    row.appendChild(h('span', { class: 'file-size', text: label }));
    row.appendChild(h('span', { class: 'file-name', text: value }));
    summary.appendChild(row);
  }

  block.appendChild(summary);

  block.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary',
      style: 'min-height:46px;font-size:15px;',
      text: '✅ Создать проект и начать работу',
      onclick: finishGuide
    })
  );

  block.appendChild(h('h4', { class: 'role-title', text: '⚡ Быстрый новый проект (2 клика, тот же ключ)' }));

  const quickName = h('input', { type: 'text', placeholder: 'Название нового проекта', style: INLINE_INPUT_STYLE });
  const quickRepo = h('input', { type: 'text', placeholder: 'owner/repo нового репозитория', style: INLINE_INPUT_STYLE });

  const quickRow = h('div', { class: 'paste-area-row' });
  quickRow.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary',
      text: '＋ Быстро создать проект',
      onclick: async () => {
        if (!guide.keyId) {
          toast('Сначала создайте первый проект (шаг 1 — ключ обязателен)', 'warning');
          return;
        }
        if (!quickName.value.trim() || !quickRepo.value.trim()) {
          toast('Заполните название и owner/repo', 'warning');
          return;
        }

        const [owner, repo] = quickRepo.value.trim().split('/');

        try {
          const project = await saveProject({
            name: quickName.value.trim(),
            owner: (owner || '').trim(),
            repo: (repo || '').trim(),
            branch: 'main',
            keyId: guide.keyId,
            passport: {
              platform: guide.platform,
              stack: guide.stack,
              constraints: guide.constraints
            }
          });

          toast(`Проект «${project.name}» создан в 2 клика ✓`, 'success');
          quickName.value = '';
          quickRepo.value = '';
        } catch (error) {
          toast(`Не удалось создать проект: ${error.message}`, 'error');
        }
      }
    })
  );

  block.appendChild(field('Название', quickName));
  block.appendChild(field('owner/repo', quickRepo));
  block.appendChild(quickRow);

  return block;
}

async function finishGuide() {
  if (!guide.keyId) {
    toast('Сохраните профиль ключа (шаг 1) — keyId обязателен для проекта', 'warning', 5000);
    guide.step = 0;
    renderGuideStep();
    return;
  }

  if (!guide.owner || !guide.repo) {
    toast('Укажите репозиторий GitHub (шаг 2)', 'warning', 5000);
    guide.step = 1;
    renderGuideStep();
    return;
  }

  if (!guide.projectName) {
    toast('Укажите название проекта (шаг 4)', 'warning', 5000);
    guide.step = 3;
    renderGuideStep();
    return;
  }

  try {
    const project = await saveProject({
      name: guide.projectName,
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
    toast(`Проект «${project.name}» создан — добро пожаловать в MindForge! 🔨`, 'success', 5000);
  } catch (error) {
    toast(`Не удалось сохранить проект: ${error.message}`, 'error', 6000);
  }
}

/* =========================================================================
   10. Обработчик «Далее»
   ========================================================================= */

async function handleNext() {
  switch (guide.step) {
    case 0: {
      const saved = await saveKeyStep();
      if (saved) {
        guide.step = 1;
        renderGuideStep();
      }
      break;
    }

    case 1:
      if (!guide.githubToken) {
        toast('Рекомендуем указать GitHub-токен для работы с репозиторием', 'info', 4000);
      }
      guide.step = 2;
      renderGuideStep();
      break;

    case 2:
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
   11. Инициализация слушателей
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

  document.addEventListener('click', (event) => {
    const target = event.target && event.target.closest
      ? event.target.closest('#btn-start-guide')
      : null;
    if (target) openGuide();
  });
}
