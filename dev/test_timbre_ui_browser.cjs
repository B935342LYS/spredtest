/** 실제 Tone UI의 준비 잠금·저장·재사용·파일/레이아웃 변경·실패 복구를 검사한다. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.TEST_URL || 'http://127.0.0.1:5197/';

/** 실제 브라우저에서 음색 전환 흐름을 실행한다. 인수 없음. 반환값 없음. */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.__sampleStarts = [];
      const create = AudioContext.prototype.createBufferSource;
      AudioContext.prototype.createBufferSource = function () {
        const source = create.call(this);
        const start = source.start.bind(source);
        source.start = (...args) => { window.__sampleStarts.push(args); return start(...args); };
        return source;
      };
    });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    let hold = true, fail = false;
    const waiting = [], requests = [];
    await page.route('**/*.mp3', async route => {
      requests.push(route.request().url());
      if (hold) await new Promise(resolve => waiting.push(resolve));
      if (fail) await route.fulfill({ status: 503, body: '' }); else await route.continue();
    });
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
    const tone = page.locator('.audio-row select');
    const play = page.locator(".transport-button[aria-label='Play or pause']");
    const playable = JSON.parse(fs.readFileSync('src/assets/templates/default-score.json', 'utf8'));
    playable.tracks[0].cells = Array.from({ length: 32 }, (_, col) => ({ rowId: 's1-note-69', col, rawText: col === 0 ? 'A4' : '-' }));
    await page.locator('.json-load-input').setInputFiles({ name: 'piano-playable.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(playable)) });
    await page.waitForTimeout(100);
    assert.equal(await tone.inputValue(), 'sine');
    assert.equal(requests.length, 0);
    await tone.selectOption('piano-vsco');
    await page.waitForFunction(() => document.querySelector('.audio-row select').disabled);
    assert(await page.locator('#edit-mode-toggle').isDisabled());
    assert(await play.isDisabled());
    assert(await page.locator('.layout-preset-toolbar-select').isDisabled());
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:playback-timbre')), null);
    hold = false; waiting.splice(0).forEach(resolve => resolve());
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    assert.equal(await tone.inputValue(), 'piano-vsco');
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:playback-timbre')), 'piano-vsco');
    assert.equal(requests.length, 9);
    await play.click();
    await page.waitForFunction(() => window.__sampleStarts.length > 0);
    assert(await tone.isDisabled());
    await page.waitForTimeout(200); await play.click();
    assert(!(await tone.isDisabled()));
    await tone.selectOption('square');
    await tone.selectOption('piano-vsco');
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    // 사용 중 집합이 미사용 LRU 32 MiB를 넘으면 일부 재선택 요청은 허용된다.
    const afterReselect = requests.length;
    assert(afterReselect >= 9 && afterReselect < 18);
    const beforeResume = await page.evaluate(() => window.__sampleStarts.length);
    await play.click();
    await page.waitForFunction(count => window.__sampleStarts.length > count, beforeResume);
    assert((await page.evaluate(() => window.__sampleStarts.at(-1)[1])) > 0);
    await page.locator(".transport-button[aria-label='Stop']").click();

    hold = true;
    const normal = await page.locator('.layout-preset-toolbar-select option').evaluateAll(options => options.find(option => /Normal Score/.test(option.textContent))?.value);
    assert(normal);
    await page.locator('.layout-preset-toolbar-select').selectOption(normal);
    await page.waitForFunction(() => document.querySelector('.audio-row select').disabled);
    assert(await play.isDisabled());
    hold = false; waiting.splice(0).forEach(resolve => resolve());
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    assert.equal(requests.length, afterReselect + 1);

    // 파일 로드가 끝난 후에도 부족 샘플의 준비 잠금은 유지해야 한다.
    const score = JSON.parse(fs.readFileSync('src/assets/templates/default-score.json', 'utf8'));
    score.instData.strings[0].minMidi = 21;
    score.layout.rowDefinitions.push({ rowId: 's1-note-21', type: 'note', stringId: 's1', midi: 21, height: 12, displayLabel: 'A0' });
    hold = true; fail = true;
    await page.locator('.json-load-input').setInputFiles({ name: 'piano-layout.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(score)) });
    await page.waitForFunction(() => document.querySelector('.left-status-line').textContent.includes('Piano samples'));
    await page.waitForTimeout(80);
    assert(await tone.isDisabled()); assert(await page.locator('#edit-mode-toggle').isDisabled());
    hold = false; waiting.splice(0).forEach(resolve => resolve());
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    assert(await play.isDisabled()); assert(!(await page.locator('#edit-mode-toggle').isDisabled()));
    assert.equal(await tone.inputValue(), 'piano-vsco');
    assert(await page.locator('.timbre-retry').isVisible());
    fail = false; await page.locator('.timbre-retry').click();
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled && document.querySelector('.timbre-retry').hidden);
    assert(!(await play.isDisabled()));

    // 새 세션에서 저장된 피아노 준비 실패는 sine로 복구하지만 선호는 유지한다.
    fail = true; await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    assert.equal(await tone.inputValue(), 'sine');
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:playback-timbre')), 'piano-vsco');
    assert(await page.locator('.timbre-retry').isVisible());
    fail = false; await page.locator('.timbre-retry').click();
    await page.waitForFunction(() => document.querySelector('.audio-row select').value === 'piano-vsco' && !document.querySelector('.audio-row select').disabled);

    // 실제 60초 타이머를 가상 시계로 진행해 입력 복구와 늦은 응답 무시를 확인한다.
    await page.evaluate(() => localStorage.setItem('regression-code:playback-timbre', 'sine'));
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
    await page.clock.install(); hold = true;
    await tone.selectOption('piano-vsco');
    await page.clock.fastForward(60_001);
    await page.waitForFunction(() => !document.querySelector('.audio-row select').disabled);
    assert.equal(await tone.inputValue(), 'sine');
    assert((await page.locator('.left-status-line').textContent()).includes('60 seconds'));
    hold = false; waiting.splice(0).forEach(resolve => resolve());
    assert.equal(await tone.inputValue(), 'sine');
    assert.deepEqual(errors, []);
    const recovery = await page.evaluate(async () => {
      const { bindTimbreControls } = await import('/src/app/playback/app_timbre_binding.ts');
      const preferences = await import('/src/infra/audio_preferences.ts');
      const wrapper = document.createElement('div');
      wrapper.innerHTML = '<label><select><option>sine</option><option value="piano-vsco">Piano</option></select></label>';
      document.body.append(wrapper);
      const select = wrapper.querySelector('select');
      let state = { document: { score: { layout: { rowDefinitions: [] } } }, busy: { kind: 'idle' }, gameMode: { kind: 'off' }, statusMessage: { level: 'info', text: '' } };
      let released = 0, disposed = 0;
      localStorage.setItem('regression-code:playback-timbre', 'piano-vsco');
      const control = bindTimbreControls({ waveSelect: select }, {
        getState: () => state, setState: next => { state = next; }, isPlaying: () => false,
        replace: () => { throw new Error('Candidate runtime failure'); }, sync: () => {},
      }, { prepare: async () => ({ getBuffer: () => undefined, release: () => { released++; } }),
        hasAll: () => true, dispose: () => { disposed++; } });
      await control.restore();
      const result = { released, idle: state.busy.kind === 'idle', selected: select.value,
        saved: localStorage.getItem('regression-code:playback-timbre'), retry: !wrapper.querySelector('.timbre-retry').hidden,
        invalidFallback: preferences.parsePlaybackTimbre('unknown') };
      control.dispose(); wrapper.remove();
      const setItem = Storage.prototype.setItem, getItem = Storage.prototype.getItem;
      try {
        Storage.prototype.setItem = () => { throw new Error('blocked'); };
        Storage.prototype.getItem = () => { throw new Error('blocked'); };
        result.saveBlocked = !preferences.savePlaybackTimbre('square');
        result.loadFallback = preferences.loadPlaybackTimbre();
      } finally { Storage.prototype.setItem = setItem; Storage.prototype.getItem = getItem; }
      return { ...result, disposed };
    });
    assert.deepEqual(recovery, { released: 1, idle: true, selected: 'sine', saved: 'piano-vsco', retry: true,
      invalidFallback: 'sine', saveBlocked: true, loadFallback: 'sine', disposed: 1 });
    console.log(`Tone UI verified; ${requests.length} total requests across cache/layout/failure/reload cases.`);
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
