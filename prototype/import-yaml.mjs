import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { parse as parseCsv } from 'csv-parse/sync';
import { parse } from 'yaml';
import { serializeLibrary } from './yaml-library.mjs';

const [mode, source, destination] = process.argv.slice(2);
if (!['pilot', 'workbook'].includes(mode) || !source || !destination) {
  throw new Error('Usage: node prototype/import-yaml.mjs <pilot|workbook> <CSV library|workbook JSON> <new YAML library>');
}

const taxonomy = parse(await readFile(new URL('./taxonomy.yaml', import.meta.url), 'utf8'));
const data = { version: 1, ...taxonomy, papers: [] };
const nonempty = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== '' && value != null));

if (mode === 'pilot') {
  const readCsv = async file => parseCsv(await readFile(join(source, file), 'utf8'), { bom: true, columns: true });
  const papers = await readCsv('papers.csv');
  const resources = await readCsv('resources.csv');
  const known = new Set();
  data.papers = papers.map(({ id, title, authors, published, year, venue, doi, tags, tag_ids, ...fields }) => {
    const pdfs = resources.filter(row => row.paper_id === id && row.kind === 'pdf');
    const pdf = pdfs.find(row => row.role === 'primary') || pdfs[0];
    if (pdf) known.add(pdf.id);
    return {
      id, title, first_author: (authors || '').split('|')[0].trim(), publication: venue || '',
      web_url: doi ? 'https://doi.org/' + doi : '', local_path: pdf?.location || '',
      tags: (tag_ids || '').split('|').filter(Boolean),
      ...nonempty({ ...fields, authors, doi, pdf_id: pdf?.id, published: published || year }),
      ...((tags || '').trim() ? { legacy_tags: tags.split('|').filter(Boolean) } : {}),
    };
  });
  data.resources = resources.filter(resource => !known.has(resource.id));
  const normalizePath = location => isAbsolute(location) ? location : resolve(source, location);
  for (const paper of data.papers) if (paper.local_path) paper.local_path = normalizePath(paper.local_path);
  for (const resource of data.resources) {
    if (resource.kind !== 'web') resource.location = normalizePath(resource.location);
  }
  if (data.papers.some(paper => paper.tags.length)) {
    data.tag_options = await readCsv('tag-options.csv');
    if (data.tag_options.some(row => !('parent_id' in row))) {
      // The IDs remain available even when an old vocabulary needs manual mapping.
      delete data.tag_options;
    } else {
      data.taxonomy = undefined;
    }
  }
} else {
  const workbook = JSON.parse(await readFile(source, 'utf8'));
  data.selection = workbook.selection;
  const records = new Map();
  for (const row of workbook.records) {
    const key = row.web_url ? row.web_url.replace(/\/$/, '') : [row.title, row.published, row.publication].join('|');
    if (records.has(key)) {
      records.get(key).source_rows.push(row.source_rows[0]);
      continue;
    }
    const digest = createHash('sha256').update('aminer:' + key).digest('hex').slice(0, 32);
    const id = [digest.slice(0, 8), digest.slice(8, 12), digest.slice(12, 16), digest.slice(16, 20), digest.slice(20)].join('-');
    records.set(key, { id, ...row, tags: [] });
  }
  data.papers = [...records.values()];
}

await mkdir(destination);
if (mode === 'pilot') {
  const indexFiles = new Set(['papers.csv', 'resources.csv', 'tag-options.csv', 'library.yaml']);
  for (const name of await readdir(source)) {
    if (!indexFiles.has(name)) await cp(join(source, name), join(destination, name), { recursive: true, force: false });
  }
}
await writeFile(join(destination, 'library.yaml'), serializeLibrary(data), { flag: 'wx' });
console.log(JSON.stringify({ directory: resolve(destination), papers: data.papers.length, source: basename(source) }));
