/** 실제 포인터 입력과 JSON 다운로드를 통해 Hold 및 Undo/Redo를 검사한다. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** 브라우저 통합 검사를 실행한다. 인수 없음. 반환값: 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5198/', { waitUntil: 'networkidle' });
    await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()));
    const score = JSON.parse(fs.readFileSync('src/assets/templates/default-score.json', 'utf8'));
    const rowId = 's1-note-69';
    const rows = score.layout.rowDefinitions;
    const gap = rows.find(row => row.type === 'gap');
    assert(gap, 'fixture needs a gap row');
    score.layout.rowDefinitions = [rows.find(row => row.rowId === rowId), gap,
      ...rows.filter(row => row.rowId !== rowId && row.rowId !== gap.rowId)];
    for (const track of score.tracks) track.cells = [];
    score.tracks[0].cells = [
      { rowId, col: 1, rawText: 'start' }, { rowId, col: 2, rawText: 'other' },
      { rowId, col: 4, rawText: '~' }, { rowId, col: 5, rawText: '-' },
    ];
    await page.locator('.json-load-input').setInputFiles({ name: 'hold.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(score)) });
    await page.waitForFunction(() => !document.querySelector('#edit-mode-toggle').disabled);
    await page.locator('label[for="edit-mode-toggle"]').click();
    const start = page.locator('#hold-range-start');
    await start.waitFor();
    assert.equal(await start.isEnabled(), true);
    assert.equal(await start.locator('svg circle').count(), 2);
    assert.equal(await start.getAttribute('aria-label'), 'Add Hold between two points');
    assert.equal(await page.locator('#hold-range-end, .hold-range-label').count(), 0);
    const heights = await page.evaluate(() => {
      const button = document.querySelector('#hold-range-start');
      const card = button.closest('.edit-card');
      const height = card.getBoundingClientRect().height;
      const panel = document.querySelector('.edit-panel').getBoundingClientRect().height;
      button.style.display = 'none';
      const withoutButton = document.querySelector('.edit-panel').getBoundingClientRect().height;
      button.style.display = '';
      return { height, panel, withoutButton };
    });
    assert(heights.panel <= heights.withoutButton + 1, 'Hold button must not increase edit panel height at 1920x1080');
    console.log('Hold layout:', heights);
    await start.click(); await start.click();
    assert.equal(await start.getAttribute('aria-pressed'), 'false', 'second button click cancels');

    /** Start an independent test gesture after canceling any previous picker. */
    async function enableRange() {
      await page.keyboard.press('Escape');
      await start.click();
    }
    let cellWidth;
    /** 실제 셀의 중앙을 클릭한다. 인수: 열, 버튼, 행 위치. 반환값: 완료 Promise. */
    async function cell(col, button = 'left', offsetY = 3) {
      const box = await page.locator('.score-canvas-stage').boundingBox();
      await page.mouse.click(box.x + (col + 0.5) * (cellWidth ?? box.width / score.globalLines.columnCount), box.y + offsetY, { button });
    }
    /** 현재 악보를 다운로드하여 원문 셀을 읽는다. 인수 없음. 반환값: ScoreFile. */
    async function exported() {
      const download = page.waitForEvent('download');
      await page.locator('.menu-trigger').filter({ hasText: /^File$/ }).click();
      await page.locator('.json-download-button').click();
      const stream = await (await download).createReadStream();
      const chunks = []; for await (const chunk of stream) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }
    /** 지정 행의 원문 셀을 읽는다. 인수: score, 열. 반환값: 문자열 또는 undefined. */
    function raw(document, col) { return document.tracks[0].cells.find(cell => cell.rowId === rowId && cell.col === col)?.rawText; }

    await enableRange(); await cell(1);
    const anchorBox = await page.locator('.hold-range-anchor').boundingBox();
    cellWidth = await page.locator('.hold-range-anchor').evaluate(element => parseFloat(element.style.width));
    const stageBox = await page.locator('.score-canvas-stage').boundingBox();
    const gapY = anchorBox.y - stageBox.y + anchorBox.height + 1;
    await page.keyboard.press('Escape');
    // 첫 note 바로 아래의 gap에서 양 끝을 지정해 기본 편집과 같은 보정을 확인한다.
    await enableRange(); await cell(1, 'left', gapY);
    assert.equal(await start.getAttribute('data-phase'), 'end', JSON.stringify({ gapY, anchorBox, status: await page.locator('.left-status-line').textContent() }));
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), true);
    // 두 번째 점은 다른 행에 찍어도 첫 점의 행을 유지한다. 같은 열은 확정하지 않는다.
    await cell(1, 'left', 90);
    assert.equal(await start.getAttribute('data-phase'), 'end');
    await cell(3, 'left', 90);
    assert.equal(await start.getAttribute('aria-pressed'), 'true');
    assert.equal(await start.getAttribute('data-phase'), 'start');
    // 버튼 재클릭 없이 두 번째 구간을 만들고, 무변경 재입력은 Undo를 늘리지 않는다.
    await cell(8); await cell(6, 'left', 90);
    assert.equal(await start.getAttribute('data-phase'), 'start');
    await cell(8); await cell(6, 'left', 90);
    assert.equal(await start.getAttribute('data-phase'), 'start');
    let current = await exported();
    assert.equal(raw(current, 1), 'start'); assert.equal(raw(current, 2), '-'); assert.equal(raw(current, 3), '-');
    assert.equal(raw(current, 4), '~'); assert.equal(raw(current, 5), '-');
    assert.equal(raw(current, 6), 'A4'); assert.equal(raw(current, 8), '-');
    await page.locator('.undo-button').click();
    current = await exported();
    assert.equal(raw(current, 6), undefined); assert.equal(raw(current, 3), '-');
    await page.locator('.undo-button').click();
    current = await exported();
    assert.equal(raw(current, 2), 'other'); assert.equal(raw(current, 3), undefined);
    await page.locator('.redo-button').click();
    assert.equal(raw(await exported(), 3), '-');
    // 오른쪽 먼저 지정해도 같은 구간과 같은 머리를 만들고 한 번에 되돌린다.
    await page.locator('.undo-button').click();
    await enableRange(); await cell(3, 'left', gapY); await cell(1, 'left', 90);
    current = await exported();
    assert.equal(raw(current, 1), 'start'); assert.equal(raw(current, 2), '-'); assert.equal(raw(current, 3), '-');
    assert.equal(raw(current, 4), '~');
    await enableRange(); await cell(8); await cell(6);
    current = await exported();
    assert.equal(raw(current, 6), 'A4', JSON.stringify({ cells: current.tracks[0].cells, status: await page.locator('.left-status-line').textContent(), count: current.globalLines.columnCount })); assert.equal(raw(current, 7), '-'); assert.equal(raw(current, 8), '-');
    assert.equal(raw(current, 5), '-'); assert.equal(raw(current, 9), undefined);
    await page.locator('.undo-button').click();
    current = await exported();
    assert.equal(raw(current, 6), undefined); assert.equal(raw(current, 8), undefined);
    await enableRange(); await cell(1); await page.keyboard.press('Escape');
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), false);
    await enableRange(); await cell(1); await cell(2, 'right');
    assert.equal(raw(await exported(), 2), '-', 'right-click cancellation must not delete');
    await enableRange();
    await page.locator('[data-hold-token="-"]').click();
    assert.equal(await start.getAttribute('data-phase'), 'start', 'token selection keeps first-point mode');
    await cell(1);
    await page.locator('[data-hold-token="~"]').click();
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), true, 'token change keeps anchor');
    assert.equal(await start.getAttribute('data-phase'), 'end');
    await cell(3);
    assert.equal(raw(await exported(), 2), '~');
    await enableRange(); await cell(1);
    await page.locator('[data-hold-token="~"]').click();
    assert.equal(await start.getAttribute('data-phase'), 'end', 'deselecting token keeps anchor');
    await cell(3);
    assert.equal(raw(await exported(), 2), '-', 'no token selection defaults to plain Hold');
    await enableRange(); await cell(1);
    const originalMode = await page.locator('.default-mode-select').inputValue();
    await page.locator('.default-mode-select').selectOption('eraser');
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), false, 'other tool changes still cancel');
    await page.locator('.default-mode-select').selectOption(originalMode);
    await enableRange(); await cell(1);
    await page.locator(".transport-button[aria-label='Play or pause']").click();
    assert.equal(await start.isDisabled(), true, 'playback locks Hold');
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), false);
    await page.locator(".transport-button[aria-label='Play or pause']").click();
    await enableRange(); await cell(1);
    await page.locator('.json-load-input').setInputFiles({ name: 'hold-reload.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(score)) });
    await page.waitForFunction(() => !document.querySelector('#edit-mode-toggle').disabled);
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), false, 'document replacement cancels');
    if (!(await page.locator('#edit-mode-toggle').isChecked())) await page.locator('label[for="edit-mode-toggle"]').click();
    score.tracks[0].cells = [
      { rowId, col: 1, rawText: '//comment' },
      { rowId, col: 2, rawText: '/3(A4@n(69)||)' },
      { rowId, col: 3, rawText: 'A4@g(a,S)' },
      { rowId, col: 4, rawText: '/&' },
      { rowId, col: 5, rawText: 'A4@g(a,E)' },
    ];
    await page.locator('.json-load-input').setInputFiles({ name: 'hold-special.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(score)) });
    await page.waitForFunction(() => !document.querySelector('#edit-mode-toggle').disabled);
    if (!(await page.locator('#edit-mode-toggle').isChecked())) await page.locator('label[for="edit-mode-toggle"]').click();
    await enableRange(); await cell(3); await cell(1);
    current = await exported();
    assert.equal(raw(current, 1), 'A4');
    assert(['-', '~'].includes(raw(current, 2))); assert.equal(raw(current, 3), raw(current, 2));
    assert.equal(raw(current, 4), '/&'); assert.equal(raw(current, 5), 'A4@g(a,E)');
    await page.locator('.undo-button').click();
    current = await exported();
    assert.equal(raw(current, 1), '//comment'); assert.equal(raw(current, 2), '/3(A4@n(69)||)');
    assert.equal(raw(current, 3), 'A4@g(a,S)');
    // 활성 Gliss/Trem을 지우고 Pitch만 첫 행 기준으로 머리에 적용한다.
    await page.locator('[data-gliss-kind="S"]').click();
    await page.locator('[data-trem-division="2"]').click();
    await page.locator('.absolute-pitch-select').selectOption('72');
    await page.locator('.micro-pitch-input').fill('12.5');
    await page.locator('.micro-pitch-input').dispatchEvent('input');
    await enableRange();
    assert.equal(await page.locator('[data-gliss-kind][aria-pressed="true"], [data-trem-division][aria-pressed="true"]').count(), 0);
    await cell(8);
    await page.locator('.absolute-pitch-select').selectOption('74');
    assert.equal(await start.getAttribute('data-phase'), 'end', 'Pitch changes keep the anchor');
    await cell(6, 'left', 90);
    current = await exported();
    assert.equal(raw(current, 6), 'D5+@p(74)@m(12.5)');
    assert.equal(raw(current, 7), '-@p(74)@m(12.5)'); assert.equal(raw(current, 8), '-@p(74)@m(12.5)');
    await page.locator('.undo-button').click();
    await page.locator('.absolute-pitch-select').selectOption('autoHarmonic2Octave');
    await page.locator('.micro-pitch-input').fill('0');
    await page.locator('.micro-pitch-input').dispatchEvent('input');
    await enableRange(); await cell(8); await cell(6, 'left', 90);
    current = await exported();
    assert.equal(raw(current, 6), 'A6@p(93)', 'AUTO harmonic uses the first point row');
    assert.equal(raw(current, 7), '-@p(93)'); assert.equal(raw(current, 8), '-@p(93)');
    await page.locator('.undo-button').click();
    await enableRange(); await cell(1);
    await page.locator('label[for="edit-mode-toggle"]').click();
    assert.equal(await start.isDisabled(), true);
    assert.equal(await page.locator('.hold-range-anchor').isVisible(), false);
    assert.deepEqual(errors, []);
    console.log('Hold browser: overwrite, outside tail, single undo/redo, Esc/right-click/tool/view/playback/document cancellation passed.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
