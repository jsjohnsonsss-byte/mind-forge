/* =========================================================================
   modals.js — менеджер файлов репозитория, шторка «Память 🧠»,
   «Книга проекта / Мастер-архив (PROJECT_CODEX.md)» и выдвижное меню
   -------------------------------------------------------------------------
   • Вкладка «Файлы»: просмотр дерева, редактирование, «＋ Новый файл»,
     выделение чекбоксами для массового удаления одним коммитом, снапшоты
     с откатом и кнопка «Сбросить проект до нуля» (очищает репозиторий
     на GitHub И вызывает purgeProjectData в IndexedDB, полностью удаляя
     старые ветки чатов).
   • Шторка «Память 🧠»: чтение и редактирование ARCHITECTURE.md /
     DEVLOG.md / .ai-rules.md с коммитом в GitHub.
   • «Книга проекта»: генерация PROJECT_CODEX.md через buildProjectCodex,
     выгрузка файла (showSaveFilePicker / share / download) и коммит в репозиторий.
   • Выдвижное меню ☰ и кнопки быстрого доступа в шапке.
   ========================================================================= */

import {
  listProjects,
  getProject,
  saveProject,
  getKeyProfile,
  getActiveKeyId,
  createSnapshot,
  listSnapshots,
  deleteSnapshot,
  purgeProjectData
} from './db.js';

import { copyToClipboard } from './net.js';
import { validateFilesSyntax } from './parser.js';
import {
  createGitHubClient,
  MEMORY_FILE_NAMES,
  CLEAN_PROJECT_FILES,
  GitHubError
} from './github.js';

import { getChatState, switchView, setActiveProject } from './chat-ui.js';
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

  const guideBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '🚀 Открыть Мастер-путеводитель',
    onclick: () => openGuide()
  });
  container.appendChild(guideBtn);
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
    openBtn.addEventListener('click', () => {
      drawer.hidden = false;
    });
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

  on('drawer-item-guide', () => {
    hideDrawer();
    openGuide();
  });

  on('drawer-item-projects', () => {
    hideDrawer();
    switchView('projects');
  });

  on('drawer-item-minds', () => {
    hideDrawer();
    openMindConstructor();
  });

  on('drawer-item-files', () => {
    hideDrawer();
    switchView('files');
  });

  on('drawer-item-memory', () => {
    hideDrawer();
    openMemoryDrawer();
  });

  on('drawer-item-codex', () => {
    hideDrawer();
    openCodexModal();
  });

  on('drawer-item-pages', () => {
    hideDrawer();
    openGitHubPages();
  });

  on('drawer-item-settings', () => {
    hideDrawer();
    openMindConstructor();
  });

  on('drawer-item-about', () => {
    hideDrawer();
    toast('MindForge v1.0.0 — автономная мобильная студия разработки', 'info', 4000);
  });

  // Кнопки быстрого доступа в шапке
  const memoryBtn = document.getElementById('btn-memory-drawer');
  if (memoryBtn) memoryBtn.addEventListener('click', openMemoryDrawer);

  const codexBtn = document.getElementById('btn-export-codex');
  if (codexBtn) codexBtn.addEventListener('click', openCodexModal);

  const mindsBtn = document.getElementById('btn-open-mind-constructor');
  if (mindsBtn) mindsBtn.addEventListener('click', openMindConstructor);

  const pagesBtn = document.getElementById('btn-github-pages');
  if (pagesBtn) pagesBtn.addEventListener('click', openGitHubPages);
}

export function openGitHubPages() {
  getActiveContext().then(({ project }) => {
    if (!project || !project.owner || !project.repo) {
      toast('Сначала выберите проект с привязанным репозиторием', 'warning');
      return;
    }
    const url = `https://${project.owner}.github.io/${project.repo}/`;
    window.open(url, '_blank', 'noopener');
  });
}

/* =========================================================================
   3. Вкладка «Файлы»: дерево, редактор, удаление, сброс, снапшоты
   ========================================================================= */

