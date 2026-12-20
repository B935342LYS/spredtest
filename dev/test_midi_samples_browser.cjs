/** 외부 MIDI 네 곡을 production 번들의 하위 경로에서 가져오기/재생/JSON 왕복 검사한다. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/**
 * JSON Download 결과를 읽는다.
 * - 인수 : page : 앱 페이지
 * - 반환값 : ScoreFile 객체
 */
async function download(page) {
  const pending = page.waitForEvent('download');
  await page.locator('.json-download-button').evaluate(b => b.click());
  const file = await pending;
  return JSON.parse(await fs.readFile(await file.path(), 'utf8'));
}

/**
 * 현재 dist를 Pages 형태 하위 경로에 제공하고 실제 Worker/오디오 예약을 검증한다.
 * - 인수 : 없음. PLAYWRIGHT_MODULE/CHROME_PATH 지원
 * - 반환값 : 완료 Promise
 */
async function main() {
  const root = path.resolve('dist');
  const prefix = '/spred-midi-test/';
  const server = http.createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      if (!pathname.startsWith(prefix)) { response.writeHead(404).end(); return; }
      const file = path.resolve(root, decodeURIComponent(pathname.slice(prefix.length) || 'index.html'));
      if (!file.startsWith(root + path.sep)) { response.writeHead(403).end(); return; }
      const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.mp3': 'audio/mpeg' };
      response.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
      response.end(await fs.readFile(file));
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  try {
    const expected = JSON.parse(await fs.readFile('dev/midi-import-evaluation/results-stage7-samples.json', 'utf8')).results;
    const page = await browser.newPage({ acceptDownloads: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.addInitScript(() => {
      window.__midiScheduledNotes = 0;
      const original = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function (...args) {
        const oscillator = original.apply(this, args);
        const start = oscillator.start.bind(oscillator);
        oscillator.start = (...values) => { window.__midiScheduledNotes++; return start(...values); };
        return oscillator;
      };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}${prefix}`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(d => d.close()));
    const report = [];
    for (const sample of expected) {
      await page.locator('.midi-import-button').evaluate(b => b.click());
      await page.locator('.midi-file').setInputFiles(path.resolve('dev/midi-samples', sample.file));
      await page.waitForFunction(() => !document.querySelector('.midi-file').disabled && document.querySelectorAll('.midi-group').length > 0);
      assert.equal(await page.locator('.midi-group').count(), sample.groups.length);
      await page.locator('.midi-dialog input[value="full"]').check();
      for (const [i, groupId] of sample.assignedGroups.entries()) {
        await page.locator(`.midi-target [data-track-id="${['basic', 'optional', 'extra'][i]}"]`).click();
        await page.locator('.midi-group').filter({ hasText: sample.groups.find(g => g.id === groupId).name }).nth(0).click();
      }
      const start = performance.now();
      await page.locator('.midi-convert').click();
      await page.waitForFunction(() => !document.querySelector('.midi-apply').disabled);
      const readyMs = performance.now() - start;
      const applyStart = performance.now();
      await page.locator('.midi-apply').click();
      await page.locator('.midi-dialog').waitFor({ state: 'hidden' });
      const applyMs = performance.now() - applyStart;
      const score = await download(page);
      assert.equal(score.globalLines.columnCount, sample.columns);
      assert.equal(score.globalLines.cells.length + score.tracks.reduce((n, t) => n + t.cells.length, 0), sample.cells);
      assert.equal(score.tracks.flatMap(t => t.cells).filter(c => c.rawText.startsWith('/')).length, sample.tupletCells);

      const play = page.locator('.transport-button[aria-label="Play or pause"]');
      const before = await page.evaluate(() => window.__midiScheduledNotes);
      await play.click();
      await page.waitForFunction(n => window.__midiScheduledNotes > n, before);
      await play.click();
      await page.locator('.seek-input').evaluate(input => {
        input.value = String(Number(input.max) / 2);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const middle = await page.evaluate(() => window.__midiScheduledNotes);
      await play.click();
      await page.waitForFunction(n => window.__midiScheduledNotes > n, middle);
      await page.locator('.transport-button[aria-label="Stop"]').click();
      assert.equal(await page.locator('.seek-input').inputValue(), '0');
      await page.locator('.json-load-input').setInputFiles({ name: `${sample.file}.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(score)) });
      await page.waitForFunction(() => !document.querySelector('.json-download-button').disabled);
      const reloaded = await download(page);
      assert.deepEqual(reloaded.tracks, score.tracks);
      assert.deepEqual(reloaded.globalLines, score.globalLines);
      report.push({ file: sample.file, readyMs, applyMs, scheduledNotes: await page.evaluate(() => window.__midiScheduledNotes) - before,
        columns: sample.columns, cells: sample.cells, roundtrip: true });
    }
    assert.deepEqual(errors, []);
    const result = { node: process.version, browser: await browser.version(), basePath: prefix,
      timingNote: 'Single run, Playwright action/auto-wait included; not pure CPU timings. Audio scheduling checked, no human listening.', results: report };
    await fs.writeFile('dev/midi-import-evaluation/results-stage7-production.json', JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
