/* =========================================================================
   parser.js — глобальный мульти-парсер ответов, локальный валидатор
   синтаксиса до коммита и адаптивный Diff Guard
   -------------------------------------------------------------------------
   • parseResponseFiles: глобальный поиск (/g) ВСЕХ файлов в ответе модели —
     блоки из 4 кавычек (````lang:path), стандартные блоки из 3 кавычек
     (```lang:path или с комментарием // file: path / <!-- file: path -->
     в первой строке) и XML-теги <file path="...">.
   • extractTransferBlocks: извлечение блоков передачи («=== ТЗ ДЛЯ ТЕХНИКА ===»,
     «=== РЕЦЕПТ ДЛЯ ТЕХНИКА ===» или осмысленного резюме).
   • validateFilesSyntax: JSON.parse для .json и проверка через new Function
     для .js/.mjs с точным именем файла, номером строки и текстом ошибки.
   • analyzeDiffGuard: мягкий настраиваемый Diff Guard с выбором
     «Подтвердить рефакторинг» / «Вернуть полный код».
   ========================================================================= */

import { getPanelParams } from './db.js';

/* =========================================================================
   1. Вспомогательные утилиты путей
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

  // «file: path» в любом месте инфо-строки
  const fileMatch = text.match(/file:\s*(.+)$/i);
  if (fileMatch && looksLikePath(fileMatch[1])) {
    return cleanPath(fileMatch[1]);
  }

  // «lang:path» или «lang: path»
  const colonMatch = text.match(/^([A-Za-z0-9+#._-]{1,24}):\s*(.+)$/);
  if (colonMatch && looksLikePath(colonMatch[2])) {
    return cleanPath(colonMatch[2]);
  }

  // вся инфо-строка — путь
  if (looksLikePath(text)) {
    return cleanPath(text);
  }

  // «lang path» через пробел
  const parts = text.split(/\s+/);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    if (looksLikePath(last)) return cleanPath(last);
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
    if (match && looksLikePath(match[1])) {
      return cleanPath(match[1]);
    }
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
   2. XML-теги <file path="...">...</file>
   ========================================================================= */

export function parseXmlFileTags(text) {
  const source = String(text ?? '');
  const files = [];
  const tagRe = /<file\s+([^>]*?)>([\s\S]*?)<\/file>/gi;
  let match;
  while ((match = tagRe.exec(source))) {
    const attrs = match[1] || '';
    const content = match[2] ?? '';
    const pathMatch = attrs.match(/(?:path|name)\s*=\s*["']([^"']+)["']/i);
    if (pathMatch && pathMatch[1]) {
      files.push({
        path: cleanPath(pathMatch[1]),
        content: decodeHtmlEntities(content).replace(/^\n/, ''),
        source: 'xml'
      });
    }
  }
  return files;
}

/* =========================================================================
   3. Глобальный мульти-парсер блоков кода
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

  for (const xmlFile of parseXmlFileTags(source)) {
    parsed.push(xmlFile);
  }

  const openRe = /(^|\n)[ \t]*(`{3,}|~{3,})[ \t]*([^\n]*)\n/g;
  let match;
  while ((match = openRe.exec(source))) {
    const fence = match[2];
    const info = (match[3] || '').trim();
    const contentStart = match.index + match[0].length;
    const close = findClosingFence(source, contentStart, fence);

    if (!close) {
      // Незакрытый блок — до конца текста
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

    if (content.endsWith('\n')) {
      content = content.slice(0, -1);
    }

    parsed.push({
      path: path || null,
      lang,
      content,
      pathFromFirstLine,
      source: 'fence'
    });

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
   4. Блоки передачи (ТЗ / РЕЦЕПТ / резюме / память)
   ========================================================================= */

