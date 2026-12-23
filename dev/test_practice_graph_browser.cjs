/** 실제 앱 binding과 결과창을 합성 판정 입력으로 검사한다. 마이크 실연은 별도다. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** 브라우저 검사 실행. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, hasTouch: true });
    await require('./practice_graph_canvas_browser.cjs').instrumentPracticeCanvas(page);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('dialog', dialog => dialog.accept());
    await page.route('**/src/app/game/graph/calculate/practice_graph_trend.ts*', async route => {
      const response = await route.fetch();
      const text = await response.text();
      assert.match(text, /function selectTrendPoints\(data, series\) \{/);
      await route.fulfill({ response, body: text.replace('function selectTrendPoints(data, series) {',
        'function selectTrendPoints(data, series) { window.__trendSelections = (window.__trendSelections || 0) + 1;') });
    });
    await page.route('**/src/app/game/graph/calculate/practice_graph_calculate.ts*', async route => {
      const response = await route.fetch();
      const text = await response.text();
      assert.match(text, /function calculatePracticeGraph\(record\) \{/);
      await route.fulfill({ response, body: text.replace('function calculatePracticeGraph(record) {',
        'function calculatePracticeGraph(record) { window.__graphCalculations = (window.__graphCalculations || 0) + 1;') });
    });
    await page.route('**/src/app/game/graph/practice_graph_session.ts*', async route => {
      const response = await route.fetch();
      const text = await response.text();
      assert.match(text, /const recorder = createPracticeGraphRecorder/);
      await route.fulfill({ response, body: text.replace('const recorder = createPracticeGraphRecorder',
        'if (window.__failGraphInitialization) throw new Error("injected graph initialization failure"); const recorder = createPracticeGraphRecorder') });
    });
    // 테스트 응답에만 probe를 삽입한다. 카운트다운 대기/실제 오디오 재생만 생략한다.
    await page.route('**/src/app/main.ts*', async route => {
      const response = await route.fetch();
      let text = await response.text();
      assert.ok(text.includes('openPracticeResultDialog(dom, completion.result);'));
      text = text.replace('openPracticeResultDialog(dom, completion.result);', 'window.__completions = [...(window.__completions || []), completion]; window.__practiceResult = completion.result; window.__graphResult = completion.result.graph.kind === "data" ? completion.result.graph.data : null; openPracticeResultDialog(dom, completion.result);');
      assert.ok(text.includes('const appSession = {'));
      await route.fulfill({ response, body: text.replace('const appSession = {',
        'window.__graphApp = {getState: () => state, setState: next => state = next, getRuntime: () => playbackRuntime, loadScoreJsonText}; const appSession = {') });
    });
    await page.route('**/src/app/playback/app_playback_binding.ts*', async route => {
      const response = await route.fetch();
      let text = await response.text();
      assert.match(text, /togglePlayback\(\);\s*};\s*const updateMasterVolumeFromInput/);
      // 이 suite는 오디오를 생략하고 확정 시작 이후의 그래프 경로만 검사한다.
      text = text.replace(/togglePlayback\(\);\s*};\s*const updateMasterVolumeFromInput/, 'practicePlaybackStarted = session.practiceRecords.confirmStart(practiceRun, practiceStartSeconds); }; const updateMasterVolumeFromInput');
      text = text.replace(/await wait\((?:1000|1e3)\)/, 'await wait(0)');
      assert.match(text, /return\s*{\s*stopPlaybackAnimation,\s*resetCompletedPractice,\s*preparePracticeEntry,?\s*};/);
      text = text.replace(/return\s*{\s*stopPlaybackAnimation,\s*resetCompletedPractice,\s*preparePracticeEntry,?\s*};/, `window.__graphPlayback = {
        start: startPracticeCountdown, score: updatePracticeScoring, timing: updatePracticeTimingInput,
        finish: (state = session.getState()) => finishPracticePlayback(state, "targets-complete"), stop: stopPlaybackAnimation,
        natural: () => finishPracticeAfterNaturalPlaybackEnd(session.getState(), session.getPlaybackRuntime()),
        hasSession: () => practiceGraph !== null,
        startConditions: () => practiceStart,
        syncGenerations: () => [syncPauseGeneration, countdownGeneration]
      }; return {stopPlaybackAnimation, resetCompletedPractice, preparePracticeEntry};`);
      await route.fulfill({ response, body: text });
    });
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__graphPlayback && window.__graphApp);
    const fixture = readFileSync(join(__dirname, 'test_cases/minimal-valid-score.json'), 'utf8');
    await page.evaluate(text => {
      document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
      window.__graphApp.loadScoreJsonText(text, 'graph test');
    }, fixture);
    // Sync 잠금은 실제 binding의 capture·창 진입·값 저장 경로를 모두 검사한다.
    await page.evaluate(async () => {
      const { syncGameModeUi } = await import('/src/app/game/game_ui.ts');
      const { collectAppDom } = await import('/src/app/app_dom.ts');
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const app = window.__graphApp, original = app.getState();
      const dom = collectAppDom();
      const button = document.querySelector('.game-sync-button');
      const dialog = document.querySelector('#practice-sync');
      const controls = [...document.querySelectorAll('.practice-sync-controls button')];
      const runtime = app.getRuntime(), oldPause = runtime.controller.pause;
      let pauses = 0;
      runtime.controller.pause = () => { pauses++; };
      try {
        for (const kind of ['preparing', 'countdown', 'playing', 'paused', 'finished', 'error', 'busy', 'outputError']) {
          const state = { ...original, gameMode: { kind: kind === 'busy' || kind === 'outputError' ? 'ready' : kind,
            summary: createEmptyGameScoreSummary(), pitchFrame: null, count: 2, message: 'test' },
            busy: kind === 'busy' ? { kind: 'test' } : { kind: 'idle' },
            outputSyncError: kind === 'outputError' ? 'test' : undefined };
          app.setState(state); syncGameModeUi(dom, state);
          if (!button.disabled) throw new Error(`Sync unlocked: ${kind}`);
          const storage = JSON.stringify({ ...localStorage });
          const generations = JSON.stringify(window.__graphPlayback.syncGenerations());
          button.click();
          button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          for (const control of controls) control.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          if (dialog.open || app.getState() !== state || pauses || storage !== JSON.stringify({ ...localStorage }) ||
              generations !== JSON.stringify(window.__graphPlayback.syncGenerations())) throw new Error(`Sync side effect: ${kind}`);
        }
        for (const kind of ['off', 'ready']) {
          app.setState({ ...original, busy: { kind: 'idle' }, outputSyncError: undefined,
            gameMode: { kind, summary: createEmptyGameScoreSummary(), pitchFrame: null }, gameSyncOffsetMs: 0, gameDisplayOffsetMs: 0 });
          syncGameModeUi(dom, app.getState());
          if (button.disabled) throw new Error(`Sync incorrectly locked: ${kind}`);
          button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          if (!dialog.open) throw new Error('Sync dialog did not open');
          for (const [prefix, field, reset] of [['sync', 'gameSyncOffsetMs', 90], ['display', 'gameDisplayOffsetMs', 0]]) {
            for (const [suffix, delta] of [['plus', 10], ['minus', -10], ['fine-plus', 1], ['fine-minus', -1]]) {
              const before = app.getState()[field];
              document.querySelector(`.practice-${prefix}-${suffix}-button`).click();
              if (app.getState()[field] !== before + delta) throw new Error(`Sync update failed: ${field}`);
              const key = prefix === 'sync' ? 'regression-code:game-sync-offset-ms' : 'regression-code:game-display-offset-ms';
              if (Number(localStorage.getItem(key)) !== before + delta) throw new Error(`Sync storage failed: ${field}`);
            }
            document.querySelector(`.practice-${prefix}-reset-button`).click();
            if (app.getState()[field] !== reset) throw new Error('Sync reset failed');
          }
          dialog.close();
        }
      } finally { runtime.controller.pause = oldPause; app.setState(original); syncGameModeUi(dom, original); }
    });
    // 실제 시작 초기화 → 입력 이력 → 판정 → 결과창 경로. 2회 입력 무효와 pause를 포함한다.
    const summary = await page.evaluate(async () => {
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const app = window.__graphApp, playback = window.__graphPlayback;
      const state = app.getState(), mapper = app.getRuntime().timeMapper;
      const source = state.analysis.trackResults.flatMap(track => track.events).find(event => event.eventKind === 'note');
      if (!source) throw new Error('fixture has no note');
      const note = { ...source, eventId: 'graph-note', trackId: 'basic', effects: [], glissAnchors: [], sound: { midi: 69, centOffset: 0 },
        time: { startTick: mapper.secondsToTick(0), endTick: mapper.secondsToTick(3) } };
      const end = mapper.secondsToTick(3);
      app.setState({ ...state, activeTrackIds: ['basic'], gameSyncOffsetMs: 0, practiceJudgeMode: 'standard',
        loop: { ...state.loop, enabled: true, startTick: 0, endTick: end.numerator / end.denominator },
        analysis: { ...state.analysis, trackResults: state.analysis.trackResults.map(track => ({ ...track, events: track.trackId === 'basic' ? [note] : [] })) },
        gameMode: { kind: 'ready', summary: createEmptyGameScoreSummary(), pitchFrame: null } });
      await playback.start(app.getState().gameMode.summary);
      if (!playback.hasSession()) throw new Error('no graph session');
      const startConditions = playback.startConditions();
      if (!startConditions) throw new Error('missing start conditions');
      for (let i = 0; i < 26; i += 1) {
        const at = i * 0.11;
        const frame = i === 5 || i === 6 ? null : { capturedAtMs: i * 110, rawFrequencyHz: 440, frequencyHz: 440,
          midi: 69, centOffset: 0, clarity: 1, rms: 0.1, isVoiced: true, rejectReason: null };
        const current = app.getState();
        app.setState({ ...current, gameMode: { ...current.gameMode, kind: 'playing', pitchFrame: frame } });
        playback.timing(at); playback.score(at);
        if (i === 10) {
          playback.stop(false);
          if (!playback.hasSession()) throw new Error('pause discarded graph');
          if (playback.startConditions() !== startConditions) throw new Error('pause replaced snapshot');
          const paused = { ...app.getState(), gameMode: { ...app.getState().gameMode, kind: 'paused' } };
          app.setState(paused);
          const generations = JSON.stringify(playback.syncGenerations());
          const storage = JSON.stringify({ ...localStorage });
          document.querySelector('.game-sync-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
          for (let n = 0; n < 20; n++) document.querySelector('.practice-sync-plus-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
          playback.score(at + .01);
          if (app.getState() !== paused || app.getState().gameSyncOffsetMs !== 0 || !playback.hasSession() ||
              storage !== JSON.stringify({ ...localStorage }) || generations !== JSON.stringify(playback.syncGenerations())) throw new Error('paused Sync changed collection');
        }
      }
      const result = { ...app.getState().gameMode.summary };
      if (window.__graphCalculations) throw new Error('calculation during recording');
      const originalDocument = app.getState().document;
      app.setState({ ...app.getState(), document: { ...originalDocument, score: { ...originalDocument.score,
        musicData: { ...originalDocument.score.musicData, musicTitle: 'Changed after start' } } } });
      const stalePlaying = app.getState();
      playback.finish();
      if (window.__graphCalculations !== 1 || window.__graphResult.graphFormatVersion !== 4) throw new Error('normal completion must calculate once');
      if (window.__practiceResult.title !== (startConditions.title.trim() || 'unknown')) throw new Error('result read current title');
      if (playback.startConditions() !== null) throw new Error('completed snapshot retained');
      const completed = window.__graphResult;
      playback.finish(stalePlaying);
      if (window.__graphCalculations !== 1 || window.__graphResult !== completed) throw new Error('duplicate completion recalculated');
      if (playback.hasSession()) throw new Error('finished session retained');
      return result;
    });
    assert.ok(summary.perfectCount > 0);
    await require('./practice_result_browser.cjs').testPracticeResult(page);
    await require('./practice_graph_canvas_browser.cjs').testPracticeCanvas(page);
    await page.evaluate(async () => {
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const app = window.__graphApp, playback = window.__graphPlayback;
      document.querySelector('#practice-result').close();
      app.setState({ ...app.getState(), gameMode: { kind: 'ready', summary: createEmptyGameScoreSummary(), pitchFrame: null } });
      await playback.start(app.getState().gameMode.summary);
      if (!playback.hasSession()) throw new Error('restart did not create graph');
      const calculations = window.__graphCalculations;
      playback.score(.1);
      document.querySelector('.transport-button[aria-label="Stop"]').click();
      if (app.getState().gameMode.kind !== 'ready' || playback.hasSession()) throw new Error('Stop did not reset');
      if (window.__graphCalculations !== calculations) throw new Error('Stop calculated graph');
      const before = app.getState().gameSyncOffsetMs;
      document.querySelector('.practice-sync-fine-plus-button').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      if (app.getState().gameSyncOffsetMs !== before + 1) throw new Error('Sync did not unlock after Stop');
    });
    assert.equal(await page.evaluate(() => window.__graphPlayback.hasSession()), false);
    // 자연 종료와 구간 끝의 실제 분기를 각각 통과하며 중복 완료는 새 결과를 만들지 않는다.
    await page.evaluate(async () => {
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const app = window.__graphApp, playback = window.__graphPlayback;
      for (const ranged of [false, true]) {
        document.querySelector('#practice-result').close();
        app.setState({ ...app.getState(), gameSyncOffsetMs: 0, gameDisplayOffsetMs: 0,
          loop: { ...app.getState().loop, enabled: ranged, startTick: 1, endTick: 2 },
          gameMode: { kind: 'ready', summary: createEmptyGameScoreSummary(), pitchFrame: null } });
        await playback.start(app.getState().gameMode.summary);
        const runtime = app.getRuntime(), before = window.__graphCalculations;
        const start = ranged ? runtime.timeMapper.tickToSeconds({ numerator: 1, denominator: 1 }) : 0;
        const end = ranged ? runtime.timeMapper.tickToSeconds({ numerator: 2, denominator: 1 }) : runtime.timeMapper.getDurationSeconds();
        playback.score(start);
        const stale = app.getState();
        if (ranged) playback.score(end);
        else {
          const original = runtime.controller.getCurrentScoreSeconds;
          runtime.controller.getCurrentScoreSeconds = () => end;
          try { playback.natural(); playback.natural(); }
          finally { runtime.controller.getCurrentScoreSeconds = original; }
        }
        if (window.__completions.at(-1).reason !== (ranged ? 'range-end' : 'playback-end')) throw new Error('actual completion reason');
        playback.finish(stale);
        if (window.__graphCalculations !== before + 1 || playback.hasSession()) throw new Error('completion count mismatch');
        if (window.__graphResult.rangeStartMs !== start * 1000 || window.__graphResult.rangeEndMs !== end * 1000) throw new Error('completion range mismatch');
      }
    });
    // 그래프 초기화 실패에도 새 시작 스냅샷과 점수 결과가 남는다.
    const priorErrors = errors.length;
    await page.evaluate(async () => {
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const app = window.__graphApp, playback = window.__graphPlayback;
      let previous = null;
      for (const fail of [false, true]) {
        document.querySelector('#practice-result').close();
        app.setState({ ...app.getState(), practiceJudgeMode: 'pro',
          gameMode: { kind: 'ready', summary: { ...createEmptyGameScoreSummary(), score: 100.4 }, pitchFrame: null } });
        window.__failGraphInitialization = fail;
        try { await playback.start(app.getState().gameMode.summary); }
        finally { window.__failGraphInitialization = false; }
        const snapshot = playback.startConditions();
        if (!snapshot || snapshot === previous || (previous && snapshot.activeTrackIds === previous.activeTrackIds)) throw new Error('new run reused snapshot');
        previous = snapshot;
        const calculations = window.__graphCalculations;
        playback.finish();
        if (window.__practiceResult.totalScore !== 151 || window.__practiceResult.mode !== 'pro') throw new Error('failure lost result');
        if (fail && (window.__practiceResult.graph.kind !== 'error' || window.__graphCalculations !== calculations)) throw new Error('failed initialization calculated graph');
      }
    });
    const injectedErrors = errors.splice(priorErrors);
    assert.equal(injectedErrors.length, 1);
    assert.match(injectedErrors[0], /Practice graph initialization failed/);
    assert.deepEqual(errors, []);
    console.log('Practice graph browser: Canvas Trend/scatter, judgment lines, overflow, fixed height, DPR, lifecycle, current format, Sync locks, pause/resume/reset, pointer/touch/keyboard, 320/768/1280px passed.');
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
