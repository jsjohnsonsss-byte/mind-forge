/* =========================================================================
   settings-ui.js — «Конструктор Умов», шаблоны площадок, свободные настройки
   и экспорт/импорт по выбранному пути
   -------------------------------------------------------------------------
   • Конструктор Умов: большие многострочные поля «Образа мышления» для 4
     специалистов + быстрые пресеты в 1 тап (Архитектор Android APK,
     Геймдизайнер, Счетовод и аудитор бюджета, Инженер-отладчик, Строгий кодер).
   • Шаблоны популярных AI-площадок (AITUNNEL, Polza AI, ProxyAPI, OpenRouter,
     Google AI Studio, Custom) + отдельные строки моделей для 5 ролей и
     4 кастомных тарифов с правилом «без ругани при пустых полях».
   • Свободный ввод числовых параметров без потолка и без сброса при наборе:
     рядом с ползунками стоят прямые числовые поля <input type="number">,
     которые НЕ перерисовывают форму и применяют значение по blur / «Сохранить».
   • Независимые тумблеры для всех фишек + экспорт/импорт всей базы JSON
     по выбранному пути (showSaveFilePicker / navigator.share).
   ========================================================================= */

import {
  listKeyProfiles,
  getKeyProfile,
  saveKeyProfile,
  updateKeyProfile,
  deleteKeyProfile,
  getActiveKeyId,
  setActiveKeyId,
  getRoleConfig,
  setRoleConfig,
  getTariffs,
  saveTariff,
  getPanelParams,
  savePanelParams,
  applyPanelDefaults,
  ROOM_IDS,
  ROLE_IDS,
  TARIFF_IDS,
  exportDatabase,
  importDatabase,
  clearAllData,
  getStorageStats,
  createId
} from './db.js';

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
  getPricingCurrency,
  CURRENCIES,
  DEFAULT_TARIFF_LABELS
} from './economy.js';

import { setNativeHttpEnabled, isNativeHttpEnabled } from './net.js';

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
    } else if (key === 'html') {
      el.innerHTML = value;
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
    const label = h('label', { text: labelText });
    wrapper.appendChild(label);
  }
  wrapper.appendChild(control);
  if (hint) wrapper.appendChild(h('div', { class: 'form-hint', text: hint }));
  return wrapper;
}

function toast(message, type = 'info') {
  if (window.MindForge && typeof window.MindForge.showToast === 'function') {
    window.MindForge.showToast(message, type);
  }
}

/* =========================================================================
   2. Состояние настроек
   ========================================================================= */

const settingsState = {
  activeKeyId: null,
  profile: null,
  draft: {},
  dirty: false,
  originalPanel: null
};

/* =========================================================================
   3. Инициализация и открытие конструктора
   ========================================================================= */

export function initSettingsUI() {
  // Загружаем состояние при первом обращении
  loadSettingsState();
}

export async function openMindConstructor() {
  const modal = document.getElementById('modal-mind-constructor');
  if (!modal) return;

  await loadSettingsState();
  renderMindConstructor();

  modal.hidden = false;
  bindModalClose(modal, 'btn-mind-constructor-close');
}

function bindModalClose(modal, closeBtnId) {
  const closeBtn = document.getElementById(closeBtnId);
  if (closeBtn) {
    closeBtn.onclick = () => {
      modal.hidden = true;
    };
  }
}

async function loadSettingsState() {
  const activeKeyId = getActiveKeyId();

  if (!activeKeyId) {
    // Автосоздание профиля по умолчанию при первом запуске
    const profile = await saveKeyProfile({
      name: 'Мой профиль AITUNNEL',
      preset: 'aitunnel',
      baseUrl: PROVIDER_PRESETS.aitunnel.baseUrl
    });
    setActiveKeyId(profile.id);
    settingsState.activeKeyId = profile.id;
    settingsState.profile = profile;
    settingsState.draft = JSON.parse(JSON.stringify(profile));
    return;
  }

  const profile = await getKeyProfile(activeKeyId);
  settingsState.activeKeyId = activeKeyId;
  settingsState.profile = profile;
  settingsState.draft = profile ? JSON.parse(JSON.stringify(profile)) : null;
  settingsState.originalPanel = profile && profile.panel ? { ...profile.panel } : {};
}

