/* =========================================================================
   settings-ui.js — «Конструктор Умов и Пульт», шаблоны площадок,
   свободные настройки и экспорт/импорт по выбранному пути
   -------------------------------------------------------------------------
   • Конструктор Умов: большие многострочные поля «Образа мышления» для 4
     специалистов + быстрые пресеты в 1 тап (Архитектор Android APK,
     Геймдизайнер, Счетовод и аудитор бюджета, Инженер-отладчик, Строгий кодер).
   • Шаблоны AI-площадок (AITUNNEL, Polza AI, ProxyAPI, OpenRouter,
     Google AI Studio, Custom) + отдельные строки моделей для 5 ролей и
     4 кастомных тарифов с правилом «без ругани при пустых полях»
     (автоподстановка deepseek-v4.1-flash-1017).
   • Свободный ввод числовых параметров без потолка и без сброса при наборе:
     рядом с ползунками стоят числовые поля <input type="number">, которые
     НЕ перерисовывают форму и применяют значение по blur / «Сохранить».
   • Независимые тумблеры (потоковый SSE / нативный HTTP, подтягивание .md
     в Прямом режиме, чтение reasoning_content, Diff Guard, авто-карта файлов).
   • Экспорт/импорт всей базы JSON через exportFileReliably (Capacitor
     Filesystem → Documents/MindForge/, navigator.share, скачивание).
   ========================================================================= */

import {
  listKeyProfiles,
  getKeyProfile,
  saveKeyProfile,
  updateKeyProfile,
  deleteKeyProfile,
  getActiveKeyId,
  setActiveKeyId,
  getTariffs,
  getPanelParams,
  exportDatabase,
  importDatabase,
  clearAllData,
  ROLE_IDS,
  TARIFF_IDS
} from './db.js';

import {
  setNativeHttpEnabled,
  exportFileReliably
} from './net.js';

import {
  MIND_PRESETS,
  DEFAULT_ROLE_IMAGES,
  PROVIDER_PRESETS,
  PANEL_DEFAULTS,
  ROLE_LABELS,
  DEFAULT_FALLBACK_MODEL
} from './ai.js';

import {
  getCurrency,
  setCurrency,
  getCurrencyMeta,
  getFxRates,
  setFxRates,
  isPricesInRubles,
  setPricesInRubles,
  CURRENCIES,
  DEFAULT_TARIFF_LABELS
} from './economy.js';

/* =========================================================================
   1. Утилиты рендера
   ========================================================================= */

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

function toast(message, type = 'info', timeout) {
  if (window.MindForge && typeof window.MindForge.showToast === 'function') {
    window.MindForge.showToast(message, type, timeout);
  }
}

const INLINE_INPUT_STYLE =
  'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);';

/* =========================================================================
   2. Состояние настроек
   ========================================================================= */

const settingsState = {
  activeKeyId: null,
  profile: null,
  draft: null,
  profiles: []
};

/* =========================================================================
   3. Инициализация и открытие конструктора
   ========================================================================= */

export function initSettingsUI() {
  const closeBtn = document.getElementById('btn-mind-constructor-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      const modal = document.getElementById('modal-mind-constructor');
      if (modal) modal.hidden = true;
    });
  }
}

export async function openMindConstructor() {
  const modal = document.getElementById('modal-mind-constructor');
  if (!modal) return;

  // Всегда перезагружаем состояние перед открытием: если профиль изменился
  // (или создаётся впервые) — форма строится по актуальным данным,
  // а не по пустому/устаревшему draft. Это чинит «пустой раздел».
  try {
    await loadSettingsState();
  } catch (error) {
    toast(`Не удалось загрузить настройки: ${error.message}`, 'error', 5000);
  }

  renderMindConstructor();
  modal.hidden = false;
  modal.scrollTop = 0;

  const body = document.getElementById('mind-constructor-content');
  if (body) body.scrollTop = 0;
}

