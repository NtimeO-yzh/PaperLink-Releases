import { getDocument, GlobalWorkerOptions } from '/pdfjs/build/pdf.mjs';
import { TextLayerBuilder } from '/pdfjs/web/pdf_viewer.mjs';
import { typstString } from './typst-string.js';
import { annotationColors, annotationTags, annotationTag } from './annotation-style.js';
import { typstExcerpt } from './typst-excerpt.js';
import { includeTagAncestors } from './tag-selection.js';

GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.mjs';
const $ = id => document.getElementById(id);
const source = $('source');
const annotationPanel = $('annotation-panel');
const annotationTools = $('annotation-tools');
let library;
let paperId;
let resource;
let viewer;
let documentRequest;
let pageNumber = 1;
let scale = 1;
const readerScroll = $('reader-scroll');
const minimumPdfScale = 0.1;
const maximumPdfScale = 6;
let pages = [];
let pageSizes = new Map();
const renderedPages = new Map();
let scrollFrame;
let capture;
let inlineMark;
let inlineCommentEdit;
const unsavedInlineComments = new Map();
let commentDraft;
const undoTokens = [];
let annotationQueue = Promise.resolve();
let generatedDocument = false;
let selectingText = false;
let pagePress;
let placingPageNote = false;
let selectedId;
let renderId = 0;
let activeDocument;
let baseSource = '';
let documentPath;
let busy = false;
const tagFilter = new Set();
const filterCategories = new Map();
const researchGroupField = 'research_group';
let researchGroupRank = 0;
const titleOrder = new Intl.Collator('zh-Hans-u-co-pinyin', { numeric: true, sensitivity: 'base' });
let indexedPapers = [];
const visibleColumns = new Set(['published', 'authors']);
const columnWidths = new Map();
let columnOrder = [];
let columnPreferenceKey;
let draggedColumn;
const minColumnWidth = 84;
const maxColumnWidth = 1600;
const paperTable = document.querySelector('.paper-table');
const nameColumn = { key: 'title', label: '名称', value: ({ paper }) => paper.title };
let optionalColumns = [];
let sortColumn = 'title';
let sortDirection = 1;
let readerNeedsRefresh = false;
const readingTabs = new Map();
const pdfJumpHistory = new Map();
let readingSessionKey;
let savedSession;
let readingSaveTimer;
let lastReadingTab;
let interfaceScale = 1;
const readerTabs = $('reader-tabs');
const tabDetails = $('reader-tab-details');

const status = message => { $('status').textContent = message; };
const icons = () => window.lucide?.createIcons();

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function button(label, action, className) {
  const node = element('button', label, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

async function api(url, data, method = data === undefined ? 'GET' : 'POST', trackUndo = false) {
  const response = await fetch(url, data === undefined ? { method } : {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    const error = new Error(detail?.error || '请求失败 (' + response.status + ')');
    error.status = response.status;
    error.saved = detail?.saved;
    throw error;
  }
  const result = await response.json();
  const token = response.headers.get('PaperLink-Undo');
  if (trackUndo && token) {
    undoTokens.push(token);
    $('undo-annotation').disabled = false;
  }
  const exported = response.headers.get('PaperLink-Annotation-Export');
  if (exported) $('annotation-export-state').textContent = exported === 'saved'
    ? '' : '批注已保存，Typst 批注文档待更新';
  else if (token) $('annotation-export-state').textContent = '批注已保存，重启 PaperLink 后可自动生成批注文档';
  return result;
}

function action(handler) {
  return async (...args) => {
    try { await handler(...args); } catch (error) { status(error.message); }
  };
}

function queueAnnotation(handler) {
  const next = annotationQueue.then(async () => {
    await handler();
    if (paperId && !library.documents.some(doc => doc.paperId === paperId && doc.kind === 'annotations')) {
      library.documents = (await api('/api/library')).documents;
      renderDocuments();
    }
    const id = activeDocument;
    if (generatedDocument && !busy) await openDocument(id, () => activeDocument === id && !busy);
  });
  annotationQueue = next.catch(() => {});
  return next;
}

function syncAnnotation(id, item, index = library.annotations.length) {
  const current = library.annotations.findIndex(row => row.id === id);
  if (current >= 0) library.annotations.splice(current, 1, ...(item ? [item] : []));
  else if (item) library.annotations.splice(index, 0, item);
  if (!item) {
    if (selectedId === id) selectedId = undefined;
    const params = new URLSearchParams(location.hash.slice(1));
    if (params.get('annotation') === id) {
      params.delete('annotation');
      history.replaceState(null, '', params.size ? '#' + params : location.pathname + location.search);
    }
  }
  renderMarkers();
  renderAnnotations();
}

async function saveAnnotation(draft, changes) {
  const current = draft.item && library.annotations.find(row => row.id === draft.item.id);
  if (draft.item && !current) throw new Error('找不到这条批注。');
  const style = { kind: current?.kind || draft.kind, color: current?.color || draft.color, ...changes };
  const item = current
    ? await api('/api/annotations/' + current.id, style, 'POST', true)
    : await api('/api/annotations', { ...draft.selection, comment: '', ...style }, 'POST', true);
  draft.item = item;
  syncAnnotation(item.id, item);
  status('已保存批注');
  return item;
}

const splitTags = value => (value || '').split('|').map(tag => tag.trim()).filter(Boolean);
const researchGroups = paper => paper?.research_groups ?? [...new Set(splitTags(paper?.research_group))];
const researchGroupKey = name => researchGroupField + ':' + name;
const researchRankLabel = rank => ['主要', '次要', '最次'][rank - 1] || '第 ' + rank;
const researchGroupNames = () => [...new Set([
  ...(library.researchGroupOptions || []), ...library.papers.flatMap(researchGroups),
])];
const percentageNumber = value => String(value ?? '').trim().match(/^(\d+(?:\.\d+)?)\s*[%％]?$/)?.[1];
const displayProgress = value => {
  const number = percentageNumber(value);
  return number === undefined ? value || '' : number + '%';
};
function compareScores(left, right) {
  const a = percentageNumber(left);
  const b = percentageNumber(right);
  if (a !== undefined && b !== undefined) return Number(a) - Number(b);
  if (a !== undefined || b !== undefined) return a !== undefined ? -1 : 1;
  return titleOrder.compare(left, right);
}
function tagsFor(paper) {
  const nodes = new Map((library.tagOptions || []).map(node => [node.id, node]));
  return [...splitTags(paper.tags), ...splitTags(paper.tag_ids).map(id => {
    const names = [];
    const visited = new Set();
    for (let node = nodes.get(id); node && !visited.has(node.id); node = nodes.get(node.parent_id)) {
      visited.add(node.id);
      names.unshift(node.name);
    }
    return names.join(' / ') || id;
  })];
}

function paperNoteEditor(row, paper, { label, field, tagId }) {
  const description = tagId ? '标签说明' : '说明';
  const noteText = entry => {
    const value = entry[field];
    if (!tagId) return value || '';
    return Object.hasOwn(value || {}, tagId) ? value[tagId] : '';
  };
  let saved = noteText(paper);
  const preview = element('p', saved, 'tag-note-preview');
  preview.hidden = !saved;
  const form = element('form', undefined, 'tag-note-form');
  form.hidden = true;
  const input = element('textarea');
  input.rows = 2;
  input.setAttribute('aria-label', label + '的' + description);
  const error = element('span', undefined, 'tag-note-error');
  error.setAttribute('role', 'alert');
  const save = element('button', '保存说明');
  save.type = 'submit';
  const cancel = button('取消', () => close());
  const actions = element('div', undefined, 'tag-note-actions');
  actions.append(cancel, save);
  form.append(input, actions, error);

  const edit = button(undefined, () => {
    if (!form.hidden) return input.focus();
    input.value = saved;
    preview.hidden = true;
    form.hidden = false;
    edit.setAttribute('aria-expanded', 'true');
    input.focus();
  }, 'icon tag-note-edit');
  function updateEditLabel() {
    edit.title = (saved ? '编辑' : '添加') + description + '：' + label;
    edit.setAttribute('aria-label', edit.title);
  }
  updateEditLabel();
  edit.setAttribute('aria-expanded', 'false');
  const glyph = element('i');
  glyph.dataset.lucide = 'pencil';
  edit.append(glyph);
  row.append(edit);

  function close() {
    form.hidden = true;
    preview.hidden = !saved;
    error.textContent = '';
    edit.setAttribute('aria-expanded', 'false');
    edit.focus();
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = cancel.disabled = input.readOnly = true;
    error.textContent = '';
    try {
      const data = tagId ? { tag_note: { tag_id: tagId, text: input.value } } : { [field]: input.value };
      const updated = await api('/api/papers/' + encodeURIComponent(paper.id), data);
      const current = library.papers.find(item => item.id === paper.id);
      if (current) current[field] = updated[field];
      saved = noteText(updated);
      preview.textContent = saved;
      updateEditLabel();
      if (form.isConnected) {
        close();
        status('已保存' + description);
      } else if (paperId === paper.id) {
        renderInfo();
      }
    } catch (problem) {
      error.textContent = problem.message;
      if (!form.isConnected) status(problem.message);
    } finally {
      save.disabled = cancel.disabled = input.readOnly = false;
    }
  });
  return [preview, form];
}

function renderTagTree(container, paper, editable) {
  const selected = includeTagAncestors(splitTags(paper.tag_ids), library.tagOptions || []);
  const children = new Map();
  const nodes = new Map();
  for (const node of library.tagOptions || []) {
    if (node.id && node.name && !nodes.has(node.id)) nodes.set(node.id, node);
  }
  for (const node of nodes.values()) {
    const parent = node.parent_id || '';
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(node);
  }
  const visited = new Set();
  function renderNode(node, level) {
    visited.add(node.id);
    const descendants = (children.get(node.id) || [])
      .filter(child => !visited.has(child.id))
      .map(child => renderNode(child, level + 1))
      .filter(Boolean);
    if (!editable && !selected.has(node.id) && !descendants.length) return null;

    const row = element('div', undefined, 'tag-tree-row');
    row.dataset.level = level;
    if (node.code) row.append(element('span', node.code, 'tag-code'));
    const canSelect = editable;
    const name = element(canSelect ? 'label' : 'span', undefined, 'tag-tree-name');
    if (canSelect) {
      const input = element('input');
      input.type = 'checkbox';
      input.name = 'tag_ids';
      input.value = node.id;
      input.checked = selected.has(node.id);
      name.append(input, document.createTextNode(node.name));
    } else {
      name.textContent = node.name;
    }
    row.append(name);
    const notes = !editable && library.format === 'yaml' && selected.has(node.id)
      ? paperNoteEditor(row, paper, { label: node.name, field: 'tag_notes', tagId: node.id }) : [];
    if (!descendants.length && !notes.length) return row;
    if (!descendants.length) {
      const leaf = element('div');
      leaf.append(row, ...notes);
      return leaf;
    }
    const details = element('details', undefined, 'tag-branch');
    details.open = editable;
    const summary = element('summary');
    summary.setAttribute('aria-label', node.code ? node.code + ' ' + node.name : node.name);
    const contents = element('div', undefined, 'tag-children');
    contents.append(...descendants);
    details.append(summary, contents);
    const branch = element('div', undefined, 'tag-branch-row');
    branch.append(row, ...notes, details);
    return branch;
  }
  const roots = (children.get('') || []).map(node => renderNode(node, 1)).filter(Boolean);
  const missing = [...selected].filter(id => !visited.has(id));
  if (missing.length) {
    const unknown = element('div', undefined, 'tag-unknown');
    unknown.append(element('p', '未匹配的标签', 'muted'));
    for (const id of missing) {
      if (!visited.has(id)) unknown.append(renderNode({ id, name: nodes.get(id)?.name || id }, 0));
    }
    roots.push(unknown);
  }
  container.replaceChildren(...roots);
}

function syncTagExpansion() {
  const tree = $('paper-tags');
  const control = $('toggle-tag-branches');
  const allOpen = !tree.querySelector('.tag-branch:not([open])');
  control.hidden = !tree.querySelector('.tag-branch');
  control.textContent = allOpen ? '收起全部' : '展开全部';
}

function showView(view) {
  if (view !== 'reader' && !$('reader-view').hidden) rememberReadingPosition();
  for (const name of ['library', 'reader', 'ai']) {
    $(name + '-view').hidden = name !== view;
    $('show-' + name).setAttribute('aria-pressed', name === view);
  }
  if (view !== 'reader') {
    hideAnnotationTools();
    closeTermExplanation();
    tabDetails.hidden = true;
  }
}

function renderFilters() {
  const target = $('tags');
  const open = new Set([...target.querySelectorAll('details[open]')].map(branch => branch.dataset.key));
  filterCategories.clear();
  const options = library.tagOptions || [];
  const byId = new Map(options.map(node => [node.id, node]));
  const children = Map.groupBy(byId.values(), node => node.parent_id || '');
  const groups = [
    ['year', '年份', paper => (paper.published || paper.year || '').slice(0, 4)],
    ['field', '领域', paper => paper.field],
    [researchGroupField, '组别', paper => researchGroups(paper).join('|')],
    ['organization_type', '界别', paper => paper.organization_type],
    ['publication_type', '文献类别', paper => paper.publication_type],
    ['venue', '出版物', paper => paper.venue],
    ['legacy', '原有标签', paper => paper.tags],
  ];
  indexedPapers = library.papers.map(paper => {
    const keys = new Set();
    const tagValues = new Map();
    for (const [field, , getValue] of groups) {
      for (const value of splitTags(getValue(paper))) keys.add(field + ':' + value);
    }
    for (const id of splitTags(paper.tag_ids)) {
      const visited = new Set();
      for (let node = byId.get(id); node && !visited.has(node.id); node = byId.get(node.parent_id)) {
        visited.add(node.id);
        const key = 'tag:' + node.id;
        keys.add(key);
        if (!tagValues.has(key)) tagValues.set(key, new Set());
        tagValues.get(key).add(byId.get(id).name);
        if (!node.parent_id) keys.add('field:' + node.name);
      }
    }
    for (const node of children.get('') || []) {
      if (!keys.has('field:' + node.name)) continue;
      const key = 'tag:' + node.id;
      keys.add(key);
      if (!tagValues.has(key)) tagValues.set(key, new Set([node.name]));
    }
    return { paper, keys, tagValues,
      text: [paper.title, paper.authors, paper.venue, paper.published || paper.year, ...researchGroups(paper),
        paper.affiliation, paper.organization_type, paper.publication_type, paper.field, ...tagsFor(paper)]
        .join(' ').toLowerCase() };
  });

  function facet(key, name, items = [], category) {
    const label = element(category ? 'label' : 'span', name);
    if (category) {
      filterCategories.set(key, category);
      const input = element('input');
      input.type = 'checkbox';
      input.value = key;
      input.checked = tagFilter.has(key);
      label.prepend(input);
    }
    if (!items.length) return label;
    const branch = element('details', undefined, 'facet');
    branch.dataset.key = key;
    branch.open = open.has(key);
    const summary = element('summary');
    summary.append(label);
    const body = element('div', undefined, 'facet-items');
    body.append(...items);
    branch.append(summary, body);
    return branch;
  }

  const roots = [];
  for (const [key, name, getValue] of groups) {
    const values = key === researchGroupField ? researchGroupNames()
      : [...new Set(library.papers.flatMap(paper => splitTags(getValue(paper))))];
    values.sort(key === 'year' ? (a, b) => b.localeCompare(a) : titleOrder.compare);
    if (!values.length) continue;
    const branch = facet(key, name, values.map(value => facet(key + ':' + value, value, [], key)));
    if (key === researchGroupField) {
      const rank = element('select');
      rank.id = 'research-group-rank';
      rank.setAttribute('aria-label', '组别顺位');
      const max = library.papers.reduce((count, paper) => Math.max(count, researchGroups(paper).length), 3);
      for (let index = 0; index <= max; index++) {
        const option = element('option', index === 0 ? '任意顺位' : researchRankLabel(index));
        option.value = index;
        rank.append(option);
      }
      if (researchGroupRank > max) researchGroupRank = 0;
      rank.value = researchGroupRank;
      branch.querySelector('.facet-items').prepend(rank);
    }
    roots.push(branch);
  }
  function tagFacet(node, category = 'tag:' + node.id) {
    return facet('tag:' + node.id, node.name,
      (children.get(node.id) || []).map(child => tagFacet(child, category)), category);
  }
  const customOptions = (children.get('') || []).map(node => tagFacet(node));
  if (customOptions.length) roots.push(facet('custom', '自定义标签', customOptions));
  for (const key of tagFilter) if (!filterCategories.has(key)) tagFilter.delete(key);
  target.replaceChildren(...roots);

  function tagColumns(nodes, ancestors = []) {
    return nodes.flatMap(node => {
      const path = [...ancestors, node.name];
      const key = 'tag:' + node.id;
      return [{ key, label: node.name, path: path.join(' / '), depth: ancestors.length,
        value: ({ tagValues }) => [...(tagValues.get(key) || [])].join('、') },
      ...tagColumns(children.get(node.id) || [], path)];
    });
  }
  optionalColumns = [
    ...groups.filter(([key]) => key !== 'year' && key !== 'venue')
      .map(([key, label, getValue]) => ({ key, label, value: ({ paper }) => key === researchGroupField
        ? researchGroups(paper).join('、') : getValue(paper) || '' })),
    { key: 'published', label: '发表日期', value: ({ paper }) => paper.published || paper.year || '' },
    { key: 'venue', label: '出版物', value: ({ paper }) => paper.venue || '' },
    { key: 'authors', label: '作者', value: ({ paper }) => paper.first_author || paper.authors || '' },
    { key: 'progress', label: '阅读完成度', value: ({ paper }) => displayProgress(paper.progress), compare: compareScores },
    { key: 'importance', label: '重要程度', value: ({ paper }) => paper.importance || '', compare: compareScores },
    ...tagColumns(children.get('') || []),
  ];
  $('paper-columns').replaceChildren(...optionalColumns.map(column => {
    const label = element('label', column.label);
    if (column.path) label.title = column.path;
    label.style.setProperty('--column-depth', column.depth || 0);
    const input = element('input');
    input.type = 'checkbox';
    input.value = column.key;
    input.checked = visibleColumns.has(column.key);
    label.prepend(input);
    return label;
  }));
}

function loadColumnPreferences() {
  const key = 'paperlink.columns:' + library.directory;
  if (key === columnPreferenceKey) return;
  columnPreferenceKey = key;
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(key));
  } catch {
    // The table also works when browser storage is unavailable.
  }
  const dateColumn = key => key === 'year' ? 'published' : key;
  columnOrder = Array.isArray(saved?.order) ? [...new Set(saved.order.map(dateColumn))] : [];
  visibleColumns.clear();
  for (const key of Array.isArray(saved?.visible) ? saved.visible : ['published', 'authors']) {
    visibleColumns.add(dateColumn(key));
  }
  columnWidths.clear();
  for (const [key, width] of Object.entries(saved?.widths || {})) {
    if (key === 'year' && Object.hasOwn(saved.widths, 'published')) continue;
    if (Number.isFinite(width) && width >= minColumnWidth && width <= maxColumnWidth) {
      columnWidths.set(dateColumn(key), width);
    }
  }
}

