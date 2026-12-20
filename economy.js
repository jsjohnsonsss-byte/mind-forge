/* =========================================================================
   economy.js — система контроля бюджета, валют, кастомных тарифов,
   «Корзины контекста» и датчика перегруза
   -------------------------------------------------------------------------
   • Валюты (RUB ₽, USD $, EUR €) с ручным курсом или режимом
     «Цены в рублях» (по умолчанию для AITUNNEL / Polza AI).
   • 4 полностью кастомных тарифа (econom, expert, pro, master): ID модели,
     цена входа/выхода за 1M токенов и коэффициент запаса на правки —
     ручной ввод имеет абсолютный приоритет.
   • Точный вес файлов в токенах и рублях, смета запроса до «Отправить»
     и датчик перегруза контекста (по умолчанию порог 20 000 токенов).
   • Раздельный учёт расходов по 4 комнатам + общий итог проекта.
   ========================================================================= */

import {
  addExpense,
  getActiveKeyId,
  getExpenses,
  getPanelParams,
  getTariffs,
  saveTariff,
  ROOM_IDS,
  TARIFF_IDS
} from './db.js';

export const DEFAULT_OVERLOAD_THRESHOLD = 20000;

export const CURRENCIES = Object.freeze({
  RUB: { code: 'RUB', symbol: '₽', label: 'Рубли' },
  USD: { code: 'USD', symbol: '$', label: 'Доллары' },
  EUR: { code: 'EUR', symbol: '€', label: 'Евро' }
});

export const DEFAULT_TARIFF_LABELS = Object.freeze({
  econom: 'Эконом',
  expert: 'Знаток',
  pro: 'Профи',
  master: 'Мастер'
});

const CURRENCY_KEY = 'mindforge.economy.currency';
const FX_KEY = 'mindforge.economy.fx';
const PRICES_IN_RUBLES_KEY = 'mindforge.economy.pricesInRubles';

/* =========================================================================
   1. Утилиты хранения и чисел
   ========================================================================= */

function readStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* приватный режим — игнорируем */
  }
}

function round6(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6;
}

function toNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/* =========================================================================
   2. Валюты и курсы
   ========================================================================= */

export function getCurrency() {
  const raw = readStorage(CURRENCY_KEY, 'RUB');
  return CURRENCIES[raw] ? raw : 'RUB';
}

export function setCurrency(code) {
  if (!CURRENCIES[code]) {
    throw new Error(`Неизвестная валюта: ${code}`);
  }
  writeStorage(CURRENCY_KEY, code);
  return code;
}

export function getCurrencyMeta(code = null) {
  const target = code || getCurrency();
  return CURRENCIES[target] || CURRENCIES.RUB;
}

/** Ручные курсы: сколько рублей в 1 USD / 1 EUR. */
export function getFxRates() {
  const defaults = { USD: 95, EUR: 105 };
  const raw = readStorage(FX_KEY, null);
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw);
    return { ...defaults, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return defaults;
  }
}

export function setFxRates(rates = {}) {
  const merged = { ...getFxRates() };
  for (const code of ['USD', 'EUR']) {
    const value = Number(rates[code]);
    if (Number.isFinite(value) && value > 0) {
      merged[code] = value;
    }
  }
  writeStorage(FX_KEY, JSON.stringify(merged));
  return merged;
}

/** Режим «Цены в рублях» (по умолчанию включён — AITUNNEL / Polza AI). */
export function isPricesInRubles() {
  return readStorage(PRICES_IN_RUBLES_KEY, '1') === '1';
}

export function setPricesInRubles(flag) {
  writeStorage(PRICES_IN_RUBLES_KEY, flag ? '1' : '0');
}

/** Валюта, в которой заданы цены тарифов. */
export function getPricingCurrency() {
  return isPricesInRubles() ? 'RUB' : getCurrency();
}

export function convertRubTo(amountRub, currency = null) {
  const target = currency || getCurrency();
  const amount = Number(amountRub) || 0;
  if (target === 'RUB') return round6(amount);
  const rate = toNumber(getFxRates()[target], 0);
  if (rate <= 0) return round6(amount);
  return round6(amount / rate);
}

export function convertToRub(amount, currency = null) {
  const source = currency || getCurrency();
  const value = Number(amount) || 0;
  if (source === 'RUB') return round6(value);
  const rate = toNumber(getFxRates()[source], 0);
  if (rate <= 0) return round6(value);
  return round6(value * rate);
}

