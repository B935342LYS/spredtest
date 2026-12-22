/** 실제 binding/controller의 비동기 시작·취소·재개를 검사한다. 소리와 RAF 판정만 생략한다. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** 브라우저 검사를 실행한다. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    await page.route('**/src/app/main.ts*', async route => {
      const response = await route.fetch();
      let text = await response.text();
      assert.ok(text.includes('openPracticeResultDialog(dom, completion.result);'));
      text = text.replace('openPracticeResultDialog(dom, completion.result);', 'window.__completions = [...(window.__completions || []), completion]; window.__practiceResult = completion.result; window.__graphResult = completion.result.graph.kind === "data" ? completion.result.graph.data : null; openPracticeResultDialog(dom, completion.result);');
      assert.ok(text.includes('const appSession = {'));
      await route.fulfill({ response, body: text.replace('const appSession = {',
        'window.__startApp = {getState: () => state, setState: next => state = next, getRuntime: () => playbackRuntime, loadScoreJsonText}; const appSession = {') });
    });
    await page.route('**/src/app/playback/app_playback_binding.ts*', async route => {
      const response = await route.fetch();
      let text = await response.text();
      assert.match(text, /await wait\((?:1000|1e3)\)/);
      text = text.replace(/await wait\((?:1000|1e3)\)/, 'await wait(0)')
        .replace('playCountdownBeep(count);', '')
        .replace('requestAnimationFrame(updatePlaybackScroll)', '0');
      assert.match(text, /const startMs = practiceStartSeconds[^;]+;/);
      text = text.replace(/const startMs = practiceStartSeconds[^;]+;/,
        '$& window.__preparedGraphStartMs = startMs;');
      assert.match(text, /return\s*{\s*stopPlaybackAnimation,?\s*};/);
      text = text.replace(/return\s*{\s*stopPlaybackAnimation,?\s*};/, `window.__startBinding = {
        start: startPracticeCountdown, toggle: togglePlayback, stop: stopPlaybackAnimation,
        started: () => practicePlaybackStarted, origin: () => practiceStartSeconds,
        conditions: () => practiceStart, run: () => practiceRun, graph: () => practiceGraph,
        finish: (reason = "targets-complete") => finishPracticePlayback(session.getState(), reason)
      }; return {stopPlaybackAnimation};`);
      await route.fulfill({ response, body: text });
    });
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__startApp && window.__startBinding);
    await page.evaluate(text => {
      document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
      window.__startApp.loadScoreJsonText(text, 'practice start test');
    }, readFileSync(join(__dirname, 'test_cases/minimal-valid-score.json'), 'utf8'));
    const result = await page.evaluate(async () => {
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const { collectAppDom } = await import('/src/app/app_dom.ts');
      const { collectPracticePerformedTracks } = await import('/src/app/game/records/practice_record_policy.ts');
      const app = window.__startApp, binding = window.__startBinding, dom = collectAppDom();
      const runtime = app.getRuntime(), pending = [];
      runtime.backend.ensureStarted = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
      runtime.backend.scheduleEvent = () => {};
      runtime.backend.stopAll = () => {};
      runtime.backend.getCurrentTime = () => 0;
      const flush = () => new Promise(resolve => setTimeout(resolve, 10));
      const check = (value, message) => { if (!value) throw new Error(message); };
      const ready = () => {
        binding.stop(); runtime.controller.stop();
        const state = app.getState();
        app.setState({ ...state, loop: { ...state.loop, enabled: false },
          gameMode: { kind: 'ready', summary: createEmptyGameScoreSummary(), pitchFrame: null } });
      };
      const originalAnalysis = app.getState().analysis;
      const enabled = ['basic', 'optional', 'extra'];
      check(JSON.stringify(collectPracticePerformedTracks(originalAnalysis, enabled)) === '["basic"]', 'empty active tracks excluded');
      const note = originalAnalysis.trackResults.flatMap(track => track.events).find(event => event.eventKind === 'note');
      const extraNote = { ...originalAnalysis, trackResults: [
        ...originalAnalysis.trackResults.filter(track => track.trackId !== 'extra' && track.trackId !== 'optional'),
        { trackId: 'optional', events: [{ eventKind: 'rest' }] },
        { trackId: 'extra', events: [{ ...note, trackId: 'extra' }] }
      ] };
      check(JSON.stringify(collectPracticePerformedTracks(extraNote, enabled)) === '["basic","extra"]', 'rest-only tracks excluded, note-bearing tracks retained');
      check(JSON.stringify(collectPracticePerformedTracks(extraNote, ['basic', 'optional'])) === '["basic"]', 'inactive note track excluded');
      check(collectPracticePerformedTracks(extraNote, ['optional']).length === 0, 'all empty yields no performed tracks');
      check(enabled.length === 3, 'active track input preserved');
      app.setState({ ...app.getState(), activeTrackIds: enabled });
      // 이전 일반 재생의 paused 위치와 새 Practice 입력을 일부러 다르게 만든다.
      ready(); runtime.controller.pauseAtSeconds(0.75); dom.seekInput.value = '0.25';
      app.setState({ ...app.getState(), loop: { ...app.getState().loop, enabled: true, startTick: 2, endTick: 16 } });
      await binding.start(app.getState().gameMode.summary);
      check(!binding.started() && !binding.finish(), 'pending request must not finish practice');
      check(binding.origin() === 0.25 && window.__preparedGraphStartMs === 250,
        `shared graph origin: ${binding.origin()}, graph=${window.__preparedGraphStartMs}, input=${dom.seekInput.value}, max=${dom.seekInput.max}`);
      pending.shift().resolve(); await flush();
      check(binding.started() && runtime.controller.getState().scoreStartedAt === 0.25, 'actual start must use prepared origin');
      const conditions = binding.conditions(), initialRun = binding.run();
      check(JSON.stringify(conditions.activeTrackIds) === '["basic"]', 'real binding captures performed tracks');
      check(initialRun.chartNoteCount === null && initialRun.isRangePractice, "range skips note count");
      binding.toggle();
      check(app.getState().gameMode.kind === 'paused', 'pause');
      binding.toggle(); pending.shift().resolve(); await flush();
      check(binding.started() && binding.conditions() === conditions && binding.origin() === 0.25, 'resume keeps first start');
      check(binding.run() === initialRun, "resume preserves run identity");
      check(!runtime.controller.getState().loop.enabled, 'range practice must not become an audio loop on resume');

      // 취소된 요청이 resolve되어도 새 요청이 시작되기 전에는 시작 확정이 없어야 한다.
      ready(); dom.seekInput.value = '0';
      await binding.start(app.getState().gameMode.summary);
      const old = pending.shift();
      ready(); dom.seekInput.value = '0.5';
      app.setState({ ...app.getState(), loop: { ...app.getState().loop, enabled: true, startTick: 4, endTick: 16 } });
      await binding.start(app.getState().gameMode.summary);
      old.resolve(); await flush();
      check(!binding.started() && !binding.finish(), 'obsolete resolve must not confirm newer run');
      pending.shift().resolve(); await flush();
      check(binding.started() && runtime.controller.getState().scoreStartedAt === 0.5, 'new run starts');

      ready(); dom.seekInput.value = '0';
      await binding.start(app.getState().gameMode.summary);
      pending.shift().reject(new Error('injected start failure')); await flush();
      check(app.getState().gameMode.kind === 'ready' && !binding.started() && binding.conditions() === null,
        'failed start restores ready and releases graph/start conditions');
      check(app.getState().statusMessage.text === 'injected start failure', 'failure remains visible');

      // controller가 취소를 정상 resolve하는 경우에도 시작하지 않은 playing UI를 남기지 않는다.
      ready(); await binding.start(app.getState().gameMode.summary);
      runtime.controller.stop(); pending.shift().resolve(); await flush();
      check(app.getState().gameMode.kind === 'ready' && !binding.started(), 'cancelled resolve restores ready');

      // 실제 시작 위치가 준비값과 다르면 결과 수집을 확정하지 않고 오류로 복귀한다.
      ready();
      const originalPlay = runtime.controller.playFromSeconds;
      runtime.controller.playFromSeconds = (_seconds, loop) => originalPlay.call(runtime.controller, 0.125, loop);
      await binding.start(app.getState().gameMode.summary);
      pending.shift().resolve(); await flush();
      runtime.controller.playFromSeconds = originalPlay;
      check(app.getState().gameMode.kind === 'ready' && !binding.started() && !runtime.controller.isPlaying(),
        'mismatched actual start must not confirm');
      check(app.getState().statusMessage.text.includes('did not match'), 'mismatch remains visible');

      // controller 정규화와 실제 시작이 경계 입력에서도 같은 값을 사용한다.
      for (const input of [-1, NaN, Infinity, 1e9]) {
        const expected = runtime.controller.normalizeStartSeconds(input);
        check(Number.isFinite(expected) && expected >= 0, 'finite normalized origin');
        const request = runtime.controller.playFromSeconds(expected);
        pending.shift().resolve(); await request;
        const state = runtime.controller.getState();
        check(state.kind === 'playing' ? state.scoreStartedAt === expected : runtime.controller.getCurrentScoreSeconds() === expected,
          'controller normalization matches actual origin including end');
        runtime.controller.stop();
      }
      ready(); dom.seekInput.value = '0';
      await binding.start(app.getState().gameMode.summary);
      dom.practiceModeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      pending.shift().resolve(); await flush();
      check(app.getState().gameMode.kind === 'off' && !binding.started() && !binding.finish(), 'mode exit rejects pending start');
      check(!(window.__completions || []).length, 'cancel/failure/stop do not complete');
      for (const scenario of [
        { start: 0, range: false, miss: 1, reason: 'targets-complete', expected: 'eligible' },
        { start: 0, range: false, miss: 1, reason: 'playback-end', expected: 'eligible' },
        { start: 0, range: false, miss: 0, reason: 'targets-complete', expected: 'no-judgments' },
        { start: 1, range: false, miss: 1, reason: 'targets-complete', expected: 'mid-start' },
        { start: 0, range: true, miss: 1, reason: 'range-end', expected: 'range-practice' },
      ]) {
        ready(); runtime.controller.pauseAtSeconds(scenario.start); dom.seekInput.value = String(scenario.start);
        const state = app.getState();
        app.setState({ ...state, loop: { ...state.loop, enabled: scenario.range, startTick: 0, endTick: 16 } });
        await binding.start(app.getState().gameMode.summary);
        const run = binding.run();
        pending.shift().resolve(); await flush();
        check(binding.started(), 'scenario starts');
        const playing = app.getState();
        app.setState({ ...playing, gameMode: { ...playing.gameMode,
          summary: { ...playing.gameMode.summary, missCount: scenario.miss } } });
        const graph = binding.graph(), originalFinish = graph.finish, originalNow = Date.now;
        Date.now = () => 123456;
        graph.finish = (...args) => { Date.now = () => 987654; return originalFinish.apply(graph, args); };
        try { check(binding.finish(scenario.reason), 'first completion'); }
        finally { Date.now = originalNow; }
        const completion = window.__completions.at(-1);
        check(completion.run === run && completion.completedAtMs === 123456, 'metadata fixed before graph calculation');
        check(completion.reason === scenario.reason, 'completion reason');
        check((completion.eligibility.reason || completion.eligibility.kind) === scenario.expected, `eligibility ${JSON.stringify({scenario, run, actual: completion.eligibility})}`);
        check(completion.result.totalScore === 0, 'all miss zero score');
        check(run.chartNoteCount === (scenario.range || scenario.start !== 0 ? null :
          app.getState().analysis.trackResults.reduce((sum, track) => sum + track.events.filter(event => event.eventKind === 'note').length, 0)), 'all track note count');
        const count = window.__completions.length;
        check(!binding.finish() && window.__completions.length === count, 'duplicate completion rejected');
        document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
      }
      check(new Set(window.__completions.map(value => value.run.runId)).size === 5, 'distinct UUIDs');
      ready();
      return 'completion metadata, eligibility, duplicate completion, shared origin, paused origin, cancellation, stale resolve, failure, mismatch, pause/resume, boundary normalization';
    });
    assert.deepEqual(errors, []);
    console.log(`Practice start browser passed: ${result}`);
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