function saveColumnPreferences() {
  try {
    localStorage.setItem(columnPreferenceKey, JSON.stringify({
      order: columnOrder, visible: [...visibleColumns], widths: Object.fromEntries(columnWidths),
    }));
  } catch {
    // Keep the current layout for this session.
  }
}

function orderedColumnKeys() {
  return [...new Set([...columnOrder, ...optionalColumns.map(column => column.key)])];
}

function moveColumn(from, to, after) {
  if (from === to) return;
  columnOrder = orderedColumnKeys().filter(key => key !== from);
  columnOrder.splice(columnOrder.indexOf(to) + Number(after), 0, from);
  saveColumnPreferences();
  renderLibrary();
}

function columnWidth(key) {
  return columnWidths.get(key) ?? (key === 'published' ? 118 : 156);
}

function sizeLibraryColumns() {
  let total = 200;
  for (const col of $('paper-column-widths').querySelectorAll('[data-key]')) {
    const width = columnWidth(col.dataset.key);
    col.style.width = width + 'px';
    total += width;
  }
  paperTable.style.minWidth = total + 'px';
}

function columnResizer(column) {
  const handle = element('span', undefined, 'column-resize');
  handle.tabIndex = 0;
  handle.title = '向左拖宽，向右拖窄';
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', '调整列宽 · ' + column.label);
  handle.setAttribute('aria-valuemin', minColumnWidth);
  handle.setAttribute('aria-valuemax', maxColumnWidth);
  handle.setAttribute('aria-valuenow', columnWidth(column.key));
  const resize = width => {
    width = Math.min(maxColumnWidth, Math.max(minColumnWidth, Math.round(width)));
    columnWidths.set(column.key, width);
    handle.setAttribute('aria-valuenow', width);
    sizeLibraryColumns();
  };
  let start;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0 || start) return;
    const scroller = paperTable.parentElement;
    start = { id: event.pointerId, x: event.clientX, scroll: scroller.scrollLeft, width: columnWidth(column.key) };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (start?.id !== event.pointerId) return;
    const movement = (event.clientX - start.x) / interfaceScale + paperTable.parentElement.scrollLeft - start.scroll;
    resize(start.width - movement);
  });
  handle.addEventListener('lostpointercapture', () => {
    if (start) saveColumnPreferences();
    start = undefined;
  });
  handle.addEventListener('keydown', event => {
    const step = event.key === 'ArrowLeft' ? 12 : event.key === 'ArrowRight' ? -12 : 0;
    if (!step) return;
    event.preventDefault();
    resize(columnWidth(column.key) + step);
    saveColumnPreferences();
  });
  return handle;
}

function enableColumnDrag(heading, control, key, columns) {
  control.draggable = true;
  control.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight');
  control.addEventListener('keydown', event => {
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!event.altKey || !step) return;
    event.preventDefault();
    const neighbor = columns[columns.findIndex(column => column.key === key) + step];
    if (!neighbor || neighbor === nameColumn) return;
    moveColumn(key, neighbor.key, step > 0);
    $('paper-headings').querySelector('[data-column="' + CSS.escape(key) + '"]').focus();
  });
  control.addEventListener('dragstart', event => {
    draggedColumn = key;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', control.textContent);
  });
  heading.addEventListener('dragover', event => {
    if (!draggedColumn || draggedColumn === key) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const bounds = heading.getBoundingClientRect();
    heading.dataset.drop = event.clientX >= bounds.left + bounds.width / 2 ? 'after' : 'before';
  });
  heading.addEventListener('dragleave', event => {
    if (!heading.contains(event.relatedTarget)) delete heading.dataset.drop;
  });
  heading.addEventListener('drop', event => {
    if (!draggedColumn || !heading.dataset.drop) return;
    event.preventDefault();
    const from = draggedColumn;
    draggedColumn = undefined;
    moveColumn(from, key, heading.dataset.drop === 'after');
  });
  control.addEventListener('dragend', () => {
    draggedColumn = undefined;
    for (const target of $('paper-headings').querySelectorAll('[data-drop]')) delete target.dataset.drop;
  });
}

function renderLibrary() {
  const query = $('search').value.trim().toLowerCase();
  const filters = [...Map.groupBy(tagFilter, key => filterCategories.get(key)).values()];
  const hasGroupFilter = [...tagFilter].some(key => filterCategories.get(key) === researchGroupField);
  const rankControl = $('research-group-rank');
  if (!hasGroupFilter) researchGroupRank = 0;
  if (rankControl) {
    rankControl.disabled = !hasGroupFilter;
    rankControl.value = researchGroupRank;
  }
  const byKey = new Map(optionalColumns.filter(column => visibleColumns.has(column.key)).map(column => [column.key, column]));
  const columns = [nameColumn, ...orderedColumnKeys().map(key => byKey.get(key)).filter(Boolean)];
  $('paper-column-widths').replaceChildren(...columns.map(column => {
    const col = element('col');
    if (column !== nameColumn) col.dataset.key = column.key;
    return col;
  }));
  sizeLibraryColumns();
  const sort = columns.find(column => column.key === sortColumn) || nameColumn;
  if (sort.key !== sortColumn) {
    sortColumn = sort.key;
    sortDirection = 1;
  }
  const matching = indexedPapers.filter(({ paper, keys, text }) =>
    filters.every(options => options.some(key => keys.has(key) &&
      (!researchGroupRank || filterCategories.get(key) !== researchGroupField ||
        key === researchGroupKey(researchGroups(paper)[researchGroupRank - 1])))) && text.includes(query));
  const sortByGroupRank = sort.key === researchGroupField && hasGroupFilter;
  const groupRank = ({ paper }) => researchGroupRank ||
    researchGroups(paper).findIndex(group => tagFilter.has(researchGroupKey(group))) + 1;
  matching.sort((a, b) => {
    if (sortByGroupRank) return sortDirection * (groupRank(a) - groupRank(b)) || titleOrder.compare(a.paper.title, b.paper.title);
    const left = sort.value(a);
    const right = sort.value(b);
    if (Boolean(left) !== Boolean(right)) return left ? -1 : 1;
    return sortDirection * (sort.compare || titleOrder.compare)(left, right) || titleOrder.compare(a.paper.title, b.paper.title);
  });
  $('paper-count').textContent = matching.length + ' 篇';
  $('clear-filters').disabled = !filters.length && !query;
  $('paper-headings').replaceChildren(...columns.map(column => {
    const heading = element('th');
    heading.scope = 'col';
    const active = column.key === sortColumn;
    if (active) heading.setAttribute('aria-sort', sortDirection === 1 ? 'ascending' : 'descending');
    const control = button('', () => {
      sortDirection = active ? -sortDirection : 1;
      sortColumn = column.key;
      renderLibrary();
      $('paper-headings').querySelector('[aria-sort] button').focus();
    });
    const next = active && sortDirection === 1 ? '降序' : '升序';
    const sortLabel = column.key === researchGroupField && hasGroupFilter ? '组别顺位' : column.label;
    control.title = sortLabel + ' · 点击' + next + (column === nameColumn ? '' : '，拖动调整顺序');
    control.dataset.column = column.key;
    const icon = element('i');
    icon.dataset.lucide = sortLabel === '组别顺位'
      ? active && sortDirection === -1 ? 'arrow-down-1-0' : 'arrow-down-0-1'
      : active && sortDirection === -1 ? 'arrow-down-za' : 'arrow-down-az';
    control.append(element('span', column.label), icon);
    if (column !== nameColumn) {
      enableColumnDrag(heading, control, column.key, columns);
      heading.append(columnResizer(column));
    }
    heading.append(control);
    return heading;
  }));
  icons();
  const pdfByPaper = new Map();
  for (const pdf of library.resources) {
    if (pdf.kind === 'pdf' && (!pdfByPaper.has(pdf.paper_id) || pdf.role === 'primary')) {
      pdfByPaper.set(pdf.paper_id, pdf);
    }
  }
  $('papers').replaceChildren(...matching.map(entry => {
    const { paper } = entry;
    const pdf = pdfByPaper.get(paper.id);
    const locate = action(async () => {
      if (!pdf) {
        status('这篇文献尚未关联 PDF');
        return;
      }
      await revealPdf(pdf);
    });
    const node = button(paper.title, action(async event => {
      if (event.ctrlKey) {
        event.preventDefault();
        await locate();
        return;
      }
      showView('reader');
      await selectReadingTab(paper.id);
    }), 'paper');
    const entryName = element('div', undefined, 'paper-name');
    if (pdf) {
      const attachment = button('', locate, 'paper-attachment');
      attachment.title = '打开 PDF 所在文件夹';
      attachment.setAttribute('aria-label', '打开 PDF 所在文件夹：' + paper.title);
      entryName.append(attachment);
      node.title = 'Ctrl+点击在资源管理器中定位 PDF';
      node.setAttribute('aria-description', '已关联 PDF。按住 Ctrl 点击可打开所在文件夹。');
    }
    entryName.append(node);
    node.setAttribute('aria-pressed', paper.id === paperId);
    const row = element('tr');
    const name = element('td');
    name.append(entryName);
    row.append(name, ...columns.slice(1).map(column => element('td', column.value(entry) || '–')));
    return row;
  }));
  if (!matching.length) {
    const row = element('tr');
    const cell = element('td', '没有匹配的文献', 'muted');
    cell.colSpan = columns.length;
    row.append(cell);
    $('papers').append(row);
  }
}

function renderInfo() {
  const paper = library.papers.find(row => row.id === paperId);
  const isYaml = library.format === 'yaml';
  $('edit-paper').disabled = !paper;
  const fields = [
    ['标题', paper?.title], [isYaml ? '第一作者' : '作者', isYaml ? paper?.first_author : paper?.authors], ['发表日期', paper?.published || paper?.year],
    ['出版物', paper?.venue], ['阅读完成度', displayProgress(paper?.progress), 'progress_note'],
    ['重要程度', paper?.importance, 'importance_note'],
  ];
  if (isYaml) fields.splice(4, 0,
    ['DOI', paper?.doi], ['界别', paper?.organization_type], ['文献类别', paper?.publication_type],
    ['机构', paper?.affiliation], ['组别', researchGroups(paper).join('、')], ['领域', paper?.field],
    ['网页链接', paper?.web_url], ['本地 PDF', paper?.local_path]);
  const info = element('dl');
  for (const [name, value, noteField] of fields) {
    if (!paper) continue;
    const content = element('dd', value || '—');
    if (noteField) {
      content.classList.add('paper-score');
      const row = element('div', undefined, 'paper-score-row');
      row.append(element('span', value || '—'));
      const notes = paperNoteEditor(row, paper, { label: name, field: noteField });
      content.replaceChildren(row, ...notes);
    }
    if (name === '网页链接' && /^https?:\/\//i.test(value || '')) {
      const link = element('a', '打开网页');
      link.href = value;
      link.title = value;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      content.replaceChildren(link);
    }
    info.append(element('dt', name), content);
  }
  $('info').replaceChildren(info);
  const pdfs = library.resources.filter(row => row.paper_id === paperId && row.kind === 'pdf');
  const picker = $('paper-pdf');
  picker.replaceChildren(...pdfs.map(row => {
    const name = row.location.split(/[\\/]/).at(-1);
    const option = element('option', row.role === 'previous' ? '原 PDF · ' + name : name);
    option.value = row.id;
    return option;
  }));
  picker.value = resource?.id || '';
  picker.hidden = !pdfs.length || (pdfs.length === 1 && Boolean(resource));
  $('reveal-pdf').disabled = !resource;
  $('reveal-pdf').title = resource?.location || '';
  $('edit-tags').disabled = !paper;
  if (paper) renderTagTree($('paper-tags'), paper, false);
  else $('paper-tags').replaceChildren();
  const legacyTags = splitTags(paper?.tags);
  $('legacy-paper-tags').replaceChildren(...legacyTags.map(tag => element('span', tag, 'paper-tag')));
  if (paper && !$('paper-tags').childElementCount && !legacyTags.length) {
    $('paper-tags').append(element('span', '暂无标签', 'muted'));
  }
  syncTagExpansion();
  icons();
}

function renderAnnotations() {
  const visible = library.annotations.filter(item => item.resourceId === resource?.id);
  $('count').textContent = visible.length ? visible.length + ' · 自动保存' : '';
  $('annotations').replaceChildren(...visible.map(item => {
    const node = element('article', undefined, item.id === selectedId ? 'annotation active' : 'annotation');
    node.dataset.annotationId = item.id;
    node.style.borderColor = (annotationColors[item.color] || annotationColors.amber)[1];
    const heading = element('div', undefined, 'annotation-heading');
    const controls = element('div', undefined, 'annotation-actions');
    for (const [label, icon, handler] of [
      ['编辑评论', 'message-square', () => openComment({ item, kind: item.kind || 'highlight', color: item.color || 'amber' })],
      ['插入 Typst', 'file-input', () => insertAnnotation(item)],
      ['删除批注', 'trash-2', action(() => deleteAnnotation(item))],
    ]) {
      const control = button(undefined, handler, icon === 'trash-2' ? 'icon danger' : 'icon');
      const glyph = element('i');
      glyph.dataset.lucide = icon;
      control.title = label;
      control.setAttribute('aria-label', label);
      control.append(glyph);
      controls.append(control);
    }
    heading.append(button('定位原文 · 第 ' + item.page + ' 页', action(() => jump(item)), 'jump'), controls);
    const tag = annotationTag(item.kind, item.color);
    node.append(heading);
    if (tag || item.kind === 'note') node.append(element('strong', tag || item.title || '便签', 'annotation-tag'));
    if (item.quote) node.append(element('p', item.quote, 'annotation-quote'));
    if (item.comment) node.append(item.kind === 'note'
      ? markdownBody(item.comment, 'annotation-comment')
      : element('p', item.comment, 'annotation-comment'));
    return node;
  }));
  if (!visible.length) $('annotations').append(element('p', '暂无批注', 'muted'));
  icons();
}

