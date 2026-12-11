/** 실제 앱에서 MIDI UI·문서 교체·실패/재시도·JSON 왕복을 검증한다. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { writeMidi } = require('midi-file');

/**
 * UI 시험용 트랙별 단음을 만든다.
 * - 인수 : pitches : 트랙별 MIDI 음정
 * - 인수 : end : PPQ 480의 종료 tick
 * - 반환값 : 파일 입력 payload
 */
function midi(pitches = [69, 72, 60], end = 480) {
  return { name: 'ui-test.mid', mimeType: 'audio/midi', buffer: Buffer.from(writeMidi({
    header: { format: 1, numTracks: pitches.length, ticksPerBeat: 480 },
    tracks: pitches.map((pitch, i) => [
      { deltaTime: 0, meta: true, type: 'trackName', text: i === 0 ? '<b>Lead</b>' : `Part ${i + 1}` },
      { deltaTime: 0, type: 'noteOn', channel: i === 2 ? 9 : i, noteNumber: pitch, velocity: 100 },
      { deltaTime: end, type: 'noteOff', channel: i === 2 ? 9 : i, noteNumber: pitch, velocity: 0 },
      { deltaTime: 0, meta: true, type: 'endOfTrack' },
    ]),
  })) };
}

/**
 * File 메뉴 내부 버튼의 실제 DOM click을 전달한다.
 * - 인수 : page : 앱 페이지
 * - 인수 : selector : 클릭할 버튼
 * - 반환값 : 완료 Promise
 */
async function clickMenu(page, selector) { await page.locator(selector).evaluate(button => button.click()); }

/**
 * 기존 JSON Download 경로에서 적용 결과를 읽는다.
 * - 인수 : page : 앱 페이지
 * - 반환값 : 다운로드 ScoreFile
 */
async function download(page) {
  const pending = page.waitForEvent('download');
  await clickMenu(page, '.json-download-button');
  const file = await pending;
  return JSON.parse(await fs.readFile(await file.path(), 'utf8'));
}

/**
 * 새 대화상자에 파일을 넣고 그룹 표시를 기다린다.
 * - 인수 : page : 앱 페이지
 * - 인수 : file : MIDI 파일 payload
 * - 반환값 : 완료 Promise
 */
async function open(page, file = midi()) {
  await clickMenu(page, '.midi-import-button');
  await page.locator('.midi-dialog').waitFor({ state: 'visible' });
  await page.locator('.midi-file').setInputFiles(file);
  await page.waitForFunction(() => document.querySelectorAll('.midi-group').length > 0 && !document.querySelector('.midi-file').disabled);
}

/**
 * 후보를 명시적으로 변환하고 ready 표시를 기다린다.
 * - 인수 : page : 앱 페이지
 * - 반환값 : 완료 Promise
 */
async function convert(page) {
  await page.locator('.midi-convert').click();
  await page.waitForFunction(() => !document.querySelector('.midi-apply').disabled || !document.querySelector('.midi-confirmation').hidden);
}

/**
 * 실제 앱의 경계 사례를 Chrome에서 실행한다.
 * - 인수 : 없음. PLAYWRIGHT_MODULE/CHROME_PATH 지원
 * - 반환값 : 완료 Promise
 */
