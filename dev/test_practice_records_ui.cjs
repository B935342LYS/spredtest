/** 실제 앱 UI·서비스·격리 IndexedDB를 연결한다. 오디오/카운트다운과 제품 상한만 시험 응답에서 제어한다. */
const assert = require('node:assert/strict');
const { readFileSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** UI 검사를 실행한다. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    const name = `spred-test-records-ui-${Date.now()}`;
    let configuredLimit = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(name => {
      window.__recordsTestName = name;
      window.__persistCalls = 0;
      navigator.storage.persisted = async () => false;
      navigator.storage.persist = async () => { window.__persistCalls++; return false; };
    }, name);
    await page.route('**/src/app/main.ts*', async route => {
      const response = await route.fetch(); let text = await response.text();
      assert.ok(text.includes('createPracticeRecordDb({'));
      text = text.replace('createPracticeRecordDb({', 'createPracticeRecordDb({ name: window.__recordsTestName,');
      if (!configuredLimit) text = text.replace('limit: PRACTICE_RECORD_LIMIT', 'limit: null');
      assert.ok(text.includes('const appSession = {'));
      text = text.replace('const appSession = {', `window.__recordsApp = {
        service: practiceRecords, db: practiceRecordDb, ui: recordsUi, getState: () => state,
        setState: next => appSession.setState(next), runtime: () => playbackRuntime, loadScoreJsonText,
        edit: applyScoreTextEdits
      }; const appSession = {`);
      await route.fulfill({ response, body: text });
    });
    await page.route('**/src/app/playback/app_playback_binding.ts*', async route => {
      const response = await route.fetch(); let text = await response.text();
      text = text.replace(/await wait\((?:1000|1e3)\)/, 'await wait(0)').replace('playCountdownBeep(count);', '')
        .replace('requestAnimationFrame(updatePlaybackScroll)', '0');
      assert.match(text, /return\s*{\s*stopPlaybackAnimation,\s*resetCompletedPractice,\s*preparePracticeEntry,?\s*};/);
      text = text.replace(/return\s*{\s*stopPlaybackAnimation,\s*resetCompletedPractice,\s*preparePracticeEntry,?\s*};/, `window.__recordsPlayback = {
        start: startPracticeCountdown, stop: stopPlaybackAnimation,
        finish: () => finishPracticePlayback(session.getState(), "targets-complete")
      }; return {stopPlaybackAnimation, resetCompletedPractice, preparePracticeEntry};`);
      await route.fulfill({ response, body: text });
    });
    const fixture = JSON.parse(readFileSync(join(__dirname, 'test_cases/minimal-valid-score.json'), 'utf8'));
    fixture.musicData.musicTitle = 'UI Chart A <b>literal</b>';
    const fixtureText = JSON.stringify(fixture);
    const boot = async () => {
      await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
      await page.waitForFunction(() => window.__recordsApp && window.__recordsPlayback);
      await page.evaluate(text => {
        document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
        window.__recordsApp.loadScoreJsonText(text, 'record UI fixture');
      }, fixtureText);
    };
    const closeResult = async () => {
      if (await page.locator('#practice-result').evaluate(dialog => dialog.open)) {
        await page.locator('.practice-result-close-button').click();
        await page.waitForFunction(() => !document.querySelector('#practice-result').open);
      }
    };
    const closeBoard = async () => {
      if (await page.locator('#practice-records').evaluate(dialog => dialog.open)) await page.locator('.records-close').click();
    };
    const status = kind => page.waitForFunction(kind => window.__recordsApp.service.getStatus().kind === kind, kind);
    const complete = async (mode = 'standard', miss = 1) => {
      await closeResult(); await closeBoard();
      await page.evaluate(async ({ mode, miss }) => {
        const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
        const app = window.__recordsApp, playback = window.__recordsPlayback, runtime = app.runtime();
        playback.stop(); runtime.controller.stop();
        runtime.backend.ensureStarted = async () => {};
        runtime.backend.scheduleEvent = () => {}; runtime.backend.stopAll = () => {}; runtime.backend.getCurrentTime = () => 0;
        const state = app.getState();
        app.setState({ ...state, practiceJudgeMode: mode, activeTrackIds: ['basic', 'optional', 'extra'], loop: { ...state.loop, enabled: false },
          gameMode: { kind: 'ready', summary: createEmptyGameScoreSummary(), pitchFrame: null } });
        document.querySelector('.seek-input').value = '0';
        await playback.start(app.getState().gameMode.summary);
        await new Promise(resolve => setTimeout(resolve, 10));
        const playing = app.getState();
        app.setState({ ...playing, gameMode: { ...playing.gameMode, summary: { ...playing.gameMode.summary, missCount: miss } } });
        if (!playback.finish()) throw new Error('actual binding completion failed');
      }, { mode, miss });
      await page.waitForFunction(() => document.querySelector('#practice-result').open);
    };
    const recordCount = () => page.evaluate(async () => (await window.__recordsApp.db.query()).count);
    const waitRows = count => page.waitForFunction(count => document.querySelectorAll('.practice-record-row').length === count, count);
    const waitLoaded = () => page.waitForFunction(() => !document.querySelector('.records-count').textContent.includes('Loading'));
    const chooseFirst = async () => {
      await page.locator('.records-group-open').first().click();
    };
    const seed = values => page.evaluate(async values => {
      const app = window.__recordsApp;
      const rows = await app.db.query();
      const source = rows.rows.find(row => row.value.recordSchemaVersion === 1 && Number.isFinite(row.value.totalScore));
      if (!source) throw new Error('missing seed source');
      const pair = await app.db.readPair(source.key);
      const { sequence, ...summary } = pair.summary.value;
      const { sequence: _sequence, ...detail } = pair.detail.value;
      return new Promise((resolve, reject) => {
        const open = indexedDB.open(window.__recordsTestName);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result, tx = db.transaction(['records', 'details'], 'readwrite'); let key;
          tx.onabort = () => { db.close(); reject(tx.error); };
          tx.oncomplete = () => { db.close(); resolve(key); };
          const request = tx.objectStore('records').add({ ...summary, runId: crypto.randomUUID(), ...values });
          request.onsuccess = () => { key = request.result; tx.objectStore('details').add({ ...detail, sequence: key }); };
        };
      });
    }, values);
    // 제품의 상한 미설정 상태는 DB 쓰기 전 실패한다. 이후 기능 검사는 시험 상한을 주입한다.
    await boot(); await complete(); await status('awaiting-choice');
    await page.locator('.practice-save-yes').click(); await status('failed');
    assert.match(await page.evaluate(() => window.__recordsApp.service.getStatus().error.message), /capacity has not been configured/);
    assert.equal(await recordCount(), 0);
    configuredLimit = true;
    await boot();
    await page.locator('.practice-records-button').click(); await waitLoaded();
    assert.match(await page.locator('.records-message').innerText(), /No saved records/);
    // 제품 상한/사전 안내의 경계만 주입하여 실제 UI 표시를 확인한다.
    for (const total of [900, 949, 950, 1000]) {
      await page.evaluate(total => {
        const service = window.__recordsApp.service;
        window.__originalCountQuery ??= service.listChart;
        service.listChart = async (...args) => ({ ...await window.__originalCountQuery(...args), count: total });
      }, total);
      await page.locator('.records-refresh').evaluate(button => button.click()); await waitLoaded();
      const text = await page.locator('.records-count').innerText();
      assert.ok(text.startsWith(`Record storage: ${total}/1000`));
      assert.equal(text.includes('Storage nearly full'), total === 950);
      assert.equal(text.includes('Storage full'), total === 1000);
    }
    await page.evaluate(() => { window.__recordsApp.service.listChart = window.__originalCountQuery; });
    await page.waitForFunction(() => window.__persistCalls === 1);
    assert.match(await page.locator('.records-count').getAttribute('title'), /may clear/);
    assert.equal(await page.locator('.records-persistence').count(), 0);
    await closeBoard(); await page.locator('.practice-records-button').click(); await waitLoaded();
    assert.equal(await page.evaluate(() => window.__persistCalls), 1);

    await complete(); await status('awaiting-choice');
    assert.equal(await page.locator('.practice-record-save').isVisible(), true);
    await page.locator('.result-records-button').click(); await waitLoaded();
    assert.equal(await page.locator('.records-return-result').isVisible(), true);
    assert.equal(await page.locator('.records-retry-button').isVisible(), false);
    await page.locator('.records-return-result').click();
    assert.equal(await page.locator('#practice-result').evaluate(dialog => dialog.open), true);
    assert.equal(await page.locator('.practice-record-save').isVisible(), true);
    assert.equal(await page.locator('.practice-save-status').innerText(), 'Automatically save results for this chart?');
    assert.equal(await page.locator('.result-difficulty').innerText(), 'Basic.1');
    assert.equal(await page.locator('.result-record-info').count(), 0);
    // Full Combo가 있는 최대 높이 배치를 검사한다. 점수/저장 데이터는 변경하지 않는다.
    await page.locator('.result-full-combo').evaluate(element => { element.hidden = false; });
    for (const [width, height] of [[1920, 1080], [1366, 768], [1024, 768], [800, 600], [390, 844], [320, 640]]) {
      await page.setViewportSize({ width, height });
      const layout = await page.locator('#practice-result').evaluate(dialog => {
        const left = dialog.querySelector('.practice-result-summary').getBoundingClientRect();
        const right = dialog.querySelector('.practice-result-visual').getBoundingClientRect();
        return { overflowX: dialog.scrollWidth > dialog.clientWidth + 1, overflowY: dialog.scrollHeight > dialog.clientHeight + 1,
          sideBySide: right.left >= left.right, stacked: right.top >= left.bottom };
      });
      assert.equal(layout.overflowX, false, `result horizontal overflow ${width}`);
      if (width >= 740) { assert.equal(layout.sideBySide, true); assert.equal(layout.overflowY, false, `result vertical overflow ${width}x${height}`); }
      else assert.equal(layout.stacked, true);
      const folder = join(__dirname, '../../.agents/tmp'); mkdirSync(folder, { recursive: true });
      await page.screenshot({ path: join(folder, `practice-result-layout-${width}.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator('.result-full-combo').evaluate(element => { element.hidden = true; });
    assert.equal(await recordCount(), 0);
    assert.equal(await page.locator('.result-title b').count(), 0, 'metadata rendered as text');
    await page.locator('.practice-save-no').click(); await status('declined');
    assert.equal(await recordCount(), 0);
    assert.equal(await page.locator('.practice-save-yes').isVisible(), false);
    await boot(); await complete(); await status('awaiting-choice');
    await page.locator('.practice-save-yes').click(); await status('saved');
    assert.equal(await recordCount(), 1);
    assert.deepEqual(await page.evaluate(async () => (await window.__recordsApp.db.query()).rows[0].value.activeTrackIds), ['basic'], 'empty enabled tracks excluded from stored performance');
    assert.deepEqual(await page.evaluate(() => window.__recordsApp.getState().activeTrackIds), ['basic', 'optional', 'extra'], 'UI enabled tracks remain unchanged');
    assert.equal(await page.locator('.practice-save-yes').isVisible(), false);
    assert.equal(await page.locator('.practice-save-no').isVisible(), false);
    assert.match(await page.locator('.practice-save-status').innerText(), /Saved. Rank 1/);
    // 새로고침으로 메모리 선택이 없어져도 같은 악보의 DB 기록을 근거로 자동 저장한다.
    await boot();
    await complete('easy'); await status('saved');
    assert.equal(await recordCount(), 2, 'same chart saves subsequent run without new consent');
    assert.equal(await page.locator('.result-timing-accuracy').isVisible(), false);
    await page.locator('.result-records-button').click(); await waitRows(2);
    assert.deepEqual(await page.locator('.records-table th').allTextContents(), ['Rank', 'Date & time', 'Mode / Tracks', 'Score', 'Pitch', 'Timing', 'Max combo', 'Actions']);
    assert.equal(await page.locator('.record-current').count(), 1);
    assert.equal(await page.locator('.record-current .record-mode').innerText(), 'Easy');
    assert.equal(await page.locator('.records-storage-meter').getAttribute('value'), '2');
    assert.match(await page.locator('.records-chart-meta').innerText(), /notes/);
    assert.equal(await page.locator('.records-chart-picker').isVisible(), false);
    await page.locator('.record-details').first().click();
    await page.waitForFunction(() => document.querySelector('#practice-result').open);
    assert.equal(await page.locator('#practice-result h2').innerText(), 'Saved Result');
    assert.equal(await page.locator('.result-records-button').isVisible(), false);
    assert.equal(await page.locator('.practice-result-close-button').innerText(), '×');
    assert.equal(await page.locator('.practice-record-save').isVisible(), false);
    await page.evaluate(() => window.__recordsApp.ui.onStatus({ kind: 'failed', runId: 'old-run' }));
    assert.equal(await page.locator('.practice-record-save').isVisible(), false, 'late status cannot attach controls to saved detail');
    await closeResult();
    assert.equal(await page.locator('.record-details').first().evaluate(button => document.activeElement === button), true);
    const otherHash = 'b'.repeat(64);
    await seed({ title: 'UI Chart B', artist: 'Previous artist', chartHash: otherHash, judgeVersion: 2 });
    await seed({ title: 'Damaged', totalScore: null });
    await seed({ title: 'Unindexed damage', chartHash: null });
    await seed({ title: 'Unsupported', recordSchemaVersion: 2, chartHash: 'd'.repeat(64) });
    await page.locator('.records-all').click(); await waitLoaded();
    assert.equal(await page.locator('.records-current-badge').count(), 1);
    assert.ok((await page.locator('.records-group-open').allTextContents()).some(text => text.includes('UI Chart B - Previous artist')));
    assert.match(await page.locator('.records-group-open').filter({ has: page.locator('.records-current-badge') }).innerText(), /UI Chart A.*testArtist/);
    assert.match(await page.locator('.records-corruption').innerText(), /2 damaged.*1 unavailable/);
    // 재조회 중/실패 뒤에는 이전 묶음을 검색하거나 오류 안내를 지울 수 없다.
    await page.locator('.records-search').fill('UI Chart B');
    await page.evaluate(() => {
      const service = window.__recordsApp.service;
      window.__restoreListAll = service.listAll;
      service.listAll = () => new Promise((_resolve, reject) => { window.__rejectListAll = reject; });
      document.querySelector('.records-refresh').click();
    });
    assert.equal(await page.locator('.records-search').isDisabled(), true);
    assert.equal(await page.locator('.records-group-open').count(), 0);
    await page.evaluate(() => {
      document.querySelector('.records-search').dispatchEvent(new Event('input'));
      window.__rejectListAll(new Error('injected list failure'));
    });
    await page.waitForFunction(() => document.querySelector('.records-message').dataset.error === 'true');
    await page.locator('.records-search').dispatchEvent('input');
    assert.equal(await page.locator('.records-search').isDisabled(), true);
    assert.equal(await page.locator('.records-search').inputValue(), 'UI Chart B');
    assert.match(await page.locator('.records-message').innerText(), /Could not read records/);
    assert.equal(await page.locator('.records-refresh').isVisible(), true);
    await page.evaluate(() => { window.__recordsApp.service.listAll = window.__restoreListAll; });
    await page.locator('.records-refresh').click(); await waitLoaded();
    assert.equal(await page.locator('.records-search').isEnabled(), true);
    assert.equal(await page.locator('.records-group-open').count(), 1);
    await page.locator('.records-search').fill('UI Chart B'); await chooseFirst(); await waitRows(1);
    await page.locator('.records-all').click();
    assert.equal(await page.locator('.records-all').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.records-search').inputValue(), 'UI Chart B');
    assert.equal(await page.locator('.records-group-open').evaluate(button => document.activeElement === button), true);
    await chooseFirst(); await waitRows(1);
    assert.equal(await page.locator('.records-all').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('.records-current').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('.records-back').count(), 0);
    assert.equal(await page.locator('.records-chart-title').innerText(), 'UI Chart B - Previous artist');
    assert.equal(await page.locator('.records-version-note').count(), 0);
    assert.equal((await page.locator('#practice-records').innerText()).includes('Scoring'), false);
    await page.locator('.record-details').click();
    await page.waitForFunction(() => document.querySelector('#practice-result').open);
    assert.equal(await page.locator('.result-title').innerText(), 'UI Chart B');
    assert.equal(await page.locator('.result-artist').innerText(), 'Previous artist');
    assert.match(await page.evaluate(() => window.__recordsApp.getState().document.score.musicData.musicTitle), /Chart A/);
    await closeResult();
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.locator('#practice-records').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1), true, `overflow ${width}`);
      const folder = join(__dirname, '../../.agents/tmp'); mkdirSync(folder, { recursive: true });
      await page.screenshot({ path: join(folder, `practice-records-${width}.png`) });
    }
    // 대상 부재/변경 후 재확인 경로에서도 선택 묶음의 재조회 실패를 덮어쓰지 않는다.
    for (const failure of ['missing', 'changed']) {
      await page.evaluate(failure => {
        const service = window.__recordsApp.service;
        const { prepareDeletion, deleteRecords, listGroup } = service;
        window.__restoreDeletionFailure = () => Object.assign(service, { prepareDeletion, deleteRecords, listGroup });
        service.listGroup = async () => { throw new Error('injected group refresh failure'); };
        if (failure === 'missing') service.prepareDeletion = async () => ({ kind: 'single', keys: [] });
        else service.deleteRecords = async () => 'changed';
      }, failure);
      await page.locator('.record-delete').click();
      if (failure === 'changed') await page.locator('.records-confirm-delete').click();
      await page.waitForFunction(() => document.querySelector('.records-message').textContent === 'Could not read records. Please retry.');
      assert.equal(await page.locator('.records-message').getAttribute('data-error'), 'true');
      assert.equal(await page.locator('.records-refresh').isVisible(), true);
      assert.equal(await recordCount(), 6);
      await page.evaluate(() => window.__restoreDeletionFailure());
      await page.locator('.records-refresh').click(); await waitRows(1);
    }
    await page.locator('.record-delete').click();
    await page.waitForFunction(() => document.querySelector('#practice-record-delete').open);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Cancel');
    await page.locator('#practice-record-delete button[value="cancel"]').click();
    assert.equal(await recordCount(), 6);
    // 삭제는 확정됐지만 목록만 실패하면 재시도는 삭제를 반복하지 않는다.
    await page.evaluate(() => {
      const service = window.__recordsApp.service;
      window.__deleteCalls = 0;
      const originalDelete = service.deleteRecords;
      window.__restoreDelete = originalDelete;
      service.deleteRecords = async (...args) => { window.__deleteCalls++; return originalDelete(...args); };
      window.__restoreListAll = service.listAll;
      service.listAll = async () => { throw new Error('injected post-delete refresh failure'); };
    });
    await page.locator('.record-delete').click(); await page.locator('.records-confirm-delete').click();
    await page.waitForFunction(() => document.querySelector('.records-message').textContent === 'Records deleted. Could not refresh the list. Retry.');
    assert.equal(await page.locator('.records-message').getAttribute('data-error'), 'true');
    assert.equal(await page.locator('.records-refresh').isVisible(), true);
    assert.equal(await recordCount(), 5);
    await page.evaluate(() => { window.__recordsApp.service.listAll = window.__restoreListAll; });
    await page.locator('.records-refresh').click(); await waitLoaded();
    assert.equal(await page.evaluate(() => window.__deleteCalls), 1);
    await page.evaluate(() => { window.__recordsApp.service.deleteRecords = window.__restoreDelete; });
    if (await page.locator('.records-list').isVisible()) await page.locator('.records-all').click();
    await page.locator('.records-search').fill('UI Chart A');
    await page.locator('.record-delete-group').click();
    await page.waitForFunction(() => document.querySelector('#practice-record-delete').open);
    await seed({ title: 'UI Chart A <b>literal</b>' });
    await page.locator('.records-confirm-delete').click();
    await page.waitForFunction(() => document.querySelector('.records-message').textContent.includes('confirm deletion again'));
    assert.match(await page.locator('.records-group-open').innerText(), /3 records/);
    await page.locator('.record-delete-group').click(); await page.locator('.records-confirm-delete').click();
    await page.waitForFunction(() => document.querySelector('.records-message').textContent === 'Records deleted.');
    assert.equal(await recordCount(), 3, 'normal group delete preserves damage and unsupported');
    await page.locator('.records-cleanup').click(); await page.locator('.records-confirm-delete').click();
    await page.waitForFunction(() => document.querySelector('.records-message').textContent === 'Records deleted.');
    assert.equal(await recordCount(), 1, 'cleanup preserves unsupported');

    // 새로고침 후 같은 DB를 읽고 저장 선택은 미확정으로 되돌린다.
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(text => {
      document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()); window.__recordsApp.loadScoreJsonText(text, 'reload');
    }, fixtureText);
    assert.equal(await page.evaluate(() => window.__recordsApp.service.getSaveChoice()), null);
    await complete(); await status('awaiting-choice');
    await page.evaluate(() => {
      const db = window.__recordsApp.db, original = db.save;
      db.save = async (...args) => { db.save = original; throw new DOMException('test quota', 'QuotaExceededError'); };
    });
    await page.locator('.practice-save-yes').click(); await status('failed');
    assert.match(await page.locator('.practice-save-status').innerText(), /storage is full/);
    await page.locator('.result-records-button').click(); await waitLoaded();
    assert.equal(await page.locator('.records-retry').isVisible(), true);
    assert.equal(await page.locator('.records-retry-status').innerText(), 'Save failed.');
    assert.equal(await page.locator('.records-retry-button').innerText(), 'Retry');
    assert.equal(await page.locator('.records-dont-save').isVisible(), false);
    await page.locator('.records-return-result').click();
    assert.equal(await page.locator('.practice-save-yes').isVisible(), false);
    await page.evaluate(() => {
      const db = window.__recordsApp.db, original = db.save;
      db.save = async () => { db.save = original; throw new Error('test failure'); };
    });
    await page.locator('.practice-save-retry').click(); await status('failed');
    await page.locator('.result-records-button').click(); await waitLoaded();
    await page.locator('.records-retry-button').click(); await status('saved'); await waitRows(1);
    assert.equal(await page.locator('.records-retry').isVisible(), false);
    // 늦은 현재 곡 응답이 새 All records 화면을 덮어쓰지 않게 한다.
    await page.evaluate(() => {
      const service = window.__recordsApp.service, original = service.listChart;
      service.listChart = async (...args) => { const value = await original(...args); await new Promise(resolve => window.__releaseList = resolve); return value; };
      window.__restoreList = () => service.listChart = original;
    });
    await page.locator('.records-current').click(); await page.waitForFunction(() => window.__releaseList);
    await page.locator('.records-all').click(); await waitLoaded();
    await page.evaluate(() => { window.__releaseList(); window.__restoreList(); });
    assert.equal(await page.locator('.records-all').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.practice-record-row').count(), 0);
    await page.locator('.records-search').fill(''); await chooseFirst(); await waitRows(1);
    // 닫힌 목록에서 시작한 상세 조회는 늦게 완료되어도 결과창을 열지 않는다.
    await page.evaluate(() => {
      const service = window.__recordsApp.service, original = service.readRecord;
      service.readRecord = async (...args) => {
        const value = await original(...args);
        await new Promise(resolve => window.__releaseDetail = resolve);
        return value;
      };
      window.__restoreDetail = () => service.readRecord = original;
    });
    await page.locator('.record-details').click(); await page.waitForFunction(() => window.__releaseDetail);
    await closeBoard();
    await page.evaluate(async () => {
      window.__releaseDetail(); window.__restoreDetail();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await page.locator('#practice-result').evaluate(dialog => dialog.open), false);
    await page.locator('.practice-records-button').click(); await waitRows(1);
    await page.evaluate(() => {
      const service = window.__recordsApp.service, original = service.readRecord;
      service.readRecord = async () => { throw new Error('test read failure'); };
      window.__restoreRead = () => service.readRecord = original;
    });
    await page.locator('.record-details').click();
    await page.waitForFunction(() => document.querySelector('.records-message').textContent.includes('Could not read this result'));
    assert.equal(await page.locator('#practice-result').evaluate(dialog => dialog.open), false);
    assert.equal(await page.locator('.practice-record-row').count(), 1);
    await page.evaluate(() => window.__restoreRead());
    await page.evaluate(() => {
      const service = window.__recordsApp.service, original = service.listChart;
      service.listChart = async () => { throw new Error('test query failure'); };
      window.__restoreQuery = () => service.listChart = original;
    });
    await page.locator('.records-current').click();
    await page.waitForFunction(() => document.querySelector('.records-message').dataset.error === 'true');
    assert.match(await page.locator('.records-message').innerText(), /All records/);
    await page.evaluate(() => window.__restoreQuery());
    await closeBoard();
    await page.locator('.practice-mode-button').click();
    await page.locator('.practice-records-button').click(); await waitLoaded();
    assert.equal(await page.locator('.records-retry').isVisible(), false, 'no retry outside Practice');
    await closeBoard();
    await page.evaluate(() => {
      const app = window.__recordsApp;
      app.service.setSaveChoice(true);
      app.edit([{ selection: { rowId: 's1-note-60', col: 0, trackId: 'basic', rowKind: 'note' }, rawText: 'Changed@p(61)' }]);
    });
    assert.equal(await page.evaluate(() => window.__recordsApp.service.getSaveChoice()), null, 'real edit resets choice');
    await boot();
    await page.locator('.practice-records-button').click(); await waitRows(1);
    await page.locator('.record-details').click();
    await page.waitForFunction(() => document.querySelector('#practice-result').open);
    assert.equal(await page.locator('#practice-result h2').innerText(), 'Saved Result');
    assert.equal(await page.locator('.result-records-button').isVisible(), false);
    assert.equal(await page.locator('.practice-result-close-button').innerText(), '×');
    assert.equal(await page.locator('.result-title').innerText(), fixture.musicData.musicTitle);
    assert.equal(await page.locator('.practice-record-save').isVisible(), false, 'saved detail survives reload');
    // Current는 현재 hash와 채점 버전이 모두 같은 묶음 하나에만 표시한다.
    await closeResult();
    await seed({ title: fixture.musicData.musicTitle, artist: fixture.musicData.musicArtist, chartHash: 'e'.repeat(64) });
    await seed({ title: fixture.musicData.musicTitle, artist: fixture.musicData.musicArtist, judgeVersion: 2 });
    await page.locator('.records-all').click(); await waitLoaded();
    await page.locator('.records-search').fill('UI Chart A');
    assert.equal(await page.locator('.records-group-open').count(), 3);
    assert.equal(await page.locator('.records-current-badge').count(), 1);
    assert.equal(await page.locator('.records-group-open').filter({ hasNot: page.locator('.records-current-badge') }).count(), 2);
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.locator('#practice-records').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1), true, `Current group overflow ${width}`);
      await page.screenshot({ path: join(__dirname, '../../.agents/tmp', `practice-records-current-${width}.png`) });
    }
    await page.locator('.records-current').click(); await waitRows(1);
    // 10행·긴 트랙명과 전체 곡 목록을 실제 DOM으로 표시하고 복귀 위치를 확인한다.
    await closeResult();
    for (let index = 0; index < 9; index++) await seed({ mode: index % 2 ? 'pro' : 'easy', activeTrackIds: ['basic', 'optional', 'extra'] });
    await page.locator('.records-refresh').evaluate(button => button.click()); await waitRows(10);
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 768 });
      assert.equal(await page.locator('#practice-records').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1), true, `10 rows overflow ${width}`);
      assert.equal(await page.locator('.records-delete-chart').count(), 0);
      assert.equal(await page.locator('.record-delete-group:visible').count(), 0);
      assert.equal(await page.locator('.record-tracks').first().innerText(), 'Basic + Optional + Extra');
      if (width === 1280) {
        const sizes = await page.locator('#practice-records').evaluate(dialog => ({
          rows: [...dialog.querySelectorAll('.practice-record-row')].map(row => row.getBoundingClientRect().height),
          height: dialog.getBoundingClientRect().height,
          tracks: [...dialog.querySelectorAll('.record-tracks')].map(track => track.getBoundingClientRect().height)
        }));
        assert.ok(sizes.rows.every(height => height <= 45), JSON.stringify(sizes));
        assert.ok(sizes.tracks.every(height => height <= 16), JSON.stringify(sizes));
        assert.ok(sizes.height <= 744, JSON.stringify(sizes));
        assert.equal(await page.locator('#practice-records').evaluate(dialog => dialog.scrollHeight <= dialog.clientHeight + 1), true, 'ten rows fit at 1280x768');
      }
      await page.screenshot({ path: join(__dirname, '../../.agents/tmp', `practice-records-ten-${width}.png`) });
    }
    for (let index = 0; index < 20; index++) await seed({ title: `Browse song ${String(index).padStart(2, '0')}`, chartHash: index.toString(16).padStart(64, 'c') });
    await page.locator('.records-all').click(); await waitLoaded();
    await page.locator('.records-search').fill('Browse song');
    assert.equal(await page.locator('.records-group-open').count(), 20);
    await page.locator('.records-group-open').last().scrollIntoViewIfNeeded();
    const scroll = await page.locator('.records-groups').evaluate(list => list.scrollTop);
    assert.ok(scroll > 0);
    await page.locator('.records-group-open').last().click(); await waitRows(1);
    await page.locator('.records-all').click();
    assert.equal(await page.locator('.records-search').inputValue(), 'Browse song');
    assert.equal(await page.locator('.records-groups').evaluate(list => list.scrollTop), scroll);
    assert.equal(await page.locator('.records-group-open').last().evaluate(button => document.activeElement === button), true);
    await page.screenshot({ path: join(__dirname, '../../.agents/tmp/practice-records-groups.png') });
    // U2: 실제 결과/리더보드 닫기와 Stop 공통 경로를 검증한다. 저장 데이터는 별도 곡으로 격리한다.
    await closeBoard();
    await page.evaluate(text => window.__recordsApp.loadScoreJsonText(text, 'review reset fixture'),
      JSON.stringify({ ...fixture, musicData: { ...fixture.musicData, musicTitle: 'Review reset chart',
        scoreDifficulty: { basic: 9, optional: 8, extra: 7 } } }));
    const armReviewStop = () => page.evaluate(() => {
      const controller = window.__recordsApp.runtime().controller;
      if (window.__reviewController !== controller) {
        const original = controller.stop.bind(controller);
        controller.stop = () => { window.__reviewStopCount++; original(); };
        window.__reviewController = controller;
      }
      window.__reviewStopCount = 0;
      document.querySelector('.seek-input').value = '1';
    });
    const reviewState = () => page.evaluate(() => ({
      stops: window.__reviewStopCount,
      game: window.__recordsApp.getState().gameMode.kind,
      playback: window.__recordsApp.runtime().controller.getState().kind,
      seek: Number(document.querySelector('.seek-input').value),
      board: document.querySelector('#practice-records').open
    }));
    const waitReady = () => page.waitForFunction(() => window.__recordsApp.getState().gameMode.kind === 'ready');

    // 미응답 결과를 닫아도 저장 질문은 살아 있고, 실제 Play 한 번으로 새 연주가 시작된다.
    await complete(); await status('awaiting-choice'); await armReviewStop();
    await closeResult(); await waitReady();
    assert.deepEqual(await reviewState(), { stops: 1, game: 'ready', playback: 'stopped', seek: 0, board: false });
    await status('awaiting-choice');
    assert.equal(await page.locator('.transport-button[aria-label="Play or pause"]').evaluate(button => document.activeElement === button), true);
    const previousRun = await page.evaluate(() => window.__recordsApp.service.getStatus().runId);
    await page.locator('.transport-button[aria-label="Play or pause"]').click();
    await page.waitForFunction(() => window.__recordsApp.getState().gameMode.kind === 'playing');
    await page.evaluate(() => document.querySelector('#practice-result').dispatchEvent(new Event('close')));
    assert.equal((await reviewState()).stops, 1, 'late close must not stop the new run');
    assert.equal(await page.evaluate(() => window.__recordsApp.service.getStatus().kind), 'idle');

    // 결과 → 목록 → 현재 결과 전환은 초기화하지 않고 마지막 Escape에서만 처리한다.
    await complete(); await status('awaiting-choice'); await armReviewStop();
    assert.notEqual(await page.evaluate(() => window.__recordsApp.service.getStatus().runId), previousRun);
    await page.locator('.result-records-button').click(); await waitLoaded();
    assert.equal((await reviewState()).stops, 0);
    await page.locator('.records-return-result').click();
    await page.waitForTimeout(30);
    assert.equal((await reviewState()).stops, 0);
    await page.keyboard.press('Escape'); await waitReady();
    assert.equal((await reviewState()).stops, 1);

    // 방금 저장한 같은 기록의 Details 닫기는 목록만 남기고 위치를 유지한다.
    await complete(); await status('awaiting-choice');
    await page.locator('.practice-save-yes').click(); await status('saved'); await armReviewStop();
    await page.locator('.result-records-button').click(); await waitRows(1);
    await page.locator('.record-details').click();
    await page.waitForFunction(() => document.querySelector('#practice-result').open);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#practice-result').open);
    assert.deepEqual(await reviewState(), { stops: 0, game: 'finished', playback: 'playing', seek: 1, board: true });
    assert.equal(await page.locator('.record-details').evaluate(button => document.activeElement === button), true);
    await page.keyboard.press('Escape'); await waitReady();
    assert.equal((await reviewState()).stops, 1);

    // 초기화 후 같은 기록을 다시 보거나 중복 close를 받아도 탐색 위치를 되돌리지 않는다.
    await page.evaluate(() => { document.querySelector('.seek-input').value = '1'; });
    await page.locator('.practice-records-button').click(); await waitRows(1);
    await page.locator('.record-details').click();
    await page.waitForFunction(() => document.querySelector('#practice-result').open);
    await closeResult(); await closeBoard();
    await page.evaluate(() => {
      document.querySelector('#practice-result').dispatchEvent(new Event('close'));
      document.querySelector('#practice-records').dispatchEvent(new Event('close'));
    });
    assert.equal((await reviewState()).stops, 1);
    assert.equal((await reviewState()).seek, 1);

    // 저장 중 닫기와 저장 실패 후 목록 재시도는 초기화와 독립적으로 같은 run을 유지한다.
    await page.evaluate(() => {
      const db = window.__recordsApp.db, original = db.save;
      db.save = async (...args) => {
        db.save = original;
        await new Promise(resolve => { window.__releaseReviewSave = resolve; });
        return original(...args);
      };
    });
    await complete(); await status('saving'); await armReviewStop();
    const savingRun = await page.evaluate(() => window.__recordsApp.service.getStatus().runId);
    await closeResult(); await waitReady(); await status('saving');
    await page.evaluate(() => window.__releaseReviewSave()); await status('saved');
    assert.equal(await page.evaluate(() => window.__recordsApp.service.getStatus().runId), savingRun);
    assert.equal((await reviewState()).stops, 1);
    await page.evaluate(() => {
      const db = window.__recordsApp.db, original = db.save;
      db.save = async () => { db.save = original; throw new Error('review save failure'); };
    });
    await complete(); await status('failed'); await armReviewStop();
    const failedRun = await page.evaluate(() => window.__recordsApp.service.getStatus().runId);
    await closeResult(); await waitReady(); await status('failed');
    await page.locator('.practice-records-button').click(); await waitLoaded();
    await page.locator('.records-retry-button').click(); await status('saved');
    assert.equal(await page.evaluate(() => window.__recordsApp.service.getStatus().runId), failedRun);
    await closeBoard();
    await page.waitForTimeout(30);
    assert.equal((await reviewState()).stops, 1);

    // 유효 판정이 없어 저장 제외된 결과도 controller가 먼저 끝난 상태에서 재연주 준비로 돌아간다.
    await complete('pro', 0); await status('excluded');
    const preservedSettings = await page.evaluate(() => {
      const app = window.__recordsApp, state = app.getState();
      app.runtime().controller.stop();
      return [state.practiceJudgeMode, state.activeTrackIds, state.gameSyncOffsetMs, state.gameDisplayOffsetMs];
    });
    await armReviewStop(); await closeResult(); await waitReady();
    assert.deepEqual(await reviewState(), { stops: 1, game: 'ready', playback: 'stopped', seek: 0, board: false });
    assert.deepEqual(await page.evaluate(() => {
      const state = window.__recordsApp.getState();
      return [state.practiceJudgeMode, state.activeTrackIds, state.gameSyncOffsetMs, state.gameDisplayOffsetMs];
    }), preservedSettings);
    await status('excluded');

    // 모드 종료/악보 변경은 열람 초기화 대기를 취소한다. finished 상태가 남아 있어도 부활하지 않는다.
    for (const boundary of ['leave', 'chart']) {
      await complete(); await status('saved'); await armReviewStop();
      await page.evaluate(boundary => {
        const app = window.__recordsApp;
        if (boundary === 'leave') app.service.leavePractice();
        else { app.service.chartChanged(); app.ui.chartChanged(); }
        document.querySelector('#practice-result').close();
      }, boundary);
      await page.waitForTimeout(30);
      assert.equal((await reviewState()).stops, 0, `${boundary} must invalidate review reset`);
    }
    assert.deepEqual(errors, []);
    await page.evaluate(async name => {
      window.__recordsApp.db.close();
      await new Promise((resolve, reject) => { const request = indexedDB.deleteDatabase(name); request.onsuccess = resolve; request.onerror = () => reject(request.error); });
    }, name);
    console.log('Practice records UI passed: consent, reuse, saved details, query generations, retry, deletion confirmation, corrupt cleanup, persistence, reload, edits, 320/768/1280px, completion review reset/replay/lifetime.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