/* =========================================================================
   3. Форматирование
   ========================================================================= */

export function formatMoney(amount, currency = null) {
  const meta = getCurrencyMeta(currency || getCurrency());
  const value = Number(amount) || 0;
  let text;
  if (value === 0) {
    text = '0';
  } else if (Math.abs(value) >= 1000) {
    text = Math.round(value).toLocaleString('ru-RU');
  } else if (Math.abs(value) >= 1) {
    text = value.toFixed(2);
  } else {
    text = value.toFixed(4);
  }
  return `${text} ${meta.symbol}`;
}

/** Форматирование стоимости в валюте тарифов с конвертацией для отображения. */
export function formatCost(amountInPricingCurrency) {
  const display = getCurrency();
  const pricing = getPricingCurrency();
  const value = pricing === display
    ? Number(amountInPricingCurrency) || 0
    : convertRubTo(amountInPricingCurrency, display);
  return formatMoney(value, display);
}

export function formatTokens(tokens) {
  const value = Number(tokens) || 0;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e4) return `${(value / 1e3).toFixed(0)}k`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
  return String(Math.round(value));
}

/* =========================================================================
   4. Оценка веса в токенах
   ========================================================================= */

/**
 * Оценка веса текста в токенах: латиница ≈ 4 симв./токен,
 * кириллица ≈ 2.5 симв./токен, прочее ≈ 3 симв./токен.
 */
export function estimateTokenCount(text) {
  const source = String(text ?? '');
  if (!source) return 0;

  let latin = 0;
  let cyrillic = 0;
  let other = 0;

  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) {
      latin += 1;
    } else if (code >= 0x0400 && code <= 0x04ff) {
      cyrillic += 1;
    } else {
      other += 1;
    }
  }

  return Math.max(1, Math.ceil(latin / 4 + cyrillic / 2.5 + other / 3));
}

export function estimateHistoryTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) {
    total += estimateTokenCount(message && message.content);
    total += 4; // служебные токены на каждое сообщение
  }
  return total;
}

/**
 * Точный вес файла для «Корзины контекста»: токены + стоимость входа.
 * Возвращает { tokens, tokensFormatted, cost, costFormatted }.
 */
export function estimateFileWeight(fileText, tariff = null) {
  const tokens = estimateTokenCount(fileText);
  const inputPrice = toNumber(tariff && tariff.inputPrice, 0);
  const cost = round6((tokens / 1e6) * inputPrice);
  return {
    tokens,
    tokensFormatted: formatTokens(tokens),
    cost,
    costFormatted: formatCost(cost)
  };
}

/** Плашки-чипы «Корзины контекста»: path · 4.2k · 1.1 ₽. */
export function buildContextBasketChips(files = [], tariff = null) {
  const list = Array.isArray(files) ? files : [];
  let totalTokens = 0;
  let totalCost = 0;

  const chips = list.map((file) => {
    const weight = estimateFileWeight(file && file.content, tariff);
    totalTokens += weight.tokens;
    totalCost += weight.cost;
    return {
      path: file.path,
      tokens: weight.tokens,
      tokensFormatted: weight.tokensFormatted,
      cost: weight.cost,
      costFormatted: weight.costFormatted
    };
  });

  return {
    chips,
    totalTokens,
    totalTokensFormatted: formatTokens(totalTokens),
    totalCost: round6(totalCost),
    totalCostFormatted: formatCost(totalCost)
  };
}

/* =========================================================================
   5. Тарифы
   ========================================================================= */

/**
 * Разрешение тарифа с абсолютным приоритетом ручного ввода:
 * значения, введённые пользователем в профиле ключа, не перезаписываются.
 */
export async function resolveTariff(keyId = null, tariffId = 'econom') {
  const safeTariffId = TARIFF_IDS.includes(tariffId) ? tariffId : 'econom';
  const activeKey = keyId || getActiveKeyId();

  let stored = null;
  if (activeKey) {
    try {
      const tariffs = await getTariffs(activeKey);
      stored = tariffs && tariffs[safeTariffId] ? tariffs[safeTariffId] : null;
    } catch {
      stored = null;
    }
  }

  return {
    id: safeTariffId,
    label: (stored && stored.label) || DEFAULT_TARIFF_LABELS[safeTariffId],
    modelId: String((stored && stored.modelId) || ''),
    inputPrice: toNumber(stored && stored.inputPrice, 0),
    outputPrice: toNumber(stored && stored.outputPrice, 0),
    coefficient: toNumber(stored && stored.coefficient, 1)
  };
}

