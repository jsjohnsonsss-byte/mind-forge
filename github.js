/* =========================================================================
   github.js — работа с GitHub API v3, Живая карта зависимостей,
   Менеджер библиотек (libs/), полные логи сборок и Мастер-Архив
   -------------------------------------------------------------------------
   • Безопасный Base64 (UTF-8/кириллица); статус 409 («Git Repository is
     empty») обрабатывается наравне с 404; честный checkAccess() для
     пустых репозиториев.
   • АВТО-РЕБЕЙЗ: если при коммите устарел SHA ветки (422 «Update is not a
     fast forward»), commitEntries молча перечитывает свежий HEAD и
     переотправляет коммит со второй попытки.
   • Ветки: createBranch / mergeBranch / listBranches; массовое удаление
     файлов и полный сброс resetProjectToClean(initialFiles, keepLibs)
     с опцией сохранения папки libs/.
   • Живая карта: scanProjectGraph извлекает экспорты/классы/функции,
     словарь верхнеуровневых констант и реальные связи; тяжёлые библиотеки
     (>150 КБ, *.min.js) помечаются как [библиотека — читать только .api.md].
   • indexLibraryFile: подключает библиотеку в libs/, генерирует шпаргалку
     libs/<имя>.api.md и обновляет ARCHITECTURE.md одним коммитом.
   • fetchFullFailureEvidence: ZIP-лог упавшего job (DEFLATE /
     DecompressionStream), 20 000 символов консоли вокруг ошибки.
   • buildProjectCodex: единый самодостаточный PROJECT_CODEX.md.
   ========================================================================= */

import { universalFetch } from './net.js';

export const GITHUB_API_ROOT = 'https://api.github.com';
export const MEMORY_FILE_NAMES = Object.freeze(['ARCHITECTURE.md', 'DEVLOG.md', '.ai-rules.md']);
export const MAX_EVIDENCE_CHARS = 20000;
export const MAX_CODEX_FILE_BYTES = 400000;
export const BUILD_WATCH_INTERVAL_MS = 12000;

/** Папка сторонних библиотек и суффикс API-шпаргалки. */
export const LIBRARY_DIR = 'libs';
export const LIBRARY_API_SUFFIX = '.api.md';

/** Порог «тяжёлой» библиотеки: 150 КБ. */
export const HEAVY_LIBRARY_BYTES = 153600;

/** Пометка тяжёлой библиотеки в карте. */
export const LIBRARY_NOTE = '[библиотека — читать только .api.md]';

export const GRAPH_BLOCK_START = '<!-- MF-GRAPH:START -->';
export const GRAPH_BLOCK_END = '<!-- MF-GRAPH:END -->';
export const TREE_BLOCK_START = '<!-- MF-TREE:START -->';
export const TREE_BLOCK_END = '<!-- MF-TREE:END -->';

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
   2. Фильтрация файлов: код, разметка, библиотеки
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

/** Файл лежит в папке сторонних библиотек. */
export function isLibraryPath(path) {
  return String(path || '').startsWith(`${LIBRARY_DIR}/`);
}

/** Тяжёлая библиотека: >150 КБ или минифицированный файл. */
export function isHeavyLibraryFile(path, content = '') {
  const p = String(path || '');
  if (/\.min\.js$/i.test(p)) return true;
  return String(content ?? '').length > HEAVY_LIBRARY_BYTES;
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

function replaceMarkerBlock(source, startMarker, endMarker, block, heading) {
  const startIndex = source.indexOf(startMarker);
  if (startIndex !== -1) {
    const endIndex = source.indexOf(endMarker, startIndex);
    if (endIndex !== -1) {
      return source.slice(0, startIndex) + block + source.slice(endIndex + endMarker.length);
    }
    return source.slice(0, startIndex) + block;
  }
  return null;
}

/**
 * Обновление блока дерева файлов в ARCHITECTURE.md: заменяется только
 * служебный блок между маркерами — описания модулей не затираются.
 */
export function updateArchitectureTree(content, paths) {
  const source = String(content ?? '');
  const codePaths = filterCodePaths(paths);
  const treeText = buildTreeText(codePaths);
  const block = [
    TREE_BLOCK_START,
    '```text',
    treeText || '(файлы проекта ещё не созданы)',
    '```',
    TREE_BLOCK_END
  ].join('\n');

  const replaced = replaceMarkerBlock(source, TREE_BLOCK_START, TREE_BLOCK_END, block);
  if (replaced !== null) return replaced;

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

/** Чистые файлы памяти для сброса проекта. */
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
  out = out.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
  out = out.replace(/\u001b\][^\u0007]*\u0007/g, '');
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  out = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return out;
}