async function loadSettingsState() {
  const activeKeyId = getActiveKeyId();

  if (!activeKeyId) {
    // Автосоздание профиля при первом запуске
    const profile = await saveKeyProfile({
      name: 'Мой профиль AITUNNEL',
      preset: 'aitunnel',
      baseUrl: PROVIDER_PRESETS.aitunnel.baseUrl
    });
    setActiveKeyId(profile.id);
    settingsState.activeKeyId = profile.id;
    settingsState.profile = profile;
    settingsState.draft = JSON.parse(JSON.stringify(profile));
    settingsState.profiles = [profile];
    return;
  }

  const profile = await getKeyProfile(activeKeyId);
  settingsState.activeKeyId = activeKeyId;
  settingsState.profile = profile || null;
  settingsState.draft = profile ? JSON.parse(JSON.stringify(profile)) : null;

  try {
    settingsState.profiles = await listKeyProfiles();
  } catch {
    settingsState.profiles = settingsState.profile ? [settingsState.profile] : [];
  }
}

/* =========================================================================
   4. Главный рендер конструктора
   ========================================================================= */

function renderMindConstructor() {
  const container = document.getElementById('mind-constructor-content');
  if (!container) return;

  container.innerHTML = '';

  if (!settingsState.draft) {
    container.appendChild(
      h('div', { class: 'form-hint', text: 'Профиль ключа не найден. Нажмите кнопку ниже, чтобы создать новый профиль.' })
    );
    container.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-primary',
        text: '＋ Создать профиль ключа',
        onclick: async () => {
          await createNewKeyProfile('Новый профиль', 'aitunnel');
          toast('Профиль создан — заполните поля и нажмите «Сохранить»', 'info', 5000);
        }
      })
    );
    return;
  }

  const draft = settingsState.draft;

  if (!draft.panel) draft.panel = {};
  if (!draft.roles) draft.roles = {};
  if (!draft.tariffs) draft.tariffs = {};

  container.appendChild(buildProfileSection(draft));
  container.appendChild(buildMindsSection(draft));
  container.appendChild(buildProvidersSection(draft));
  container.appendChild(buildRolesSection(draft));
  container.appendChild(buildTariffsSection(draft));
  container.appendChild(buildNumericSection(draft));
  container.appendChild(buildTogglesSection(draft));
  container.appendChild(buildEconomySection());
  container.appendChild(buildBackupSection());
  container.appendChild(buildSaveBar());
}

function ensureRole(draft, role) {
  if (!draft.roles[role]) {
    draft.roles[role] = { modelId: '', baseUrl: '', apiKey: '', systemRole: '' };
  }
  return draft.roles[role];
}

function ensureTariff(draft, tariffId) {
  if (!draft.tariffs[tariffId]) {
    draft.tariffs[tariffId] = {
      label: DEFAULT_TARIFF_LABELS[tariffId],
      modelId: '',
      inputPrice: 0,
      outputPrice: 0,
      coefficient: 1
    };
  }
  return draft.tariffs[tariffId];
}

/* =========================================================================
   5. Профиль ключа
   ========================================================================= */

function buildProfileSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '🔐 Профиль ключа и шлюз' }));

  // Селектор профилей: заполняется ДО вставки в DOM из уже загруженного
  // списка (settingsState.profiles), а не асинхронным «после» — это
  // гарантированно даёт непустой выпадающий список.
  const selector = h('select', { class: 'settings-select', 'aria-label': 'Профиль ключа', style: INLINE_INPUT_STYLE });

  const profiles = settingsState.profiles && settingsState.profiles.length
    ? settingsState.profiles
    : settingsState.profile
      ? [settingsState.profile]
      : [];

  if (!profiles.length) {
    selector.appendChild(h('option', { value: '', text: '— нет профилей —' }));
  } else {
    for (const profile of profiles) {
      const option = h('option', { value: profile.id, text: profile.name || 'Безымянный профиль' });
      if (profile.id === settingsState.activeKeyId) option.selected = true;
      selector.appendChild(option);
    }
  }

  selector.addEventListener('change', async () => {
    if (!selector.value) return;
    setActiveKeyId(selector.value);
    try {
      await loadSettingsState();
      renderMindConstructor();
      toast('Профиль ключа переключён', 'success');
    } catch (error) {
      toast(`Не удалось переключить профиль: ${error.message}`, 'error');
    }
  });

  section.appendChild(field('Активный профиль', selector));

  const nameInput = h('input', {
    type: 'text',
    placeholder: 'Название профиля',
    value: draft.name || '',
    style: INLINE_INPUT_STYLE
  });
  nameInput.addEventListener('input', () => {
    draft.name = nameInput.value;
  });
  section.appendChild(field('Название профиля', nameInput));

  const baseUrlInput = h('input', {
    type: 'url',
    placeholder: 'https://api.example.com/v1',
    value: draft.baseUrl || '',
    style: INLINE_INPUT_STYLE
  });
  baseUrlInput.addEventListener('input', () => {
    draft.baseUrl = baseUrlInput.value.trim();
  });
  section.appendChild(field('Base URL AI-шлюза', baseUrlInput));

  const apiKeyInput = h('input', {
    type: 'password',
    placeholder: 'sk-... или ключ площадки (один на все роли)',
    value: draft.apiKey || '',
    style: INLINE_INPUT_STYLE
  });
  apiKeyInput.addEventListener('input', () => {
    draft.apiKey = apiKeyInput.value.trim();
  });
  section.appendChild(
    field(
      'API-ключ шлюза (общий для всех специалистов)',
      apiKeyInput,
      'Если это поле заполнено — ключ автоматически наследуется всеми ролями с пустыми полями.'
    )
  );

  const githubInput = h('input', {
    type: 'password',
    placeholder: 'ghp_... или github_pat_...',
    value: draft.githubToken || '',
    style: INLINE_INPUT_STYLE
  });
  githubInput.addEventListener('input', () => {
    draft.githubToken = githubInput.value.trim();
  });
  section.appendChild(field('GitHub-токен (для коммитов)', githubInput));

  return section;
}

