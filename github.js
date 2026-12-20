/* =========================================================================
   github.js — модуль работы с GitHub REST API v3
   -------------------------------------------------------------------------
   • Безопасный Base64 для UTF-8/кириллицы (TextEncoder / TextDecoder).
   • Чтение файлов и веток со статусами 404 И 409 («Git Repository is empty»)
     без критических исключений.
   • Двухрежимный коммиттер: первый коммит в пустой репозиторий — через
     PUT /contents/{path}; коммиты из 2+ файлов — атомарно через Git Trees API.
   • ЖИВАЯ КАРТА ПРОЕКТА: scanProjectGraph извлекает экспорты/классы/функции/
     window.* и реальные связи (import from, <script src>, <link href>),
     validateImportsAndLinks выполняет pre-commit проверку связей и ищет
     «сирот» после рефакторинга, updateArchitectureGraph обновляет блок
     карты зависимостей в ARCHITECTURE.md без упоминания удалённых файлов.
   • Фоновый наблюдатель сборок GitHub Actions: экономичный поллинг
     каждые 12 секунд с паузой при сворачивании (visibilitychange).
   • Полный захват улик упавшей сборки и генератор PROJECT_CODEX.md.
   ========================================================================= */

import { universalFetch } from './net.js';

export const GITHUB_API_ROOT = 'https://api.github.com';
export const MEMORY_FILE_NAMES = Object.freeze(['ARCHITECTURE.md', 'DEVLOG.md', '.ai-rules.md']);
export const MAX_EVIDENCE_CHARS = 20000;
export const MAX_CODEX_FILE_BYTES = 400000;

/** Интервал проверки сборки GitHub Actions (12 секунд). */
export const BUILD_WATCH_INTERVAL_MS = 12000;

/** Маркеры блока живой карты зависимостей в ARCHITECTURE.md. */
export const GRAPH_BLOCK_START = '<!-- MF-GRAPH:START -->';
export const GRAPH_BLOCK_END = '<!-- MF-GRAPH:END -->';

/** Ошибка GitHub-модуля с HTTP-статусом и телом ответа. */
export class GitHubError extends Error {
  constructor(message, status = 0, details = null) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.details = details;
  }
}

/* =========================================================================
   1. Безопасный Base64 (UTF-8 / кириллица)
   ========================================================================= */

export function base64EncodeUtf8(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64DecodeUtf8(base64) {
  const binary = atob(String(base64 ?? ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/* =========================================================================
   2. Фильтрация файлов: только код и разметка
   ========================================================================= */

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue',
  '.css', '.html', '.htm', '.xml', '.svg',
  '.json', '.jsonc', '.map',
  '.md', '.markdown', '.txt', '.yml', '.yaml',
  '.py', '.sh', '.bash', '.sql', '.php', '.java', '.kt',
  '.gradle', '.properties', '.toml', '.ini', '.cfg', '.env',
  '.lock', '.gitignore'
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico',
  '.mp3', '.wav', '.ogg', '.m4a', '.flac',
  '.mp4', '.webm', '.avi', '.mov',
  '.ttf', '.woff', '.woff2', '.eot',
  '.zip', '.apk', '.jar', '.pdf', '.exe', '.dll', '.so'
]);

const IGNORED_SEGMENTS = new Set(['node_modules', '.git', '.gradle']);

export function isTextFilePath(path) {
  const p = String(path || '');
  const name = p.split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  if (dot === -1) {
    return /^(README|LICENSE|Dockerfile|Makefile|Procfile|CHANGELOG)$/i.test(name);
  }
  const ext = name.slice(dot).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) && !BINARY_EXTENSIONS.has(ext);
}

export function isIgnoredPath(path) {
  return String(path || '')
    .split('/')
    .some((segment) => IGNORED_SEGMENTS.has(segment));
}

export function filterCodePaths(paths) {
  return (paths || []).filter((path) => isTextFilePath(path) && !isIgnoredPath(path));
}

/* =========================================================================
   3. Дерево файлов и умный блок в ARCHITECTURE.md
   ========================================================================= */

export function buildTreeText(paths) {
  const sorted = [...(paths || [])].sort((a, b) => String(a).localeCompare(String(b), 'en'));
  const root = { children: new Map() };

  for (const path of sorted) {
    const parts = String(path).split('/');
    let node = root;
    for (const part of parts) {
      if (!node.children.has(part)) {
        node.children.set(part, { children: new Map() });
      }
      node = node.children.get(part);
    }
  }

  const lines = [];
  const render = (node, prefix) => {
    const entries = [...node.children.entries()].sort((a, b) => {
      const aDir = a[1].children.size > 0;
      const bDir = b[1].children.size > 0;
      if (aDir !== bDir) return aDir ? -1 : 1;
      return String(a[0]).localeCompare(String(b[0]), 'en');
    });
    for (const [name, child] of entries) {
      const isDir = child.children.size > 0;
      lines.push(`${prefix}${isDir ? '📁' : '📄'} ${name}${isDir ? '/' : ''}`);
      if (isDir) render(child, `${prefix}   `);
    }
  };
  render(root, '');
  return lines.join('\n');
}

export const TREE_BLOCK_START = '<!-- MF-TREE:START -->';
export const TREE_BLOCK_END = '<!-- MF-TREE:END -->';

/**
 * Умное обновление блока дерева файлов в ARCHITECTURE.md.
 * Заменяет только служебный блок между маркерами (или раздел «Дерево файлов»),
 * не затирая текстовые описания модулей.
 */
export function updateArchitectureTree(content, paths) {
  const source = String(content ?? '');
  const codePaths = filterCodePaths(paths);
  const treeText = buildTreeText(codePaths);
  const fence = '```';
  const block = [
    TREE_BLOCK_START,
    `${fence}text`,
    treeText || '(файлы проекта ещё не созданы)',
    fence,
    TREE_BLOCK_END
  ].join('\n');

  const startIndex = source.indexOf(TREE_BLOCK_START);
  if (startIndex !== -1) {
    const endIndex = source.indexOf(TREE_BLOCK_END, startIndex);
    if (endIndex !== -1) {
      return source.slice(0, startIndex) + block + source.slice(endIndex + TREE_BLOCK_END.length);
    }
    return source.slice(0, startIndex) + block;
  }

  const sectionRe = /^##\s*[^\n]*(дерево|структура файлов|файлы проекта)[^\n]*$/im;
  const sectionMatch = sectionRe.exec(source);
  if (sectionMatch) {
    const headerEnd = sectionMatch.index + sectionMatch[0].length;
    const nextSection = source.indexOf('\n## ', headerEnd);
    const tail = nextSection === -1 ? '' : source.slice(nextSection + 1);
    return `${source.slice(0, sectionMatch.index)}## 🌳 Дерево файлов\n\n${block}\n\n${tail}`;
  }

  const trimmed = source.replace(/\s+$/, '');
  return `${trimmed}${trimmed ? '\n\n' : ''}## 🌳 Дерево файлов\n\n${block}\n`;
}

/** Стартовый шаблон ARCHITECTURE.md для новых проектов. */
export function defaultArchitectureTemplate(projectName = '') {
  return [
    `# 🏗 ARCHITECTURE.md — ${projectName || 'Проект MindForge'}`,
    '',
    '> Память проекта: архитектура, структура файлов и описания модулей.',
    '> Дерево файлов и карта зависимостей обновляются автоматически.',
    '',
    '## 📌 Описание модулей',
    '',
    '(Описания добавляются Умами студии по мере развития проекта.)',
    ''
  ].join('\n');
}

/** Чистые файлы для полного сброса проекта. */
export const CLEAN_PROJECT_FILES = Object.freeze({
  'ARCHITECTURE.md': [
    '# 🏗 ARCHITECTURE.md — новый проект',
    '',
    '> Память проекта после полного сброса. Дерево файлов и карта зависимостей обновляются автоматически.',
    '',
    '## 📌 Описание модулей',
    '',
    '(Опишите модули проекта.)',
    ''
  ].join('\n'),
  'DEVLOG.md': [
    '# 📓 DEVLOG.md — журнал решений',
    '',
    '| Дата | Решение | Причина |',
    '| --- | --- | --- |',
    ''
  ].join('\n'),
  '.ai-rules.md': [
    '# 📏 .ai-rules.md — правила для ИИ',
    '',
    '1. Писать чистый, модульный код без объединения всего в один файл.',
    '2. Каждое изменение фиксировать в DEVLOG.md.',
    '3. Не хранить ключи и токены в коде репозитория.',
    ''
  ].join('\n')
});

/* =========================================================================
   4. Очистка и выделение логов сборки
   ========================================================================= */

/** Очистка текста лога от ANSI-кодов и бинарного мусора. */
export function cleanLogText(text) {
  if (!text) return '';
  let out = String(text);

  out = out.replace(/\u001b$$[0-9;?]*[ -/]*[@-~]/g, '');
  out = out.replace(/\u001b$$[^\u0007]*\u0007/g, '');
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  out = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return out;
}

/**
 * Последние maxChars символов реального вывода консоли ВОКРУГ ошибки.
 */
export function extractErrorWindow(text, maxChars = MAX_EVIDENCE_CHARS) {
  const cleaned = cleanLogText(text);
  if (cleaned.length <= maxChars) return cleaned;

  const tailStart = cleaned.length - maxChars;

  const markers = ['##[error]', 'Error:', 'ERROR', 'FAILED', 'Exception', 'fatal:'];
  let markerIndex = -1;
  for (const marker of markers) {
    const index = cleaned.lastIndexOf(marker);
    if (index > markerIndex) markerIndex = index;
  }

  if (markerIndex >= 0 && markerIndex < tailStart) {
    return cleaned.slice(markerIndex, markerIndex + maxChars);
  }
  return cleaned.slice(tailStart);
}

/* =========================================================================
   5. Распаковка ZIP (логи GitHub Actions) в браузере
   ========================================================================= */

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream недоступен — обновите Android System WebView');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function findEndOfCentralDirectory(bytes) {
  if (bytes.length < 22) return -1;
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Распаковка ZIP-архива (например, логи упавшего run из GitHub Actions).
 * Возвращает массив { name, text, size }.
 */
export async function unpackZipEntries(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);

  const eocdOffset = findEndOfCentralDirectory(bytes);
  if (eocdOffset === -1) {
    throw new Error('ZIP-архив повреждён: не найден End of Central Directory');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  const central = [];
  let offset = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) break;

    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);

    const name = new TextDecoder('utf-8').decode(
      bytes.subarray(offset + 46, offset + 46 + nameLength)
    );

    central.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }

  const results = [];
  for (const entry of central) {
    if (entry.name.endsWith('/')) continue;
    if (entry.compressedSize === 0 && entry.uncompressedSize === 0) continue;

    const local = entry.localHeaderOffset;
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) continue;

    const nameLength = view.getUint16(local + 26, true);
    const extraLength = view.getUint16(local + 28, true);
    const dataStart = local + 30 + nameLength + extraLength;
    const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);

    let data;
    if (entry.method === 0) {
      data = compressed;
    } else if (entry.method === 8) {
      data = await inflateRaw(compressed);
    } else {
      continue;
    }

    const text = new TextDecoder('utf-8', { fatal: false }).decode(data);
    results.push({ name: entry.name, text, size: data.length });
  }

  return results;
}

