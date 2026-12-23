const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
/** 감도 UI와 실제 입력 runtime을 검사한다. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}), args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(d => d.close()));
    // 제품 입력 runtime에 실제 MediaStream을 공급한다. 작은 440Hz 음의 RMS는 약 0.0035다.
    await page.evaluate(async () => {
      const ctx = new AudioContext(), oscillator = ctx.createOscillator(), gain = ctx.createGain(), destination = ctx.createMediaStreamDestination();
      oscillator.frequency.value = 440; gain.gain.value = 0.005;
      oscillator.connect(gain).connect(destination); oscillator.start(); await ctx.resume();
      navigator.mediaDevices.getUserMedia = async () => destination.stream;
      window.__tone = { ctx, oscillator, gain };
    });
    await page.locator('.practice-mode-button').click();
    await page.waitForFunction(() => document.querySelector('.game-panel').dataset.state === 'ready');
    await page.locator('.game-sync-button').click();
    const slider = page.locator('.game-sensitivity'), reset = page.locator('.game-sensitivity-reset');
    assert.equal(await slider.inputValue(), '30');
    await page.waitForFunction(() => document.querySelector('.game-mic-state').textContent === 'quiet');
    await slider.focus(); await page.keyboard.press('End');
    await page.waitForFunction(() => document.querySelector('.game-mic-state').textContent === 'voice');
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:game-min-rms')), '0.002');
    const syncBefore = await page.locator('.practice-sync-value').textContent();
    await page.locator('.practice-sync-start-button').click();
    await reset.click();
    assert.equal(await slider.inputValue(), '30');
    await page.waitForFunction(() => document.querySelector('.game-mic-state').textContent === 'quiet');
    assert.equal(await page.locator('.practice-sync-value').textContent(), syncBefore);
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:game-min-rms')), '0.01');
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert(await slider.isVisible()); assert(await reset.isVisible());
      assert(await page.locator('.practice-sensitivity-controls').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    }
    await slider.focus(); await page.keyboard.press('Home');
    assert.equal(await page.evaluate(() => localStorage.getItem('regression-code:game-min-rms')), '0.02');
    await page.locator('.practice-sync-close-button').click();
    await page.locator('[aria-label="Play or pause"]').click();
    assert(await page.locator('.game-sync-button').isDisabled(), 'existing Settings lock retained');
    await page.locator('[aria-label="Stop"]').click();
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await slider.inputValue(), '0');
    // 저장 실패 시 UI 변경은 유지된다.
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('quota'); }; document.querySelector('.game-sync-button').click(); });
    await reset.click(); assert.equal(await slider.inputValue(), '30');
    await page.reload({ waitUntil: 'networkidle' }); assert.equal(await slider.inputValue(), '0');
    await page.evaluate(() => localStorage.setItem('regression-code:game-min-rms', 'invalid'));
    await page.reload({ waitUntil: 'networkidle' }); assert.equal(await slider.inputValue(), '30');
    assert.deepEqual(errors, []);
    console.log('Sensitivity browser passed: live low-volume input, Sync/Reset, offset preserved, keyboard, 320/768/1280px, Settings lock, reload and storage failure.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