const filesState = {
  paths: [],
  selected: new Set(),
  loading: false,
  newFileMode: false
};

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

  const refreshBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-mini',
    text: '🔄 Обновить',
    onclick: () => refreshFilesView()
  });

  const newFileBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary btn-mini',
    text: '＋ Новый файл',
    onclick: () => {
      filesState.newFileMode = !filesState.newFileMode;
      refreshFilesView();
    }
  });

  const deleteBtn = h('button', {
    type: 'button',
    class: 'btn btn-danger-soft btn-mini',
    text: '🗑 Удалить выбранные (0)',
    onclick: handleMassDelete
  });
  filesState.deleteBtn = deleteBtn;

  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn-danger btn-mini',
    text: '♻️ Сбросить проект до нуля',
    onclick: handleProjectReset
  });

  toolbar.appendChild(refreshBtn);
  toolbar.appendChild(newFileBtn);
  toolbar.appendChild(deleteBtn);
  toolbar.appendChild(resetBtn);
  view.appendChild(toolbar);

  if (filesState.newFileMode) {
    view.appendChild(buildNewFileForm(ctx));
  }

  // Список файлов
  const listWrap = h('div', {
    class: 'view',
    style: 'flex:1 1 auto;min-height:0;overflow:auto;padding:0 8px 8px;'
  });

  filesState.loading = true;
  let paths = [];
  try {
    paths = await ctx.client.listAllPaths();
  } catch (error) {
    toast(`Не удалось загрузить дерево файлов: ${error.message}`, 'error');
  }
  filesState.loading = false;
  filesState.paths = paths;

  if (!paths.length) {
    listWrap.appendChild(
      h('div', {
        class: 'form-hint',
        text: 'Репозиторий пуст — создайте первый файл кнопкой «＋ Новый файл».'
      })
    );
  } else {
    for (const path of paths) {
      listWrap.appendChild(buildFileRow(path, ctx));
    }
  }

  view.appendChild(listWrap);

  // Снапшоты
  const snapshotsSection = h('div', {
    style: 'border-top:1px solid var(--border-1);padding:8px;'
  });
  snapshotsSection.appendChild(h('h3', { class: 'settings-title', text: '🕑 Снимки (Rollback)' }));

  let snapshots = [];
  try {
    snapshots = await listSnapshots(ctx.project.id);
  } catch {
    snapshots = [];
  }

  if (!snapshots.length) {
    snapshotsSection.appendChild(
      h('div', { class: 'form-hint', text: 'Снимков пока нет — они создаются автоматически перед коммитами из чата и при редактировании файлов.' })
    );
  } else {
    for (const snapshot of snapshots.slice(0, 15)) {
      snapshotsSection.appendChild(buildSnapshotRow(snapshot, ctx));
    }
  }

  view.appendChild(snapshotsSection);
  updateDeleteButton();
}

function updateDeleteButton() {
  if (!filesState.deleteBtn) return;
  filesState.deleteBtn.textContent = `🗑 Удалить выбранные (${filesState.selected.size})`;
}

function buildFileRow(path, ctx) {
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

  const nameSpan = h('span', {
    class: 'file-name',
    text: path,
    style: 'cursor:pointer;'
  });
  nameSpan.addEventListener('click', () => openFileEditor(path, false, ctx));

  row.appendChild(checkbox);
  row.appendChild(nameSpan);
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

  const createBtn = h('button', {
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
  });

  const cancelBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    text: 'Отмена',
    onclick: () => {
      filesState.newFileMode = false;
      refreshFilesView();
    }
  });

  row.appendChild(createBtn);
  row.appendChild(cancelBtn);
  form.appendChild(input);
  form.appendChild(row);
  return form;
}

/* ---------- Полноэкранный редактор файла ---------- */