function updateToolbar() {
  hideAnnotationTools();
  updatePageControls();
  $('zoom-in').disabled = !viewer || scale >= maximumPdfScale;
  $('zoom-out').disabled = !viewer || scale <= minimumPdfScale;
  $('fit-window').disabled = !viewer;
  $('mark').disabled = !capture;
  $('add-page-note').disabled = !viewer;
  if (!viewer) setPageNotePlacement(false);
  $('convert').disabled = !viewer || busy;
  $('ask-paper').disabled = !viewer;
  $('insert-page').disabled = !viewer || !activeDocument || generatedDocument || busy;
}

function updatePageControls() {
  $('page-number').textContent = viewer ? pageNumber + ' / ' + viewer.numPages : '–';
  $('page-input').disabled = !pages.length;
  if (document.activeElement !== $('page-input')) $('page-input').value = viewer ? String(pageNumber) : '';
  $('page-total').textContent = viewer ? '/ ' + viewer.numPages : '';
  $('previous').disabled = !pages.length || pageNumber <= 1;
  $('next').disabled = !pages.length || pageNumber >= viewer.numPages;
  $('return-jump').disabled = !pages.length || !pdfJumpHistory.get(resource?.id)?.length;
}

function rememberReadingPosition() {
  const tab = readingTabs.get(paperId);
  const frame = pages[pageNumber - 1];
  if (!tab || !frame?.offsetHeight || !readerScroll.clientHeight) return;
  tab.resourceId = resource.id;
  tab.page = pageNumber;
  tab.scale = scale;
  tab.offset = Math.max(0, (readerScroll.scrollTop - frame.offsetTop) / frame.offsetHeight);
  tab.left = readerScroll.scrollLeft;
}

function loadReadingSession(session) {
  readingSessionKey = 'paperlink.reader:' + library.directory;
  if (session) savedSession = JSON.stringify(session);
  try {
    session ??= JSON.parse(localStorage.getItem(readingSessionKey));
    if (Array.isArray(session?.tabs)) {
      for (const [id, saved] of session.tabs) readingTabs.set(id, saved);
      lastReadingTab = session.active;
    }
    if (session?.zoom >= 0.65 && session.zoom <= 1.8) setInterfaceScale(session.zoom);
  } catch {
    // The reading session also works without persistent browser storage.
  }
}

function saveReadingSession() {
  if (!readingSessionKey) return;
  clearTimeout(readingSaveTimer);
  rememberReadingPosition();
  const snapshot = JSON.stringify({
    tabs: [...readingTabs], active: paperId ?? lastReadingTab, zoom: interfaceScale,
  });
  if (snapshot === savedSession) return;
  try {
    localStorage.setItem(readingSessionKey, snapshot);
  } catch {
    // The local PaperLink service also saves the session.
  }
  savedSession = snapshot;
  void fetch('/api/reading-session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: snapshot,
    keepalive: snapshot.length < 16000,
  }).then(response => {
    if (!response.ok && savedSession === snapshot) savedSession = undefined;
  }).catch(() => {
    if (savedSession === snapshot) savedSession = undefined;
  });
}

function updateReadingCount() {
  $('reader-count').textContent = readingTabs.size;
  $('show-reader').title = '已打开 ' + readingTabs.size + ' 篇文献';
}

function renderReadingTabs() {
  updateReadingCount();
  tabDetails.hidden = true;
  const papers = new Map(library.papers.map(paper => [paper.id, paper]));
  readerTabs.replaceChildren();
  for (const id of readingTabs.keys()) {
    const paper = papers.get(id);
    if (!paper) continue;
    const tab = element('div', undefined, 'reader-tab');
    const title = button('', action(() => selectReadingTab(id, true)), 'reader-tab-title');
    title.append(element('span', paper.title));
    if (id === paperId) title.setAttribute('aria-current', 'true');
    const close = button('', action(() => closeReadingTab(id)), 'icon reader-tab-close');
    close.setAttribute('aria-label', '关闭 ' + paper.title);
    const icon = element('i');
    icon.dataset.lucide = 'x';
    close.append(icon);
    const showDetails = () => {
      if (readerTabs.clientWidth === 0) return;
      tabDetails.replaceChildren(
        element('strong', paper.title),
        element('p', '作者 · ' + (paper.authors || paper.first_author || '—')),
        element('p', '发表日期 · ' + (paper.published || paper.year || '—')),
      );
      tabDetails.hidden = false;
      const rect = tab.getBoundingClientRect();
      tabDetails.style.top = rect.bottom + 5 + 'px';
      tabDetails.style.left = Math.max(8, Math.min(rect.left, document.documentElement.clientWidth - tabDetails.offsetWidth - 8)) + 'px';
    };
    title.addEventListener('focus', () => {
      if (title.matches(':focus-visible')) showDetails();
    });
    title.addEventListener('blur', () => { tabDetails.hidden = true; });
    tab.addEventListener('pointerenter', showDetails);
    tab.addEventListener('pointerleave', () => { tabDetails.hidden = true; });
    tab.append(title, close);
    readerTabs.append(tab);
  }
  if (!readerTabs.childElementCount) readerTabs.append(element('span', '无打开的文献', 'reader-tabs-empty'));
  const current = readerTabs.querySelector('[aria-current]')?.parentElement;
  if (current && readerTabs.clientWidth) {
    const tab = current.getBoundingClientRect();
    const bar = readerTabs.getBoundingClientRect();
    readerTabs.scrollLeft += Math.min(0, tab.left - bar.left - 4) + Math.max(0, tab.right - bar.right + 4);
  }
  icons();
}

async function selectReadingTab(id, restoreFocus = false) {
  if (id === paperId && !readerNeedsRefresh) return;
  if (id !== paperId && location.hash) history.replaceState(null, '', location.pathname + location.search);
  const opening = openPaper(id);
  if (restoreFocus) readerTabs.querySelector('[aria-current]')?.focus({ preventScroll: true });
  await opening;
}

async function closeReadingTab(id) {
  const order = [...readingTabs.keys()];
  const index = order.indexOf(id);
  readingTabs.delete(id);
  if (id === paperId) {
    const opening = selectReadingTab(order[index + 1] ?? order[index - 1], true);
    if (!readingTabs.size) showView('library');
    await opening;
  } else {
    renderReadingTabs();
    saveReadingSession();
  }
}

async function openPaper(id, chosen, page) {
  rememberReadingPosition();
  readerNeedsRefresh = false;
  const previous = documentRequest;
  documentRequest = undefined;
  const token = ++renderId;
  if (id && !readingTabs.has(id)) readingTabs.set(id, {});
  const tab = readingTabs.get(id);
  paperId = id;
  const pdfs = library.resources.filter(row => row.paper_id === id && row.kind === 'pdf');
  resource = chosen === null ? undefined : chosen || pdfs.find(row => row.id === tab?.resourceId) ||
    pdfs.find(row => row.role !== 'previous');
  if (termExplanation?.resourceId !== resource?.id) closeTermExplanation();
  const saved = page === undefined && resource && tab?.resourceId === resource.id ? tab : undefined;
  if (tab) Object.assign(tab, { resourceId: resource?.id, page: page ?? saved?.page ?? 1,
    offset: saved?.offset ?? 0, scale: saved?.scale, left: saved?.left ?? 0 });
  viewer = undefined;
  clearPages();
  pageSizes = new Map();
  capture = undefined;
  selectedId = undefined;
  pageNumber = tab?.page ?? 1;
  scale = tab?.scale ?? 1;
  $('file').textContent = resource?.location.split(/[\\/]/).at(-1) || (id ? '未关联 PDF' : '原文 PDF');
  $('pdf-empty').hidden = !id || Boolean(resource);
  renderReadingTabs();
  saveReadingSession();
  renderLibrary();
  renderInfo();
  renderDocuments();
  renderAnnotations();
  updateToolbar();
  if (previous) await previous.destroy();
  if (token !== renderId || !resource) return;
  documentRequest = getDocument({
    url: '/api/files/' + encodeURIComponent(resource.id),
    cMapUrl: '/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
  });
  const pdf = await documentRequest.promise.catch(error => {
    if (token === renderId) throw error;
  });
  if (token !== renderId) return;
  viewer = pdf;
  pageNumber = Math.max(1, Math.min(viewer.numPages, pageNumber));
  const layout = layoutPages(tab.offset, tab.scale === undefined);
  const layoutToken = renderId;
  await layout;
  if (layoutToken === renderId) {
    readerScroll.scrollLeft = tab.left;
    saveReadingSession();
  }
}

function readingArea() {
  const padding = getComputedStyle(readerScroll);
  return {
    width: readerScroll.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight),
    height: readerScroll.clientHeight - parseFloat(padding.paddingTop) - parseFloat(padding.paddingBottom),
  };
}

function clearPage(entry) {
  entry.canvasTask?.cancel();
  entry.textTask?.cancel();
  entry.frame.replaceChildren();
}

function clearPages() {
  for (const entry of renderedPages.values()) clearPage(entry);
  renderedPages.clear();
  pages = [];
  $('page').replaceChildren();
}

function sizeFrame(frame, size) {
  frame.style.width = size.width + 'px';
  frame.style.height = size.height + 'px';
}

async function layoutPages(offset = 0, useDefaultScale = false) {
  const token = ++renderId;
  const target = pageNumber;
  clearPages();
  capture = undefined;
  updateToolbar();
  const page = await viewer.getPage(target).catch(error => {
    if (token === renderId) throw error;
  });
  if (token !== renderId) return;
  const estimate = page.getViewport({ scale: 1 });
  if (useDefaultScale) {
    scale = Math.min(maximumPdfScale, readingArea().width * 0.8 / estimate.width);
    if (scale <= 0) scale = 1;
    readingTabs.get(paperId).scale = scale;
    updateToolbar();
  }
  pageSizes.set(target, estimate);
  pages = Array.from({ length: viewer.numPages }, (_, index) => {
    const frame = element('div', undefined, 'pdf-page');
    frame.dataset.page = index + 1;
    const size = pageSizes.get(index + 1) || estimate;
    sizeFrame(frame, { width: size.width * scale, height: size.height * scale });
    return frame;
  });
  $('page').append(...pages);
  await goToPage(target, offset);
  if (token === renderId) readerScroll.scrollLeft = 0;
}

async function drawPage(number, entry) {
  try {
    const page = await viewer.getPage(number);
    if (renderedPages.get(number) !== entry) return;
    const view = page.getViewport({ scale });
    pageSizes.set(number, page.getViewport({ scale: 1 }));
    const { frame } = entry;
    sizeFrame(frame, view);
    frame.style.setProperty('--total-scale-factor', view.scale * view.userUnit);
    const ratio = Math.min(Math.max(2, (window.devicePixelRatio || 1) * interfaceScale),
      8192 / Math.max(view.width, view.height), Math.sqrt(12_000_000 / (view.width * view.height)));
    const canvas = element('canvas');
    canvas.width = Math.ceil(view.width * ratio);
    canvas.height = Math.ceil(view.height * ratio);
    canvas.style.width = view.width + 'px';
    canvas.style.height = view.height + 'px';
    const markers = element('div', undefined, 'markers');
    entry.viewport = view;
    entry.markers = markers;
    frame.append(canvas, markers);
    renderPageMarkers(number, entry);
    entry.canvasTask = page.render({ canvas, viewport: view, transform: [ratio, 0, 0, ratio, 0, 0] });
    entry.textTask = new TextLayerBuilder({
      pdfPage: page,
      onAppend: text => frame.append(text),
    });
    const links = page.getAnnotations({ intent: 'display' }).then(annotations => {
      entry.links = annotations.filter(item => item.subtype === 'Link' && item.rect &&
        (item.dest || /^https?:\/\//i.test(item.url || '')));
    }).catch(() => {});
    await Promise.all([entry.canvasTask.promise,
      entry.textTask.render({ viewport: view, textContentParams: { includeMarkedContent: false } }), links]);
  } catch (error) {
    if (renderedPages.get(number) !== entry) return;
    renderedPages.delete(number);
    clearPage(entry);
    throw error;
  }
}

function ensurePage(number) {
  if (!renderedPages.has(number)) {
    const entry = { frame: pages[number - 1] };
    renderedPages.set(number, entry);
    entry.ready = drawPage(number, entry);
  }
  return renderedPages.get(number).ready;
}

function pageAtOffset(offset) {
  let low = 0;
  let high = pages.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const frame = pages[middle];
    if (offset > frame.offsetTop + frame.offsetHeight) low = middle + 1;
    else high = middle;
  }
  return low + 1;
}

function loadNearby() {
  const top = readerScroll.scrollTop;
  const bottom = top + readerScroll.clientHeight;
  const first = Math.max(1, pageAtOffset(top) - 1);
  const last = Math.min(pages.length, pageAtOffset(bottom) + 1);
  for (const [number, entry] of renderedPages) {
    if (number >= first && number <= last || number === pageNumber || entry.frame.contains(window.getSelection().anchorNode)) continue;
    renderedPages.delete(number);
    clearPage(entry);
  }
  for (let number = first; number <= last; number++) ensurePage(number).catch(error => status(error.message));
}

async function goToPage(number, fraction = 0) {
  if (!pages.length) return;
  const frame = pages[number - 1];
  hideAnnotationTools();
  pageNumber = number;
  updatePageControls();
  readerScroll.scrollTop = frame.offsetTop + frame.offsetHeight * fraction;
  const ready = ensurePage(number);
  loadNearby();
  await ready;
}

async function followPdfDestination(destination) {
  const document = viewer;
  const token = renderId;
  const originPage = pageAtOffset(readerScroll.scrollTop);
  const originFrame = pages[originPage - 1];
  const origin = {
    page: originPage,
    offset: (readerScroll.scrollTop - originFrame.offsetTop) / originFrame.offsetHeight,
    left: readerScroll.scrollLeft / scale,
  };
  const target = typeof destination === 'string' ? await document.getDestination(destination) : destination;
  if (!target || token !== renderId) return;
  const [reference, kind, first, second, , upper] = target;
  const index = Number.isInteger(reference) ? reference : await document.getPageIndex(reference);
  if (token !== renderId || !pages[index]) return;
  const history = pdfJumpHistory.get(resource.id) || [];
  history.push(origin);
  pdfJumpHistory.set(resource.id, history);
  await goToPage(index + 1);
  const entry = renderedPages.get(index + 1);
  if (token !== renderId || !entry?.viewport) return;
  const x = ['XYZ', 'FitV', 'FitBV', 'FitR'].includes(kind?.name) ? first : null;
  const y = ['FitH', 'FitBH'].includes(kind?.name) ? first :
    kind?.name === 'XYZ' ? second : kind?.name === 'FitR' ? upper : null;
  if (!Number.isFinite(x) && !Number.isFinite(y)) return;
  const view = entry.viewport;
  const [left, top] = view.convertToViewportPoint(x ?? view.viewBox[0], y ?? view.viewBox[3]);
  const box = entry.frame.getBoundingClientRect();
  const bounds = readerScroll.getBoundingClientRect();
  if (Number.isFinite(y)) readerScroll.scrollTop = entry.frame.offsetTop + Math.max(0, top - 12);
  if (Number.isFinite(x) && (box.left + left * interfaceScale < bounds.left ||
      box.left + left * interfaceScale > bounds.right)) {
    readerScroll.scrollLeft += (box.left - bounds.left) / interfaceScale + left - 12;
  }
}

async function returnFromPdfJump() {
  const origin = pdfJumpHistory.get(resource?.id)?.pop();
  if (!origin || !pages[origin.page - 1]) {
    updatePageControls();
    return;
  }
  const token = renderId;
  await goToPage(origin.page, origin.offset);
  if (token !== renderId) return;
  const frame = pages[origin.page - 1];
  readerScroll.scrollTop = frame.offsetTop + frame.offsetHeight * origin.offset;
  readerScroll.scrollLeft = scale * origin.left;
}

function openPdfLink(event, frame) {
  const entry = renderedPages.get(Number(frame.dataset.page));
  if (!entry?.links?.length) return false;
  const box = frame.getBoundingClientRect();
  const [x, y] = entry.viewport.convertToPdfPoint(
    (event.clientX - box.left) / interfaceScale, (event.clientY - box.top) / interfaceScale);
  const link = entry.links.find(({ rect: [left, bottom, right, top] }) =>
    x >= left && x <= right && y >= bottom && y <= top);
  if (!link) return false;
  window.getSelection().removeAllRanges();
  if (link.dest) void action(() => followPdfDestination(link.dest))();
  else window.open(link.url, '_blank', 'noopener,noreferrer');
  return true;
}

async function zoomTo(value, alignPage = false, pointer) {
  const tab = readingTabs.get(paperId);
  if (!viewer || !tab) return;
  if (scale === value) {
    if (alignPage) {
      readerScroll.scrollLeft = 0;
      await goToPage(pageNumber);
      saveReadingSession();
    }
    return;
  }
  if (pointer && pages.length) {
    const stack = $('page').getBoundingClientRect();
    const number = pageAtOffset((pointer.clientY - stack.top) / interfaceScale);
    const frame = pages[number - 1];
    const before = frame.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (pointer.clientX - before.left) / before.width));
    const y = Math.max(0, Math.min(1, (pointer.clientY - before.top) / before.height));
    const factor = value / scale;
    ++renderId;
    hideAnnotationTools();
    capture = undefined;
    scale = value;
    for (const entry of renderedPages.values()) clearPage(entry);
    renderedPages.clear();
    for (const page of pages) {
      sizeFrame(page, {
        width: Number.parseFloat(page.style.width) * factor,
        height: Number.parseFloat(page.style.height) * factor,
      });
    }
    const after = frame.getBoundingClientRect();
    readerScroll.scrollLeft += (after.left - before.left + x * (after.width - before.width)) / interfaceScale;
    readerScroll.scrollTop += (after.top - before.top + y * (after.height - before.height)) / interfaceScale;
    updateToolbar();
    loadNearby();
    saveReadingSession();
    return;
  }
  rememberReadingPosition();
  scale = value;
  tab.scale = value;
  if (alignPage) tab.offset = 0;
  const layout = layoutPages(tab.offset);
  const token = renderId;
  saveReadingSession();
  await layout;
  if (token !== renderId) return;
  saveReadingSession();
}

