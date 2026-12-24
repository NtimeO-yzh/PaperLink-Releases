import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const port = 41800 + Math.floor(Math.random() * 1000);
const url = 'http://127.0.0.1:' + port;
const scratch = await mkdtemp(join(tmpdir(), 'PaperLink-smoke-'));
const example = await readFile(new URL('./example.typ', import.meta.url), 'utf8');
const reasoningModel = 'DeepSeek-V4.1-Flash-1017';
await writeFile(join(scratch, 'example.typ'), example + '\n=== Index Terms\nOpticalIndex Example Term\n\n=== References\nBibliographySample Original Citation\n');
let explainRequest;
const chatAnswer = '  **模型正文**\n\n第二段。\n\n- 一项\n\n|列|值|\n|-|-|\n|次数|2|\n\n<img src=x onerror="alert(1)">\n\n[危险](javascript:alert(1))\n';
let modelRequest;
let directTerm;
let releaseTermContext;
const mockModel = createServer(async (request, response) => {
  if (request.url === '/v1/models' && request.method === 'GET') {
    response.end(JSON.stringify({ data: [{ id: 'test-model' }, { id: reasoningModel }, { id: 'test-unused' }] }));
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  modelRequest = JSON.parse(body);
  if (modelRequest.messages[0].content.startsWith('把选中的单词')) {
    directTerm = modelRequest.messages[1].content;
    response.end(JSON.stringify({ choices: [{ message: { content: '回到原文' } }] }));
    return;
  }
  if (modelRequest.tools) {
    const messages = modelRequest.messages;
    const userIndex = messages.findLastIndex(message => message.role === 'user');
    const prompt = messages[userIndex].content;
    const currentTools = messages.slice(userIndex + 1).filter(message => message.role === 'tool');
    assert.equal(modelRequest.tools[0].function.name, 'search_paper');
    assert.ok(messages.every(({ role }) => role !== 'system'));
    if (prompt === '  介绍 Pretrain  ') {
      response.end(JSON.stringify({ choices: [{ message: { content: chatAnswer } }] }));
      return;
    }
    if (prompt === '这个证据怎么回查？') {
      assert.ok(messages.slice(0, userIndex).some(message =>
        message.role === 'tool' && JSON.parse(message.content).page === 1));
    }
    if (currentTools.length === 2) {
      const page = JSON.parse(currentTools[1].content);
      assert.equal(page.page, 1);
      assert.match(page.text, /literature note/);
      response.end(JSON.stringify({ usage: { prompt_tokens: 550, completion_tokens: 120, prompt_cache_hit_tokens: 320 },
        choices: [{ message: { content: chatAnswer } }] }));
      return;
    }
    if (currentTools.length === 1) {
      const { passages } = JSON.parse(currentTools[0].content);
      assert.ok(passages.some(passage => passage.text.includes('literature note')));
      assert.equal(modelRequest.tool_choice, 'auto', 'PDF access must remain available for a follow-up read');
    }
    if (prompt === '本文的证据是什么？' && currentTools.length === 0) {
      const content = [
        '<｜｜DSML｜｜ calls>',
        '<｜｜DSML｜｜ invoke name="search_paper">',
        '<｜｜DSML｜｜ parameter name="query" string="true">literature note</｜｜DSML｜｜ parameter>',
        '</｜｜DSML｜｜ invoke>',
        '</｜｜DSML｜｜ calls>',
      ].join('\n');
      response.end(JSON.stringify({
        usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 0 },
        choices: [{ finish_reason: 'stop', message: { content } }],
      }));
      return;
    }
    response.end(JSON.stringify({
      usage: { prompt_tokens: currentTools.length ? 1 : 100, completion_tokens: 20, prompt_cache_hit_tokens: 0 },
      choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{
        id: 'lookup-example-' + userIndex + '-' + currentTools.length, type: 'function',
        function: { name: 'search_paper', arguments: JSON.stringify(currentTools.length ? { page: 1 } : { query: 'literature note' }) },
      }] } }],
    }));
    return;
  }
  explainRequest = JSON.parse(modelRequest.messages[1].content);
  const passages = explainRequest.passages;
  const evidence = passages?.find(passage => passage.page === 1 && passage.text.includes('literature note'));
  if (explainRequest.term) await new Promise(resolve => { releaseTermContext = resolve; });
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({ usage: { prompt_tokens: 550, completion_tokens: 120, prompt_cache_hit_tokens: 320 },
    choices: [{ message: { content: JSON.stringify({
    general: '原文是一手资料。',
    inPaper: '本文要求回到原文核对阅读笔记。',
    inferred: false,
    evidence: [
      { id: evidence?.id, quote: 'literature note' },
      { id: evidence?.id, quote: 'fabricated quote' },
    ],
  }) } }] }));
});
await new Promise(resolve => mockModel.listen(0, '127.0.0.1', resolve));
const serverOptions = {
  env: { ...process.env, PAPERLINK_PORT: String(port), PAPERLINK_LIBRARY: scratch,
    PAPERLINK_STATE_DIR: join(scratch, 'app-state'),
    PAPERLINK_AI_BASE_URL: 'http://127.0.0.1:' + mockModel.address().port + '/v1',
    PAPERLINK_AI_MODEL: 'test-model', PAPERLINK_AI_API_KEY: '',
  }, stdio: 'inherit',
};
let server = spawn(process.execPath, ['prototype/server.mjs'], serverOptions);
let browser;
try {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await fetch(url).then(response => response.ok).catch(() => false)) break;
    await setTimeout(200);
  }
  browser = await chromium.launch({ channel: 'msedge' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 980 } });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => console.error(error));
  await page.goto(url);
  const readerButton = page.getByRole('button', { name: '阅读器', exact: true });
  await page.locator('#library-view').waitFor();
  await readerButton.click();
  assert.equal(await page.locator('#library-view').isVisible(), true);
  assert.equal(await page.locator('#reader-count').textContent(), '0');
  await page.getByRole('button', { name: 'Reading a paper with traceable notes', exact: true }).click();
  await page.locator('.textLayer span').first().waitFor();
  await page.waitForFunction(() => document.querySelector('h1 .app-wordmark')?.naturalWidth > 0);
  assert.equal(await page.locator('.pdf-page').count(), 2);
  for (const summary of await page.locator('#sidebar-sections > .section:not([hidden]) > summary').all()) {
    await summary.click();
    assert.equal(await summary.evaluate(node => node.parentElement.open), false);
    await summary.click();
    assert.equal(await summary.evaluate(node => node.parentElement.open), true);
  }
  await page.locator('#reader-scroll').hover();
  const pdfWidth = () => page.locator('.pdf-page').first().evaluate(node => node.offsetWidth);
  const originalWidth = await pdfWidth();
  const readingWidth = await page.locator('#reader-scroll').evaluate(node => {
    const { paddingLeft, paddingRight } = getComputedStyle(node);
    return node.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
  });
  assert.ok(Math.abs(originalWidth - readingWidth * 0.8) <= 1);
  const sampleRatio = await page.locator('.pdf-page canvas').first().evaluate(node =>
    node.width / Number.parseFloat(node.style.width));
  const firstPage = await page.locator('.pdf-page').first().boundingBox();
  const pointer = { x: firstPage.x + firstPage.width * 0.65, y: firstPage.y + 180 };
  const pointerY = (pointer.y - firstPage.y) / firstPage.height;
  await page.mouse.move(pointer.x, pointer.y);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, -120);
  await page.keyboard.up('Shift');
  await page.waitForFunction(width => document.querySelector('.pdf-page')?.offsetWidth > width, originalWidth);
  await page.locator('.textLayer span').first().waitFor();
  const enlargedPage = await page.locator('.pdf-page').first().boundingBox();
  assert.ok(Math.abs(enlargedPage.y + pointerY * enlargedPage.height - pointer.y) <= 2,
    'PDF zoom should keep the original text under the pointer vertically');
  assert.ok(sampleRatio >= 2, 'PDF canvas should supersample on a standard-density display');
  const enlargedWidth = await pdfWidth();
  assert.equal(await page.locator('html').evaluate(node => getComputedStyle(node).zoom), '1');
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -120);
  await page.keyboard.up('Control');
  await page.waitForFunction(() => Number(getComputedStyle(document.documentElement).zoom) > 1);
  assert.equal(await pdfWidth(), enlargedWidth);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, 120);
  await page.keyboard.up('Control');
  await page.waitForFunction(() => Number(getComputedStyle(document.documentElement).zoom) === 1);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, 120);
  await page.keyboard.up('Shift');
  await page.waitForFunction(width => document.querySelector('.pdf-page')?.offsetWidth === width, originalWidth);
  await page.locator('.textLayer span').first().waitFor();
  await page.mouse.wheel(0, 1300);
  await page.waitForFunction(() => document.querySelector('#page-input').value === '2');
  const pageInput = page.getByRole('textbox', { name: '页码', exact: true });
  await pageInput.fill('1');
  await pageInput.press('Enter');
  await page.waitForFunction(() => document.querySelector('#reader-scroll').scrollTop === 0);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  const span = page.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first();
  await span.waitFor();
  const bounds = await span.evaluate(node => {
    const range = document.createRange();
    range.setStart(node.firstChild, 0);
    range.setEnd(node.firstChild, 35);
    return range.getBoundingClientRect().toJSON();
  });
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(bounds.right, y, { steps: 15 });
  await page.mouse.up();
  await page.locator('#annotation-tools').waitFor();
  const inlineEditor = page.locator('#annotation-tools').getByRole('textbox', { name: '编辑批注评论' });
  await inlineEditor.waitFor();
  assert.equal(await inlineEditor.inputValue(), '');
  assert.ok(await page.evaluate(() => {
    const selected = window.getSelection().getRangeAt(0).getBoundingClientRect();
    const tools = document.querySelector('#annotation-tools').getBoundingClientRect();
    return tools.top > selected.bottom && tools.bottom <= innerHeight;
  }));
  await page.getByRole('button', { name: '批注所选文字', exact: true }).click();
  await page.route('**/api/annotations', route => {
    const body = route.request().postDataJSON();
    const [left, top, right, bottom] = body.rects[0];
    body.rects.push([left, top - 3, right, bottom - 3]);
    const nextLine = Math.abs(top - bottom) + 5;
    const middle = (left + right) / 2;
    const inset = (top - bottom) * 0.375;
    body.rects.push(
      [left, top - nextLine - inset, middle, bottom - nextLine + inset],
      [left, top - nextLine, middle, bottom - nextLine],
      [middle + 4, top - nextLine - inset, right, bottom - nextLine + inset],
      [middle + 4, top - nextLine, right, bottom - nextLine],
      [right + 32, top - nextLine, right + 64, bottom - nextLine],
    );
    return route.continue({ postData: body });
  }, { times: 1 });
  await page.locator('#comment').fill('边界条件要留在结论中 / "quoted"');
  await page.keyboard.press('Escape');
  await page.locator('.marker.active').first().waitFor();
  const library = await (await fetch(url + '/api/library')).json();
  const annotation = library.annotations.at(-1);
  const generated = library.documents.find(doc => doc.paperId === 'demo' && doc.kind === 'annotations');
  const generatedPath = join(scratch, 'papers', generated.id.slice('annotations-'.length), 'annotations.typ');
  const report = await readFile(generatedPath, 'utf8');
  assert.match(report, /边界条件要留在结论中/);
  assert.match(report, /#report-title\(text\("Reading a paper with traceable notes"\), 1\)/);
  assert.match(report, /第 2 页/);
  const reportPdf = join(scratch, 'styled-annotations.pdf');
  execFileSync('typst', ['compile', generatedPath, reportPdf]);
  assert.match(execFileSync('pdfinfo', ['-url', reportPdf], { encoding: 'utf8' }), new RegExp(annotation.id));
  await page.getByRole('button', { name: '批注汇总', exact: true }).click();
  await page.waitForFunction(id => document.querySelector('#documents').value === id, generated.id);
  assert.equal(await page.locator('#source').getAttribute('readonly'), '');
  const noteRevealPath = '/api/documents/notes-' + generated.id.slice('annotations-'.length) + '/reveal';
  await page.route('**' + noteRevealPath, route => route.fulfill({ json: { opened: true, foreground: true } }), { times: 1 });
  const noteReveal = page.waitForResponse(response => new URL(response.url()).pathname === noteRevealPath && response.ok());
  await page.getByRole('button', { name: '打开笔记文件夹', exact: true }).click();
  assert.equal((await noteReveal).request().method(), 'POST');
  await page.getByRole('button', { name: '插入 Typst', exact: true }).click();
  const insertDialog = page.getByRole('dialog', { name: '插入批注摘录' }).or(page.locator('#insert-dialog'));
  assert.deepEqual(await insertDialog.locator('select').inputValue(), 'notes-' + generated.id.slice('annotations-'.length));
  assert.equal(await insertDialog.locator('option[value="' + generated.id + '"]').count(), 0);
  await insertDialog.locator('select').selectOption('shared');
  await insertDialog.getByRole('button', { name: '插入', exact: true }).click();
  await insertDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '保存源文件', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已保存 Typst 源文件');
  assert.match(await readFile(join(scratch, 'reading-notes.typ'), 'utf8'), /边界条件要留在结论中/);
  await page.getByRole('button', { name: '编译 PDF', exact: true }).click();
  await page.waitForFunction(() => ['已编译 PDF', '编译失败'].includes(document.querySelector('#status').textContent));
  assert.equal(await page.locator('#preview-link').isVisible(), true, await page.locator('#diagnostics').textContent());
  const pdf = join(library.directory, 'reading-notes.pdf');
  assert.equal(annotation.page, 2);
  const links = execFileSync('pdfinfo', ['-url', pdf], { encoding: 'utf8' });
  const link = links.match(/http:\S+annotation=\S+/)?.[0];
  assert.equal(link, url + '/#' + new URLSearchParams({
    annotation: annotation.id, pdf: annotation.resourceId, page: annotation.page,
  }), links);
  const note = execFileSync('pdftotext', ['-enc', 'UTF-8', pdf, '-'], { encoding: 'utf8' });
  assert.match(note, /Return to the source before/);
  assert.match(note, /核心\s*idea/);
  assert.match(note, /\[1\] PaperLink, 《Reading a paper with traceable notes》, 2026 年/);
  await page.goto(link);
  await page.locator('.marker.active').first().waitFor();
  const highlights = page.locator('.marker.active.highlight');
  assert.equal(await highlights.count(), 3, 'Highlights must bridge word spaces and preserve column gaps.');
  const highlightStyles = await highlights.evaluateAll(nodes => nodes.map(node => ({
    height: node.style.height,
    radius: getComputedStyle(node).borderRadius,
  })));
  assert.ok(highlightStyles.every(style => style.height === highlightStyles[0].height));
  assert.ok(highlightStyles.every(style => style.radius === '0px'));
  assert.equal(await page.locator('#page-number').textContent(), '2 / 2');
  assert.equal(await page.locator('.annotation.active').getAttribute('data-annotation-id'), annotation.id);
  const mark = await page.locator('.marker.active').first().boundingBox();
  await page.mouse.move(mark.x + 2, mark.y + mark.height / 2);
  await page.mouse.down();
  await page.mouse.move(mark.x + mark.width * 0.55, mark.y + mark.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.getByRole('group', { name: '选区批注', exact: true }).waitFor();
  assert.ok(await page.evaluate(() => window.getSelection().toString().trim().length > 0));
  await page.mouse.dblclick(mark.x + 20, mark.y + mark.height / 2);
  await page.waitForFunction(() => window.getSelection().isCollapsed);
  await page.getByRole('button', { name: '下划线', exact: true }).click();
  await page.getByRole('button', { name: '橙色 · 2级论述', exact: true }).click();
  await inlineEditor.click();
  await inlineEditor.fill('改完样式后补写的评论');
  await page.keyboard.press('Tab');
  await page.locator('.annotation.active').getByText('改完样式后补写的评论', { exact: true }).waitFor();
  await inlineEditor.waitFor();
  assert.equal(await inlineEditor.inputValue(), '改完样式后补写的评论');
  assert.ok(await page.evaluate(() => {
    const tools = document.querySelector('#annotation-tools').getBoundingClientRect();
    return [...document.querySelectorAll('.marker.active')].every(marker => {
      const rect = marker.getBoundingClientRect();
      return tools.left >= rect.right || tools.right <= rect.left ||
        tools.top >= rect.bottom || tools.bottom <= rect.top;
    });
  }));
  await inlineEditor.click();
  assert.equal(await inlineEditor.inputValue(), '改完样式后补写的评论');
  assert.equal(await page.locator('#capture').isVisible(), false);
  await inlineEditor.fill('在浮窗里直接修改的评论');
  await page.locator('#file').click();
  await page.locator('.annotation.active').getByText('在浮窗里直接修改的评论', { exact: true }).waitFor();
  assert.match(await readFile(generatedPath, 'utf8'), /在浮窗里直接修改的评论/);
  await page.keyboard.press('Control+z');
  await page.locator('.annotation.active').getByText('改完样式后补写的评论', { exact: true }).waitFor();
  await page.keyboard.press('Control+z');
  await page.locator('.annotation.active').getByText('边界条件要留在结论中 / "quoted"', { exact: true }).waitFor();
  await page.keyboard.press('Control+z');
  await page.locator('.marker.active.underline').first().waitFor();
  const underlines = page.locator('.marker.active.underline');
  assert.equal(await underlines.count(), 3,
    'Underlines must bridge word spaces, while keeping separate rows and columns apart.');
  const [firstLine, secondLine, nextColumn] = await underlines.evaluateAll(nodes =>
    nodes.map(({ style }) => ({
      left: parseFloat(style.left),
      right: parseFloat(style.left) + parseFloat(style.width),
      bottom: parseFloat(style.top) + parseFloat(style.height),
    })));
  assert.ok(Math.abs(firstLine.bottom - secondLine.bottom) > 8);
  assert.ok(Math.abs(secondLine.bottom - nextColumn.bottom) < 1 && nextColumn.left > secondLine.right + 8);
  await page.locator('.annotation.active').getByText('关键论述', { exact: true }).waitFor();
  const reverted = (await (await fetch(url + '/api/library')).json()).annotations[0];
  assert.equal(reverted.color, 'red');
  await page.mouse.click(mark.x + 20, mark.y + mark.height / 2);
  await page.getByRole('button', { name: '黄色 · 三级论述', exact: true }).click();
  await inlineEditor.click();
  await inlineEditor.fill('改完样式后补写的评论');
  await page.locator('#file').click();
  await page.locator('.annotation.active').getByText('改完样式后补写的评论', { exact: true }).waitFor();
  const updated = (await (await fetch(url + '/api/library')).json()).annotations;
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, annotation.id);
  assert.equal(updated[0].color, 'amber');
  assert.equal(updated[0].comment, '改完样式后补写的评论');
  await page.reload();
  await page.locator('.marker.active.underline').first().waitFor();
  await page.locator('.annotation.active').getByText('三级论述', { exact: true }).waitFor();
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  const firstPageText = page.locator('.textLayer span').filter({ hasText: 'The value of a literature note' }).first();
  await firstPageText.waitFor();
  const line = await firstPageText.boundingBox();
  await page.mouse.move(line.x + 2, line.y + line.height / 2);
  await page.mouse.down();
  await page.mouse.move(line.x + 110, line.y + line.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.screenshot({ path: join(scratch, 'annotation-tools.png') });
  const emptyComment = await inlineEditor.elementHandle();
  assert.equal(await inlineEditor.inputValue(), '');
  await page.getByRole('button', { name: '紫色 · 英文词汇', exact: true }).click();
  await page.waitForFunction(editor => editor === document.activeElement, emptyComment);
  await emptyComment.dispose();
  assert.equal(await page.getByRole('button', { name: '解释术语', exact: true }).textContent(), '中/英');
  const added = (await (await fetch(url + '/api/library')).json()).annotations.at(-1);
  assert.equal(added.page, 1);
  assert.equal(added.color, 'purple');
  await page.getByRole('button', { name: '斜纹 · 我的评论', exact: true }).click();
  await inlineEditor.fill('这里值得与实验结果对照');
  await page.locator('#file').click();
  await page.locator('.annotation.active').getByText('这里值得与实验结果对照', { exact: true }).waitFor();
  const rainbow = page.locator('.marker.highlight[data-color="rainbow"]').first();
  assert.match(await rainbow.evaluate(node => getComputedStyle(node).backgroundImage), /repeating-linear-gradient/);
  const rainbowSource = await readFile(generatedPath, 'utf8');
  assert.match(rainbowSource, /我的评论/);
  assert.match(rainbowSource, /这里值得与实验结果对照/);
  await page.keyboard.press('Control+z');
  await page.locator('.annotation.active').getByText('这里值得与实验结果对照', { exact: true }).waitFor({ state: 'detached' });
  await page.keyboard.press('Control+z');
  await page.locator('.marker.active.highlight[data-color="purple"]').first().waitFor();
  await page.keyboard.press('Control+z');
  await page.locator('[data-annotation-id="' + added.id + '"]').first().waitFor({ state: 'detached' });
  await page.goto(link);
  await page.locator('.marker.active.underline').first().waitFor();
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.pdf-page')?.clientWidth > 730);
  await page.locator('.marker.active').first().waitFor();
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdf-page[data-page="2"] canvas');
    if (!canvas) return false;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    return pixels.some((value, index) => index % 4 === 0 && value < 90 && pixels[index + 3] > 0);
  });
  await page.screenshot({ path: join(library.directory, 'desktop.png') });
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 });
  await mobile.goto(link);
  await mobile.locator('.marker.active').first().waitFor();
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390);
  await mobile.screenshot({ path: join(library.directory, 'mobile.png') });
  const quote = annotation.quote.replace(/\s+/g, ' ').trim();
  const duplicateQuote = quote.split(' ').slice(0, 3).join(' ');
  assert.notEqual(duplicateQuote, quote);
  const duplicate = await page.evaluate(async ({ original, quote }) => {
    const response = await fetch('/api/annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...original, quote, kind: 'highlight', color: 'rose', comment: '重叠批注' }),
    });
    return response.json();
  }, { original: annotation, quote: duplicateQuote });
  assert.ok(duplicate.id);
  await page.reload();
  await page.locator('.marker.active.underline').first().waitFor();
  const overlap = await page.locator('.marker.active').first().boundingBox();
  await page.mouse.click(overlap.x - 3, overlap.y + overlap.height / 2);
  const chooser = page.getByRole('combobox', { name: '切换重叠批注' });
  await chooser.waitFor();
  const choiceTitle = page.locator('#annotation-choice-quote');
  const labels = await chooser.locator('option').allTextContents();
  assert.deepEqual(labels.map(label => label.split(' · ', 1)[0]), ['1', '2']);
  assert.deepEqual(labels.map(label => label.slice(4)).sort(), [quote, duplicateQuote].sort());
  assert.equal(await choiceTitle.textContent(), await chooser.locator('option:checked').textContent());
  assert.equal(await choiceTitle.getAttribute('data-color'),
    await page.locator('.marker.active.underline').first().getAttribute('data-color'));
  assert.notEqual(await page.locator('.marker.active.underline').first().evaluate(node =>
    getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
  await chooser.selectOption(duplicate.id);
  assert.equal(await page.locator('.annotation.active').getAttribute('data-annotation-id'), duplicate.id);
  assert.equal(await choiceTitle.textContent(), await chooser.locator('option:checked').textContent());
  assert.ok((await choiceTitle.textContent()).endsWith(' · ' + duplicateQuote));
  assert.equal(await choiceTitle.getAttribute('data-color'), duplicate.color);
  assert.equal(await inlineEditor.inputValue(), '重叠批注');
  await page.screenshot({ path: join(scratch, 'overlapping-annotations.png') });
  const deletedUrl = page.url();
  const duplicateMarkers = page.locator('.marker[data-annotation-id="' + duplicate.id + '"]');
  const duplicateMarkerCount = await duplicateMarkers.count();
  await page.locator('#delete-annotation').click();
  await duplicateMarkers.first().waitFor({ state: 'detached' });
  await page.keyboard.press('Control+z');
  await duplicateMarkers.first().waitFor();
  assert.equal(await duplicateMarkers.count(), duplicateMarkerCount);
  assert.equal(page.url(), deletedUrl);
  await page.locator('.annotation.active').getByRole('button', { name: '删除批注', exact: true }).click();
  await duplicateMarkers.first().waitFor({ state: 'detached' });
  assert.equal(await page.locator('[data-annotation-id="' + duplicate.id + '"]').count(), 0);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.slice(1)).has('annotation'), false);
  await page.goto(deletedUrl);
  await page.getByRole('status').filter({ hasText: '批注已失效，已打开原文所在页' }).waitFor();
  assert.equal(await page.locator('#page-number').textContent(), '2 / 2');
  assert.equal(await page.locator('[data-annotation-id="' + duplicate.id + '"]').count(), 0);
  await page.goto(link);
  await page.locator('.marker.active.underline').first().waitFor();
  assert.equal(execFileSync('pdfinfo', ['-url', pdf], { encoding: 'utf8' }), links);
  const linkedPath = join(library.directory, 'linked example.pdf');
  await copyFile(join(library.directory, 'example.pdf'), linkedPath);
  const csvPath = join(library.directory, 'papers.csv');
  const table = parse(await readFile(csvPath, 'utf8'), { bom: true });
  table[0].push('custom_field');
  table[1].push('keep this value');
  await writeFile(csvPath, stringify(table, { bom: true }));
  await page.getByRole('button', { name: '新建文献', exact: true }).click();
  await page.getByLabel('PDF 路径').fill(linkedPath);
  await page.locator('#resource').getByLabel('标题', { exact: true }).fill('Linked document');
  await page.locator('#resource').getByRole('button', { name: '关联', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已关联 PDF');
  const afterLink = await (await fetch(url + '/api/library')).json();
  assert.equal(afterLink.resources.at(-1).location, linkedPath);
  assert.equal(afterLink.papers[0].custom_field, 'keep this value');
  await writeFile(csvPath, (await readFile(csvPath, 'utf8')).replace('Linked document', 'Edited in CSV'));
  await page.getByRole('button', { name: '重读 CSV', exact: true }).click();
  await page.getByRole('button', { name: '文献库', exact: true }).click();
  await page.getByRole('button', { name: 'Edited in CSV', exact: true }).waitFor();
  await page.getByRole('button', { name: '阅读器', exact: true }).click();
  await page.getByRole('button', { name: '编辑题录', exact: true }).click();
  await page.locator('#paper-dialog').getByLabel('作者', { exact: true }).fill('Ada Example | Bo Example');
  await page.locator('#paper-dialog').getByLabel('发表日期', { exact: true }).fill('2024-06');
  await page.locator('#paper-dialog').getByLabel('出版物', { exact: true }).fill('Test venue');
  await page.getByRole('textbox', { name: '阅读完成度', exact: true }).fill('75');
  assert.equal(await page.locator('.percent-field > span').textContent(), '%');
  const importanceScore = page.getByRole('textbox', { name: '重要程度', exact: true });
  for (const invalidScore of ['abc', '0', '101', '50.5']) {
    await importanceScore.fill(invalidScore);
    await page.getByRole('button', { name: '保存题录', exact: true }).click();
    assert.match(await page.locator('#paper-error').textContent(), /1 到 100/);
  }
  await importanceScore.fill('85');
  await page.getByRole('button', { name: '保存题录', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已保存文献信息');
  await page.locator('#info').getByText('75%', { exact: true }).waitFor();
  await page.locator('#info').getByText('85', { exact: true }).waitFor();
  await page.getByRole('button', { name: '编辑标签', exact: true }).click();
  async function expandTag(container, codeAndName) {
    await page.locator(container).locator('summary').and(page.getByLabel(codeAndName, { exact: true })).click();
  }
  const editor = '#tag-options';
  const sidebar = '#paper-tags';
  const quasiNewton = page.getByRole('checkbox', { name: '拟牛顿法', exact: true });
  const transformerTag = page.getByRole('checkbox', { name: 'Transformer', exact: true });
  assert.equal(await page.locator(editor + ' > .tag-branch-row > .tag-tree-row input').count(), 7);
  assert.equal(await quasiNewton.isVisible(), true);
  assert.equal(await page.getByRole('checkbox', { name: '二阶梯度信息', exact: true }).isVisible(), true);
  await quasiNewton.check();
  const gradient = page.getByRole('checkbox', { name: '梯度优化', exact: true });
  const sourceTag = page.getByRole('checkbox', { name: '梯度来源', exact: true });
  assert.equal(await gradient.isChecked(), true);
  assert.equal(await sourceTag.isChecked(), true);
  await gradient.uncheck();
  assert.equal(await quasiNewton.isChecked(), false);
  assert.equal(await sourceTag.isChecked(), false);
  await quasiNewton.check();
  await transformerTag.check();
  const optionsPath = join(library.directory, 'tag-options.csv');
  const options = parse(await readFile(optionsPath, 'utf8'), { bom: true, columns: true });
  options.push({ id: 'opt-test-new', parent_id: 'opt-source', code: 'A-1-A-2-C-9', name: '新增测试标签' });
  await writeFile(optionsPath, stringify(options, { bom: true, header: true }));
  await page.getByRole('button', { name: '重读标签定义', exact: true }).click();
  await page.getByRole('checkbox', { name: '新增测试标签', exact: true }).waitFor();
  assert.equal(await quasiNewton.isChecked(), true);
  assert.equal(await transformerTag.isChecked(), true);
  await page.getByRole('button', { name: '保存标签', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已保存标签');
  assert.deepEqual(await page.locator(sidebar + ' .tag-tree-row[data-level="1"] .tag-code').allTextContents(), ['1', '5']);
  const sidebarLeaf = page.locator(sidebar).getByText('拟牛顿法', { exact: true });
  assert.equal(await sidebarLeaf.isVisible(), false);
  await page.getByRole('button', { name: '展开全部', exact: true }).click();
  await sidebarLeaf.waitFor();
  assert.equal(await page.locator(sidebar).getByText('数值梯度', { exact: true }).count(), 0);
  const rootRow = page.locator(sidebar + ' .tag-tree-row[data-level="1"]').first();
  assert.equal(await rootRow.evaluate(node => getComputedStyle(node).borderTopWidth), '1px');
  assert.equal(await sidebarLeaf.locator('..').locator('.tag-code').textContent(), '1-2-1');
  assert.equal(await page.locator(sidebar).getByText('梯度来源', { exact: true }).evaluate(node => getComputedStyle(node).fontWeight), '400');
  await page.getByRole('button', { name: '收起全部', exact: true }).click();
  assert.equal(await sidebarLeaf.isVisible(), false);
  await expandTag(sidebar, '1 梯度优化');
  await expandTag(sidebar, '1-2 梯度来源');
  await sidebarLeaf.waitFor();
  const tagCsv = parse(await readFile(csvPath, 'utf8'), { bom: true, columns: true });
  const taggedPaper = tagCsv.find(row => row.title === 'Edited in CSV');
  assert.equal(taggedPaper.tag_ids, 'opt-gradient|opt-source|opt-lbfgs|architecture|transformer');
  assert.equal(taggedPaper.published, '2024-06');
  assert.equal(taggedPaper.venue, 'Test venue');
  taggedPaper.tags = 'Excel 修改';
  await writeFile(csvPath, stringify(tagCsv, { bom: true, header: true }));
  options.find(row => row.id === 'opt-lbfgs').name = '拟牛顿法（Excel 修改）';
  await writeFile(optionsPath, stringify(options, { bom: true, header: true }));
  await page.getByRole('button', { name: '重读 CSV', exact: true }).click();
  await page.locator('#legacy-paper-tags').getByText('Excel 修改', { exact: true }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: '文献库', exact: true }).click();
  await page.getByRole('button', { name: 'Edited in CSV', exact: true }).click();
  await page.getByRole('button', { name: '编辑标签', exact: true }).click();
  assert.equal(await page.getByRole('checkbox', { name: '拟牛顿法（Excel 修改）', exact: true }).isChecked(), true);
  assert.equal(await transformerTag.isChecked(), true);
  await page.getByRole('checkbox', { name: '神经网络架构', exact: true }).uncheck();
  await page.getByRole('button', { name: '保存标签', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已保存标签');
  const metadata = (await (await fetch(url + '/api/library')).json()).papers.at(-1);
  assert.equal(metadata.authors, 'Ada Example | Bo Example');
  assert.equal(metadata.year, '2024');
  assert.equal(metadata.progress, '75%');
  assert.equal(metadata.importance, '85');
  assert.equal(metadata.tags, 'Excel 修改');
  assert.equal(metadata.tag_ids, 'opt-gradient|opt-source|opt-lbfgs');
  await page.getByRole('button', { name: '文献库', exact: true }).click();
  const paperTitles = page.locator('#papers .paper');
  assert.deepEqual(await paperTitles.allTextContents(), ['Edited in CSV', 'Reading a paper with traceable notes']);
  const linkedPaper = page.getByRole('button', { name: 'Edited in CSV', exact: true });
  const attachmentButton = linkedPaper.locator('..').getByRole('button', { name: '打开 PDF 所在文件夹：Edited in CSV' });
  assert.equal(await attachmentButton.evaluate(node => getComputedStyle(node, '::before').content), '"📎"');
  const revealPath = '/api/files/' + afterLink.resources.at(-1).id + '/reveal';
  await page.route('**' + revealPath, route => route.fulfill({ json: { opened: true } }), { times: 2 });
  const reveal = page.waitForResponse(response => new URL(response.url()).pathname === revealPath && response.ok());
  await linkedPaper.click({ modifiers: ['Control'] });
  assert.equal((await reveal).request().method(), 'POST');
  assert.equal(await page.locator('#library-view').isVisible(), true);
  const directReveal = page.waitForResponse(response => new URL(response.url()).pathname === revealPath && response.ok());
  await attachmentButton.click();
  assert.equal((await directReveal).request().method(), 'POST');
  const headings = page.locator('#paper-headings');
  assert.deepEqual(await headings.getByRole('button').allTextContents(), ['名称', '发表日期', '作者']);
  const yearSort = headings.getByRole('button', { name: '发表日期', exact: true });
  await yearSort.click();
  assert.equal(await yearSort.locator('..').getAttribute('aria-sort'), 'ascending');
  await yearSort.click();
  assert.deepEqual(await paperTitles.allTextContents(), ['Reading a paper with traceable notes', 'Edited in CSV']);
  await page.locator('#column-picker > summary').click();
  await page.locator('#paper-columns').getByRole('checkbox', { name: '作者', exact: true }).uncheck();
  await page.locator('#paper-columns').getByRole('checkbox', { name: '出版物', exact: true }).check();
  await page.locator('#paper-columns').getByRole('checkbox', { name: '梯度来源', exact: true }).check();
  assert.deepEqual(await headings.getByRole('button').allTextContents(), ['名称', '发表日期', '出版物', '梯度来源']);
  assert.deepEqual(await page.locator('#papers tr').last().getByRole('cell').allTextContents(),
    ['Edited in CSV', '2024-06', 'Test venue', '梯度来源、拟牛顿法（Excel 修改）']);
  for (const [name, value] of [['阅读完成度', '75%'], ['重要程度', '85']]) {
    const option = page.locator('#paper-columns').getByRole('checkbox', { name, exact: true });
    await option.check();
    await headings.getByRole('button', { name, exact: true }).waitFor();
    await page.locator('#papers tr').last().getByRole('cell', { name: value, exact: true }).waitFor();
    await option.uncheck();
  }
  await page.locator('#column-picker > summary').click();
  const venueSort = headings.getByRole('button', { name: '出版物', exact: true });
  const venueHeading = venueSort.locator('..');
  const widthBefore = (await venueHeading.boundingBox()).width;
  const handle = await venueHeading.getByRole('separator').boundingBox();
  assert.ok(handle.x + handle.width <= (await venueSort.boundingBox()).x);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 60, handle.y + handle.height / 2, { steps: 5 });
  await page.mouse.up();
  assert.equal((await venueHeading.boundingBox()).width, widthBefore + 60);
  const movedHandle = await venueHeading.getByRole('separator').boundingBox();
  await page.mouse.move(movedHandle.x + movedHandle.width / 2, movedHandle.y + movedHandle.height / 2);
  await page.mouse.down();
  await page.mouse.move(movedHandle.x + movedHandle.width / 2 + 24, movedHandle.y + movedHandle.height / 2, { steps: 4 });
  await page.mouse.up();
  assert.equal((await venueHeading.boundingBox()).width, widthBefore + 36);
  const customHeading = headings.getByRole('button', { name: '梯度来源', exact: true }).locator('..');
  const customWidth = (await customHeading.boundingBox()).width;
  await venueSort.dragTo(customHeading, { targetPosition: { x: customWidth - 18, y: 14 } });
  assert.deepEqual(await headings.getByRole('button').allTextContents(), ['名称', '发表日期', '梯度来源', '出版物']);
  assert.deepEqual(await page.locator('#papers tr').last().getByRole('cell').allTextContents(),
    ['Edited in CSV', '2024-06', '梯度来源、拟牛顿法（Excel 修改）', 'Test venue']);
  assert.equal(await yearSort.locator('..').getAttribute('aria-sort'), 'descending');
  const reopened = await context.newPage();
  const health = await (await fetch(url + '/api/health')).json();
  assert.deepEqual(health, { directory: scratch });
  const startup = await (await fetch(url + '/api/library?startup=1')).json();
  assert.ok(startup.readingSession.tabs.length > 0);
  assert.deepEqual(startup.readingSession, JSON.parse(await readFile(join(scratch, '.paperlink-session.json'), 'utf8')));
  await reopened.goto(url + '/?view=library');
  await reopened.locator('#paper-headings').getByRole('button', { name: '出版物', exact: true }).waitFor();
  assert.deepEqual(await reopened.locator('#paper-headings button').allTextContents(), ['名称', '发表日期', '梯度来源', '出版物']);
  assert.equal((await reopened.locator('#paper-headings th').last().boundingBox()).width, widthBefore + 36);
  await reopened.close();
  const filters = page.getByRole('complementary', { name: '标签筛选' });
  await filters.locator('details[data-key="venue"] > summary').click();
  const publicationFilter = filters.getByRole('checkbox', { name: 'Test venue', exact: true });
  await publicationFilter.check();
  assert.deepEqual(await paperTitles.allTextContents(), ['Edited in CSV']);
  await publicationFilter.uncheck();
  for (const key of ['year', 'custom', 'tag:opt-gradient']) {
    await filters.locator('details[data-key="' + key + '"] > summary').click({ position: { x: 3, y: 8 } });
  }
  const year2024 = filters.getByRole('checkbox', { name: '2024', exact: true });
  const year2026 = filters.getByRole('checkbox', { name: '2026', exact: true });
  await year2024.check();
  await year2026.check();
  assert.deepEqual(await paperTitles.allTextContents(), ['Reading a paper with traceable notes', 'Edited in CSV']);
  await filters.getByRole('checkbox', { name: '梯度来源', exact: true }).check();
  assert.deepEqual(await paperTitles.allTextContents(), ['Edited in CSV']);
  await year2024.uncheck();
  assert.equal(await paperTitles.count(), 0);
  await year2026.uncheck();
  await year2024.check();
  await paperTitles.first().click();
  assert.equal(await page.locator('#library-view').isVisible(), false);
  await page.getByRole('button', { name: '文献库', exact: true }).click();
  assert.equal(await filters.getByRole('checkbox', { name: '2024', exact: true }).isChecked(), true);
  await page.getByRole('button', { name: '清空', exact: true }).click();
  await page.getByRole('button', { name: '阅读器', exact: true }).click();
  await page.getByRole('button', { name: '转为 Typst', exact: true }).click();
  await page.getByLabel('从第几页').fill('2');
  await page.getByLabel('到第几页').fill('2');
  await page.getByRole('button', { name: '生成 Typst', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已生成 Typst 文档');
  const sourceBox = page.getByRole('textbox', { name: 'Typst 源文件' });
  const editable = await sourceBox.inputValue();
  assert.match(editable, /Return to the source before/);
  assert.match(editable, /page=2/);
  assert.doesNotMatch(editable, /Capture evidence in context/);
  const edited = editable.replace('Return to the source before', 'Cross-check the source before');
  await sourceBox.fill(edited);
  await page.getByRole('button', { name: '编译 PDF', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已编译 PDF');
  const picker = page.getByRole('combobox', { name: 'Typst 文档' });
  const draftId = await picker.inputValue();
  const draftPdf = join(scratch, 'typst-projects', draftId, 'output.pdf');
  assert.match(execFileSync('pdftotext', ['-enc', 'UTF-8', draftPdf, '-'], { encoding: 'utf8' }), /Cross-check the source before/);
  const pageLink = execFileSync('pdfinfo', ['-url', draftPdf], { encoding: 'utf8' })
    .match(/http:\S+pdf=\S+/)?.[0];
  assert.equal(pageLink, url + '/#pdf=' + afterLink.resources.at(-1).id + '&page=2');
  await page.getByRole('button', { name: '转为 Typst', exact: true }).click();
  await page.getByLabel('保留原版页面').check();
  await page.getByRole('button', { name: '生成 Typst', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已生成 Typst 文档');
  const facsimileId = await picker.inputValue();
  await page.getByRole('button', { name: '编译 PDF', exact: true }).click();
  await page.waitForFunction(() => ['已编译 PDF', '编译失败'].includes(document.querySelector('#status').textContent));
  assert.equal(await page.locator('#preview-link').isVisible(), true, await page.locator('#diagnostics').textContent());
  const facsimile = join(scratch, 'typst-projects', facsimileId, 'output.pdf');
  assert.match(execFileSync('pdfinfo', [facsimile], { encoding: 'utf8' }), /^Pages:\s+2\s*$/m);
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await page.getByLabel('笔记标题').fill('跨文献对照');
  await page.getByRole('button', { name: '新建', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已新建 Typst 笔记');
  const noteId = await picker.inputValue();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first().waitFor();
  await page.getByRole('button', { name: '把当前原页插入 Typst', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#source').value.includes('page-assets/'));
  const assetName = (await sourceBox.inputValue()).match(/page-assets\/([a-f0-9-]+\.pdf)/)?.[1];
  assert.ok(assetName);
  const asset = join(scratch, 'typst-projects', noteId, 'page-assets', assetName);
  assert.match(execFileSync('pdfinfo', [asset], { encoding: 'utf8' }), /^Pages:\s+1\s*$/m);
  assert.match(execFileSync('pdftotext', ['-enc', 'UTF-8', asset, '-'], { encoding: 'utf8' }), /Return to the source before/);
  await page.getByRole('button', { name: '文献库', exact: true }).click();
  await page.getByRole('button', { name: 'Reading a paper with traceable notes', exact: true }).click();
  await page.locator('[data-annotation-id="' + annotation.id + '"].annotation')
    .getByRole('button', { name: '插入 Typst', exact: true }).click();
  await insertDialog.locator('select').selectOption(noteId);
  await insertDialog.getByRole('button', { name: '插入', exact: true }).click();
  await insertDialog.waitFor({ state: 'hidden' });
  assert.match(await sourceBox.inputValue(), /跨文献对照/);
  await page.getByRole('button', { name: '编译 PDF', exact: true }).click();
  await page.waitForFunction(() => ['已编译 PDF', '编译失败'].includes(document.querySelector('#status').textContent));
  assert.equal(await page.locator('#preview-link').isVisible(), true, await page.locator('#diagnostics').textContent());
  const noteLinks = execFileSync('pdfinfo', ['-url', join(scratch, 'typst-projects', noteId, 'output.pdf')], { encoding: 'utf8' });
  assert.ok(noteLinks.includes(pageLink) && noteLinks.includes(link));
  await picker.selectOption(draftId);
  await page.waitForFunction(() => document.querySelector('#source').value.includes('Cross-check the source'));
  await picker.selectOption(noteId);
  await page.waitForFunction(() => document.querySelector('#source').value.includes('改完样式后补写的评论'));
  const notebook = join(scratch, 'typst-projects', noteId, 'main.typ');
  await writeFile(notebook, (await readFile(notebook, 'utf8')) + '\n磁盘外部改动\n');
  await sourceBox.fill((await sourceBox.inputValue()) + '\n未保存文本\n');
  await page.getByRole('button', { name: '保存源文件', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('磁盘上的 Typst 已被修改'));
  assert.match(await readFile(notebook, 'utf8'), /磁盘外部改动/);
  await page.goto(pageLink);
  await page.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first().waitFor();
  assert.equal(await page.locator('#page-number').textContent(), '2 / 2');
  await writeFile(optionsPath, [
    'id,parent_id,code,name',
    'optimization,,A,优化方法',
    'opt-gradient,optimization,A-1,梯度优化',
    'opt-source,opt-gradient,A-1-A,梯度来源',
    'opt-lbfgs,opt-source,A-1-A-1,拟牛顿法',
  ].join('\n'));
  const legacyTree = (await (await fetch(url + '/api/library')).json()).tagOptions;
  assert.deepEqual(legacyTree.map(({ id, parent_id }) => [id, parent_id]), [
    ['opt-gradient', ''], ['opt-source', 'opt-gradient'], ['opt-lbfgs', 'opt-source'],
  ]);
  await writeFile(optionsPath, 'id,category,group,value\nopt-lbfgs,优化方法,梯度优化,L-BFGS\n');
  const legacyOptions = (await (await fetch(url + '/api/library')).json()).tagOptions;
  assert.equal(legacyOptions.at(-1).id, 'opt-lbfgs');
  assert.equal(legacyOptions.at(-1).code, '1-1-1');
  const definitionPath = join(scratch, 'tags.yaml');
  await writeFile(definitionPath, 'taxonomy:\n  - id: opt-lbfgs\n    name: 拟牛顿法\n');
  const externalOptions = (await (await fetch(url + '/api/library')).json()).tagOptions;
  assert.deepEqual(externalOptions, [{ id: 'opt-lbfgs', name: '拟牛顿法', parent_id: '', code: '1' }]);
  await writeFile(definitionPath, 'taxonomy:\n  - 损失函数:\n      - L2\n  - 验收参数:\n      - L2\n');
  const namedOptions = (await (await fetch(url + '/api/library')).json()).tagOptions;
  assert.deepEqual(namedOptions.filter(tag => tag.name === 'L2').map(tag => [tag.id, tag.code]),
    [['损失函数/L2', '1-1'], ['验收参数/L2', '2-1']]);
  await writeFile(definitionPath, 'taxonomy: invalid\n');
  const tagAudit = (await (await fetch(url + '/api/library-audit')).json()).issues;
  assert.match(tagAudit[0], /^tags\.yaml/);
  await unlink(definitionPath);
  const openTabs = page.locator('#reader-tabs');
  const selectedTab = openTabs.locator('[aria-current="true"]');
  const exampleTitle = 'Reading a paper with traceable notes';
  const linkedTitle = 'Edited in CSV';
  const libraryButton = page.getByRole('button', { name: '文献库', exact: true });
  async function openFromLibrary(title) {
    await libraryButton.click();
    await page.getByRole('button', { name: title, exact: true }).click();
  }
  await openFromLibrary(exampleTitle);
  assert.equal(await openTabs.locator('.reader-tab').count(), 2);
  await openFromLibrary(exampleTitle);
  assert.equal(await openTabs.locator('.reader-tab').count(), 2);
  await openTabs.getByRole('button', { name: linkedTitle, exact: true }).click();
  await page.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first().waitFor();
  assert.equal(await page.locator('#page-number').textContent(), '2 / 2');
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.locator('#reader-count').textContent(), '2');
  await page.goto(url + '/?view=library');
  await page.locator('#library-view').waitFor();
  assert.equal(await page.locator('#reader-count').textContent(), '2');
  await readerButton.click();
  await page.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first().waitFor();
  assert.equal(await selectedTab.textContent(), linkedTitle);
  assert.equal(await page.locator('#page-number').textContent(), '2 / 2');
  await page.goto(url);
  await page.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first().waitFor();
  assert.equal(await selectedTab.textContent(), linkedTitle);
  const freshContext = await browser.newContext();
  try {
    const freshWindow = await freshContext.newPage();
    await freshWindow.goto(url);
    await freshWindow.getByRole('button', { name: linkedTitle, exact: true }).and(freshWindow.locator('[aria-current]')).waitFor({ timeout: 4000 });
    assert.equal(await freshWindow.locator('#reader-count').textContent(), '2');
    await freshWindow.waitForFunction(() => document.querySelector('#page-number').textContent === '2 / 2');
    assert.equal(await freshWindow.locator('#reader-scroll').evaluate(node => node.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }),
    )), false);
  } finally {
    await freshContext.close();
  }
  const browserTable = parse(await readFile(csvPath, 'utf8'), { bom: true, columns: true });
  for (let index = 0; index < 4; index++) {
    browserTable.push({ ...browserTable[0], id: 'tabs-' + index, title: 'Test record ' + index });
  }
  await writeFile(csvPath, stringify(browserTable, { bom: true, header: true }));
  await page.getByRole('button', { name: '重读 CSV', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#status').textContent === '已重读 CSV');
  await libraryButton.click();
  const withPdf = page.getByRole('button', { name: linkedTitle, exact: true });
  const withoutPdf = page.getByRole('button', { name: 'Test record 0', exact: true });
  assert.equal(await withoutPdf.locator('..').locator('.paper-attachment').count(), 0);
  assert.equal((await withPdf.boundingBox()).x, (await withoutPdf.boundingBox()).x);
  for (let index = 0; index < 4; index++) await openFromLibrary('Test record ' + index);
  assert.equal(await page.locator('#file').textContent(), '未关联 PDF');
  await page.getByRole('button', { name: '关联本篇 PDF', exact: true }).click();
  assert.equal(await page.locator('#resource-paper').textContent(), 'Test record 3');
  await page.getByLabel('PDF 路径').fill(join(scratch, 'missing.pdf'));
  await page.locator('#resource').getByRole('button', { name: '关联', exact: true }).click();
  await page.locator('#resource-error').getByText('找不到该 PDF。', { exact: true }).waitFor();
  await page.getByLabel('PDF 路径').fill('"' + linkedPath + '"');
  await page.locator('#resource').getByRole('button', { name: '关联', exact: true }).click();
  await page.locator('#reader-scroll .textLayer span').first().waitFor();
  const afterAttach = await (await fetch(url + '/api/library')).json();
  assert.equal(afterAttach.papers.length, browserTable.length);
  assert.equal(afterAttach.resources.find(row => row.paper_id === 'tabs-3')?.location, linkedPath);
  const scrollPane = page.locator('#reader-scroll');
  const zoomIn = page.getByRole('button', { name: '放大', exact: true });
  const paneBox = await scrollPane.boundingBox();
  const panX = paneBox.x + paneBox.width / 2;
  const panY = paneBox.y + paneBox.height / 2;
  await page.mouse.move(panX, panY);
  await page.keyboard.down('Shift');
  for (let step = 0; step < 16 && await zoomIn.isEnabled(); step++) {
    const widthBeforeWheel = await pdfWidth();
    const pointerPage = await page.evaluate(({ x, y }) =>
      Number(document.elementFromPoint(x, y)?.closest('.pdf-page')?.dataset.page), { x: panX, y: panY });
    const sheet = page.locator('.pdf-page[data-page="' + pointerPage + '"]');
    const before = step === 7 ? await sheet.boundingBox() : undefined;
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(width => document.querySelector('.pdf-page')?.offsetWidth > width, widthBeforeWheel);
    if (before) {
      const after = await sheet.boundingBox();
      const x = (panX - before.x) / before.width;
      const y = (panY - before.y) / before.height;
      assert.ok(Math.abs(after.x + x * after.width - panX) <= 2,
        'PDF zoom should keep the original text under the pointer horizontally');
      assert.ok(Math.abs(after.y + y * after.height - panY) <= 2);
    }
  }
  await page.keyboard.up('Shift');
  assert.equal(await zoomIn.isEnabled(), false);
  assert.ok(await pdfWidth() > 3000);
  await page.waitForFunction(() => {
    const pane = document.querySelector('#reader-scroll');
    return pane.scrollWidth > pane.clientWidth + 120;
  });
  const panStart = await scrollPane.evaluate(node => [node.scrollLeft, node.scrollTop]);
  await page.mouse.move(panX, panY);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(panX - 130, panY - 100, { steps: 8 });
  await page.mouse.up({ button: 'right' });
  assert.deepEqual(await scrollPane.evaluate(node => [node.scrollLeft, node.scrollTop]),
    [panStart[0] + 130, panStart[1] + 100]);
  assert.equal(await scrollPane.evaluate(node => node.classList.contains('panning')), false);
  assert.equal(await page.evaluate(() => getSelection().isCollapsed), true);
  await page.getByRole('button', { name: '适应窗口', exact: true }).click();
  await page.waitForFunction(() => {
    const pane = document.querySelector('#reader-scroll');
    const sheet = pane.querySelector('.pdf-page');
    if (!sheet) return false;
    const bounds = pane.getBoundingClientRect();
    const pdf = sheet.getBoundingClientRect();
    return pdf.top >= bounds.top && pdf.bottom <= bounds.bottom &&
      pdf.left >= bounds.left && pdf.right <= bounds.right;
  });
  const readerSidebar = page.locator('#reader-sidebar');
  const sections = () => readerSidebar.locator('details.section').evaluateAll(nodes => nodes.map(node => node.open));
  const sectionStates = await sections();
  const originalPaneWidth = (await scrollPane.boundingBox()).width;
  const sidebarWidth = (await readerSidebar.boundingBox()).width;
  await page.getByRole('button', { name: '隐藏右侧栏', exact: true }).click();
  assert.equal(await readerSidebar.isVisible(), false);
  assert.ok(Math.abs((await scrollPane.boundingBox()).width - originalPaneWidth - sidebarWidth) < 2);
  const showSidebar = page.getByRole('button', { name: '显示右侧栏', exact: true });
  assert.equal(await showSidebar.getAttribute('aria-expanded'), 'false');
  assert.equal(await showSidebar.locator('svg').count(), 1);
  await showSidebar.click();
  assert.equal(await readerSidebar.isVisible(), true);
  assert.deepEqual(await sections(), sectionStates);
  const sidebarSections = readerSidebar.locator('#sidebar-sections');
  const annotationList = readerSidebar.locator('#annotations');
  const typst = readerSidebar.locator('#typst-panel');
  const jumpToTypst = readerSidebar.getByRole('button', { name: '跳转到 Typst', exact: true });
  const originalScroll = await sidebarSections.evaluate(node => node.scrollTop);
  const pdfScroll = await scrollPane.evaluate(node => node.scrollTop);
  const jumpTop = (await jumpToTypst.boundingBox()).y;
  await annotationList.evaluate(node => { node.style.minHeight = '1800px'; });
  await typst.evaluate(node => { node.open = false; });
  await sidebarSections.evaluate(node => { node.scrollTop = 500; });
  assert.equal((await jumpToTypst.boundingBox()).y, jumpTop);
  await jumpToTypst.click();
  assert.equal(await typst.evaluate(node => node.open), true);
  assert.ok(Math.abs((await typst.boundingBox()).y - (await sidebarSections.boundingBox()).y) < 2);
  await readerSidebar.getByRole('button', { name: '跳转到文献信息', exact: true }).click();
  assert.equal(await sidebarSections.evaluate(node => node.scrollTop), 0);
  assert.equal(await scrollPane.evaluate(node => node.scrollTop), pdfScroll);
  await annotationList.evaluate(node => { node.style.removeProperty('min-height'); });
  await typst.evaluate((node, open) => { node.open = open; }, sectionStates.at(-1));
  await sidebarSections.evaluate((node, top) => { node.scrollTop = top; }, originalScroll);
  await page.setViewportSize({ width: 390, height: 850 });
  const linkedTab = openTabs.getByRole('button', { name: linkedTitle, exact: true });
  assert.ok(await openTabs.evaluate(node => node.scrollWidth > node.clientWidth));
  await linkedTab.scrollIntoViewIfNeeded();
  await linkedTab.hover();
  const details = page.getByRole('tooltip');
  await details.getByText(linkedTitle, { exact: true }).waitFor();
  assert.match(await details.textContent(), /Ada Example \| Bo Example.*2024-06/);
  assert.ok(await details.evaluate(node => node.getBoundingClientRect().right <= document.documentElement.clientWidth));
  await openTabs.getByRole('button', { name: '关闭 ' + linkedTitle, exact: true }).click();
  assert.equal(await selectedTab.textContent(), 'Test record 3');
  await openTabs.getByRole('button', { name: '关闭 Test record 3', exact: true }).click();
  assert.equal(await selectedTab.textContent(), 'Test record 2');
  for (const title of ['Test record 2', 'Test record 1', 'Test record 0', exampleTitle]) {
    await openTabs.getByRole('button', { name: '关闭 ' + title, exact: true }).click();
  }
  assert.equal(await openTabs.textContent(), '无打开的文献');
  assert.equal(await page.locator('#page-number').textContent(), '–');
  assert.equal(await page.locator('#reader-count').textContent(), '0');
  assert.equal(await page.locator('#library-view').isVisible(), true);
  assert.match(await readFile(generatedPath, 'utf8'), /三级论述/);
  const termBrowser = await browser.newContext({ viewport: { width: 1440, height: 980 } });
  let termPage = await termBrowser.newPage();
  termPage.setDefaultTimeout(12000);
  await termPage.goto(url + '/#pdf=example-pdf&page=2');
  assert.equal(await termPage.locator('#term-panel').isVisible(), false);
  await termPage.locator('#toggle-reader-sidebar').click();
  const termLine = termPage.locator('.textLayer span').filter({ hasText: 'Return to the source before' }).first();
  const termBox = await termLine.boundingBox({ timeout: 10000 });
  await termPage.mouse.move(termBox.x + 2, termBox.y + termBox.height / 2);
  await termPage.mouse.down();
  await termPage.mouse.move(termBox.x + termBox.width * 0.45, termBox.y + termBox.height / 2, { steps: 10 });
  await termPage.mouse.up();
  await termPage.getByRole('button', { name: '解释术语', exact: true }).click();
  await termPage.locator('#term-translation').getByText('回到原文', { exact: true }).waitFor();
  assert.equal(await termPage.locator('#term-result').isVisible(), false);
  assert.match(directTerm, /^Return to/);
  for (let attempt = 0; !releaseTermContext && attempt < 50; attempt++) await setTimeout(100);
  assert.ok(releaseTermContext);
  releaseTermContext();
  await termPage.getByText('本文要求回到原文核对阅读笔记。', { exact: true }).waitFor();
  assert.equal(await termPage.locator('#reader-sidebar').isVisible(), false);
  assert.equal(explainRequest.selectedPage, 2);
  assert.equal(explainRequest.scope, 'full');
  assert.match(explainRequest.term, /Return to/);
  assert.equal(await termPage.locator('#term-result blockquote').count(), 1);
  await termPage.locator('#term-result').getByRole('button', { name: '原文 · 第 1 页' }).click();
  await termPage.waitForFunction(() => document.querySelector('#page-number').textContent === '1 / 2');
  await termPage.locator('#insert-term').click();
  assert.equal(await termPage.locator('#term-panel').isVisible(), false);
  const termTarget = await termPage.locator('#insert-target').inputValue();
  assert.match(termTarget, /^notes-/);
  await termPage.locator('#insert-dialog').getByRole('button', { name: '插入', exact: true }).click();
  await termPage.locator('#insert-dialog').waitFor({ state: 'hidden' });
  await termPage.locator('#toggle-reader-sidebar').click();
  assert.match(await termPage.locator('#source').inputValue(), /本文要求回到原文核对阅读笔记。/);
  assert.match(await termPage.locator('#source').inputValue(), /pdf=example-pdf&page=1/);
  await termPage.getByRole('button', { name: '保存源文件', exact: true }).click();
  await termPage.getByRole('status').filter({ hasText: '已保存 Typst 源文件' }).waitFor();
  assert.match(await readFile(join(scratch, 'papers', termTarget.slice('notes-'.length), 'notes.typ'), 'utf8'), /本文要求回到原文核对阅读笔记。/);
  assert.match(await termPage.locator('#source').inputValue(), /#paperlink-note-title/);
  await termPage.getByRole('button', { name: '编译 PDF', exact: true }).click();
  await termPage.waitForFunction(() => ['已编译 PDF', '编译失败'].includes(document.querySelector('#status').textContent));
  assert.equal(await termPage.locator('#preview-link').isVisible(), true, await termPage.locator('#diagnostics').textContent());
  const linkPage = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  await linkPage.goto(url + '/#pdf=example-pdf&page=1');
  const selectionLine = linkPage.locator('.pdf-page[data-page="1"] .textLayer span')
    .filter({ hasText: 'papers enter the library.' }).first();
  await selectionLine.waitFor();
  const selectionBox = await selectionLine.boundingBox();
  assert.ok(selectionBox);
  const selectionY = selectionBox.y + selectionBox.height / 2;
  const blankPoint = await selectionLine.evaluate(line => {
    const layer = line.closest('.textLayer');
    const pageBottom = layer.getBoundingClientRect().bottom;
    const scrollBottom = document.querySelector('#reader-scroll').getBoundingClientRect().bottom;
    const y = Math.min(pageBottom - 8, scrollBottom - 40);
    const lastText = Math.max(...Array.from(layer.querySelectorAll('span[role="presentation"]'),
      span => span.getBoundingClientRect().bottom));
    if (y < lastText + 30) throw new Error('Expected a visible blank area below the test PDF text.');
    return { x: line.getBoundingClientRect().left + 5, y };
  });
  await linkPage.mouse.move(selectionBox.x + 2, selectionY);
  await linkPage.mouse.down();
  await linkPage.mouse.move(selectionBox.x + selectionBox.width / 2, selectionY);
  const selectedBeforeBlank = await linkPage.evaluate(() => getSelection().toString());
  assert.ok(selectedBeforeBlank.trim());
  await linkPage.mouse.move(blankPoint.x, blankPoint.y);
  await linkPage.mouse.up();
  assert.equal(await linkPage.evaluate(() => getSelection().toString()), selectedBeforeBlank,
    'Dragging into distant page whitespace should retain the last valid text endpoint.');
  await linkPage.evaluate(() => getSelection().removeAllRanges());
  await linkPage.mouse.move(selectionBox.x + selectionBox.width / 2, selectionY);
  await linkPage.mouse.down();
  let previousOffset;
  for (let distance = 4; distance <= 100; distance += 4) {
    await linkPage.mouse.move(selectionBox.x + 5, selectionY - distance);
    const offset = await selectionLine.evaluate(line => {
      const layer = line.closest('.textLayer');
      const selection = getSelection();
      if (!layer.contains(selection.focusNode)) return null;
      const range = document.createRange();
      range.setStart(layer, 0);
      range.setEnd(selection.focusNode, selection.focusOffset);
      return range.toString().length;
    });
    if (offset === null) continue;
    if (previousOffset !== undefined) assert.ok(offset <= previousOffset + 5,
      'Dragging upwards across paragraph gaps should not move the selection endpoint backwards.');
    previousOffset = offset;
  }
  await linkPage.mouse.up();
  assert.notEqual(previousOffset, undefined);
  await linkPage.evaluate(() => getSelection().removeAllRanges());
  const scrollArea = linkPage.locator('#reader-scroll');
  const scrollBox = await scrollArea.boundingBox();
  const dragStartScroll = await scrollArea.evaluate(node => node.scrollTop);
  await linkPage.mouse.move(selectionBox.x + selectionBox.width / 2, selectionY);
  await linkPage.mouse.down();
  await linkPage.mouse.move(selectionBox.x + selectionBox.width / 2, scrollBox.y + scrollBox.height - 4);
  await linkPage.waitForFunction(top => document.querySelector('#reader-scroll').scrollTop > top + 24, dragStartScroll);
  await linkPage.mouse.up();
  await scrollArea.evaluate((node, top) => {
    getSelection().removeAllRanges();
    node.scrollTop = top;
  }, dragStartScroll);
  const returnJump = linkPage.getByRole('button', { name: '返回跳转前的位置', exact: true });
  const undo = linkPage.getByRole('button', { name: '撤回批注', exact: true });
  const reference = linkPage.locator('.textLayer span').getByText('the review section', { exact: true });
  await reference.click({ timeout: 5000 });
  assert.equal(await linkPage.locator('#page-number').textContent(), '1 / 2');
  assert.ok(await returnJump.isDisabled());
  const external = linkPage.locator('.textLayer span').getByText('the related paper', { exact: true });
  await linkPage.context().route('https://example.invalid/paper', route => route.fulfill({ body: 'Related paper' }));
  const popup = linkPage.context().waitForEvent('page', { timeout: 3000 });
  await external.click({ modifiers: ['Control'], timeout: 3000 });
  await (await popup).waitForURL('https://example.invalid/paper');
  assert.ok(await returnJump.isDisabled());
  await reference.scrollIntoViewIfNeeded();
  const scrollTop = await linkPage.locator('#reader-scroll').evaluate(node => node.scrollTop);
  await reference.click({ modifiers: ['Control'] });
  await linkPage.waitForFunction(() => document.querySelector('#page-number').textContent === '2 / 2',
    null, { timeout: 3000 });
  assert.ok(await undo.isDisabled());
  await returnJump.click();
  await linkPage.waitForFunction(top => document.querySelector('#page-number').textContent === '1 / 2' &&
    Math.abs(document.querySelector('#reader-scroll').scrollTop - top) <= 1, scrollTop);
  assert.ok(await returnJump.isDisabled());
  assert.ok(await undo.isDisabled());
  const addNote = linkPage.getByRole('button', { name: '添加便签', exact: true });
  const notePage = linkPage.locator('.pdf-page[data-page="1"]');
  await addNote.click();
  await linkPage.keyboard.press('Escape');
  assert.equal(await addNote.getAttribute('aria-pressed'), 'false');
  await addNote.click();
  await notePage.locator('.textLayer').click({ position: { x: 25, y: 120 } });
  const pin = notePage.getByRole('button', { name: '打开便签' });
  const noteTitle = linkPage.getByRole('textbox', { name: '便签标题' });
  const noteEditor = linkPage.getByRole('textbox', { name: '便签正文' });
  await pin.locator('svg').waitFor();
  await linkPage.waitForFunction(() => document.activeElement?.id === 'inline-note-title');
  assert.equal(await addNote.getAttribute('aria-pressed'), 'false');
  const pageNoteId = await pin.getAttribute('data-annotation-id');
  const noteText = '**公式旁的独立便签**\n\n- 核对边界条件';
  const savedNote = linkPage.waitForResponse(response =>
    response.url().endsWith('/api/annotations/' + pageNoteId) && response.ok());
  await noteTitle.fill('公式边界条件');
  await noteEditor.fill(noteText);
  await linkPage.keyboard.press('Escape');
  assert.equal((await (await savedNote).json()).title, '公式边界条件');
  const noteSource = await linkPage.evaluate(async () => {
    const library = await fetch('/api/library').then(response => response.json());
    const document = library.documents.find(item => item.paperId === 'demo' && item.kind === 'annotations');
    const response = await fetch('/api/documents/' + encodeURIComponent(document.id));
    return response.json();
  });
  assert.match(noteSource.source, /公式旁的独立便签/);
  assert.match(noteSource.source, /公式边界条件/);
  assert.ok(noteSource.source.includes('annotation=' + pageNoteId));
  await linkPage.reload();
  await pin.click();
  const notePreview = linkPage.locator('#inline-note-preview');
  await notePreview.locator('strong').getByText('公式旁的独立便签').waitFor();
  assert.equal(await notePreview.locator('li').textContent(), '核对边界条件');
  const noteCard = linkPage.locator('.annotation[data-annotation-id="' + pageNoteId + '"]');
  await noteCard.locator('.markdown-body strong').getByText('公式旁的独立便签').waitFor();
  await linkPage.getByRole('button', { name: '编辑便签', exact: true }).click();
  assert.equal(await noteEditor.inputValue(), noteText);
  assert.equal(await noteTitle.inputValue(), '公式边界条件');
  const clearedNote = linkPage.waitForResponse(response =>
    response.url().endsWith('/api/annotations/' + pageNoteId) && response.ok());
  await noteTitle.fill('');
  await linkPage.getByRole('button', { name: '预览便签', exact: true }).click();
  await notePreview.locator('li').getByText('核对边界条件').waitFor();
  const cleared = await (await clearedNote).json();
  assert.equal(cleared.title, undefined);
  assert.equal(cleared.comment, noteText);
  await pin.click();
  await linkPage.getByRole('button', { name: '删除批注', exact: true }).filter({ visible: true })
    .and(linkPage.locator('#delete-annotation')).click();
  await pin.waitFor({ state: 'detached' });
  await undo.click();
  await pin.waitFor();
  let question = termPage.locator('#paper-question');
  await termPage.locator('#ask-paper').click();
  await termPage.locator('#open-ai-settings').click();
  const settings = termPage.locator('#ai-settings');
  await settings.getByRole('button', { name: '检测模型' }).click();
  await settings.getByRole('checkbox', { name: reasoningModel, exact: true }).check();
  assert.equal(await settings.getByLabel('问答推理强度').count(), 0);
  await settings.getByRole('button', { name: '保存', exact: true }).click();
  await settings.getByText('已保存', { exact: true }).waitFor();
  await settings.getByRole('button', { name: '关闭', exact: true }).click();
  await question.getByRole('option', { name: reasoningModel, exact: true }).waitFor({ state: 'attached' });
  assert.equal(await question.getByRole('option', { name: 'test-unused', exact: true }).count(), 0);
  await question.getByLabel('问答模型').selectOption('model:' + reasoningModel);
  await question.getByLabel('问答推理强度').selectOption('high');
  await question.locator('textarea').fill('本文的证据是什么？');
  await question.getByRole('button', { name: '提问' }).click();
  await question.locator('.paper-question-turn').waitFor();
  assert.equal(modelRequest.model, reasoningModel);
  assert.equal(modelRequest.reasoning_effort, 'high');
  assert.equal(modelRequest.messages[0].content, '本文的证据是什么？');
  const markdown = question.locator('.paper-question-markdown');
  await markdown.locator('strong').getByText('模型正文').waitFor();
  assert.equal(await markdown.locator('li').textContent(), '一项');
  assert.equal(await markdown.locator('td').last().textContent(), '2');
  assert.equal(await markdown.locator('img, a').count(), 0);
  await question.getByText(/缓存 320 tokens/).waitFor();
  await question.getByText(/DeepSeek 刊例估算/).waitFor();
  assert.equal(await question.getByText('模型上下文', { exact: false }).count(), 0);

  const legacyDocumentButton = termPage.locator('[data-kind="translation"]');
  assert.equal(await termPage.locator('#ai-translation, #translation-task, #translate-paragraph').count(), 0);
  for (const [method, route] of [
    ['GET', '/api/translation/progress?resourceId=example-pdf&first=1&last=2'],
    ['POST', '/api/translation'],
    ['POST', '/api/translation/translation-' + termTarget.slice('notes-'.length) + '/paragraph'],
  ]) {
    const response = await fetch(url + route, {
      method,
      ...(method === 'POST' && { headers: { 'Content-Type': 'application/json', Origin: url }, body: '{}' }),
    });
    assert.equal(response.status, 404, method + ' ' + route);
  }
  await termPage.locator('#ai-back-to-reader').click();
  assert.equal(await legacyDocumentButton.isVisible(), false);
  const questionNoteEditor = termPage.locator('#source');
  await questionNoteEditor.waitFor();
  const noteBefore = await questionNoteEditor.inputValue();
  const noteAfter = noteBefore + '\n// Edited after asking a question\n';
  await questionNoteEditor.fill(noteAfter);
  await termPage.getByRole('button', { name: '保存源文件', exact: true }).click();
  await termPage.getByRole('status').filter({ hasText: '已保存 Typst 源文件' }).waitFor();
  assert.equal(await readFile(join(scratch, 'papers', termTarget.slice('notes-'.length), 'notes.typ'), 'utf8'), noteAfter);
  await termPage.locator('#show-ai').click();
  await question.locator('textarea').fill('还能继续提问吗？');
  await question.getByRole('button', { name: '提问' }).click();
  await question.getByText('还能继续提问吗？').waitFor();

  const paperFolderId = termTarget.slice('notes-'.length);
  const historicalId = 'translation-' + paperFolderId;
  const historicalSource = '= 既有译稿\n\nAn example.\n\n这是一个例子。\n';
  const historicalPath = join(scratch, 'papers', paperFolderId, 'translation.typ');
  const historicalPdf = join(scratch, 'papers', paperFolderId, 'translation.pdf');
  await writeFile(historicalPath, historicalSource);
  execFileSync('typst', ['compile', historicalPath, historicalPdf]);

  const exited = once(server, 'exit');
  server.kill();
  await exited;
  server = spawn(process.execPath, ['prototype/server.mjs'], serverOptions);
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await fetch(url + '/api/health').then(response => response.ok).catch(() => false)) break;
    await setTimeout(200);
  }
  await termPage.close();
  termPage = await termBrowser.newPage();
  termPage.setDefaultTimeout(12000);
  await termPage.goto(url + '/#pdf=example-pdf&page=1');
  await termPage.locator('#ask-paper').click();
  question = termPage.locator('#paper-question');
  await question.getByRole('option', { name: reasoningModel, exact: true }).waitFor({ state: 'attached' });
  assert.equal(await question.getByLabel('问答模型').inputValue(), 'model:' + reasoningModel);
  assert.equal(await question.getByLabel('问答推理强度').inputValue(), 'high');
  await question.getByText('本文的证据是什么？').waitFor();
  await question.locator('textarea').fill('这个证据怎么回查？');
  await question.getByRole('button', { name: '提问' }).click();
  await question.getByText('这个证据怎么回查？').waitFor();
  assert.equal(modelRequest.model, reasoningModel);
  assert.equal(modelRequest.reasoning_effort, 'high');
  assert.deepEqual(modelRequest.messages.filter(message => message.role === 'user').map(message => message.content),
    ['本文的证据是什么？', '还能继续提问吗？', '这个证据怎么回查？']);
  const askConcept = await fetch(url + '/api/term-explanation', {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' },
    body: JSON.stringify({ resourceId: 'example-pdf', page: 1, question: '  介绍 Pretrain  ', selection: 'literature note' }),
  });
  assert.equal(askConcept.status, 200);
  assert.equal(modelRequest.messages.at(-1).content, '  介绍 Pretrain  ');
  assert.equal((await askConcept.json()).inPaper, chatAnswer);
  await termPage.locator('#ai-back-to-reader').click();
  await termPage.locator('[data-kind="translation"]').click();
  await termPage.waitForFunction(id => document.querySelector('#documents').value === id, historicalId);
  await termPage.waitForFunction(content => document.querySelector('#source').value === content, historicalSource);
  const downloaded = await fetch(url + '/api/documents/' + historicalId + '/pdf');
  assert.equal(downloaded.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), await readFile(historicalPdf));
  assert.equal(await readFile(historicalPath, 'utf8'), historicalSource);
  console.log('Verified reading, annotations, Typst, historical translations and persistent paper Q&A in', scratch);

  const saveGroups = (id, research_groups) => fetch(url + '/api/papers/' + id, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ research_groups }),
  });
  assert.equal((await saveGroups('demo', ['语言模型组', '检索系统组'])).status, 200);
  const csvPapers = parse(await readFile(csvPath, 'utf8'), { bom: true, columns: true });
  assert.equal(csvPapers.find(paper => paper.id === 'demo').research_group, '语言模型组|检索系统组');

  const csvExited = once(server, 'exit');
  server.kill();
  await csvExited;
  const libraryParent = await mkdtemp(join(tmpdir(), 'PaperLink-groups-'));
  const yamlScratch = join(libraryParent, 'catalog');
  await mkdir(yamlScratch);
  const yamlPath = join(yamlScratch, 'library.yaml');
  await writeFile(yamlPath, stringifyYaml({
    version: 1,
    information_options: { 组别: { 大组: ['机器学习组', '多模态组'], 中组: ['语言模型组', '检索系统组'] } },
    papers: [
      { id: 'primary', title: 'Z primary', published: '2026', research_group: '语言模型组' },
      { id: 'secondary', title: 'A secondary', published: '2026', research_groups: ['机器学习组', '语言模型组'] },
      { id: 'third', title: 'B third', published: '2025', research_groups: ['机器学习组', '多模态组', '语言模型组'] },
      { id: 'other', title: 'C other', published: '2025', research_group: '多模态组' },
    ],
  }));
  server = spawn(process.execPath, ['prototype/server.mjs'], {
    ...serverOptions, env: { ...serverOptions.env, PAPERLINK_LIBRARY: yamlScratch },
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await fetch(url + '/api/health').then(response => response.ok).catch(() => false)) break;
    await setTimeout(200);
  }
  assert.equal((await saveGroups('primary', ['语言模型组', '语言模型组'])).status, 400);
  const groupPage = await browser.newPage();
  groupPage.setDefaultTimeout(12000);
  await groupPage.goto(url + '/?view=library');
  const groupBranch = groupPage.locator('details[data-key="research_group"]');
  await groupBranch.locator('summary').click();
  const byGroup = name => groupBranch.getByRole('checkbox', { name, exact: true });
  const titles = () => groupPage.locator('#papers button.paper').allTextContents();
  await byGroup('语言模型组').check();
  assert.deepEqual(await titles(), ['A secondary', 'B third', 'Z primary']);
  await groupPage.locator('#column-picker > summary').click();
  await groupPage.locator('#paper-columns').getByRole('checkbox', { name: '组别', exact: true }).check();
  await groupPage.locator('button[data-column="research_group"]').click();
  assert.deepEqual(await titles(), ['Z primary', 'A secondary', 'B third']);
  const groupRank = groupPage.getByLabel('组别顺位');
  await groupRank.selectOption('2');
  assert.deepEqual(await titles(), ['A secondary']);
  await groupRank.selectOption({ label: '最次' });
  assert.deepEqual(await titles(), ['B third']);
  await groupRank.selectOption('0');
  await byGroup('多模态组').check();
  assert.deepEqual(await titles(), ['C other', 'Z primary', 'A secondary', 'B third']);
  const yearBranch = groupPage.locator('details[data-key="year"]');
  await yearBranch.locator('summary').click();
  await yearBranch.getByRole('checkbox', { name: '2026', exact: true }).check();
  assert.deepEqual(await titles(), ['Z primary', 'A secondary']);
  await groupPage.locator('#papers').getByRole('button', { name: 'Z primary', exact: true }).click();
  await groupPage.locator('#edit-paper').click();
  const groupEditor = groupPage.locator('#paper-dialog');
  await groupEditor.locator('#research-group-list li').getByText('语言模型组').waitFor();
  assert.equal(await groupEditor.locator('#research-group-options option[value="检索系统组"]').count(), 1);
  await groupEditor.getByLabel('组别名称').fill('检索系统组');
  await groupEditor.getByRole('button', { name: '添加', exact: true }).click();
  await groupEditor.getByRole('button', { name: '上移 检索系统组' }).click();
  await groupEditor.getByRole('button', { name: '保存题录' }).click();
  await groupEditor.waitFor({ state: 'hidden' });
  const savedPaper = parseYaml(await readFile(yamlPath, 'utf8')).papers[0];
  assert.deepEqual(savedPaper.research_groups, ['检索系统组', '语言模型组']);
  assert.equal(Object.hasOwn(savedPaper, 'research_group'), false);
  await groupPage.reload();
  await groupPage.locator('#papers').getByRole('button', { name: 'Z primary', exact: true }).click();
  await groupPage.locator('#edit-paper').click();
  await groupEditor.locator('#research-group-list li').first().getByText('检索系统组').waitFor();
  console.log('Verified ordered research groups with YAML and CSV in', yamlScratch);

  const catalog = parseYaml(await readFile(yamlPath, 'utf8'));
  const archivedId = '12345678-1234-1234-1234-123456789012';
  const archive = join(libraryParent, 'all_pdf');
  await mkdir(join(archive, archivedId), { recursive: true });
  await copyFile(historicalPdf, join(archive, archivedId, 'paper.pdf'));
  catalog.papers.push({ id: archivedId, title: 'Archived paper', local_path: '../all_pdf/' + archivedId + '/paper.pdf' });
  await writeFile(yamlPath, stringifyYaml(catalog));
  const post = (route, data) => fetch(url + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify(data),
  });
  assert.equal((await fetch(url + '/api/library').then(res => res.json())).archiveNewPdfs, true);
  const imported = await post('/api/resources', { location: linkedPath });
  assert.equal(imported.status, 201);
  const { paper: importedPaper, resource: importedPdf } = await imported.json();
  assert.equal(importedPdf.location, '../all_pdf/' + importedPaper.id + '/paper.pdf');
  const sourceBytes = await readFile(linkedPath);
  assert.deepEqual(await readFile(join(archive, importedPaper.id, 'paper.pdf')), sourceBytes);
  assert.equal((await post('/api/resources', { location: linkedPath })).status, 409);
  const attached = await post('/api/papers/primary', { local_path: historicalPdf });
  assert.equal(attached.status, 200);
  const attachedPath = (await attached.json()).local_path;
  const [, archiveName, folderId, fileName] = attachedPath.split('/');
  assert.equal(archiveName, 'all_pdf');
  assert.equal(folderId.length, 36);
  assert.equal(fileName, 'paper.pdf');
  assert.deepEqual(await readFile(join(yamlScratch, attachedPath)), await readFile(historicalPdf));
  const persisted = parseYaml(await readFile(yamlPath, 'utf8'));
  assert.equal(persisted.papers.find(paper => paper.id === importedPaper.id).local_path, importedPdf.location);
  assert.equal(persisted.papers.find(paper => paper.id === 'primary').local_path, attachedPath);
  console.log('Verified shared PDF archiving in', archive);

  const batchDirectory = join(libraryParent, 'topic');
  await mkdir(batchDirectory);
  const topicIndex = join(batchDirectory, 'library.yaml');
  const topicPdf = join(batchDirectory, 'topic.pdf');
  const renamedPdf = join(batchDirectory, 'another-name.pdf');
  await writeFile(topicPdf, Buffer.concat([sourceBytes, Buffer.from('\n% PaperLink batch fixture\n')]));
  await copyFile(linkedPath, renamedPdf);
  persisted.taxonomy = [{ id: 'target-model', name: '模型' }];
  persisted.papers.find(paper => paper.id === 'primary').doi = '10.12345/test-primary';
  const baseline = stringifyYaml(persisted);
  await writeFile(yamlPath, baseline);
  await writeFile(topicIndex, stringifyYaml({
    version: 1,
    taxonomy: [{ id: 'source-model', name: '模型' }, { id: 'unknown', name: '新标签' }],
    papers: [
      { id: 'dup', title: 'Updated title from topic', web_url: 'https://doi.org/10.12345/TEST-PRIMARY' },
      { id: 'topic', title: 'Topic paper', first_author: 'Ada Example', publication: 'Example conference',
        published: '2025-03', local_path: 'topic.pdf', tags: ['source-model', 'unknown'],
        tag_notes: { 'source-model': '模型说明' } },
      { id: 'review', title: 'Z primary', local_path: 'missing.pdf' },
    ],
  }));
  const paths = [topicIndex, renamedPdf];
  const preview = await post('/api/library-import/preview', { paths });
  assert.equal(preview.status, 200);
  const plan = await preview.json();
  assert.deepEqual(plan.rows.map(row => row.status), ['duplicate', 'new', 'review', 'duplicate']);
  assert.match(plan.rows[3].match, /PDF 内容相同/);
  assert.match(plan.rows[1].warnings.join(' '), /未匹配标签：新标签/);
  assert.equal(await readFile(yamlPath, 'utf8'), baseline);
  persisted.papers[0].key_points = '外部修改';
  await writeFile(yamlPath, stringifyYaml(persisted));
  const stale = await post('/api/library-import/apply', { paths, token: plan.token, selected: [1] });
  assert.equal(stale.status, 409);

  const batchPage = await browser.newPage();
  await batchPage.goto(url + '/?view=library');
  await batchPage.getByRole('button', { name: '批量导入', exact: true }).click();
  const batch = batchPage.getByRole('dialog', { name: '批量导入' });
  await batch.locator('#batch-paths').fill(paths.map(path => '"' + path + '"').join('\n'));
  await batch.getByRole('button', { name: '预览', exact: true }).click();
  const newPaper = batch.getByRole('checkbox', { name: '导入 Topic paper' });
  await newPaper.waitFor();
  assert.equal(await newPaper.isChecked(), true);
  assert.equal(await batch.getByRole('checkbox', { name: '导入 Z primary' }).isChecked(), false);
  assert.equal(await batch.getByRole('checkbox', { name: '导入 Updated title from topic' }).isDisabled(), true);
  await batch.getByRole('button', { name: '导入已选文献' }).click();
  await batch.waitFor({ state: 'hidden' });
  await batchPage.locator('#papers').getByRole('button', { name: 'Topic paper', exact: true }).waitFor();
  const merged = parseYaml(await readFile(yamlPath, 'utf8'));
  assert.equal(merged.papers.length, persisted.papers.length + 1);
  assert.deepEqual(merged.papers.filter(paper => paper.title !== 'Topic paper'), persisted.papers);
  const topic = merged.papers.find(paper => paper.title === 'Topic paper');
  assert.deepEqual(topic.tags, ['target-model']);
  assert.deepEqual(topic.tag_notes, { 'target-model': '模型说明' });
  assert.deepEqual(await readFile(join(yamlScratch, topic.local_path)), await readFile(topicPdf));
  assert.match(await readFile(join(yamlScratch, 'papers', topic.id, 'notes.typ'), 'utf8'), /Topic paper/);
  console.log('Verified preview, duplicate protection and batch import for YAML and PDFs');
} finally {
  await browser?.close();
  server.kill();
  mockModel.close();
  mockModel.closeAllConnections();
}