function openFileEditor(path, isNew, ctx) {
  const overlay = h('div', { class: 'modal-overlay', role: 'dialog', 'aria-modal': 'true' });
  const modal = h('div', { class: 'modal' });

  const header = h('header', { class: 'modal-header' });
  header.appendChild(
    h('h2', { class: 'modal-title', text: isNew ? `＋ ${path}` : `✏️ ${path}` })
  );

  const closeBtn = h('button', {
    class: 'icon-btn modal-close',
    type: 'button',
    text: '✕',
    'aria-label': 'Закрыть',
    onclick: () => overlay.remove()
  });

  const validateBtn = h('button', {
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
  });

  header.appendChild(validateBtn);
  header.appendChild(closeBtn);

  const body = h('div', { class: 'modal-body modal-body-flush' });
  const textarea = h('textarea', { class: 'editor-fullscreen', spellcheck: 'false' });
  textarea.value = isNew ? '' : '';
  body.appendChild(textarea);

  const footer = h('div', {
    class: 'input-actions',
    style: 'padding:8px;background:#10131B;border-top:1px solid var(--border-1);'
  });

  const saveBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    text: '💾 Сохранить и запушить',
    onclick: async () => {
      await saveEditedFile(path, textarea.value, ctx, overlay);
    }
  });

  const cancelBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    text: 'Отмена',
    onclick: () => overlay.remove()
  });

  footer.appendChild(saveBtn);
  footer.appendChild(cancelBtn);

  modal.appendChild(header);
  modal.appendChild(body);
  modal.appendChild(footer);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  // Загружаем существующее содержимое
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
    toast(
      `Синтаксическая ошибка в ${err.path}${err.error && err.error.line ? ` (строка ${err.error.line})` : ''}: ${err.error.message}`,
      'error',
      6000
    );
    return;
  }

  try {
    // Снимок текущей версии перед коммитом
    const existing = await ctx.client.getFile(path);
    if (existing) {
      await createSnapshot(ctx.project.id, [{ path, content: existing.content }], `Перед редактированием ${path}`);
    }

    await ctx.client.commitEntries(
      [{ path, content }],
      `MindForge: редактирование файла ${path}`
    );

    toast(`Файл «${path}» сохранён и запушен`, 'success');
    overlay.remove();
    refreshFilesView();
  } catch (error) {
    toast(`Не удалось сохранить файл: ${error.message}`, 'error');
  }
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

  try {
    // Снимок удаляемых файлов
    const snapshotFiles = [];
    for (const path of paths) {
      const file = await ctx.client.getFile(path);
      if (file) snapshotFiles.push({ path, content: file.content });
    }
    if (snapshotFiles.length) {
      await createSnapshot(ctx.project.id, snapshotFiles, 'Перед массовым удалением');
    }

    await ctx.client.deleteMultipleFiles(paths, `MindForge: массовое удаление ${paths.length} файл(ов)`);
    toast(`Удалено файлов: ${paths.length}`, 'success');
    refreshFilesView();
  } catch (error) {
    toast(`Ошибка удаления: ${error.message}`, 'error');
  }
}

async function handleProjectReset() {
  const ctx = await getActiveContext();
  if (ctx.reason) {
    toast('Нет доступа к GitHub', 'warning');
    return;
  }

  const confirmed = window.confirm(
    '⚠️ Полный сброс проекта до нуля?\n\nРепозиторий на GitHub будет очищен до чистого листа (останутся только ARCHITECTURE.md, DEVLOG.md и .ai-rules.md), а ВСЕ ветки чатов и снимки в памяти приложения будут удалены безвозвратно.'
  );
  if (!confirmed) return;

  try {
    toast('Сбрасываем репозиторий на GitHub…', 'info', 4000);
    await ctx.client.resetProjectToClean(
      { ...CLEAN_PROJECT_FILES },
      'MindForge: полный сброс проекта до нуля'
    );

    // Сохраняем профиль проекта, чтобы восстановить его после очистки данных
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
    toast('Проект полностью сброшен до нуля', 'success');
    refreshFilesView();
  } catch (error) {
    toast(`Ошибка сброса проекта: ${error.message}`, 'error');
  }
}

function buildSnapshotRow(snapshot, ctx) {
  const row = h('div', {
    class: 'toggle-row',
    style: 'padding:6px 0;border-bottom:1px solid var(--border-1);'
  });

  const info = h('div', { class: 'toggle-text' });
  info.appendChild(
    h('div', {
      class: 'toggle-label',
      text: `${snapshot.label || 'Снимок'} · ${snapshot.fileCount || 0} файл(ов)`
    })
  );
  info.appendChild(
    h('div', {
      class: 'form-hint',
      text: new Date(snapshot.createdAt).toLocaleString('ru-RU')
    })
  );

  const actions = h('div', { class: 'paste-area-row' });

  const rollbackBtn = h('button', {
    type: 'button',
    class: 'btn btn-warning btn-mini',
    text: '⏪ Откатить',
    onclick: async () => {
      const confirmed = window.confirm(
        'Откатить проект к этому снимку? Текущие изменения будут заменены.'
      );
      if (!confirmed) return;

      try {
        await ctx.client.rollbackToSnapshot(snapshot, 'MindForge: откат к снимку');
        toast('Проект откачен к снимку', 'success');
        refreshFilesView();
      } catch (error) {
        toast(`Ошибка отката: ${error.message}`, 'error');
      }
    }
  });

  const deleteBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-mini',
    text: '✕',
    onclick: async () => {
      await deleteSnapshot(snapshot.id);
      refreshFilesView();
    }
  });

  actions.appendChild(rollbackBtn);
  actions.appendChild(deleteBtn);

  row.appendChild(info);
  row.appendChild(actions);
  return row;
}