export async function getTariffStrip(keyId = null) {
  const strip = {};
  for (const tariffId of TARIFF_IDS) {
    strip[tariffId] = await resolveTariff(keyId, tariffId);
  }
  return strip;
}

/** Сохранение тарифа: передаются только введённые пользователем поля. */
export async function saveTariffValues(keyId, tariffId, values = {}) {
  const patch = {};
  if (values.label !== undefined) patch.label = String(values.label);
  if (values.modelId !== undefined) patch.modelId = String(values.modelId);
  if (values.inputPrice !== undefined) patch.inputPrice = toNumber(values.inputPrice, 0);
  if (values.outputPrice !== undefined) patch.outputPrice = toNumber(values.outputPrice, 0);
  if (values.coefficient !== undefined) patch.coefficient = toNumber(values.coefficient, 1);
  return saveTariff(keyId, tariffId, patch);
}

/** Стоимость запроса по тарифу (цены за 1M токенов × коэффициент запаса). */
export function calculateTokensCost(tokensIn, tokensOut, tariff = null) {
  const inputPrice = toNumber(tariff && tariff.inputPrice, 0);
  const outputPrice = toNumber(tariff && tariff.outputPrice, 0);
  const coefficient = toNumber(tariff && tariff.coefficient, 1);

  const inputPart = ((Number(tokensIn) || 0) / 1e6) * inputPrice;
  const outputPart = ((Number(tokensOut) || 0) / 1e6) * outputPrice;

  return round6((inputPart + outputPart) * coefficient);
}

/* =========================================================================
   6. Смета запроса и датчик перегруза контекста
   ========================================================================= */

/** Прогноз длины ответа модели (~35% от входа с разумными границами). */
export function estimateOutputForecast(inputTokens) {
  const base = Math.round((Number(inputTokens) || 0) * 0.35);
  return Math.max(200, Math.min(4000, base));
}

/**
 * Полная смета до нажатия «Отправить»: системный промпт + Паспорт проекта +
 * история ветки + прикреплённые файлы + прогноз выхода.
 */
export function estimateRequestCost(parts = {}, tariff = null) {
  const historyText = Array.isArray(parts.messages)
    ? parts.messages.map((message) => (message && message.content) || '').join('\n')
    : String(parts.history || '');

  const sections = [
    { name: 'Системный промпт', tokens: estimateTokenCount(parts.systemPrompt || '') },
    { name: 'Паспорт проекта', tokens: estimateTokenCount(parts.passport || '') },
    { name: 'История ветки', tokens: estimateTokenCount(historyText) },
    { name: 'Прикреплённые файлы', tokens: estimateTokenCount(parts.attachedFiles || '') }
  ];

  const breakdown = sections.filter((section) => section.tokens > 0);
  const inputTokens = breakdown.reduce((sum, section) => sum + section.tokens, 0);

  const outputTokens = Number(parts.outputForecastTokens) > 0
    ? Math.round(Number(parts.outputForecastTokens))
    : estimateOutputForecast(inputTokens);

  const cost = tariff ? calculateTokensCost(inputTokens, outputTokens, tariff) : 0;

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cost,
    costFormatted: formatCost(cost),
    breakdown
  };
}

/** Порог перегруза: токены (>=100), доля окна (0–1) или значение по умолчанию. */
export function resolveOverloadThreshold(panel = null) {
  const raw = panel ? Number(panel.overloadThreshold) : NaN;

  if (Number.isFinite(raw) && raw >= 100) {
    return Math.round(raw);
  }
  if (Number.isFinite(raw) && raw > 0 && raw < 1) {
    const contextWindow = toNumber(panel.contextWindow, 128000);
    return Math.max(1000, Math.round(contextWindow * raw));
  }
  return DEFAULT_OVERLOAD_THRESHOLD;
}

export async function getOverloadThreshold(keyId = null) {
  const activeKey = keyId || getActiveKeyId();
  if (!activeKey) return DEFAULT_OVERLOAD_THRESHOLD;
  try {
    const panel = await getPanelParams(activeKey);
    return resolveOverloadThreshold(panel);
  } catch {
    return DEFAULT_OVERLOAD_THRESHOLD;
  }
}

