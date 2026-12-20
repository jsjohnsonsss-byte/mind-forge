/* =========================================================================
   net.js — гибридный сетевой адаптер MindForge
   -------------------------------------------------------------------------
   • streamChatCompletion — потоковый стриминг (fetch + ReadableStream, SSE)
     с мгновенными кусками текста с 1-й секунды даже внутри Android WebView,
     фоллбэком на нативный CapacitorHttp при CORS/включённом тумблере,
     удержанием WakeLock, обработкой возврата из фона и сторожевым таймером
     молчания сокета (Watchdog).
   • universalFetch — надёжный транспорт для GitHub API и служебных запросов
     (нативный CapacitorHttp в APK + fetch в браузере, таймаут 180 000 мс,
     авто-повтор при 429 / 502 / 503, распаковка arraybuffer).
   • redactSecrets, copyToClipboard, getHeader, isOnline.
   ========================================================================= */

const NATIVE_HTTP_STORAGE_KEY = 'mindforge.nativeHttp';

/** Порог молчания сокета после возврата приложения из фона. */
export const SILENCE_AFTER_RESUME_MS = 25000;

/** Порог молчания сокета в обычном foreground-режиме. */
export const FOREGROUND_STALL_MS = 60000;

const WATCHDOG_INTERVAL_MS = 3000;
const UNIVERSAL_TIMEOUT_MS = 180000;
const UNIVERSAL_RETRIES = 2;
const RETRY_BASE_DELAY_MS = 800;
const RETRY_MAX_DELAY_MS = 8000;

let requestGen = 0;
let activeStream = null;

/* =========================================================================
   1. Ошибки и базовые утилиты
   ========================================================================= */

/** HTTP-ошибка с кодом статуса и телом ответа. */
export class HttpError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
  }
}

function hasWindow() {
  return typeof window !== 'undefined';
}

function hasDocument() {
  return typeof document !== 'undefined';
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeError(error) {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : 'Неизвестная сетевая ошибка');
}

function safeReadText(response) {
  return response && typeof response.text === 'function'
    ? response.text().catch(() => '')
    : Promise.resolve('');
}

/** Последовательный заголовок из Headers или обычного объекта (без учёта регистра). */
export function getHeader(headers, name) {
  if (!headers) return null;
  const lowerName = String(name).toLowerCase();

  if (typeof headers.forEach === 'function') {
    let found = null;
    headers.forEach((value, key) => {
      if (String(key).toLowerCase() === lowerName && found === null) {
        found = value;
      }
    });
    return found;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lowerName) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return null;
}

