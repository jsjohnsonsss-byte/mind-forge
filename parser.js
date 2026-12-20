/* =========================================================================
   parser.js — глобальный мульти-парсер, валидатор синтаксиса,
   Secret Guard, проверка связей и компактный дифф ±
   -------------------------------------------------------------------------
   • parseResponseFiles: глобальный (/g) поиск ВСЕХ файлов в ответе модели —
     блоки из 4 кавычек, стандартные блоки из 3 кавычек (```lang:path или
     комментарий // file: path), XML-теги <file path="...">.
   • extractTransferBlocks: блоки «=== ТЗ ДЛЯ ТЕХНИКА ===» и резюме.
   • parseProjectCodex: парсинг файлов из загруженного PROJECT_CODEX.md.
   • validateFilesSyntax: JSON.parse для .json, new Function для .js/.mjs —
     с точной строкой ошибки до пуша в GitHub.
   • validateImportsAndLinks: импорты и <script src> ведут на существующие
     файлы; скрипты из libs/ подключены в index.html ВЫШЕ игровых модулей.
   • scanForSecrets: блокирует коммит при обнаружении живого ключа.
   • computeLineDiff: список только изменённых строк (+/−) для карточки
     предпросмотра и мягкого Diff Guard.
   ========================================================================= */

import { getPanelParams } from './db.js';
import { resolveModuleSpecifier, isIgnoredPath, LIBRARY_DIR } from './github.js';

/* =========================================================================
   1. Пороги тяжёлых файлов (кнопка «✂️ Разделить модуль»)
   ========================================================================= */

export const SPLIT_HEAVY_LINES = 450;
export const SPLIT_HEAVY_TOKENS = 4000;

function estimateTokensRough(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let latin = 0;
  let cyr = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) latin += 1;
    else if (c >= 0x400 && c <= 0x4ff) cyr += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(latin / 4 + cyr / 2.5 + other / 3));
}