async function fitWindow() {
  if (!viewer) return;
  const target = pageNumber;
  const token = renderId;
  const page = await viewer.getPage(target).catch(error => {
    if (token === renderId) throw error;
  });
  if (token !== renderId || target !== pageNumber) return;
  const { width, height } = page.getViewport({ scale: 1 });
  const { width: availableWidth, height: availableHeight } = readingArea();
  if (availableWidth > 0 && availableHeight > 0) {
    await zoomTo(Math.min(maximumPdfScale, availableWidth / width, availableHeight / height), true);
  }
}

function setInterfaceScale(value) {
  interfaceScale = value;
  document.documentElement.style.zoom = value;
  document.documentElement.style.setProperty('--interface-scale', value);
}

document.addEventListener('wheel', event => {
  const direction = Math.sign(event.deltaY || event.deltaX);
  if (!direction) return;
  if (event.ctrlKey) {
    event.preventDefault();
    setInterfaceScale(Math.min(1.8, Math.max(0.65, interfaceScale * 1.08 ** -direction)));
    saveReadingSession();
  } else if (event.shiftKey && readerScroll.contains(event.target)) {
    event.preventDefault();
    const floor = Math.min(scale, minimumPdfScale);
    void action(() => zoomTo(Math.min(maximumPdfScale, Math.max(floor, scale * 1.12 ** -direction)), false, event))();
  }
}, { passive: false });
window.addEventListener('pagehide', saveReadingSession);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveReadingSession();
});
document.addEventListener('contextmenu', event => event.preventDefault());

let pan;
readerScroll.addEventListener('pointerdown', event => {
  if (event.button !== 2 || !pages.length) return;
  event.preventDefault();
  event.stopPropagation();
  hideAnnotationTools();
  pan = {
    id: event.pointerId, x: event.clientX, y: event.clientY,
    left: readerScroll.scrollLeft, top: readerScroll.scrollTop,
  };
  readerScroll.setPointerCapture(event.pointerId);
  readerScroll.classList.add('panning');
});
readerScroll.addEventListener('pointermove', event => {
  if (pan?.id !== event.pointerId) return;
  if (!(event.buttons & 2)) {
    readerScroll.releasePointerCapture(event.pointerId);
    return;
  }
  readerScroll.scrollLeft = pan.left + (pan.x - event.clientX) / interfaceScale;
  readerScroll.scrollTop = pan.top + (pan.y - event.clientY) / interfaceScale;
});
readerScroll.addEventListener('lostpointercapture', event => {
  if (pan?.id !== event.pointerId) return;
  pan = undefined;
  readerScroll.classList.remove('panning');
});

function renderMarkers() {
  for (const [number, entry] of renderedPages) renderPageMarkers(number, entry);
}

function mergeMarkerRects(rects, viewportScale) {
  // A PDF.js selection can return nested boxes for the same horizontal span.
  const bySpan = Map.groupBy(rects, rect => rect.left + ':' + rect.right);
  const unique = [...bySpan.values()].flatMap(group => group.filter((rect, index) =>
    !group.some((other, otherIndex) => other.top <= rect.top && other.bottom >= rect.bottom &&
      (other.top < rect.top || other.bottom > rect.bottom || otherIndex < index))));
  const lines = [];
  for (const rect of unique.sort((a, b) => a.left - b.left)) {
    const line = lines.find(candidate => {
      const overlap = Math.min(candidate.bottom, rect.bottom) - Math.max(candidate.top, rect.top);
      const textHeight = Math.min(candidate.bottom - candidate.top, rect.bottom - rect.top);
      const gap = Math.max(viewportScale, textHeight * 0.55);
      return overlap >= 0.7 * textHeight && rect.left <= candidate.right + gap;
    });
    if (line) {
      line.right = Math.max(line.right, rect.right);
      line.top = Math.min(line.top, rect.top);
      line.bottom = Math.max(line.bottom, rect.bottom);
    } else {
      lines.push(rect);
    }
  }
  return lines;
}

function renderPageMarkers(number, { markers, viewport }) {
  if (!markers || !viewport) return;
  const marks = library.annotations.filter(item => item.page === number && item.resourceId === resource?.id);
  markers.replaceChildren(...marks.flatMap(item => {
    if (item.kind === 'note') {
      const [x, y] = viewport.convertToViewportPoint(...item.rects[0].slice(0, 2));
      const pin = button(undefined, () => {
        if (!placingPageNote) activateMark(item, pin.getBoundingClientRect(), []);
      }, 'icon marker page-note' + (item.id === selectedId ? ' active' : ''));
      pin.dataset.annotationId = item.id;
      pin.title = item.title || '打开便签';
      pin.setAttribute('aria-label', item.title ? '打开便签 · ' + item.title : '打开便签');
      const glyph = element('i');
      glyph.dataset.lucide = 'sticky-note';
      pin.append(glyph);
      pin.style.left = Math.max(0, Math.min(x, viewport.width - 22)) + 'px';
      pin.style.top = Math.max(0, Math.min(y, viewport.height - 22)) + 'px';
      return [pin];
    }
    const underline = item.kind === 'underline';
    const rects = item.rects.map(rect => {
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(rect);
      return {
        left: Math.min(x1, x2), top: Math.min(y1, y2),
        right: Math.max(x1, x2), bottom: Math.max(y1, y2),
      };
    });
    const lines = mergeMarkerRects(rects, viewport.scale);
    const highlightHeight = lines.reduce((height, rect) => Math.max(height, rect.bottom - rect.top), 0);
    return lines.map(rect => {
      const node = element('div', undefined, item.id === selectedId ? 'marker active' : 'marker');
      node.classList.add(underline ? 'underline' : 'highlight');
      node.dataset.annotationId = item.id;
      node.dataset.color = item.color;
      node.style.setProperty('--mark-color', (annotationColors[item.color] || annotationColors.amber)[1]);
      const height = underline ? rect.bottom - rect.top : highlightHeight;
      Object.assign(node.style, {
        left: rect.left + 'px', top: (rect.bottom - height) + 'px',
        width: (rect.right - rect.left) + 'px', height: height + 'px',
      });
      return node;
    });
  }));
  if (marks.some(item => item.kind === 'note')) icons();
}

function hideAnnotationTools() {
  finishInlineComment();
  inlineMark = undefined;
  annotationTools.hidden = true;
}

function updateAnnotationTools() {
  for (const node of $('annotation-colors').children) {
    const color = node.dataset.color;
    const tag = annotationTag(inlineMark.kind, color);
    node.hidden = !tag && color !== inlineMark.color;
    const label = annotationColors[color][0] + (tag ? ' · ' + tag : '');
    node.title = label;
    node.setAttribute('aria-label', label);
  }
  for (const node of annotationTools.querySelectorAll('[data-kind], [data-color]')) {
    node.setAttribute('aria-pressed', node.dataset.kind === inlineMark.kind || node.dataset.color === inlineMark.color);
  }
}

function showAnnotationTools(rect, item, candidates = []) {
  finishInlineComment();
  inlineMark = {
    item, candidates, rect, selection: item ? undefined : capture,
    kind: item?.kind || 'highlight',
    color: item ? item.color || 'amber' : 'red',
  };
  renderAnnotationTools();
}

function renderAnnotationTools() {
  const { rect, item, candidates } = inlineMark;
  const note = item?.kind === 'note';
  annotationTools.setAttribute('aria-label', note ? '页面便签' : '选区批注');
  if (!note) updateAnnotationTools();
  for (const control of annotationTools.querySelectorAll('[data-kind], #annotation-colors, #explain-term')) {
    control.hidden = note;
  }
  annotationTools.classList.toggle('page-note-tools', note);
  const previewing = note && !inlineMark.editingNote;
  inlineNotePreview.hidden = !previewing;
  inlineNoteTitle.hidden = !note || previewing;
  inlineCommentEditor.hidden = previewing;
  $('edit-page-note').hidden = !previewing;
  $('preview-page-note').hidden = !note || previewing;
  inlineCommentEditor.placeholder = note ? 'Markdown 正文' : '添加评论…';
  inlineCommentEditor.setAttribute('aria-label', note ? '便签正文' : '编辑批注评论');
  $('delete-annotation').hidden = !item;
  const chooser = $('annotation-choice');
  const choiceField = $('annotation-choice-field');
  choiceField.hidden = candidates.length < 2;
  chooser.replaceChildren(...candidates.map((candidate, index) => {
    const excerpt = (candidate.quote || '').replace(/\s+/g, ' ').trim();
    const option = element('option', (index + 1) + ' · ' + excerpt);
    option.value = candidate.id;
    return option;
  }));
  if (item && !choiceField.hidden) {
    chooser.value = item.id;
    chooser.title = chooser.selectedOptions[0]?.textContent || '';
    const quote = $('annotation-choice-quote');
    quote.textContent = chooser.title;
    quote.dataset.color = item.color;
    quote.style.setProperty('--mark-color', (annotationColors[item.color] || annotationColors.amber)[1]);
  }
  if (!inlineCommentEdit) {
    const pending = unsavedInlineComments.get(item?.id);
    inlineNoteTitle.value = pending?.title ?? item?.title ?? '';
    inlineCommentEditor.value = pending?.comment ?? item?.comment ?? '';
  }
  const previewTitle = $('inline-note-preview-title');
  previewTitle.textContent = previewing ? inlineNoteTitle.value : '';
  previewTitle.hidden = !previewTitle.textContent;
  if (previewing) {
    const body = markdownBody(inlineCommentEditor.value || '空便签', '', node => {
      if (!annotationTools.hidden && !inlineNotePreview.hidden && inlineNotePreview.contains(node)) {
        placeAnnotationTools(inlineMark.rect);
      }
    });
    inlineNotePreview.replaceChildren(body);
  } else {
    inlineNotePreview.replaceChildren();
  }
  placeAnnotationTools(rect);
}

function placeAnnotationTools(rect) {
  const comment = inlineNotePreview.hidden ? inlineCommentEditor : inlineNotePreview;
  annotationTools.style.removeProperty('--inline-comment-height');
  annotationTools.hidden = false;
  const { width, height } = annotationTools.getBoundingClientRect();
  const gap = 8;
  const maxX = innerWidth - width - gap;
  const maxY = innerHeight - height - gap;
  let x = Math.max(gap, Math.min((rect.left + rect.right - width) / 2, maxX));
  let y = Math.max(gap, rect.bottom + gap);
  if (y > maxY) {
    if (rect.right + gap <= maxX) x = rect.right + gap;
    else if (rect.left - width - gap >= gap) x = rect.left - width - gap;
    else {
      const above = rect.top - 2 * gap;
      const below = maxY + height - y;
      const useBelow = below >= above;
      const available = useBelow ? below : above;
      const commentHeight = comment.getBoundingClientRect().height;
      if (available < height - commentHeight + 30 * interfaceScale) {
        hideAnnotationTools();
        return;
      }
      if (available < height) {
        annotationTools.style.setProperty('--inline-comment-height',
          Math.floor((available - height + commentHeight) / interfaceScale) + 'px');
      }
      if (!useBelow) y = rect.top - gap - annotationTools.getBoundingClientRect().height;
      annotationTools.style.left = x / interfaceScale + 'px';
      annotationTools.style.top = y / interfaceScale + 'px';
      return;
    }
    y = Math.max(gap, Math.min(rect.top, maxY));
  }
  annotationTools.style.left = x / interfaceScale + 'px';
  annotationTools.style.top = y / interfaceScale + 'px';
}

function readSelection() {
  if ($('capture').open || inlineCommentEdit || placingPageNote) return;
  const selection = window.getSelection();
  const anchor = selection.anchorNode;
  const layer = (anchor instanceof Element ? anchor : anchor?.parentElement)?.closest('.textLayer');
  const number = Number(layer?.parentElement.dataset.page);
  const viewport = renderedPages.get(number)?.viewport;
  capture = undefined;
  if (layer && viewport && selection.rangeCount && !selection.isCollapsed &&
      layer.contains(selection.anchorNode) && layer.contains(selection.focusNode)) {
    const quote = selection.toString().trim();
    const frame = layer.getBoundingClientRect();
    const rects = [...selection.getRangeAt(0).getClientRects()]
      .filter(rect => rect.width > 1 && rect.height > 1)
      .map(rect => [
        ...viewport.convertToPdfPoint((rect.left - frame.left) / interfaceScale, (rect.top - frame.top) / interfaceScale),
        ...viewport.convertToPdfPoint((rect.right - frame.left) / interfaceScale, (rect.bottom - frame.top) / interfaceScale),
      ]);
    if (quote && rects.length) capture = { resourceId: resource.id, page: number, quote, rects };
  }
  $('mark').disabled = !capture;
  if (!capture || selectingText) {
    if (!inlineMark?.item) hideAnnotationTools();
    return;
  }
  if (!inlineMark) showAnnotationTools(selection.getRangeAt(0).getBoundingClientRect());
}

function applyStyle(changes, editComment = false) {
  const draft = inlineMark;
  if (!draft) return;
  return queueAnnotation(async () => {
    const isNew = !draft.item;
    const item = await saveAnnotation(draft, changes);
    if (inlineMark !== draft) return;
    Object.assign(draft, { kind: item.kind, color: item.color });
    const index = draft.candidates.findIndex(candidate => candidate.id === item.id);
    if (index >= 0) draft.candidates[index] = item;
    window.getSelection().removeAllRanges();
    focusAnnotation(item);
    renderAnnotationTools();
    if (isNew || editComment) startInlineComment();
  });
}