export function isOnline() {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

/** Доступен ли нативный CapacitorHttp (только внутри APK/ Capacitor-сборки). */
export function isCapacitorHttpAvailable() {
  if (!hasWindow()) return false;
  try {
    const capacitor = window.Capacitor;
    if (capacitor && typeof capacitor.isPluginAvailable === 'function') {
      return capacitor.isPluginAvailable('CapacitorHttp');
    }
    return Boolean(
      window.CapacitorHttp &&
      typeof window.CapacitorHttp.request === 'function'
    );
  } catch {
    return false;
  }
}

/** Положение тумблера «Нативный HTTP». */
export function isNativeHttpEnabled() {
  try {
    return localStorage.getItem(NATIVE_HTTP_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/** Установить тумблер «Нативный HTTP». */
export function setNativeHttpEnabled(enabled) {
  try {
    if (enabled) {
      localStorage.setItem(NATIVE_HTTP_STORAGE_KEY, '1');
    } else {
      localStorage.removeItem(NATIVE_HTTP_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
}

/** Идёт ли сейчас активный поток стриминга. */
export function isStreaming() {
  return Boolean(activeStream);
}

/* =========================================================================
   2. Очистка секретов и копирование в буфер
   ========================================================================= */

/**
 * Очистка любых ключей и токенов (sk-..., ghp_..., github_pat_..., Bearer ...)
 * из текста перед отправкой в нейросеть.
 */
export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let output = String(text);

  const patterns = [
    /sk-[A-Za-z0-9_-]{8,}/g,
    /ghp_[A-Za-z0-9]{16,}/g,
    /github_pat_[A-Za-z0-9_]{16,}/g,
    /gh[ousr]_[A-Za-z0-9]{16,}/g,
    /AKIA[0-9A-Z]{16}/g,
    /xai-[A-Za-z0-9_-]{16,}/g,
    /AIza[0-9A-Za-z_-]{20,}/g
  ];

  for (const pattern of patterns) {
    output = output.replace(pattern, '[REDACTED]');
  }

  // key=value / key: value (api_key, token, secret, password)
  output = output.replace(
    /(api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}["']?/gi,
    '$1=[REDACTED]'
  );

  // Authorization: Bearer ...
  output = output.replace(
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    'Bearer [REDACTED]'
  );

  return output;
}

/**
 * Надёжное копирование текста для Android WebView:
 * navigator.clipboard.writeText + обязательный фоллбэк через временный
 * textarea и document.execCommand('copy').
 */
export async function copyToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return false;

  try {
    if (hasWindow() && navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* переходим к фоллбэку */
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);

    textarea.focus();
    textarea.setSelectionRange(0, value.length);

    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/* =========================================================================
   3. Подготовка запроса: тело, заголовки, URL
   ========================================================================= */

function isBinaryBody(body) {
  return (
    (typeof FormData !== 'undefined' && body instanceof FormData) ||
    (typeof Blob !== 'undefined' && body instanceof Blob) ||
    (typeof ArrayBuffer !== 'undefined' &&
      (body instanceof ArrayBuffer || ArrayBuffer.isView(body)))
  );
}

function normalizeBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return body.toString();
  }
  if (isBinaryBody(body)) return body;
  return JSON.stringify(body);
}

function hasContentType(headers) {
  return Object.keys(headers || {}).some(
    (key) => key.toLowerCase() === 'content-type'
  );
}

function buildHeaders(headers, body) {
  const result = { ...(headers || {}) };
  if (
    body !== undefined &&
    body !== null &&
    typeof body === 'object' &&
    !isBinaryBody(body) &&
    !hasContentType(result)
  ) {
    result['Content-Type'] = 'application/json';
  }
  return result;
}

function buildUrl(url, query) {
  if (!query || typeof query !== 'object') return url;

  try {
    const parsed = new URL(url);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      parsed.searchParams.set(key, String(value));
    }
    return parsed.toString();
  } catch {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      params.set(key, String(value));
    }
    const separator = url.includes('?') ? '&' : '?';
    return `${url}${separator}${params.toString()}`;
  }
}

function headersToObject(headers) {
  const result = {};
  if (!headers) return result;
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  return { ...headers };
}

function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function parseMaybeJson(text) {
  if (typeof text !== 'string') return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  if (trimmed[0] !== '{' && trimmed[0] !== '[') return text;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
}

/* =========================================================================
   4. Потоковый стриминг SSE с WakeLock и Watchdog
   ========================================================================= */

async function requestWakeLock() {
  if (!hasWindow() || !('wakeLock' in navigator)) return null;
  try {
    const lock = await navigator.wakeLock.request('screen');
    return lock;
  } catch {
    return null;
  }
}

function isCorsLikeError(error) {
  if (!error) return false;
  if (error.name === 'TypeError') return true;
  const message = String(error.message || '').toLowerCase();
  return (
    message.includes('failed to fetch') ||
    message.includes('network request failed') ||
    message.includes('load failed') ||
    message.includes('networkerror')
  );
}

function firstNonEmptyString(values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

function extractContent(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
  return firstNonEmptyString([
    choice && choice.delta && choice.delta.content,
    choice && choice.message && choice.message.content,
    choice && choice.text,
    parsed.delta && parsed.delta.content,
    parsed.content,
    parsed.response,
    parsed.output && parsed.output.text
  ]);
}

function mergeUsage(current, next) {
  if (!next || typeof next !== 'object') return current;
  return { ...(current || {}), ...next };
}

async function nativeRequest(url, options = {}) {
  const capacitorHttp = window.CapacitorHttp;
  if (!capacitorHttp || typeof capacitorHttp.request !== 'function') {
    throw new Error('CapacitorHttp недоступен');
  }

  return capacitorHttp.request({
    url,
    method: options.method || 'GET',
    headers: options.headers || {},
    data: options.body,
    responseType: options.responseType || 'text',
    connectTimeout: options.connectTimeout || 30000,
    readTimeout: options.timeout || 90000
  });
}

/**
 * Потоковый запрос к AI-шлюзу с моментальным стримингом.
 *
 * options:
 *   { method, headers, body, signal, nativeHttp (true|false|undefined),
 *     nativeTimeout }
 * callbacks:
 *   { onToken(delta, fullText), onDone({text, usage, finishReason, ...}),
 *     onAbort({partialText, reason, usage}), onError({error, partialText, phase, usage}),
 *     onUsage(usage), onStatus(status, extra) }
 *
 * Возвращает Promise, разрешающийся итоговым объектом статуса:
 *   { status: 'done' | 'aborted' | 'error' | 'superseded', ... }
 */
export async function streamChatCompletion(url, options = {}, callbacks = {}) {
  if (!url) {
    throw new Error('streamChatCompletion: url обязателен');
  }

  const gen = ++requestGen;

  // Новый запрос делает предыдущий устаревшим.
  if (activeStream && activeStream.controller) {
    activeStream.abortReason.value = 'superseded';
    try {
      activeStream.controller.abort();
    } catch {
      /* ignore */
    }
  }

  const controller = new AbortController();
  const abortReason = { value: null };
  activeStream = { controller, gen, abortReason };

  const safeCall = (fn, ...args) => {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (error) {
      // Ошибка колбэка не должна ронять поток.
      console.error('[MindForge net] ошибка колбэка стриминга', error);
    }
  };

  const emitStatus = (status, extra) => {
    if (gen !== requestGen) return;
    safeCall(callbacks.onStatus, status, extra);
  };

  let partialText = '';
  let usage = null;
  let finishReason = '';
  let chunksReceived = 0;
  let lastChunkAt = Date.now();
  let resumedAt = 0;
  let wasHidden = false;
  let watchdogTimer = null;
  let wakeLock = null;
  let finished = false;
  let finalPayload = null;
  let nativeFallbackUsed = false;
  let fatalError = null;
  let sseDone = false;

  const requestBody = normalizeBody(options.body);
  const headers = buildHeaders(options.headers, options.body);

  const clearWatchdog = () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const releaseWakeLock = async () => {
    if (!wakeLock) return;
    const lock = wakeLock;
    wakeLock = null;
    try {
      await lock.release();
    } catch {
      /* ignore */
    }
  };

  const onVisibilityChange = () => {
    if (!hasDocument()) return;

    if (document.hidden) {
      wasHidden = true;
      return;
    }

    // Возврат из фона: начинаем отсчёт заново и пере-захватываем WakeLock.
    if (wasHidden) {
      resumedAt = Date.now();
      lastChunkAt = Date.now();
      if (!wakeLock) {
        requestWakeLock()
          .then((lock) => {
            if (lock && !finished && gen === requestGen) {
              wakeLock = lock;
            }
          })
          .catch(() => {});
      }
    }
  };

  const cleanup = () => {
    clearWatchdog();
    if (hasDocument()) {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    releaseWakeLock();
    if (activeStream && activeStream.controller === controller) {
      activeStream = null;
    }
  };

  const settleDone = () => {
    if (finished) return finalPayload;
    finished = true;
    cleanup();

    if (gen !== requestGen) {
      finalPayload = { status: 'superseded' };
      return finalPayload;
    }

    finalPayload = {
      status: 'done',
      text: partialText,
      usage: usage || null,
      finishReason: finishReason || 'stop',
      nativeFallbackUsed,
      chunksReceived
    };
    emitStatus('done');
    safeCall(callbacks.onDone, finalPayload);
    return finalPayload;
  };

  const settleAbort = (reason) => {
    if (finished) return finalPayload;
    finished = true;
    cleanup();

    if (gen !== requestGen) {
      finalPayload = { status: 'superseded' };
      return finalPayload;
    }

    finalPayload = {
      status: 'aborted',
      reason: reason || 'user',
      partialText,
      usage: usage || null
    };
    emitStatus('aborted', { reason: finalPayload.reason });
    safeCall(callbacks.onAbort, finalPayload);
    return finalPayload;
  };

  const settleError = (error, phase) => {
    if (finished) return finalPayload;
    finished = true;
    cleanup();

    if (gen !== requestGen) {
      finalPayload = { status: 'superseded' };
      return finalPayload;
    }

    finalPayload = {
      status: 'error',
      error: normalizeError(error),
      partialText,
      phase: phase || 'network',
      usage: usage || null
    };
    emitStatus('error', { phase: finalPayload.phase });
    safeCall(callbacks.onError, finalPayload);
    return finalPayload;
  };

  // Остановка через AbortController: пользователь, watchdog или supersede.
  controller.signal.addEventListener('abort', () => {
    if (finished) return;
    settleAbort(abortReason.value || 'user');
  });

  // Внешний AbortSignal (например, от UI-кнопки «Стоп»).
  if (options.signal) {
    if (options.signal.aborted) {
      return settleAbort('external');
    }
    options.signal.addEventListener(
      'abort',
      () => {
        abortReason.value = abortReason.value || 'external';
        controller.abort();
      },
      { once: true }
    );
  }

  if (hasDocument()) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  wakeLock = await requestWakeLock();

  const startWatchdog = () => {
    clearWatchdog();
    if (!hasWindow()) return;

    watchdogTimer = setInterval(() => {
      if (finished) {
        clearWatchdog();
        return;
      }

      const silenceLimit = resumedAt ? SILENCE_AFTER_RESUME_MS : FOREGROUND_STALL_MS;
      if (Date.now() - lastChunkAt >= silenceLimit) {
        abortReason.value = 'watchdog';
        emitStatus('watchdog');
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
    }, WATCHDOG_INTERVAL_MS);
  };

  startWatchdog();
  emitStatus('connecting');

  const processLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;

    // SSE keep-alive комментарий.
    if (line.startsWith(':')) return;

    if (line.startsWith('data:')) {
      const data = line.slice(5).trim();
      if (!data) return;

      if (data === '[DONE]') {
        sseDone = true;
        return;
      }

      try {
        handleParsedChunk(JSON.parse(data));
      } catch {
        // Битый JSON-фрагмент не роняет поток.
      }
      return;
    }

    // Некоторые шлюзы присылают чистый JSON без префикса data:.
    if (line.startsWith('{')) {
      try {
        handleParsedChunk(JSON.parse(line));
      } catch {
        /* ignore */
      }
    }
  };

  function handleParsedChunk(parsed) {
    if (!parsed || typeof parsed !== 'object') return;

    if (parsed.usage) {
      usage = mergeUsage(usage, parsed.usage);
      safeCall(callbacks.onUsage, usage);
    }

    if (parsed.error) {
      fatalError = new Error(
        (parsed.error && parsed.error.message) || 'Шлюз вернул ошибку'
      );
      return;
    }

    const text = extractContent(parsed);
    if (text) {
      partialText += text;
      chunksReceived += 1;
      lastChunkAt = Date.now();
      if (chunksReceived === 1) {
        emitStatus('receiving');
      }
      safeCall(callbacks.onToken, text, partialText);
    }

    const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    if (choice && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
  }

  const handleFullText = (text) => {
    const trimmed = String(text ?? '').trim();
    if (!trimmed) return settleDone();

    // Нативный фоллбэк может вернуть весь SSE-текст одним куском.
    if (trimmed.includes('data:')) {
      for (const rawLine of trimmed.split(/\r?\n/)) {
        processLine(rawLine);
        if (sseDone || fatalError) break;
      }
      if (fatalError) return settleError(fatalError, 'gateway');
      return settleDone();
    }

    try {
      const parsed = JSON.parse(trimmed);

      if (parsed && parsed.error) {
        return settleError(
          new Error((parsed.error && parsed.error.message) || 'Шлюз вернул ошибку'),
          'gateway'
        );
      }

      const content = extractContent(parsed);
      if (content) {
        partialText = content;
        chunksReceived = 1;
        safeCall(callbacks.onToken, content, content);
      }

      if (parsed && parsed.usage) {
        usage = parsed.usage;
        safeCall(callbacks.onUsage, usage);
      }

      return settleDone();
    } catch {
      partialText = trimmed;
      chunksReceived = 1;
      safeCall(callbacks.onToken, trimmed, trimmed);
      return settleDone();
    }
  };

  const runNativeFallback = async () => {
    try {
      const nativeResponse = await nativeRequest(url, {
        method: options.method || 'POST',
        headers,
        body: requestBody,
        timeout: options.nativeTimeout || 90000
      });

      const status = Number(nativeResponse.status) || 0;
      if (status < 200 || status >= 300) {
        return settleError(
          new HttpError(
            `HTTP ${status}: ${String(nativeResponse.data || '').slice(0, 500)}`,
            status,
            nativeResponse.data
          ),
          'native-http'
        );
      }

      const text =
        typeof nativeResponse.data === 'string'
          ? nativeResponse.data
          : JSON.stringify(nativeResponse.data ?? '');

      return handleFullText(text);
    } catch (error) {
      if (controller.signal.aborted) {
        return settleAbort(abortReason.value || 'user');
      }
      return settleError(normalizeError(error), 'native-connect');
    }
  };

  const nativeForced =
    options.nativeHttp === true || isNativeHttpEnabled();
  const nativeForbidden = options.nativeHttp === false;
  const nativeAvailable = isCapacitorHttpAvailable();

  // Явно включённый тумблер «Нативный HTTP» — сразу идём через CapacitorHttp.
  if (nativeForced && !nativeForbidden && nativeAvailable) {
    emitStatus('native');
    nativeFallbackUsed = true;
    return runNativeFallback();
  }

  let response = null;
  try {
    response = await fetch(url, {
      method: options.method || 'POST',
      headers,
      body: requestBody,
      signal: controller.signal
    });
  } catch (error) {
    if (controller.signal.aborted) {
      return settleAbort(abortReason.value || 'user');
    }

    // Ошибка CORS/сети — автоматически переключаемся на CapacitorHttp.
    if (!nativeForbidden && nativeAvailable && isCorsLikeError(error)) {
      emitStatus('native-fallback', { reason: 'cors' });
      nativeFallbackUsed = true;
      return runNativeFallback();
    }

    return settleError(normalizeError(error), 'connect');
  }

  if (!response.ok) {
    const bodyText = await safeReadText(response);
    return settleError(
      new HttpError(
        `HTTP ${response.status}: ${bodyText.slice(0, 500)}`,
        response.status,
        bodyText
      ),
      'http'
    );
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const isEventStream = contentType.includes('text/event-stream');

  // JSON-ответ (не SSE) — читаем целиком и разбираем одним куском.
  if (contentType.includes('application/json') && !isEventStream) {
    const text = await response.text();
    return handleFullText(text);
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return handleFullText(text);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    outer: while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // Любые байты — признак жизни сокета (включая SSE keep-alive).
      lastChunkAt = Date.now();
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        processLine(rawLine);
        if (sseDone || fatalError) break outer;
      }
    }

    if (!fatalError && !sseDone) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        processLine(buffer);
      }
    }

    if (controller.signal.aborted) {
      return settleAbort(abortReason.value || 'user');
    }
    if (fatalError) {
      return settleError(fatalError, 'gateway');
    }
    return settleDone();
  } catch (error) {
    if (controller.signal.aborted) {
      return settleAbort(abortReason.value || 'user');
    }
    return settleError(normalizeError(error), 'read');
  }
}

/** Немедленная остановка активного потока (кнопка «Стоп»). */
export function abortActiveStream(reason = 'user') {
  if (!activeStream) return false;
  activeStream.abortReason.value = reason;
  try {
    activeStream.controller.abort();
  } catch {
    /* ignore */
  }
  return true;
}

/* =========================================================================
   5. universalFetch — надёжный транспорт для GitHub API и служебных запросов
   ========================================================================= */

function isRetriableStatus(status) {
  return status === 429 || status === 502 || status === 503;
}

function isRetriableNetworkError(error) {
  if (!error) return false;
  if (error.name === 'AbortError') return true;
  if (error.name === 'TypeError') return true;
  const message = String(error.message || '').toLowerCase();
  return (
    message.includes('network') ||
    message.includes('failed to fetch') ||
    message.includes('timeout')
  );
}

function retryDelayFor(response, attempt) {
  const retryAfter = response ? getHeader(response.headers, 'retry-after') : null;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return Math.min(seconds * 1000, 30000);
    }
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) {
      return Math.max(0, Math.min(date - Date.now(), 30000));
    }
  }
  return Math.min(RETRY_BASE_DELAY_MS * Math.pow(2, attempt), RETRY_MAX_DELAY_MS);
}

function normalizeNativeResponse(response, responseType) {
  const status = Number(response.status) || 0;
  let data = response.data;

  if (responseType === 'arraybuffer' && typeof data === 'string') {
    data = base64ToArrayBuffer(data);
  }

  if (responseType !== 'arraybuffer' && typeof data === 'string') {
    data = parseMaybeJson(data);
  }

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    headers: response.headers || {},
    data,
    url: response.url || ''
  };
}