/* =========================================================================
   6. Конструктор Умов
   ========================================================================= */

function buildMindsSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(
    h('h3', { class: 'settings-title', text: '🧠 Конструктор Умов (Образ мышления)' })
  );
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Пользовательский «Образ мышления» задаёт характер и стиль специалиста. Технический протокол упаковки файлов добавляется автоматически и отделён от этого поля.'
    })
  );

  const rolesForEditor = ['theorist', 'technician', 'doctor', 'direct'];

  for (const role of rolesForEditor) {
    const roleData = ensureRole(draft, role);
    const roleBlock = h('div', { class: 'role-editor' });
    roleBlock.appendChild(h('h4', { class: 'role-title', text: `${ROLE_LABELS[role]} (${role})` }));

    const presetsRow = h('div', { class: 'preset-row', style: 'flex-wrap:wrap;' });

    for (const preset of Object.values(MIND_PRESETS)) {
      if (!preset.roles.includes(role)) continue;
      const btn = h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-mini',
        text: preset.label
      });
      btn.addEventListener('click', () => {
        textarea.value = preset.text;
        roleData.systemRole = preset.text;
        toast(`Пресет «${preset.label}» применён — поле открыто для правок`, 'info');
      });
      presetsRow.appendChild(btn);
    }

    roleBlock.appendChild(presetsRow);

    const textarea = h('textarea', {
      rows: 6,
      placeholder: `Образ мышления для роли «${ROLE_LABELS[role]}»`,
      style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);resize:vertical;min-height:120px;'
    });
    textarea.value = roleData.systemRole || DEFAULT_ROLE_IMAGES[role] || '';
    textarea.addEventListener('input', () => {
      roleData.systemRole = textarea.value;
    });
    roleBlock.appendChild(field(null, textarea));

    const roleBaseUrl = h('input', {
      type: 'url',
      placeholder: 'Если пусто — используется Base URL профиля',
      value: roleData.baseUrl || '',
      style: INLINE_INPUT_STYLE
    });
    roleBaseUrl.addEventListener('input', () => {
      roleData.baseUrl = roleBaseUrl.value.trim();
    });

    const roleKey = h('input', {
      type: 'password',
      placeholder: 'Если пусто — используется API-ключ профиля',
      value: roleData.apiKey || '',
      style: INLINE_INPUT_STYLE
    });
    roleKey.addEventListener('input', () => {
      roleData.apiKey = roleKey.value.trim();
    });

    const roleRow = h('div', { class: 'role-row', style: 'display:flex;flex-direction:column;gap:6px;' });
    roleRow.appendChild(field('Отдельный Base URL для роли', roleBaseUrl));
    roleRow.appendChild(field('Отдельный API-ключ для роли', roleKey));
    roleBlock.appendChild(roleRow);

    section.appendChild(roleBlock);
  }

  return section;
}

