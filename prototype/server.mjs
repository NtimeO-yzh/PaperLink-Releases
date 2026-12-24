import express from 'express';
import { constants } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { parse as parseYaml } from 'yaml';
import { convertPdf, inspectPdf } from './conversion.mjs';
import { askPaper, explainTerm, paperContext, readPaperPage, translateSelection } from './term-explanation.mjs';
import { aiChat, aiEndpoint, aiModels, deepSeek, hasDeepSeekToolMarkup, protectKey } from './ai-client.mjs';
import { readDshProvider } from './dsh-settings.mjs';
import { batchPlan } from './batch-import.mjs';
import { typstString } from './web/typst-string.js';
import { typstExcerpt } from './web/typst-excerpt.js';
import { annotationColors, annotationTag, validAnnotationStyle } from './web/annotation-style.js';
import { includeTagAncestors } from './web/tag-selection.js';
import { inspectYamlLibrary, readYamlLibrary, readTagDefinitions, numberTagOptions, serializeLibrary, paperView, libraryResources, updateYamlPaper, validateYamlLibrary, validResearchGroups, yamlTagOptions } from './yaml-library.mjs';

const execute = promisify(execFile);
const frontend = fileURLToPath(new URL('./web/', import.meta.url));
const dependencies = fileURLToPath(new URL('../node_modules/', import.meta.url));
const port = Number(process.env.PAPERLINK_PORT || 41731);
const origin = 'http://127.0.0.1:' + port;
const library = process.env.PAPERLINK_LIBRARY ? resolve(process.env.PAPERLINK_LIBRARY) :
  join(tmpdir(), 'PaperLink-prototype-' + port);
const papersFile = join(library, 'papers.csv');
const yamlFile = join(library, 'library.yaml');
const yamlMode = await stat(yamlFile).then(info => info.isFile(), error => {
  if (error.code === 'ENOENT') return false;
  throw error;
});
const tagOptionsFile = join(library, 'tag-options.csv');
const tagDefinitionsFile = join(library, 'tags.yaml');
const resourcesFile = join(library, 'resources.csv');
const annotationsFile = join(library, 'annotations.json');
const sourceFile = join(library, 'reading-notes.typ');
const previewFile = join(library, 'reading-notes.pdf');
const bibliographyFile = join(library, 'references.yml');
const projects = join(library, 'typst-projects');
const stateDirectory = process.env.PAPERLINK_STATE_DIR ||
  (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'PaperLink', 'reading-sessions') : join(homedir(), '.paperlink', 'reading-sessions'));
const libraryKey = createHash('sha256').update(process.platform === 'win32' ? library.toLowerCase() : library).digest('hex');
const legacyReadingSessionFile = join(stateDirectory, libraryKey + '.json');
const readingSessionFile = join(library, '.paperlink-session.json');
const paperRoot = join(library, 'papers');
const pdfArchive = resolve(library, '..', 'all_pdf');
const aiDirectory = process.env.PAPERLINK_STATE_DIR || (process.env.LOCALAPPDATA
  ? join(process.env.LOCALAPPDATA, 'PaperLink') : join(homedir(), '.paperlink'));
const aiFile = join(aiDirectory, 'ai-settings.json');
const documentId = /^[a-f0-9-]{36}$/;
const paperFields = ['id', 'title', 'authors', 'year', 'published', 'venue', 'tags', 'importance', 'progress', 'key_points'];
const resourceFields = ['id', 'paper_id', 'kind', 'location'];
const [noteTemplate, annotationTemplate] = await Promise.all(
  ['note', 'annotations'].map(name => readFile(new URL('./templates/' + name + '.typ', import.meta.url), 'utf8')),
);

function noteSource(title) {
  return noteTemplate.trimEnd() + '\n\n#paperlink-note-title(text(' + typstString(title) + '))\n\n';
}

async function seed(file, data) {
  await writeFile(file, data, { flag: 'wx' }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
}

async function readCsvTable(file) {
  let columns = [];
  const rows = parse(await readFile(file, 'utf8'), {
    bom: true, skip_empty_lines: true,
    columns: names => { columns = names; return names; },
  });
  return { rows, columns };
}

async function readCsv(file) {
  if (yamlMode && file === papersFile) return (await readYamlLibrary(yamlFile)).papers.map(paperView);
  if (yamlMode && file === resourcesFile) return libraryResources(await readYamlLibrary(yamlFile));
  return (await readCsvTable(file)).rows;
}

async function readTagOptions(yaml) {
  const definitions = await readTagDefinitions(tagDefinitionsFile);
  if (definitions) return yamlTagOptions(definitions);
  if (yamlMode) return yamlTagOptions(yaml || await readYamlLibrary(yamlFile));
  const { rows, columns } = await readCsvTable(tagOptionsFile);
  if (columns.includes('parent_id')) {
    const placeholders = new Set(rows.filter(row => !row.parent_id && /^[A-Z]+$/.test(row.code)).map(row => row.id));
    return numberTagOptions(rows.filter(row => !placeholders.has(row.id)).map(row =>
      placeholders.has(row.parent_id) ? { ...row, parent_id: '' } : row));
  }

  const nodes = new Map();
  function add(id, parent_id, name) {
    if (nodes.has(id)) return;
    nodes.set(id, { id, parent_id, name });
  }
  for (const { id, category, group, value } of rows) {
    if (!id || !category || !group || !value) continue;
    const categoryId = 'legacy-category:' + encodeURIComponent(category);
    const groupId = 'legacy-group:' + encodeURIComponent(category) + ':' + encodeURIComponent(group);
    add(categoryId, '', category);
    add(groupId, categoryId, group);
    add(id, groupId, value);
  }
  return numberTagOptions([...nodes.values()]);
}

function csv(rows, columns) {
  return stringify(rows, { header: true, columns, bom: true });
}

async function replace(file, data) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, data);
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || attempt >= 4) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      await delay(25 * (attempt + 1));
    }
  }
}

async function annotations(folders) {
  folders ??= await paperFolders(await readCsv(papersFile));
  const files = [annotationsFile, ...folders.map(({ root }) => join(root, 'annotations.json'))];
  return (await Promise.all(files.map(readAnnotations))).flat();
}

async function readAnnotations(file) {
  return JSON.parse(await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '[]';
  }));
}

function paperFolderId(id) {
  return documentId.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 36);
}