/* =========================================================================
   4. Главный рендер «Конструктора Умов»
   ========================================================================= */

async function renderMindConstructor() {
  const container = document.getElementById('mind-constructor-content');
  if (!container) return;

  container.innerHTML = '';

  if (!settingsState.draft) {
    container.appendChild(
      h('div', { class: 'form-hint', text: 'Профиль ключа не найден. Создайте новый профиль.' })
    );
    return;
  }

  const draft = settingsState.draft;

  // ─── Секция: Профиль ключа и площадка ───
  container.appendChild(buildProfileSection(draft));

  // ─── Секция: Конструктор Умов (образы мышления) ───
  container.appendChild(buildMindsSection(draft));

  // ─── Секция: Шаблоны площадок ───
  container.appendChild(buildProvidersSection(draft));

  // ─── Секция: Модели для 5 ролей ───
  container.appendChild(buildRolesSection(draft));

  // ─── Секция: 4 кастомных тарифа ───
  container.appendChild(buildTariffsSection(draft));

  // ─── Секция: Свободные настройки (ползунки + числа) ───
  container.appendChild(buildNumericSection(draft));

  // ─── Секция: Тумблеры ───
  container.appendChild(buildTogglesSection(draft));

  // ─── Секция: Экспорт / импорт ───
  container.appendChild(buildBackupSection(draft));

  // ─── Кнопка «Сохранить» (sticky внизу) ───
  container.appendChild(buildSaveBar());
}

/* =========================================================================
   5. Профиль ключа
   ========================================================================= */

function buildProfileSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '🔐 Профиль ключа и шлюз' }));

  const list = listKeyProfiles();

  const selector = h('select', {
    class: 'settings-select',
    'aria-label': 'Профиль ключа'
  });

  list.then((profiles) => {
    profiles.forEach((profile) => {
      const option = h('option', {
        value: profile.id,
        text: profile.name
      });
      if (profile.id === settingsState.activeKeyId) option.selected = true;
      selector.appendChild(option);
    });
  });

  selector.addEventListener('change', async () => {
    const keyId = selector.value;
    setActiveKeyId(keyId);
    await loadSettingsState();
    renderMindConstructor();
    toast('Профиль ключа переключен', 'success');
  });

  section.appendChild(field('Активный профиль', selector));

  const nameInput = h('input', {
    type: 'text',
    class: 'settings-input',
    value: draft.name || '',
    placeholder: 'Название профиля'
  });
  nameInput.addEventListener('input', () => {
    settingsState.draft.name = nameInput.value;
  });

  section.appendChild(field('Название профиля', nameInput));

  const baseUrlInput = h('input', {
    type: 'url',
    class: 'settings-input',
    value: draft.baseUrl || '',
    placeholder: 'https://api.example.com/v1'
  });
  baseUrlInput.addEventListener('input', () => {
    settingsState.draft.baseUrl = baseUrlInput.value;
  });

  section.appendChild(field('Base URL AI-шлюза', baseUrlInput));

  const apiKeyInput = h('input', {
    type: 'password',
    class: 'settings-input',
    value: draft.apiKey || '',
    placeholder: 'sk-... или другой ключ'
  });
  apiKeyInput.addEventListener('input', () => {
    settingsState.draft.apiKey = apiKeyInput.value;
  });

  section.appendChild(field('API-ключ шлюза', apiKeyInput));

  const githubInput = h('input', {
    type: 'password',
    class: 'settings-input',
    value: draft.githubToken || '',
    placeholder: 'ghp_... или github_pat_...'
  });
  githubInput.addEventListener('input', () => {
    settingsState.draft.githubToken = githubInput.value;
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
    const roleData = (draft.roles && draft.roles[role]) || {};
    const current = roleData.systemRole || DEFAULT_ROLE_IMAGES[role] || '';

    const roleBlock = h('div', { class: 'role-editor' });
    roleBlock.appendChild(
      h('h4', { class: 'role-title', text: `${ROLE_LABELS[role]} (${role})` })
    );

    const presetsRow = h('div', { class: 'preset-row' });

    // Пресеты, подходящие для этой роли
    for (const preset of Object.values(MIND_PRESETS)) {
      if (!preset.roles.includes(role)) continue;
      const btn = h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-mini',
        text: preset.label
      });
      btn.addEventListener('click', () => {
        textarea.value = preset.text;
        settingsState.draft.roles[role].systemRole = preset.text;
        toast(`Пресет «${preset.label}» применён`, 'info');
      });
      presetsRow.appendChild(btn);
    }

    roleBlock.appendChild(presetsRow);

    const textarea = h('textarea', {
      class: 'settings-textarea',
      rows: 6,
      placeholder: `Образ мышления для роли «${ROLE_LABELS[role]}»`
    });
    textarea.value = current;
    textarea.addEventListener('input', () => {
      if (!settingsState.draft.roles[role]) {
        settingsState.draft.roles[role] = { modelId: '', baseUrl: '', apiKey: '', systemRole: '' };
      }
      settingsState.draft.roles[role].systemRole = textarea.value;
    });

    roleBlock.appendChild(field(null, textarea));

    // Отдельный шлюз для роли
    const roleBaseUrl = h('input', {
      type: 'url',
      class: 'settings-input',
      value: roleData.baseUrl || '',
      placeholder: 'Если пусто — используется Base URL профиля'
    });
    roleBaseUrl.addEventListener('input', () => {
      if (!settingsState.draft.roles[role]) {
        settingsState.draft.roles[role] = { modelId: '', baseUrl: '', apiKey: '', systemRole: '' };
      }
      settingsState.draft.roles[role].baseUrl = roleBaseUrl.value;
    });

    const roleKey = h('input', {
      type: 'password',
      class: 'settings-input',
      value: roleData.apiKey || '',
      placeholder: 'Если пусто — используется API-ключ профиля'
    });
    roleKey.addEventListener('input', () => {
      if (!settingsState.draft.roles[role]) {
        settingsState.draft.roles[role] = { modelId: '', baseUrl: '', apiKey: '', systemRole: '' };
      }
      settingsState.draft.roles[role].apiKey = roleKey.value;
    });

    const roleRow = h('div', { class: 'role-row' });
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

  const row = h('div', { class: 'preset-row' });

  for (const preset of Object.values(PROVIDER_PRESETS)) {
    const btn = h('button', {
      type: 'button',
      class: `btn btn-mini ${draft.preset === preset.id ? 'btn-primary' : 'btn-secondary'}`,
      text: preset.label
    });

    btn.addEventListener('click', () => {
      settingsState.draft.preset = preset.id;
      if (preset.baseUrl) {
        settingsState.draft.baseUrl = preset.baseUrl;
      }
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
      text: 'После выбора шаблона baseURL подставляется автоматически. Для AITUNNEL и Polza AI цены считаются в рублях по умолчанию.'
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
      text: `Если поле модели пустое — автоматически подставляется ${DEFAULT_FALLBACK_MODEL} (без ошибок и «ругани»).`
    })
  );

  for (const role of ROLE_IDS) {
    const roleData = (draft.roles && draft.roles[role]) || {};

    const input = h('input', {
      type: 'text',
      class: 'settings-input',
      value: roleData.modelId || '',
      placeholder: `Модель для роли «${ROLE_LABELS[role]}» (по умолчанию ${DEFAULT_FALLBACK_MODEL})`
    });

    input.addEventListener('input', () => {
      if (!settingsState.draft.roles[role]) {
        settingsState.draft.roles[role] = { modelId: '', baseUrl: '', apiKey: '', systemRole: '' };
      }
      settingsState.draft.roles[role].modelId = input.value;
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
      text: 'Каждый тариф настраивается вручную: ID модели, цена входа за 1M токенов, цена выхода за 1M токенов и коэффициент запаса на правки. Ручной ввод имеет абсолютный приоритет.'
    })
  );

  for (const tariffId of TARIFF_IDS) {
    const tariffData = (draft.tariffs && draft.tariffs[tariffId]) || {};

    const tariffBlock = h('div', { class: 'tariff-editor' });
    tariffBlock.appendChild(
      h('h4', {
        class: 'role-title',
        text: `${tariffData.label || DEFAULT_TARIFF_LABELS[tariffId]} (${tariffId})`
      })
    );

    const modelInput = h('input', {
      type: 'text',
      class: 'settings-input',
      value: tariffData.modelId || '',
      placeholder: DEFAULT_FALLBACK_MODEL
    });
    modelInput.addEventListener('input', () => {
      if (!settingsState.draft.tariffs[tariffId]) {
        settingsState.draft.tariffs[tariffId] = { label: DEFAULT_TARIFF_LABELS[tariffId], modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 };
      }
      settingsState.draft.tariffs[tariffId].modelId = modelInput.value;
    });

    const inputPriceInput = h('input', {
      type: 'number',
      class: 'settings-input',
      step: '0.01',
      min: '0',
      value: String(tariffData.inputPrice || 0)
    });
    inputPriceInput.addEventListener('input', () => {
      if (!settingsState.draft.tariffs[tariffId]) {
        settingsState.draft.tariffs[tariffId] = { label: DEFAULT_TARIFF_LABELS[tariffId], modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 };
      }
      settingsState.draft.tariffs[tariffId].inputPrice = Number(inputPriceInput.value) || 0;
    });

    const outputPriceInput = h('input', {
      type: 'number',
      class: 'settings-input',
      step: '0.01',
      min: '0',
      value: String(tariffData.outputPrice || 0)
    });
    outputPriceInput.addEventListener('input', () => {
      if (!settingsState.draft.tariffs[tariffId]) {
        settingsState.draft.tariffs[tariffId] = { label: DEFAULT_TARIFF_LABELS[tariffId], modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 };
      }
      settingsState.draft.tariffs[tariffId].outputPrice = Number(outputPriceInput.value) || 0;
    });

    const coeffInput = h('input', {
      type: 'number',
      class: 'settings-input',
      step: '0.1',
      min: '0.1',
      value: String(tariffData.coefficient || 1)
    });
    coeffInput.addEventListener('input', () => {
      if (!settingsState.draft.tariffs[tariffId]) {
        settingsState.draft.tariffs[tariffId] = { label: DEFAULT_TARIFF_LABELS[tariffId], modelId: '', inputPrice: 0, outputPrice: 0, coefficient: 1 };
      }
      settingsState.draft.tariffs[tariffId].coefficient = Number(coeffInput.value) || 1;
    });

    const grid = h('div', { class: 'tariff-grid' });
    grid.appendChild(field('ID модели', modelInput));
    grid.appendChild(field('Цена входа (за 1M токенов)', inputPriceInput));
    grid.appendChild(field('Цена выхода (за 1M токенов)', outputPriceInput));
    grid.appendChild(field('Коэффициент запаса', coeffInput));

    tariffBlock.appendChild(grid);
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
    max: 32000,
    step: 256,
    fallback: PANEL_DEFAULTS.maxTokens
  },
  {
    key: 'temperature',
    label: 'Temperature',
    hint: 'Креативность (0 = строгость, 1 = разнообразие)',
    min: 0,
    max: 2,
    step: 0.05,
    fallback: PANEL_DEFAULTS.temperature
  },
  {
    key: 'historyDepth',
    label: 'Глубина памяти чата',
    hint: 'Сколько последних сообщений передается модели (скользящее окно «Анти-хлам»)',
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
      text: 'Числовые поля можно вводить напрямую с клавиатуры — значение не сбрасывается во время набора и применяется по blur или кнопке «Сохранить».'
    })
  );

  const panel = settingsState.draft.panel || {};

  for (const param of NUMERIC_PARAMS) {
    const currentValue = Number(panel[param.key]) || param.fallback;

    const block = h('div', { class: 'numeric-param' });
    block.appendChild(h('div', { class: 'numeric-label', text: param.label }));

    const controlsRow = h('div', { class: 'numeric-controls' });

    const range = h('input', {
      type: 'range',
      class: 'settings-range',
      min: param.min,
      max: param.max,
      step: param.step,
      value: String(currentValue)
    });

    const numberInput = h('input', {
      type: 'number',
      class: 'settings-number',
      step: String(param.step),
      value: String(currentValue)
    });

    // Синхронизация: range → number и number → range (без перерисовки формы)
    range.addEventListener('input', () => {
      numberInput.value = range.value;
      if (!settingsState.draft.panel) settingsState.draft.panel = {};
      settingsState.draft.panel[param.key] = Number(range.value);
    });

    numberInput.addEventListener('input', () => {
      const value = Number(numberInput.value);
      if (Number.isFinite(value)) {
        if (!settingsState.draft.panel) settingsState.draft.panel = {};
        settingsState.draft.panel[param.key] = value;
        // Подстраиваем range без сброса number
        range.value = String(value);
      }
    });

    // Применение по blur — только фиксируем, ничего не перерисовываем
    numberInput.addEventListener('blur', () => {
      const value = Number(numberInput.value);
      if (!Number.isFinite(value) || value < 0) {
        numberInput.value = String(param.fallback);
        settingsState.draft.panel[param.key] = param.fallback;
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
    hint: 'Автоматически подгружать ARCHITECTURE.md, DEVLOG.md и .ai-rules.md в системный промпт',
    default: true
  },
  {
    key: 'reasoningContent',
    label: 'Чтение reasoning_content',
    hint: 'Читать рассуждения модели (deepseek-reasoner, QwQ и т.п.). Внимание: у reasoning-моделей поле temperature не отправляется (иначе шлюз вернёт 400)',
    default: false
  },
  {
    key: 'diffGuardEnabled',
    label: 'Diff Guard',
    hint: 'Предупреждение при сокращении кода сильнее порога перед пушем в GitHub',
    default: true
  },
  {
    key: 'autoFileMap',
    label: 'Авто-карта файлов',
    hint: 'Автоматически обновлять блок дерева файлов в ARCHITECTURE.md после каждого пуша',
    default: true
  }
];

function buildTogglesSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '🔳 Дополнительные фишки' }));

  const panel = settingsState.draft.panel || {};

  for (const toggle of TOGGLES) {
    const isChecked = panel[toggle.key] !== undefined ? Boolean(panel[toggle.key]) : toggle.default;

    const row = h('label', { class: 'toggle-row' });

    const checkbox = h('input', {
      type: 'checkbox',
      class: 'toggle-checkbox'
    });
    checkbox.checked = isChecked;

    const textBlock = h('div', { class: 'toggle-text' });
    textBlock.appendChild(h('div', { class: 'toggle-label', text: toggle.label }));
    textBlock.appendChild(h('div', { class: 'form-hint', text: toggle.hint }));

    checkbox.addEventListener('change', () => {
      if (!settingsState.draft.panel) settingsState.draft.panel = {};
      settingsState.draft.panel[toggle.key] = checkbox.checked;
      // Нативный HTTP синхронизируем с net.js
      if (toggle.key === 'nativeHttp') {
        setNativeHttpEnabled(checkbox.checked);
      }
    });

    row.appendChild(checkbox);
    row.appendChild(textBlock);
    section.appendChild(row);
  }

  // Дополнительные поля Diff Guard
  const dgBlock = h('div', { class: 'numeric-param' });
  dgBlock.appendChild(h('div', { class: 'numeric-label', text: 'Порог сокращения кода Diff Guard (%)' }));

  const dgInput = h('input', {
    type: 'number',
    class: 'settings-number',
    min: '5',
    max: '90',
    step: '5',
    value: String(panel.diffGuardThresholdPercent || PANEL_DEFAULTS.diffGuardThresholdPercent)
  });

  dgInput.addEventListener('input', () => {
    if (!settingsState.draft.panel) settingsState.draft.panel = {};
    settingsState.draft.panel.diffGuardThresholdPercent = Number(dgInput.value) || 30;
  });

  dgBlock.appendChild(dgInput);
  section.appendChild(dgBlock);

  return section;
}