/* =========================================================================
   7. Шаблоны площадок
   ========================================================================= */

function buildProvidersSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '🌐 Шаблоны AI-площадок' }));

  const row = h('div', { class: 'preset-row', style: 'flex-wrap:wrap;' });

  for (const preset of Object.values(PROVIDER_PRESETS)) {
    const btn = h('button', {
      type: 'button',
      class: `btn btn-mini ${draft.preset === preset.id ? 'btn-primary' : 'btn-secondary'}`,
      text: preset.label
    });

    btn.addEventListener('click', () => {
      draft.preset = preset.id;
      if (preset.baseUrl) draft.baseUrl = preset.baseUrl;
      setPricesInRubles(Boolean(preset.pricesInRubles));
      renderMindConstructor();
      toast(`Шаблон «${preset.label}» применён`, 'success');
    });

    row.appendChild(btn);
  }

  section.appendChild(row);
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Base URL подставляется автоматически и остаётся доступным для ручной правки.'
    })
  );

  return section;
}

/* =========================================================================
   8. Модели для 5 ролей
   ========================================================================= */

function buildRolesSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '🎯 ID моделей для 5 ролей' }));
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: `Пустые поля при сохранении автоматически получают ${DEFAULT_FALLBACK_MODEL} — без ошибок и «ругани».`
    })
  );

  for (const role of ROLE_IDS) {
    const roleData = ensureRole(draft, role);

    const input = h('input', {
      type: 'text',
      placeholder: `Модель для роли «${ROLE_LABELS[role]}» (по умолчанию ${DEFAULT_FALLBACK_MODEL})`,
      value: roleData.modelId || '',
      style: INLINE_INPUT_STYLE
    });

    input.addEventListener('input', () => {
      roleData.modelId = input.value.trim();
    });

    section.appendChild(field(`${ROLE_LABELS[role]} (${role})`, input));
  }

  return section;
}

/* =========================================================================
   9. Тарифы
   ========================================================================= */

function buildTariffsSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '💰 4 кастомных тарифа' }));
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'ID модели, цена входа/выхода за 1M токенов и коэффициент запаса на правки. Ручной ввод имеет абсолютный приоритет.'
    })
  );

  for (const tariffId of TARIFF_IDS) {
    const tariffData = ensureTariff(draft, tariffId);

    const tariffBlock = h('div', { class: 'tariff-editor' });
    tariffBlock.appendChild(
      h('h4', {
        class: 'role-title',
        text: `${tariffData.label || DEFAULT_TARIFF_LABELS[tariffId]} (${tariffId})`
      })
    );

    const modelInput = h('input', {
      type: 'text',
      placeholder: DEFAULT_FALLBACK_MODEL,
      value: tariffData.modelId || '',
      style: INLINE_INPUT_STYLE
    });
    modelInput.addEventListener('input', () => {
      tariffData.modelId = modelInput.value.trim();
    });

    const inputPriceInput = h('input', {
      type: 'number',
      step: '0.01',
      min: '0',
      value: String(tariffData.inputPrice || 0),
      style: INLINE_INPUT_STYLE
    });
    inputPriceInput.addEventListener('input', () => {
      tariffData.inputPrice = Number(inputPriceInput.value) || 0;
    });

    const outputPriceInput = h('input', {
      type: 'number',
      step: '0.01',
      min: '0',
      value: String(tariffData.outputPrice || 0),
      style: INLINE_INPUT_STYLE
    });
    outputPriceInput.addEventListener('input', () => {
      tariffData.outputPrice = Number(outputPriceInput.value) || 0;
    });

    const coeffInput = h('input', {
      type: 'number',
      step: '0.1',
      min: '0.1',
      value: String(tariffData.coefficient || 1),
      style: INLINE_INPUT_STYLE
    });
    coeffInput.addEventListener('input', () => {
      tariffData.coefficient = Number(coeffInput.value) || 1;
    });

    tariffBlock.appendChild(field('ID модели', modelInput));
    tariffBlock.appendChild(field('Цена входа (за 1M токенов)', inputPriceInput));
    tariffBlock.appendChild(field('Цена выхода (за 1M токенов)', outputPriceInput));
    tariffBlock.appendChild(field('Коэффициент запаса', coeffInput));

    section.appendChild(tariffBlock);
  }

  return section;
}