/* =========================================================================
   6. Форматирование улик для Доктора
   ========================================================================= */

export function formatFailureEvidence(evidence) {
  if (!evidence) return '⚠️ Улики не собраны.';
  if (!evidence.ok) {
    return `⚠️ Не удалось собрать улики: ${evidence.reason || 'неизвестная причина'}`;
  }

  const lines = [];
  lines.push('# 🔍 Полные улики упавшей сборки');
  lines.push('');
  lines.push(`**Репозиторий:** ${evidence.repo} (ветка ${evidence.branch})`);
  lines.push(`**Собрано:** ${evidence.generatedAt}`);

  if (evidence.run) {
    lines.push('');
    lines.push(`**Запуск:** ${evidence.run.name} — ${evidence.run.conclusion || evidence.run.status}`);
    if (evidence.run.displayTitle) lines.push(`**Заголовок:** ${evidence.run.displayTitle}`);
    if (evidence.run.htmlUrl) lines.push(`**Ссылка:** ${evidence.run.htmlUrl}`);
  }

  if (evidence.notes && evidence.notes.length) {
    lines.push('');
    for (const note of evidence.notes) lines.push(`> ℹ️ ${note}`);
  }

  for (const job of evidence.failedJobs) {
    lines.push('');
    lines.push(`## ❌ Job: ${job.name} (${job.conclusion || 'failed'})`);
    if (job.failedSteps && job.failedSteps.length) {
      lines.push('');
      lines.push('**Упавшие шаги:**');
      for (const step of job.failedSteps) {
        lines.push(`- Шаг ${step.number}: ${step.name} (${step.conclusion})`);
      }
    }
    if (job.annotations && job.annotations.length) {
      lines.push('');
      lines.push('**Аннотации ошибок:**');
      for (const ann of job.annotations) {
        const where = ann.path
          ? `${ann.path}${ann.startLine ? `:${ann.startLine}` : ''}`
          : '(без файла)';
        lines.push(`- [${ann.level || 'failure'}] ${where}: ${ann.message || ann.title || ''}`);
      }
    }
    const log = evidence.logs && evidence.logs[job.name];
    if (log) {
      lines.push('');
      lines.push('**Последние строки консоли (очищены):**');
      lines.push('```text');
      lines.push(log);
      lines.push('```');
    }
  }

  if (evidence.workflowFiles && Object.keys(evidence.workflowFiles).length) {
    lines.push('');
    lines.push('## ⚙️ Файлы workflows');
    for (const [path, content] of Object.entries(evidence.workflowFiles)) {
      lines.push('');
      lines.push(`### ${path}`);
      lines.push('```yaml');
      lines.push(content);
      lines.push('```');
    }
  }

  if (evidence.packageJson) {
    lines.push('');
    lines.push('## 📦 package.json');
    lines.push('```json');
    lines.push(evidence.packageJson);
    lines.push('```');
  }

  return lines.join('\n');
}

/* =========================================================================
   7. Композитор «Книги проекта» — PROJECT_CODEX.md
   ========================================================================= */

const LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', jsx: 'javascript', vue: 'xml',
  json: 'json', jsonc: 'json',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml',
  css: 'css', md: 'markdown', markdown: 'markdown',
  yml: 'yaml', yaml: 'yaml', txt: 'text',
  py: 'python', sh: 'bash', bash: 'bash', sql: 'sql'
};

function langForPath(path) {
  const match = String(path || '').match(/\.([A-Za-z0-9]+)$/);
  const ext = match ? match[1].toLowerCase() : '';
  return LANG_BY_EXT[ext] || '';
}