/**
 * Последние maxChars символов вывода консоли ВОКРУГ ошибки: если маркер
 * ошибки оказался за пределами «хвоста», окно сдвигается к нему.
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

/** Распаковка ZIP-архива. Возвращает [{ name, text, size }]. */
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

    results.push({
      name: entry.name,
      text: new TextDecoder('utf-8', { fatal: false }).decode(data),
      size: data.length
    });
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
   7. Живая карта проекта: сканер кода и связи
   ========================================================================= */

/** Разрешение спецификатора модуля относительно файла-импортёра. */
export function resolveModuleSpecifier(fromPath, specifier) {
  const spec = String(specifier || '').trim();
  if (!spec) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return null; // http:, data:, blob:
  if (spec.startsWith('//')) return null;

  const clean = spec.split('?')[0].split('#')[0];
  if (!clean) return null;

  if (clean.startsWith('/')) {
    return clean.replace(/^\/+/, '') || null;
  }
  if (!clean.startsWith('.')) return null; // bare-пакет вне vanilla-проекта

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
  const re = new RegExp(regex.source, regex.flags);
  let match;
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
 * filesMap: { path: content } — только актуальные файлы.
 * options.heavyPaths — пути, известные как тяжёлые (не читаем содержимое).
 * Тяжёлые библиотеки попадают в libraries с пометкой
 * «[библиотека — читать только .api.md]» и не сканируются детально.
 */
export function scanProjectGraph(filesMap, options = {}) {
  const map = filesMap && typeof filesMap === 'object' ? filesMap : {};
  const heavyPaths = new Set(options.heavyPaths || []);

  const paths = Object.keys(map).filter(
    (path) => /\.(?:html?|js|mjs)$/i.test(path) && !isIgnoredPath(path)
  );

  const files = [];
  const libraries = [];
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

    if (heavyPaths.has(path) || isHeavyLibraryFile(path, content)) {
      libraries.push({
        path,
        bytes: content.length,
        apiDocPath: toApiDocPath(path),
        note: LIBRARY_NOTE
      });
      continue;
    }

    const info = {
      path,
      lines: content.split('\n').length,
      exports: [],
      classes: [],
      functions: [],
      constants: [],
      windowGlobals: [],
      imports: [],
      scriptSrcs: [],
      linkHrefs: []
    };

    // Экспорты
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

    // Классы и функции
    info.classes = extractMatches(content, /(?:^|[^\w$.])class\s+([A-Za-z_$][\w$]*)/g);
    info.functions = extractMatches(
      content,
      /(?:^|[^\w$.])(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g
    );

    // Словарь верхнеуровневых констант и настроек (const CONFIG = ...)
    const constRe = /^[ \t]{0,2}(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]{1,80})/gm;
    let constMatch;
    while ((constMatch = constRe.exec(content)) && info.constants.length < 30) {
      const name = constMatch[1];
      let value = constMatch[2].trim().replace(/\s*\/\/.*$/, '');
      if (value.length > 60) value = `${value.slice(0, 57)}…`;
      if (!info.constants.some((item) => item.name === name)) {
        info.constants.push({ name, value });
      }
    }

    // window.* — глобальные точки входа
    info.windowGlobals = extractMatches(content, /window\.([A-Za-z_$][\w$]*)\s*=/g, 20);

    // Связи
    info.imports = [
      ...extractMatches(content, /import\s+(?:[\w*{},\s$]+?\s+from\s+)?["']([^"']+)["']/g),
      ...extractMatches(content, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)
    ];
    info.imports = [...new Set(info.imports)];
    info.scriptSrcs = extractMatches(content, /<script[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi);
    info.linkHrefs = extractMatches(content, /<link[^>]*\bhref\s*=\s*["']([^"']+)["']/gi);

    files.push(info);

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

  return { files, libraries, edges, generatedAt: new Date().toISOString() };
}

/** Путь API-шпаргалки для файла библиотеки: libs/foo.js → libs/foo.api.md */
export function toApiDocPath(path) {
  const p = String(path || '');
  const dot = p.lastIndexOf('.');
  const base = dot > p.lastIndexOf('/') ? p.slice(0, dot) : p;
  return `${base}${LIBRARY_API_SUFFIX}`;
}

/** Текстовое представление карты зависимостей для ARCHITECTURE.md. */
export function formatGraphSection(graph) {
  const files = (graph && graph.files) || [];
  const libraries = (graph && graph.libraries) || [];
  const edges = (graph && graph.edges) || [];

  const bySource = new Map();
  for (const edge of edges) {
    if (!bySource.has(edge.from)) bySource.set(edge.from, []);
    bySource.get(edge.from).push(edge);
  }

  const lines = ['```text'];
  for (const file of files) {
    lines.push(`📄 ${file.path} (${file.lines} стр.)`);
    if (file.exports.length) {
      const shown = file.exports.slice(0, 12).join(', ');
      lines.push(`   экспорт: ${shown}${file.exports.length > 12 ? ' …' : ''}`);
    }
    if (file.classes.length) lines.push(`   классы: ${file.classes.join(', ')}`);
    if (file.constants.length) {
      lines.push(`   константы: ${file.constants.slice(0, 10).map((c) => c.name).join(', ')}`);
    }
    if (file.windowGlobals.length) lines.push(`   window: ${file.windowGlobals.join(', ')}`);
    const outs = bySource.get(file.path) || [];
    if (outs.length) {
      lines.push(`   связи → ${outs.map((edge) => `${edge.to} [${edge.kind}]`).join(', ')}`);
    }
    lines.push('');
  }

  if (libraries.length) {
    lines.push('📚 Библиотеки (не сканируются детально):');
    for (const lib of libraries) {
      lines.push(`   ${lib.path} ${LIBRARY_NOTE} → шпаргалка: ${lib.apiDocPath}`);
    }
    lines.push('');
  }

  if (!files.length && !libraries.length) {
    lines.push('(файлы кода не найдены)');
  }

  lines.push('```');
  lines.push(
    `_Сгенерировано автоматически: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} — только актуальные файлы._`
  );
  return lines.join('\n');
}

/** Обновление блока живой карты в ARCHITECTURE.md (без удаления описаний). */
export function updateArchitectureGraph(content, graph) {
  const source = String(content ?? '');
  const block = [GRAPH_BLOCK_START, formatGraphSection(graph), GRAPH_BLOCK_END].join('\n');

  const replaced = replaceMarkerBlock(source, GRAPH_BLOCK_START, GRAPH_BLOCK_END, block);
  if (replaced !== null) return replaced;

  const treeStart = source.indexOf(TREE_BLOCK_START);
  if (treeStart !== -1) {
    return `${source.slice(0, treeStart)}## 🕸 Карта зависимостей\n\n${block}\n\n${source.slice(treeStart)}`;
  }

  const trimmed = source.replace(/\s+$/, '');
  return `${trimmed}${trimmed ? '\n\n' : ''}## 🕸 Карта зависимостей\n\n${block}\n`;
}

/* =========================================================================
   8. Менеджер библиотек: генератор API-шпаргалки
   ========================================================================= */

/**
 * Генерация компактной шпаргалки libs/<имя>.api.md: публичные классы,
 * методы, функции и константы библиотеки. Работает даже с минифицированным
 * кодом (насколько позволяет регулярный анализ).
 */
export function buildLibraryApiDoc(path, content) {
  const source = String(content ?? '');
  const classes = extractMatches(source, /class\s+([A-Za-z_$][\w$]*)/g, 30);
  const functions = extractMatches(
    source,
    /(?:^|[^\w$.])(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    30
  );

  // Методы: объявления с отступом внутри классов + стрелочные в объектах
  const methods = extractMatches(
    source,
    /^\s{2,}([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm,
    40
  );

  // Публичные константы и настройки
  const constants = [];
  const constRe = /^[ \t]*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]{1,80})/gm;
  let constMatch;
  while ((constMatch = constRe.exec(source)) && constants.length < 30) {
    const name = constMatch[1];
    let value = constMatch[2].trim().replace(/\s*\/\/.*$/, '');
    if (value.length > 60) value = `${value.slice(0, 57)}…`;
    if (!constants.some((item) => item.name === name)) {
      constants.push({ name, value });
    }
  }

  const windowGlobals = extractMatches(source, /window\.([A-Za-z_$][\w$]*)\s*=/g, 20);
  const exportsList = extractMatches(source, /export\s+(?:default\s+)?(?:const|function|class)\s+([A-Za-z_$][\w$]*)/g, 30);

  const lines = [];
  lines.push(`# 📖 ${toApiDocPath(path)} — API-шпаргалка`);
  lines.push('');
  lines.push('> Сгенерировано MindForge автоматически при подключении библиотеки.');
  lines.push('> Полный код библиотеки тяжёлый — читайте только эту шпаргалку.');
  lines.push('');

  if (classes.length) {
    lines.push('## Публичные классы');
    for (const cls of classes) lines.push(`- \`${cls}\``);
    lines.push('');
  }

  if (methods.length) {
    lines.push('## Методы');
    for (const method of methods.slice(0, 30)) lines.push(`- \`${method}(...)\``);
    lines.push('');
  }

  if (functions.length) {
    lines.push('## Функции');
    for (const fn of functions.slice(0, 30)) lines.push(`- \`${fn}(...)\``);
    lines.push('');
  }

  if (constants.length) {
    lines.push('## Константы и настройки');
    for (const item of constants.slice(0, 25)) {
      lines.push(`- \`${item.name}\` = \`${item.value}\``);
    }
    lines.push('');
  }

  if (windowGlobals.length) {
    lines.push('## Глобальные точки входа (window.*)');
    for (const name of windowGlobals) lines.push(`- \`window.${name}\``);
    lines.push('');
  }

  if (exportsList.length) {
    lines.push('## Экспорты');
    for (const name of exportsList) lines.push(`- \`${name}\``);
    lines.push('');
  }

  if (!classes.length && !functions.length && !methods.length && !constants.length) {
    lines.push('_Публичный API не распознан (возможно, минифицированный код)._');
  }

  return {
    apiDocPath: toApiDocPath(path),
    apiDocContent: lines.join('\n'),
    heavy: isHeavyLibraryFile(path, source)
  };
}

/* =========================================================================
   9. Композитор «Книги проекта» — PROJECT_CODEX.md
   ========================================================================= */

const LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', jsx: 'javascript',
  json: 'json', html: 'xml', xml: 'xml', svg: 'xml',
  css: 'css', md: 'markdown', yml: 'yaml', yaml: 'yaml',
  py: 'python', sh: 'bash', bash: 'bash', sql: 'sql'
};

function langForPath(path) {
  const match = String(path || '').match(/\.([A-Za-z0-9]+)$/);
  return (match && LANG_BY_EXT[match[1].toLowerCase()]) || '';
}

function pickFence(content) {
  const runs = String(content ?? '').match(/`{3,}/g) || [];
  let maxRun = 0;
  for (const run of runs) maxRun = Math.max(maxRun, run.length);
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function mdCell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * Единый самодостаточный PROJECT_CODEX.md: Паспорт, карта файлов,
 * решения из DEVLOG.md, правила и полный исходный код с инструкцией
 * по восстановлению проекта.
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
  const tree = buildTreeText(filterCodePaths(paths));

  const s = [];
  s.push(`# 📚 PROJECT_CODEX.md — Мастер-архив проекта «${projectName}»`);
  s.push('');
  s.push(`> **Сформирован:** ${generatedAt}`);
  s.push('> **Назначение:** полностью самодостаточная книга проекта — по ней проект можно воссоздать с нуля после переустановки MindForge или потери репозитория.');
  s.push('');
  s.push('## 1. 🧾 Паспорт проекта');
  s.push('');
  s.push('| Параметр | Значение |');
  s.push('| --- | --- |');
  s.push(`| Название | ${mdCell(projectName)} |`);
  s.push(`| Репозиторий | ${mdCell(repoLine)} |`);
  s.push(`| Ветка | ${mdCell((project && project.branch) || 'main')} |`);
  s.push(`| Платформа | ${mdCell(passport.platform)} |`);
  s.push(`| Стек | ${mdCell(passport.stack)} |`);
  s.push(`| Ограничения | ${mdCell(passport.constraints)} |`);
  s.push('');
  s.push('## 2. 🗺 Карта файлов проекта');
  s.push('');
  s.push('```text');
  s.push(tree || '(файлы проекта ещё не созданы)');
  s.push('```');
  s.push('');
  s.push('## 3. 📓 Принятые решения — DEVLOG.md');
  s.push('');
  s.push(String(memory['DEVLOG.md'] || '_DEVLOG.md ещё не создан._'));
  s.push('');
  s.push('## 4. 📏 Правила для ИИ — .ai-rules.md');
  s.push('');
  s.push(String(memory['.ai-rules.md'] || '_.ai-rules.md ещё не создан._'));
  s.push('');
  s.push('## 5. 🏗 Архитектура — ARCHITECTURE.md');
  s.push('');
  s.push(String(memory['ARCHITECTURE.md'] || '_ARCHITECTURE.md ещё не создан._'));
  s.push('');
  s.push('## 6. 💻 Полный исходный код модулей');
  s.push('');

  const sortedPaths = Object.keys(files).sort((a, b) => a.localeCompare(b, 'en'));
  if (!sortedPaths.length) s.push('_Исходные файлы не найдены._');
  for (const path of sortedPaths) {
    const content = String(files[path] ?? '');
    const fence = pickFence(content);
    s.push(`### 📄 \`${String(path).replace(/`/g, '\\`')}\``);
    s.push('');
    s.push(`${fence}${langForPath(path)}`);
    s.push(content);
    s.push(fence);
    s.push('');
  }

  if (skipped.length) {
    s.push('> ⚠️ Пропущены файлы: ' + skipped.map((item) => `${item.path} (${item.reason})`).join(', '));
  }

  s.push('');
  s.push('## 7. 🔄 Инструкция по восстановлению проекта с нуля');
  s.push('');
  s.push('1. Установите MindForge и создайте проект с именем и Паспортом из раздела 1.');
  s.push('2. Подключите профиль ключа с GitHub-токеном (права repo и workflow).');
  s.push('3. Укажите репозиторий owner/repo и ветку из раздела 1.');
  s.push('4. Восстановите файлы памяти из разделов 3–5 (ARCHITECTURE.md, DEVLOG.md, .ai-rules.md).');
  s.push('5. Разверните все файлы из раздела 6 — через экран «Файлы» или функцию «Восстановить из PROJECT_CODEX.md».');
  s.push('6. Проверьте сборку: Android APK собирается автоматически через GitHub Actions.');
  s.push('');

  return s.join('\n');
}

/* =========================================================================
   10. Наблюдатель сборок GitHub Actions
   ========================================================================= */

/**
 * Экономичный наблюдатель: проверка каждые 12 секунд, пауза при
 * сворачивании (visibilitychange), мгновенная проверка при возврате.
 */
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

  async function checkNow() {
    let run = null;
    try {
      const runs = await client.listWorkflowRuns({ perPage: 1, branch });
      run = (runs && runs[0]) || null;
    } catch (error) {
      safeCall(options.onError, error);
      return null;
    }
    if (!run) return null;

    const key = `${run.id}:${run.status}:${run.conclusion || ''}`;
    if (key !== lastKey) {
      lastKey = key;
      if (run.status === 'completed') {
        if (run.conclusion === 'success') safeCall(options.onSuccess, run);
        else if (run.conclusion === 'failure' || run.conclusion === 'cancelled') safeCall(options.onFailure, run);
        else safeCall(options.onProgress, run);
      } else {
        safeCall(options.onProgress, run);
      }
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
    if (immediate) checkNow().catch(() => {});
  }

  function handleVisibility() {
    if (typeof document === 'undefined') return;
    if (document.hidden) pause();
    else resume(true);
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
   11. GitHub-клиент
   ========================================================================= */

function normalizeEntryPath(path) {
  const normalized = String(path || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!normalized) throw new GitHubError('Передан пустой путь файла');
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
 * Создание GitHub-клиента для репозитория.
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

  /* ---------- Коммиты и ветки ---------- */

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

  async function tryHead() {
    const sha = await getHeadSha();
    return sha ? { sha, branch } : null;
  }

  async function listBranches() {
    const resp = await request(`/repos/${owner}/${repo}/branches`, { query: { per_page: 100 } });
    if (isEmptyRepoResponse(resp)) return [];
    if (!resp.ok) return [];
    return (resp.data || []).map((item) => item && item.name).filter(Boolean);
  }

  /** Создание ветки (например dev) от текущей/указанной ветки. */
  async function createBranch(newBranch, fromBranch = null) {
    const name = String(newBranch || '').trim();
    if (!name) throw new GitHubError('createBranch: имя ветки обязательно');

    const sourceRef = fromBranch || branch;
    let sha = await getCommitSha(sourceRef);
    if (!sha) {
      // источник недоступен — берём default branch репозитория
      const repoResp = await request(`/repos/${owner}/${repo}`);
      if (repoResp.ok && repoResp.data && repoResp.data.default_branch) {
        sha = await getCommitSha(repoResp.data.default_branch);
      }
    }
    if (!sha) {
      return { ok: false, reason: 'не найден коммит-источник для создания ветки' };
    }

    const resp = await request(`/repos/${owner}/${repo}/git/refs`, {
      method: 'POST',
      body: { ref: `refs/heads/${name}`, sha }
    });

    if (resp.ok) {
      return { ok: true, branch: name, from: sourceRef, sha };
    }
    if (resp.status === 422) {
      return { ok: false, alreadyExists: true, branch: name, details: resp.data };
    }
    throw new GitHubError(`Не удалось создать ветку «${name}»: HTTP ${resp.status}`, resp.status, resp.data);
  }

  /** Слияние ветки head в base (например dev → main) одним запросом. */
  async function mergeBranch(head, base = null) {
    const headName = String(head || '').trim();
    const baseName = String(base || branch).trim();
    if (!headName) throw new GitHubError('mergeBranch: имя head-ветки обязательно');

    const resp = await request(`/repos/${owner}/${repo}/merges`, {
      method: 'POST',
      body: { base: baseName, head: headName }
    });

    if (resp.status === 409) {
      return {
        ok: false,
        conflict: true,
        reason: 'конфликт слияния — требуется ручное разрешение',
        details: resp.data
      };
    }
    if (resp.status === 404) {
      return { ok: false, reason: 'ветка или репозиторий не найдена', details: resp.data };
    }
    if (!resp.ok) {
      throw new GitHubError(`Слияние «${headName}» → «${baseName}»: HTTP ${resp.status}`, resp.status, resp.data);
    }

    return {
      ok: true,
      merged: resp.data && resp.data.merged !== false,
      sha: (resp.data && resp.data.sha) || null,
      message: (resp.data && resp.data.message) || ''
    };
  }

  /* ---------- Чтение файлов ---------- */

  async function getFile(path, ref = null) {
    const resp = await request(`/repos/${owner}/${repo}/contents/${encodePath(path)}`, {
      query: { ref: ref || branch }
    });
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(`Не удалось прочитать «${path}»: HTTP ${resp.status}`, resp.status, resp.data);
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
      throw new GitHubError(`Не удалось получить sha файла «${path}»: HTTP ${resp.status}`, resp.status, resp.data);
    }
    const data = resp.data;
    if (!data || Array.isArray(data) || data.type !== 'file') return null;
    return data.sha || null;
  }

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

  async function getTree(sha, options = {}) {
    const query = options.recursive === false ? undefined : { recursive: '1' };
    const resp = await request(`/repos/${owner}/${repo}/git/trees/${sha}`, { query });
    if (isEmptyRepoResponse(resp)) return null;
    if (!resp.ok) {
      throw new GitHubError(`Не удалось получить дерево ${sha}: HTTP ${resp.status}`, resp.status, resp.data);
    }
    return resp.data;
  }

  /**
   * Карта кода репозитория: содержимое .html/.js (кроме тяжёлых библиотек,
   * для них возвращается только путь) — для карты зависимостей, превью
   * и проверки связей.
   */
  async function getRepoCodeMap() {
    const headSha = await getHeadSha();
    const state = { filesMap: {}, heavyPaths: [], paths: [] };
    if (!headSha) return state;

    const commitResp = await request(`/repos/${owner}/${repo}/git/commits/${headSha}`);
    if (!commitResp.ok || !commitResp.data || !commitResp.data.tree) return state;

    const tree = await getTree(commitResp.data.tree.sha);
    if (!tree || !Array.isArray(tree.tree)) return state;

    for (const item of tree.tree) {
      if (item.type !== 'blob') continue;
      state.paths.push(item.path);

      const isCode = /\.(?:html?|js|mjs)$/i.test(item.path) && !isIgnoredPath(item.path);
      if (!isCode) continue;

      const size = Number(item.size) || 0;
      if (size > HEAVY_LIBRARY_BYTES || /\.min\.js$/i.test(item.path)) {
        state.heavyPaths.push(item.path);
        continue;
      }

      if (item.sha) {
        try {
          const content = await getBlobContent(item.sha);
          if (content !== null) state.filesMap[item.path] = content;
        } catch {
          /* файл пропускается — карта строится по остальным */
        }
      }
    }

    return state;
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
        : 'Пустой репозиторий, но право записи не подтверждено';
    } else if (result.branchExists) {
      result.ok = result.canPush || result.tokenValid === true;
      result.reason = result.ok ? 'Доступ подтверждён' : 'Токен не даёт права записи';
    } else {
      result.ok = result.canPush || result.tokenValid === true;
      result.reason = result.ok
        ? `Ветка «${branch}» отсутствует — будет создана при первом коммите`
        : 'Ветка отсутствует, и право записи не подтверждено';
    }

    return result;
  }

  /* ---------- Коммит с авто-ребейзом ---------- */

  async function commitViaTrees(entries, message, baseCommitSha) {
    // Блобы не зависят от базы — создаём один раз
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

    let baseSha = baseCommitSha;

    // АВТО-РЕБЕЙЗ: две попытки — при устаревшем SHA перечитываем HEAD
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const commitResp = await request(`/repos/${owner}/${repo}/git/commits/${baseSha}`);
      if (!commitResp.ok || !commitResp.data || !commitResp.data.tree) {
        throw new GitHubError(
          `Не удалось получить дерево коммита-родителя: HTTP ${commitResp.status}`,
          commitResp.status,
          commitResp.data
        );
      }

      const treeResp = await request(`/repos/${owner}/${repo}/git/trees`, {
        method: 'POST',
        body: { base_tree: commitResp.data.tree.sha, tree: treeItems }
      });
      if (!treeResp.ok || !treeResp.data || !treeResp.data.sha) {
        throw new GitHubError(`Не удалось создать дерево: HTTP ${treeResp.status}`, treeResp.status, treeResp.data);
      }

      const newCommitResp = await request(`/repos/${owner}/${repo}/git/commits`, {
        method: 'POST',
        body: { message, tree: treeResp.data.sha, parents: [baseSha] }
      });
      if (!newCommitResp.ok || !newCommitResp.data || !newCommitResp.data.sha) {
        throw new GitHubError(
          `Не удалось создать коммит: HTTP ${newCommitResp.status}`,
          newCommitResp.status,
          newCommitResp.data
        );
      }

      const refResp = await request(
        `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`,
        { method: 'PATCH', body: { sha: newCommitResp.data.sha, force: false } }
      );

      if (refResp.ok) {
        return {
          ok: true,
          mode: 'trees',
          rebased: attempt > 0,
          commitSha: newCommitResp.data.sha,
          files: entries.map((entry) => ({
            path: entry.path,
            action: entry.content === null ? 'deleted' : 'written'
          }))
        };
      }

      if (refResp.status === 422 || refResp.status === 409) {
        const freshHead = await getHeadSha();
        if (freshHead && freshHead !== baseSha) {
          baseSha = freshHead; // ветка ушла вперёд — молча ребейзимся
          continue;
        }
        throw new GitHubError('GitHub отклонил обновление ссылки ветки', refResp.status, refResp.data);
      }

      if (refResp.status === 404) {
        const createRefResp = await request(`/repos/${owner}/${repo}/git/refs`, {
          method: 'POST',
          body: { ref: `refs/heads/${branch}`, sha: newCommitResp.data.sha }
        });
        if (createRefResp.ok) {
          return {
            ok: true,
            mode: 'trees',
            branchCreated: true,
            commitSha: newCommitResp.data.sha,
            files: entries.map((entry) => ({
              path: entry.path,
              action: entry.content === null ? 'deleted' : 'written'
            }))
          };
        }
      }

      throw new GitHubError(
        `Не удалось обновить ветку «${branch}»: HTTP ${refResp.status}`,
        refResp.status,
        refResp.data
      );
    }

    throw new GitHubError('Коммит не удался после авто-ребейза');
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
      const body = { message, content: base64EncodeUtf8(entry.content), branch };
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
   * Двухрежимный коммиттер с авто-ребейзом.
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

    // Ветки нет: возможно, репозиторий не пуст — коммиты в другой ветке
    const repoResp = await request(`/repos/${owner}/${repo}`);
    if (repoResp.ok && repoResp.data && repoResp.data.default_branch) {
      const defaultSha = await getCommitSha(repoResp.data.default_branch);
      if (defaultSha) {
        const createRefResp = await request(`/repos/${owner}/${repo}/git/refs`, {
          method: 'POST',
          body: { ref: `refs/heads/${branch}`, sha: defaultSha }
        });
        if (createRefResp.ok || createRefResp.status === 422) {
          const retryHead = await getHeadSha();
          if (retryHead) return commitViaTrees(normalized, commitMessage, retryHead);
        }
      }
    }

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
      if (!wantedPaths.has(path)) entries.push({ path, content: null });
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
    if (!list.length) return { ok: true, skipped: true, reason: 'пустой список' };
    const entries = list.map((path) => ({ path, content: null }));
    const commit = await commitEntries(entries, message);
    return { ok: true, commit, deleted: list };
  }

  /**
   * Полный сброс репозитория к чистому листу.
   * initialFiles — файлы, которые нужно сохранить/создать поверх чистого листа.
   * keepLibs — true: текущая папка libs/ не удаляется.
   */
  async function resetProjectToClean(initialFiles = {}, keepLibs = false, message = 'MindForge: полный сброс проекта') {
    // Совместимость со старой сигнатурой (initialFiles, message)
    if (typeof keepLibs === 'string') {
      message = keepLibs;
      keepLibs = false;
    }

    const source = initialFiles && typeof initialFiles === 'object' && !Array.isArray(initialFiles)
      ? initialFiles
      : {};

    const keep = {};
    for (const [path, content] of Object.entries(source)) {
      if (typeof content === 'string') keep[normalizeEntryPath(path)] = content;
    }
    for (const [path, content] of Object.entries(CLEAN_PROJECT_FILES)) {
      if (!(path in keep)) keep[path] = content;
    }

    const currentPaths = await listAllPaths();
    const entries = [];

    for (const path of currentPaths) {
      if (path in keep) {
        entries.push({ path, content: keep[path] });
      } else if (keepLibs && path.startsWith(`${LIBRARY_DIR}/`)) {
        // библиотеки сохраняются — не трогаем
      } else {
        entries.push({ path, content: null });
      }
    }
    for (const [path, content] of Object.entries(keep)) {
      if (!currentPaths.includes(path)) entries.push({ path, content });
    }

    const commit = await commitEntries(entries, message);
    return {
      ok: true,
      commit,
      keptFiles: Object.keys(keep),
      libsPreserved: Boolean(keepLibs)
    };
  }

  /* ---------- Карта и память ---------- */

  /** Обновление блока дерева в ARCHITECTURE.md и коммит. */
  async function updateArchitectureFile(paths, message = 'MindForge: обновление дерева файлов в ARCHITECTURE.md') {
    const existing = await getFile('ARCHITECTURE.md');
    const base = existing ? existing.content : defaultArchitectureTemplate();
    const updated = updateArchitectureTree(base, paths);
    const commit = await commitEntries(
      [{ path: 'ARCHITECTURE.md', content: updated }],
      message
    );
    return { content: updated, commit };
  }

  /** Полная пересборка живой карты в ARCHITECTURE.md (дерево + граф). */
  async function rebuildArchitectureMap(options = {}) {
    const state = await getRepoCodeMap();
    const graph = scanProjectGraph(state.filesMap, { heavyPaths: state.heavyPaths });

    const existing = await getFile('ARCHITECTURE.md');
    let content = existing ? existing.content : defaultArchitectureTemplate();
    content = updateArchitectureTree(content, state.paths);
    content = updateArchitectureGraph(content, graph);

    const commit = await commitEntries(
      [{ path: 'ARCHITECTURE.md', content }],
      options.message || 'MindForge: пересборка живой карты проекта'
    );

    return { graph, content, commit };
  }

  /**
   * Менеджер библиотек: подключает файл библиотеки в libs/, генерирует
   * шпаргалку libs/<имя>.api.md и обновляет ARCHITECTURE.md — одним коммитом.
   */
  async function indexLibraryFile(path, content) {
    const normalized = normalizeEntryPath(path);
    const source = String(content ?? '');
    const api = buildLibraryApiDoc(normalized, source);

    // Текущее состояние кода для пересборки карты
    const state = await getRepoCodeMap();
    const filesMap = { ...state.filesMap, [normalized]: source };
    const heavyPaths = [...state.heavyPaths];
    if (isHeavyLibraryFile(normalized, source)) heavyPaths.push(normalized);

    const graph = scanProjectGraph(filesMap, { heavyPaths });

    const existing = await getFile('ARCHITECTURE.md');
    let arch = existing ? existing.content : defaultArchitectureTemplate();
    const allPaths = [...new Set([...state.paths, normalized, api.apiDocPath])];
    arch = updateArchitectureTree(arch, allPaths);
    arch = updateArchitectureGraph(arch, graph);

    const commit = await commitEntries(
      [
        { path: normalized, content: source },
        { path: api.apiDocPath, content: api.apiDocContent },
        { path: 'ARCHITECTURE.md', content: arch }
      ],
      `MindForge: подключение библиотеки ${normalized}`
    );

    return {
      ok: true,
      commit,
      libraryPath: normalized,
      apiDocPath: api.apiDocPath,
      heavy: api.heavy
    };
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
      if (resp.status === 403) return []; // Actions отключены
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
      status: run.status,
      conclusion: run.conclusion,
      htmlUrl: run.html_url || '',
      createdAt: run.created_at || '',
      headBranch: run.head_branch || '',
      displayTitle: run.display_title || ''
    };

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
          conclusion: step.conclusion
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
              startLine: ann.start_line || null
            }));
          }
        } catch {
          annotations = [];
        }
      }

      for (const ann of annotations) evidence.annotations.push({ ...ann, job: job.name });

      evidence.failedJobs.push({
        id: job.id,
        name: job.name || `job-${job.id}`,
        conclusion: job.conclusion,
        failedSteps,
        annotations
      });
    }

    // Workflows и package.json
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

    // ZIP-логи запуска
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

    // Распределение логов по упавшим job'ам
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

    // Резерв: прямой текстовый лог каждого job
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

    evidence.combinedLog = Object.entries(evidence.logs)
      .map(([name, text]) => `===== JOB: ${name} =====\n${text}`)
      .join('\n\n');

    evidence.ok = true;
    return evidence;
  }

  function normalizeLogKey(name) {
    return String(name || '').toLowerCase().replace(/[^a-zа-я0-9]+/gi, '');
  }

  /* ---------- Генератор «Книги проекта» ---------- */

  async function buildProjectCodex(project, memoryFiles = null) {
    const memory = memoryFiles || await getMemoryFiles();

    const state = await getRepoCodeMap();
    const files = {};
    const skipped = [];

    const state2 = await getRepoCodeMap(); // пути + размеры уже получены
    void state; // читаем текстовые файлы отдельно (все, включая .css/.md)
    for (const path of state2.paths) {
      if (!isTextFilePath(path) || isIgnoredPath(path)) continue;

      const size = await safeSizeOf(path, state2.heavyPaths);
      if (Number(size) > MAX_CODEX_FILE_BYTES) {
        skipped.push({ path, reason: `файл больше ${MAX_CODEX_FILE_BYTES} байт` });
        continue;
      }

      let content = null;
      try {
        const file = await getFile(path);
        if (file) content = file.content;
      } catch (error) {
        skipped.push({ path, reason: error.message });
        continue;
      }
      if (content === null) {
        skipped.push({ path, reason: 'не удалось прочитать содержимое' });
        continue;
      }
      files[path] = content;
    }

    return composeProjectCodex({
      project,
      paths: state2.paths,
      files,
      memory,
      skipped,
      generatedAt: new Date().toISOString()
    });
  }

  async function safeSizeOf(path, heavyPaths) {
    // Тяжёлые библиотеки не читаем в кодекс вообще
    return heavyPaths.includes(path) ? MAX_CODEX_FILE_BYTES + 1 : 0;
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
    listBranches,
    createBranch,
    mergeBranch,
    getFile,
    getFileSha,
    getMemoryFiles,
    getBlobContent,
    listAllPaths,
    getTree,
    getRepoCodeMap,
    checkAccess,
    commitEntries,
    rollbackToSnapshot,
    deleteMultipleFiles,
    resetProjectToClean,
    updateArchitectureFile,
    rebuildArchitectureMap,
    indexLibraryFile,
    listWorkflowRuns,
    fetchFullFailureEvidence,
    buildProjectCodex
  };
}