/* =========================================================================
   10. Свободные числовые параметры (ползунок + number input)
   ========================================================================= */

const NUMERIC_PARAMS = [
  {
    key: 'maxTokens',
    label: 'Max Tokens',
    hint: 'Максимальное количество токенов в ответе модели',
    min: 256,
    max: 65536,
    step: 256,
    fallback: PANEL_DEFAULTS.maxTokens
  },
  {
    key: 'temperature',
    label: 'Temperature',
    hint: 'Креативность (0 = строгость, 1 = разнообразие). Рассуждающим моделям не отправляется.',
    min: 0,
    max: 2,
    step: 0.05,
    fallback: PANEL_DEFAULTS.temperature
  },
  {
    key: 'historyDepth',
    label: 'Глубина памяти чата',
    hint: 'Сколько последних сообщений передаётся модели (скользящее окно «Анти-хлам»)',
    min: 2,
    max: 100,
    step: 2,
    fallback: PANEL_DEFAULTS.historyDepth
  },
  {
    key: 'wordCollapseThreshold',
    label: 'Порог сворачивания слов',
    hint: 'Сообщения длиннее N слов сворачиваются в аккуратный спойлер',
    min: 20,
    max: 500,
    step: 10,
    fallback: PANEL_DEFAULTS.wordCollapseThreshold
  },
  {
    key: 'overloadThreshold',
    label: 'Порог перегруза контекста',
    hint: 'Количество токенов контекста, при котором подсвечивается предупреждение (по умолчанию 20000)',
    min: 5000,
    max: 500000,
    step: 1000,
    fallback: PANEL_DEFAULTS.overloadThreshold
  }
];

function buildNumericSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '⚙️ Свободные настройки параметров' }));
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Числовые поля вводятся напрямую с клавиатуры — значение не сбрасывается во время набора и применяется по blur или кнопке «Сохранить».'
    })
  );

  for (const param of NUMERIC_PARAMS) {
    const currentValue = Number(draft.panel[param.key]) || param.fallback;

    const block = h('div', { class: 'numeric-param' });
    block.appendChild(h('div', { class: 'numeric-label', text: param.label }));

    const controlsRow = h('div', { class: 'numeric-controls', style: 'display:flex;align-items:center;gap:8px;' });

    const range = h('input', {
      type: 'range',
      class: 'settings-range',
      min: String(param.min),
      max: String(param.max),
      step: String(param.step),
      value: String(currentValue)
    });

    const numberInput = h('input', {
      type: 'number',
      class: 'settings-number',
      step: String(param.step),
      value: String(currentValue),
      style: 'width:110px;padding:6px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
    });

    range.addEventListener('input', () => {
      numberInput.value = range.value;
      draft.panel[param.key] = Number(range.value);
    });

    // Ввод цифр НЕ перерисовывает форму и НЕ сбрасывает значение
    numberInput.addEventListener('input', () => {
      const value = Number(numberInput.value);
      if (Number.isFinite(value)) {
        draft.panel[param.key] = value;
        range.value = String(value);
      }
    });

    numberInput.addEventListener('blur', () => {
      const value = Number(numberInput.value);
      if (!Number.isFinite(value) || value < 0) {
        numberInput.value = String(param.fallback);
        draft.panel[param.key] = param.fallback;
      }
    });

    controlsRow.appendChild(range);
    controlsRow.appendChild(numberInput);
    block.appendChild(controlsRow);
    block.appendChild(h('div', { class: 'form-hint', text: param.hint }));

    section.appendChild(block);
  }

  return section;
}

/* =========================================================================
   11. Тумблеры
   ========================================================================= */

