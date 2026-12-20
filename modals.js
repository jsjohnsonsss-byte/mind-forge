/* =========================================================================
   modals.js — менеджер файлов, шторка «Память 🧠», корзина «+ Файлы»,
   «Книга проекта», локальный предпросмотр и журнал чеков
   -------------------------------------------------------------------------
   • Вкладка «Файлы»: Sync, дерево с кнопкой «✂️ Разделить модуль» рядом
     с тяжёлыми файлами (>450 строк или >4 000 токенов), чтение/редактирование
     с pre-commit проверкой связей, «＋ Новый файл», массовое удаление одним
     коммитом, кольцо рабочих точек (10) с ⭐ «золотыми вехами» (до 3)
     и «Сбросить проект до нуля» (GitHub + purgeProjectData).
   • Пустой репозиторий (404/409) — аккуратная плашка «Инициализировать память».
   • «+ Файлы»: выбор файлов репозитория чекбоксами с весом в токенах и рублях.
   • Шторка «Память 🧠»: просмотр/правка .md памяти + «🔄 Пересобрать карту».
   • Локальный предпросмотр: сборщик виртуального превью превращает .js/.css
     в Blob URL, подменяет import/script src/link href, открывает fullscreen
     iframe с перехватчиком ошибок и кнопкой «🩺 Передать ошибку Доктору».
   • «Книга проекта»: генерация, экспорт, коммит и восстановление из файла.
   • Журнал чеков: последние 25 запросов проекта компактной таблицей.
   ========================================================================= */

import {
  listProjects,
  listKeyProfiles,
  getProject,
  updateProject,
  getKeyProfile,
  getActiveKeyId,
  createCheckpoint,
  listCheckpoints,
  deleteCheckpoint,
  restoreCheckpoint,
  pinCheckpoint,
  unpinCheckpoint,
  createPinnedMilestone,
  purgeProjectData,
  saveProject,
  clearReceipts
} from './db.js';

import { copyToClipboard } from './net.js';
import { validateFilesSyntax, isHeavyFile, buildSplitModuleTask } from './parser.js';
import {
  estimateFileWeight,
  resolveTariff,
  formatTokens,
  formatCost,
  getProjectReceipts
} from './economy.js';
import {
  createGitHubClient,
  MEMORY_FILE_NAMES,
  CLEAN_PROJECT_FILES,
  GitHubError
} from './github.js';

import {
  getChatState,
  switchView,
  setActiveProject,
  attachFilesFromRepo,
  insertTextIntoInput,
  sendTextToDoctor,
  setChatRoom
} from './chat-ui.js';

import { openMindConstructor } from './settings-ui.js';
import { openGuide } from './onboarding.js';

/* =========================================================================
   1. Утилиты
   ========================================================================= */

function toast(message, type = 'info', timeout) {
  if (window.MindForge && typeof window.MindForge.showToast === 'function') {
    window.MindForge.showToast(message, type, timeout);
  }
}

function notifyCommit(source) {
  try {
    window.dispatchEvent(
      new CustomEvent('mindforge:commit', { detail: { source: source || 'modal' } })
    );
  } catch {
    /* ignore */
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

/** Динамическое полноэкранное модальное окно (если нет в index.html). */
function ensureModal(id, title) {
  let modal = document.getElementById(id);
  if (modal) return modal;

  modal = h('div', {
    id,
    class: 'modal-overlay',
    role: 'dialog',
    'aria-modal': 'true'
  });
  const inner = h('div', { class: 'modal' });
  const header = h('header', { class: 'modal-header' });
  header.appendChild(h('h2', { class: 'modal-title', text: title }));
  const closeBtn = h('button', {
    class: 'icon-btn modal-close',
    type: 'button',
    'aria-label': 'Закрыть',
    text: '✕'
  });
  closeBtn.addEventListener('click', () => { modal.hidden = true; });
  header.appendChild(closeBtn);
  const body = h('div', { class: 'modal-body v-form' });
  inner.appendChild(header);
  inner.appendChild(body);
  modal.appendChild(inner);
  document.body.appendChild(modal);
  return modal;
}

/** Активный контекст: проект + профиль ключа + GitHub-клиент. */
async function getActiveContext() {
  const chat = getChatState();
  const projectId = chat ? chat.activeProjectId : null;

  if (!projectId) {
    return { project: null, profile: null, client: null, reason: 'no-project' };
  }

  const project = await getProject(projectId);
  if (!project) {
    return { project: null, profile: null, client: null, reason: 'no-project' };
  }

  const keyId = project.keyId || getActiveKeyId();
  if (!keyId) {
    return { project, profile: null, client: null, reason: 'no-key' };
  }

  const profile = await getKeyProfile(keyId);
  if (!profile) {
    return { project, profile: null, client: null, reason: 'no-key' };
  }
  if (!profile.githubToken) {
    return { project, profile, client: null, reason: 'no-token' };
  }

  const client = createGitHubClient({
    token: profile.githubToken,
    owner: project.owner,
    repo: project.repo,
    branch: project.branch || 'main'
  });

  return { project, profile, client, reason: null };
}

function showContextNotice(container, ctx, extraText = '') {
  const reasons = {
    'no-project': 'Сначала выберите или создайте проект.',
    'no-key': 'В профиле проекта не привязан ключ — откройте «Умы и Ключи».',
    'no-token': 'В профиле ключа нет GitHub-токена — добавьте его в «Умы и Ключи».'
  };
  const text = reasons[ctx.reason] || 'Недостаточно настроек для работы с GitHub.';
  container.appendChild(h('div', { class: 'form-hint', text: `${text} ${extraText}`.trim() }));
  container.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '🚀 Открыть Мастер-путеводитель',
      onclick: () => openGuide()
    })
  );
}

/** Проверка: является ли ошибка «пустым репозиторием» (404/409). */
function isEmptyRepoError(error) {
  if (!error) return false;
  if (error instanceof GitHubError) {
    return error.status === 409 || error.status === 404;
  }
  return error.status === 409 || error.status === 404;
}

/* =========================================================================
   2. Выдвижное меню ☰ и кнопки шапки
   ========================================================================= */

function hideDrawer() {
  const drawer = document.getElementById('modal-drawer');
  if (drawer) drawer.hidden = true;
}

export function bindDrawerMenu() {
  const openBtn = document.getElementById('btn-drawer-open');
  const closeBtn = document.getElementById('btn-drawer-close');
  const drawer = document.getElementById('modal-drawer');

  if (openBtn && drawer) {
    openBtn.addEventListener('click', () => { drawer.hidden = false; });
  }
  if (closeBtn && drawer) {
    closeBtn.addEventListener('click', hideDrawer);
  }
  if (drawer) {
    drawer.addEventListener('click', (event) => {
      if (event.target === drawer) hideDrawer();
    });
  }

  const on = (id, handler) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', handler);
  };

  on('drawer-item-guide', () => { hideDrawer(); openGuide(); });
  on('drawer-item-projects', () => { hideDrawer(); switchView('projects'); });
  on('drawer-item-minds', () => { hideDrawer(); openMindConstructor(); });
  on('drawer-item-files', () => { hideDrawer(); switchView('files'); });
  on('drawer-item-memory', () => { hideDrawer(); openMemoryDrawer(); });
  on('drawer-item-codex', () => { hideDrawer(); openCodexModal(); });
  on('drawer-item-pages', () => { hideDrawer(); openGitHubPages(); });
  on('drawer-item-settings', () => { hideDrawer(); openMindConstructor(); });
  on('drawer-item-about', () => {
    hideDrawer();
    toast('MindForge v1.0.0 — автономная мобильная студия разработки', 'info', 4000);
  });

  // Кнопки быстрого доступа в закреплённой шапке чата
  const memoryBtn = document.getElementById('btn-memory-drawer');
  if (memoryBtn) memoryBtn.addEventListener('click', openMemoryDrawer);

  const codexBtn = document.getElementById('btn-export-codex');
  if (codexBtn) codexBtn.addEventListener('click', openCodexModal);

  const mindsBtn = document.getElementById('btn-open-mind-constructor');
  if (mindsBtn) mindsBtn.addEventListener('click', openMindConstructor);

  const pagesBtn = document.getElementById('btn-github-pages');
  if (pagesBtn) pagesBtn.addEventListener('click', openGitHubPages);

  // ▶ Запустить здесь (Превью) — кнопка в шапке проекта
  const previewBtn = document.getElementById('btn-run-preview');
  if (previewBtn) previewBtn.addEventListener('click', openPreviewFromRepo);
}

/** Живая ссылка GitHub Pages 🌐. */
export function openGitHubPages() {
  getActiveContext().then(({ project }) => {
    if (!project || !project.owner || !project.repo) {
      toast('Сначала выберите проект с привязанным репозиторием', 'warning');
      return;
    }
    window.open(`https://${project.owner}.github.io/${project.repo}/`, '_blank', 'noopener');
  });
}

/* =========================================================================
   3. Сборщик виртуального превью (Blob URL + перехватчик ошибок)
   ========================================================================= */

function mimeForPath(path) {
  const ext = String(path || '').split('.').pop().toLowerCase();
  if (ext === 'js' || ext === 'mjs') return 'text/javascript';
  if (ext === 'css') return 'text/css';
  if (ext === 'json' || ext === 'map') return 'application/json';
  if (ext === 'html' || ext === 'htm') return 'text/html';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'txt' || ext === 'md') return 'text/plain';
  return 'text/plain';
}