async function paperFolders(papers) {
  const entries = await readdir(paperRoot, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const folders = new Set(entries.filter(entry => entry.isDirectory()).map(entry => entry.name));
  return papers.filter(paper => folders.has(paperFolderId(paper.id)))
    .map(paper => ({ paper, root: join(paperRoot, paperFolderId(paper.id)) }));
}

function annotationSource(paper, rows, resources) {
  const rank = new Map(resources.map((resource, index) => [resource.id, index]));
  const ordered = rows.filter(row => rank.has(row.resourceId)).sort((a, b) =>
    rank.get(a.resourceId) - rank.get(b.resourceId) || a.page - b.page ||
    Math.max(b.rects[0][1], b.rects[0][3]) - Math.max(a.rects[0][1], a.rects[0][3]) ||
    Math.min(a.rects[0][0], a.rects[0][2]) - Math.min(b.rects[0][0], b.rects[0][2]));
  const heading = '#report-title(text(' + typstString(paper.title) + '), ' + ordered.length + ')';
  const entries = ordered.map((row, index) => {
    const previous = ordered[index - 1];
    const newResource = previous?.resourceId !== row.resourceId;
    const newPage = newResource || previous?.page !== row.page;
    const resourceLabel = resources[rank.get(row.resourceId)].label || 'PDF ' + (rank.get(row.resourceId) + 1);
    const group = (newResource && rank.size > 1 ? '#heading(level: 1, text(' + typstString(resourceLabel) + '))\n\n' : '') +
      (newPage ? '#heading(level: 2, text(' + typstString('第 ' + row.page + ' 页') + '))\n\n' : '');
    const link = new URL(origin);
    link.hash = new URLSearchParams({ annotation: row.id, pdf: row.resourceId, page: row.page });
    const kind = row.kind === 'note' ? '便签' : row.kind === 'underline' ? '下划线' : '高亮';
    const title = (index + 1) + ' · ' + (row.kind === 'note' && row.title || annotationTag(row.kind, row.color) || kind);
    const body = (row.quote ? '#quote(block: true, text(' + typstString(row.quote) + '))\n\n' : '') +
      (row.comment ? '#text(' + typstString(row.comment) + ')\n\n' : '') +
      '#text(size: 9pt, fill: rgb("#35635E"), link(' + typstString(link.href) + ')[定位原文])';
    return group + typstExcerpt(title, body, (annotationColors[row.color] || annotationColors.amber)[1]);
  });
  return [annotationTemplate.trimEnd(), '', heading, '',
    entries.length ? entries.join('\n') : '暂无批注。', ''].join('\n');
}

async function regenerateAnnotations(paper, root, all, resources) {
  const file = join(root, 'annotations.typ');
  const source = annotationSource(paper, all, resources.filter(row => row.paper_id === paper.id && row.kind === 'pdf'));
  const previous = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  if (previous !== source) await replace(file, source);
  return source;
}

async function seedPaperDocuments(paper) {
  const root = join(paperRoot, paperFolderId(paper.id));
  await mkdir(root, { recursive: true });
  await seed(join(root, 'annotations.json'), '[]\n');
  await seed(join(root, 'annotations.typ'), annotationSource(paper, [], []));
  await seed(join(root, 'notes.typ'), noteSource(paper.title));
  return root;
}

async function pdfDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function persistAnnotations(all, changed) {
  const resources = await readCsv(resourcesFile);
  const owners = new Map(resources.map(row => [row.id, row.paper_id]));
  const owner = owners.get(changed.resourceId);
  const paper = (await readCsv(papersFile)).find(row => row.id === owner);
  const root = paper && await seedPaperDocuments(paper);
  const legacy = await readAnnotations(annotationsFile);
  const file = !root || legacy.some(row => row.id === changed.id) ? annotationsFile : join(root, 'annotations.json');
  const rows = file === annotationsFile ? legacy : await readAnnotations(file);
  const index = rows.findIndex(row => row.id === changed.id);
  const updated = all.find(row => row.id === changed.id);
  rows.splice(index < 0 ? rows.length : index, index < 0 ? 0 : 1, ...(updated ? [updated] : []));
  await replace(file, JSON.stringify(rows, null, 2) + '\n');
  if (!root) return false;
  try {
    await regenerateAnnotations(paper, root, all, resources);
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

await mkdir(library, { recursive: true });
await mkdir(projects, { recursive: true });
const examplePdf = join(library, 'example.pdf');
if (!yamlMode) {
await seed(join(library, 'example.typ'), await readFile(new URL('./example.typ', import.meta.url)));
await copyFile(new URL('../examples/demo-library/example.pdf', import.meta.url), examplePdf,
  constants.COPYFILE_EXCL).catch(error => {
  if (error.code !== 'EEXIST') throw error;
});
await seed(papersFile, csv([{
  id: 'demo', title: 'Reading a paper with traceable notes', authors: 'PaperLink', year: '2026',
  tags: '阅读方法|研究笔记', importance: '高', progress: '阅读中',
  key_points: '将研究结论与可回查的原文位置关联。'
}], paperFields));
await seed(resourcesFile, csv([
  { id: 'example-pdf', paper_id: 'demo', kind: 'pdf', location: examplePdf },
  { id: 'example-note', paper_id: 'demo', kind: 'typst', location: sourceFile },
], resourceFields));
await seed(tagOptionsFile, '\uFEFF' + await readFile(new URL('./tag-options.csv', import.meta.url), 'utf8'));
}
await seed(annotationsFile, '[]\n');
await seed(sourceFile, noteSource('阅读笔记'));
const legacyMarks = await readAnnotations(annotationsFile);
if (legacyMarks.length) {
  const [papers, resources] = await Promise.all([readCsv(papersFile), readCsv(resourcesFile)]);
  const existing = new Set((await paperFolders(papers)).map(({ paper }) => paper.id));
  const attachmentIds = new Set(legacyMarks.map(mark => mark.resourceId));
  const owners = new Set(resources.filter(resource => attachmentIds.has(resource.id)).map(resource => resource.paper_id));
  for (const paper of papers) {
    if (!owners.has(paper.id) || existing.has(paper.id)) continue;
    try {
      const root = await seedPaperDocuments(paper);
      await regenerateAnnotations(paper, root, legacyMarks, resources);
    } catch (error) {
      console.error(error);
    }
  }
}
if (!(await stat(readingSessionFile).catch(() => null))) {
  try {
    const saved = await loadReadingSession();
    if (saved) await seed(readingSessionFile, JSON.stringify(saved));
  } catch (error) {
    console.warn('Could not migrate the reading session:', error.message);
  }
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (req.get('host') !== '127.0.0.1:' + port ||
      (['POST', 'DELETE'].includes(req.method) && req.get('origin') !== origin)) {
    return res.sendStatus(403);
  }
  res.set('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use('/pdfjs/build', express.static(join(dependencies, 'pdfjs-dist', 'build')));
app.use('/pdfjs/web', express.static(join(dependencies, 'pdfjs-dist', 'web')));
app.use('/pdfjs/cmaps', express.static(join(dependencies, 'pdfjs-dist', 'cmaps')));
app.use('/pdfjs/standard_fonts', express.static(join(dependencies, 'pdfjs-dist', 'standard_fonts')));
app.use('/pdfjs/wasm', express.static(join(dependencies, 'pdfjs-dist', 'wasm')));
app.use('/icons', express.static(join(dependencies, 'lucide', 'dist')));
app.get('/markdown-it.mjs', (_req, res) => res.sendFile(
  join(dependencies, 'markdown-it', 'dist', 'browser', 'markdown-it.esm.min.mjs')));
app.use('/embedpdf', express.static(join(dependencies, '@embedpdf', 'snippet', 'dist')));
app.use(express.static(frontend));

async function aiSettings() {
  const saved = await readFile(aiFile, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return saved ? JSON.parse(saved) : null;
}

async function aiConfig() {
  const saved = await aiSettings();
  return saved ? { ...saved, key: await protectKey(saved.protectedKey, true) } : {
    base: process.env.PAPERLINK_AI_BASE_URL?.trim(),
    model: process.env.PAPERLINK_AI_MODEL?.trim(),
    key: process.env.PAPERLINK_AI_API_KEY,
  };
}

function publicAI(config) {
  return {
    provider: config?.provider || (config?.base && config.base !== deepSeek.base ? 'compatible' : 'deepseek'),
    base: config?.base || deepSeek.base, model: config?.model || deepSeek.model,
    hasKey: Boolean(config?.protectedKey || config?.key), configured: Boolean(config?.base && config?.model),
    models: config?.models || [],
    presets: { deepseek: deepSeek },
  };
}

app.get('/api/ai-settings', async (_req, res) => {
  const saved = await aiSettings();
  res.set('Cache-Control', 'no-store').json(publicAI(saved || await aiConfig()));
});

app.get('/api/ai-models', async (_req, res) => {
  const saved = publicAI(await aiSettings() || await aiConfig());
  res.set('Cache-Control', 'no-store').json({
    current: saved.configured ? saved.model : undefined, models: saved.models,
    efforts: aiEndpoint(saved.base).origin === deepSeek.base ? ['none', 'high', 'max'] : ['low', 'medium', 'high'],
  });
});

app.get('/api/dsh-provider', async (_req, res) => {
  const config = await readDshProvider();
  if (!config) return res.status(404).json({ error: '未找到 DSH NEXT 的兼容提供商配置。' });
  res.set('Cache-Control', 'no-store').json(config);
});

app.post(['/api/ai-settings', '/api/ai-models/detect'], mutate(async (req, res) => {
  const { provider, test, clearKey, models = [] } = req.body;
  const detect = req.path === '/api/ai-models/detect' || req.body.detect === true;
  const base = typeof req.body.base === 'string' ? req.body.base.trim() : '';
  const model = typeof req.body.model === 'string' ? req.body.model.trim() : '';
  const key = typeof req.body.key === 'string' ? req.body.key.trim() : '';
  if (!['deepseek', 'compatible'].includes(provider) || (!detect && !model) || model.length > 200 ||
      base.length > 1000 || key.length > 8192 || /[\r\n]/.test(key)) {
    return res.status(400).json({ error: '请检查提供商、地址、模型和密钥。' });
  }
  try { aiEndpoint(base); } catch (error) { return res.status(400).json({ error: error.message }); }
  if (provider === 'deepseek' && aiEndpoint(base).origin !== deepSeek.base) {
    return res.status(400).json({ error: '第三方服务请选择「兼容接口」。' });
  }
  const previous = await aiSettings();
  const savedBase = previous?.base || process.env.PAPERLINK_AI_BASE_URL;
  let sameEndpoint = false;
  try { sameEndpoint = aiEndpoint(savedBase).href === aiEndpoint(base).href; } catch {}
  const retainKey = sameEndpoint && !clearKey && !key;
  if (detect) {
    try {
      const ids = await aiModels({ base, key: retainKey ? (await aiConfig()).key : key });
      return res.set('Cache-Control', 'no-store').json({ models: [...new Set(ids)].sort((a, b) => a.localeCompare(b)) });
    } catch (error) {
      return res.status(502).json({ error: error instanceof Error ? error.message : '检测模型失败。' });
    }
  }
  if (!Array.isArray(models) || models.length > 1000 ||
      models.some(id => typeof id !== 'string' || !id.trim() || id.trim() !== id || id.length > 200 || /[\r\n]/.test(id))) {
    return res.status(400).json({ error: '请检查模型列表。' });
  }
  if (test) {
    await aiChat({ base, model, key: retainKey ? (await aiConfig()).key : key }, [
      { role: 'user', content: 'Reply with OK.' },
    ]);
    return res.json({ ok: true });
  }
  const protectedKey = retainKey && previous ? previous.protectedKey
    : await protectKey(retainKey ? process.env.PAPERLINK_AI_API_KEY : key);
  const settings = { provider, base, model, protectedKey, models: [...new Set(models)] };
  await mkdir(aiDirectory, { recursive: true });
  await replace(aiFile, JSON.stringify(settings, null, 2));
  res.set('Cache-Control', 'no-store').json(publicAI(settings));
}));

app.get('/api/library-audit', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const config = yamlMode ? await inspectYamlLibrary(yamlFile) : { issues: [] };
  const issues = config.issues.map(message => 'library.yaml · ' + message);
  if (issues.length) return res.json({ issues });
  const papers = config.data ? config.data.papers.map(paperView) : await readCsv(papersFile);
  const resources = config.data ? libraryResources(config.data) : await readCsv(resourcesFile);
  let knownTags;
  try {
    knownTags = new Set((await readTagOptions(config.data)).map(tag => tag.id));
  } catch (error) {
    return res.json({ issues: [error.message] });
  }
  const knownResources = new Set(resources.filter(row => row.kind === 'pdf').map(row => row.id));
  for (const paper of papers) {
    for (const tag of (paper.tag_ids || '').split('|').filter(Boolean)) {
      if (!knownTags.has(tag)) issues.push(paper.title + ' · 未定义的标签 ' + tag);
    }
    for (const tag of Object.keys(paper.tag_notes || {})) {
      if (!knownTags.has(tag)) issues.push(paper.title + ' · 标签说明指向未定义的标签 ' + tag);
    }
  }
  await Promise.all(resources.filter(row => row.kind === 'pdf').map(async resource => {
    if (!(await stat(resourcePath(resource)).catch(() => null))?.isFile()) {
      issues.push(resource.paper_id + ' · 找不到 PDF · ' + resource.location);
    }
  }));
  try {
    for (const item of await annotations()) {
      if (!knownResources.has(item?.resourceId)) issues.push('批注 ' + (item?.id || '（无 ID）') + ' · 找不到对应 PDF');
    }
  } catch (error) {
    issues.push('批注数据读取失败 · ' + error.message);
  }
  return res.json({ issues });
});

app.get('/api/health', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ directory: library });
});

app.get('/api/library', async (req, res) => {
  const yaml = yamlMode && await readYamlLibrary(yamlFile);
  const papers = yaml ? yaml.papers.map(paperView) : await readCsv(papersFile);
  const folders = await paperFolders(papers);
  const [tagOptions, resources, marks, note, documents, readingSession] = await Promise.all([
    readTagOptions(yaml), yaml ? libraryResources(yaml) : readCsv(resourcesFile),
    annotations(folders), readFile(sourceFile, 'utf8'), listDocuments(folders),
    req.query.startup === '1' ? loadReadingSession() : undefined,
  ]);
  const groupOptions = yaml?.information_options?.组别;
  res.set('Cache-Control', 'no-store').json({
    papers, tagOptions, resources, annotations: marks, note, documents, readingSession,
    researchGroupOptions: Object.values(groupOptions || {}).filter(Array.isArray).flat()
      .filter(name => typeof name === 'string' && name.trim()).map(name => name.trim()),
    directory: library,
    format: yamlMode ? 'yaml' : 'csv',
    archiveNewPdfs: Boolean(yaml && usesSharedPdfArchive(yaml)),
  });
});

function resourcePath(resource) {
  return isAbsolute(resource.location) ? resource.location : join(library, resource.location);
}

function archivedPdfPath(id) {
  return join(pdfArchive, paperFolderId(id), 'paper.pdf');
}

function sameFilePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function usesSharedPdfArchive(data) {
  if (data.pdf_storage != null) return data.pdf_storage === 'archive';
  return data.papers.some(paper => paper.local_path &&
    sameFilePath(resolve(library, paper.local_path), archivedPdfPath(paper.id)));
}

async function copyArchivedPdf(id, source) {
  const target = archivedPdfPath(id);
  let copied = false;
  if (!sameFilePath(source, target)) {
    await mkdir(dirname(target), { recursive: true });
    try {
      await copyFile(source, target, constants.COPYFILE_EXCL);
      copied = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (await pdfDigest(source) !== await pdfDigest(target)) {
        throw Object.assign(new Error('归档目录已有不同的 paper.pdf。请核对后再关联。'), { status: 409 });
      }
    }
  }
  return { target, copied, location: '../all_pdf/' + paperFolderId(id) + '/paper.pdf' };
}

async function saveArchivedPdf(id, source, saveIndex) {
  const { target, copied, location } = await copyArchivedPdf(id, source);
  try {
    return await saveIndex(location);
  } catch (error) {
    if (copied) await unlink(target);
    throw error;
  }
}

app.get('/api/files/:id', async (req, res) => {
  const resource = (await readCsv(resourcesFile)).find(row => row.id === req.params.id);
  if (!resource || resource.kind !== 'pdf') return res.sendStatus(404);
  res.type('pdf').sendFile(resourcePath(resource));
});

app.post('/api/tag-definitions/open', async (_req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: '打开标签定义需要 Windows。' });
  const hasSeparateDefinitions = await stat(tagDefinitionsFile).then(info => info.isFile(), error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  const path = hasSeparateDefinitions ? tagDefinitionsFile : yamlMode ? yamlFile : tagOptionsFile;
  if (!(await stat(path).catch(() => null))?.isFile()) {
    return res.status(404).json({ error: '找不到标签定义文件。' });
  }
  const editor = spawn(join(process.env.SystemRoot, 'System32', 'notepad.exe'), [path], {
    detached: true, stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    editor.once('spawn', resolve);
    editor.once('error', reject);
  });
  editor.unref();
  res.json({ opened: true });
});

app.post('/api/files/:id/reveal', async (req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: '此操作需要 Windows 资源管理器。' });
  const resource = (await readCsv(resourcesFile)).find(row => row.id === req.params.id && row.kind === 'pdf');
  if (!resource) return res.status(404).json({ error: '找不到 PDF 链接。' });
  const target = resourcePath(resource);
  if (!(await stat(target).catch(() => null))?.isFile()) {
    return res.status(404).json({ error: '找不到 PDF 文件，请检查资源路径。' });
  }
  res.json({ opened: true, foreground: await revealInExplorer(target) });
});

