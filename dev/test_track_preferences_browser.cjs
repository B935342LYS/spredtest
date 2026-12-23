/** 실제 초기화·토글·새로고침과 저장소 실패를 검증한다. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const key = 'regression-code:active-track-ids';

/** 브라우저 검사를 실행한다. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const context = await browser.newContext(), page = await context.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    // 쓰기 횟수만 관찰하여 boot/로드가 설정을 덮어쓰지 않는지 확인한다.
    await context.addInitScript(key => {
      window.__trackWrites = 0;
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(name, value) {
        if (name === key) window.__trackWrites++;
        return setItem.call(this, name, value);
      };
    }, key);
    const url = process.env.TEST_URL || 'http://127.0.0.1:5199/';
    await page.goto(url, { waitUntil: 'networkidle' });
    const selected = () => page.locator('.track-toggle[aria-pressed="true"]').evaluateAll(nodes => nodes.map(node => node.dataset.trackId));
    const writes = () => page.evaluate(() => window.__trackWrites);
    const toggle = async id => {
      await page.getByRole('button', { name: 'Track', exact: true }).hover();
      await page.locator(`.track-toggle[data-track-id="${id}"]`).click();
    };
    const closeIntro = async () => {
      if (await page.locator('#getting-started').evaluate(dialog => dialog.open)) await page.locator('.getting-started-close').click();
    };
    await closeIntro();
    assert.deepEqual(await selected(), ['basic']); assert.equal(await writes(), 0);
    const fixture = JSON.parse(readFileSync(join(__dirname, 'test_cases/minimal-valid-score.json'), 'utf8'));
    const load = async title => {
      fixture.musicData.musicTitle = title;
      await page.locator('.json-load-input').setInputFiles({ name: 'tracks.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture)) });
      await page.waitForFunction(title => document.querySelector('.music-meta .title').textContent === title, title);
    };
    for (let mask = 0; mask < 8; mask++) {
      const expected = ['basic', 'optional', 'extra'].filter((_, index) => mask & (1 << index));
      for (const id of ['basic', 'optional', 'extra']) {
        if ((await selected()).includes(id) !== expected.includes(id)) await toggle(id);
      }
      assert.deepEqual(JSON.parse(await page.evaluate(key => localStorage.getItem(key), key)), expected);
      await page.reload({ waitUntil: 'networkidle' }); await closeIntro();
      assert.deepEqual(await selected(), expected); assert.equal(await writes(), 0);
      assert.equal(await page.locator('[aria-label="Play or pause"]').isDisabled(), expected.length === 0);
      await load(`Tracks ${mask}`);
      assert.deepEqual(await selected(), expected, 'file load preserves even empty tracks');
      assert.equal(await writes(), 0, 'score load must not save preferences');
    }
    // Local Load·Examples·실패 경로도 토글 저장을 유발하지 않는다.
    fixture.musicData.musicTitle = 'Local track test';
    await page.evaluate(text => localStorage.setItem('regression-code:score-json', text), JSON.stringify(fixture));
    await page.getByRole('button', { name: 'File', exact: true }).hover();
    await page.locator('.local-load-button').click();
    await page.waitForFunction(() => document.querySelector('.music-meta .title').textContent === 'Local track test');
    fixture.musicData.musicTitle = 'Example track test';
    await page.route('**/functions/v1/get-example-manifest', route => route.fulfill({ json: { version: 1, examples: [
      { id: 'track-test', title: 'Example track test', artist: 'Test', supportedTracks: ['basic'], scoreUrl: 'https://example.com/track-test.json' }
    ] } }));
    await page.route('https://example.com/track-test.json', route => route.fulfill({ json: fixture }));
    await page.getByRole('button', { name: 'File', exact: true }).hover();
    await page.locator('.examples-button').click();
    await page.locator('.example-row').click(); await page.locator('.examples-load-button').click();
    await page.waitForFunction(() => document.querySelector('.music-meta .title').textContent === 'Example track test');
    await page.locator('.json-load-input').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
    await page.waitForFunction(() => document.querySelector('.left-status-line').dataset.level === 'error');
    assert.equal(await page.locator('.music-meta .title').innerText(), 'Example track test');
    assert.deepEqual(await selected(), ['basic', 'optional', 'extra']); assert.equal(await writes(), 0);
    // 같은 origin의 다른 탭은 실시간 반영하지 않고 다음 로드에서만 복원한다.
    const second = await context.newPage(); await second.goto(url, { waitUntil: 'networkidle' });
    await toggle('basic');
    assert.equal(await second.locator('.track-toggle[aria-pressed="true"]').count(), 3);
    await second.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await second.locator('.track-toggle[aria-pressed="true"]').evaluateAll(nodes => nodes.map(node => node.dataset.trackId)), ['optional', 'extra']);
    await second.close();
    // 현재 탭의 저장 실패는 선택과 악보 교체를 되돌리지 않는다.
    await page.evaluate(key => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function(name, value) {
        if (name === key) throw new DOMException('test quota', 'QuotaExceededError');
        return setItem.call(this, name, value);
      };
    }, key);
    await toggle('extra'); await load('Write failure');
    assert.deepEqual(await selected(), ['optional']);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await selected(), ['optional', 'extra'], 'failed writes retain previous stored value');
    await context.addInitScript(key => {
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function(name) {
        if (name === key) throw new DOMException('test blocked', 'SecurityError');
        return getItem.call(this, name);
      };
    }, key);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await selected(), ['basic']);
    await toggle('extra'); assert.deepEqual(await selected(), ['basic', 'extra']);
    assert.deepEqual(errors, []);
    console.log('Track preferences browser passed: all 8 combinations, reload, empty tracks, file/local/examples/failure, no load writes, tab isolation, quota/read failures.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