/* =========================================================================
   4. Шторка «Память 🧠» (ARCHITECTURE.md / DEVLOG.md / .ai-rules.md)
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
  const tabs = document.getElementById('memory-doc-tabs');
  if (!content || !tabs) return;

  content.innerHTML = '';
  const ctx = await getActiveContext();

  renderMemoryTabs();

  if (ctx.reason) {
    showContextNotice(content, ctx);
    return;
  }

  content.appendChild(h('div', { class: 'form-hint', text: 'Загрузка памяти проекта…' }));

  try {
    memoryState.files = await ctx.client.getMemoryFiles();
    memoryState.editing = false;
    renderMemoryDoc();
  } catch (error) {
    content.innerHTML = '';
    content.appendChild(
      h('div', { class: 'form-hint', text: `Не удалось загрузить память проекта: ${error.message}` })
    );
  }
}

function renderMemoryTabs() {
  const tabs = document.getElementById('memory-doc-tabs');
  if (!tabs) return;

  tabs.querySelectorAll('.doc-tab').forEach((tab) => {
    const isActive = tab.getAttribute('data-doc') === memoryState.activeDoc;
    tab.classList.toggle('active', isActive);
  });
}

function renderMemoryDoc() {
  const content = document.getElementById('memory-doc-content');
  if (!content) return;
  content.innerHTML = '';

  const docName = memoryState.activeDoc;
  const text = memoryState.files[docName];

  const toolbar = h('div', { class: 'paste-area-row', style: 'margin-bottom:8px;' });

  const editBtn = h('button', {
    type: 'button',
    class: 'btn btn-secondary btn-mini',
    text: memoryState.editing ? '👁 Просмотр' : '✏️ Редактировать',
    onclick: () => {
      memoryState.editing = !memoryState.editing;
      renderMemoryDoc();
    }
  });

  const copyBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-mini',
    text: '📋 Копировать',
    onclick: async () => {
      const ok = await copyToClipboard(text || '');
      toast(ok ? 'Скопировано' : 'Не удалось скопировать', ok ? 'success' : 'error');
    }
  });

  toolbar.appendChild(editBtn);
  toolbar.appendChild(copyBtn);
  content.appendChild(toolbar);

  if (memoryState.editing) {
    const textarea = h('textarea', {
      class: 'editor-fullscreen',
      style: 'min-height:50vh;border:1px solid var(--border-2);border-radius:12px;',
      spellcheck: 'false'
    });
    textarea.value = text || '';

    const saveRow = h('div', { class: 'paste-area-row', style: 'margin:8px 0;' });

    const saveBtn = h('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: '💾 Сохранить и запушить',
      onclick: async () => {
        await saveMemoryDoc(docName, textarea.value);
      }
    });

    const cancelBtn = h('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Отмена',
      onclick: () => {
        memoryState.editing = false;
        renderMemoryDoc();
      }
    });

    saveRow.appendChild(saveBtn);
    saveRow.appendChild(cancelBtn);

    content.appendChild(textarea);
    content.appendChild(saveRow);
    return;
  }

  const pre = h('pre', {
    class: 'doc-content',
    style: 'white-space:pre-wrap;padding:4px;'
  });
  pre.textContent =
    text || 'Файл отсутствует в репозитории. Нажмите «✏️ Редактировать», чтобы создать его.';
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
      await createSnapshot(ctx.project.id, [{ path: docName, content: existing }], `Перед правкой ${docName}`);
    }

    await ctx.client.commitEntries(
      [{ path: docName, content: contentText }],
      `MindForge: обновление памяти проекта ${docName}`
    );

    memoryState.files[docName] = contentText;
    memoryState.editing = false;
    renderMemoryDoc();
    toast(`${docName} сохранён и запушен`, 'success');
  } catch (error) {
    toast(`Не удалось сохранить ${docName}: ${error.message}`, 'error');
  }
}

/* =========================================================================
   5. «Книга проекта / Мастер-архив (PROJECT_CODEX.md)»
   ========================================================================= */

const codexState = {
  text: '',
  generatedAt: null,
  commitBtn: null
};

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
  content.appendChild(h('div', { class: 'form-hint', text: 'Сборка мастер-архива может занять до минуты — читаются все текстовые файлы кода…' }));

  try {
    const codex = await ctx.client.buildProjectCodex(ctx.project, null);
    codexState.text = codex;
    codexState.generatedAt = new Date().toLocaleString('ru-RU');
    renderCodexContent();
    setCodexStatus(`PROJECT_CODEX.md · ${formatBytes(codex.length)} · готов`);
    toast('Мастер-архив собран', 'success');
  } catch (error) {
    content.innerHTML = '';
    content.appendChild(h('div', { class: 'form-hint', text: `Ошибка сборки: ${error.message}` }));
    setCodexStatus('Ошибка сборки кодекса');
    toast(`Не удалось собрать кодекс: ${error.message}`, 'error');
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
    // 1) File System Access API — выбор пути
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }]
        });
        const writable = await handle.createWritable();
        await writable.write(text);
        await writable.close();
        toast('Мастер-архив сохранён в выбранный файл', 'success');
        return;
      } catch (error) {
        if (error.name === 'AbortError') {
          toast('Экспорт отменён', 'info');
          return;
        }
      }
    }

    // 2) navigator.share (Android)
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
          toast('Мастер-архив передан через «Поделиться»', 'success');
          return;
        }
      } catch (error) {
        if (error.name === 'AbortError') {
          toast('Экспорт отменён', 'info');
          return;
        }
      }
    }

    // 3) Скачивание
    const blob = new Blob([text], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('Файл PROJECT_CODEX.md скачан', 'success');
  } catch (error) {
    toast(`Ошибка экспорта: ${error.message}`, 'error');
  }
}