function pickFence(content) {
  const runs = String(content ?? '').match(/`{3,}/g) || [];
  let maxRun = 0;
  for (const run of runs) {
    maxRun = Math.max(maxRun, run.length);
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function mdCell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Чистый композитор PROJECT_CODEX.md: Паспорт проекта, полная карта файлов,
 * решения из DEVLOG.md, правила, весь исходный код и инструкция воссоздания.
 */
export function composeProjectCodex({
  project = null,
  paths = [],
  files = {},
  memory = {},
  skipped = [],
  generatedAt = new Date().toISOString()
} = {}) {
  const passport = (project && project.passport) || {};
  const projectName = (project && project.name) || 'Безымянный проект';
  const repoLine = project ? `${project.owner || '?'}/${project.repo || '?'}` : '—';
  const branchLine = (project && project.branch) || 'main';
  const codePaths = filterCodePaths(paths);
  const tree = buildTreeText(codePaths);

  const sections = [];

  sections.push(`# 📚 PROJECT_CODEX.md — Мастер-архив проекта «${projectName}»`);
  sections.push('');
  sections.push(`> **Сформирован:** ${generatedAt}`);
  sections.push('> **Назначение:** полностью самодостаточная книга проекта — паспорт, карта файлов, решения, правила и весь исходный код. По ней проект можно воссоздать с нуля после переустановки MindForge или потери репозитория.');
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push('## 1. 🧾 Паспорт проекта');
  sections.push('');
  sections.push('| Параметр | Значение |');
  sections.push('| --- | --- |');
  sections.push(`| Название | ${mdCell(projectName)} |`);
  sections.push(`| Репозиторий | ${mdCell(repoLine)} |`);
  sections.push(`| Ветка | ${mdCell(branchLine)} |`);
  sections.push(`| Платформа | ${mdCell(passport.platform)} |`);
  sections.push(`| Стек | ${mdCell(passport.stack)} |`);
  sections.push(`| Ограничения | ${mdCell(passport.constraints)} |`);
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push('## 2. 🗺 Карта файлов проекта');
  sections.push('');
  sections.push('```text');
  sections.push(tree || '(файлы проекта ещё не созданы)');
  sections.push('```');
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push('## 3. 📓 Принятые решения — DEVLOG.md');
  sections.push('');
  sections.push(String(memory['DEVLOG.md'] || '_DEVLOG.md ещё не создан._'));
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push('## 4. 📏 Правила для ИИ — .ai-rules.md');
  sections.push('');
  sections.push(String(memory['.ai-rules.md'] || '_.ai-rules.md ещё не создан._'));
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push('## 5. 🏗 Архитектура — ARCHITECTURE.md');
  sections.push('');
  sections.push(String(memory['ARCHITECTURE.md'] || '_ARCHITECTURE.md ещё не создан._'));
  sections.push('');
  sections.push('---');
  sections.push('');
  sections.push('## 6. 💻 Полный исходный код модулей');
  sections.push('');

  const sortedPaths = Object.keys(files).sort((a, b) => a.localeCompare(b, 'en'));
  if (!sortedPaths.length) {
    sections.push('_Исходные файлы не найдены._');
  }
  for (const path of sortedPaths) {
    const content = String(files[path] ?? '');
    const fence = pickFence(content);
    sections.push(`### 📄 \`${String(path).replace(/`/g, '\\`')}\``);
    sections.push('');
    sections.push(`${fence}${langForPath(path)}`);
    sections.push(content);
    sections.push(fence);
    sections.push('');
  }

  if (skipped.length) {
    sections.push('> ⚠️ Пропущены файлы: ' + skipped.map((s) => `${s.path} (${s.reason})`).join(', '));
  }

  sections.push('---');
  sections.push('');
  sections.push('## 7. 🔄 Инструкция по воссозданию проекта с нуля');
  sections.push('');
  sections.push('Эта книга полностью самодостаточна. Чтобы воссоздать проект после переустановки MindForge или на новом устройстве:');
  sections.push('');
  sections.push('1. Установите MindForge и откройте раздел «Проекты» → создайте новый проект с именем из раздела 1.');
  sections.push('2. Заполните Паспорт проекта (платформа, стек, ограничения) точно по разделу 1.');
  sections.push('3. В разделе «Умы и Ключи» подключите профиль ключа с GitHub-токеном, имеющим право записи в репозиторий.');
  sections.push('4. Создайте репозиторий `owner/repo` (или используйте существующий) и укажите его в профиле проекта.');
  sections.push('5. Воссоздайте каждый файл из раздела 6 в точности как приведено — используйте экран «Файлы» или коммит через Техника.');
  sections.push('6. Верните память проекта: содержимое ARCHITECTURE.md, DEVLOG.md и .ai-rules.md из разделов 3–5.');
  sections.push('7. Проверьте сборку: для Android APK откройте вкладку Actions — workflow соберёт приложение автоматически.');
  sections.push('');
  sections.push('> После воссоздания проверьте дерево файлов по разделу 2 — оно должно совпадать с текущим состоянием проекта.');
  sections.push('');

  return sections.join('\n');
}

/* =========================================================================
   8. Живая карта проекта: сканер кода и связи
   -------------------------------------------------------------------------
   scanProjectGraph(filesMap) пробегает по всем актуальным .html и .js файлам
   репозитория (строго исключая удалённые — их просто нет в filesMap),
   извлекает реальные экспорты/классы/функции/window.* и реальные связи.
   ========================================================================= */