let pendingExplorerReveal = Promise.resolve();
function revealInExplorer(target) {
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const focusScript = fileURLToPath(new URL('../tools/windows/focus-explorer.ps1', import.meta.url));
  const operation = pendingExplorerReveal.then(() =>
    execute(powershell, ['-NoProfile', '-NonInteractive', '-File', focusScript, '-Target', target],
      { windowsHide: true, timeout: 20000 }).then(({ stdout }) => stdout.trim() === 'foreground'));
  pendingExplorerReveal = operation.catch(() => {});
  return operation;
}

let pendingMutation = Promise.resolve();
function mutate(handler) {
  return (req, res) => {
    const operation = pendingMutation.then(() => handler(req, res));
    pendingMutation = operation.catch(() => {});
    return operation;
  };
}

async function loadReadingSession() {
  for (const file of [readingSessionFile, legacyReadingSessionFile]) {
    try {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (Array.isArray(saved?.tabs)) return saved;
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return null;
}

app.get('/api/reading-session', async (_req, res) => {
  res.set('Cache-Control', 'no-store').json(await loadReadingSession());
});

app.post('/api/reading-session', mutate(async (req, res) => {
  const { tabs, active, zoom } = req.body ?? {};
  if (!Array.isArray(tabs) || !tabs.every(tab =>
    Array.isArray(tab) && typeof tab[0] === 'string' && tab[1] && typeof tab[1] === 'object') ||
    (active !== undefined && typeof active !== 'string') || !Number.isFinite(zoom) || zoom < 0.65 || zoom > 1.8) {
    return res.sendStatus(400);
  }
  const snapshot = JSON.stringify({ tabs, active, zoom });
  try {
    await replace(readingSessionFile, snapshot);
  } catch (error) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw error;
    await mkdir(stateDirectory, { recursive: true });
    await replace(legacyReadingSessionFile, snapshot);
  }
  res.sendStatus(204);
}));

async function planLibraryImport(paths) {
  if (!yamlMode) throw Object.assign(new Error('批量导入需要打开 YAML 文献库。'), { status: 400 });
  const original = await readFile(yamlFile, 'utf8');
  const data = await readYamlLibrary(yamlFile);
  const { token, rows } = await batchPlan(paths, library, data, await readTagOptions(data), pdfDigest);
  return { original, data, token, rows };
}

app.post('/api/library-import/preview', async (req, res) => {
  const { token, rows } = await planLibraryImport(req.body.paths);
  res.json({ token, rows });
});

app.post('/api/library-import/apply', mutate(async (req, res) => {
  const { paths, selected, token } = req.body;
  if (!Array.isArray(selected) || !selected.length || !selected.every(Number.isSafeInteger) ||
      new Set(selected).size !== selected.length) {
    return res.status(400).json({ error: '请选择要导入的文献。' });
  }
  const plan = await planLibraryImport(paths);
  if (token !== plan.token) return res.status(409).json({ error: '文献库或导入来源有变更，请重新预览。' });
  const rows = selected.map(index => plan.rows[index]);
  if (rows.some(row => !row || !['new', 'review'].includes(row.status))) {
    return res.status(400).json({ error: '选择包含重复或无效的文献，请重新预览。' });
  }
  const archive = usesSharedPdfArchive(plan.data);
  const newFolders = [];
  const newFiles = [];
  const ids = [];
  try {
    await mkdir(paperRoot, { recursive: true });
    for (const row of rows) {
      const paper = { ...row.paper, id: randomUUID() };
      if (archive && paper.local_path) {
        const result = await copyArchivedPdf(paper.id, paper.local_path);
        if (result.copied) newFiles.push(result.target);
        paper.local_path = result.location;
      }
      const folder = join(paperRoot, paperFolderId(paper.id));
      await mkdir(folder);
      newFolders.push(folder);
      await seedPaperDocuments(paper);
      plan.data.papers.push(paper);
      ids.push(paper.id);
    }
    const issues = validateYamlLibrary(plan.data);
    if (issues.length) throw Object.assign(new Error(issues[0]), { status: 422 });
    if (plan.original !== await readFile(yamlFile, 'utf8')) {
      throw Object.assign(new Error('文献库已变更，请重新预览。'), { status: 409 });
    }
    await replace(yamlFile, serializeLibrary(plan.data));
  } catch (error) {
    await Promise.allSettled(newFiles.map(file => unlink(file)));
    await Promise.allSettled(newFolders.map(async folder => {
      await Promise.allSettled(['annotations.json', 'annotations.typ', 'notes.typ'].map(name => unlink(join(folder, name))));
      await rmdir(folder);
    }));
    throw error;
  }
  res.status(201).json({ ids });
}));

app.post('/api/resources', mutate(async (req, res) => {
  const { location, title, tags } = req.body;
  if (typeof location !== 'string' || !isAbsolute(location) || extname(location).toLowerCase() !== '.pdf') {
    return res.status(400).json({ error: '请输入本机 PDF 的完整文件路径。' });
  }
  const info = await stat(location).catch(() => null);
  if (!info?.isFile()) return res.status(400).json({ error: '找不到该 PDF。' });
  if (yamlMode) {
    const data = await readYamlLibrary(yamlFile);
    const source = resolve(location);
    const archive = usesSharedPdfArchive(data);
    let digest;
    for (const row of libraryResources(data)) {
      if (row.kind !== 'pdf') continue;
      const path = resourcePath(row);
      if (sameFilePath(resolve(path), source)) return res.status(409).json({ error: '该 PDF 已关联。' });
      if (!archive || !sameFilePath(resolve(path), archivedPdfPath(row.paper_id)) ||
          (await stat(path).catch(() => null))?.size !== info.size) continue;
      digest ??= await pdfDigest(source);
      if (await pdfDigest(path) === digest) return res.status(409).json({ error: '相同内容的 PDF 已归档。' });
    }
    const entry = {
      id: randomUUID(), title: String(title || '').trim() || basename(location, extname(location)),
      first_author: '', publication: '', web_url: '', local_path: location, tags: [], progress: '未读',
      legacy_tags: String(tags || '').split(/[,，|]/).map(tag => tag.trim()).filter(Boolean),
    };
    data.papers.push(entry);
    const save = async path => {
      entry.local_path = path;
      await seedPaperDocuments(entry);
      await replace(yamlFile, serializeLibrary(data));
    };
    if (archive) await saveArchivedPdf(entry.id, source, save);
    else await save(location);
    return res.status(201).json({
      paper: paperView(entry), resource: { id: entry.id, paper_id: entry.id, kind: 'pdf', location: entry.local_path },
    });
  }
  const { rows: papers, columns: paperColumns } = await readCsvTable(papersFile);
  const { rows: resources, columns: resourceColumns } = await readCsvTable(resourcesFile);
  if (resources.some(row => row.kind === 'pdf' && row.location.toLowerCase() === location.toLowerCase())) {
    return res.status(409).json({ error: '该 PDF 已关联。' });
  }
  const paper = {
    id: randomUUID(), title: String(title || '').trim() || basename(location, extname(location)),
    tags: String(tags || '').split(/[,，|]/).map(tag => tag.trim()).filter(Boolean).join('|'), progress: '未读',
  };
  const resource = { id: randomUUID(), paper_id: paper.id, kind: 'pdf', location };
  await seedPaperDocuments(paper);
  await replace(papersFile, csv([...papers, paper], [...new Set([...paperColumns, ...paperFields])]));
  try {
    await replace(resourcesFile, csv([...resources, resource], [...new Set([...resourceColumns, ...resourceFields])]));
  } catch (error) {
    await replace(papersFile, csv(papers, paperColumns));
    throw error;
  }
  res.status(201).json({ paper, resource });
}));

const annotationUndo = new Map();

async function saveAnnotationChange(res, all, index, before, after) {
  const exported = await persistAnnotations(all, before || after);
  const token = randomUUID();
  annotationUndo.set(token, { index, before, after });
  if (annotationUndo.size > 500) annotationUndo.delete(annotationUndo.keys().next().value);
  res.set('PaperLink-Undo', token);
  res.set('PaperLink-Annotation-Export', exported ? 'saved' : 'pending');
}

app.post('/api/annotations', mutate(async (req, res) => {
  const { resourceId, page, rects, quote, comment, title } = req.body;
  const { kind = 'highlight', color = 'amber' } = req.body;
  if (!validAnnotationStyle(kind, color)) return res.status(400).json({ error: '无效的批注样式。' });
  const resource = (await readCsv(resourcesFile)).find(row => row.id === resourceId && row.kind === 'pdf');
  const note = kind === 'note';
  if (title !== undefined && (!note || typeof title !== 'string' || /[\r\n]/.test(title))) return res.sendStatus(400);
  if (!resource || !Number.isSafeInteger(page) || page < 1 ||
      typeof quote !== 'string' || (note ? quote !== '' : !quote.trim()) || typeof comment !== 'string' ||
      !Array.isArray(rects) || !rects.length || !rects.every(rect =>
        Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite))) {
    return res.status(400).json({ error: '批注缺少原文选区。' });
  }
  if (note && (rects.length !== 1 || rects[0][0] !== rects[0][2] || rects[0][1] !== rects[0][3])) {
    return res.status(400).json({ error: '便签需要一个页面坐标。' });
  }
  const annotation = { id: randomUUID(), resourceId, page, rects, quote, comment, kind, color };
  if (note && title?.trim()) annotation.title = title.trim();
  const all = await annotations();
  await saveAnnotationChange(res, [...all, annotation], all.length, null, annotation);
  res.status(201).json(annotation);
}));