function findBlockByPatterns(blocks, patterns) {
  for (const block of blocks) {
    if (patterns.every((pattern) => pattern.test(block.title))) {
      return block;
    }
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
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 40 && !/^[-=*#]/.test(paragraph));

  return paragraphs.slice(-3).join('\n\n').slice(0, 2000);
}

/**
 * Извлечение блоков передачи для кнопок «➔ В ввод Технику» и
 * «📝 Записать в память (.md)».
 */
export function extractTransferBlocks(text) {
  const source = String(text ?? '');
  const headerRe = /^[ \t]*={2,}[ \t]*([^=\n]+?)[ \t]*={2,}[ \t]*$/gm;

  const marks = [];
  let match;
  while ((match = headerRe.exec(source))) {
    marks.push({
      index: match.index,
      contentStart: match.index + match[0].length,
      title: match[1].trim(),
      header: match[0].trim()
    });
  }

  const blocks = marks.map((mark, index) => {
    const end = index + 1 < marks.length ? marks[index + 1].index : source.length;
    return {
      title: mark.title,
      content: source.slice(mark.contentStart, end).trim(),
      header: mark.header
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
   5. Позиции ошибок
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
      const position = Math.min(Number(positionStyle[1]), source.length);
      const located = offsetToLineColumn(source, position);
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

/* =========================================================================
   6. Проверка синтаксиса JavaScript
   ========================================================================= */

/**
 * Аккуратная замена module-конструкций на валидные для new Function:
 * статические import/export, import.meta и т.д.
 */
export function stripModuleSyntax(source) {
  let s = String(source ?? '');

  // import.meta → объектный литерал
  s = s.replace(/\bimport\s*\.\s*meta\b/g, '({})');

  // Побочный import: import 'mod';
  s = s.replace(/^[ \t]*import\s+["'`][^"'`\n]*["'`]\s*;?/gm, ';');

  // Импорты с from (все формы)
  s = s.replace(
    /^[ \t]*import\b(?!\s*\()[\s\S]*?\bfrom\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)\s*;?/gm,
    ';'
  );

  // export default
  s = s.replace(/^[ \t]*export\s+default\b/gm, 'const __mf_export_default__ =');

  // export const/let/var/function/class/async
  s = s.replace(
    /^[ \t]*export\s+(?=(?:const|let|var|function|class|async)\b)/gm,
    ''
  );

  // export { ... } [from '...']
  s = s.replace(
    /^[ \t]*export\s*\{[\s\S]*?\}\s*(?:from\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`))?\s*;?/gm,
    ';'
  );

  // export * [as name] from '...'
  s = s.replace(
    /^[ \t]*export\s*\*\s*(?:as\s+[\w$]+\s*)?(?:from\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`))?\s*;?/gm,
    ';'
  );

  return s;
}

function compileJs(source) {
  // Компиляция без исполнения. Оборачиваем в async-стрелку,
  // чтобы разрешить top-level await (валиден в ES-модулях).
  return new Function(`return (async () => {\n${source}\n})`);
}

/**
 * Сканер скобок/строк/комментариев: находит незакрытые и лишние скобки,
 * незакрытые строки и комментарии с точными номерами строк.
 * Возвращает { ok, errorLine, errorColumn, hint, stack, stateAtEnd, lineStates }.
 */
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

    // state === 'code'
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
    if (ch === "'") {
      state = 'single';
      stringStartLine = line;
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = 'double';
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
        return fail(
          line,
          `Ожидалась «${expected}» — скобка «${top.char}» открыта на строке ${top.line}`
        );
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  if (lineStates.length < line) {
    lineStates.push(state);
  }

  if (state === 'blockComment') {
    return fail(blockCommentStartLine, 'Незакрытый блок комментария /* ... */');
  }
  if (state === 'single' || state === 'double') {
    return fail(stringStartLine, 'Незакрытый строковый литерал');
  }
  if (state === 'template') {
    return fail(stringStartLine, 'Незакрытая шаблонная строка');
  }
  if (stack.length > 0) {
    const last = stack[stack.length - 1];
    return fail(last.line, `Не закрыта скобка «${last.char}»`);
  }

  return {
    ok: true,
    errorLine: 0,
    errorColumn: null,
    hint: '',
    stack: [],
    stateAtEnd: state,
    lineStates: [...lineStates]
  };
}

function closersForPrefix(prefix) {
  const scan = scanBrackets(prefix);
  const parts = [];
  const stack = scan.stack || [];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const entry = stack[i];
    if (entry.char === '${') {
      parts.push('}`');
    } else {
      parts.push({ '(': ')', '[': ']', '{': '}' }[entry.char] || '');
    }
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
    const state = lineStates[k - 1];
    return state === 'code' || state === 'lineComment' || state === undefined;
  };

  const compiles = (k) => {
    const prefix = lines.slice(0, k).join('\n');
    const closed = prefix + closersForPrefix(prefix);
    try {
      compileJs(closed);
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
    if (compiles(candidates[mid])) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return candidates[low];
}

function locateJsErrorLine(stripped) {
  const scan = scanBrackets(stripped);
  if (!scan.ok) {
    return { line: scan.errorLine, column: scan.errorColumn, hint: scan.hint };
  }
  const line = bisectFailingLine(stripped);
  return {
    line,
    column: null,
    hint: line ? `Синтаксическая ошибка около строки ${line}` : ''
  };
}

/** Проверка синтаксиса одного JS-файла (возвращается точная строка ошибки). */
export function checkJsSyntax(source) {
  const text = String(source ?? '');
  const stripped = stripModuleSyntax(text);
  try {
    compileJs(stripped);
    return { ok: true };
  } catch (error) {
    const message = String((error && error.message) || error)
      .replace(/^Uncaught\s+/i, '')
      .trim();
    const located = locateJsErrorLine(stripped);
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
      error: {
        label,
        message: info.message,
        line: info.line,
        column: info.column
      }
    };
  }
}

/* =========================================================================
   7. Pre-flight валидатор файлов до коммита
   ========================================================================= */

function normalizeFileList(files) {
  if (Array.isArray(files)) {
    return files.filter((file) => file && file.path);
  }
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

/**
 * Pre-flight валидатор синтаксиса до отправки в GitHub.
 * files: [{ path, content }] или { path: content }.
 */
export function validateFilesSyntax(files) {
  const list = normalizeFileList(files);
  const results = [];

  for (const file of list) {
    if (file.content === null || file.content === undefined) {
      results.push({
        path: file.path,
        ok: true,
        skipped: true,
        error: null,
        note: 'файл удаляется — проверка не требуется'
      });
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

  const errors = results.filter((result) => !result.ok);
  return {
    ok: errors.length === 0,
    results,
    errors,
    checkedCount: results.filter((result) => !result.skipped).length
  };
}

/* =========================================================================
   8. Diff Guard — контроль сокращения кода
   ========================================================================= */

/**
 * Мягкий и настраиваемый Diff Guard: проверяет процент сокращения кода.
 * options: { enabled, thresholdPercent, minFileLength }
 */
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
    if (oldContent === undefined) continue;
    if (oldContent.length < minFileLength) continue;

    if (file.content === null || file.content === undefined) {
      reductions.push({
        path: file.path,
        kind: 'deleted',
        percent: 100,
        oldLength: oldContent.length,
        newLength: 0
      });
      continue;
    }

    const newContent = String(file.content);
    if (newContent.length >= oldContent.length) continue;

    const percent = Math.round((1 - newContent.length / oldContent.length) * 100);
    if (percent >= thresholdPercent) {
      reductions.push({
        path: file.path,
        kind: 'reduced',
        percent,
        oldLength: oldContent.length,
        newLength: newContent.length
      });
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
      : 'Сокращение кода в допустимых пределах',
    choices: ['confirm', 'restore']
  };
}

export function formatDiffGuardWarning(analysis) {
  if (!analysis || !analysis.triggered) return '';
  const lines = [];
  lines.push(
    `⚠️ Diff Guard: код сокращён сильнее порога (${analysis.thresholdPercent}%):`
  );
  for (const reduction of analysis.reductions) {
    const detail = reduction.kind === 'deleted'
      ? 'файл удаляется полностью'
      : `${reduction.oldLength} → ${reduction.newLength} симв.`;
    lines.push(`• ${reduction.path}: −${reduction.percent}% (${detail})`);
  }
  lines.push('');
  lines.push('Подтвердить рефакторинг или вернуть полный код?');
  return lines.join('\n');
}

/** Настройки Diff Guard из Пульта ИИ профиля ключа. */
export async function getDiffGuardSettings(keyId = null) {
  const defaults = {
    enabled: true,
    thresholdPercent: 30,
    minFileLength: 120
  };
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