async function fetchRequest(url, { method, headers, body, responseType, timeout }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal
    });

    let data;
    if (responseType === 'arraybuffer') {
      data = await response.arrayBuffer();
    } else {
      const text = await response.text();
      data = parseMaybeJson(text);
    }

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText || '',
      headers: headersToObject(response.headers),
      data,
      url: response.url || url
    };
  } finally {
    clearTimeout(timer);
  }
}

async function performRequest(url, { method, headers, body, responseType, timeout, useNative }) {
  if (useNative) {
    const native = await nativeRequest(url, {
      method,
      headers,
      body,
      responseType: responseType === 'arraybuffer' ? 'arraybuffer' : 'text',
      timeout
    });
    return normalizeNativeResponse(native, responseType);
  }

  return fetchRequest(url, { method, headers, body, responseType, timeout });
}

/**
 * Универсальный запрос: GitHub API и служебные вызовы.
 *
 * options:
 *   { method, headers, body, query, responseType ('json'|'text'|'arraybuffer'),
 *     timeout (по умолчанию 180000 мс), retries (по умолчанию 2), native }
 *
 * Возвращает нормализованный ответ:
 *   { ok, status, statusText, headers, data, url }
 *
 * Автоматический повтор при сбоях 429 / 502 / 503 и сетевых ошибках
 * (с учётом Retry-After и экспоненциальной задержкой).
 */
