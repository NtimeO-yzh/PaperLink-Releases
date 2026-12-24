import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { SaxesParser } from 'saxes';
import { typstString } from './web/typst-string.js';

const execute = promisify(execFile);
const options = { timeout: 45000, maxBuffer: 48 * 1024 * 1024, windowsHide: true };

async function poppler(command, args) {
  try {
    return (await execute(command, args, options)).stdout;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('找不到 Poppler 命令 ' + command + '。');
    throw new Error(String(error.stderr || error.message).trim());
  }
}

export async function pdfImportMetadata(path) {
  const summary = await poppler('pdfinfo', [path]);
  const field = name => summary.match(new RegExp('^' + name + ':[ \\t]*([^\\r\\n]+)', 'm'))?.[1].trim() || '';
  return { title: field('Title'), authors: field('Author') };
}

export async function inspectPdf(path, first, last) {
  const summary = await poppler('pdfinfo', [path]);
  const total = Number(summary.match(/^Pages:\s+(\d+)/m)?.[1]);
  if (!total) throw new Error('无法读取 PDF 页数。');
  if (last === undefined) return { total };
  if (first < 1 || last < first || last > total) throw new Error('原文页码超出范围。');
  const details = await poppler('pdfinfo', ['-f', String(first), '-l', String(last), '-box', path]);
  const rotations = Object.fromEntries([...details.matchAll(/^Page\s+(\d+)\s+rot:\s+(-?\d+)/gm)]
    .map(match => [Number(match[1]), Number(match[2])]));
  return { total, rotations };
}