app.post('/api/annotation-undo', mutate(async (req, res) => {
  const { token } = req.body;
  const change = annotationUndo.get(token);
  if (!change) return res.status(410).json({ error: '这一步的撤回记录已失效。' });
  const { index, before, after } = change;
  const id = (before || after).id;
  const all = await annotations();
  const current = all.findIndex(item => item.id === id);
  if (!isDeepStrictEqual(all[current] || null, after)) {
    return res.status(409).json({ error: '这条批注已在别处修改，无法撤回这一步。' });
  }
  if (current >= 0) all.splice(current, 1, ...(before ? [before] : []));
  else all.splice(index, 0, before);
  const exported = await persistAnnotations(all, before || after);
  res.set('PaperLink-Annotation-Export', exported ? 'saved' : 'pending');
  annotationUndo.delete(token);
  res.json({ id, item: before, index });
}));

app.post('/api/annotations/:id', mutate(async (req, res) => {
  const { kind, color, comment, title } = req.body;
  if (!validAnnotationStyle(kind, color)) return res.status(400).json({ error: '无效的批注样式。' });
  if (comment !== undefined && typeof comment !== 'string') return res.sendStatus(400);
  if (title !== undefined && (kind !== 'note' || typeof title !== 'string' || /[\r\n]/.test(title))) return res.sendStatus(400);
  const all = await annotations();
  const index = all.findIndex(item => item.id === req.params.id);
  if (index < 0) return res.sendStatus(404);
  const before = all[index];
  if ((kind === 'note') !== (before.kind === 'note')) {
    return res.status(400).json({ error: '不能更改便签类型。' });
  }
  const annotation = { ...before, kind, color };
  if (comment !== undefined) annotation.comment = comment;
  if (title !== undefined) {
    if (title.trim()) annotation.title = title.trim();
    else delete annotation.title;
  }
  all[index] = annotation;
  if (!isDeepStrictEqual(annotation, before)) await saveAnnotationChange(res, all, index, before, annotation);
  res.json(annotation);
}));