/** Разрешение спецификатора относительно файла (та же логика, что в github.js). */
function resolveSpecifier(fromPath, spec) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (raw.startsWith('//')) return null;

  const clean = raw.split('?')[0].split('#')[0];
  if (!clean) return null;

  if (clean.startsWith('/')) {
    return clean.replace(/^\/+/, '') || null;
  }
  if (!clean.startsWith('.')) return null;

  const dir = fromPath && fromPath.includes('/')
    ? fromPath.split('/').slice(0, -1)
    : [];

  const segments = [...dir];
  for (const part of clean.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return segments.join('/') || null;
}

function rewriteJsImports(content, basePath, blobUrls) {
  let out = String(content ?? '');

  out = out.replace(
    /(^|[^\w$.])import\s+([\w*{},\s$]+?\s+from\s+)?["']([^"']+)["']/gm,
    (match, lead, middle, spec) => {
      const target = resolveSpecifier(basePath, spec);
      if (target && blobUrls[target]) {
        return `${lead}import ${middle || ''}"${blobUrls[target]}"`;
      }
      return match;
    }
  );

  out = out.replace(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, (match, spec) => {
    const target = resolveSpecifier(basePath, spec);
    if (target && blobUrls[target]) {
      return `import("${blobUrls[target]}")`;
    }
    return match;
  });

  return out;
}

function rewriteHtml(html, basePath, blobUrls) {
  let out = String(html ?? '');

  out = out.replace(/<script([^>]*?)\ssrc\s*=\s*(["'])([^"']+)\2/gi, (match, attrs, quote, src) => {
    const target = resolveSpecifier(basePath, src);
    if (target && blobUrls[target]) {
      return `<script${attrs} src="${blobUrls[target]}"`;
    }
    return match;
  });

  out = out.replace(/<link([^>]*?)\shref\s*=\s*(["'])([^"']+)\2/gi, (match, attrs, quote, href) => {
    const target = resolveSpecifier(basePath, href);
    if (target && blobUrls[target]) {
      return `<link${attrs} href="${blobUrls[target]}"`;
    }
    return match;
  });

  // Инлайновые <script type="module"> с импортами — тоже переписываем
  out = out.replace(
    /<script([^>]*type\s*=\s*(["'])module\2[^>]*)>([\s\S]*?)<\/script>/gi,
    (match, attrs, quote, code) => {
      const rewritten = rewriteJsImports(code, basePath, blobUrls);
      return `<script${attrs}>${rewritten}</script>`;
    }
  );

  return out;
}

/** Перехватчик ошибок, вшиваемый в документ превью первым скриптом. */
function buildErrorInterceptorScript() {
  return [
    '<script id="mf-preview-guard">',
    '(function () {',
    "  'use strict';",
    '  var errors = [];',
    '  function push(message, stack) {',
    '    errors.push({ message: String(message), stack: String(stack || "") });',
    '    if (errors.length > 10) errors.shift();',
    '    render();',
    '  }',
    '  function render() {',
    '    if (!document.body) {',
    "      document.addEventListener('DOMContentLoaded', render, { once: true });",
    '      return;',
    '    }',
    "    var btn = document.getElementById('mf-preview-error-btn');",
    '    if (!btn) {',
    "      btn = document.createElement('button');",
    "      btn.id = 'mf-preview-error-btn';",
    "      btn.textContent = '🧺 Передать ошибку Доктору';",
    "      btn.style.cssText = 'position:fixed;bottom:18px;left:50%;transform:translateX(-50%);z-index:2147483000;background:#7F1D1D;color:#fff;border:1px solid #F87171;border-radius:12px;padding:10px 16px;font:14px system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.5)';",
    "      btn.onclick = function () {",
    '        parent.postMessage(',
    "          { type: 'mf-preview-error', errors: errors.slice(-3) },",
    "          '*'",
    '        );',
    '      };',
    '      document.body.appendChild(btn);',
    '    }',
    '  }',
    "  window.addEventListener('error', function (event) {",
    "    var message = (event.message || 'Неизвестная ошибка') +",
    "      (event.filename ? ' @ ' + event.filename + ':' + event.lineno : '');",
    '    push(message, event.error && event.error.stack);',
    '  }, true);',
    "  window.addEventListener('unhandledrejection', function (event) {",
    '    var reason = event.reason;',
    '    push(',
    "      (reason && reason.message) || String(reason),",
    '      reason && reason.stack',
    '    );',
    '  });',
    '})();',
    '</script>'
  ].join('\n');
}

function injectErrorInterceptor(html) {
  const script = buildErrorInterceptorScript();
  const source = String(html ?? '');

  const headMatch = /<head[^>]*>/i.exec(source);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return source.slice(0, insertAt) + script + source.slice(insertAt);
  }

  const htmlMatch = /<html[^>]*>/i.exec(source);
  if (htmlMatch) {
    const insertAt = htmlMatch.index + htmlMatch[0].length;
    return source.slice(0, insertAt) + script + source.slice(insertAt);
  }

  return script + source;
}

function pickEntryHtml(paths) {
  if (paths.includes('index.html')) return 'index.html';
  const rootHtml = paths.filter((path) => /^[^/]+\.html?$/i.test(path));
  if (rootHtml.length) return rootHtml[0];
  const anyHtml = paths.filter((path) => /\.html?$/i.test(path));
  return anyHtml[0] || null;
}

function generateHarnessHtml(filesMap, blobUrls) {
  const jsPaths = Object.keys(filesMap)
    .filter((path) => /\.(?:js|mjs)$/i.test(path))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const cssPaths = Object.keys(filesMap)
    .filter((path) => /\.css$/i.test(path))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const lines = ['<!DOCTYPE html>', '<html lang="ru">', '<head>', '<meta charset="UTF-8">', '<meta name="viewport" content="width=device-width, initial-scale=1.0">', '<title>MindForge Preview</title>'];
  for (const path of cssPaths) {
    if (blobUrls[path]) lines.push(`<link rel="stylesheet" href="${blobUrls[path]}">`);
  }
  lines.push('</head>', '<body>');
  for (const path of jsPaths) {
    if (blobUrls[path]) lines.push(`<script src="${blobUrls[path]}"></script>`);
  }
  lines.push('</body>', '</html>');
  return lines.join('\n');
}

/**
 * Сборщик виртуального превью: превращает .js/.css файлы проекта в
 * виртуальные Blob URL и подменяет пути import/script src/link href.
 * Возвращает { open, revoke } — open() показывает полноэкранный iframe.
 */
export function buildVirtualPreview(filesMap, options = {}) {
  const map = filesMap && typeof filesMap === 'object' ? filesMap : {};
  const blobUrls = {};
  const createdUrls = [];

  for (const [path, content] of Object.entries(map)) {
    if (/\.(?:js|mjs|css|json|txt|svg)$/i.test(path)) {
      const blob = new Blob([String(content ?? '')], { type: mimeForPath(path) });
      const url = URL.createObjectURL(blob);
      blobUrls[path] = url;
      createdUrls.push(url);
    }
  }

  // Переписываем импорты внутри всех JS-файлов (второй проход по уже
  // созданным Blob-URL невозможен, поэтому JS-блоб создаются после правки)
  for (const [path, content] of Object.entries(map)) {
    if (/\.(?:js|mjs)$/i.test(path)) {
      const rewritten = rewriteJsImports(content, path, blobUrls);
      const blob = new Blob([rewritten], { type: 'text/javascript' });
      URL.revokeObjectURL(blobUrls[path]);
      const url = URL.createObjectURL(blob);
      blobUrls[path] = url;
      createdUrls.push(url);
    }
  }

  const entryPath = pickEntryHtml(Object.keys(map));
  let html;
  if (entryPath) {
    html = rewriteHtml(map[entryPath], entryPath, blobUrls);
  } else {
    html = generateHarnessHtml(map, blobUrls);
  }

  html = injectErrorInterceptor(html);

  const title = options.title || entryPath || 'Предпросмотр проекта';
  const pageUrl = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  createdUrls.push(pageUrl);

  return {
    pageUrl,
    title,
    revoke() {
      for (const url of createdUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
      createdUrls.length = 0;
    }
  };
}

/* ---------- Полноэкранный iframe превью ---------- */

const previewState = {
  current: null,
  messageHandler: null,
  lastFilesMap: null
};

function closePreview() {
  const modal = document.getElementById('modal-preview');
  if (modal) modal.hidden = true;

  const iframe = document.getElementById('preview-iframe');
  if (iframe) {
    iframe.src = 'about:blank';
  }

  if (previewState.messageHandler) {
    window.removeEventListener('message', previewState.messageHandler);
    previewState.messageHandler = null;
  }

  if (previewState.current) {
    previewState.current.revoke();
    previewState.current = null;
  }
}

function openPreviewWithMap(filesMap, sourceLabel) {
  const modal = document.getElementById('modal-preview');
  const iframe = document.getElementById('preview-iframe');
  if (!modal || !iframe) {
    toast('Окно превью недоступно в этой сборке', 'error');
    return;
  }

  closePreview();

  const preview = buildVirtualPreview(filesMap, { title: sourceLabel });
  previewState.current = preview;
  previewState.lastFilesMap = filesMap;

  iframe.src = preview.pageUrl;
  modal.hidden = false;

  // Приём ошибок из iframe: кнопка «🧺 Передать ошибку Доктору»
  previewState.messageHandler = (event) => {
    const data = event && event.data;
    if (!data || data.type !== 'mf-preview-error') return;

    const errors = Array.isArray(data.errors) && data.errors.length
      ? data.errors
      : [{ message: 'Неизвестная ошибка', stack: '' }];

    const text = [
      '🧺 Ошибка при локальном запуске проекта (превью):',
      '',
      ...errors.map((error, index) => {
        const parts = [`#${index + 1}: ${error.message}`];
        if (error.stack) parts.push(error.stack.slice(0, 1500));
        return parts.join('\n');
      }),
      '',
      'Найди первопричину сбоя, назови точный файл и строку, затем предоставь полный исправленный код файла.'
    ].join('\n');

    closePreview();
    sendTextToDoctor(text, {
      toast: 'Ошибка превью передана Доктору',
      toastType: 'warning',
      toastTimeout: 4000
    });
  };

  window.addEventListener('message', previewState.messageHandler);
}

/** Превью из файлов ответа Техника (работает до коммита). */
export function openPreviewForFiles(files) {
  const filesMap = {};
  for (const file of files || []) {
    if (file && file.path) {
      filesMap[file.path] = String(file.content ?? '');
    }
  }
  openPreviewWithMap(filesMap, 'Превью из ответа Техника');
}

/** Превью всего репозитория — кнопка ▶ в шапке проекта. */
export async function openPreviewFromRepo() {
  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast('Сначала выберите проект с доступом к GitHub', 'warning');
    return;
  }

  toast('⏳ Собираем файлы проекта для превью…', 'info', 2500);

  try {
    const paths = await ctx.client.listAllPaths();
    const filesMap = {};

    const textPaths = paths.filter((path) =>
      /\.(?:html?|js|mjs|css|json|txt|svg)$/i.test(path)
    );

    for (const path of textPaths) {
      const file = await ctx.client.getFile(path);
      if (file) filesMap[path] = file.content;
    }

    if (!Object.keys(filesMap).length) {
      toast('В репозитории нет файлов для превью', 'warning');
      return;
    }

    openPreviewWithMap(filesMap, `${ctx.project.name} — превью`);
  } catch (error) {
    toast(`Не удалось собрать превью: ${error.message}`, 'error');
  }
}

function bindPreviewControls() {
  const closeBtn = document.getElementById('btn-preview-close');
  if (closeBtn) closeBtn.addEventListener('click', closePreview);

  const reloadBtn = document.getElementById('btn-preview-reload');
  if (reloadBtn) {
    reloadBtn.addEventListener('click', () => {
      if (!previewState.lastFilesMap) {
        toast('Нечего перезагружать', 'info');
        return;
      }
      const map = previewState.lastFilesMap;
      closePreview();
      openPreviewWithMap(map, 'Превью (перезагрузка)');
    });
  }

  const modal = document.getElementById('modal-preview');
  if (modal) {
    modal.addEventListener('click', (event) => {
      if (event.target === modal) closePreview();
    });
  }
}

/* =========================================================================
   4. Вкладка «Файлы»: дерево, редактор, кольцо точек, удаление, сброс
   ========================================================================= */

const filesState = {
  paths: [],
  selected: new Set(),
  newFileMode: false,
  deleteBtn: null
};

/** Порог «тяжёлого» файла в байтах (~4 000 токенов ≈ 12 КБ) для подсказки. */
const HEAVY_FILE_HINT_BYTES = 12000;

async function fetchSizesMap(client) {
  const sizes = {};
  try {
    const headSha = await client.getHeadSha();
    if (!headSha) return sizes;

    const commitResp = await client.request(
      `/repos/${client.owner}/${client.repo}/git/commits/${headSha}`
    );
    if (!commitResp.ok || !commitResp.data || !commitResp.data.tree) return sizes;

    const tree = await client.getTree(commitResp.data.tree.sha);
    if (tree && Array.isArray(tree.tree)) {
      for (const item of tree.tree) {
        if (item.type === 'blob') {
          sizes[item.path] = Number(item.size) || 0;
        }
      }
    }
  } catch {
    /* размеры недоступны — кнопка ✂️ просто не покажется */
  }
  return sizes;
}

export async function refreshFilesView() {
  const view = document.getElementById('view-files');
  if (!view) return;

  view.innerHTML = '';
  filesState.selected.clear();

  const ctx = await getActiveContext();

  const header = h('div', { class: 'modal-toolbar' });
  header.appendChild(
    h('span', {
      class: 'toolbar-status',
      text: ctx.project
        ? `${ctx.project.owner}/${ctx.project.repo} · ${ctx.project.branch || 'main'}`
        : 'Файлы репозитория'
    })
  );
  view.appendChild(header);

  if (ctx.reason) {
    const notice = h('div', { class: 'view', style: 'padding:16px;overflow:auto;' });
    showContextNotice(notice, ctx);
    view.appendChild(notice);
    return;
  }

  const toolbar = h('div', { class: 'input-actions', style: 'padding:8px;flex-wrap:wrap;' });

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-mini',
      text: '🔄 Sync',
      onclick: () => refreshFilesView()
    })
  );

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-mini',
      text: '＋ Новый файл',
      onclick: () => {
        filesState.newFileMode = !filesState.newFileMode;
        refreshFilesView();
      }
    })
  );

  filesState.deleteBtn = h('button', {
    type: 'button',
    class: 'btn btn-danger-soft btn-mini',
    text: '🗑 Удалить выбранные (0)',
    onclick: handleMassDelete
  });
  toolbar.appendChild(filesState.deleteBtn);

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-warning btn-mini',
      text: '⭐ Закрепить веху',
      onclick: handlePinCurrentState
    })
  );

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-danger btn-mini',
      text: '♻️ Сбросить проект до нуля',
      onclick: handleProjectReset
    })
  );
  view.appendChild(toolbar);

  if (filesState.newFileMode) {
    view.appendChild(buildNewFileForm(ctx));
  }

  const listWrap = h('div', {
    class: 'view',
    style: 'flex:1 1 auto;min-height:0;overflow:auto;padding:0 8px 8px;'
  });

  let paths = [];
  try {
    paths = await ctx.client.listAllPaths();
  } catch (error) {
    if (isEmptyRepoError(error)) {
      listWrap.appendChild(buildEmptyRepoPlate(ctx));
      view.appendChild(listWrap);
      return;
    }
    toast(`Не удалось загрузить дерево файлов: ${error.message}`, 'error', 5000);
  }
  filesState.paths = paths;

  if (!paths.length) {
    listWrap.appendChild(buildEmptyRepoPlate(ctx));
  } else {
    const sizes = await fetchSizesMap(ctx.client);
    for (const path of paths) {
      listWrap.appendChild(buildFileRow(path, ctx, sizes[path] || 0));
    }
  }
  view.appendChild(listWrap);

  // Кольцо автосохранения + золотые вехи
  view.appendChild(await buildCheckpointsSection(ctx));
  updateDeleteButton();
}