/* =========================================================================
   12. Экспорт / импорт
   ========================================================================= */

function buildBackupSection(draft) {
  const section = h('section', { class: 'settings-section' });
  section.appendChild(h('h3', { class: 'settings-title', text: '💾 Экспорт / импорт базы' }));

  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Экспорт всей базы JSON по выбранному пути: File System Access API (showSaveFilePicker), navigator.share или скачивание файла. Импорт — из выбранного файла JSON (с опциональным шифрованием AES-GCM).'
    })
  );

  const exportRow = h('div', { class: 'preset-row' });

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
          'Введите пароль архива (или оставьте пустым для обычного JSON):'
        );
        const counts = await importDatabase(text, passphrase ? { passphrase } : {});
        toast(`Импорт завершён: ${JSON.stringify(counts)}`, 'success');
        await loadSettingsState();
        renderMindConstructor();
      } catch (error) {
        toast(`Ошибка импорта: ${error.message}`, 'error');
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
      'Вы уверены? Будут удалены ВСЕ проекты, ветки чатов, ключи и снимки. Это действие необратимо.'
    );
    if (!confirmed) return;

    try {
      await clearAllData();
      settingsState.activeKeyId = null;
      settingsState.profile = null;
      settingsState.draft = null;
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

    // 1) File System Access API — выбор пути
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [
            {
              description: 'JSON',
              accept: { 'application/json': ['.json'] }
            }
          ]
        });
        const writable = await handle.createWritable();
        await writable.write(json);
        await writable.close();
        toast('База экспортирована в выбранный файл', 'success');
        return;
      } catch (error) {
        if (error.name === 'AbortError') {
          toast('Экспорт отменён', 'info');
          return;
        }
        // Падаем к navigator.share
      }
    }

    // 2) navigator.share (Android)
    if (navigator.canShare) {
      try {
        const blob = new Blob([json], { type: 'application/json' });
        const file = new File([blob], filename, { type: 'application/json' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: 'MindForge backup',
            text: 'Экспортированная база MindForge'
          });
          toast('База передана через «Поделиться»', 'success');
          return;
        }
      } catch (error) {
        if (error.name === 'AbortError') {
          toast('Экспорт отменён', 'info');
          return;
        }
        // Падаем к скачиванию
      }
    }

    // 3) Скачивание через <a download>
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = h('a', {
      href: url,
      download: filename
    });
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('Файл базы скачан', 'success');
  } catch (error) {
    toast(`Ошибка экспорта: ${error.message}`, 'error');
  }
}