/** Датчик перегруза контекста: сравнение входных токенов с порогом. */
export function checkContextOverload(inputTokens, panel = null) {
  const threshold = resolveOverloadThreshold(panel);
  const tokens = Number(inputTokens) || 0;
  const percent = threshold > 0 ? Math.round((tokens / threshold) * 100) : 0;

  return {
    threshold,
    inputTokens: tokens,
    percent: Math.min(percent, 999),
    overloaded: tokens > threshold,
    remainingTokens: Math.max(0, threshold - tokens)
  };
}

/** Компактная сводка для строки Pre-flight в интерфейсе. */
export function buildPreflightSummary(estimate, overload) {
  return {
    cost: estimate ? estimate.costFormatted : formatCost(0),
    tokens: estimate ? formatTokens(estimate.totalTokens) : '0',
    overloadPercent: overload ? overload.percent : 0,
    overloaded: overload ? overload.overloaded : false,
    threshold: overload ? overload.threshold : DEFAULT_OVERLOAD_THRESHOLD
  };
}

/* =========================================================================
   7. Раздельный учёт расходов по ролям + общий итог
   ========================================================================= */

/**
 * Фиксация расхода: токены и деньги по комнате + общий итог проекта.
 * usage: { tokensIn, tokensOut, cost?, tariff?, requests? }
 */
export async function recordUsage(projectId, room, usage = {}, options = {}) {
  if (!ROOM_IDS.includes(room)) {
    throw new Error(`Недопустимая комната для учёта расхода: ${room}`);
  }

  const tokensIn = Math.max(0, Math.round(Number(usage.tokensIn) || 0));
  const tokensOut = Math.max(0, Math.round(Number(usage.tokensOut) || 0));

  let cost = Number(usage.cost);
  if (!Number.isFinite(cost)) {
    const tariff = usage.tariff || options.tariff || null;
    cost = tariff ? calculateTokensCost(tokensIn, tokensOut, tariff) : 0;
  }
  cost = round6(Math.max(0, cost));

  const expenses = await addExpense(projectId, room, {
    tokensIn,
    tokensOut,
    cost,
    requests: Math.max(1, Math.round(Number(usage.requests) || 1))
  });

  return {
    projectId,
    room,
    tokensIn,
    tokensOut,
    cost,
    costFormatted: formatCost(cost),
    expenses
  };
}

/**
 * Независимая статистика токенов и денег для каждой из 4 комнат
 * + общий суммарный расход по всему проекту.
 */
export async function getExpenseSummary(projectId) {
  const expenses = await getExpenses(projectId);
  if (!expenses) return null;

  const rooms = {};
  for (const room of ROOM_IDS) {
    const data = expenses[room] || { tokensIn: 0, tokensOut: 0, requests: 0, cost: 0 };
    rooms[room] = {
      tokensIn: data.tokensIn || 0,
      tokensOut: data.tokensOut || 0,
      requests: data.requests || 0,
      cost: round6(data.cost || 0),
      costFormatted: formatCost(data.cost || 0)
    };
  }

  const totalData = expenses.total || { tokensIn: 0, tokensOut: 0, requests: 0, cost: 0 };

  return {
    rooms,
    total: {
      tokensIn: totalData.tokensIn || 0,
      tokensOut: totalData.tokensOut || 0,
      requests: totalData.requests || 0,
      cost: round6(totalData.cost || 0),
      costFormatted: formatCost(totalData.cost || 0)
    },
    currency: getCurrency(),
    pricingCurrency: getPricingCurrency()
  };
}

/** Сводка расходов текущей комнаты и общий итог для кнопки в зоне ввода. */
export function formatExpenseCounters(summary, room) {
  if (!summary) {
    return { room: formatCost(0), total: formatCost(0) };
  }
  const roomData = summary.rooms[room] || { costFormatted: formatCost(0) };
  return {
    room: roomData.costFormatted,
    total: summary.total.costFormatted
  };
}

/** Полный снимок экономических настроек для экрана «Умы и Ключи». */
export function getEconomySettings() {
  return {
    currency: getCurrency(),
    currencyMeta: getCurrencyMeta(),
    currencies: Object.values(CURRENCIES),
    pricesInRubles: isPricesInRubles(),
    pricingCurrency: getPricingCurrency(),
    fxRates: getFxRates(),
    defaultOverloadThreshold: DEFAULT_OVERLOAD_THRESHOLD
  };
}