export async function universalFetch(url, options = {}) {
  if (!url) {
    throw new Error('universalFetch: url обязателен');
  }

  const method = String(options.method || 'GET').toUpperCase();
  const headers = buildHeaders(options.headers, options.body);
  const body = normalizeBody(options.body);
  const responseType = options.responseType || 'json';
  const timeout = Number.isFinite(options.timeout)
    ? options.timeout
    : UNIVERSAL_TIMEOUT_MS;
  const maxRetries = Number.isFinite(options.retries)
    ? options.retries
    : UNIVERSAL_RETRIES;
  const fullUrl = buildUrl(url, options.query);

  // В APK используем нативный CapacitorHttp, в браузере — fetch.
  const useNative = isCapacitorHttpAvailable() && options.native !== false;

  let attempt = 0;
  let lastResponse = null;
  let lastError = null;

  while (attempt <= maxRetries) {
    try {
      const response = await performRequest(fullUrl, {
        method,
        headers,
        body,
        responseType,
        timeout,
        useNative
      });

      lastResponse = response;

      if (isRetriableStatus(response.status) && attempt < maxRetries) {
        await sleep(retryDelayFor(response, attempt));
        attempt += 1;
        continue;
      }

      return response;
    } catch (error) {
      lastError = normalizeError(error);
      if (!isRetriableNetworkError(lastError) || attempt >= maxRetries) {
        break;
      }
      await sleep(retryDelayFor(lastResponse, attempt));
      attempt += 1;
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError || new Error('Запрос не удался');
}