for (const [color, [label, hex]] of Object.entries(annotationColors)) {
  const swatch = button('', action(() => applyStyle({ color }, color === 'rainbow')));
  swatch.dataset.color = color;
  swatch.title = label;
  swatch.setAttribute('aria-label', label);
  swatch.style.setProperty('--mark-color', hex);
  $('annotation-colors').append(swatch);
}
for (const control of annotationTools.querySelectorAll('[data-kind]')) {
  control.addEventListener('click', action(() => {
    if (!inlineMark) return;
    const { kind } = control.dataset;
    const color = kind === inlineMark.kind || Object.hasOwn(annotationTags[kind], inlineMark.color)
      ? inlineMark.color : 'red';
    return applyStyle({ kind, color });
  }));
}
annotationTools.addEventListener('mousedown', event => {
  if (event.target.closest('button')) event.preventDefault();
});
annotationTools.addEventListener('pointerdown', event => {
  if (inlineCommentEdit && event.target.closest('button, select')) document.activeElement?.blur();
});
function pdfCaretAtPoint(layer, x, y) {
  const hit = document.caretRangeFromPoint(x, y);
  const target = document.elementFromPoint(x, y)?.closest('span[role="presentation"]');
  if (target && hit?.startContainer.parentElement === target && layer.contains(target)) {
    return { node: hit.startContainer, offset: hit.startOffset };
  }

  // A PDF text layer is absolutely positioned. The browser can resolve blank
  // space to a text run far away in the PDF's drawing order.
  let nearest;
  for (const span of layer.querySelectorAll('span[role="presentation"]')) {
    const node = span.firstChild;
    if (node?.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
    const box = span.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const dx = Math.max(box.left - x, x - box.right, 0);
    const dy = Math.max(box.top - y, y - box.bottom, 0);
    if (dy > box.height * 0.75 || dx > box.height * 3) continue;
    const distance = Math.hypot(dx, dy * 4);
    if (!nearest || distance < nearest.distance) nearest = { node, box, distance };
  }
  if (!nearest) return null;
  const { node, box } = nearest;
  const rtl = getComputedStyle(node.parentElement).direction === 'rtl';
  if (x <= box.left) return { node, offset: rtl ? node.length : 0 };
  if (x >= box.right) return { node, offset: rtl ? 0 : node.length };
  const inside = document.caretRangeFromPoint(x, (box.top + box.bottom) / 2);
  if (inside?.startContainer === node) return { node, offset: inside.startOffset };
  return { node, offset: (x > box.left + box.width / 2) !== rtl ? node.length : 0 };
}

let pdfDragAnchor;
let pdfDragScrollFrame;

function extendPdfSelection(anchor, x, y) {
  const layer = document.elementFromPoint(x, y)?.closest('.textLayer');
  if (!anchor.layer.isConnected || layer !== anchor.layer) return;
  const focus = pdfCaretAtPoint(layer, x, y);
  if (focus) window.getSelection().setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
}

function scrollPdfDrag(anchor, x, y) {
  const box = readerScroll.getBoundingClientRect();
  if (x < box.left || x >= box.right) return;
  const edge = 20;
  const delta = y < box.top + edge ? y - box.top - edge :
    Math.max(0, y - box.bottom + edge);
  if (!delta || pdfDragAnchor !== anchor || !anchor.layer.isConnected) return;
  const previous = readerScroll.scrollTop;
  readerScroll.scrollTop += Math.max(-24, Math.min(24, delta));
  if (readerScroll.scrollTop === previous) return;
  extendPdfSelection(anchor, x, Math.max(box.top + 1, Math.min(box.bottom - 1, y)));
  pdfDragScrollFrame = requestAnimationFrame(() => scrollPdfDrag(anchor, x, y));
}

document.addEventListener('selectionchange', readSelection);
document.addEventListener('pointerdown', event => {
  pdfDragAnchor = undefined;
  if (annotationTools.contains(event.target) || event.target.closest('#mark')) return;
  hideAnnotationTools();
  const layer = event.target.closest('.textLayer');
  selectingText = Boolean(layer);
  const frame = event.target.closest('.pdf-page');
  pagePress = event.button === 0 && frame ?
    { x: event.clientX, y: event.clientY, frame, link: event.ctrlKey || event.metaKey } : undefined;
  if (!placingPageNote && layer && pagePress && !pagePress.link && !event.shiftKey && event.pointerType === 'mouse') {
    pagePress.customSelection = true;
    const caret = pdfCaretAtPoint(layer, event.clientX, event.clientY);
    if (caret) pdfDragAnchor = { ...caret, layer };
  }
});
document.addEventListener('mousedown', event => {
  if (placingPageNote && event.button === 0 && event.target.closest('.pdf-page')) {
    event.preventDefault();
    return;
  }
  if (!pagePress?.customSelection || event.button !== 0) return;
  if (event.detail > 1) {
    pdfDragAnchor = undefined;
    return;
  }
  event.preventDefault();
  window.getSelection().removeAllRanges();
});
document.addEventListener('mousemove', event => {
  const anchor = pdfDragAnchor;
  if (!anchor || event.buttons !== 1 ||
      Math.hypot(event.clientX - pagePress.x, event.clientY - pagePress.y) <= 4) return;
  const { clientX: x, clientY: y } = event;
  cancelAnimationFrame(pdfDragScrollFrame);
  extendPdfSelection(anchor, x, y);
  scrollPdfDrag(anchor, x, y);
});
document.addEventListener('pointerup', event => {
  pdfDragAnchor = undefined;
  const press = pagePress;
  pagePress = undefined;
  const wasSelecting = selectingText;
  selectingText = false;
  if (press && press.frame === event.target.closest('.pdf-page') &&
      Math.hypot(event.clientX - press.x, event.clientY - press.y) <= 4) {
    if (placingPageNote) {
      void action(() => placePageNote(press.frame, event.clientX, event.clientY))();
      return;
    }
    if (event.target.closest('.page-note')) return;
    if (press.link && openPdfLink(event, press.frame)) return;
    if (window.getSelection().isCollapsed && selectMarkAt(event)) return;
  }
  if (wasSelecting) readSelection();
});
document.addEventListener('pointercancel', () => {
  pdfDragAnchor = undefined;
  selectingText = false;
  pagePress = undefined;
});
window.addEventListener('blur', () => {
  pdfDragAnchor = undefined;
  selectingText = false;
  pagePress = undefined;
});
document.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    setPageNotePlacement(false);
    hideAnnotationTools();
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
      event.key.toLowerCase() === 'z' && !event.target.closest?.('input, textarea, [contenteditable]') &&
      !$('capture').open) {
    event.preventDefault();
    if (!event.repeat) void action(undoAnnotation)();
  }
});
readerScroll.addEventListener('scroll', () => {
  hideAnnotationTools();
  if (scrollFrame !== undefined) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = undefined;
    if (!pages.length || !$('library-view').hidden) return;
    const top = readerScroll.scrollTop;
    const height = readerScroll.clientHeight;
    const max = readerScroll.scrollHeight - height;
    pageNumber = top <= 1 ? 1 : top >= max - 1 ? pages.length : pageAtOffset(top + height / 2);
    updatePageControls();
    loadNearby();
    clearTimeout(readingSaveTimer);
    readingSaveTimer = setTimeout(saveReadingSession, 250);
  });
});
window.addEventListener('resize', hideAnnotationTools);
function selectMarkAt(event) {
  const frame = event.target.closest('.pdf-page');
  if (!frame || !renderedPages.get(Number(frame.dataset.page))?.viewport) return false;
  const hits = new Map();
  const tolerance = event.pointerType === 'touch' ? 10 : 5;
  for (const node of frame.querySelectorAll('.marker:not(.page-note)')) {
    const box = node.getBoundingClientRect();
    const dx = Math.max(box.left - event.clientX, 0, event.clientX - box.right);
    const dy = Math.max(box.top - event.clientY, 0, event.clientY - box.bottom);
    const distance = Math.hypot(dx, dy);
    const id = node.dataset.annotationId;
    if (distance <= tolerance && (!hits.has(id) || distance < hits.get(id).distance)) {
      hits.set(id, { distance, box });
    }
  }
  if (!hits.size) return false;
  const candidates = library.annotations.filter(item => hits.has(item.id))
    .sort((a, b) => hits.get(a.id).distance - hits.get(b.id).distance);
  const item = candidates.find(candidate => candidate.id === selectedId &&
    hits.get(candidate.id).distance === hits.get(candidates[0].id).distance) || candidates[0];
  window.getSelection().removeAllRanges();
  activateMark(item, hits.get(item.id).box, candidates);
  return true;
}

function activateMark(item, box, candidates) {
  focusAnnotation(item);
  const sidebar = $('sidebar-sections');
  if (sidebar.scrollHeight > sidebar.clientHeight) {
    document.querySelector('.annotation.active')?.scrollIntoView({ block: 'nearest' });
  }
  const markers = pages[item.page - 1]?.querySelectorAll('.marker.active');
  if (markers?.length) {
    const bounds = Array.from(markers, marker => marker.getBoundingClientRect());
    box = {
      top: Math.min(...bounds.map(rect => rect.top)),
      bottom: Math.max(...bounds.map(rect => rect.bottom)),
      left: Math.min(...bounds.map(rect => rect.left)),
      right: Math.max(...bounds.map(rect => rect.right)),
    };
  }
  if (box) showAnnotationTools(box, item, candidates);
}

$('page').addEventListener('dblclick', event => {
  if (!placingPageNote && !event.target.closest('.page-note') && !event.ctrlKey && !event.metaKey) selectMarkAt(event);
});

function setPageNotePlacement(active) {
  placingPageNote = active;
  $('add-page-note').setAttribute('aria-pressed', active);
  readerScroll.classList.toggle('placing-page-note', active);
}

$('add-page-note').addEventListener('click', () => {
  setPageNotePlacement(!placingPageNote);
  if (placingPageNote) {
    hideAnnotationTools();
    window.getSelection().removeAllRanges();
    capture = undefined;
    $('mark').disabled = true;
  }
});

function placePageNote(frame, clientX, clientY) {
  const page = Number(frame.dataset.page);
  const entry = renderedPages.get(page);
  if (!entry?.viewport) return;
  setPageNotePlacement(false);
  const bounds = frame.getBoundingClientRect();
  const [x, y] = entry.viewport.convertToPdfPoint(
    (clientX - bounds.left) / interfaceScale, (clientY - bounds.top) / interfaceScale);
  const resourceId = resource.id;
  const token = renderId;
  return queueAnnotation(async () => {
    const item = await saveAnnotation({
      kind: 'note', color: 'amber',
      selection: { resourceId, page, rects: [[x, y, x, y]], quote: '' },
    }, {});
    if (token !== renderId) return;
    activateMark(item, undefined, []);
    if (inlineMark?.item?.id === item.id) {
      inlineMark.editingNote = true;
      renderAnnotationTools();
      startInlineComment(inlineNoteTitle);
    }
  });
}
$('annotation-choice').addEventListener('change', event => {
  if (!inlineMark) return;
  const { candidates, rect } = inlineMark;
  const item = candidates.find(candidate => candidate.id === event.currentTarget.value);
  if (item) activateMark(item, rect, candidates);
});

async function jump(item, updateHash = true, scroll = true) {
  const attachment = library.resources.find(row => row.id === item.resourceId);
  if (!attachment) throw new Error('批注关联的 PDF 路径已失效。');
  if (attachment.id !== resource?.id || !viewer) await openPaper(attachment.paper_id, attachment, item.page);
  if (!pages[item.page - 1]) throw new Error('找不到批注所在页。');
  if (scroll) await goToPage(item.page);
  focusAnnotation(item, updateHash);
  const marker = pages[item.page - 1]?.querySelector('.marker.active');
  if (scroll && marker) {
    const box = marker.getBoundingClientRect();
    const bounds = readerScroll.getBoundingClientRect();
    readerScroll.scrollTop += (box.top + box.height / 2 - bounds.top) / interfaceScale - readerScroll.clientHeight * 0.4;
    if (box.left < bounds.left || box.right > bounds.right) {
      readerScroll.scrollLeft += (box.left + box.width / 2 - bounds.left) / interfaceScale - readerScroll.clientWidth / 2;
    }
  }
}

function focusAnnotation(item, updateHash = true) {
  selectedId = item.id;
  renderMarkers();
  renderAnnotations();
  annotationPanel.open = true;
  if (updateHash) history.replaceState(null, '', '#' + annotationLocation(item));
}

function annotationLocation(item) {
  return new URLSearchParams({ annotation: item.id, pdf: item.resourceId, page: item.page });
}

function deleteAnnotation(item) {
  hideAnnotationTools();
  return queueAnnotation(async () => {
    await api('/api/annotations/' + encodeURIComponent(item.id), undefined, 'DELETE', true);
    syncAnnotation(item.id, null);
    status('已删除批注');
  });
}

function undoAnnotation() {
  return queueAnnotation(async () => {
    const token = undoTokens.at(-1);
    if (!token) return;
    try {
      const { id, item, index } = await api('/api/annotation-undo', { token });
      undoTokens.pop();
      hideAnnotationTools();
      syncAnnotation(id, item, index);
      if (item?.resourceId === resource?.id && item?.page === pageNumber) focusAnnotation(item);
      status('已撤回批注操作');
    } catch (error) {
      if (error.status === 409 || error.status === 410) undoTokens.pop();
      throw error;
    } finally {
      $('undo-annotation').disabled = !undoTokens.length;
    }
  });
}

$('delete-annotation').addEventListener('click', action(() => {
  if (inlineMark?.item) return deleteAnnotation(inlineMark.item);
}));
$('undo-annotation').addEventListener('click', action(undoAnnotation));

function renderDocuments() {
  const current = library.documents.filter(document => paperId && document.paperId === paperId);
  $('paper-typst').hidden = current.length === 0 && !resource;
  for (const control of $('paper-typst').querySelectorAll('button[data-kind]')) {
    const id = current.find(doc => doc.kind === control.dataset.kind)?.id;
    if (control.dataset.kind === 'translation') control.hidden = !id;
    control.disabled = !id;
    control.setAttribute('aria-pressed', Boolean(id && id === activeDocument));
    control.onclick = id ? action(() => switchDocument(id)) : null;
  }
  const note = current.find(doc => doc.kind === 'paper-note');
  const openFolder = $('open-note-folder');
  openFolder.disabled = !note;
  openFolder.onclick = note ? action(async () => {
    const result = await api('/api/documents/' + encodeURIComponent(note.id) + '/reveal', {});
    status(result.foreground ? '已打开笔记文件夹' : '已请求打开笔记文件夹，请查看任务栏中的资源管理器');
  }) : null;
  $('documents').replaceChildren(...[...current, ...library.documents.filter(document => !current.includes(document))].map(document => {
    const option = element('option', document.title);
    option.value = document.id;
    return option;
  }));
  $('documents').value = activeDocument || 'shared';
  renderDocumentState();
}

function renderDocumentState() {
  const dirty = source.value !== baseSource;
  let backedUp = false;
  if (activeDocument && !generatedDocument) {
    const key = 'paperlink.typst-draft:' + documentPath;
    const recent = 'paperlink.typst-draft-active:' + library.directory;
    try {
      if (dirty) {
        localStorage.setItem(key, JSON.stringify({ source: source.value, baseSource }));
        localStorage.setItem(recent, activeDocument);
        backedUp = true;
      } else {
        localStorage.removeItem(key);
        if (localStorage.getItem(recent) === activeDocument) localStorage.removeItem(recent);
      }
    } catch {
      // Warn before leaving if the browser could not store the draft.
    }
  }
  window.onbeforeunload = dirty && !backedUp ? event => { event.preventDefault(); event.returnValue = true; } : null;
  $('document-state').textContent = generatedDocument ? '随批注自动更新'
    : dirty ? (backedUp ? '草稿已保留 · 源文件未保存' : '有未保存的编辑') : '源文件已保存';
  $('document-state').title = documentPath || '';
}

function showPreview(preview, keepOpen = false) {
  $('preview-link').hidden = !preview;
  $('toggle-preview').hidden = !preview;
  if (preview) $('preview-link').href = preview;
  const show = preview && keepOpen && !$('preview').hidden;
  $('preview').hidden = !show;
  if (show) $('preview').src = preview;
  else $('preview').removeAttribute('src');
  $('toggle-preview').setAttribute('aria-pressed', Boolean(show));
}

async function openDocument(id, shouldOpen = () => true, restoreDraft = true) {
  const result = await api('/api/documents/' + id);
  if (!shouldOpen()) return;
  activeDocument = id;
  generatedDocument = result.generated;
  source.readOnly = busy || generatedDocument;
  $('save').disabled = busy || generatedDocument;
  $('insert-page').disabled = !viewer || generatedDocument || busy;
  source.value = baseSource = result.source;
  if (restoreDraft && !result.generated) {
    try {
      const draft = JSON.parse(localStorage.getItem('paperlink.typst-draft:' + result.path));
      if (typeof draft?.source === 'string' && typeof draft.baseSource === 'string' && draft.source !== result.source) {
        source.value = draft.source;
        baseSource = draft.baseSource;
      }
    } catch {
      // Open the saved source if browser storage is unavailable.
    }
  }
  source.setSelectionRange(source.value.length, source.value.length);
  documentPath = result.path;
  $('diagnostics').hidden = true;
  showPreview(result.preview);
  renderDocuments();
}