const TOGGLES = [
  {
    key: 'streamingEnabled',
    label: 'Потоковый SSE (streaming)',
    hint: 'Ответ модели приходит по кусочкам с 1-й секунды в реальном времени',
    default: true
  },
  {
    key: 'nativeHttp',
    label: 'Нативный HTTP (CapacitorHttp)',
    hint: 'Обходит CORS внутри Android APK, но буферизует ответ до конца',
    default: false
  },
  {
    key: 'pullMdInDirect',
    label: 'Подтягивание .md в Прямом режиме',
    hint: 'Подгружать ARCHITECTURE.md, DEVLOG.md и .ai-rules.md в системный промпт',
    default: true
  },
  {
    key: 'reasoningContent',
    label: 'Чтение reasoning_content',
    hint: 'Рассуждения модели (deepseek-reasoner, QwQ). Внимание: рассуждающим моделям temperature не отправляется (иначе 400)',
    default: false
  },
  {
    key: 'diffGuardEnabled',
    label: 'Diff Guard',
    hint: 'Предупреждение при сокращении кода сильнее порога перед пушем',
    default: true
  },
  {
    key: 'autoFileMap',
    label: 'Авто-карта файлов',
    hint: 'Обновлять дерево и карту зависимостей в ARCHITECTURE.md после каждого пуша',
    default: true
  }
];

function buildTogglesSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '🔳 Дополнительные фишки' }));

  for (const toggle of TOGGLES) {
    const isChecked = draft.panel[toggle.key] !== undefined
      ? Boolean(draft.panel[toggle.key])
      : toggle.default;

    const row = h('label', { class: 'toggle-row' });

    const checkbox = h('input', { type: 'checkbox', class: 'toggle-checkbox' });
    checkbox.checked = isChecked;

    const textBlock = h('div', { class: 'toggle-text' });
    textBlock.appendChild(h('div', { class: 'toggle-label', text: toggle.label }));
    textBlock.appendChild(h('div', { class: 'form-hint', text: toggle.hint }));

    checkbox.addEventListener('change', () => {
      draft.panel[toggle.key] = checkbox.checked;
      if (toggle.key === 'nativeHttp') {
        setNativeHttpEnabled(checkbox.checked);
      }
    });

    row.appendChild(checkbox);
    row.appendChild(textBlock);
    section.appendChild(row);
  }

  // Порог Diff Guard
  const dgBlock = h('div', { class: 'numeric-param' });
  dgBlock.appendChild(
    h('div', { class: 'numeric-label', text: 'Порог сокращения кода Diff Guard (%)' })
  );

  const dgInput = h('input', {
    type: 'number',
    min: '5',
    max: '90',
    step: '5',
    value: String(
      draft.panel.diffGuardThresholdPercent !== undefined
        ? draft.panel.diffGuardThresholdPercent
        : PANEL_DEFAULTS.diffGuardThresholdPercent
    ),
    style: 'width:110px;padding:6px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });

  dgInput.addEventListener('input', () => {
    draft.panel.diffGuardThresholdPercent = Number(dgInput.value) || 30;
  });

  dgBlock.appendChild(dgInput);
  section.appendChild(dgBlock);

  return section;
}

/* =========================================================================
   12. Валюты и курсы (мини-секция экономики)
   ========================================================================= */

function buildEconomySection() {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '💱 Валюта и курсы' }));

  const currencySelect = h('select', { style: INLINE_INPUT_STYLE });
  for (const currency of Object.values(CURRENCIES)) {
    const opt = h('option', { value: currency.code, text: `${currency.code} (${currency.symbol}) — ${currency.label}` });
    if (currency.code === getCurrency()) opt.selected = true;
    currencySelect.appendChild(opt);
  }
  currencySelect.addEventListener('change', () => {
    try {
      setCurrency(currencySelect.value);
      toast('Валюта расчётов обновлена', 'success');
    } catch (error) {
      toast(`Ошибка: ${error.message}`, 'error');
    }
  });
  section.appendChild(field('Расчётная валюта', currencySelect));

  const rublesToggle = h('label', { class: 'toggle-row' });
  const rublesCheckbox = h('input', { type: 'checkbox', class: 'toggle-checkbox' });
  rublesCheckbox.checked = isPricesInRubles();
  rublesCheckbox.addEventListener('change', () => {
    setPricesInRubles(rublesCheckbox.checked);
    toast(
      rublesCheckbox.checked ? 'Цены считаются в рублях' : 'Цены считаются в выбранной валюте',
      'info'
    );
  });

  const rublesText = h('div', { class: 'toggle-text' });
  rublesText.appendChild(h('div', { class: 'toggle-label', text: 'Цены тарифов — в рублях (AITUNNEL / Polza AI)' }));
  rublesText.appendChild(
    h('div', { class: 'form-hint', text: 'Отключите, если площадка выставляет счета в долларах или евро.' })
  );

  rublesToggle.appendChild(rublesCheckbox);
  rublesToggle.appendChild(rublesText);
  section.appendChild(rublesToggle);

  const fx = getFxRates();
  const usdInput = h('input', {
    type: 'number',
    step: '0.01',
    min: '0',
    value: String(fx.USD || 95),
    style: 'width:110px;padding:6px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });
  usdInput.addEventListener('change', () => {
    setFxRates({ USD: Number(usdInput.value) || 95 });
  });

  const eurInput = h('input', {
    type: 'number',
    step: '0.01',
    min: '0',
    value: String(fx.EUR || 105),
    style: 'width:110px;padding:6px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });
  eurInput.addEventListener('change', () => {
    setFxRates({ EUR: Number(eurInput.value) || 105 });
  });

  const fxRow = h('div', { class: 'role-row', style: 'display:flex;flex-direction:column;gap:6px;' });
  fxRow.appendChild(field('Курс: рублей за 1 USD', usdInput));
  fxRow.appendChild(field('Курс: рублей за 1 EUR', eurInput));
  section.appendChild(fxRow);

  return section;
}

/* =========================================================================
   13. Экспорт / импорт по выбранному пути
   ========================================================================= */

function buildBackupSection() {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '💾 Экспорт / импорт базы' }));
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Экспорт всей базы JSON гарантированно сохраняется в Documents/MindForge/ (нативная запись), либо передаётся через «Поделиться», либо скачивается. Импорт — из выбранного файла с опциональным шифрованием AES-GCM.'
    })
  );

  const exportRow = h('div', { class: 'preset-row', style: 'flex-wrap:wrap;' });

  const exportPlainBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary',
    text: '📤 Экспорт JSON'
  });
  exportPlainBtn.addEventListener('click', () => exportBackup(false));

  const exportEncryptedBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary',
    text: '🔐 Экспорт с паролем'
  });
  exportEncryptedBtn.addEventListener('click', () => exportBackup(true));

  const importBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary',
    text: '📥 Импорт из файла'
  });
  importBtn.addEventListener('click', () => {
    const input = h('input', { type: 'file', accept: '.json,application/json' });
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      if (!file) return;

      try {
        const text = await file.text();
        const passphrase = window.prompt(
          'Введите пароль архива (оставьте пустым для обычного JSON):'
        );
        const counts = await importDatabase(text, passphrase ? { passphrase } : {});
        toast(`Импорт завершён: ${JSON.stringify(counts)}`, 'success', 5000);
        await loadSettingsState();
        renderMindConstructor();
      } catch (error) {
        toast(`Ошибка импорта: ${error.message}`, 'error', 6000);
      }
    });
    input.click();
  });

  exportRow.appendChild(exportPlainBtn);
  exportRow.appendChild(exportEncryptedBtn);
  exportRow.appendChild(importBtn);
  section.appendChild(exportRow);

  // Опасная зона
  const dangerZone = h('div', { class: 'danger-zone' });
  dangerZone.appendChild(h('h4', { class: 'role-title', text: '⚠️ Опасная зона' }));

  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn-danger',
    text: '🗑 Полный сброс всех данных'
  });
  resetBtn.addEventListener('click', async () => {
    const confirmed = window.confirm(
      'Удалить ВСЕ проекты, ветки чатов, ключи, кольцо точек и чеки безвозвратно?'
    );
    if (!confirmed) return;

    try {
      await clearAllData();
      settingsState.activeKeyId = null;
      settingsState.profile = null;
      settingsState.draft = null;
      settingsState.profiles = [];
      await loadSettingsState();
      renderMindConstructor();
      toast('Все данные удалены', 'success');
    } catch (error) {
      toast(`Ошибка сброса: ${error.message}`, 'error');
    }
  });

  dangerZone.appendChild(resetBtn);
  section.appendChild(dangerZone);

  return section;
}

