import { readFile } from 'node:fs/promises';
import { parse, stringify } from 'yaml';

export function validResearchGroups(groups) {
  return Array.isArray(groups) && groups.every(group => typeof group === 'string' &&
    group.trim() && group === group.trim() && !/[|\r\n]/.test(group)) &&
    new Set(groups).size === groups.length;
}

export async function readYamlLibrary(file) {
  const { data, issues } = await inspectYamlLibrary(file);
  if (issues.length) throw Object.assign(new Error('library.yaml · ' + issues[0]), { status: 422 });
  return data;
}

export async function inspectYamlLibrary(file) {
  let data;
  try {
    data = parse(await readFile(file, 'utf8'));
  } catch (error) {
    return { issues: [error.message] };
  }
  return { data, issues: validateYamlLibrary(data) };
}

export function validateYamlLibrary(data) {
  const issues = [];
  const nonempty = value => typeof value === 'string' && Boolean(value.trim());
  if (data?.version !== 1 || !Array.isArray(data.papers)) {
    return ['必须包含 version: 1 和 papers 列表'];
  }
  if (Object.hasOwn(data, 'pdf_storage') && !['archive', 'link'].includes(data.pdf_storage)) {
    issues.push('pdf_storage 必须是 archive 或 link');
  }
  const papers = new Set();
  const resources = new Set();
  function register(id, seen, path) {
    if (!nonempty(id)) issues.push(path + ' 必须是非空字符串');
    else if (seen.has(id)) issues.push(path + ' 重复 · ' + id);
    else seen.add(id);
  }
  for (const [index, paper] of data.papers.entries()) {
    const path = 'papers[' + index + ']' + (nonempty(paper?.id) ? ' · ' + paper.id : '');
    register(paper?.id, papers, path + ' · id');
    if (!nonempty(paper?.title)) issues.push(path + ' · title 必须是非空字符串');
    if (!paper || typeof paper !== 'object') continue;
    for (const field of ['tags', 'legacy_tags']) {
      if (paper[field] != null && (!Array.isArray(paper[field]) || !paper[field].every(nonempty))) {
        issues.push(path + ' · ' + field + ' 必须是字符串列表');
      }
    }
    if (Object.hasOwn(paper, 'tag_notes')) {
      const notes = paper.tag_notes;
      if (!notes || typeof notes !== 'object' || Array.isArray(notes) ||
          Object.entries(notes).some(([id, note]) => !nonempty(id) || typeof note !== 'string')) {
        issues.push(path + ' · tag_notes 必须是标签引用到说明文字的映射');
      }
    }
    if (Object.hasOwn(paper, 'research_groups') && !validResearchGroups(paper.research_groups)) {
      issues.push(path + ' · research_groups 必须是无重复的组别名称列表');
    }
    for (const field of ['local_path', 'pdf_id', 'authors', 'first_author', 'publication', 'web_url', 'progress',
      'importance', 'progress_note', 'importance_note', 'key_points', 'doi', 'publication_type',
      'organization_type', 'research_group', 'affiliation', 'field']) {
      if (paper[field] != null && typeof paper[field] !== 'string') issues.push(path + ' · ' + field + ' 必须是字符串');
    }
    if (paper.local_path) register(paper.pdf_id || paper.id, resources, path + ' · PDF ID');
  }
  if (data.resources != null) {
    if (!Array.isArray(data.resources)) issues.push('resources 必须是列表');
    else for (const [index, resource] of data.resources.entries()) {
      const path = 'resources[' + index + ']';
      register(resource?.id, resources, path + ' · id');
      if (!papers.has(resource?.paper_id)) issues.push(path + ' 指向不存在的文献');
      for (const field of ['kind', 'location']) {
        if (!nonempty(resource?.[field])) issues.push(path + ' · ' + field + ' 必须是非空字符串');
      }
    }
  }
  const tags = new Set();
  function visit(nodes, path, parents = new Set()) {
    if (!Array.isArray(nodes) || parents.has(nodes)) {
      issues.push(path + ' 必须是无循环的标签列表');
      return;
    }
    parents.add(nodes);
    for (const [index, node] of nodes.entries()) {
      const entry = path + '[' + index + ']';
      register(node?.id, tags, entry + ' · id');
      if (!nonempty(node?.name)) issues.push(entry + ' · name 必须是非空字符串');
      if (node?.children != null) visit(node.children, entry + '.children', parents);
    }
    parents.delete(nodes);
  }
  if (data.tag_options != null) {
    visit(data.tag_options, 'tag_options');
    if (Array.isArray(data.tag_options)) for (const tag of data.tag_options) {
      if (tag?.parent_id && !tags.has(tag.parent_id)) issues.push('tag_options · ' + tag.id + ' 的上级标签不存在');
    }
  } else if (data.taxonomy != null) {
    try { taxonomyOptions(data.taxonomy); } catch (error) { issues.push(error.message); }
  }
  return issues;
}