async function saveActive(compile = false) {
  if (!activeDocument) return;
  const snapshot = source.value;
  try {
    const result = await api('/api/documents/' + activeDocument, { source: snapshot, baseSource, compile });
    if (result.source !== undefined) source.value = result.source;
    baseSource = result.source ?? snapshot;
    if (compile) showPreview(result.preview, true);
  } catch (error) {
    if (error.saved) baseSource = snapshot;
    throw error;
  } finally {
    renderDocumentState();
  }
}

async function documentTask(handler) {
  if (busy) return;
  busy = true;
  source.readOnly = true;
  const controls = ['documents', 'save', 'compile', 'new-note', 'reload-source'];
  for (const id of controls) $(id).disabled = true;
  updateToolbar();
  try { await handler(); } finally {
    busy = false;
    source.readOnly = generatedDocument;
    for (const id of controls) $(id).disabled = false;
    $('save').disabled = generatedDocument;
    updateToolbar();
  }
}

async function switchDocument(id) {
  $('typst-panel').open = true;
  if (id === activeDocument) return;
  await documentTask(async () => {
    try {
      if (source.value !== baseSource) await saveActive();
      await openDocument(id);
    } finally {
      $('documents').value = activeDocument;
    }
  });
}

function insertAnnotation(item) {
  const id = library.resources.find(row => row.id === item.resourceId)?.paper_id;
  if (!id) return;
  const deepLink = location.origin + '/#' + annotationLocation(item);
  const title = item.kind === 'note' ? item.title || '便签' : annotationTag(item.kind, item.color) || '批注摘录';
  const body = (item.quote ? '#quote(block: true, text(' + typstString(item.quote) + '))\n\n' : '') +
    (item.comment ? '#text(' + typstString(item.comment) + ')\n\n' : '') +
    '#cite(label(' + typstString('paper-' + id) + ')) ' +
    '#link(' + typstString(deepLink) + ')[原文 · 第 ' + item.page + ' 页]\n';
  chooseTypstTarget(id, typstExcerpt(title, body, annotationColors[item.color]?.[1]), '插入批注摘录');
}

function chooseTypstTarget(id, excerpt, title) {
  if (busy) return;
  const picker = $('insert-target');
  const editable = library.documents.filter(doc => doc.kind !== 'annotations');
  const paperNote = editable.find(doc => doc.paperId === id && doc.kind === 'paper-note');
  picker.replaceChildren(...editable.map(doc => new Option(doc.title, doc.id)));
  picker.value = paperNote?.id || (editable.some(doc => doc.id === activeDocument) ? activeDocument : 'shared');
  const dialog = $('insert-dialog');
  $('insert-title').textContent = title;
  $('insert-error').textContent = '';
  $('insert-form').onsubmit = event => {
    event.preventDefault();
    if (busy || !editable.some(doc => doc.id === picker.value)) return;
    const target = picker.value;
    void documentTask(async () => {
      try {
        if (activeDocument !== target) {
          if (source.value !== baseSource) await saveActive();
          await openDocument(target);
        }
        insertTypst(excerpt, true);
        dialog.close();
        $('typst-panel').open = true;
        status('已插入摘录，可保存 Typst 源文件');
      } catch (error) { $('insert-error').textContent = error.message; }
    }).then(() => { if (!dialog.open) source.focus(); });
  };
  dialog.showModal();
}

let termExplanation;
const termPanel = $('term-panel');

function evidenceLinks(request, evidence) {
  return evidence.map(({ page, quote }) => {
    const excerpt = element('blockquote');
    excerpt.append(button('原文 · 第 ' + page + ' 页', action(() => {
      showView('reader');
      if (request.resourceId === resource?.id) return goToPage(page);
      const attachment = library.resources.find(row => row.id === request.resourceId);
      if (attachment) return openPaper(attachment.paper_id, attachment, page);
    })), element('p', quote));
    return excerpt;
  });
}

function closeTermExplanation() {
  termExplanation = undefined;
  if (termPanel.matches(':popover-open')) termPanel.hidePopover();
}

$('close-term').addEventListener('click', closeTermExplanation);
termPanel.addEventListener('toggle', event => {
  if (event.newState === 'closed') termExplanation = undefined;
});

$('explain-term').addEventListener('click', async () => {
  const selection = inlineMark?.item || inlineMark?.selection;
  if (!selection) return;
  const request = { resourceId: selection.resourceId, page: selection.page, term: selection.quote };
  termExplanation = request;
  hideAnnotationTools();
  $('term-query').textContent = request.term;
  const translation = $('term-translation');
  translation.hidden = true;
  translation.textContent = '';
  $('term-result').hidden = true;
  $('term-settings').hidden = true;
  $('insert-term').hidden = true;
  $('term-status').textContent = '正在翻译…';
  termPanel.scrollTop = 0;
  termPanel.showPopover();
  $('close-term').focus({ preventScroll: true });
  try {
    let direct;
    try {
      ({ translation: direct } = await api('/api/term-translation', { term: request.term }));
    } catch (error) {
      if (error.status === 503 || error.status === 400) throw error;
    }
    if (termExplanation !== request || !termPanel.matches(':popover-open')) return;
    if (direct) {
      translation.textContent = direct;
      translation.hidden = false;
    }
    $('term-status').textContent = '正在查找本文用法…';
    const result = await api('/api/term-explanation', request);
    if (termExplanation !== request || !termPanel.matches(':popover-open')) return;
    request.result = { ...result, translation: direct || result.general };
    const body = $('term-result');
    if (!direct) {
      translation.textContent = result.general;
      translation.hidden = false;
    }
    body.replaceChildren(
      element('strong', result.inferred ? '本文含义 · 根据上下文推断' : '本文含义'),
      element('p', result.inPaper),
      ...evidenceLinks(request, result.evidence),
    );
    $('term-status').textContent = '';
    body.hidden = false;
    $('insert-term').hidden = false;
  } catch (error) {
    if (termExplanation === request) {
      $('term-status').textContent = error.status === 404 ? '请重启 PaperLink 后再试。' : error.message;
      $('term-settings').hidden = error.status !== 503;
    }
  }
});

let questionTarget;
const questionForm = $('paper-question-form');
const effortLabels = { none: '关闭', low: '低', medium: '中', high: '高', max: '最高' };
const aiVersionHint = $('paper-question-options-status');
const questionPreferenceKey = 'paperlink.question-options';
let questionPreferences;
try {
  questionPreferences = JSON.parse(localStorage.getItem(questionPreferenceKey));
} catch {
  // The controls also work when browser storage is unavailable.
}

function saveQuestionPreferences() {
  const { model, effort } = questionForm.elements;
  questionPreferences = { model: model.value, effort: effort.value };
  try {
    localStorage.setItem(questionPreferenceKey, JSON.stringify(questionPreferences));
  } catch {
    // Keep the current selection for this session.
  }
}

questionForm.elements.model.addEventListener('change', saveQuestionPreferences);
questionForm.elements.effort.addEventListener('change', saveQuestionPreferences);

async function refreshQuestionModels() {
  const model = questionForm.elements.model;
  const effort = questionForm.elements.effort;
  let options;
  try {
    options = await api('/api/ai-models');
    if (!Array.isArray(options.efforts)) throw Object.assign(new Error(), { status: 404 });
  } catch (error) {
    model.disabled = effort.disabled = true;
    aiVersionHint.textContent = error.status === 404 ? '请重启 PaperLink 后台并刷新页面。' : error.message;
    return;
  }
  const { current, models, efforts } = options;
  model.disabled = effort.disabled = false;
  aiVersionHint.textContent = '';
  const selected = questionPreferences?.model ?? model.value;
  model.replaceChildren(new Option(current ? '默认 · ' + current : '默认模型', 'default'),
    ...models.filter(id => id !== current).map(id => new Option(id, 'model:' + id)));
  model.value = [...model.options].some(option => option.value === selected) ? selected : 'default';
  const strength = questionPreferences?.effort ?? effort.value;
  effort.replaceChildren(new Option('默认', ''), ...efforts.map(id => new Option(effortLabels[id], id)));
  effort.value = efforts.includes(strength) ? strength : '';
}

let markdownRenderer;

function markdownBody(source, className, onRendered) {
  const body = element('div', source, 'markdown-body');
  if (className) body.classList.add(className);
  markdownRenderer ??= import('/markdown-it.mjs').then(({ default: MarkdownIt }) =>
    new MarkdownIt({ html: false, breaks: true }).disable('image')).catch(() => null);
  void markdownRenderer.then(renderer => {
    if (!renderer) return;
    body.innerHTML = renderer.render(source);
    onRendered?.(body);
  });
  return body;
}

function appendQuestionTurn(turn) {
  const entry = element('section', '', 'paper-question-turn');
  const answer = markdownBody(turn.inPaper, 'paper-question-markdown');
  entry.append(element('strong', turn.question), answer);
  const usage = turn.usage || {};
  const metadata = [turn.model, ...[['input', '输入'], ['output', '输出'], ['cached', '缓存']]
    .filter(([key]) => usage[key] !== undefined).map(([key, label]) => label + ' ' + usage[key] + ' tokens')].filter(Boolean);
  if (metadata.length) {
    const line = element('small', metadata.join(' · '), 'ai-usage');
    if (turn.model === 'DeepSeek-V4.1-Flash-1017' &&
        [usage.input, usage.cached, usage.output].every(count => Number.isSafeInteger(count) && count >= 0) &&
        usage.cached <= usage.input) {
      // DeepSeek's published peak reference rate, in CNY per million tokens.
      // https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
      const cost = ((usage.input - usage.cached) * 2 + usage.cached * 0.04 + usage.output * 8) / 1_000_000;
      const estimate = element('span', ' · DeepSeek 刊例估算 ¥' + (cost / 2).toFixed(6) + '–¥' + cost.toFixed(6));
      estimate.title = '区间为 DeepSeek 官方空闲价至高峰价。高峰每百万 token：未命中输入 ¥2，缓存命中 ¥0.04，输出 ¥8。实际扣费以服务商账单为准。';
      line.append(estimate);
    }
    entry.append(line);
  }
  const log = $('paper-question-answer');
  log.append(entry);
  log.scrollTop = log.scrollHeight;
}

async function showAIView() {
  const attachment = viewer && resource;
  const selection = (inlineMark?.item || inlineMark?.selection || capture)?.quote || '';
  showView('ai');
  $('paper-question').hidden = !attachment;
  $('paper-question-source').textContent = attachment
    ? library.papers.find(paper => paper.id === attachment.paper_id)?.title || '论文问答'
    : '未打开 PDF';
  if (!attachment) return;
  void refreshQuestionModels().catch(() => {});
  if (questionTarget?.resourceId === attachment.id) {
    questionTarget.page = pageNumber;
    questionTarget.selection = selection;
    return;
  }
  questionTarget = { resourceId: attachment.id, page: pageNumber, selection };
  const form = $('paper-question-form');
  form.elements.question.value = '';
  const target = questionTarget;
  const progress = $('paper-question-status');
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  progress.textContent = '正在读取问答记录…';
  $('paper-question-answer').replaceChildren();
  try {
    const { turns } = await api('/api/term-explanation/history?' + new URLSearchParams({ resourceId: target.resourceId }));
    if (questionTarget !== target) return;
    for (const turn of turns) appendQuestionTurn(turn);
    progress.textContent = '';
  } catch (error) {
    if (questionTarget === target) progress.textContent = error.message;
  } finally {
    if (questionTarget === target) submit.disabled = false;
  }
}

$('ask-paper').addEventListener('click', action(showAIView));
$('show-ai').addEventListener('click', action(showAIView));
$('ai-back-to-reader').addEventListener('click', () => $('show-reader').click());

$('paper-question-form').addEventListener('submit', async event => {
  event.preventDefault();
  const target = questionTarget;
  const { question, model, effort } = event.currentTarget.elements;
  const request = { ...target, question: question.value,
    model: !model.disabled && model.value.startsWith('model:') ? model.value.slice(6) : undefined,
    effort: effort.disabled ? undefined : effort.value || undefined };
  if (!request.question.trim()) return;
  const control = event.submitter;
  control.disabled = true;
  const progress = $('paper-question-status');
  progress.textContent = '正在回答…';
  try {
    const result = await api('/api/term-explanation', request);
    if (questionTarget !== target) return;
    appendQuestionTurn({ ...result, question: request.question });
    $('paper-question-form').elements.question.value = '';
    progress.textContent = '';
  } catch (error) {
    if (questionTarget === target) progress.textContent = error.message;
  } finally {
    if (questionTarget === target) control.disabled = false;
  }
});

$('insert-term').addEventListener('click', () => {
  const request = termExplanation;
  const attachment = library.resources.find(row => row.id === request?.resourceId);
  if (!attachment || !request.result) return;
  const { translation, inPaper, inferred, evidence } = request.result;
  const link = page => '#link(' + typstString(location.origin + '/#' +
    new URLSearchParams({ pdf: attachment.id, page })) + ')[原文 · 第 ' + page + ' 页]';
  const body = '#text(' + typstString('译文 · ' + translation) + ')\n\n' +
    '#text(' + typstString((inferred ? '本文含义（推断） · ' : '本文含义 · ') + inPaper) + ')\n\n' +
    '#cite(label(' + typstString('paper-' + attachment.paper_id) + ')) ' + link(request.page) + '\n' +
    evidence.map(({ page, quote }) => link(page) + '\n#quote(block: true, text(' + typstString(quote) + '))\n').join('\n');
  closeTermExplanation();
  chooseTypstTarget(attachment.paper_id, typstExcerpt(request.term, body), '插入术语解释');
});

function insertTypst(code, includeBibliography = false) {
  const bibliography = '#bibliography("references.yml")';
  const bibliographyIndex = source.value.lastIndexOf(bibliography);
  const cursor = Math.min(source.selectionStart, bibliographyIndex < 0 ? Infinity : bibliographyIndex);
  source.setRangeText('\n\n' + code + '\n', cursor, cursor, 'end');
  if (includeBibliography && bibliographyIndex < 0) {
    const end = source.selectionEnd;
    source.value = source.value.trimEnd() + '\n\n' + bibliography + '\n';
    source.setSelectionRange(end, end);
  }
  renderDocumentState();
}

async function openLocation() {
  const params = new URLSearchParams(location.hash.slice(1));
  const deepId = params.get('annotation');
  const target = library.annotations.find(item => item.id === deepId);
  if (target) {
    showView('reader');
    await jump(target, false);
    return true;
  }
  const linked = library.resources.find(item => item.id === params.get('pdf') && item.kind === 'pdf');
  if (linked) {
    showView('reader');
    const page = Number(params.get('page'));
    await openPaper(linked.paper_id, linked, Number.isSafeInteger(page) ? page : 1);
    if (deepId) status('批注已失效，已打开原文所在页');
    return true;
  }
  if (deepId) status('找不到链接指向的批注');
  else if (params.has('pdf')) status('找不到链接指向的原文');
  return false;
}

async function refresh(loadNote = false) {
  loadNote ||= !library;
  library = await api(loadNote ? '/api/library?startup=1' : '/api/library');
  $('open-batch-import').hidden = library.format !== 'yaml';
  loadColumnPreferences();
  if (loadNote) loadReadingSession(library.readingSession);
  const available = new Set(library.papers.map(paper => paper.id));
  for (const id of readingTabs.keys()) if (!available.has(id)) readingTabs.delete(id);
  updateReadingCount();
  const reload = library.format === 'yaml' ? '重读 YAML' : '重读 CSV';
  $('refresh').title = reload;
  $('refresh').setAttribute('aria-label', reload);
  $('directory').textContent = library.directory;
  $('directory').title = library.directory;
  renderFilters();
  renderLibrary();
  if (loadNote) {
    let requested = new URLSearchParams(location.search).get('document');
    try { requested ??= localStorage.getItem('paperlink.typst-draft-active:' + library.directory); } catch {}
    await openDocument(library.documents.some(item => item.id === requested) ? requested : 'shared');
  }
  else renderDocuments();
  if (!loadNote && !$('library-view').hidden) {
    readerNeedsRefresh = true;
    return;
  }
  if (!await openLocation()) {
    const id = readingTabs.has(paperId) ? paperId
      : readingTabs.has(lastReadingTab) ? lastReadingTab : readingTabs.keys().next().value;
    const startInLibrary = loadNote && new URLSearchParams(location.search).get('view') === 'library';
    showView(id && !startInLibrary ? 'reader' : 'library');
    if (id && startInLibrary) {
      lastReadingTab = id;
      readerNeedsRefresh = true;
    } else {
      await openPaper(id);
    }
  }
}