async function exportBackup(withPassword) {
  try {
    let passphrase = null;
    if (withPassword) {
      passphrase = window.prompt('Введите пароль для шифрования архива (AES-GCM):');
      if (!passphrase) {
        toast('Экспорт отменён — пароль не введён', 'warning');
        return;
      }
    }

    const data = await exportDatabase(passphrase ? { passphrase } : {});
    const json = JSON.stringify(data, null, 2);
    const filename = `mindforge-backup-${new Date().toISOString().slice(0, 10)}.json`;

    const result = await exportFileReliably(filename, json, 'application/json');

    if (result.ok) {
      if (result.method === 'filesystem') {
        toast(`База сохранена: ${result.path}${result.uri ? ` (${result.uri})` : ''}`, 'success', 6000);
      } else if (result.method === 'share') {
        toast('База передана через «Поделиться»', 'success');
      } else {
        toast('Файл базы скачан', 'success');
      }
    } else if (result.canceled) {
      toast('Экспорт отменён', 'info');
    } else {
      toast(`Ошибка экспорта: ${result.error || 'неизвестная'}`, 'error');
    }
  } catch (error) {
    toast(`Ошибка экспорта: ${error.message}`, 'error', 6000);
  }
}

/* =========================================================================
   14. Сохранение
   ========================================================================= */

function buildSaveBar() {
  const bar = h('div', { class: 'save-bar', style: 'position:sticky;bottom:0;background:#10131B;border-top:1px solid var(--border-1);padding:8px;display:flex;gap:6px;' });

  const saveBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '💾 Сохранить все настройки'
  });
  saveBtn.addEventListener('click', saveAllSettings);

  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    text: '↩ Сбросить'
  });
  resetBtn.addEventListener('click', async () => {
    await loadSettingsState();
    renderMindConstructor();
    toast('Изменения сброшены', 'info');
  });

  bar.appendChild(saveBtn);
  bar.appendChild(resetBtn);
  return bar;
}

async function saveAllSettings() {
  if (!settingsState.draft) {
    toast('Нет активного профиля', 'warning');
    return;
  }

  const draft = settingsState.draft;

  // Правило «без ругани при пустых полях» — только для modelId
  for (const role of ROLE_IDS) {
    const roleData = ensureRole(draft, role);
    if (!roleData.modelId) {
      roleData.modelId = DEFAULT_FALLBACK_MODEL;
    }
    // Поля apiKey и baseUrl ролей НЕ трогаем: пустое = наследование
    // из профиля (см. sanitizeKey в ai.js)
  }
  for (const tariffId of TARIFF_IDS) {
    const tariffData = ensureTariff(draft, tariffId);
    if (!tariffData.modelId) {
      tariffData.modelId = DEFAULT_FALLBACK_MODEL;
    }
  }

  try {
    await updateKeyProfile(settingsState.activeKeyId, {
      name: draft.name,
      preset: draft.preset,
      baseUrl: draft.baseUrl,
      apiKey: draft.apiKey,
      githubToken: draft.githubToken,
      roles: draft.roles,
      tariffs: draft.tariffs,
      panel: draft.panel
    });

    await loadSettingsState();
    toast('Все настройки сохранены', 'success');
  } catch (error) {
    toast(`Ошибка сохранения: ${error.message}`, 'error', 6000);
  }
}

/* =========================================================================
   15. Публичное API
   ========================================================================= */

export async function refreshSettings() {
  await loadSettingsState();
  renderMindConstructor();
}

export function getSettingsState() {
  return {
    activeKeyId: settingsState.activeKeyId,
    profile: settingsState.profile
  };
}

export async function createNewKeyProfile(name, preset = 'custom') {
  const profile = await saveKeyProfile({ name: name || 'Новый профиль', preset });
  setActiveKeyId(profile.id);
  await loadSettingsState();
  renderMindConstructor();
  return profile;
}

export async function deleteActiveKeyProfile() {
  if (!settingsState.activeKeyId) return false;
  const confirmed = window.confirm('Удалить активный профиль ключа?');
  if (!confirmed) return false;

  await deleteKeyProfile(settingsState.activeKeyId);
  settingsState.activeKeyId = null;
  settingsState.profile = null;
  settingsState.draft = null;
  settingsState.profiles = [];
  await loadSettingsState();
  renderMindConstructor();
  toast('Профиль ключа удалён', 'success');
  return true;
}

export function onKeyChanged() {
  loadSettingsState().then(() => renderMindConstructor());
}