export const serializeLibrary = data => stringify(data, { lineWidth: 0, aliasDuplicateObjects: false });

export async function readTagDefinitions(file) {
  try {
    const data = parse(await readFile(file, 'utf8'));
    if (!Array.isArray(data?.taxonomy)) throw new Error('必须包含 taxonomy 标签列表');
    const [issue] = validateYamlLibrary({ version: 1, papers: [], taxonomy: data.taxonomy });
    if (issue) throw new Error(issue);
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Object.assign(new Error('tags.yaml · ' + error.message), { status: 422 });
  }
}

export function numberTagOptions(options) {
  const children = Map.groupBy(options, node => node.parent_id || '');
  const numbered = new Map();
  function visit(parent, path = '') {
    for (const [index, node] of (children.get(parent) || []).entries()) {
      if (!node.id || numbered.has(node.id)) continue;
      const code = path ? path + '-' + (index + 1) : String(index + 1);
      numbered.set(node.id, code);
      visit(node.id, code);
    }
  }
  visit('');
  return options.map(node => ({ ...node, code: numbered.get(node.id) || '' }));
}

function taxonomyOptions(taxonomy) {
  const active = new Set();
  const ids = new Set();
  const options = [];
  function visit(nodes, parent_id = '', path = '') {
    if (!Array.isArray(nodes) || active.has(nodes)) throw new Error((path || 'taxonomy') + ' 下必须是无循环的标签列表');
    active.add(nodes);
    const siblings = new Set();
    for (const item of nodes) {
      const entries = item && typeof item === 'object' && !Array.isArray(item) ? Object.entries(item) : [];
      const legacy = Object.hasOwn(item ?? {}, 'id') && Object.hasOwn(item ?? {}, 'name');
      const [name, children] = legacy ? [item.name, item.children ?? []]
        : typeof item === 'string' ? [item, []] : entries.length === 1 ? entries[0] : [];
      if (typeof name !== 'string' || !name.trim() || name !== name.trim() || /[|\r\n]/.test(name)) {
        throw new Error((path || 'taxonomy') + ' 包含无效标签名称');
      }
      if (!legacy && siblings.has(name)) throw new Error((path || 'taxonomy') + ' 下的标签名称重复 · ' + name);
      if (!legacy) siblings.add(name);
      const segment = name.replaceAll('~', '~0').replaceAll('/', '~1');
      const fullPath = path ? path + '/' + segment : segment;
      const id = legacy ? item.id : fullPath;
      if (typeof id !== 'string' || !id.trim()) throw new Error(fullPath + ' 的 id 必须是非空字符串');
      if (ids.has(id)) throw new Error(fullPath + ' 的 id 重复 · ' + id);
      ids.add(id);
      options.push({ id, name, parent_id });
      visit(children, id, fullPath);
    }
    active.delete(nodes);
  }
  visit(taxonomy);
  return options;
}

export function yamlTagOptions(data) {
  return numberTagOptions(data.tag_options || taxonomyOptions(data.taxonomy || []));
}

export function paperView(paper) {
  return {
    ...paper,
    research_groups: paper.research_groups ??
      [...new Set((paper.research_group || '').split('|').map(group => group.trim()).filter(Boolean))],
    authors: paper.authors || paper.first_author || '',
    venue: paper.publication || '',
    published: String(paper.published || paper.year || ''),
    year: String(paper.published || paper.year || '').slice(0, 4),
    tags: (paper.legacy_tags || []).join('|'),
    tag_ids: (paper.tags || []).join('|'),
  };
}

export function libraryResources(data) {
  return [
    ...data.papers.filter(paper => paper.local_path).map(paper => ({
      id: paper.pdf_id || paper.id, paper_id: paper.id, kind: 'pdf', role: 'primary',
      label: '主 PDF', location: paper.local_path,
    })),
    ...(data.resources || []),
  ];
}

export function updateYamlPaper(paper, values) {
  const { venue, tags, tag_ids, ...fields } = values;
  Object.assign(paper, fields);
  if (fields.research_groups !== undefined) delete paper.research_group;
  else if (fields.research_group !== undefined) delete paper.research_groups;
  for (const field of ['progress_note', 'importance_note']) {
    if (fields[field] === '') delete paper[field];
  }
  if (venue !== undefined) paper.publication = venue;
  if (tags !== undefined) paper.legacy_tags = tags.split('|').filter(Boolean);
  if (tag_ids !== undefined) paper.tags = tag_ids.split('|').filter(Boolean);
  if (values.published !== undefined) delete paper.year;
}
