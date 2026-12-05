/** 실제 Chromium에서 Settings 저장과 파동의 표시·수명 경계를 검사한다. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/**
 * 실행 중인 Vite 앱에서 UI와 표시 모듈을 검증한다. 마이크 실연 검사는 포함하지 않는다.
 * - 인수 : 없음 (TEST_URL, PLAYWRIGHT_MODULE, CHROME_PATH 환경변수 사용 가능)
 * - 반환값 : 없음. 실패 시 비정상 종료
 */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5194/', { waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
    // 실제 앱 binding으로 키보드 선택·즉시 저장·닫기/재방문을 확인한다.
    await page.evaluate(() => document.querySelector('.game-sync-button').click());
    assert.equal(await page.locator('#practice-settings-title').textContent(), 'Settings');
    assert.equal(await page.locator('.practice-sync-apply-button, .game-sync-value').count(), 0);
    const slider = page.locator('.game-hit-effect-mode');
    await slider.focus();
    await page.keyboard.press('End');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'glow');
    await page.keyboard.press('Home');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'off');
    await page.keyboard.press('ArrowRight');
    assert.equal(await slider.getAttribute('aria-valuetext'), 'simple');
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:game-hit-effect-mode')), 'simple');
    await page.locator('.practice-display-fine-plus-button').click();
    await page.locator('.practice-sync-fine-plus-button').click();
    const offsets = await page.evaluate(() => [localStorage.getItem('regression-code:game-display-offset-ms'), localStorage.getItem('regression-code:game-sync-offset-ms')]);
    assert.deepEqual(offsets, ['1', '91']);
    await page.keyboard.press('Escape');
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await slider.getAttribute('aria-valuetext'), 'simple');
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
    await page.evaluate(() => document.querySelector('.game-sync-button').click());
    assert.equal(await page.locator('.practice-display-value').textContent(), '+1 ms');
    assert.equal(await page.locator('.practice-sync-value').textContent(), '+91 ms');

    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => {
        const dialog = document.querySelector('#practice-sync');
        const input = document.querySelector('.game-hit-effect-mode').getBoundingClientRect();
        return dialog.scrollWidth <= dialog.clientWidth + 1 && input.width >= 150 && input.right <= innerWidth;
      }), true, `Settings overflow at ${width}`);
    }
    await page.setViewportSize({ width: 390, height: 900 });
    if (process.env.SCREENSHOT_PATH) await page.screenshot({ path: process.env.SCREENSHOT_PATH });
    if (process.env.SETTINGS_MANUAL_IMAGE) {
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.locator('#practice-sync').screenshot({ path: process.env.SETTINGS_MANUAL_IMAGE });
    }
    // 저장 실패 이후 악보 교체도 현재 페이지 선택을 보존해야 한다.
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('storage blocked'); }; });
    await slider.focus();
    await page.keyboard.press('Home');
    await page.locator('.practice-sync-close-button').click();
    const template = readFileSync(join(__dirname, '../src/assets/templates/default-score.json'), 'utf8');
    await page.locator('.json-load-input').setInputFiles({ name: 'effect-test.json', mimeType: 'application/json', buffer: Buffer.from(template) });
    await page.waitForFunction(() => document.querySelector('.game-hit-effect-mode').getAttribute('aria-valuetext') === 'off');
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:game-hit-effect-mode')), 'simple');

    await page.setViewportSize({ width: 1280, height: 900 });
    const checks = await require('./test_game_hit_canvas_browser.cjs').runCanvasChecks(page);
    assert.deepEqual(errors, []);
    console.log(`Settings persistence/keyboard/4 viewport checks and ${checks} effect checks passed. No microphone/performance claims.`);
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