async function main() {
  const { createServer } = await import('vite');
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.addInitScript(() => {
      // Worker 산출물 수신 직전에 실패를 주입하며 제품에는 테스트 분기를 넣지 않는다.
      const OriginalWorker = window.Worker;
      window.Worker = class extends OriginalWorker {
        constructor(...args) {
          super(...args);
          this.addEventListener('message', event => {
            if (window.__badMidiCandidate && event.data.type === 'built') event.data.candidate.document.score.layout.rowDefinitions = null;
          });
        }
      };
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(d => d.close()));
    const original = await download(page);
    await page.evaluate(() => localStorage.setItem('layout-slot:shared:v1:3', 'preserve-existing-slot'));
    const slots = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.includes('layout'))));

    // Layout 창과 Practice 준비 중에는 DOM disabled를 우회해도 MIDI를 열지 않는다.
    await clickMenu(page, '.layout-modify-button');
    await page.locator('#layout-editor').waitFor({ state: 'visible' });
    await page.locator('.midi-import-button').evaluate(b => { b.disabled = false; b.click(); });
    assert.equal(await page.locator('.midi-dialog').evaluate(d => d.open), false);
    await page.locator('.layout-close-button').click();
    await page.evaluate(() => {
      window.__originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { window.__releaseMidiMic = resolve; });
    });
    await page.locator('.practice-mode-button').click();
    assert(await page.locator('.midi-import-button').isDisabled());
    await page.locator('.midi-import-button').evaluate(b => { b.disabled = false; b.click(); });
    assert.equal(await page.locator('.midi-dialog').evaluate(d => d.open), false);
    await page.locator('.practice-mode-button').click();
    await page.evaluate(() => { window.__releaseMidiMic(new MediaStream()); navigator.mediaDevices.getUserMedia = window.__originalGetUserMedia; });

    await open(page);
    assert.equal(await page.locator('.midi-target').filter({ hasText: 'Unassigned' }).count(), 3);
    assert(await page.locator('.midi-convert').isDisabled());
    assert(await page.locator('.json-load-button').isDisabled());
    assert(await page.locator('.practice-mode-button').isDisabled());
    assert.equal(await page.locator('.midi-group b').count(), 0, 'track names must be text');
    assert(await page.locator('.midi-group').nth(2).isDisabled(), 'drums unavailable');
    if (process.env.SCREENSHOT_PATH) await page.screenshot({ path: process.env.SCREENSHOT_PATH });
    await page.locator('.midi-target [data-track-id="optional"]').click();
    await page.locator('.midi-group').first().click();
    assert(await page.locator('.midi-group').first().isDisabled());
    await convert(page);
    assert(!(await page.locator('.midi-apply').isDisabled()));
    await page.locator('.midi-spb').fill('6');
    assert(await page.locator('.midi-apply').isDisabled(), 'setting changes invalidate candidate');
    await page.keyboard.press('Escape');
    await page.locator('.midi-dialog').waitFor({ state: 'hidden' });
    const preserved = await download(page);
    assert.deepEqual(preserved.tracks, original.tracks);
    assert.deepEqual(preserved.layout, original.layout);

    await open(page);
    await page.locator('.midi-target [data-track-id="optional"]').click();
    await page.locator('.midi-group').first().click();
    await convert(page);
    await page.locator('.midi-apply').click();
    await page.locator('.midi-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.track-toggle[data-track-id="optional"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.track-toggle[data-track-id="basic"]').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#edit-mode-toggle').isChecked(), false);
    const imported = await download(page);
    assert.deepEqual(imported.layout, original.layout);
    assert.equal(imported.tracks[1].cells.length, 4);
    assert.equal(imported.tracks[0].cells.length, 0);
    assert.equal(imported.musicData.musicTitle, 'Unknown');
    assert.deepEqual(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.includes('layout')))), slots);
    await page.locator('.json-load-input').setInputFiles({ name: 'roundtrip.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(imported)) });
    await page.waitForFunction(() => !document.querySelector('.json-download-button').disabled);
    assert.deepEqual((await download(page)).tracks, imported.tracks);

    // 일부 제외 거절→같은 파일 재선택→승인. 전체 제외는 후보를 만들지 않는다.
    await open(page, midi([0, 69]));
    await page.locator('.midi-group').first().click();
    await page.locator('.midi-target [data-track-id="extra"]').click();
    await page.locator('.midi-group').nth(1).click();
    await convert(page);
    assert(await page.locator('.midi-apply').isDisabled());
    assert.match(await page.locator('.midi-warning').textContent(), /excluded/);
    await page.locator('.midi-reject').click();
    await page.locator('.midi-file').setInputFiles(midi([0, 69]));
    await page.waitForFunction(() => !document.querySelector('.midi-file').disabled);
    await page.locator('.midi-group').first().click();
    await page.locator('.midi-convert').click();
    await page.waitForFunction(() => !document.querySelector('.midi-file').disabled);
    assert(await page.locator('.midi-apply').isDisabled());
    await page.locator('.midi-target [data-track-id="basic"]').click();
    await page.locator('.midi-group').nth(1).click();
    await convert(page);
    await page.locator('.midi-approve').click();
    await page.waitForFunction(() => !document.querySelector('.midi-apply').disabled);
    await page.locator('.midi-apply').click();
    const excluded = await download(page);
    assert.equal(excluded.tracks.flatMap(t => t.cells).length, 4);

    // 교체 전 준비 오류는 현재 악보를 유지한다.
    await page.evaluate(() => { window.__badMidiCandidate = true; });
    await open(page, midi([72]));
    await page.locator('.midi-group').first().click();
    await convert(page);
    await page.locator('.midi-apply').click();
    await page.evaluate(() => { window.__badMidiCandidate = false; });
    assert.deepEqual((await download(page)).tracks, excluded.tracks);

    // 교체 후 Canvas 실패는 새 악보를 유지하고 출력만 재시도한다.
    await open(page, midi([72]));
    await page.locator('.midi-group').first().click();
    await convert(page);
    await page.evaluate(() => {
      const fill = CanvasRenderingContext2D.prototype.fillRect;
      CanvasRenderingContext2D.prototype.fillRect = function (...args) {
        CanvasRenderingContext2D.prototype.fillRect = fill;
        throw new Error('Injected MIDI render failure');
      };
    });
    await page.locator('.midi-apply').click();
    assert.equal(await page.locator('.midi-output-retry').evaluate(b => b.hidden), false);
    assert.equal((await download(page)).tracks[0].cells[0].rawText, 'C5');
    await clickMenu(page, '.midi-output-retry');
    assert.equal(await page.locator('.midi-output-retry').evaluate(b => b.hidden), true);

    // 여러 string에서는 명시 선택을 요구하며 나머지 행을 보존한다.
    const multi = structuredClone(imported);
    multi.tracks.forEach(t => { t.cells = []; });
    multi.instData.strings.push({ ...multi.instData.strings[0], stringId: 's2', stringName: 'Second string' });
    multi.layout.rowDefinitions.push(...multi.layout.rowDefinitions.filter(r => r.type === 'note').map(r => ({ ...r, rowId: `s2-${r.rowId}`, stringId: 's2' })));
    await page.locator('.json-load-input').setInputFiles({ name: 'two-strings.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(multi)) });
    await page.waitForFunction(() => !document.querySelector('.json-load-button').disabled);
    await open(page, midi([69]));
    await page.locator('.midi-group').first().click();
    await page.locator('.midi-convert').click();
    assert.match(await page.locator('.midi-status').textContent(), /Select a destination string/);
    await page.locator('.midi-string').selectOption('s2');
    await convert(page);
    await page.locator('.midi-apply').click();
    const selectedString = await download(page);
    assert(selectedString.tracks[0].cells.every(c => c.rowId.startsWith('s2-')));
    assert.deepEqual(selectedString.layout, multi.layout);

    // Piano 선택을 유지한 채 음역을 넓히고 새 sample 준비 실패/재시도를 확인한다.
    let failSamples = false;
    await page.route('**/*.mp3', route => failSamples ? route.fulfill({ status: 503, body: '' }) : route.continue());
    const tone = page.locator('.audio-row select');
    await tone.selectOption('piano-vsco');
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    assert.equal(await tone.inputValue(), 'piano-vsco');
    failSamples = true;
    await open(page, midi([0]));
    await page.locator('.midi-dialog input[value="full"]').check();
    await page.locator('.midi-group').first().click();
    await convert(page);
    await page.locator('.midi-apply').click();
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled && !document.querySelector('.timbre-retry').hidden);
    assert.equal(await tone.inputValue(), 'piano-vsco');
    const full = await download(page);
    assert.equal(full.layout.rowDefinitions.length, 132);
    assert.equal(full.tracks[0].cells[0].rawText, 'C\\-1');
    failSamples = false;
    await page.locator('.timbre-retry').click();
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled && document.querySelector('.timbre-retry').hidden);
    await tone.selectOption('sine');
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);

    // 실제 UI의 대용량 확인 뒤 취소/닫기는 현재 악보를 유지한다.
    await open(page, midi([69], 2400000));
    await page.locator('.midi-group').first().click();
    await page.locator('.midi-spb').fill('96');
    await convert(page);
    assert.match(await page.locator('.midi-warning').textContent(), /20 minutes/);
    assert.match(await page.locator('.midi-warning').textContent(), /10,000/);
    await page.locator('.midi-approve').click();
    await page.locator('.midi-cancel').click();
    assert(await page.locator('.midi-apply').isDisabled());
    await page.keyboard.press('Escape');
    assert.deepEqual((await download(page)).tracks, full.tracks);

    // 좁은 화면·키보드 취소 및 잘못된 파일 뒤 재선택.
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    const dimensions = await page.locator('.midi-dialog').evaluate(d => ({ width: d.getBoundingClientRect().width, scroll: d.scrollWidth, client: d.clientWidth }));
    assert(dimensions.width <= 390 && dimensions.scroll <= dimensions.client + 1);
    await page.locator('.midi-file').setInputFiles({ name: 'bad.mid', mimeType: 'audio/midi', buffer: Buffer.from('bad') });
    await page.waitForFunction(() => !document.querySelector('.midi-file').disabled);
    assert(await page.locator('.midi-apply').isDisabled());
    await page.keyboard.press('Escape');
    assert(!(await page.locator('.json-load-button').isDisabled()));
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page);
    await page.locator('.midi-group').first().click();
    await convert(page);
    if (process.env.SCREENSHOT_PATH) await page.screenshot({ path: process.env.SCREENSHOT_PATH });
    await page.keyboard.press('Escape');
    assert.deepEqual(errors, []);
    if (process.env.MIDI_COMPAT_FILE) {
      await open(page, process.env.MIDI_COMPAT_FILE);
      assert.equal(await page.locator('.midi-group').count(), 8);
      assert.match(await page.locator('.midi-group').first().textContent(), /피아노/);
      await page.locator('.midi-group').first().click();
      await convert(page);
      await page.locator('.midi-grouping').selectOption('track');
      await page.waitForFunction(() => !document.querySelector('.midi-grouping').disabled && document.querySelectorAll('.midi-group').length === 7);
      assert(await page.locator('.midi-apply').isDisabled());
      assert.equal(await page.locator('.midi-target').filter({ hasText: 'Unassigned' }).count(), 3);
      assert.match(await page.locator('.midi-group').nth(0).textContent(), /991 notes/);
      assert.match(await page.locator('.midi-group').nth(1).textContent(), /906 notes/);
      for (let i = 0; i < 2; i++) {
        await page.locator(`.midi-target [data-track-id="${i ? 'optional' : 'basic'}"]`).click();
        await page.locator('.midi-group').nth(i).click();
      }
      await convert(page);
      await page.locator('.midi-apply').click();
      const piano = await download(page);
      assert(piano.tracks[0].cells.length > 991);
      assert(piano.tracks[1].cells.length > 906);
      assert.deepEqual(errors, []);
    }
    console.log('MIDI UI: assignments, lock, drums, safe labels, settings/approval invalidation, cancel, import/active tracks, layout slots, JSON roundtrip, pre/post-commit failures and responsive keyboard flow passed.');
  } finally { await browser.close(); await server.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