app.post('/api/papers/:id', mutate(async (req, res) => {
  const yaml = yamlMode ? await readYamlLibrary(yamlFile) : null;
  const { rows, columns } = yaml ? { rows: yaml.papers.map(paperView) } : await readCsvTable(papersFile);
  const paper = rows.find(row => row.id === req.params.id);
  if (!paper) return res.sendStatus(404);
  const values = Object.fromEntries(paperFields.filter(key => key !== 'id')
    .filter(key => typeof req.body[key] === 'string').map(key => [key, req.body[key].trim()]));
  for (const field of ['progress_note', 'importance_note']) {
    if (!Object.hasOwn(req.body, field)) continue;
    if (typeof req.body[field] !== 'string') return res.status(400).json({ error: '说明必须是文字。' });
    values[field] = req.body[field].trim();
  }
  if ('title' in values && !values.title) return res.status(400).json({ error: '请输入文献标题。' });
  if ('year' in values && values.year && !/^\d{4}$/.test(values.year)) {
    return res.status(400).json({ error: '请输入四位年份。' });
  }
  if ('published' in values) {
    if (values.published && !/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(values.published)) {
      return res.status(400).json({ error: '请输入 YYYY、YYYY-MM 或 YYYY-MM-DD。' });
    }
    values.year = values.published.slice(0, 4);
  }
  if ('tags' in values) {
    values.tags = [...new Set(values.tags.split(/[,，|]/).map(tag => tag.trim()).filter(Boolean))].join('|');
  }
  if (yaml) {
    for (const field of ['first_author', 'web_url', 'local_path', 'doi', 'publication_type', 'organization_type', 'research_group', 'affiliation', 'field']) {
      if (typeof req.body[field] === 'string') values[field] = req.body[field].trim();
    }
    if (values.web_url && !URL.canParse(values.web_url)) {
      return res.status(400).json({ error: '请输入完整的网址。' });
    }
    if (values.web_url && !['http:', 'https:'].includes(new URL(values.web_url).protocol)) {
      return res.status(400).json({ error: '请输入 HTTP 或 HTTPS 网址。' });
    }
    if (values.local_path && values.local_path !== paper.local_path) {
      const path = resolve(library, values.local_path);
      if (extname(path).toLowerCase() !== '.pdf' || !(await stat(path).catch(() => null))?.isFile()) {
        return res.status(400).json({ error: '找不到该 PDF。' });
      }
    }
  }
  if (Object.hasOwn(req.body, 'research_groups')) {
    const groups = req.body.research_groups;
    if (!validResearchGroups(groups)) return res.status(400).json({ error: '请输入不重复的组别名称，名称中不能含竖线或换行。' });
    if (yaml) values.research_groups = groups;
    else values.research_group = groups.join('|');
  }
  if (req.body.tag_ids !== undefined) {
    if (typeof req.body.tag_ids !== 'string') return res.sendStatus(400);
    const options = await readTagOptions(yaml);
    const known = new Set(options.map(row => row.id));
    const saved = (paper.tag_ids || '').split('|').map(value => value.trim());
    const ids = [...new Set(req.body.tag_ids.split('|').map(value => value.trim()).filter(Boolean))];
    if (ids.some(id => !known.has(id) && !saved.includes(id))) {
      return res.status(400).json({ error: '标签选项已变化，请重读标签定义。' });
    }
    values.tag_ids = [...includeTagAncestors(ids, options)].join('|');
  }
  if (Object.hasOwn(req.body, 'tag_note')) {
    if (!yaml) return res.status(400).json({ error: '标签说明需要 YAML 文献库。' });
    const { tag_id, text } = req.body.tag_note ?? {};
    if (typeof tag_id !== 'string' || typeof text !== 'string') {
      return res.status(400).json({ error: '请提供标签和说明文字。' });
    }
    const options = await readTagOptions(yaml);
    const ids = (values.tag_ids ?? paper.tag_ids).split('|').map(id => id.trim()).filter(Boolean);
    if (!includeTagAncestors(ids, options).has(tag_id)) {
      return res.status(409).json({ error: '请先为该文献选中此标签。' });
    }
    const notes = new Map(Object.entries(paper.tag_notes || {}));
    if (text.trim()) notes.set(tag_id, text.trim());
    else notes.delete(tag_id);
    values.tag_notes = Object.fromEntries(notes);
  }
  if (yaml) {
    const entry = yaml.papers.find(row => row.id === paper.id);
    if (values.local_path !== undefined && values.local_path !== (entry.local_path || '') && entry.local_path) {
      const oldAttachment = libraryResources(yaml).find(row => row.paper_id === entry.id && row.role === 'primary');
      const oldPath = resourcePath(oldAttachment);
      const oldDigest = await pdfDigest(oldPath).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      const identical = values.local_path && oldDigest !== null &&
        oldDigest === await pdfDigest(resolve(library, values.local_path));
      const relocated = values.local_path && req.body.pdf_change === 'relocate';
      if (relocated && oldDigest !== null && !identical) {
        return res.status(409).json({ error: '新旧 PDF 内容不同，请使用“自动识别或替换附件”。' });
      }
      if (!identical && !relocated) {
        yaml.resources ??= [];
        yaml.resources.push({ ...oldAttachment, role: 'previous', label: '原 PDF' });
        values.pdf_id = randomUUID();
      }
    }
    const save = async () => {
      updateYamlPaper(entry, values);
      if (values.tag_notes && !Object.keys(values.tag_notes).length) delete entry.tag_notes;
      const problems = validateYamlLibrary(yaml);
      if (problems.length) throw Object.assign(new Error(problems[0]), { status: 422 });
      await replace(yamlFile, serializeLibrary(yaml));
    };
    if (!entry.local_path && values.local_path && usesSharedPdfArchive(yaml)) {
      await saveArchivedPdf(entry.id, resolve(library, values.local_path), async path => {
        values.local_path = path;
        await save();
      });
    } else await save();
    return res.json(paperView(entry));
  }
  if (typeof req.body.local_path === 'string') {
    if (Object.keys(values).length) return res.status(400).json({ error: '请单独关联 PDF。' });
    const location = req.body.local_path.trim();
    if (!location || extname(location).toLowerCase() !== '.pdf' ||
        !(await stat(resolve(library, location)).catch(() => null))?.isFile()) {
      return res.status(400).json({ error: '找不到该 PDF。' });
    }
    const { rows: resources, columns: resourceColumns } = await readCsvTable(resourcesFile);
    const existing = resources.filter(row => row.paper_id === paper.id && row.kind === 'pdf');
    if (existing.some(row => resolve(library, row.location) === resolve(library, location))) return res.json(paper);
    if (existing.length) return res.status(409).json({ error: '此条目已有 PDF，请重读文献库。' });
    resources.push({ id: randomUUID(), paper_id: paper.id, kind: 'pdf', location });
    await replace(resourcesFile, csv(resources, [...new Set([...resourceColumns, ...resourceFields])]));
    return res.json(paper);
  }
  Object.assign(paper, values);
  await replace(papersFile, csv(rows, [...new Set([...columns, ...paperFields, ...Object.keys(values)])]));
  res.json(paper);
}));