/** Разрешение спецификатора модуля относительно файла-импортёра. */
export function resolveModuleSpecifier(fromPath, specifier) {
  const spec = String(specifier || '').trim();
  if (!spec) return null;

  // Внешние и служебные ресурсы — не наши зависимости
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return null; // http:, data:, blob:
  if (spec.startsWith('//')) return null;

  const clean = spec.split('?')[0].split('#')[0];
  if (!clean) return null;

  // Абсолютный путь от корня репозитория
  if (clean.startsWith('/')) {
    return clean.replace(/^\/+/, '') || null;
  }

  // Bare-спецификатор (npm-пакет) — вне области vanilla-проекта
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

function extractMatches(content, regex, limit = 40) {
  const results = [];
  let match;
  const re = new RegExp(regex.source, regex.flags);
  while ((match = re.exec(content))) {
    const value = (match[1] || '').trim();
    if (value && !results.includes(value)) {
      results.push(value);
      if (results.length >= limit) break;
    }
  }
  return results;
}

/**
 * Локальный сканер кода: строит живую карту проекта.
 * filesMap: { path: content } — только актуальные файлы (удалённые отсутствуют).
 * Возвращает { files, edges, generatedAt }.
 */
export function scanProjectGraph(filesMap) {
  const map = filesMap && typeof filesMap === 'object' ? filesMap : {};
  const paths = Object.keys(map).filter(
    (path) => /\.(?:html?|js|mjs)$/i.test(path) && !isIgnoredPath(path)
  );

  const files = [];
  const edges = [];
  const edgeKeys = new Set();

  const addEdge = (from, to, kind) => {
    if (!to) return;
    const key = `${from}|${to}|${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, kind });
  };

  for (const path of paths) {
    const content = String(map[path] ?? '');

    const info = {
      path,
      lines: content.split('\n').length,
      exports: [],
      classes: [],
      functions: [],
      windowGlobals: [],
      imports: [],
      scriptSrcs: [],
      linkHrefs: []
    };

    // Экспорты: export function/class/const, export { ... }, export default
    for (const name of extractMatches(content, /export\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) {
      if (!info.exports.includes(name)) info.exports.push(name);
    }
    for (const name of extractMatches(content, /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
      if (!info.exports.includes(name)) info.exports.push(name);
    }

    const listRe = /export\s*\{([^}]*)\}/g;
    let listMatch;
    while ((listMatch = listRe.exec(content))) {
      for (const part of listMatch[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop().trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name) && !info.exports.includes(name)) {
          info.exports.push(name);
        }
      }
    }

    // Классы и функции (включая нестатические объявления)
    info.classes = extractMatches(content, /(?:^|[^\w$.])class\s+([A-Za-z_$][\w$]*)/g);
    info.functions = extractMatches(
      content,
      /(?:^|[^\w$.])(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g
    );

    // window.* — глобальные точки входа (ванильные скрипты без модулей)
    info.windowGlobals = extractMatches(content, /window\.([A-Za-z_$][\w$]*)\s*=/g, 20);

    // Импорты: статические и динамические
    info.imports = [
      ...extractMatches(content, /import\s+(?:[\w*{},\s$]+?\s+from\s+)?["']([^"']+)["']/g),
      ...extractMatches(content, /\bimport\s*$\s*["']([^"']+)["']\s*$/g)
    ];
    info.imports = [...new Set(info.imports)];

    // Связи HTML: <script src> и <link href>
    info.scriptSrcs = extractMatches(
      content,
      /<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi
    );
    info.linkHrefs = extractMatches(
      content,
      /<link[^>]*\bhref\s*=\s*["']([^"']+)["']/gi
    );

    files.push(info);

    // Рёбра графа
    for (const spec of info.imports) {
      const target = resolveModuleSpecifier(path, spec);
      if (target) addEdge(path, target, 'import');
    }
    for (const spec of info.scriptSrcs) {
      const target = resolveModuleSpecifier(path, spec);
      if (target) addEdge(path, target, 'script');
    }
    for (const spec of info.linkHrefs) {
      const target = resolveModuleSpecifier(path, spec);
      if (target) addEdge(path, target, 'style');
    }
  }

  files.sort((a, b) => String(a.path).localeCompare(String(b.path), 'en'));

  return {
    files,
    edges,
    generatedAt: new Date().toISOString()
  };
}

/** Текстовое представление карты зависимостей для ARCHITECTURE.md. */
export function formatGraphSection(graph) {
  const files = (graph && graph.files) || [];
  const edges = (graph && graph.edges) || [];

  const bySource = new Map();
  for (const edge of edges) {
    if (!bySource.has(edge.from)) bySource.set(edge.from, []);
    bySource.get(edge.from).push(edge);
  }

  const lines = [];
  lines.push('```text');
  for (const file of files) {
    lines.push(`📄 ${file.path} (${file.lines} стр.)`);
    if (file.exports.length) {
      const shown = file.exports.slice(0, 12).join(', ');
      lines.push(`   экспорт: ${shown}${file.exports.length > 12 ? ' …' : ''}`);
    }
    if (file.classes.length) {
      lines.push(`   классы: ${file.classes.join(', ')}`);
    }
    if (file.windowGlobals.length) {
      lines.push(`   window: ${file.windowGlobals.join(', ')}`);
    }
    const outs = bySource.get(file.path) || [];
    if (outs.length) {
      lines.push(`   связи → ${outs.map((edge) => `${edge.to} [${edge.kind}]`).join(', ')}`);
    }
    lines.push('');
  }
  if (!files.length) {
    lines.push('(файлы кода не найдены)');
  }
  lines.push('```');
  lines.push(`_Сгенерировано автоматически: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} — только актуальные файлы._`);
  return lines.join('\n');
}

/**
 * Обновление блока живой карты зависимостей в ARCHITECTURE.md.
 * Заменяется только служебный блок между маркерами MF-GRAPH —
 * текстовые описания модулей не затрагиваются.
 */
export function updateArchitectureGraph(content, graph) {
  const source = String(content ?? '');
  const block = [GRAPH_BLOCK_START, formatGraphSection(graph), GRAPH_BLOCK_END].join('\n');

  const startIndex = source.indexOf(GRAPH_BLOCK_START);
  if (startIndex !== -1) {
    const endIndex = source.indexOf(GRAPH_BLOCK_END, startIndex);
    if (endIndex !== -1) {
      return source.slice(0, startIndex) + block + source.slice(endIndex + GRAPH_BLOCK_END.length);
    }
    return source.slice(0, startIndex) + block;
  }

  const treeStart = source.indexOf(TREE_BLOCK_START);
  if (treeStart !== -1) {
    const heading = '## 🕸 Карта зависимостей\n\n';
    return `${source.slice(0, treeStart)}${heading}${block}\n\n${source.slice(treeStart)}`;
  }

  const trimmed = source.replace(/\s+$/, '');
  return `${trimmed}${trimmed ? '\n\n' : ''}## 🕸 Карта зависимостей\n\n${block}\n`;
}

/**
 * Pre-commit Проверка связей: перед пушем в GitHub убеждается, что все
 * импорты и <script src="..."> ведут на реально существующие файлы
 * (в репозитории после коммита), и предупреждает о «сиротах» — старых
 * файлах, на которые после рефакторинга никто не ссылается.
 *
 * upcomingFiles: [{ path, content }] или { path: content }; content === null
 * означает удаление файла.
 * repoPaths: текущие пути репозитория (до коммита).
 * options.repoFilesMap: { path: content } текущих .html/.js — для полного
 * анализа сирот (если не передана, сироты не вычисляются).
 */
export function validateImportsAndLinks(upcomingFiles, repoPaths = [], options = {}) {
  const entries = [];
  const pushEntry = (path, content) => {
    if (path) entries.push({ path: String(path), content });
  };

  if (Array.isArray(upcomingFiles)) {
    for (const file of upcomingFiles) {
      if (file && file.path) pushEntry(file.path, file.content);
    }
  } else if (upcomingFiles && typeof upcomingFiles === 'object') {
    for (const [path, content] of Object.entries(upcomingFiles)) {
      pushEntry(path, content);
    }
  }

  const deletions = new Set(
    entries.filter((entry) => entry.content === null).map((entry) => entry.path)
  );
  const written = entries.filter(
    (entry) => entry.content !== null && typeof entry.content === 'string'
  );

  // Множество путей, существующих ПОСЛЕ коммита
  const afterCommit = new Set();
  for (const path of repoPaths || []) {
    if (!deletions.has(path)) afterCommit.add(path);
  }
  for (const entry of written) afterCommit.add(entry.path);

  // Карта содержимого для сканирования: новые файлы + текущие .html/.js
  const scanMap = {};
  for (const entry of written) scanMap[entry.path] = entry.content;

  const repoFilesMap =
    options.repoFilesMap && typeof options.repoFilesMap === 'object'
      ? options.repoFilesMap
      : null;
  if (repoFilesMap) {
    for (const [path, content] of Object.entries(repoFilesMap)) {
      if (!deletions.has(path) && !(path in scanMap) && typeof content === 'string') {
        scanMap[path] = content;
      }
    }
  }

  const graph = scanProjectGraph(scanMap);

  // 1. Оборванные связи: цель импорта/script/link не существует после коммита
  const broken = [];
  for (const edge of graph.edges) {
    if (!afterCommit.has(edge.to)) {
      broken.push({ file: edge.from, target: edge.to, kind: edge.kind });
    }
  }

  // 2. Сироты: существующие .js, на которые никто не ссылается.
  //    Вычисляются только при наличии полной карты репозитория.
  const referenced = new Set(graph.edges.map((edge) => edge.to));
  const entryScriptNames = new Set(['sw.js', 'service-worker.js', 'serviceWorker.js']);
  const orphans = [];

  if (repoFilesMap) {
    for (const path of afterCommit) {
      if (!/\.m?js$/i.test(path)) continue;
      if (entryScriptNames.has(path.split('/').pop())) continue;
      if (referenced.has(path)) continue;
      if (written.some((entry) => entry.path === path)) continue;
      orphans.push(path);
    }
  }

  return {
    ok: broken.length === 0,
    broken,
    orphans,
    checkedCount: graph.files.length,
    orphanDetection: Boolean(repoFilesMap)
  };
}

/* =========================================================================
   9. Фоновый наблюдатель сборок GitHub Actions
   -------------------------------------------------------------------------
   Экономичный поллинг каждые 12 секунд; ставится на паузу при сворачивании
   приложения (visibilitychange) и проверяет сразу при возврате.
   ========================================================================= */

export function createBuildWatcher(client, options = {}) {
  const intervalMs =
    Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) > 0
      ? Number(options.intervalMs)
      : BUILD_WATCH_INTERVAL_MS;

  const branch = options.branch || (client && client.branch) || 'main';

  let timer = null;
  let active = false;
  let lastKey = null;

  const safeCall = (fn, ...args) => {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (error) {
      console.error('[MindForge github] ошибка колбэка наблюдателя', error);
    }
  };

  async function fetchLatestRun() {
    const runs = await client.listWorkflowRuns({ perPage: 1, branch });
    return (runs && runs[0]) || null;
  }

  function emit(run) {
    if (run.status === 'completed') {
      if (run.conclusion === 'success') {
        safeCall(options.onSuccess, run);
      } else if (run.conclusion === 'failure' || run.conclusion === 'cancelled') {
        safeCall(options.onFailure, run);
      } else {
        safeCall(options.onProgress, run);
      }
    } else {
      safeCall(options.onProgress, run);
    }
  }

  /** Одноразовая проверка статуса последнего запуска (без ожидания интервала). */
  async function checkNow() {
    let run = null;
    try {
      run = await fetchLatestRun();
    } catch (error) {
      safeCall(options.onError, error);
      return null;
    }

    if (!run) return null;

    const key = `${run.id}:${run.status}:${run.conclusion || ''}`;
    if (key !== lastKey) {
      lastKey = key;
      emit(run);
    }
    return run;
  }

  function pause() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function resume(immediate = false) {
    if (!active) return;
    if (!timer) {
      timer = setInterval(() => {
        checkNow().catch(() => {});
      }, intervalMs);
    }
    if (immediate) {
      checkNow().catch(() => {});
    }
  }

  function handleVisibility() {
    if (typeof document === 'undefined') return;
    if (document.hidden) {
      pause();
    } else {
      resume(true);
    }
  }

  function start() {
    if (active) return;
    active = true;
    resume(true);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
  }

  function stop() {
    active = false;
    pause();
    lastKey = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  }

  return { start, stop, pause, resume, checkNow };
}

/* =========================================================================
   10. GitHub-клиент
   ========================================================================= */

function normalizeEntryPath(path) {
  const normalized = String(path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized) {
    throw new GitHubError('Передан пустой путь файла');
  }
  if (normalized.split('/').includes('..')) {
    throw new GitHubError(`Недопустимый путь файла: ${path}`);
  }
  return normalized;
}

function encodePath(path) {
  return String(path)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function isEmptyRepoResponse(response) {
  if (!response) return false;
  if (response.status === 409) return true;
  if (response.status === 404) {
    const message = response.data && response.data.message;
    return /repository is empty/i.test(String(message || ''));
  }
  return false;
}

/**
 * Создание GitHub-клиента для конкретного репозитория.
 * config: { token, owner, repo, branch = 'main' }
 */
export function createGitHubClient(config = {}) {
  const token = String(config.token || config.githubToken || '').trim();
  const owner = String(config.owner || '').trim();
  const repo = String(config.repo || '').trim();
  const branch = String(config.branch || 'main').trim() || 'main';

  if (!owner || !repo) {
    throw new GitHubError('Для GitHub-клиента обязательны owner и repo');
  }

  /* ---------- Базовый запрос ---------- */
  async function request(path, options = {}) {
    const url = path.startsWith('http') ? path : `${GITHUB_API_ROOT}${path}`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    };
    const response = await universalFetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
      query: options.query,
      responseType: options.responseType || 'json',
      timeout: options.timeout || 180000,
      retries: options.retries
    });
    return {
      ok: Boolean(response.ok),
      status: response.status,
      data: response.data,
      headers: response.headers
    };
  }

  /* ---------- Чтение коммитов и веток ---------- */

  async function getCommitSha(ref) {
    const resp = await request(`/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`);
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(
        `Не удалось получить коммит «${ref}»: HTTP ${resp.status}`,
        resp.status,
        resp.data
      );
    }
    const data = resp.data || {};
    return data.sha || (data.commit && data.commit.sha) || null;
  }

  async function getHeadSha() {
    return getCommitSha(branch);
  }

  /** Голова текущей ветки (null при 404 или пустом репозитории). */
  async function tryHead() {
    const sha = await getHeadSha();
    return sha ? { sha, branch } : null;
  }

  /* ---------- Чтение файлов ---------- */

  async function getFile(path, ref = null) {
    const resp = await request(`/repos/${owner}/${repo}/contents/${encodePath(path)}`, {
      query: { ref: ref || branch }
    });
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(
        `Не удалось прочитать «${path}»: HTTP ${resp.status}`,
        resp.status,
        resp.data
      );
    }
    const data = resp.data;
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    return {
      path,
      content: base64DecodeUtf8(data.content || ''),
      sha: data.sha || null,
      size: Number(data.size) || 0
    };
  }

  async function getFileSha(path) {
    const resp = await request(`/repos/${owner}/${repo}/contents/${encodePath(path)}`, {
      query: { ref: branch }
    });
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(
        `Не удалось получить sha файла «${path}»: HTTP ${resp.status}`,
        resp.status,
        resp.data
      );
    }
    const data = resp.data;
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    return data.sha || null;
  }

  /** Содержимое трёх файлов памяти проекта (отсутствующие — null). */
  async function getMemoryFiles() {
    const result = {};
    await Promise.all(
      MEMORY_FILE_NAMES.map(async (name) => {
        try {
          const file = await getFile(name);
          result[name] = file ? file.content : null;
        } catch {
          result[name] = null;
        }
      })
    );
    return result;
  }

  async function getBlobContent(sha) {
    const resp = await request(`/repos/${owner}/${repo}/git/blobs/${sha}`);
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(`Не удалось получить blob ${sha}: HTTP ${resp.status}`, resp.status, resp.data);
    }
    const data = resp.data || {};
    if (data.encoding !== 'base64') return data.content || '';
    return base64DecodeUtf8(data.content || '');
  }

  /** Список всех путей файлов в ветке ([] при 404/409 — пустой репозиторий). */
  async function listAllPaths() {
    const headSha = await getHeadSha();
    if (!headSha) return [];

    const commitResp = await request(`/repos/${owner}/${repo}/git/commits/${headSha}`);
    if (isEmptyRepoResponse(commitResp) || !commitResp.ok || !commitResp.data || !commitResp.data.tree) {
      return [];
    }

    const tree = await getTree(commitResp.data.tree.sha);
    if (!tree || !Array.isArray(tree.tree)) return [];
    return tree.tree.filter((item) => item.type === 'blob').map((item) => item.path);
  }

  /** Дерево целиком (null при 404/409). */
  async function getTree(sha, options = {}) {
    const query = options.recursive === false ? undefined : { recursive: '1' };
    const resp = await request(`/repos/${owner}/${repo}/git/trees/${sha}`, { query });
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(`Не удалось получить дерево ${sha}: HTTP ${resp.status}`, resp.status, resp.data);
    }
    return resp.data;
  }

  /* ---------- Честная проверка доступа ---------- */

  async function checkAccess() {
    const result = {
      ok: false,
      canPush: false,
      tokenValid: null,
      isEmpty: false,
      branchExists: false,
      defaultBranch: null,
      repo: null,
      reason: ''
    };

    const repoResp = await request(`/repos/${owner}/${repo}`);
    if (repoResp.status === 404) {
      result.reason = 'Репозиторий не найден: проверьте owner/repo и токен (HTTP 404)';
      return result;
    }
    if (!repoResp.ok) {
      result.reason = `GitHub API ответил HTTP ${repoResp.status} на запрос репозитория`;
      return result;
    }

    const data = repoResp.data || {};
    result.repo = {
      name: data.full_name || `${owner}/${repo}`,
      isPrivate: Boolean(data.private),
      defaultBranch: data.default_branch || 'main',
      size: Number(data.size) || 0
    };
    result.defaultBranch = data.default_branch || 'main';
    result.canPush = Boolean(data.permissions && data.permissions.push);

    try {
      const userResp = await request('/user');
      result.tokenValid = Boolean(userResp.ok);
    } catch {
      result.tokenValid = false;
    }

    const headSha = await getCommitSha(branch);
    result.branchExists = Boolean(headSha);

    if (!result.branchExists) {
      const branchesResp = await request(`/repos/${owner}/${repo}/branches`);
      if (branchesResp.ok) {
        result.isEmpty = Array.isArray(branchesResp.data) && branchesResp.data.length === 0;
      } else if (branchesResp.status === 409) {
        result.isEmpty = true;
      } else {
        result.isEmpty = Number(data.size || 0) === 0;
      }
    }

    if (result.isEmpty) {
      result.ok = result.canPush || result.tokenValid === true;
      result.reason = result.ok
        ? 'Пустой репозиторий: право записи подтверждено — готов к первому коммиту'
        : 'Пустой репозиторий, но право записи не подтверждено (нет permissions.push и токен невалиден)';
    } else if (result.branchExists) {
      result.ok = result.canPush || result.tokenValid === true;
      result.reason = result.ok
        ? 'Доступ подтверждён'
        : 'Токен не даёт права записи (permissions.push = false)';
    } else {
      result.ok = result.canPush || result.tokenValid === true;
      result.reason = result.ok
        ? `Ветка «${branch}» отсутствует — будет создана при первом коммите`
        : 'Ветка отсутствует, и право записи не подтверждено';
    }

    return result;
  }

  /* ---------- Коммит через Git Trees API (атомарно) ---------- */

  async function commitViaTrees(entries, message, baseCommitSha) {
    const commitResp = await request(`/repos/${owner}/${repo}/git/commits/${baseCommitSha}`);
    if (!commitResp.ok || !commitResp.data || !commitResp.data.tree) {
      throw new GitHubError(
        `Не удалось получить дерево коммита-родителя: HTTP ${commitResp.status}`,
        commitResp.status,
        commitResp.data
      );
    }
    const baseTreeSha = commitResp.data.tree.sha;

    const treeItems = [];
    for (const entry of entries) {
      if (entry.content === null) {
        treeItems.push({ path: entry.path, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const blobResp = await request(`/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        body: { content: base64EncodeUtf8(entry.content), encoding: 'base64' }
      });
      if (!blobResp.ok || !blobResp.data || !blobResp.data.sha) {
        throw new GitHubError(
          `Не удалось создать blob для «${entry.path}»: HTTP ${blobResp.status}`,
          blobResp.status,
          blobResp.data
        );
      }
      treeItems.push({ path: entry.path, mode: '100644', type: 'blob', sha: blobResp.data.sha });
    }

    const treeResp = await request(`/repos/${owner}/${repo}/git/trees`, {
      method: 'POST',
      body: { base_tree: baseTreeSha, tree: treeItems }
    });
    if (!treeResp.ok || !treeResp.data || !treeResp.data.sha) {
      throw new GitHubError(
        `Не удалось создать дерево: HTTP ${treeResp.status}`,
        treeResp.status,
        treeResp.data
      );
    }

    const newCommitResp = await request(`/repos/${owner}/${repo}/git/commits`, {
      method: 'POST',
      body: {
        message,
        tree: treeResp.data.sha,
        parents: [baseCommitSha]
      }
    });
    if (!newCommitResp.ok || !newCommitResp.data || !newCommitResp.data.sha) {
      throw new GitHubError(
        `Не удалось создать коммит: HTTP ${newCommitResp.status}`,
        newCommitResp.status,
        newCommitResp.data
      );
    }

    const refResp = await request(`/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
      method: 'PATCH',
      body: { sha: newCommitResp.data.sha, force: false }
    });

    if (refResp.status === 422) {
      const retryHead = await getHeadSha();
      if (retryHead && retryHead !== baseCommitSha) {
        throw new GitHubError(
          'Ветка обновилась во время коммита — повторите попытку',
          422,
          refResp.data
        );
      }
      throw new GitHubError('GitHub отклонил обновление ссылки ветки', 422, refResp.data);
    }

    if (!refResp.ok) {
      const createRefResp = await request(`/repos/${owner}/${repo}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha: newCommitResp.data.sha }
      });
      if (!createRefResp.ok) {
        throw new GitHubError(
          `Не удалось обновить ветку «${branch}»: HTTP ${refResp.status}`,
          refResp.status,
          refResp.data
        );
      }
    }

    return {
      ok: true,
      mode: 'trees',
      commitSha: newCommitResp.data.sha,
      treeSha: treeResp.data.sha,
      files: entries.map((entry) => ({
        path: entry.path,
        action: entry.content === null ? 'deleted' : 'written'
      }))
    };
  }

  /* ---------- Первый коммит в пустой репозиторий (Contents API) ---------- */

  async function commitViaContentsApi(entries, message) {
    const results = [];
    let lastCommitSha = null;

    for (const entry of entries) {
      if (entry.content === null) {
        results.push({ path: entry.path, action: 'skipped-delete' });
        continue;
      }
      const body = {
        message,
        content: base64EncodeUtf8(entry.content),
        branch
      };
      const existingSha = await getFileSha(entry.path);
      if (existingSha) body.sha = existingSha;

      const resp = await request(`/repos/${owner}/${repo}/contents/${encodePath(entry.path)}`, {
        method: 'PUT',
        body
      });
      if (!resp.ok) {
        throw new GitHubError(
          `Не удалось создать файл «${entry.path}»: HTTP ${resp.status}`,
          resp.status,
          resp.data
        );
      }
      lastCommitSha = (resp.data && resp.data.commit && resp.data.commit.sha) || lastCommitSha;
      results.push({ path: entry.path, action: 'written' });
    }

    return { ok: true, mode: 'contents', commitSha: lastCommitSha, files: results };
  }

  /**
   * Двухрежимный коммиттер.
   * entries: [{ path, content: string | null }] — null означает удаление.
   */
  async function commitEntries(entries, message = 'MindForge: обновление файлов') {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new GitHubError('commitEntries: передан пустой список файлов');
    }

    const normalized = entries.map((entry) => ({
      path: normalizeEntryPath(entry && entry.path),
      content: entry && entry.content !== undefined && entry.content !== null
        ? String(entry.content)
        : null
    }));
    const commitMessage = String(message || '').trim() || 'MindForge: обновление файлов';

    const headSha = await getHeadSha();
    if (headSha) {
      return commitViaTrees(normalized, commitMessage, headSha);
    }

    // Ветка не существует: возможно, репозиторий не пуст, и коммиты есть в другой ветке.
    const repoResp = await request(`/repos/${owner}/${repo}`);
    if (repoResp.ok && repoResp.data && repoResp.data.default_branch) {
      const defaultSha = await getCommitSha(repoResp.data.default_branch);
      if (defaultSha) {
        const createRefResp = await request(`/repos/${owner}/${repo}/git/refs`, {
          method: 'POST',
          body: { ref: `refs/heads/${branch}`, sha: defaultSha }
        });
        if (createRefResp.ok) {
          return commitViaTrees(normalized, commitMessage, defaultSha);
        }
        const retryHead = await getHeadSha();
        if (retryHead) {
          return commitViaTrees(normalized, commitMessage, retryHead);
        }
      }
    }

    // Полностью пустой репозиторий — первый коммит через Contents API.
    return commitViaContentsApi(normalized, commitMessage);
  }

  /** Откат ветки к снимку (файлы снимка восстанавливаются, прочие удаляются). */
  async function rollbackToSnapshot(snapshot, message = 'MindForge: откат к снимку') {
    const files = Array.isArray(snapshot)
      ? snapshot
      : snapshot && Array.isArray(snapshot.files)
        ? snapshot.files
        : [];

    const currentPaths = await listAllPaths();
    const wantedPaths = new Set();
    const entries = [];

    for (const file of files) {
      if (!file || !file.path) continue;
      wantedPaths.add(file.path);
      entries.push({ path: file.path, content: String(file.content ?? '') });
    }
    for (const path of currentPaths) {
      if (!wantedPaths.has(path)) {
        entries.push({ path, content: null });
      }
    }

    const commit = await commitEntries(entries, message);
    return {
      ok: true,
      commit,
      restoredFiles: wantedPaths.size,
      deletedFiles: entries.length - wantedPaths.size
    };
  }

  /** Массовое удаление выбранных файлов (одним атомарным коммитом). */
  async function deleteMultipleFiles(paths, message = 'MindForge: удаление файлов') {
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    if (!list.length) {
      return { ok: true, skipped: true, reason: 'пустой список' };
    }
    const entries = list.map((path) => ({ path, content: null }));
    const commit = await commitEntries(entries, message);
    return { ok: true, commit, deleted: list };
  }

  /** Полный сброс репозитория к чистому листу (атомарная замена дерева ветки). */
  async function resetProjectToClean(initialFiles = {}, message = 'MindForge: полный сброс проекта') {
    const source = initialFiles && typeof initialFiles === 'object' && !Array.isArray(initialFiles)
      ? initialFiles
      : {};

    const keep = {};
    for (const [path, content] of Object.entries(source)) {
      if (typeof content === 'string') {
        keep[normalizeEntryPath(path)] = content;
      }
    }
    for (const [path, content] of Object.entries(CLEAN_PROJECT_FILES)) {
      if (!(path in keep)) keep[path] = content;
    }

    const currentPaths = await listAllPaths();
    const entries = [];
    for (const path of currentPaths) {
      entries.push({ path, content: path in keep ? keep[path] : null });
    }
    for (const [path, content] of Object.entries(keep)) {
      if (!currentPaths.includes(path)) {
        entries.push({ path, content });
      }
    }

    const commit = await commitEntries(entries, message);
    return {
      ok: true,
      commit,
      keptFiles: Object.keys(keep),
      removedFiles: currentPaths.filter((path) => !(path in keep))
    };
  }

  /** Обновление блока дерева в ARCHITECTURE.md и коммит. */
  async function updateArchitectureFile(
    paths,
    message = 'MindForge: обновление дерева файлов в ARCHITECTURE.md'
  ) {
    const existing = await getFile('ARCHITECTURE.md');
    const base = existing ? existing.content : defaultArchitectureTemplate();
    const updated = updateArchitectureTree(base, paths);
    const commit = await commitEntries(
      [{ path: 'ARCHITECTURE.md', content: updated }],
      message
    );
    return { content: updated, commit };
  }

  /**
   * Полная пересборка карты проекта в ARCHITECTURE.md:
   * читает все актуальные .html/.js файлы репозитория, строит живую карту
   * зависимостей и дерево файлов, затем коммитит обновлённый документ.
   */
    /* ---------- Живая карта проекта: пересборка и проверка связей ---------- */

  async function rebuildArchitectureMap(options = {}) {
    const paths = await listAllPaths();

    const filesMap = {};
    for (const path of paths) {
      if (/\.(?:html?|js|mjs)$/i.test(path) && !isIgnoredPath(path)) {
        const file = await getFile(path);
        if (file) filesMap[path] = file.content;
      }
    }

    const graph = scanProjectGraph(filesMap);

    const existing = await getFile('ARCHITECTURE.md');
    let content = existing ? existing.content : defaultArchitectureTemplate();
    content = updateArchitectureTree(content, paths);
    content = updateArchitectureGraph(content, graph);

    const commit = await commitEntries(
      [{ path: 'ARCHITECTURE.md', content }],
      options.message || 'MindForge: пересборка живой карты проекта'
    );

    return { graph, content, commit };
  }

  /**
   * Pre-commit проверка связей для готовящегося коммита: автоматически
   * собирает карту репозитория и вызывает validateImportsAndLinks.
   * upcomingEntries: [{ path, content }] (content === null — удаление).
   */
  async function checkLinksForCommit(upcomingEntries, options = {}) {
    const repoPaths = await listAllPaths();

    let repoFilesMap = null;
    if (options.withOrphans !== false) {
      repoFilesMap = {};
      for (const path of repoPaths) {
        if (/\.(?:html?|js|mjs)$/i.test(path) && !isIgnoredPath(path)) {
          const file = await getFile(path);
          if (file) repoFilesMap[path] = file.content;
        }
      }
    }

    return validateImportsAndLinks(upcomingEntries, repoPaths, { repoFilesMap });
  }

  /* ---------- Workflow runs ---------- */

  async function listWorkflowRuns(options = {}) {
    const query = { per_page: options.perPage || 20 };
    if (options.status) query.status = options.status;
    if (options.branch) query.branch = options.branch;
    if (options.event) query.event = options.event;

    const resp = await request(`/repos/${owner}/${repo}/actions/runs`, { query });
    if (isEmptyRepoResponse(resp)) return [];
    if (!resp.ok) {
      if (resp.status === 403) return []; // Actions отключены для репозитория
      throw new GitHubError(
        `Не удалось получить запуски workflow: HTTP ${resp.status}`,
        resp.status,
        resp.data
      );
    }
    return (resp.data && resp.data.workflow_runs) || [];
  }

  /* ---------- Полный захват улик упавшей сборки ---------- */

  async function fetchFullFailureEvidence(options = {}) {
    const evidence = {
      ok: false,
      generatedAt: new Date().toISOString(),
      repo: `${owner}/${repo}`,
      branch,
      run: null,
      failedJobs: [],
      annotations: [],
      workflowFiles: {},
      packageJson: null,
      logs: {},
      combinedLog: '',
      truncated: false,
      notes: [],
      reason: ''
    };

    // 1. Находим упавший запуск
    let run = null;
    if (options.runId) {
      const runResp = await request(`/repos/${owner}/${repo}/actions/runs/${options.runId}`);
      if (runResp.ok) run = runResp.data;
    }
    if (!run) {
      const failedRuns = await listWorkflowRuns({ status: 'failure', perPage: 10 });
      run = failedRuns[0] || null;
    }
    if (!run) {
      const anyRuns = await listWorkflowRuns({ perPage: 10 });
      run = anyRuns[0] || null;
    }
    if (!run) {
      evidence.reason = 'В репозитории нет запусков workflow';
      return evidence;
    }

    evidence.run = {
      id: run.id,
      name: run.name || 'workflow',
      workflowName: run.workflow_name || '',
      status: run.status,
      conclusion: run.conclusion,
      htmlUrl: run.html_url || '',
      createdAt: run.created_at || '',
      headBranch: run.head_branch || '',
      headSha: run.head_sha || '',
      displayTitle: run.display_title || ''
    };

    // 2. Jobs запуска и упавшие шаги
    const jobsResp = await request(`/repos/${owner}/${repo}/actions/runs/${run.id}/jobs`, {
      query: { per_page: 100 }
    });
    const jobs = jobsResp.ok && jobsResp.data && Array.isArray(jobsResp.data.jobs)
      ? jobsResp.data.jobs
      : [];

    const failedJobs = jobs.filter(
      (job) => job.conclusion === 'failure' || job.conclusion === 'cancelled'
    );
    const targetJobs = failedJobs.length ? failedJobs : jobs;

    for (const job of targetJobs) {
      const failedSteps = (job.steps || [])
        .filter((step) => step.conclusion === 'failure')
        .map((step) => ({
          number: step.number,
          name: step.name,
          conclusion: step.conclusion,
          startedAt: step.started_at || '',
          completedAt: step.completed_at || ''
        }));

      let annotations = [];
      if (job.id) {
        try {
          const annResp = await request(
            `/repos/${owner}/${repo}/check-runs/${job.id}/annotations`,
            { query: { per_page: 100 } }
          );
          if (annResp.ok && Array.isArray(annResp.data)) {
            annotations = annResp.data.map((ann) => ({
              level: ann.annotation_level || 'failure',
              message: ann.message || '',
              title: ann.title || '',
              path: ann.path || '',
              startLine: ann.start_line || null,
              endLine: ann.end_line || null
            }));
          }
        } catch {
          annotations = [];
        }
      }

      for (const ann of annotations) {
        evidence.annotations.push({ ...ann, job: job.name });
      }

      evidence.failedJobs.push({
        id: job.id,
        name: job.name || `job-${job.id}`,
        conclusion: job.conclusion,
        htmlUrl: job.html_url || '',
        failedSteps,
        annotations
      });
    }

    // 3. Содержимое workflows и package.json
    try {
      const paths = await listAllPaths();
      const workflowPaths = paths.filter(
        (path) => path.startsWith('.github/workflows/') && /\.ya?ml$/i.test(path)
      );
      for (const workflowPath of workflowPaths) {
        const file = await getFile(workflowPath);
        if (file) evidence.workflowFiles[workflowPath] = file.content;
      }
      const packageFile = await getFile('package.json');
      evidence.packageJson = packageFile ? packageFile.content : null;
    } catch (error) {
      evidence.notes.push(`Не удалось прочитать файлы проекта: ${error.message}`);
    }

    // 4. ZIP-логи запуска
    let zipEntries = null;
    try {
      const logsResp = await request(`/repos/${owner}/${repo}/actions/runs/${run.id}/logs`, {
        responseType: 'arraybuffer',
        timeout: 120000,
        retries: 1
      });

      if (logsResp.ok && logsResp.data) {
        const bytes = new Uint8Array(logsResp.data);
        if (bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
          zipEntries = await unpackZipEntries(logsResp.data);
        } else {
          const text = new TextDecoder('utf-8').decode(bytes);
          if (text) evidence.logs.run = extractErrorWindow(text, MAX_EVIDENCE_CHARS);
        }
      } else {
        evidence.notes.push(`ZIP-логи недоступны (HTTP ${logsResp.status})`);
      }
    } catch (error) {
      evidence.notes.push(`Не удалось распаковать ZIP-логи: ${error.message}`);
    }

    // 5. Распределяем логи по упавшим job'ам
    if (zipEntries && zipEntries.length) {
      const folderMap = new Map();
      for (const entry of zipEntries) {
        const parts = entry.name.split('/');
        const folder = parts.length > 1 ? parts[0] : '';
        const key = normalizeLogKey(folder);
        if (!folderMap.has(key)) folderMap.set(key, []);
        folderMap.get(key).push(entry);
      }

      for (const job of evidence.failedJobs) {
        const key = normalizeLogKey(job.name);
        let entriesForJob = folderMap.get(key);
        if (!entriesForJob || !entriesForJob.length) {
          const all = [];
          for (const list of folderMap.values()) all.push(...list);
          entriesForJob = all;
        }
        entriesForJob = [...entriesForJob].sort((a, b) => a.name.localeCompare(b.name, 'en'));
        const raw = entriesForJob.map((entry) => entry.text).join('\n');
        if (raw) {
          const windowed = extractErrorWindow(raw, MAX_EVIDENCE_CHARS);
          evidence.logs[job.name] = windowed;
          if (windowed.length >= MAX_EVIDENCE_CHARS) evidence.truncated = true;
        }
      }
    }

    // 6. Резервный путь: прямой текстовый лог каждого job
    if (!Object.keys(evidence.logs).length) {
      for (const job of evidence.failedJobs) {
        if (!job.id) continue;
        try {
          const jobLogResp = await request(
            `/repos/${owner}/${repo}/actions/jobs/${job.id}/logs`,
            { responseType: 'text', timeout: 120000, retries: 1 }
          );
          if (jobLogResp.ok && typeof jobLogResp.data === 'string' && jobLogResp.data) {
            evidence.logs[job.name] = extractErrorWindow(jobLogResp.data, MAX_EVIDENCE_CHARS);
            evidence.truncated = evidence.truncated || jobLogResp.data.length > MAX_EVIDENCE_CHARS;
          }
        } catch {
          evidence.notes.push(`Лог job «${job.name}» недоступен`);
        }
      }
    }

    // 7. Итоговый сводный лог
    evidence.combinedLog = Object.entries(evidence.logs)
      .map(([name, text]) => `===== JOB: ${name} =====\n${text}`)
      .join('\n\n');

    evidence.ok = true;
    return evidence;
  }

  function normalizeLogKey(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/[^a-zа-я0-9]+/gi, '');
  }

  /* ---------- Генератор «Книги проекта» ---------- */

  async function buildProjectCodex(project, memoryFiles = null) {
    const memory = memoryFiles || await getMemoryFiles();

    const paths = [];
    const items = [];

    const headSha = await getHeadSha();
    if (headSha) {
      const commitResp = await request(`/repos/${owner}/${repo}/git/commits/${headSha}`);
      if (commitResp.ok && commitResp.data && commitResp.data.tree) {
        const tree = await getTree(commitResp.data.tree.sha);
        if (tree && Array.isArray(tree.tree)) {
          for (const item of tree.tree) {
            if (item.type === 'blob') {
              paths.push(item.path);
              items.push(item);
            }
          }
        }
      }
    }

    const files = {};
    const skipped = [];
    const textItems = items.filter(
      (item) => isTextFilePath(item.path) && !isIgnoredPath(item.path)
    );

    for (const item of textItems) {
      if (Number(item.size) > MAX_CODEX_FILE_BYTES) {
        skipped.push({ path: item.path, reason: `файл больше ${MAX_CODEX_FILE_BYTES} байт` });
        continue;
      }
      let content = null;
      try {
        const file = await getFile(item.path);
        if (file) {
          content = file.content;
        } else if (item.sha) {
          const blob = await getBlobContent(item.sha);
          if (blob !== null) content = blob;
        }
      } catch (error) {
        skipped.push({ path: item.path, reason: error.message });
        continue;
      }
      if (content === null) {
        skipped.push({ path: item.path, reason: 'не удалось прочитать содержимое' });
        continue;
      }
      files[item.path] = content;
    }

    return composeProjectCodex({
      project,
      paths,
      files,
      memory,
      skipped,
      generatedAt: new Date().toISOString()
    });
  }

  /* ---------- Публичный API клиента ---------- */
  return {
    owner,
    repo,
    branch,
    request,
    getCommitSha,
    getHeadSha,
    tryHead,
    getFile,
    getFileSha,
    getMemoryFiles,
    getBlobContent,
    listAllPaths,
    getTree,
    checkAccess,
    commitEntries,
    rollbackToSnapshot,
    deleteMultipleFiles,
    resetProjectToClean,
    updateArchitectureFile,
    rebuildArchitectureMap,
    checkLinksForCommit,
    listWorkflowRuns,
    fetchFullFailureEvidence,
    buildProjectCodex
  };
}