function formatK(tokens) {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

/** Является ли файл «тяжёлым» (кандидат на разделение). */
export function isHeavyFile(path, content) {
  const text = String(content ?? '');
  if (text.split('\n').length > SPLIT_HEAVY_LINES) return true;
  return estimateTokensRough(text) > SPLIT_HEAVY_TOKENS;
}

/** ТЗ на разбиение тяжёлого файла на независимые модули. */
export function buildSplitModuleTask(path, content = '') {
  const text = String(content ?? '');
  return [
    `=== ТЗ ДЛЯ ТЕХНИКА: Разбиение модуля ${path} ===`,
    '',
    `Файл «${path}» стал тяжёлым: ~${text.split('\n').length} строк, ~${formatK(estimateTokensRough(text))} токенов.`,
    'Это затрудняет чтение и правку на смартфоне и раздувает расходы контекста.',
    '',
    'Задача:',
    `1. Разбей «${path}» на независимые ES6-модули по логическим зонам ответственности (2–5 файлов).`,
    '2. Каждый новый модуль — самодостаточный: свои импорты, своя зона ответственности, без дублирования кода.',
    '3. Обнови ВСЕ импорты в остальных файлах проекта, которые ссылались на старый модуль.',
    '4. Не оставляй «сирот»: ни один import или <script src> не должен указывать на удалённый файл.',
    '5. Выдай файлы ЦЕЛИКОМ по протоколу упаковки файлов, каждый отдельным блоком с точным путём.',
    '',
    'Целевую платформу и ограничения учитывай по Паспорту проекта из системного промпта.'
  ].join('\n');
}

/* =========================================================================
   2. Утилиты путей
   ========================================================================= */

function cleanPath(path) {
  return String(path || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[,;]+$/, '')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function looksLikePath(value) {
  const text = String(value || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[,;]+$/, '');
  if (!text || /\s/.test(text) || text.length > 260) return false;
  if (!/^[\w@#.\/\\+-]+$/.test(text)) return false;
  return text.includes('/') || /\.[A-Za-z0-9]{1,10}$/.test(text);
}

function extractPathFromInfo(info) {
  const text = String(info || '').trim();
  if (!text) return null;

  const fileMatch = text.match(/file:\s*(.+)$/i);
  if (fileMatch && looksLikePath(fileMatch[1])) return cleanPath(fileMatch[1]);

  const colonMatch = text.match(/^([A-Za-z0-9+#._-]{1,24}):\s*(.+)$/);
  if (colonMatch && looksLikePath(colonMatch[2])) return cleanPath(colonMatch[2]);

  if (looksLikePath(text)) return cleanPath(text);

  const parts = text.split(/\s+/);
  if (parts.length >= 2 && looksLikePath(parts[parts.length - 1])) {
    return cleanPath(parts[parts.length - 1]);
  }
  return null;
}

function extractPathFromFirstLine(line) {
  const text = String(line || '').trim();
  const patterns = [
    /^(?:\/\/|#)\s*file:\s*(.+?)\s*$/i,
    /^<!--\s*file:\s*(.+?)\s*-->\s*$/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match && looksLikePath(match[1])) return cleanPath(match[1]);
  }
  return null;
}

function extractLangFromInfo(info) {
  const text = String(info || '').trim();
  if (!text) return '';
  const beforeColon = text.split(':')[0];
  if (/^[A-Za-z0-9+#._-]{1,20}$/.test(beforeColon)) return beforeColon;
  const first = text.split(/\s+/)[0];
  if (/^[A-Za-z0-9+#._-]{1,20}$/.test(first)) return first;
  return '';
}

function decodeHtmlEntities(text) {
  return String(text ?? '')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

/* =========================================================================
   3. XML-теги <file path="...">...</file>
   ========================================================================= */

export function parseXmlFileTags(text) {
  const source = String(text ?? '');
  const files = [];
  const tagRe = /<file\s+([^>]*?)>([\s\S]*?)<\/file>/gi;
  let match;
  while ((match = tagRe.exec(source))) {
    const attrs = match[1] || '';
    const pathMatch = attrs.match(/(?:path|name)\s*=\s*["']([^"']+)["']/i);
    if (pathMatch && pathMatch[1]) {
      files.push({
        path: cleanPath(pathMatch[1]),
        content: decodeHtmlEntities(match[2] ?? '').replace(/^\n/, ''),
        source: 'xml'
      });
    }
  }
  return files;
}

/* =========================================================================
   4. Глобальный мульти-парсер блоков кода
   ========================================================================= */

function findClosingFence(source, fromIndex, fence) {
  const ch = fence[0];
  const re = new RegExp(`^[ \\t]*${ch}{${fence.length},}[ \\t]*$`, 'gm');
  re.lastIndex = fromIndex;
  const match = re.exec(source);
  if (!match) return null;
  return { index: match.index, end: match.index + match[0].length };
}

/**
 * Глобальный (/g) поиск ВСЕХ файлов в ответе модели.
 * Возвращает { files, knownFiles, filesMap, count, knownCount }.
 */
export function parseResponseFiles(text) {
  const source = String(text ?? '');
  const parsed = [];

  for (const xmlFile of parseXmlFileTags(source)) parsed.push(xmlFile);

  const openRe = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*([^\n]*)\n/g;
  let match;
  while ((match = openRe.exec(source))) {
    const fence = match[2];
    const info = (match[3] || '').trim();
    const contentStart = match.index + match[0].length;
    const close = findClosingFence(source, contentStart, fence);

    if (!close) {
      const rest = source.slice(contentStart);
      const path = extractPathFromInfo(info);
      if (path && rest.trim()) {
        parsed.push({
          path,
          lang: extractLangFromInfo(info),
          content: rest.replace(/\s+$/, ''),
          source: 'fence-unclosed'
        });
      }
      break;
    }

    let content = source.slice(contentStart, close.index);
    const lang = extractLangFromInfo(info);
    let path = extractPathFromInfo(info);
    let pathFromFirstLine = false;

    if (!path) {
      const firstLine = content.split('\n', 1)[0] || '';
      path = extractPathFromFirstLine(firstLine);
      if (path) {
        pathFromFirstLine = true;
        content = content.replace(/^[^\n]*\n?/, '');
      }
    }

    if (content.endsWith('\n')) content = content.slice(0, -1);

    parsed.push({ path: path || null, lang, content, pathFromFirstLine, source: 'fence' });
    openRe.lastIndex = close.end;
  }

  const filesMap = {};
  for (const file of parsed) {
    if (file.path) filesMap[file.path] = file.content;
  }

  const knownFiles = parsed.filter((file) => file.path);

  return {
    files: parsed,
    knownFiles,
    filesMap,
    count: parsed.length,
    knownCount: Object.keys(filesMap).length
  };
}

/* =========================================================================
   5. Блоки передачи (ТЗ / РЕЦЕПТ / резюме)
   ========================================================================= */

function findBlockByPatterns(blocks, patterns) {
  for (const block of blocks) {
    if (patterns.every((pattern) => pattern.test(block.title))) return block;
  }
  return null;
}

export function extractFallbackSummary(text) {
  const source = String(text ?? '');
  const withoutCode = source
    .replace(/`{3,}[\s\S]*?`{3,}/g, ' ')
    .replace(/`{1,2}[^`\n]*`{1,2}/g, ' ');

  const paragraphs = withoutCode
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 40 && !/^[-=*#]/.test(p));

  return paragraphs.slice(-3).join('\n\n').slice(0, 2000);
}

/** Извлечение блоков «=== ТЗ ДЛЯ ТЕХНИКА ===», «=== РЕЦЕПТ ===», резюме. */
export function extractTransferBlocks(text) {
  const source = String(text ?? '');
  const headerRe = /^[ \t]*={2,}[ \t]*([^=\n]+?)[ \t]*={2,}[ \t]*$/gm;

  const marks = [];
  let match;
  while ((match = headerRe.exec(source))) {
    marks.push({
      index: match.index,
      contentStart: match.index + match[0].length,
      title: match[1].trim()
    });
  }

  const blocks = marks.map((mark, index) => {
    const end = index + 1 < marks.length ? marks[index + 1].index : source.length;
    return {
      title: mark.title,
      content: source.slice(mark.contentStart, end).trim()
    };
  });

  const taskForTechnician =
    findBlockByPatterns(blocks, [/ТЗ/i, /ТЕХНИК/i]) ||
    findBlockByPatterns(blocks, [/ЗАДАНИ/i, /ТЕХНИК/i]);
  const recipe =
    findBlockByPatterns(blocks, [/РЕЦЕПТ/i, /ТЕХНИК/i]) ||
    findBlockByPatterns(blocks, [/РЕЦЕПТ/i]);
  const memoryNote =
    findBlockByPatterns(blocks, [/ПАМЯТ/i]) ||
    findBlockByPatterns(blocks, [/MEMORY/i]);
  const summaryBlock =
    findBlockByPatterns(blocks, [/РЕЗЮМЕ/i]) ||
    findBlockByPatterns(blocks, [/ВЫЖИМК/i]) ||
    findBlockByPatterns(blocks, [/ИТОГ/i]);

  return {
    blocks,
    hasTransferBlocks: blocks.length > 0,
    taskForTechnician: taskForTechnician ? taskForTechnician.content : null,
    recipe: recipe ? recipe.content : null,
    memoryNote: memoryNote ? memoryNote.content : null,
    summary: summaryBlock ? summaryBlock.content : extractFallbackSummary(source)
  };
}

/* =========================================================================
   6. Парсинг PROJECT_CODEX.md (восстановление проекта из файла)
   ========================================================================= */

/** Паспорт проекта + все вшитые блоки исходного кода из PROJECT_CODEX.md. */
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

/* =========================================================================
   7. Secret Guard — защита от утечки ключей
   ========================================================================= */

const SECRET_PATTERNS = [
  { id: 'openai-key', re: /sk-[A-Za-z0-9_-]{16,}/g },
  { id: 'github-classic', re: /ghp_[A-Za-z0-9]{20,}/g },
  { id: 'github-fine', re: /github_pat_[A-Za-z0-9_]{20,}/g },
  { id: 'aws-access', re: /AKIA[0-9A-Z]{16}/g },
  { id: 'google-api', re: /AIza[0-9A-Za-z_-]{30,}/g },
  { id: 'xai-key', re: /xai-[A-Za-z0-9_-]{20,}/g },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { id: 'bearer-token', re: /Bearer\s+[A-Za-z0-9._~+/=-]{24,}/g }
];

/** Является ли совпадение живым ключом (а не плейсхолдером). */
function isLiveSecretMatch(value) {
  const v = String(value || '');
  if (/\.\.\.|XXXX|xxxx|YOUR|your_|example|EXAMPLE|$$REDACTED$$/.test(v)) return false;
  if (/^(sk-|ghp_|github_pat_|AKIA|AIza|xai-)[-\w]*$/.test(v) === false) {
    // не начинается с известного префикса — считаем низким риском
  }
  return v.length >= 20 || /PRIVATE KEY/.test(v);
}

/**
 * Сканирование текста на живые ключи и токены.
 * Возвращает { ok, findings: [{ id, line, preview }] }.
 */
export function scanForSecrets(text) {
  const source = String(text ?? '');
  if (!source) return { ok: true, findings: [] };

  const findings = [];

  for (const pattern of SECRET_PATTERNS) {
    const re = new RegExp(pattern.re.source, pattern.re.flags);
    let match;
    while ((match = re.exec(source))) {
      if (!isLiveSecretMatch(match[0])) continue;

      const upTo = source.slice(0, match.index);
      const line = (upTo.match(/\n/g) || []).length + 1;
      const preview = `${match[0].slice(0, 6)}…${match[0].slice(-3)}`;

      if (!findings.some((f) => f.id === pattern.id && f.line === line)) {
        findings.push({ id: pattern.id, line, preview });
      }
    }
  }

  return { ok: findings.length === 0, findings };
}

/** Пакетное сканирование файлов перед коммитом. */
export function scanFilesForSecrets(files) {
  const list = Array.isArray(files)
    ? files
    : files && typeof files === 'object'
      ? Object.entries(files).map(([path, content]) => ({ path, content }))
      : [];

  const perFile = [];
  for (const file of list) {
    if (!file || file.content === null || file.content === undefined) continue;
    const scan = scanForSecrets(String(file.content));
    if (!scan.ok) {
      perFile.push({ path: file.path, findings: scan.findings });
    }
  }

  return { ok: perFile.length === 0, files: perFile };
}

/* =========================================================================
   8. Компактный дифф ± (только изменённые строки)
   ========================================================================= */

function lcsMiddle(a, b) {
  const n = a.length;
  const m = b.length;
  const cap = 700;
  if (n > cap || m > cap) return null; // слишком большое — деградируем

  const dp = new Uint16Array((n + 1) * (m + 1));
  const width = m + 1;

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i * width + j] = dp[(i + 1) * width + j + 1] + 1;
      } else {
        dp[i * width + j] = Math.max(
          dp[(i + 1) * width + j],
          dp[i * width + j + 1]
        );
      }
    }
  }
  return dp;
}

/**
 * Компактный дифф: возвращает список только изменённых строк с типами
 * 'add' / 'del' (плюс статистика). Для больших файлов — простая деградация.
 */
export function computeLineDiff(oldText, newText) {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');

  // Общий префикс/суффикс
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (!midA.length && !midB.length) {
    return { lines: [], additions: 0, deletions: 0, changedCount: 0, truncated: false };
  }

  const dp = lcsMiddle(midA, midB);

  const ops = [];
  if (!dp) {
    // Деградация: весь изменённый блок помечаем как удаление + добавление
    for (const line of midA) ops.push({ type: 'del', text: line });
    for (const line of midB) ops.push({ type: 'add', text: line });
  } else {
    const width = midB.length + 1;
    let i = 0;
    let j = 0;
    const raw = [];
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        raw.push({ type: 'same', text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        raw.push({ type: 'del', text: midA[i] });
        i += 1;
      } else {
        raw.push({ type: 'add', text: midB[j] });
        j += 1;
      }
    }
    while (i < midA.length) {
      raw.push({ type: 'del', text: midA[i] });
      i += 1;
    }
    while (j < midB.length) {
      raw.push({ type: 'add', text: midB[j] });
      j += 1;
    }

    // Оставляем только изменённые строки, но с сохранением порядка
    for (const op of raw) {
      if (op.type !== 'same') ops.push(op);
    }
  }

  const additions = ops.filter((op) => op.type === 'add').length;
  const deletions = ops.filter((op) => op.type === 'del').length;

  // Ограничение вывода для мобильной карточки
  const truncated = ops.length > 200;
  const lines = truncated ? ops.slice(0, 200) : ops;

  return {
    lines,
    additions,
    deletions,
    changedCount: additions + deletions,
    truncated,
    truncatedAfter: 200
  };
}

/* =========================================================================
   9. Проверка синтаксиса JS (сканер скобок + бисекция строки ошибки)
   ========================================================================= */

export function offsetToLineColumn(text, offset) {
  const source = String(text ?? '');
  const safeOffset = Math.max(0, Math.min(offset, source.length));
  const upTo = source.slice(0, safeOffset);
  const newlines = (upTo.match(/\n/g) || []).length;
  const lastNewline = upTo.lastIndexOf('\n');
  return {
    line: newlines + 1,
    column: lastNewline === -1 ? safeOffset + 1 : safeOffset - lastNewline
  };
}

function parseJsonErrorPosition(error, source) {
  const message = String((error && error.message) || error);
  let line = null;
  let column = null;

  const firefoxStyle = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
  if (firefoxStyle) {
    line = Number(firefoxStyle[1]);
    column = Number(firefoxStyle[2]);
  }
  if (line === null) {
    const positionStyle = /position\s+(\d+)/i.exec(message);
    if (positionStyle) {
      const located = offsetToLineColumn(source, Math.min(Number(positionStyle[1]), source.length));
      line = located.line;
      column = located.column;
    }
  }
  if (line === null) {
    const tokenMatch = /Unexpected token\s+'(.+?)'/.exec(message);
    if (tokenMatch && tokenMatch[1].length <= 2) {
      const index = source.indexOf(tokenMatch[1]);
      if (index !== -1) {
        const located = offsetToLineColumn(source, index);
        line = located.line;
        column = located.column;
      }
    }
  }
  return { message, line, column };
}

/** Безопасная замена module-конструкций для проверки через new Function. */
export function stripModuleSyntax(source) {
  let s = String(source ?? '');

  s = s.replace(/\bimport\s*\.\s*meta\b/g, '({})');
  s = s.replace(/^[ \t]*import\s+["'`][^"'`\n]*["'`]\s*;?/gm, ';');
  s = s.replace(
    /^[ \t]*import\b(?!\s*\()[\s\S]*?\bfrom\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)\s*;?/gm,
    ';'
  );
  s = s.replace(/^[ \t]*export\s+default\b/gm, 'const __mf_export_default__ =');
  s = s.replace(/^[ \t]*export\s+(?=(?:const|let|var|function|class|async)\b)/gm, '');
  s = s.replace(
    /^[ \t]*export\s*\{[\s\S]*?\}\s*(?:from\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`))?\s*;?/gm,
    ';'
  );
  s = s.replace(
    /^[ \t]*export\s*\*\s*(?:as\s+[\w$]+\s*)?(?:from\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`))?\s*;?/gm,
    ';'
  );
  return s;
}

function compileJs(source) {
  return new Function(`return (async () => {\n${source}\n})`);
}

function scanBrackets(source) {
  const text = String(source ?? '');
  const length = text.length;
  const stack = [];
  const lineStates = [];
  let line = 1;
  let i = 0;
  let state = 'code';
  let stringStartLine = 1;
  let blockCommentStartLine = 1;

  const fail = (errorLine, hint, errorColumn = null) => ({
    ok: false,
    errorLine,
    errorColumn,
    hint,
    stack: [...stack],
    stateAtEnd: state,
    lineStates: [...lineStates]
  });

  while (i < length) {
    const ch = text[i];
    const next = i + 1 < length ? text[i + 1] : '';

    if (ch === '\n') {
      lineStates.push(state);
      if (state === 'lineComment') state = 'code';
      line += 1;
      i += 1;
      continue;
    }

    if (state === 'lineComment') {
      i += 1;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (state === 'single' || state === 'double') {
      const quote = state === 'single' ? "'" : '"';
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        state = 'code';
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (state === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        stack.push({ char: '${', line });
        state = 'code';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      state = 'lineComment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'blockComment';
      blockCommentStartLine = line;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      state = ch === "'" ? 'single' : 'double';
      stringStartLine = line;
      i += 1;
      continue;
    }
    if (ch === '`') {
      state = 'template';
      stringStartLine = line;
      i += 1;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ char: ch, line });
      i += 1;
      continue;
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      if (stack.length === 0) {
        return fail(line, `Лишняя закрывающая скобка «${ch}»`);
      }
      const top = stack.pop();
      if (top.char === '${') {
        if (ch !== '}') {
          return fail(line, 'Некорректное закрытие выражения внутри шаблонной строки ${...}');
        }
        state = 'template';
        i += 1;
        continue;
      }
      const expected = { '(': ')', '[': ']', '{': '}' }[top.char];
      if (ch !== expected) {
        return fail(line, `Ожидалась «${expected}» — скобка «${top.char}» открыта на строке ${top.line}`);
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  if (lineStates.length < line) lineStates.push(state);

  if (state === 'blockComment') return fail(blockCommentStartLine, 'Незакрытый блок комментария /* ... */');
  if (state === 'single' || state === 'double') return fail(stringStartLine, 'Незакрытый строковый литерал');
  if (state === 'template') return fail(stringStartLine, 'Незакрытая шаблонная строка');
  if (stack.length > 0) {
    const last = stack[stack.length - 1];
    return fail(last.line, `Не закрыта скобка «${last.char}»`);
  }

  return { ok: true, errorLine: 0, errorColumn: null, hint: '', stack: [], stateAtEnd: state, lineStates: [...lineStates] };
}

function closersForPrefix(prefix) {
  const scan = scanBrackets(prefix);
  const parts = [];
  const stack = scan.stack || [];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i];
    if (entry.char === '${') parts.push('}`');
    else parts.push({ '(': ')', '[': ']', '{': '}' }[entry.char] || '');
  }
  return parts.join('');
}

function bisectFailingLine(stripped) {
  const lines = stripped.split('\n');
  const total = lines.length;
  if (total <= 1) return 1;

  const scan = scanBrackets(stripped);
  const lineStates = scan.lineStates || [];

  const safeAfter = (k) => {
    if (k >= total) return true;
    const st = lineStates[k - 1];
    return st === 'code' || st === 'lineComment' || st === undefined;
  };

  const compiles = (k) => {
    const prefix = lines.slice(0, k).join('\n');
    try {
      compileJs(prefix + closersForPrefix(prefix));
      return true;
    } catch {
      return false;
    }
  };

  if (compiles(total)) return total;

  const candidates = [];
  for (let k = 1; k <= total; k += 1) {
    if (safeAfter(k)) candidates.push(k);
  }
  if (!candidates.length) return 1;

  let low = 0;
  let high = candidates.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (compiles(candidates[mid])) low = mid + 1;
    else high = mid;
  }
  return candidates[low];
}

/** Проверка синтаксиса одного JS-файла с точной строкой ошибки. */
export function checkJsSyntax(source) {
  const text = String(source ?? '');
  const stripped = stripModuleSyntax(text);
  try {
    compileJs(stripped);
    return { ok: true };
  } catch (error) {
    const message = String((error && error.message) || error).replace(/^Uncaught\s+/i, '').trim();
    const scan = scanBrackets(stripped);
    let located;
    if (!scan.ok) {
      located = { line: scan.errorLine, column: scan.errorColumn, hint: scan.hint };
    } else {
      const line = bisectFailingLine(stripped);
      located = { line, column: null, hint: line ? `Синтаксическая ошибка около строки ${line}` : '' };
    }
    return {
      ok: false,
      error: {
        message: message || 'Синтаксическая ошибка',
        line: located.line || null,
        column: located.column || null,
        hint: located.hint || ''
      }
    };
  }
}

/** Проверка синтаксиса JSON-файла с позицией ошибки. */
export function checkJsonSyntax(source, label = 'file.json') {
  const text = String(source ?? '');
  try {
    JSON.parse(text);
    return { ok: true };
  } catch (error) {
    const info = parseJsonErrorPosition(error, text);
    return {
      ok: false,
      error: { label, message: info.message, line: info.line, column: info.column }
    };
  }
}

/* =========================================================================
   10. Pre-flight валидатор файлов до коммита
   ========================================================================= */

function normalizeFileList(files) {
  if (Array.isArray(files)) return files.filter((f) => f && f.path);
  if (files && typeof files === 'object') {
    return Object.entries(files).map(([path, content]) => ({
      path,
      content: typeof content === 'string' ? content : String(content ?? '')
    }));
  }
  return [];
}

function getFileExtension(path) {
  const match = String(path || '').match(/\.([A-Za-z0-9]+)$/);
  return match ? match[1].toLowerCase() : '';
}

/** Pre-flight валидатор синтаксиса до отправки в GitHub. */
export function validateFilesSyntax(files) {
  const list = normalizeFileList(files);
  const results = [];

  for (const file of list) {
    if (file.content === null || file.content === undefined) {
      results.push({ path: file.path, ok: true, skipped: true, error: null });
      continue;
    }

    const ext = getFileExtension(file.path);

    if (ext === 'json') {
      const checked = checkJsonSyntax(file.content, file.path);
      results.push({
        path: file.path,
        ok: checked.ok,
        skipped: false,
        error: checked.ok ? null : { ...checked.error, path: file.path }
      });
      continue;
    }

    if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
      const checked = checkJsSyntax(file.content);
      results.push({
        path: file.path,
        ok: checked.ok,
        skipped: false,
        error: checked.ok ? null : { ...checked.error, path: file.path }
      });
      continue;
    }

    results.push({ path: file.path, ok: true, skipped: true, error: null });
  }

  const errors = results.filter((r) => !r.ok);
  return {
    ok: errors.length === 0,
    results,
    errors,
    checkedCount: results.filter((r) => !r.skipped).length
  };
}

/* =========================================================================
   11. Проверка связей и порядка библиотек
   ========================================================================= */

function extractScriptSrcsInOrder(content) {
  const result = [];
  const re = /<script[^>]*\bsrc\s*=\s*(["'])([^"']+)\1/gi;
  let match;
  while ((match = re.exec(String(content ?? '')))) {
    result.push({ src: match[2], index: match.index });
  }
  return result;
}

/**
 * Pre-commit проверка связей: все import и <script src> ведут на реально
 * существующие файлы; скрипты из libs/ подключены в index.html строго ВЫШЕ
 * игровых модулей; сироты — старые файлы, на которые никто не ссылается.
 *
 * upcomingFiles: [{ path, content }] (content === null — удаление).
 * repoPaths: текущие пути репозитория. options.repoFilesMap — { path: content }
 * текущего кода (для сирот и порядка).
 */
export function validateImportsAndLinks(upcomingFiles, repoPaths = [], options = {}) {
  const entries = [];
  const push = (path, content) => {
    if (path) entries.push({ path: String(path), content });
  };

  if (Array.isArray(upcomingFiles)) {
    for (const file of upcomingFiles) if (file && file.path) push(file.path, file.content);
  } else if (upcomingFiles && typeof upcomingFiles === 'object') {
    for (const [path, content] of Object.entries(upcomingFiles)) push(path, content);
  }

  const deletions = new Set(
    entries.filter((e) => e.content === null).map((e) => e.path)
  );
  const written = entries.filter((e) => e.content !== null && typeof e.content === 'string');

  const afterCommit = new Set();
  for (const path of repoPaths || []) {
    if (!deletions.has(path)) afterCommit.add(path);
  }
  for (const entry of written) afterCommit.add(entry.path);

  const scanMap = {};
  for (const entry of written) scanMap[entry.path] = entry.content;
  const repoFilesMap = options.repoFilesMap && typeof options.repoFilesMap === 'object'
    ? options.repoFilesMap
    : null;
  if (repoFilesMap) {
    for (const [path, content] of Object.entries(repoFilesMap)) {
      if (!deletions.has(path) && !(path in scanMap) && typeof content === 'string') {
        scanMap[path] = content;
      }
    }
  }

  const broken = [];
  const orderViolations = [];
  const referenced = new Set();

  for (const [path, content] of Object.entries(scanMap)) {
    if (deletions.has(path)) continue;
    const isHtml = /\.html?$/i.test(path);

    // Импорты
    const importRe = /import\s+(?:[\w*{},\s$]+?\s+from\s+)?["']([^"']+)["']/g;
    const dynRe = /\bimport\s*$\s*["']([^"']+)["']\s*$/g;
    let match;
    while ((match = importRe.exec(content))) {
      const target = resolveModuleSpecifier(path, match[1]);
      if (target) {
        referenced.add(target);
        if (!afterCommit.has(target)) broken.push({ file: path, target, kind: 'import' });
      }
    }
    while ((match = dynRe.exec(content))) {
      const target = resolveModuleSpecifier(path, match[1]);
      if (target) {
        referenced.add(target);
        if (!afterCommit.has(target)) broken.push({ file: path, target, kind: 'import' });
      }
    }

    // Script src / link href + порядок библиотек в HTML
    if (isHtml) {
      const scripts = extractScriptSrcsInOrder(content);
      let firstLibIndex = -1;
      let firstGameIndex = -1;

      for (const script of scripts) {
        const target = resolveModuleSpecifier(path, script.src);
        if (!target) continue;
        referenced.add(target);
        if (!afterCommit.has(target)) {
          broken.push({ file: path, target, kind: 'script' });
        }

        if (target.startsWith(`${LIBRARY_DIR}/`)) {
          if (firstLibIndex === -1) firstLibIndex = script.index;
        } else if (!/\.api\.md$/i.test(target)) {
          if (firstGameIndex === -1) firstGameIndex = script.index;
        }
      }

      if (firstLibIndex !== -1 && firstGameIndex !== -1 && firstGameIndex < firstLibIndex) {
        orderViolations.push({
          file: path,
          reason: 'скрипт игровой модуль подключён ВЫШЕ библиотеки из libs/'
        });
      }

      const linkRe = /<link[^>]*\bhref\s*=\s*(["'])([^"']+)\1/gi;
      while ((match = linkRe.exec(content))) {
        const target = resolveModuleSpecifier(path, match[2]);
        if (target) {
          referenced.add(target);
          if (!afterCommit.has(target)) broken.push({ file: path, target, kind: 'style' });
        }
      }
    }
  }

  // Сироты: существующие .js, на которые никто не ссылается
  const orphans = [];
  if (repoFilesMap) {
    const entryScripts = new Set(['sw.js', 'service-worker.js']);
    for (const path of afterCommit) {
      if (!/\.m?js$/i.test(path)) continue;
      if (entryScripts.has(path.split('/').pop())) continue;
      if (path.startsWith(`${LIBRARY_DIR}/`)) continue;
      if (referenced.has(path)) continue;
      if (written.some((entry) => entry.path === path)) continue;
      orphans.push(path);
    }
  }

  return {
    ok: broken.length === 0 && orderViolations.length === 0,
    broken,
    orderViolations,
    orphans,
    checkedCount: Object.keys(scanMap).length,
    orphanDetection: Boolean(repoFilesMap)
  };
}

/* =========================================================================
   12. Diff Guard — мягкий контроль сокращения кода
   ========================================================================= */

export function analyzeDiffGuard(newFiles, oldFiles, options = {}) {
  const enabled = options.enabled !== false;
  const thresholdPercent = Number.isFinite(Number(options.thresholdPercent))
    ? Number(options.thresholdPercent)
    : 30;
  const minFileLength = Number.isFinite(Number(options.minFileLength))
    ? Number(options.minFileLength)
    : 120;

  const oldMap = new Map();
  for (const file of normalizeFileList(oldFiles)) {
    oldMap.set(file.path, typeof file.content === 'string' ? file.content : String(file.content ?? ''));
  }

  const reductions = [];
  for (const file of normalizeFileList(newFiles)) {
    const oldContent = oldMap.get(file.path);
    if (oldContent === undefined || oldContent.length < minFileLength) continue;

    if (file.content === null || file.content === undefined) {
      reductions.push({ path: file.path, kind: 'deleted', percent: 100 });
      continue;
    }

    const newContent = String(file.content);
    if (newContent.length >= oldContent.length) continue;

    const percent = Math.round((1 - newContent.length / oldContent.length) * 100);
    if (percent >= thresholdPercent) {
      reductions.push({ path: file.path, kind: 'reduced', percent });
    }
  }

  const triggered = enabled && reductions.length > 0;
  return {
    triggered,
    enabled,
    thresholdPercent,
    reductions,
    verdict: triggered ? 'warning' : 'ok',
    message: triggered
      ? `Код сокращён сильнее порога в ${thresholdPercent}% по ${reductions.length} файл(ам)`
      : 'Сокращение кода в допустимых пределах'
  };
}

export function formatDiffGuardWarning(analysis) {
  if (!analysis || !analysis.triggered) return '';
  const lines = [`⚠️ Diff Guard: код сокращён сильнее порога (${analysis.thresholdPercent}%):`];
  for (const reduction of analysis.reductions) {
    const detail = reduction.kind === 'deleted' ? 'файл удаляется полностью' : `−${reduction.percent}%`;
    lines.push(`• ${reduction.path}: ${detail}`);
  }
  lines.push('', 'Подтвердить рефакторинг или вернуть полный код?');
  return lines.join('\n');
}

/** Настройки Diff Guard из Пульта ИИ профиля ключа. */
export async function getDiffGuardSettings(keyId = null) {
  const defaults = { enabled: true, thresholdPercent: 30, minFileLength: 120 };
  if (!keyId) return defaults;
  try {
    const panel = await getPanelParams(keyId);
    if (!panel) return defaults;
    return {
      enabled: panel.diffGuardEnabled !== false,
      thresholdPercent: Number.isFinite(Number(panel.diffGuardThresholdPercent))
        ? Number(panel.diffGuardThresholdPercent)
        : defaults.thresholdPercent,
      minFileLength: Number.isFinite(Number(panel.diffGuardMinFileLength))
        ? Number(panel.diffGuardMinFileLength)
        : defaults.minFileLength
    };
  } catch {
    return defaults;
  }
}