function documentPaths(id) {
  if (id === 'shared') {
    return { root: library, source: sourceFile, pdf: previewFile, bibliography: bibliographyFile };
  }
  const paperDocument = /^(annotations|notes|translation)-([a-f0-9-]{36})$/.exec(id);
  if (paperDocument) {
    const [, kind, paperId] = paperDocument;
    const root = join(paperRoot, paperId);
    return { root, paperId, generated: kind === 'annotations', source: join(root, kind + '.typ'),
      pdf: join(root, kind + '.pdf'), bibliography: join(root, 'references.yml') };
  }
  if (!documentId.test(id)) return null;
  const root = join(projects, id);
  return { root, source: join(root, 'main.typ'), pdf: join(root, 'output.pdf'),
    bibliography: join(root, 'references.yml'), metadata: join(root, 'document.json') };
}

async function listDocuments(folders) {
  const ids = (await readdir(projects, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && documentId.test(entry.name)).map(entry => entry.name);
  const docs = await Promise.all(ids.map(async id => {
    const file = await readFile(documentPaths(id).metadata, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return file && JSON.parse(file);
  }));
  const paperDocs = folders.flatMap(({ paper }) => [
    { id: 'annotations-' + paperFolderId(paper.id), paperId: paper.id, kind: 'annotations', title: '批注汇总 · ' + paper.title },
    { id: 'notes-' + paperFolderId(paper.id), paperId: paper.id, kind: 'paper-note', title: '文献笔记 · ' + paper.title },
  ]);
  const translations = await Promise.all(folders.map(async ({ paper }) => {
    const document = translationDocument(paper);
    if (!(await stat(documentPaths(document.id).source).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    }))?.isFile()) return null;
    return document;
  }));
  return [{ id: 'shared', title: '阅读笔记', kind: 'note' }, ...paperDocs, ...translations.filter(Boolean),
    ...docs.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt))];
}