function buildEmptyRepoPlate(ctx) {
  const plate = h('div', { class: 'welcome-card', style: 'margin:16px auto;' });
  plate.appendChild(h('div', { class: 'welcome-emoji', text: '🌱' }));
  plate.appendChild(h('h2', { class: 'welcome-title', text: 'Репозиторий пуст' }));
  plate.appendChild(
    h('p', {
      class: 'welcome-text',
      text: 'Файлов ещё нет. Инициализируйте чистую память проекта — будут созданы ARCHITECTURE.md, DEVLOG.md и .ai-rules.md.'
    })
  );

  const initBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '🧠 Инициализировать память',
    onclick: async () => {
      initBtn.disabled = true;
      try {
        await ctx.client.commitEntries(
          Object.entries(CLEAN_PROJECT_FILES).map(([path, content]) => ({ path, content })),
          'MindForge: инициализация чистой памяти проекта'
        );
        toast('Память проекта инициализирована ✓', 'success');
        notifyCommit('init-memory');
        refreshFilesView();
      } catch (error) {
        toast(`Не удалось инициализировать память: ${error.message}`, 'error', 6000);
        initBtn.disabled = false;
      }
    }
  });
  plate.appendChild(initBtn);
  return plate;
}

function updateDeleteButton() {
  if (!filesState.deleteBtn) return;
  filesState.deleteBtn.textContent = `🗑 Удалить выбранные (${filesState.selected.size})`;
}