function parseLayout(xml) {
  const pages = [];
  const parser = new SaxesParser();
  let page, block, line, word;
  parser.on('opentag', ({ name, attributes }) => {
    if (name === 'page') {
      page = { width: Number(attributes.width), height: Number(attributes.height), blocks: [] };
      pages.push(page);
    } else if (name === 'block' && page) {
      block = {
        left: Number(attributes.xMin), right: Number(attributes.xMax),
        top: Number(attributes.yMin), bottom: Number(attributes.yMax), lines: [],
      };
      page.blocks.push(block);
    } else if (name === 'line' && block) {
      line = [];
      block.lines.push(line);
    } else if (name === 'word' && line) {
      word = '';
    }
  });
  parser.on('text', text => { if (word !== undefined) word += text; });
  parser.on('closetag', ({ name }) => {
    if (name === 'word' && line && word !== undefined) {
      line.push(word.replace(/[\uFB00-\uFB06]/g, glyph => glyph.normalize('NFKC')));
      word = undefined;
    } else if (name === 'line') {
      line = undefined;
    } else if (name === 'block') {
      block = undefined;
    } else if (name === 'page') {
      page = undefined;
    }
  });
  // Some embedded PDF fonts emit control glyphs that XML 1.0 cannot represent.
  parser.write(xml.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')).close();
  return pages;
}

function orderBlocks({ width, blocks }) {
  const middle = width / 2;
  const margin = width * 0.045;
  const side = block => {
    if (block.right <= middle + margin && block.left < middle - margin) return -1;
    if (block.left >= middle - margin && block.right > middle + margin) return 1;
    return 0;
  };
  const left = blocks.filter(block => side(block) === -1 && block.right - block.left > width * 0.2);
  const right = blocks.filter(block => side(block) === 1 && block.right - block.left > width * 0.2);
  const byHeight = (a, b) => a.top - b.top || a.left - b.left;
  const sorted = [...blocks].sort(byHeight);
  const overlappingColumns = left.some(a => right.some(b => Math.min(a.bottom, b.bottom) >
    Math.max(a.top, b.top) + 9));
  if (!overlappingColumns) return sorted;

  const ordered = [];
  let band = [];
  for (const block of sorted) {
    if (side(block)) {
      band.push(block);
    } else {
      ordered.push(...band.sort((a, b) => side(a) - side(b) || byHeight(a, b)), block);
      band = [];
    }
  }
  return ordered.concat(band.sort((a, b) => side(a) - side(b) || byHeight(a, b)));
}

function reflow(block) {
  return block.lines.map(line => line.join(' ').trim()).filter(Boolean).reduce((text, line) => {
    if (!text) return line;
    if (text.endsWith('\u00AD')) return text.slice(0, -1) + line;
    if (/[\p{L}]-$/u.test(text) && /^\p{Ll}/u.test(line)) return text + line;
    return text + ' ' + line;
  }, '');
}

function looksLikeHeading(text) {
  return /^(abstract|introduction|methods|results|discussion|conclusions?|references|acknowledgments?)$/iu.test(text) ||
    /^\d+(?:\.\d+)*\.? [\p{Lu}][^.!?]{1,75}$/u.test(text);
}

function draftPage(page, title, number) {
  const paragraphs = [];
  const fragments = [];
  for (const block of orderBlocks(page)) {
    const text = reflow(block);
    if (!text || (number === 1 && text === title)) continue;
    const heading = block.lines.length === 1 && looksLikeHeading(text);
    const short = [...text].length <= 22 && text.split(/\s+/).length <= 4;
    const symbol = /[%()=+÷×]/u.test(text) || /^\s*[\d-]/.test(text);
    const narrow = block.right - block.left < page.width * 0.25;
    if (heading) {
      paragraphs.push('#heading(level: 3, text(' + typstString(text) + '))');
    } else if (short && (symbol || (narrow && block.lines.length > 1))) {
      fragments.push(text);
    } else {
      paragraphs.push('#text(' + typstString(text) + ')');
    }
  }
  if (fragments.length) {
    paragraphs.push('#text(size: 9pt, fill: luma(95))[' +
      '零散文字（图表、公式或页码等）：#text(' + typstString(fragments.join(' · ')) + ')]');
  }
  return paragraphs.length ? paragraphs.join('\n\n') : '_此页没有可提取的正文_';
}

export async function convertPdf({ path, paper, resource, first, last, mode, origin }) {
  const { rotations } = await inspectPdf(path, first, last);
  const xml = await poppler('pdftotext', ['-f', String(first), '-l', String(last),
    '-cropbox', '-enc', 'UTF-8', '-bbox-layout', path, '-']);
  const pages = parseLayout(xml);
  if (pages.length !== last - first + 1 || pages.some(page => !(page.width > 0 && page.height > 0))) {
    throw new Error('提取到的 PDF 页面数量或尺寸有误。');
  }
  const textPages = pages.filter(page => page.blocks.some(block => reflow(block))).length;
  if (mode === 'editable' && !textPages) {
    throw new Error('所选页面没有可提取的文字。可以改用「保留原版页面」。');
  }
  if (mode === 'facsimile') {
    const blocks = pages.map((page, index) => {
      const rotation = rotations[first + index] ?? 0;
      const rotated = Math.abs(rotation % 180) === 90;
      const width = rotated ? page.height : page.width;
      const height = rotated ? page.width : page.height;
      return '#page(width: ' + width + 'pt, height: ' + height + 'pt, margin: 0pt)[\n' +
        '  #image("original.pdf", page: ' + (first + index) + ', width: 100%, height: 100%, fit: "stretch")\n]\n';
    });
    return { source: '// Original PDF pages ' + first + '–' + last + '\n\n' + blocks.join('\n'), textPages };
  }
  const header = '// Editable transcription of PDF pages ' + first + '–' + last + '\n' +
    '// Review paragraph order, formulas, tables, and line-end hyphens against the linked PDF.\n' +
    '#set page(margin: (x: 25mm, y: 24mm))\n#set text(size: 11pt)\n' +
    '#set par(justify: true)\n#heading(level: 1, text(' + typstString(paper.title) + '))\n\n';
  const body = pages.map((page, index) => {
    const number = first + index;
    const link = new URL(origin);
    link.hash = new URLSearchParams({ pdf: resource.id, page: number }).toString();
    return '#heading(level: 2)[原文第 ' + number + ' 页]\n' +
      '#link(' + typstString(link.href) + ')[打开原文]\n\n' +
      draftPage(page, paper.title, number);
  }).join('\n\n');
  return { source: header + body + '\n', textPages };
}