function translationDocument(paper) {
  return { id: 'translation-' + paperFolderId(paper.id), paperId: paper.id,
    kind: 'translation', title: '历史译稿 · ' + paper.title };
}

async function createDocument(metadata, source, embeddedPdf) {
  const document = { id: randomUUID(), createdAt: new Date().toISOString(), ...metadata };
  const files = documentPaths(document.id);
  await mkdir(files.root);
  if (embeddedPdf) await copyFile(embeddedPdf, join(files.root, 'original.pdf'));
  await writeFile(files.source, source);
  await writeFile(files.metadata, JSON.stringify(document, null, 2) + '\n');
  return document;
}

app.delete('/api/annotations/:id', mutate(async (req, res) => {
  const all = await annotations();
  const index = all.findIndex(item => item.id === req.params.id);
  if (index >= 0) {
    const [before] = all.splice(index, 1);
    await saveAnnotationChange(res, all, index, before, null);
  }
  res.json({ id: req.params.id });
}));

app.get('/api/pdf-info/:id', async (req, res) => {
  const resource = (await readCsv(resourcesFile)).find(row => row.id === req.params.id && row.kind === 'pdf');
  if (!resource) return res.sendStatus(404);
  res.json(await inspectPdf(resourcePath(resource)));
});

async function questionHistory(resource) {
  const root = join(paperRoot, paperFolderId(resource.paper_id), 'ai');
  const digest = await pdfDigest(resourcePath(resource));
  const key = createHash('sha256').update(resource.id).update(digest).digest('hex');
  const file = join(root, 'questions-' + key + '.json');
  const turns = await readFile(file, 'utf8').then(data => JSON.parse(data).turns, error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  return { root, file, digest, turns };
}

const activeQuestions = new Set();
app.post('/api/term-translation', async (req, res) => {
  const term = typeof req.body.term === 'string' ? req.body.term.trim() : '';
  if (!term || term.length > 300) return res.status(400).json({ error: '请选择术语或短句。' });
  const translation = await translateSelection(term, await aiConfig());
  res.set('Cache-Control', 'no-store').json({ translation });
});

app.get('/api/term-explanation/history', async (req, res) => {
  const resource = (await readCsv(resourcesFile)).find(row => row.id === req.query.resourceId && row.kind === 'pdf');
  if (!resource) return res.sendStatus(404);
  const { turns } = await questionHistory(resource);
  res.set('Cache-Control', 'no-store').json({ turns: turns.map(({ continuation, ...turn }) =>
    hasDeepSeekToolMarkup(turn.inPaper) ? { question: turn.question, inPaper: '回答未完成，请重新提问。' } : turn) });
});

app.post('/api/term-explanation', async (req, res) => {
  const { resourceId, page, preview, question, model, effort } = req.body;
  const term = typeof req.body.term === 'string' ? req.body.term.trim() : '';
  const query = typeof question === 'string' ? question : term;
  if (!query.trim() || query.length > (question !== undefined ? 1200 : 300) || !Number.isSafeInteger(page) || page < 1) {
    return res.status(400).json({ error: '请输入问题或选择一段正文。' });
  }
  const resource = (await readCsv(resourcesFile)).find(row => row.id === resourceId && row.kind === 'pdf');
  if (!resource) return res.status(404).json({ error: '找不到原文 PDF。' });
  const paper = (await readCsv(papersFile)).find(row => row.id === resource.paper_id);
  const isQuestion = question !== undefined && !preview;
  if (isQuestion && ((model !== undefined &&
      (typeof model !== 'string' || !model.trim() || model.length > 200 || /[\r\n]/.test(model))) ||
      (effort !== undefined && !['none', 'low', 'medium', 'high', 'max'].includes(effort)))) {
    return res.status(400).json({ error: '请检查模型 ID 和推理强度。' });
  }
  if (isQuestion && activeQuestions.has(resource.id)) {
    return res.status(409).json({ error: '这篇论文正在回答上一个问题，请稍后再试。' });
  }
  if (isQuestion) activeQuestions.add(resource.id);
  try {
    const saved = isQuestion ? await questionHistory(resource) : null;
    const history = (saved?.turns || []).filter(turn => !hasDeepSeekToolMarkup(turn.inPaper)).slice(-2);
    const root = join(paperRoot, paperFolderId(resource.paper_id), 'ai');
    const cacheKey = createHash('sha256').update(resource.id).digest('hex');
    const cacheFile = join(root, 'pdf-text-' + cacheKey + '.json');
    const disk = {
      read: () => readFile(cacheFile, 'utf8').then(JSON.parse).catch(() => null),
      save: async data => {
        try {
          await mkdir(root, { recursive: true });
          await replace(cacheFile, JSON.stringify(data));
        } catch (error) { console.warn('Unable to cache extracted PDF text:', error.code || error.name); }
      },
    };
    const context = isQuestion ? null
      : await paperContext(resourcePath(resource), query, page, [], { question: Boolean(preview), disk });
    if (preview) return res.set('Cache-Control', 'no-store').json(context);
    const config = await aiConfig();
    if (isQuestion && model) config.model = model.trim();
    const { continuation, ...answer } = isQuestion ? await askPaper({
      term: query, title: paper?.title || '', config, history, effort,
      lookup: async search => (await paperContext(resourcePath(resource), search, 0, [], { disk })).passages,
      readPage: pageNumber => readPaperPage(resourcePath(resource), pageNumber, disk),
    }) : await explainTerm({ context, term: query, page, title: paper?.title || '', config });
    const result = { ...answer, model: config.model };
    if (saved) {
      await mkdir(saved.root, { recursive: true });
      await replace(saved.file, JSON.stringify({
        resourceId, digest: saved.digest,
        turns: [...saved.turns, { ...result, continuation, question: query, page,
          time: new Date().toISOString() }],
      }));
    }
    res.set('Cache-Control', 'no-store').json(result);
  } finally {
    if (isQuestion) activeQuestions.delete(resource.id);
  }
});

app.post('/api/convert', mutate(async (req, res) => {
  const { resourceId, first, last, mode } = req.body;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 ||
      last < first || !['editable', 'facsimile'].includes(mode)) return res.sendStatus(400);
  const resource = (await readCsv(resourcesFile)).find(row => row.id === resourceId && row.kind === 'pdf');
  const paper = resource && (await readCsv(papersFile)).find(row => row.id === resource.paper_id);
  if (!paper) return res.sendStatus(404);
  const path = resourcePath(resource);
  let conversion;
  try {
    conversion = await convertPdf({ path, paper, resource, first, last, mode, origin });
  } catch (error) {
    return res.status(422).json({ error: error.message });
  }
  const label = mode === 'editable' ? '正文草稿' : '原版页面';
  const document = await createDocument({
    title: paper.title + ' · ' + label + ' (' + first + '–' + last + ')',
    kind: mode, paperId: paper.id, resourceId, first, last,
  }, conversion.source, mode === 'facsimile' ? path : undefined);
  res.status(201).json({ document, source: conversion.source, textPages: conversion.textPages });
}));