function buildFileRow(path, ctx, sizeBytes) {
  const row = h('label', { class: 'toggle-row', style: 'padding:6px 4px;' });

  const checkbox = h('input', {
    type: 'checkbox',
    class: 'toggle-checkbox',
    onchange: (event) => {
      if (event.target.checked) {
        filesState.selected.add(path);
      } else {
        filesState.selected.delete(path);
      }
      updateDeleteButton();
    }
  });

  const nameSpan = h('span', { class: 'file-name', text: path, style: 'cursor:pointer;' });
  nameSpan.addEventListener('click', () => openFileEditor(path, false, ctx));

  const sizeLabel = h('span', { class: 'file-size', text: sizeBytes ? `${Math.round(sizeBytes / 1024)} КБ` : '' });

  row.appendChild(checkbox);
  row.appendChild(nameSpan);
  row.appendChild(sizeLabel);

  // ✂️ Разделить модуль — рядом с тяжёлыми файлами
  if (sizeBytes > HEAVY_FILE_HINT_BYTES && /\.(?:js|mjs|html?)$/i.test(path)) {
    const splitBtn = h('button', {
      type: 'button',
      class: 'btn btn-warning btn-mini',
      style: 'margin-left:4px;',
      text: '✂️ Разделить модуль',
      onclick: async () => {
        try {
          const file = await ctx.client.getFile(path);
          const content = file ? file.content : '';
          if (!isHeavyFile(path, content)) {
            toast(`Файл «${path}» уже не тяжёлый — разделение не требуется`, 'info');
            return;
          }
          const task = buildSplitModuleTask(path, content);
          await setChatRoom('technician');
          switchView('chat');
          insertTextIntoInput(task);
          toast('ТЗ на разделение модуля вставлено в ввод Техника', 'success');
        } catch (error) {
          toast(`Не удалось прочитать файл: ${error.message}`, 'error');
        }
      }
    });
    row.appendChild(splitBtn);
  }

  return row;
}

function buildNewFileForm(ctx) {
  const form = h('div', { class: 'paste-area', style: 'margin:8px;' });
  form.appendChild(h('div', { class: 'paste-area-label', text: 'Путь нового файла:' }));

  const input = h('input', {
    type: 'text',
    class: 'settings-input',
    placeholder: 'src/module.js',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });

  const row = h('div', { class: 'paste-area-row' });

  row.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: 'Создать',
      onclick: () => {
        const path = input.value.trim().replace(/^\/+/, '');
        if (!path) {
          toast('Укажите путь файла', 'warning');
          return;
        }
        filesState.newFileMode = false;
        openFileEditor(path, true, ctx);
      }
    })
  );

  row.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Отмена',
      onclick: () => {
        filesState.newFileMode = false;
        refreshFilesView();
      }
    })
  );

  form.appendChild(input);
  form.appendChild(row);
  return form;
}

/* ---------- Полноэкранный редактор файла ---------- */

function openFileEditor(path, isNew, ctx) {
  const overlay = h('div', { class: 'modal-overlay', role: 'dialog', 'aria-modal': 'true' });
  const modal = h('div', { class: 'modal' });

  const header = h('header', { class: 'modal-header' });
  header.appendChild(h('h2', { class: 'modal-title', text: isNew ? `＋ ${path}` : `✏️ ${path}` }));

  header.appendChild(
    h('button', {
      class: 'btn btn-ghost btn-mini',
      type: 'button',
      text: '🔍 Проверить',
      onclick: () => {
        const result = validateFilesSyntax([{ path, content: textarea.value }]);
        if (result.ok) {
          toast('Синтаксис корректен ✓', 'success');
        } else {
          const err = result.errors[0];
          toast(
            `Ошибка: ${err.path}${err.error && err.error.line ? ` строка ${err.error.line}` : ''}: ${err.error.message}`,
            'error',
            6000
          );
        }
      }
    })
  );

  header.appendChild(
    h('button', {
      class: 'icon-btn modal-close',
      type: 'button',
      'aria-label': 'Закрыть',
      text: '✕',
      onclick: () => overlay.remove()
    })
  );

  const body = h('div', { class: 'modal-body modal-body-flush' });
  const textarea = h('textarea', { class: 'editor-fullscreen', spellcheck: 'false' });
  body.appendChild(textarea);

  const footer = h('div', {
    class: 'input-actions',
    style: 'padding:8px;background:#10131B;border-top:1px solid var(--border-1);'
  });

  footer.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '💾 Сохранить в GitHub',
      onclick: async () => {
        await saveEditedFile(path, textarea.value, ctx, overlay);
      }
    })
  );

  footer.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Отмена',
      onclick: () => overlay.remove()
    })
  );

  modal.appendChild(header);
  modal.appendChild(body);
  modal.appendChild(footer);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  if (!isNew) {
    ctx.client
      .getFile(path)
      .then((file) => {
        if (file) textarea.value = file.content;
      })
      .catch((error) => toast(`Не удалось открыть файл: ${error.message}`, 'error'));
  }

  textarea.focus();
}

async function saveEditedFile(path, content, ctx, overlay) {
  const validation = validateFilesSyntax([{ path, content }]);
  if (!validation.ok) {
    const err = validation.errors[0];
    const confirmed = window.confirm(
      `⚠️ В файле ${err.path}${err.error && err.error.line ? ` (строка ${err.error.line})` : ''} синтаксическая ошибка:\n${err.error.message}\n\nВсё равно запушить в GitHub?`
    );
    if (!confirmed) return;
  }

  const entries = [{ path, content }];

  // Pre-commit проверка связей
  try {
    const links = await ctx.client.checkLinksForCommit(entries);
    if (links && !links.ok) {
      const list = links.broken.slice(0, 5).map((item) => `${item.file} → ${item.target}`).join('\n');
      const confirmed = window.confirm(`⚠️ Оборванные связи:\n${list}\n\nПродолжить?`);
      if (!confirmed) return;
    }
    if (links && links.orphans && links.orphans.length) {
      toast(`⚠️ Сироты: ${links.orphans.slice(0, 3).join(', ')}`, 'warning', 6000);
    }
  } catch {
    /* проверка связей необязательна */
  }

  try {
    const existing = await ctx.client.getFile(path);
    if (existing) {
      await createCheckpoint(ctx.project.id, [{ path, content: existing.content }], `Перед редактированием ${path}`);
    }

    await ctx.client.commitEntries(entries, `MindForge: редактирование файла ${path}`);

    toast(`Файл «${path}» сохранён и запушен`, 'success');
    notifyCommit('file-edit');

    if (statePanelAutoMap()) {
      try {
        await ctx.client.rebuildArchitectureMap();
      } catch {
        /* авто-карта необязательна */
      }
    }

    overlay.remove();
    refreshFilesView();
  } catch (error) {
    toast(`Не удалось сохранить файл: ${error.message}`, 'error', 6000);
  }
}

function statePanelAutoMap() {
  const chat = getChatState();
  return Boolean(chat && chat.panel && chat.panel.autoFileMap !== false);
}

async function handleMassDelete() {
  if (!filesState.selected.size) {
    toast('Выберите файлы чекбоксами', 'warning');
    return;
  }

  const paths = [...filesState.selected];
  const confirmed = window.confirm(
    `Удалить ${paths.length} файл(ов) одним коммитом?\n\n${paths.slice(0, 10).join('\n')}${paths.length > 10 ? '\n…' : ''}`
  );
  if (!confirmed) return;

  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast('Нет доступа к GitHub', 'warning');
    return;
  }

  const entries = paths.map((path) => ({ path, content: null }));

  // Убедимся, что удаление не оставит оборванных импортов у соседних файлов
  try {
    const links = await ctx.client.checkLinksForCommit(entries);
    if (links && !links.ok) {
      const list = links.broken.slice(0, 5).map((item) => `${item.file} → ${item.target}`).join('\n');
      const go = window.confirm(
        `⚠️ После удаления останутся оборванные связи:\n${list}\n\nВсё равно удалить?`
      );
      if (!go) return;
    }
  } catch {
    /* ignore */
  }

  try {
    const snapshotFiles = [];
    for (const path of paths) {
      const file = await ctx.client.getFile(path);
      if (file) snapshotFiles.push({ path, content: file.content });
    }
    if (snapshotFiles.length) {
      await createCheckpoint(ctx.project.id, snapshotFiles, 'Перед массовым удалением');
    }

    await ctx.client.deleteMultipleFiles(paths, `MindForge: массовое удаление ${paths.length} файл(ов)`);
    toast(`Удалено файлов: ${paths.length}`, 'success');
    notifyCommit('mass-delete');
    refreshFilesView();
  } catch (error) {
    toast(`Ошибка удаления: ${error.message}`, 'error', 6000);
  }
}

async function handleProjectReset() {
  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast('Нет доступа к GitHub', 'warning');
    return;
  }

  const confirmed = window.confirm(
    '⚠️ Полный сброс проекта до нуля?\n\nДерево ветки на GitHub будет атомарно перезаписано на чистые ARCHITECTURE.md, DEVLOG.md и .ai-rules.md, а ВСЕ старые ветки чатов, кольцо точек, горячий слот и журнал чеков будут удалены из памяти приложения безвозвратно.'
  );
  if (!confirmed) return;

  const second = window.confirm('Повторное подтверждение: действие необратимо. Продолжить?');
  if (!second) return;

  try {
    toast('Сбрасываем репозиторий на GitHub…', 'info', 4000);
    await ctx.client.resetProjectToClean(
      { ...CLEAN_PROJECT_FILES },
      'MindForge: полный сброс проекта до нуля'
    );

    const projectSnapshot = {
      id: ctx.project.id,
      name: ctx.project.name,
      owner: ctx.project.owner,
      repo: ctx.project.repo,
      branch: ctx.project.branch,
      keyId: ctx.project.keyId,
      passport: { ...ctx.project.passport },
      createdAt: ctx.project.createdAt
    };

    await purgeProjectData(ctx.project.id);
    const restored = await saveProject(projectSnapshot);

    await setActiveProject(restored.id);
    toast('Проект полностью сброшен до нуля ✓', 'success');
    notifyCommit('project-reset');
    refreshFilesView();
  } catch (error) {
    toast(`Ошибка сброса проекта: ${error.message}`, 'error', 6000);
  }
}