$('show-library').addEventListener('click', () => showView('library'));
$('show-reader').addEventListener('click', action(async () => {
  if (!readingTabs.size) {
    showView('library');
    return;
  }
  showView('reader');
  if (readerNeedsRefresh && !await openLocation()) {
    const id = readingTabs.has(paperId) ? paperId
      : readingTabs.has(lastReadingTab) ? lastReadingTab : readingTabs.keys().next().value;
    await openPaper(id);
  }
}));
readerTabs.addEventListener('scroll', () => { tabDetails.hidden = true; });
window.addEventListener('resize', () => { tabDetails.hidden = true; });
$('search').addEventListener('input', () => renderLibrary());
$('paper-columns').addEventListener('change', ({ target }) => {
  if (target.checked) visibleColumns.add(target.value);
  else visibleColumns.delete(target.value);
  saveColumnPreferences();
  renderLibrary();
});
document.addEventListener('click', event => {
  if (!$('column-picker').contains(event.target)) $('column-picker').open = false;
});
$('tags').addEventListener('change', ({ target }) => {
  if (target.id === 'research-group-rank') researchGroupRank = Number(target.value);
  else if (target.checked) tagFilter.add(target.value);
  else tagFilter.delete(target.value);
  renderLibrary();
});
$('clear-filters').addEventListener('click', () => {
  tagFilter.clear();
  $('search').value = '';
  for (const input of $('tags').querySelectorAll('input:checked')) input.checked = false;
  renderLibrary();
});
$('refresh').addEventListener('click', action(async () => { await refresh(); status('已' + $('refresh').title); }));
const batchDialog = $('batch-import');
const batchRows = $('batch-rows');
const batchStatus = $('batch-status');
let batchPreview;
let batchBusy = false;

function selectedBatchRows() {
  return [...batchRows.querySelectorAll('input:checked')].map(input => Number(input.value));
}

function updateBatchControls() {
  $('apply-batch').disabled = batchBusy || !batchPreview || !selectedBatchRows().length;
  $('preview-batch').disabled = batchBusy;
  $('batch-paths').readOnly = batchBusy;
  batchDialog.querySelector('[data-close]').disabled = batchBusy;
}

function clearBatchPreview() {
  batchPreview = null;
  batchRows.replaceChildren();
  $('batch-preview').hidden = true;
  batchStatus.textContent = '';
  updateBatchControls();
}

$('open-batch-import').addEventListener('click', () => {
  clearBatchPreview();
  batchDialog.showModal();
});
$('batch-paths').addEventListener('input', clearBatchPreview);
batchRows.addEventListener('change', updateBatchControls);
batchDialog.addEventListener('cancel', event => { if (batchBusy) event.preventDefault(); });
$('batch-import-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (batchBusy) return;
  clearBatchPreview();
  const paths = $('batch-paths').value.split(/\r?\n/)
    .map(line => line.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  batchBusy = true;
  updateBatchControls();
  batchStatus.textContent = '正在读取文件并检查重复…';
  try {
    const { rows, token } = await api('/api/library-import/preview', { paths });
    batchPreview = { paths, token };
    const labels = { new: '可导入', review: '需核对', duplicate: '重复', invalid: '不可导入' };
    for (const row of rows) {
      const tr = element('tr');
      const choice = element('td');
      const check = element('input');
      check.type = 'checkbox';
      check.value = row.index;
      check.checked = row.status === 'new';
      check.disabled = !['new', 'review'].includes(row.status);
      check.setAttribute('aria-label', '导入 ' + row.paper.title);
      choice.append(check);
      const details = element('td');
      const bibliography = [row.paper.first_author || row.paper.authors, row.paper.published || row.paper.year,
        row.paper.publication].filter(Boolean).join(' · ');
      details.append(element('strong', row.paper.title), element('small', bibliography), element('small', row.source));
      const report = element('td');
      report.append(element('strong', labels[row.status]));
      for (const message of [row.match, ...row.warnings].filter(Boolean)) report.append(element('small', message));
      tr.append(choice, details, report);
      batchRows.append(tr);
    }
    $('batch-preview').hidden = !rows.length;
    batchStatus.textContent = rows.length ? '共 ' + rows.length + ' 篇，默认选中可直接导入的文献。' : '来源库没有题录。';
  } catch (error) {
    batchStatus.textContent = error.message;
  } finally {
    batchBusy = false;
    updateBatchControls();
  }
});
$('apply-batch').addEventListener('click', async () => {
  if (batchBusy || !batchPreview) return;
  const selected = selectedBatchRows();
  if (!selected.length) return;
  batchBusy = true;
  updateBatchControls();
  batchStatus.textContent = '正在导入已选文献…';
  try {
    const { ids } = await api('/api/library-import/apply', { ...batchPreview, selected });
    $('batch-paths').value = '';
    clearBatchPreview();
    batchDialog.close();
    try {
      await refresh();
      status('已导入 ' + ids.length + ' 篇文献');
    } catch (error) {
      status('已导入 ' + ids.length + ' 篇文献，请重读 YAML。' + error.message);
    }
  } catch (error) {
    if (error.status === 409) batchPreview = null;
    batchStatus.textContent = error.message;
  } finally {
    batchBusy = false;
    updateBatchControls();
  }
});
$('open-library-audit').addEventListener('click', async () => {
  const list = $('library-audit-issues');
  const summary = $('library-audit-status');
  list.replaceChildren();
  summary.textContent = '正在审查…';
  $('library-audit').showModal();
  try {
    const { issues } = await api('/api/library-audit');
    summary.textContent = issues.length ? '发现 ' + issues.length + ' 项问题' : '未发现问题';
    list.replaceChildren(...issues.map(issue => element('li', issue)));
  } catch (error) {
    summary.textContent = error.message;
  }
});
$('return-jump').addEventListener('click', action(returnFromPdfJump));
$('previous').addEventListener('click', action(() => goToPage(Math.max(1, pageNumber - 1))));
$('next').addEventListener('click', action(() => goToPage(Math.min(pages.length, pageNumber + 1))));
$('page-jump').addEventListener('submit', action(event => {
  event.preventDefault();
  const number = Math.max(1, Math.min(pages.length, Number($('page-input').value) || pageNumber));
  $('page-input').blur();
  return goToPage(number);
}));
$('page-input').addEventListener('blur', () => { $('page-input').value = viewer ? String(pageNumber) : ''; });
$('zoom-in').addEventListener('click', action(() => zoomTo(Math.min(maximumPdfScale, scale * 1.2))));
$('zoom-out').addEventListener('click', action(() => zoomTo(Math.max(Math.min(scale, minimumPdfScale), scale / 1.2))));
$('fit-window').addEventListener('click', action(fitWindow));
for (const jump of $('sidebar-jumps').querySelectorAll('button')) {
  jump.addEventListener('click', () => {
    const section = $(jump.getAttribute('aria-controls'));
    section.open = true;
    const sidebar = $('sidebar-sections');
    const top = section.getBoundingClientRect().top - sidebar.getBoundingClientRect().top;
    sidebar.scrollTo({ top: sidebar.scrollTop + top, behavior: 'instant' });
  });
}
$('toggle-reader-sidebar').addEventListener('click', ({ currentTarget: button }) => {
  const sidebar = $('reader-sidebar');
  sidebar.hidden = !sidebar.hidden;
  const label = sidebar.hidden ? '显示右侧栏' : '隐藏右侧栏';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-expanded', !sidebar.hidden);
  const icon = element('i');
  icon.dataset.lucide = sidebar.hidden ? 'panel-right-open' : 'panel-right-close';
  button.replaceChildren(icon);
  hideAnnotationTools();
  icons();
});
$('mark').addEventListener('pointerdown', event => event.preventDefault());
$('mark').addEventListener('click', () => {
  if (!capture) return;
  openComment({ selection: capture, kind: 'highlight', color: 'red' });
});

function openComment(draft) {
  commentDraft = draft;
  hideAnnotationTools();
  const note = draft.item?.kind === 'note';
  const pending = unsavedInlineComments.get(draft.item?.id);
  $('capture-title').textContent = note ? '编辑便签' : draft.item ? '编辑批注' : '添加批注';
  $('selection').hidden = note;
  $('selection').textContent = draft.item?.quote ?? draft.selection?.quote ?? '';
  $('note-title-field').hidden = !note;
  $('note-title').value = pending?.title ?? draft.item?.title ?? '';
  $('comment-label').textContent = note ? '正文' : '评论';
  $('comment').value = pending?.comment ?? draft.item?.comment ?? '';
  $('comment-error').textContent = '';
  $('capture').showModal();
  $(note ? 'note-title' : 'comment').focus();
}

const inlineTextFields = $('inline-annotation-text');
const inlineNoteTitle = $('inline-note-title');
const inlineCommentEditor = $('inline-comment');
const inlineNotePreview = $('inline-note-preview');
$('edit-page-note').addEventListener('click', () => {
  if (inlineMark?.item?.kind !== 'note') return;
  inlineMark.editingNote = true;
  renderAnnotationTools();
  startInlineComment(inlineCommentEditor);
});
$('preview-page-note').addEventListener('click', () => {
  if (inlineMark?.item?.kind !== 'note') return;
  finishInlineComment();
  inlineMark.editingNote = false;
  renderAnnotationTools();
  $('edit-page-note').focus({ preventScroll: true });
});
inlineTextFields.addEventListener('focusin', () => {
  if (!inlineMark || inlineCommentEdit) return;
  inlineCommentEdit = inlineMark;
});
inlineCommentEditor.addEventListener('input', () => {
  if (inlineCommentEdit) placeAnnotationTools(inlineCommentEdit.rect);
});

function startInlineComment(editor = inlineCommentEditor) {
  if (annotationTools.hidden) return;
  editor.focus({ preventScroll: true });
  editor.setSelectionRange(editor.value.length, editor.value.length);
}
inlineTextFields.addEventListener('focusout', event => {
  if (!inlineTextFields.contains(event.relatedTarget)) finishInlineComment();
});

function finishInlineComment() {
  const draft = inlineCommentEdit;
  if (!draft) return;
  inlineCommentEdit = undefined;
  const id = draft.item?.id;
  const values = { comment: inlineCommentEditor.value.trim() };
  if (draft.kind === 'note') values.title = inlineNoteTitle.value.trim();
  const changed = ([key, value], current) => value !== (current?.[key] ?? '');
  const fields = Object.entries(values);
  const pending = unsavedInlineComments.get(id);
  const edited = fields.filter(field => changed(field, pending || draft.item));
  if (!edited.length && !pending) return;
  if (id) unsavedInlineComments.set(id, values);
  void action(() => queueAnnotation(async () => {
    const current = draft.item && library.annotations.find(item => item.id === draft.item.id);
    const changes = Object.fromEntries(fields.filter(field =>
      changed(field, current) && (edited.includes(field) || pending && changed(field, draft.item))));
    const item = current && !Object.keys(changes).length ? current : await saveAnnotation(draft, changes);
    if (unsavedInlineComments.get(id) === values) unsavedInlineComments.delete(id);
    if (!inlineMark || (inlineMark !== draft && inlineMark.item?.id !== item.id) || inlineCommentEdit) return;
    inlineMark.item = item;
    inlineMark.candidates = inlineMark.candidates.map(candidate => candidate.id === item.id ? item : candidate);
    if (!id) {
      window.getSelection().removeAllRanges();
      focusAnnotation(item);
    }
    renderAnnotationTools();
  }))();
}

function closeComment() {
  const close = $('close-comment');
  if (close.disabled) return;
  close.disabled = $('comment').readOnly = true;
  const draft = commentDraft;
  const comment = $('comment').value.trim();
  const title = $('note-title').value.trim();
  return queueAnnotation(async () => {
    try {
      const current = draft.item && library.annotations.find(row => row.id === draft.item.id);
      const changes = {};
      if (comment !== (current?.comment || '')) changes.comment = comment;
      if (draft.kind === 'note' && title !== (current?.title || '')) changes.title = title;
      if (Object.keys(changes).length) {
        const item = await saveAnnotation(draft, changes);
        window.getSelection().removeAllRanges();
        await jump(item, true, false);
      }
      unsavedInlineComments.delete(draft.item?.id);
      $('capture').close();
      if (draft.item?.resourceId === resource?.id && draft.item?.id === selectedId) {
        const candidates = (draft.candidates || []).map(item => item.id === draft.item.id ? draft.item : item);
        activateMark(draft.item, draft.rect, candidates);
      }
    } catch (error) {
      $('comment-error').textContent = error.message;
    } finally {
      close.disabled = $('comment').readOnly = false;
    }
  });
}

$('close-comment').addEventListener('click', closeComment);
$('capture').addEventListener('cancel', event => {
  event.preventDefault();
  void closeComment();
});
$('capture').addEventListener('click', event => {
  if (event.target !== $('capture')) return;
  const { left, top, right, bottom } = $('capture').getBoundingClientRect();
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
    void closeComment();
  }
});
let attachingTo;
function openResourceDialog(paper) {
  attachingTo = paper?.id;
  $('resource-form').reset();
  $('resource-error').textContent = '';
  $('resource-title').textContent = paper ? '关联本篇 PDF' : '从 PDF 新建文献';
  $('resource-paper').textContent = paper?.title || '';
  $('resource-paper').hidden = !paper;
  $('resource-help').textContent = library.archiveNewPdfs && !paper?.local_path
    ? '粘贴 PDF 的完整路径。PaperLink 会复制到 all_pdf/文献ID/paper.pdf，原文件保留。'
    : '在资源管理器中对 PDF 使用「复制文件地址」，然后粘贴到这里。文件保留在原位置。';
  for (const field of $('resource-form').querySelectorAll('[data-new-paper]')) field.hidden = Boolean(paper);
  $('resource').showModal();
}

$('add').addEventListener('click', () => openResourceDialog());
$('attach-pdf').addEventListener('click', () => {
  const paper = library.papers.find(item => item.id === paperId);
  if (paper) openResourceDialog(paper);
});
$('paper-pdf').addEventListener('change', action(event => {
  const pdf = library.resources.find(row => row.id === event.currentTarget.value);
  if (pdf) return openPaper(paperId, pdf);
}));
async function revealPdf(pdf) {
  const result = await api('/api/files/' + encodeURIComponent(pdf.id) + '/reveal', {});
  status(result.foreground ? '已在资源管理器中定位 PDF' : '已请求定位 PDF，请查看任务栏中的资源管理器');
}

$('reveal-pdf').addEventListener('click', action(async () => {
  if (resource) await revealPdf(resource);
}));

let editedGroups = [];
const groupNameInput = $('research-group-name');

function renderResearchGroupEditor() {
  const list = $('research-group-list');
  list.replaceChildren(...editedGroups.map((name, index) => {
    const row = element('li');
    row.append(element('span', researchRankLabel(index + 1), 'research-group-position'), element('span', name));
    const actions = element('div', undefined, 'research-group-actions');
    const tools = [
      ['arrow-up', '上移', index === 0, () => {
        [editedGroups[index - 1], editedGroups[index]] = [name, editedGroups[index - 1]];
        return index - 1;
      }],
      ['arrow-down', '下移', index === editedGroups.length - 1, () => {
        [editedGroups[index], editedGroups[index + 1]] = [editedGroups[index + 1], name];
        return index + 1;
      }],
      ['x', '移除', false, () => {
        editedGroups.splice(index, 1);
        return Math.min(index, editedGroups.length - 1);
      }],
    ];
    for (const [icon, label, disabled, change] of tools) {
      const control = button('', () => {
        const next = change();
        renderResearchGroupEditor();
        const nextRow = list.children[next];
        (nextRow?.querySelector('button[data-action="' + icon + '"]:enabled') ||
          nextRow?.querySelector('button:enabled') || groupNameInput).focus();
      }, 'icon');
      control.disabled = disabled;
      control.dataset.action = icon;
      control.title = label + ' ' + name;
      control.setAttribute('aria-label', control.title);
      const glyph = element('i');
      glyph.dataset.lucide = icon;
      control.append(glyph);
      actions.append(control);
    }
    row.append(actions);
    return row;
  }));
  $('research-group-options').replaceChildren(...researchGroupNames().sort(titleOrder.compare)
    .filter(name => !editedGroups.includes(name)).map(name => {
      const option = element('option');
      option.value = name;
      return option;
    }));
  icons();
}