app.post('/api/documents', mutate(async (req, res) => {
  const title = typeof req.body.title === 'string' ? req.body.title.trim().slice(0, 180) : '';
  if (!title) return res.status(400).json({ error: '请输入笔记标题。' });
  const source = noteSource(title);
  const document = await createDocument({ title, kind: 'note' }, source);
  res.status(201).json({ document, source });
}));

app.post('/api/documents/:id/page', mutate(async (req, res) => {
  const files = documentPaths(req.params.id);
  if (!files || !(await stat(files.source).catch(() => null))?.isFile()) return res.sendStatus(404);
  if (files.generated) return res.status(400).json({ error: '请将原页插入文献笔记。' });
  const { resourceId, page } = req.body;
  if (!Number.isSafeInteger(page) || page < 1) return res.sendStatus(400);
  const resource = (await readCsv(resourcesFile)).find(row => row.id === resourceId && row.kind === 'pdf');
  if (!resource) return res.sendStatus(404);
  const path = resourcePath(resource);
  const folder = join(files.root, 'page-assets');
  await mkdir(folder, { recursive: true });
  const filename = randomUUID() + '.pdf';
  const selected = join(folder, filename);
  try {
    await inspectPdf(path, page, page);
    await execute('pdfseparate', ['-f', String(page), '-l', String(page), path, selected],
      { timeout: 35000, windowsHide: true });
  } catch (error) {
    const message = error.code === 'ENOENT' ? '找不到 Poppler 命令 pdfseparate。' :
      String(error.stderr || error.message).trim();
    return res.status(422).json({ error: message });
  }
  const link = new URL(origin);
  link.hash = new URLSearchParams({ pdf: resource.id, page }).toString();
  const code = '#image(' + typstString('page-assets/' + filename) + ', width: 100%, height: 17cm, fit: "contain")\n' +
    '#link(' + typstString(link.href) + ')[原文 · 第 ' + page + ' 页]\n';
  res.status(201).json({ code });
}));

async function generatedSource(files) {
  const folder = (await paperFolders(await readCsv(papersFile))).find(({ root }) => root === files.root);
  if (!folder) return null;
  return regenerateAnnotations(folder.paper, folder.root, await annotations(), await readCsv(resourcesFile));
}

app.post('/api/documents/:id/reveal', async (req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: '此操作需要 Windows 资源管理器。' });
  const files = documentPaths(req.params.id);
  if (!files?.paperId || files.generated || !(await stat(files.source).catch(() => null))?.isFile()) {
    return res.status(404).json({ error: '找不到文献笔记。' });
  }
  res.json({ opened: true, foreground: await revealInExplorer(files.source) });
});

app.get('/api/documents/:id', mutate(async (req, res) => {
  const files = documentPaths(req.params.id);
  if (!files) return res.sendStatus(404);
  const source = files.generated ? await generatedSource(files) : await readFile(files.source, 'utf8');
  if (source === null) return res.sendStatus(404);
  const exists = await stat(files.pdf).catch(() => null);
  res.set('Cache-Control', 'no-store').json({ source, path: files.source, generated: Boolean(files.generated),
    preview: exists && (!files.generated || (await stat(files.source)).mtimeMs <= exists.mtimeMs)
      ? '/api/documents/' + req.params.id + '/pdf?v=' + exists.mtimeMs : null });
}));

async function saveDocument(req, res) {
  const files = documentPaths(req.params.id || 'shared');
  if (!files) return res.sendStatus(404);
  const { source, compile, baseSource } = req.body;
  if (typeof source !== 'string') return res.sendStatus(400);
  const before = files.generated ? await generatedSource(files) : await readFile(files.source, 'utf8');
  if (before === null) return res.sendStatus(404);
  if (!files.generated && typeof baseSource === 'string' && before !== baseSource && before !== source) {
    return res.status(409).json({ error: '磁盘上的 Typst 已被修改。请先保存当前编辑副本，再重读源文件。' });
  }
  if (!files.generated && before !== source) await replace(files.source, source);
  if (!compile) return res.json({ saved: true });
  const papers = await readCsv(papersFile);
  const bibliography = Object.fromEntries(papers.map(paper => [
    'paper-' + paper.id,
    { type: 'article', title: paper.title, ...(paper.authors && {
      author: paper.authors.split('|').map(name => name.trim()).filter(Boolean),
    }),
      ...(/^\d{4}$/.test(paper.year) && { date: Number(paper.year) }) }
  ]));
  await replace(files.bibliography, JSON.stringify(bibliography, null, 2));
  const building = join(files.root, 'building.pdf');
  try {
    await execute('typst', ['compile', '--root', files.root, files.source, building],
      { timeout: 45000, windowsHide: true });
    await rename(building, files.pdf);
    res.json({ source: files.generated ? before : undefined,
      preview: '/api/documents/' + (req.params.id || 'shared') + '/pdf?v=' + Date.now() });
  } catch (error) {
    res.status(422).json({ error: String(error.stderr || error.message), saved: true });
  }
}

app.post('/api/note', mutate(saveDocument));
app.post('/api/documents/:id', mutate(saveDocument));
app.get('/api/documents/:id/pdf', (req, res) => {
  const files = documentPaths(req.params.id);
  if (!files) return res.sendStatus(404);
  res.sendFile(files.pdf);
});
app.get('/api/note.pdf', (_req, res) => res.sendFile(previewFile));
app.use((error, _req, res, _next) => {
  console.error(error);
  if (!res.headersSent) res.status(error.status || 500).json({ error: error.message });
});
app.listen(port, '127.0.0.1', () => console.log('PaperLink ' + origin + '\n' + library));