async function handlePinCurrentState() {
  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast('Нет доступа к GitHub', 'warning');
    return;
  }

  try {
    toast('⏳ Читаем файлы для закрепления вехи…', 'info', 2500);
    const paths = await ctx.client.listAllPaths();
    const files = [];
    for (const path of paths) {
      if (/\.(?:html?|js|mjs|css|json|md)$/i.test(path)) {
        const file = await ctx.client.getFile(path);
        if (file) files.push({ path, content: file.content });
      }
    }

    if (!files.length) {
      toast('В репозитории нет файлов для вехи', 'warning');
      return;
    }

    await createPinnedMilestone(ctx.project.id, files, '⭐ Золотая веха');
    toast('⭐ Золотая веха закреплена (кольцо автоочистки её не тронет)', 'success');
    refreshFilesView();
  } catch (error) {
    toast(`Не удалось закрепить веху: ${error.message}`, 'error', 6000);
  }
}

async function buildCheckpointsSection(ctx) {
  const section = h('div', { style: 'border-top:1px solid var(--border-1);padding:8px;' });
  section.appendChild(
    h('h3', { class: 'settings-title', text: '🕑 Кольцо автосохранения и ⭐ золотые вехи' })
  );
  section.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Кольцо хранит 10 последних рабочих точек (самая старая перезаписывается). ⭐ Золотые вехи — до 3 на проект, автоочистка их не трогает.'
    })
  );

  let checkpoints = [];
  try {
    checkpoints = await listCheckpoints(ctx.project.id);
  } catch {
    checkpoints = [];
  }

  if (!checkpoints.length) {
    section.appendChild(
      h('div', { class: 'form-hint', text: 'Точек пока нет — они создаются автоматически перед коммитами.' })
    );
    return section;
  }

  const pinned = checkpoints.filter((cp) => cp.kind === 'pinned');
  const rolling = checkpoints.filter((cp) => cp.kind !== 'pinned');

  if (pinned.length) {
    section.appendChild(h('h4', { class: 'role-title', text: `⭐ Золотые вехи (${pinned.length}/3)` }));
    for (const cp of pinned) {
      section.appendChild(buildCheckpointRow(cp, ctx, true));
    }
  }

  section.appendChild(h('h4', { class: 'role-title', text: `🕑 Рабочие точки (${rolling.length}/10)` }));
  if (!rolling.length) {
    section.appendChild(h('div', { class: 'form-hint', text: 'Кольцо пусто.' }));
  }
  for (const cp of rolling) {
    section.appendChild(buildCheckpointRow(cp, ctx, false));
  }

  return section;
}

function buildCheckpointRow(cp, ctx, isPinned) {
  const row = h('div', {
    class: 'toggle-row',
    style: 'padding:6px 0;border-bottom:1px solid var(--border-1);'
  });

  const info = h('div', { class: 'toggle-text' });
  info.appendChild(
    h('div', {
      class: 'toggle-label',
      text: `${isPinned ? '⭐' : '🕑'} ${cp.label || 'Точка'} · ${cp.fileCount || 0} файл(ов)`
    })
  );
  info.appendChild(
    h('div', { class: 'form-hint', text: new Date(cp.createdAt).toLocaleString('ru-RU') })
  );

  const actions = h('div', { class: 'paste-area-row' });

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-warning btn-mini',
      text: '⏪ Откатить',
      onclick: async () => {
        const confirmed = window.confirm('Откатить проект к этой точке? Текущие изменения будут заменены.');
        if (!confirmed) return;
        try {
          const files = await restoreCheckpoint(cp.id);
          await ctx.client.rollbackToSnapshot({ files }, 'MindForge: откат к точке');
          toast('Проект откачен к точке ✓', 'success');
          notifyCommit('rollback');
          refreshFilesView();
        } catch (error) {
          toast(`Ошибка отката: ${error.message}`, 'error');
        }
      }
    })
  );

  if (!isPinned) {
    actions.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-mini',
        text: '⭐',
        title: 'Закрепить как золотую веху',
        onclick: async () => {
          try {
            await pinCheckpoint(cp.id);
            toast('⭐ Веха закреплена', 'success');
            refreshFilesView();
          } catch (error) {
            toast(error.message, 'warning', 5000);
          }
        }
      })
    );
  } else {
    actions.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-ghost btn-mini',
        text: '☆',
        title: 'Снять ⭐ и вернуть в кольцо',
        onclick: async () => {
          try {
            await unpinCheckpoint(cp.id);
            toast('⭐ снята — точка вернулась в кольцо', 'info');
            refreshFilesView();
          } catch (error) {
            toast(error.message, 'error');
          }
        }
      })
    );
  }

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-mini',
      text: '✕',
      'aria-label': 'Удалить точку',
      onclick: async () => {
        await deleteCheckpoint(cp.id);
        refreshFilesView();
      }
    })
  );

  row.appendChild(info);
  row.appendChild(actions);
  return row;
}

/* =========================================================================
   5. Модальное окно «+ Файлы» — корзина контекста из файлов репозитория
   ========================================================================= */

export async function openRepoFilesPicker() {
  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast(
      ctx.reason === 'no-project'
        ? 'Сначала выберите проект'
        : 'Нет доступа к GitHub — проверьте профиль ключа',
      'warning'
    );
    return;
  }

  const modal = ensureModal('modal-repo-files', '📂 + Файлы в корзину контекста');
  const body = modal.querySelector('.modal-body');
  body.innerHTML = '';
  modal.hidden = false;

  body.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Выберите файлы репозитория — точный вес каждого файла в токенах и рублях будет показан до добавления в корзину чата.'
    })
  );

  const loading = h('div', { class: 'form-hint', text: '⏳ Загружаем дерево файлов…' });
  body.appendChild(loading);

  let paths = [];
  try {
    paths = await ctx.client.listAllPaths();
  } catch (error) {
    body.innerHTML = '';
    if (isEmptyRepoError(error)) {
      body.appendChild(buildEmptyRepoPlate(ctx));
      return;
    }
    body.appendChild(h('div', { class: 'form-hint', text: `Ошибка загрузки: ${error.message}` }));
    return;
  }
  loading.remove();

  if (!paths.length) {
    body.appendChild(buildEmptyRepoPlate(ctx));
    return;
  }

  const chat = getChatState();
  const tariff = await resolveTariff(getActiveKeyId(), chat ? chat.activeTariffId : 'econom');

  const listWrap = h('div', { class: 'view', style: 'overflow:auto;max-height:46vh;' });
  const checkedMap = new Map();

  const weightLine = h('div', { class: 'form-hint', style: 'margin-top:6px;', text: 'Выбрано: 0 файлов · 0 токенов · 0 ₽' });

  const updateWeightLine = () => {
    let tokens = 0;
    let cost = 0;
    for (const [, content] of checkedMap) {
      const weight = estimateFileWeight(content, tariff);
      tokens += weight.tokens;
      cost += weight.cost;
    }
    weightLine.textContent = `Выбрано: ${checkedMap.size} файл(ов) · ${formatTokens(tokens)} токенов · ${formatCost(cost)}`;
  };

  for (const path of paths) {
    const row = h('label', { class: 'toggle-row', style: 'padding:5px 2px;' });
    const checkbox = h('input', { type: 'checkbox', class: 'toggle-checkbox' });
    const nameSpan = h('span', { class: 'file-name', text: path });
    const weightSpan = h('span', { class: 'file-size', text: '' });

    checkbox.addEventListener('change', async () => {
      if (checkbox.checked) {
        try {
          const file = await ctx.client.getFile(path);
          if (!file) {
            toast(`Файл «${path}» не читается`, 'warning');
            checkbox.checked = false;
            return;
          }
          checkedMap.set(path, file.content);
          const weight = estimateFileWeight(file.content, tariff);
          weightSpan.textContent = `${formatTokens(weight.tokens)} · ${formatCost(weight.cost)}`;
        } catch (error) {
          toast(`Не удалось прочитать «${path}»: ${error.message}`, 'error');
          checkbox.checked = false;
        }
      } else {
        checkedMap.delete(path);
        weightSpan.textContent = '';
      }
      updateWeightLine();
    });

    row.appendChild(checkbox);
    row.appendChild(nameSpan);
    row.appendChild(weightSpan);
    listWrap.appendChild(row);
  }

  body.appendChild(listWrap);
  body.appendChild(weightLine);

  const actions = h('div', { class: 'paste-area-row', style: 'margin-top:8px;' });

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '🧺 Добавить в корзину контекста',
      onclick: async () => {
        if (!checkedMap.size) {
          toast('Выберите хотя бы один файл', 'warning');
          return;
        }
        const files = [...checkedMap.entries()].map(([path, content]) => ({ path, content }));
        await attachFilesFromRepo(files);
        modal.hidden = true;
        toast(`В корзину добавлено файлов: ${files.length}`, 'success');
        switchView('chat');
      }
    })
  );

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Отмена',
      onclick: () => { modal.hidden = true; }
    })
  );

  body.appendChild(actions);
  updateWeightLine();
}

