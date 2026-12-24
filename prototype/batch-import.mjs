import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pdfImportMetadata } from './conversion.mjs';
import { libraryResources, readTagDefinitions, readYamlLibrary, yamlTagOptions } from './yaml-library.mjs';

const maxEntries = 500;
const titleKey = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const doiKey = value => /^(?:(?:https?:\/\/(?:dx\.)?doi\.org\/)|doi:\s*)?(10\.\d{4,9}\/\S+)$/i
  .exec(value?.trim() || '')?.[1].toLowerCase();
const urlKey = value => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && (url.pathname !== '/' || url.search)
      ? url.host + url.pathname.replace(/\/$/, '') + url.search : null;
  } catch { return null; }
};

function tagPaths(options) {
  const byId = new Map(options.map(tag => [tag.id, tag]));
  return new Map(options.map(tag => {
    const names = [];
    const visited = new Set();
    for (let node = tag; node && !visited.has(node.id); node = byId.get(node.parent_id)) {
      visited.add(node.id);
      names.unshift(node.name);
    }
    return [tag.id, JSON.stringify(names)];
  }));
}

async function sourceEntries(paths) {
  const entries = [];
  for (const path of paths) {
    if (['.yaml', '.yml'].includes(extname(path).toLowerCase())) {
      if (!(await stat(path).catch(() => null))?.isFile()) {
        throw Object.assign(new Error('找不到专题库：' + path), { status: 400 });
      }
      const data = await readYamlLibrary(path);
      if (entries.length + data.papers.length > maxEntries) {
        throw Object.assign(new Error('每批最多预览 500 篇文献。'), { status: 400 });
      }
      const definitions = basename(path).toLowerCase() === 'tags.yaml' ? null :
        await readTagDefinitions(join(dirname(path), 'tags.yaml'));
      const tags = tagPaths(yamlTagOptions(definitions || data));
      const extra = new Set((data.resources || []).map(resource => resource.paper_id));
      for (const paper of data.papers) {
        entries.push({ path, tags, extraResources: extra.has(paper.id), paper: {
          ...paper, local_path: paper.local_path ? resolve(dirname(path), paper.local_path) : '',
        } });
      }
    } else {
      const info = await stat(path).catch(() => null);
      const metadata = info?.isFile() ? await pdfImportMetadata(path).catch(() => ({})) : {};
      const authors = metadata.authors || '';
      entries.push({ path, pdfOnly: true, paper: {
        title: metadata.title || basename(path, extname(path)), authors,
        first_author: authors.split(/\s*(?:\||;|\band\b|、)\s*/i)[0], local_path: path,
      }, fallbackTitle: !metadata.title });
    }
    if (entries.length > maxEntries) {
      throw Object.assign(new Error('每批最多预览 500 篇文献。'), { status: 400 });
    }
  }
  return entries;
}