/* =========================================================================
   13. Сохранение
   ========================================================================= */

function buildSaveBar() {
  const bar = h('div', { class: 'save-bar' });

  const saveBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '💾 Сохранить все настройки'
  });
  saveBtn.addEventListener('click', saveAllSettings);

  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    text: '↩ Сбросить изменения'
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

  try {
    // Правило «без ругани при пустых полях»: подставляем fallback-модель
    for (const role of ROLE_IDS) {
      if (settingsState.draft.roles && settingsState.draft.roles[role]) {
        if (!settingsState.draft.roles[role].modelId) {
          settingsState.draft.roles[role].modelId = DEFAULT_FALLBACK_MODEL;
        }
      }
    }

    for (const tariffId of TARIFF_IDS) {
      if (settingsState.draft.tariffs && settingsState.draft.tariffs[tariffId]) {
        if (!settingsState.draft.tariffs[tariffId].modelId) {
          settingsState.draft.tariffs[tariffId].modelId = DEFAULT_FALLBACK_MODEL;
        }
      }
    }

    // Сохраняем через updateKeyProfile, чтобы не затереть введённые значения
    await updateKeyProfile(settingsState.activeKeyId, {
      name: settingsState.draft.name,
      preset: settingsState.draft.preset,
      baseUrl: settingsState.draft.baseUrl,
      apiKey: settingsState.draft.apiKey,
      githubToken: settingsState.draft.githubToken,
      roles: settingsState.draft.roles,
      tariffs: settingsState.draft.tariffs,
      panel: settingsState.draft.panel
    });

    await loadSettingsState();
    toast('Все настройки сохранены', 'success');
  } catch (error) {
    toast(`Ошибка сохранения: ${error.message}`, 'error');
  }
}

/* =========================================================================
   14. Публичное API
   ========================================================================= */

export async function refreshSettings() {
  await loadSettingsState();
  renderMindConstructor();
}

export function getSettingsState() {
  return {
    activeKeyId: settingsState.activeKeyId,
    profile: settingsState.profile,
    dirty: settingsState.dirty
  };
}

export async function createNewKeyProfile(name, preset = 'custom') {
  const profile = await saveKeyProfile({
    name: name || 'Новый профиль',
    preset
  });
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
  await loadSettingsState();
  renderMindConstructor();
  toast('Профиль ключа удалён', 'success');
  return true;
}

export function onKeyChanged() {
  loadSettingsState().then(() => renderMindConstructor());
}