/* =========================================================================
   6. Шторка «Память проекта 🧠»
   ========================================================================= */

const memoryState = {
  files: {},
  activeDoc: MEMORY_FILE_NAMES[0],
  editing: false
};

export async function openMemoryDrawer() {
  const modal = document.getElementById('modal-memory-drawer');
  if (!modal) return;
  modal.hidden = false;
  await loadMemoryFiles();
}

async function loadMemoryFiles() {
  const content = document.getElementById('memory-doc-content');
  if (!content) return;

  content.innerHTML = '';
  renderMemoryTabs();

  const ctx = await getActiveContext();
  if (ctx.reason) {
    showContextNotice(content, ctx);
    return;
  }

  content.appendChild(h('div', { class: 'form-hint', text: '⏳ Загружаем память проекта…' }));

  try {
    memoryState.files = await ctx.client.getMemoryFiles();
    memoryState.editing = false;
    renderMemoryDoc();
  } catch (error) {
    if (isEmptyRepoError(error)) {
      content.innerHTML = '';
      content.appendChild(
        h('div', { class: 'form-hint', text: 'Репозиторий пуст — память проекта ещё не создана.' })
      );
      content.appendChild(
        h('button', {
          type: 'button',
          class: 'btn btn-primary',
          text: '🧠 Инициализировать память',
          onclick: async () => {
            try {
              await ctx.client.commitEntries(
                Object.entries(CLEAN_PROJECT_FILES).map(([path, contentText]) => ({ path, content: contentText })),
                'MindForge: инициализация памяти проекта'
              );
              toast('Память инициализирована ✓', 'success');
              notifyCommit('init-memory');
              loadMemoryFiles();
            } catch (err) {
              toast(`Ошибка инициализации: ${err.message}`, 'error');
            }
          }
        })
      );
      return;
    }
    content.innerHTML = '';
    content.appendChild(
      h('div', { class: 'form-hint', text: `Не удалось загрузить память: ${error.message}` })
    );
  }
}

function renderMemoryTabs() {
  const tabs = document.getElementById('memory-doc-tabs');
  if (!tabs) return;
  tabs.querySelectorAll('.doc-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.getAttribute('data-doc') === memoryState.activeDoc);
  });
}

function renderMemoryDoc() {
  const content = document.getElementById('memory-doc-content');
  if (!content) return;
  content.innerHTML = '';

  const docName = memoryState.activeDoc;
  const text = memoryState.files[docName];

  const toolbar = h('div', { class: 'paste-area-row', style: 'margin-bottom:8px;' });

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-mini',
      text: memoryState.editing ? '👁 Просмотр' : '✏️ Редактировать',
      onclick: () => {
        memoryState.editing = !memoryState.editing;
        renderMemoryDoc();
      }
    })
  );

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-mini',
      text: '📋 Копировать',
      onclick: async () => {
        const ok = await copyToClipboard(text || '');
        toast(ok ? 'Скопировано' : 'Не удалось скопировать', ok ? 'success' : 'error');
      }
    })
  );

  content.appendChild(toolbar);

  if (memoryState.editing) {
    const textarea = h('textarea', {
      class: 'editor-fullscreen',
      style: 'min-height:50vh;border:1px solid var(--border-2);border-radius:12px;',
      spellcheck: 'false'
    });
    textarea.value = text || '';

    const saveRow = h('div', { class: 'paste-area-row', style: 'margin:8px 0;' });

    saveRow.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-primary',
        text: '💾 Сохранить и запушить',
        onclick: async () => {
          await saveMemoryDoc(docName, textarea.value);
        }
      })
    );

    saveRow.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-ghost',
        text: 'Отмена',
        onclick: () => {
          memoryState.editing = false;
          renderMemoryDoc();
        }
      })
    );

    content.appendChild(textarea);
    content.appendChild(saveRow);
    return;
  }

  const pre = h('pre', { class: 'doc-content', style: 'white-space:pre-wrap;padding:4px;' });
  pre.textContent = text || 'Файл отсутствует. Нажмите «✏️ Редактировать», чтобы создать его.';
  content.appendChild(pre);
}

async function saveMemoryDoc(docName, contentText) {
  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast('Нет доступа к GitHub', 'warning');
    return;
  }

  try {
    const existing = memoryState.files[docName];
    if (existing) {
      await createCheckpoint(ctx.project.id, [{ path: docName, content: existing }], `Перед правкой ${docName}`);
    }

    await ctx.client.commitEntries(
      [{ path: docName, content: contentText }],
      `MindForge: обновление памяти проекта ${docName}`
    );

    memoryState.files[docName] = contentText;
    memoryState.editing = false;
    renderMemoryDoc();
    notifyCommit('memory-save');
    toast(`${docName} сохранён и запушен ✓`, 'success');
  } catch (error) {
    toast(`Не удалось сохранить ${docName}: ${error.message}`, 'error');
  }
}

/** 🔄 Пересобрать карту: живое дерево + карта зависимостей в ARCHITECTURE.md. */
async function handleRebuildMap() {
  const ctx = await getActiveContext();
  const content = document.getElementById('memory-doc-content');
  if (ctx.reason) {
    toast('Нет доступа к GitHub', 'warning');
    return;
  }

  toast('🔄 Пересобираем живую карту проекта…', 'info', 3000);
  try {
    const result = await ctx.client.rebuildArchitectureMap();
    notifyCommit('rebuild-map');
    toast(`Карта пересобрана: ${result.graph.files.length} файлов, ${result.graph.edges.length} связей ✓`, 'success');
    await loadMemoryFiles();
  } catch (error) {
    toast(`Не удалось пересобрать карту: ${error.message}`, 'error', 6000);
    if (content) {
      content.innerHTML = '';
      content.appendChild(
        h('div', { class: 'form-hint', text: `Ошибка пересборки карты: ${error.message}` })
      );
    }
  }
}

/* =========================================================================
   7. «Книга проекта / Мастер-Архив (PROJECT_CODEX.md)»
   ========================================================================= */

const codexState = { text: '', generatedAt: null };

export async function openCodexModal() {
  const modal = document.getElementById('modal-codex');
  if (!modal) return;
  modal.hidden = false;

  if (codexState.text) {
    renderCodexContent();
    setCodexStatus(`PROJECT_CODEX.md · ${formatBytes(codexState.text.length)} · ${codexState.generatedAt}`);
  } else {
    setCodexStatus('Нажмите «⚙️ Собрать / обновить кодекс»');
  }
}

function setCodexStatus(text) {
  const status = document.getElementById('codex-status');
  if (status) status.textContent = text;
}

function formatBytes(length) {
  if (length < 1024) return `${length} Б`;
  if (length < 1024 * 1024) return `${(length / 1024).toFixed(1)} КБ`;
  return `${(length / (1024 * 1024)).toFixed(2)} МБ`;
}

async function generateCodex() {
  const ctx = await getActiveContext();
  const content = document.getElementById('codex-content');
  if (!content) return;

  if (ctx.reason) {
    content.innerHTML = '';
    showContextNotice(content, ctx);
    return;
  }

  setCodexStatus('⏳ Читаем все файлы репозитория и память проекта…');
  content.innerHTML = '';
  content.appendChild(h('div', { class: 'form-hint', text: 'Сборка мастер-архива может занять до минуты…' }));

  try {
    const codex = await ctx.client.buildProjectCodex(ctx.project, null);
    codexState.text = codex;
    codexState.generatedAt = new Date().toLocaleString('ru-RU');
    renderCodexContent();
    setCodexStatus(`PROJECT_CODEX.md · ${formatBytes(codex.length)} · готов`);
    toast('Мастер-архив собран ✓', 'success');
  } catch (error) {
    content.innerHTML = '';
    content.appendChild(h('div', { class: 'form-hint', text: `Ошибка сборки: ${error.message}` }));
    setCodexStatus('Ошибка сборки кодекса');
  }
}

function renderCodexContent() {
  const content = document.getElementById('codex-content');
  if (!content) return;
  content.innerHTML = '';
  const pre = h('pre', { class: 'doc-content', style: 'white-space:pre-wrap;padding:4px;' });
  pre.textContent = codexState.text;
  content.appendChild(pre);
}

async function ensureCodexText() {
  if (codexState.text) return codexState.text;
  await generateCodex();
  return codexState.text;
}

async function exportCodexToFile() {
  const text = await ensureCodexText();
  if (!text) {
    toast('Сначала соберите кодекс', 'warning');
    return;
  }

  const filename = 'PROJECT_CODEX.md';

  try {
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(text);
        await writable.close();
        toast('Мастер-архив сохранён в выбранный файл ✓', 'success');
        return;
      } catch (error) {
        if (error.name === 'AbortError') {
          toast('Экспорт отменён', 'info');
          return;
        }
      }
    }

    if (navigator.canShare) {
      try {
        const blob = new Blob([text], { type: 'text/markdown' });
        const file = new File([blob], filename, { type: 'text/markdown' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: 'PROJECT_CODEX.md',
            text: 'Мастер-архив проекта MindForge'
          });
          toast('Мастер-архив передан через «Поделиться» ✓', 'success');
          return;
        }
      } catch (error) {
        if (error.name === 'AbortError') {
          toast('Экспорт отменён', 'info');
          return;
        }
      }
    }

    const blob = new Blob([text], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('Файл PROJECT_CODEX.md скачан ✓', 'success');
  } catch (error) {
    toast(`Ошибка экспорта: ${error.message}`, 'error');
  }
}