export async function batchPlan(paths, library, target, options, digest) {
  if (!Array.isArray(paths) || !paths.length || paths.length > maxEntries ||
      paths.some(path => typeof path !== 'string' || !isAbsolute(path) ||
        !['.pdf', '.yaml', '.yml'].includes(extname(path).toLowerCase()))) {
    throw Object.assign(new Error('每行请输入一个本地 PDF 或专题库 YAML 的完整路径。'), { status: 400 });
  }
  const entries = await sourceEntries([...new Set(paths.map(path => resolve(path)))]);
  const targetTags = Map.groupBy(tagPaths(options), ([, path]) => path);
  const pdfs = Map.groupBy(libraryResources(target).filter(item => item.kind === 'pdf'), item => item.paper_id);
  const availablePdf = new Map();
  async function pdfInfo(path) {
    if (!availablePdf.has(path)) {
      const info = await stat(path).catch(() => null);
      availablePdf.set(path, info?.isFile() ? info : null);
    }
    return availablePdf.get(path);
  }
  const hashes = new Map();
  async function pdfHash(path) {
    if (!hashes.has(path)) hashes.set(path, digest(path));
    return hashes.get(path);
  }

  const indexed = target.papers.map(paper => ({
    paper, files: (pdfs.get(paper.id) || []).map(item => resolve(library, item.location)), origin: '库内',
  }));
  const rows = [];
  for (const [index, entry] of entries.entries()) {
    const { id, pdf_id, tag_notes, tags, ...paper } = entry.paper;
    const warnings = [];
    const path = paper.local_path || '';
    const info = path && extname(path).toLowerCase() === '.pdf' ? await pdfInfo(path) : null;
    if (!info) {
      paper.local_path = '';
      warnings.push(path ? '找不到可用的主 PDF' : '未关联主 PDF');
    }
    if (entry.fallbackTitle) warnings.push('标题暂用文件名');
    if (entry.extraResources) warnings.push('只导入题录和主 PDF，附加资源链接需另行处理');
    const matchedTags = new Map();
    for (const tag of new Set([...(tags || []), ...Object.keys(tag_notes || {})])) {
      const tagPath = entry.tags?.get(tag);
      const matches = targetTags.get(tagPath);
      if (matches?.length === 1) matchedTags.set(tag, matches[0][0]);
      else warnings.push('未匹配标签：' + (tagPath ? JSON.parse(tagPath).join(' → ') : tag));
    }
    paper.tags = [...new Set((tags || []).filter(tag => matchedTags.has(tag)).map(tag => matchedTags.get(tag)))];
    const notes = Object.entries(tag_notes || {}).filter(([tag]) => matchedTags.has(tag));
    if (notes.length) paper.tag_notes = Object.fromEntries(notes.map(([tag, note]) => [matchedTags.get(tag), note]));

    const missing = [!paper.first_author && !paper.authors && '第一作者',
      !paper.published && !paper.year && '发表日期', !paper.publication && '出版物'].filter(Boolean);
    if (missing.length) warnings.push('缺少' + missing.join('、'));
    const doi = doiKey(paper.doi) || doiKey(paper.web_url);
    const url = urlKey(paper.web_url);
    const title = titleKey(paper.title);
    let duplicate = doi && indexed.find(item => doi === (doiKey(item.paper.doi) || doiKey(item.paper.web_url)));
    let reason = duplicate ? 'DOI 相同' : '';
    if (!duplicate && url) {
      duplicate = indexed.find(item => url === urlKey(item.paper.web_url));
      if (duplicate) reason = '网页链接相同';
    }
    if (!duplicate && info) {
      for (const item of indexed) {
        for (const file of item.files) {
          const samePath = process.platform === 'win32' ? file.toLowerCase() === path.toLowerCase() : file === path;
          if (samePath || ((await pdfInfo(file))?.size === info.size && await pdfHash(file) === await pdfHash(path))) {
            duplicate = item;
            reason = samePath ? 'PDF 路径相同' : 'PDF 内容相同';
            break;
          }
        }
        if (duplicate) break;
      }
    }
    const sameTitle = !duplicate && title && !entry.fallbackTitle &&
      indexed.find(item => titleKey(item.paper.title) === title);
    if (sameTitle) warnings.push('同名文献待核对：' + sameTitle.paper.title);
    const status = duplicate ? 'duplicate' : entry.pdfOnly && !info ? 'invalid' : sameTitle ? 'review' : 'new';
    rows.push({ index, paper, source: entry.path, warnings, status,
      fileRevision: info ? [info.size, info.mtimeMs] : null,
      ...(duplicate && { match: duplicate.origin + ' · ' + reason + ' · ' + duplicate.paper.title }) });
    if (status === 'new' || status === 'review') indexed.push({ paper, files: info ? [path] : [], origin: '本批' });
  }
  const token = createHash('sha256').update(JSON.stringify([target, options, rows])).digest('hex');
  return { token, rows };
}