async function commitCodexToRepo() {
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
    toast('PROJECT_CODEX.md запушен в репозиторий', 'success');
  } catch (error) {
    toast(`Не удалось запушить кодекс: ${error.message}`, 'error');
  }
}

/* =========================================================================
   6. Экран «Проекты»
   ========================================================================= */

export async function renderProjectsView() {
  const view = document.getElementById('view-projects');
  if (!view) return;

  view.innerHTML = '';

  const toolbar = h('div', { class: 'modal-toolbar' });
  toolbar.appendChild(h('span', { class: 'toolbar-status', text: 'Проекты MindForge' }));

  const newBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary btn-mini',
    text: '🚀 Новый проект',
    onclick: () => openGuide()
  });
  toolbar.appendChild(newBtn);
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
        text: 'Создайте первый проект через Мастер-путеводитель — он проведёт вас от ключа до Паспорта проекта.'
      })
    );
    list.appendChild(empty);
  } else {
    const chat = getChatState();
    for (const project of projects) {
      list.appendChild(buildProjectRow(project, chat && chat.activeProjectId));
    }
  }

  view.appendChild(list);
}

function buildProjectRow(project, activeProjectId) {
  const isActive = project.id === activeProjectId;

  const row = h('div', {
    class: 'file-card',
    style: isActive ? 'border-color:var(--accent);' : 'margin:8px 0;'
  });

  const header = h('div', { class: 'file-card-header' });
  header.appendChild(
    h('span', {
      class: 'file-name',
      text: project.name || 'Безымянный проект',
      style: 'font-weight:600;'
    })
  );

  const badge = h('span', {
    class: `syntax-state ${isActive ? 'syntax-ok' : 'syntax-warn'}`,
    text: isActive ? '● активен' : '○'
  });
  header.appendChild(badge);

  const info = h('div', { style: 'padding:8px 10px;' });
  info.appendChild(
    h('div', {
      class: 'form-hint',
      text: `${project.owner || '—'}/${project.repo || '—'} · ветка ${project.branch || 'main'} · ${(project.passport && project.passport.platform) || 'платформа не задана'}`
    })
  );

  const actions = h('div', { class: 'paste-area-row', style: 'padding:0 10px 8px;' });

  const openBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary btn-mini',
    text: 'Открыть',
    onclick: async () => {
      await setActiveProject(project.id);
      switchView('chat');
      toast(`Проект «${project.name}» открыт`, 'success');
    }
  });

  actions.appendChild(openBtn);

  row.appendChild(header);
  row.appendChild(info);
  row.appendChild(actions);
  return row;
}

/* =========================================================================
   7. Инициализация и слушатели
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
  if (memoryRefresh) {
    memoryRefresh.addEventListener('click', loadMemoryFiles);
  }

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
  if (codexGenerate) {
    codexGenerate.addEventListener('click', generateCodex);
  }

  const codexExport = document.getElementById('btn-codex-export');
  if (codexExport) {
    codexExport.addEventListener('click', exportCodexToFile);
  }

  // Динамическая кнопка «⬆ В репозиторий» в тулбаре кодекса
  const codexToolbar = document.querySelector('#modal-codex .modal-toolbar');
  if (codexToolbar && !codexState.commitBtn) {
    codexState.commitBtn = h('button', {
      type: 'button',
      class: 'btn btn-secondary btn-mini',
      text: '⬆ В репозиторий',
      onclick: commitCodexToRepo
    });
    codexToolbar.appendChild(codexState.commitBtn);
  }

  // Реакция на смену экрана: подстраиваем вкладки «Файлы» и «Проекты»
  window.addEventListener('mindforge:view-change', (event) => {
    const view = event.detail && event.detail.view;
    if (view === 'files') {
      refreshFilesView();
    } else if (view === 'projects') {
      renderProjectsView();
    }
  });
}