/* ---------- Восстановление проекта из PROJECT_CODEX.md ---------- */

/** Парсер PROJECT_CODEX.md: Паспорт проекта + вшитые блоки кода. */
export function parseProjectCodex(text) {
  const source = String(text ?? '');
  const lines = source.split('\n');

  const passportRow = (label) => {
    const re = new RegExp(`\\|\\s*${label}\\s*\\|\\s*(.+?)\\s*\\|`);
    const match = re.exec(source);
    return match ? match[1].trim() : '';
  };

  const passport = {
    name: passportRow('Название'),
    repo: passportRow('Репозиторий'),
    branch: passportRow('Ветка'),
    platform: passportRow('Платформа'),
    stack: passportRow('Стек'),
    constraints: passportRow('Ограничения')
  };

  const files = {};
  const headerRe = /^###\s*📄\s*`([^`]+)`\s*$/;

  for (let i = 0; i < lines.length; i += 1) {
    const match = headerRe.exec(lines[i]);
    if (!match) continue;

    const path = match[1].trim().replace(/\\`/g, '`');

    let fenceLine = -1;
    for (let j = i + 1; j < Math.min(i + 6, lines.length); j += 1) {
      if (/^`{3,}/.test(lines[j])) {
        fenceLine = j;
        break;
      }
    }
    if (fenceLine === -1) continue;

    const fence = lines[fenceLine].match(/^(`{3,})/)[1];

    let endLine = -1;
    for (let j = fenceLine + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === fence) {
        endLine = j;
        break;
      }
    }
    if (endLine === -1) continue;

    files[path] = lines.slice(fenceLine + 1, endLine).join('\n');
    i = endLine;
  }

  return { passport, files };
}

async function restoreFromCodex(file) {
  let text;
  try {
    text = await file.text();
  } catch (error) {
    toast(`Не удалось прочитать файл: ${error.message}`, 'error');
    return;
  }

  if (!text.includes('PROJECT_CODEX.md')) {
    toast('Это не файл PROJECT_CODEX.md MindForge', 'error');
    return;
  }

  const parsed = parseProjectCodex(text);
  const fileCount = Object.keys(parsed.files).length;

  if (!fileCount) {
    toast('В архиве не найдено блоков исходного кода', 'error');
    return;
  }

  const activeKeyId = getActiveKeyId();
  if (!activeKeyId) {
    toast('Сначала настройте профиль ключа в «Умы и Ключи»', 'warning', 5000);
    return;
  }

  const repoParts = (parsed.passport.repo || '').split('/');
  const owner = (repoParts[0] || '').trim();
  const repo = (repoParts[1] || '').trim();

  try {
    const project = await saveProject({
      name: parsed.passport.name || 'Восстановленный проект',
      owner,
      repo,
      branch: parsed.passport.branch || 'main',
      keyId: activeKeyId,
      passport: {
        platform: parsed.passport.platform,
        stack: parsed.passport.stack,
        constraints: parsed.passport.constraints
      }
    });

    await setActiveProject(project.id);

    const confirmed = window.confirm(
      `✅ Проект «${project.name}» восстановлен в приложении.\n\nНайдено файлов: ${fileCount}.\n\n🚀 Развернуть все файлы проекта на GitHub одним атомарным коммитом?`
    );
    if (!confirmed) {
      switchView('chat');
      return;
    }

    const profile = await getKeyProfile(activeKeyId);
    if (!profile || !profile.githubToken) {
      toast('В профиле ключа нет GitHub-токена — добавьте его и повторите разворачивание', 'warning', 6000);
      return;
    }

    if (!owner || !repo) {
      toast('В архиве не указан репозиторий — укажите owner/repo в Паспорте на вкладке «Проекты»', 'warning', 6000);
      switchView('projects');
      return;
    }

    const client = createGitHubClient({
      token: profile.githubToken,
      owner,
      repo,
      branch: parsed.passport.branch || 'main'
    });

    const entries = Object.entries(parsed.files).map(([path, content]) => ({ path, content }));
    await client.commitEntries(entries, 'MindForge: разворачивание проекта из PROJECT_CODEX.md');

    notifyCommit('codex-restore');
    toast(`🚀 Проект развёрнут на GitHub: ${fileCount} файлов одним коммитом ✓`, 'success', 6000);
    switchView('chat');
  } catch (error) {
    toast(`Ошибка восстановления: ${error.message}`, 'error', 6000);
  }
}

/* =========================================================================
   8. Журнал чеков по запросам (последние 25)
   ========================================================================= */

export async function openReceiptsModal() {
  const chat = getChatState();
  const projectId = chat ? chat.activeProjectId : null;
  if (!projectId) {
    toast('Сначала выберите проект', 'warning');
    return;
  }

  const modal = ensureModal('modal-receipts', '🧾 Журнал чеков по запросам');
  const body = modal.querySelector('.modal-body');
  body.innerHTML = '';
  modal.hidden = false;

  body.appendChild(
    h('p', {
      class: 'form-hint',
      text: 'Последние 25 запросов проекта: время, роль, модель, вход/выход токенов и стоимость в выбранной валюте.'
    })
  );

  let receipts = [];
  try {
    receipts = await getProjectReceipts(projectId);
  } catch (error) {
    body.appendChild(h('div', { class: 'form-hint', text: `Ошибка загрузки чеков: ${error.message}` }));
    return;
  }

  if (!receipts.length) {
    body.appendChild(h('div', { class: 'form-hint', text: 'Чеков пока нет — они появляются после каждого запроса к ИИ.' }));
    return;
  }

  let totalCost = 0;
  for (const receipt of receipts) {
    totalCost += Number(receipt.cost) || 0;
  }

  const table = h('div', { class: 'file-card' });
  table.appendChild(
    h('div', {
      class: 'file-card-header',
      style: 'font-weight:600;',
      text: `Всего по чекам: ${formatCost(totalCost)} · запросов: ${receipts.length}`
    })
  );

  for (const receipt of receipts) {
    const row = h('div', {
      class: 'file-card-row',
      style: 'display:flex;gap:6px;padding:5px 10px;border-bottom:1px solid var(--border-1);font-size:12px;'
    });

    const time = String(receipt.createdAt || '').slice(11, 16) || '—';
    const inOut = `${formatTokens(receipt.tokensIn)}/${formatTokens(receipt.tokensOut)}`;
    const model = receipt.model ? String(receipt.model).slice(0, 20) : '—';

    row.appendChild(h('span', { class: 'file-size', text: time }));
    row.appendChild(h('span', { class: 'file-size', text: receipt.room }));
    row.appendChild(h('span', { class: 'file-name', text: model }));
    row.appendChild(h('span', { class: 'file-size', text: inOut }));
    row.appendChild(h('span', {
      class: 'syntax-state syntax-ok',
      text: receipt.costFormatted || formatCost(receipt.cost)
    }));

    table.appendChild(row);
  }

  body.appendChild(table);

  const actions = h('div', { class: 'paste-area-row', style: 'margin-top:8px;' });

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-mini',
      text: '📋 Скопировать таблицу',
      onclick: async () => {
        const rows = ['Время\tРоль\tМодель\tВход/Выход\tЦена'];
        for (const receipt of receipts) {
          rows.push(
            `${String(receipt.createdAt || '').slice(11, 16)}\t${receipt.room}\t${receipt.model || '—'}\t${formatTokens(receipt.tokensIn)}/${formatTokens(receipt.tokensOut)}\t${receipt.costFormatted || ''}`
          );
        }
        const ok = await copyToClipboard(rows.join('\n'));
        toast(ok ? 'Таблица скопирована' : 'Не удалось скопировать', ok ? 'success' : 'error');
      }
    })
  );

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-danger-soft btn-mini',
      text: '🗑 Очистить чеки',
      onclick: async () => {
        const confirmed = window.confirm('Очистить журнал чеков проекта?');
        if (!confirmed) return;
        await clearReceipts(projectId);
        toast('Журнал чеков очищен', 'info');
        openReceiptsModal();
      }
    })
  );

  body.appendChild(actions);
}

/* =========================================================================
   9. Вкладка «Проекты»: список + редактирование Паспорта на лету
   ========================================================================= */