function addResearchGroup() {
  const name = groupNameInput.value.trim();
  const error = $('research-group-error');
  error.textContent = name && (editedGroups.includes(name) ? '已添加该组别。'
    : /[|\r\n]/.test(name) ? '组别名称不能含竖线或换行。' : '');
  error.hidden = !error.textContent;
  if (!name || !error.hidden) return error.hidden;
  editedGroups.push(name);
  groupNameInput.value = '';
  renderResearchGroupEditor();
  return true;
}

$('add-research-group').addEventListener('click', () => {
  addResearchGroup();
  groupNameInput.focus();
});
groupNameInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  addResearchGroup();
});
groupNameInput.addEventListener('input', () => { $('research-group-error').hidden = true; });
$('edit-paper').addEventListener('click', () => {
  const paper = library.papers.find(row => row.id === paperId);
  if (!paper) return;
  $('yaml-paper-fields').hidden = $('yaml-paper-fields').disabled = library.format !== 'yaml';
  for (const field of $('paper-form').elements) {
    if (field.name) field.value = field.name === 'published' ? paper.published || paper.year || '' : paper[field.name] || '';
  }
  const progress = $('paper-form').elements.progress;
  progress.value = percentageNumber(paper.progress) ?? progress.value;
  editedGroups = [...researchGroups(paper)];
  groupNameInput.value = '';
  $('research-group-error').hidden = true;
  renderResearchGroupEditor();
  $('paper-error').textContent = '';
  $('paper-dialog').showModal();
});
$('paper-tags').addEventListener('toggle', syncTagExpansion, true);
$('toggle-tag-branches').addEventListener('click', () => {
  const branches = $('paper-tags').querySelectorAll('.tag-branch');
  const open = [...branches].some(branch => !branch.open);
  for (const branch of branches) branch.open = open;
  syncTagExpansion();
});
$('edit-tags').addEventListener('click', () => {
  const paper = library.papers.find(row => row.id === paperId);
  if (!paper) return;
  $('tags-form').elements.tags.value = splitTags(paper.tags).join(' | ');
  $('legacy-tags-label').hidden = !paper.tags;
  renderTagTree($('tag-options'), paper, true);
  $('tags-error').textContent = '';
  $('open-tag-definitions').title = library.directory + '\\' +
    (library.format === 'yaml' ? 'library.yaml' : 'tag-options.csv');
  $('tags-dialog').showModal();
});
$('tag-options').addEventListener('change', event => {
  const input = event.target;
  if (!input.matches('input[name="tag_ids"]')) return;
  if (input.checked) {
    const selected = includeTagAncestors([input.value], library.tagOptions || []);
    for (const checkbox of $('tag-options').querySelectorAll('input[name="tag_ids"]')) {
      if (selected.has(checkbox.value)) checkbox.checked = true;
    }
  } else {
    const row = input.closest('.tag-tree-row');
    const details = row.nextElementSibling;
    for (const checkbox of details?.querySelectorAll('input[name="tag_ids"]') || []) checkbox.checked = false;
  }
});
$('open-tag-definitions').addEventListener('click', async () => {
  $('tags-error').textContent = '';
  try {
    await api('/api/tag-definitions/open', {});
  } catch (error) { $('tags-error').textContent = error.message; }
});
$('reload-tag-definitions').addEventListener('click', async () => {
  const control = $('reload-tag-definitions');
  control.disabled = true;
  $('tags-error').textContent = '';
  try {
    const updated = await api('/api/library');
    if (!$('tags-dialog').open) return;
    const selected = new FormData($('tags-form')).getAll('tag_ids');
    library.tagOptions = updated.tagOptions;
    renderTagTree($('tag-options'), { tag_ids: selected.join('|') }, true);
    renderFilters();
    renderLibrary();
    renderInfo();
  } catch (error) { $('tags-error').textContent = error.message; }
  finally { control.disabled = false; }
});
$('tags-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = paperId;
  const form = new FormData(event.currentTarget);
  const data = { tag_ids: form.getAll('tag_ids').join('|') };
  if (!$('legacy-tags-label').hidden) data.tags = form.get('tags');
  try {
    const paper = await api('/api/papers/' + encodeURIComponent(id), data);
    library.papers = library.papers.map(item => item.id === id ? paper : item);
    $('tags-dialog').close();
    renderFilters();
    renderLibrary();
    renderInfo();
    status('已保存标签');
  } catch (error) {
    $('tags-error').textContent = error.message;
  }
});
$('paper-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = paperId;
  const data = Object.fromEntries(new FormData(event.currentTarget));
  const previous = library.papers.find(item => item.id === id);
  if (!addResearchGroup()) {
    groupNameInput.focus();
    return;
  }
  const previousGroups = researchGroups(previous);
  if (editedGroups.length !== previousGroups.length || editedGroups.some((name, index) => name !== previousGroups[index])) {
    data.research_groups = editedGroups;
  }
  const previousPath = previous?.local_path || '';
  const progress = data.progress.trim();
  if (progress === (percentageNumber(previous?.progress) ?? previous?.progress ?? '').trim()) {
    delete data.progress;
  } else {
    const number = percentageNumber(progress);
    if (progress && (number === undefined || Number(number) > 100)) {
      $('paper-error').textContent = '阅读完成度请输入 0 到 100 的数字。';
      event.currentTarget.elements.progress.focus();
      return;
    }
    data.progress = progress ? String(Number(number)) + '%' : '';
  }
  const score = data.importance.trim();
  if (data.importance !== (previous?.importance || '')) {
    if (score && (!/^\d+$/.test(score) || Number(score) < 1 || Number(score) > 100)) {
      $('paper-error').textContent = '重要程度请输入 1 到 100 的整数。';
      event.currentTarget.elements.importance.focus();
      return;
    }
    data.importance = score ? String(Number(score)) : '';
  }
  try {
    const paper = await api('/api/papers/' + encodeURIComponent(id), data);
    library.papers = library.papers.map(item => item.id === id ? paper : item);
    $('paper-dialog').close();
    if (data.local_path !== undefined && (paper.local_path || '') !== previousPath) {
      library = await api('/api/library');
      renderFilters();
      const primary = library.resources.find(row => row.paper_id === id && row.role === 'primary');
      await openPaper(id, primary ?? null);
    } else {
      renderFilters();
      renderLibrary();
      renderInfo();
      renderReadingTabs();
    }
    status('已保存文献信息');
  } catch (error) {
    $('paper-error').textContent = error.message;
  }
});
$('resource-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('.primary');
  if (submit.disabled) return;
  const target = attachingTo;
  const data = Object.fromEntries(new FormData(form));
  $('resource-error').textContent = '';
  submit.disabled = true;
  try {
    data.location = data.location.trim().replace(/^"(.*)"$/, '$1');
    if (!data.location) throw new Error('请输入 PDF 路径。');
    const id = target
      ? (await api('/api/papers/' + encodeURIComponent(target), { local_path: data.location })).id
      : (await api('/api/resources', data)).paper.id;
    library = await api('/api/library');
    renderFilters();
    showView('reader');
    $('resource').close();
    history.replaceState(null, '', location.pathname);
    status('已关联 PDF');
    await action(() => openPaper(id))();
  } catch (error) {
    $('resource-error').textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});
for (const node of document.querySelectorAll('[data-close]')) {
  node.addEventListener('click', () => $(node.dataset.close).close());
}
source.addEventListener('input', renderDocumentState);
$('save').addEventListener('click', action(() => documentTask(async () => {
  await saveActive();
  status('已保存 Typst 源文件');
})));
$('compile').addEventListener('click', () => documentTask(async () => {
  $('diagnostics').hidden = true;
  status('正在编译 PDF…');
  try {
    await saveActive(true);
    status('已编译 PDF');
  } catch (error) {
    $('diagnostics').textContent = error.message;
    $('diagnostics').hidden = false;
    status('编译失败');
  }
}));
$('documents').addEventListener('change', action(() => switchDocument($('documents').value)));
$('reload-source').addEventListener('click', action(() => documentTask(async () => {
  if (source.value !== baseSource && !window.confirm('重读磁盘版本会丢弃当前未保存的编辑。继续？')) return;
  await openDocument(activeDocument, undefined, false);
  status('已重读 Typst 源文件');
})));
$('copy-path').addEventListener('click', action(async () => {
  if (!documentPath) return;
  await navigator.clipboard.writeText(documentPath);
  status('已复制 Typst 源路径');
}));
$('expand-editor').addEventListener('click', action(async () => {
  const wide = document.body.classList.toggle('wide-editor');
  $('expand-editor').setAttribute('aria-pressed', wide);
  const currentPage = pageSizes.get(pageNumber);
  const { width } = readingArea();
  if (currentPage && width > 0) {
    await zoomTo(Math.min(maximumPdfScale, width * 0.8 / currentPage.width));
  }
}));
$('toggle-preview').addEventListener('click', () => {
  $('preview').hidden = !$('preview').hidden;
  $('toggle-preview').setAttribute('aria-pressed', !$('preview').hidden);
  if (!$('preview').hidden) $('preview').src = $('preview-link').href;
});
$('new-note').addEventListener('click', () => {
  $('note-error').textContent = '';
  $('note-form').reset();
  $('note-dialog').showModal();
});
$('note-form').addEventListener('submit', event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  void documentTask(async () => {
    try {
      if (source.value !== baseSource) await saveActive();
      const result = await api('/api/documents', data);
      library.documents.push(result.document);
      await openDocument(result.document.id);
      $('note-dialog').close();
      source.focus();
      status('已新建 Typst 笔记');
    } catch (error) { $('note-error').textContent = error.message; }
  });
});
const aiForm = $('ai-settings-form');
let aiSettings;
let detectedModels = [];
let chosenModels = new Set();
const modelFilter = $('filter-ai-models');

function renderAIModels() {
  const models = [...new Set([...detectedModels, ...chosenModels])];
  const list = $('ai-model-list');
  list.hidden = modelFilter.hidden = !models.length;
  const filter = modelFilter.value.trim().toLowerCase();
  list.replaceChildren(...models.filter(id => id.toLowerCase().includes(filter)).map(id => {
    const input = element('input');
    input.type = 'checkbox';
    input.checked = chosenModels.has(id);
    input.addEventListener('change', () => {
      if (input.checked) chosenModels.add(id);
      else chosenModels.delete(id);
    });
    const label = element('label');
    label.append(input, element('span', id));
    return label;
  }));
  if (models.length && !list.childElementCount) list.append(element('p', '没有匹配的模型'));
  $('ai-default-models').replaceChildren(...models.map(id => new Option(id)));
}

function setAIModels(models = []) {
  detectedModels = [];
  chosenModels = new Set(models);
  modelFilter.value = '';
  renderAIModels();
}

modelFilter.addEventListener('input', renderAIModels);

function populateAI(config) {
  aiSettings = config;
  aiForm.reset();
  aiForm.elements.provider.value = config.provider;
  aiForm.elements.base.value = config.base;
  aiForm.elements.model.value = config.model;
  aiForm.elements.key.placeholder = config.hasKey ? '已保存，留空沿用' : '';
  aiForm.querySelector('.ai-key-clear').hidden = !config.hasKey;
  setAIModels(config.models);
}

for (const id of ['open-ai-settings', 'term-settings']) {
  $(id).addEventListener('click', action(async () => {
    if ($('ai-settings').open) return;
    populateAI(await api('/api/ai-settings'));
    $('ai-settings-status').textContent = '';
    $('ai-settings').showModal();
  }));
}

aiForm.elements.provider.addEventListener('change', ({ target }) => {
  const preset = aiSettings.presets[target.value];
  aiForm.elements.base.value = preset?.base || '';
  aiForm.elements.model.value = preset?.model || '';
  aiForm.elements.key.value = '';
  aiForm.elements.clearKey.checked = false;
  setAIModels();
});

aiForm.elements.base.addEventListener('change', () => setAIModels());

$('detect-ai-models').addEventListener('click', async event => {
  if (!aiForm.elements.base.reportValidity()) return;
  const control = event.currentTarget;
  const config = aiSettings;
  const data = Object.fromEntries(new FormData(aiForm));
  const progress = $('ai-settings-status');
  control.disabled = true;
  progress.textContent = '正在检测模型…';
  try {
    const { models } = await api('/api/ai-models/detect', { ...data, clearKey: Boolean(data.clearKey) });
    if (config !== aiSettings || data.base !== aiForm.elements.base.value) return;
    detectedModels = models;
    modelFilter.value = '';
    renderAIModels();
    progress.textContent = models.length ? '检测到 ' + models.length + ' 个模型' : '提供商没有返回可用模型';
  } catch (error) {
    if (config === aiSettings && data.base === aiForm.elements.base.value) {
      progress.textContent = error.status === 404 ? '请重启 PaperLink 后台并刷新页面，再检测模型。' : error.message;
    }
  } finally {
    control.disabled = false;
  }
});

async function submitAI(test) {
  if (!aiForm.reportValidity()) return;
  const data = Object.fromEntries(new FormData(aiForm));
  const progress = $('ai-settings-status');
  const controls = aiForm.querySelectorAll('input, select, button:not([data-close])');
  for (const control of controls) control.disabled = true;
  progress.textContent = test ? '正在测试连接…' : '正在保存…';
  try {
    const result = await api('/api/ai-settings', { ...data, test, models: [...chosenModels], clearKey: Boolean(data.clearKey) });
    if (!test) {
      populateAI(result);
      void refreshQuestionModels().catch(() => {});
    }
    progress.textContent = test ? '连接成功' : '已保存';
  } catch (error) {
    progress.textContent = error.message;
  } finally {
    for (const control of controls) control.disabled = false;
  }
}

$('test-ai').addEventListener('click', () => submitAI(true));
$('import-dsh').addEventListener('click', async () => {
  const progress = $('ai-settings-status');
  try {
    const config = await api('/api/dsh-provider');
    for (const field of ['provider', 'base', 'model']) aiForm.elements[field].value = config[field];
    aiForm.elements.key.value = '';
    aiForm.elements.key.focus();
    aiForm.elements.clearKey.checked = false;
    setAIModels();
    progress.textContent = '已带入接口地址和模型名称，请填写此提供商的 API 密钥。';
  } catch (error) {
    progress.textContent = error.message;
  }
});
aiForm.addEventListener('submit', event => {
  event.preventDefault();
  void submitAI(false);
});

$('convert').addEventListener('click', () => {
  if (!viewer) return;
  $('conversion-form').reset();
  $('convert-first').max = $('convert-last').max = viewer.numPages;
  $('convert-first').value = '1';
  $('convert-last').value = String(viewer.numPages);
  $('convert-error').textContent = '';
  $('conversion').showModal();
});
$('conversion-form').addEventListener('submit', event => {
  event.preventDefault();
  const fields = new FormData(event.currentTarget);
  void documentTask(async () => {
    $('convert-submit').disabled = true;
    $('convert-error').textContent = '';
    try {
      if (source.value !== baseSource) await saveActive();
      const result = await api('/api/convert', {
        resourceId: resource.id, first: Number(fields.get('first')), last: Number(fields.get('last')), mode: fields.get('mode'),
      });
      library.documents.push(result.document);
      await openDocument(result.document.id);
      $('conversion').close();
      renderInfo();
      status('已生成 Typst 文档');
    } catch (error) {
      $('convert-error').textContent = error.message;
    } finally {
      $('convert-submit').disabled = false;
    }
  });
});
$('insert-page').addEventListener('click', action(async () => {
  await documentTask(async () => {
    const result = await api('/api/documents/' + activeDocument + '/page', {
      resourceId: resource.id, page: pageNumber,
    });
    insertTypst(result.code);
    status('已插入原文第 ' + pageNumber + ' 页');
  });
  source.focus();
}));
window.addEventListener('hashchange', action(async () => {
  if (!library || !location.hash) return;
  library = await api('/api/library');
  await openLocation();
}));

icons();
await action(() => refresh(true))();