export async function renderProjectsView() {
  const view = document.getElementById('view-projects');
  if (!view) return;

  view.innerHTML = '';

  const toolbar = h('div', { class: 'modal-toolbar' });
  toolbar.appendChild(h('span', { class: 'toolbar-status', text: 'Проекты MindForge' }));

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary btn-mini',
      text: '🚀 Новый проект',
      onclick: () => openGuide()
    })
  );

  toolbar.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-mini',
      text: '📥 Восстановить из PROJECT_CODEX.md',
      onclick: () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.md,text/markdown';
        input.addEventListener('change', () => {
          const file = input.files && input.files[0];
          if (file) restoreFromCodex(file);
        });
        input.click();
      }
    })
  );

  view.appendChild(toolbar);

  let projects = [];
  try {
    projects = await listProjects();
  } catch (error) {
    view.appendChild(h('div', { class: 'form-hint', text: `Ошибка загрузки проектов: ${error.message}` }));
    return;
  }

  const list = h('div', { class: 'view', style: 'overflow:auto;padding:8px;' });

  if (!projects.length) {
    const empty = h('div', { class: 'welcome-card' });
    empty.appendChild(h('div', { class: 'welcome-emoji', text: '🗂️' }));
    empty.appendChild(h('h2', { class: 'welcome-title', text: 'Проектов пока нет' }));
    empty.appendChild(
      h('p', {
        class: 'welcome-text',
        text: 'Создайте первый проект через Мастер-путеводитель — он проведёт от ключа до Паспорта проекта за 5 шагов.'
      })
    );
    list.appendChild(empty);
  } else {
    let keyProfiles = [];
    try {
      keyProfiles = await listKeyProfiles();
    } catch {
      keyProfiles = [];
    }

    const chat = getChatState();
    for (const project of projects) {
      list.appendChild(buildProjectCard(project, chat ? chat.activeProjectId : null, keyProfiles));
    }
  }

  view.appendChild(list);
}

function buildProjectCard(project, activeProjectId, keyProfiles) {
  const isActive = project.id === activeProjectId;

  const card = h('div', {
    class: 'file-card',
    style: isActive ? 'border-color:var(--accent);margin:8px 0;' : 'margin:8px 0;'
  });

  const header = h('div', { class: 'file-card-header' });
  header.appendChild(
    h('span', { class: 'file-name', text: project.name || 'Безымянный проект', style: 'font-weight:600;' })
  );
  header.appendChild(
    h('span', {
      class: `syntax-state ${isActive ? 'syntax-ok' : 'syntax-warn'}`,
      text: isActive ? '● активен' : '○'
    })
  );
  card.appendChild(header);

  card.appendChild(
    h('div', {
      class: 'form-hint',
      style: 'padding:4px 10px;',
      text: `${project.owner || '—'}/${project.repo || '—'} · ветка ${project.branch || 'main'} · ${(project.passport && project.passport.platform) || 'платформа не задана'}`
    })
  );

  const actions = h('div', { class: 'paste-area-row', style: 'padding:0 10px 8px;flex-wrap:wrap;' });

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary btn-mini',
      text: 'Открыть',
      onclick: async () => {
        await setActiveProject(project.id);
        switchView('chat');
        toast(`Проект «${project.name}» открыт`, 'success');
      }
    })
  );

  actions.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-mini',
      text: '✏️ Паспорт',
      onclick: () => {
        passportForm.hidden = !passportForm.hidden;
      }
    })
  );
  card.appendChild(actions);

  const passportForm = h('div', {
    class: 'paste-area',
    style: 'margin:0 10px 10px;',
    hidden: true
  });

  passportForm.appendChild(h('div', { class: 'paste-area-label', text: 'Паспорт проекта (редактируется на лету):' }));

  const platformInput = h('input', {
    type: 'text',
    value: (project.passport && project.passport.platform) || '',
    placeholder: 'Например: Android APK (Capacitor)',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });

  const stackInput = h('input', {
    type: 'text',
    value: (project.passport && project.passport.stack) || '',
    placeholder: 'Стек: HTML5, CSS3, Vanilla JS ES6+, Capacitor v6',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });

  const constraintsArea = h('textarea', {
    rows: 2,
    placeholder: 'Ключевые ограничения проекта',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);resize:vertical;'
  });
  constraintsArea.value = (project.passport && project.passport.constraints) || '';

  const branchInput = h('input', {
    type: 'text',
    value: project.branch || 'main',
    placeholder: 'main',
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });

  const keySelect = h('select', {
    style: 'width:100%;padding:8px;border-radius:8px;background:var(--surface-1);border:1px solid var(--border-2);color:var(--text-1);'
  });
  keySelect.appendChild(h('option', { value: '', text: '— ключ не привязан —' }));
  for (const profile of keyProfiles) {
    const opt = h('option', { value: profile.id, text: profile.name });
    if (profile.id === project.keyId) opt.selected = true;
    keySelect.appendChild(opt);
  }

  passportForm.appendChild(field('Платформа', platformInput));
  passportForm.appendChild(field('Стек', stackInput));
  passportForm.appendChild(field('Ключевые ограничения', constraintsArea));
  passportForm.appendChild(field('Ветка GitHub', branchInput));
  passportForm.appendChild(field('Привязка ключа (keyId)', keySelect, 'Токен и настройки шлюза берутся из выбранного профиля ключа.'));

  const saveRow = h('div', { class: 'paste-area-row' });

  saveRow.appendChild(
    h('button', {
      type: 'button',
      class: 'btn btn-primary btn-mini',
      text: '💾 Сохранить Паспорт',
      onclick: async () => {
        try {
          await updateProject(project.id, {
            passport: {
              platform: platformInput.value.trim(),
              stack: stackInput.value.trim(),
              constraints: constraintsArea.value.trim()
            },
            branch: branchInput.value.trim() || 'main',
            keyId: keySelect.value || null
          });
          toast('Паспорт проекта сохранён — умы учитывают новую платформу', 'success');
          passportForm.hidden = true;
          renderProjectsView();
        } catch (error) {
          toast(`Не удалось сохранить Паспорт: ${error.message}`, 'error');
        }
      }
    })
  );
  passportForm.appendChild(saveRow);

  card.appendChild(passportForm);
  return card;
}

/* =========================================================================
   10. Инициализация слушателей модальных окон
   ========================================================================= */

let modalsInitialized = false;

export function initModals() {
  if (modalsInitialized) return;
  modalsInitialized = true;

  // Шторка памяти
  const memoryClose = document.getElementById('btn-memory-close');
  if (memoryClose) {
    memoryClose.addEventListener('click', () => {
      const modal = document.getElementById('modal-memory-drawer');
      if (modal) modal.hidden = true;
    });
  }

  const memoryRefresh = document.getElementById('btn-memory-refresh');
  if (memoryRefresh) memoryRefresh.addEventListener('click', loadMemoryFiles);

  const rebuildMapBtn = document.getElementById('btn-rebuild-map');
  if (rebuildMapBtn) rebuildMapBtn.addEventListener('click', handleRebuildMap);

  const docTabs = document.getElementById('memory-doc-tabs');
  if (docTabs) {
    docTabs.addEventListener('click', (event) => {
      const button = event.target.closest('[data-doc]');
      if (!button) return;
      memoryState.activeDoc = button.getAttribute('data-doc');
      memoryState.editing = false;
      renderMemoryTabs();
      renderMemoryDoc();
    });
  }

  // Книга проекта
  const codexClose = document.getElementById('btn-codex-close');
  if (codexClose) {
    codexClose.addEventListener('click', () => {
      const modal = document.getElementById('modal-codex');
      if (modal) modal.hidden = true;
    });
  }

  const codexGenerate = document.getElementById('btn-codex-generate');
  if (codexGenerate) codexGenerate.addEventListener('click', generateCodex);

  const codexExport = document.getElementById('btn-codex-export');
  if (codexExport) codexExport.addEventListener('click', exportCodexToFile);

  const codexToolbar = document.querySelector('#modal-codex .modal-toolbar');
  if (codexToolbar) {
    codexToolbar.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-secondary btn-mini',
        text: '⬆ В репозиторий',
        onclick: async () => {
          const text = await ensureCodexText();
          if (!text) {
            toast('Сначала соберите кодекс', 'warning');
            return;
          }
          const ctx = await getActiveContext();
          if (ctx.reason) {
            toast('Нет доступа к GitHub', 'warning');
            return;
          }
          try {
            await ctx.client.commitEntries(
              [{ path: 'PROJECT_CODEX.md', content: text }],
              'MindForge: обновление мастер-архива PROJECT_CODEX.md'
            );
            notifyCommit('codex-commit');
            toast('PROJECT_CODEX.md запушен в репозиторий ✓', 'success');
          } catch (error) {
            toast(`Не удалось запушить кодекс: ${error.message}`, 'error');
          }
        }
      })
    );

    codexToolbar.appendChild(
      h('button', {
        type: 'button',
        class: 'btn btn-secondary btn-mini',
        text: '📥 Восстановить из файла',
        onclick: () => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.md,text/markdown';
          input.addEventListener('change', () => {
            const file = input.files && input.files[0];
            if (file) restoreFromCodex(file);
          });
          input.click();
        }
      })
    );
  }

  // «+ Файлы» в корзину контекста
  const attachBtn = document.getElementById('btn-attach-files');
  if (attachBtn) {
    attachBtn.addEventListener('click', openRepoFilesPicker);
  }

  // Журнал чеков: клик по счётчику расходов
  const expenseCounter = document.getElementById('expense-counter');
  if (expenseCounter) {
    expenseCounter.addEventListener('click', openReceiptsModal);
  }

  // Локальное превью: элементы управления
  bindPreviewControls();

  // Реакция на смену экрана
  window.addEventListener('mindforge:view-change', (event) => {
    const view = event.detail && event.detail.view;
    if (view === 'files') {
      refreshFilesView();
    } else if (view === 'projects') {
      renderProjectsView();
    }
  });
}
