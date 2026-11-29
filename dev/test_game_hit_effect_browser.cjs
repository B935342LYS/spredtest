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
    const checks = await page.evaluate(async templateText => {
      const { collectAppDom } = await import('/src/app/app_dom.ts');
      const { loadScoreTextAsInitialState } = await import('/src/app/app_runtime.ts');
      const { renderApp } = await import('/src/app/app_ui_sync.ts');
      const { createEmptyGameScoreSummary } = await import('/src/app/game/game_types.ts');
      const { createGameHitEffectController } = await import('/src/app/game/game_hit_effect.ts');
      const { showGameJudgeOverlay, showGameEffectBonusOverlay, clearGameJudgeOverlay } = await import('/src/app/game/game_judge_overlay.ts');
      const prefs = await import('/src/infra/game_preferences.ts');
      let checks = 0;
      const check = (condition, message) => { if (!condition) throw new Error(message); checks++; };
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const score = JSON.parse(templateText);
      score.tracks[0].cells = [
        { rowId: 's1-note-80', col: 0, rawText: 'a' },
        { rowId: 's1-note-80', col: 1, rawText: '-a' },
        { rowId: 's1-note-80', col: 4, rawText: 'b' },
        { rowId: 's1-note-80', col: 6, rawText: '/3(a@n(80)|b@n(80)|c@n(80))' },
      ];
      const loaded = loadScoreTextAsInitialState(JSON.stringify(score), 'effect fixture');
      check(loaded.ok, 'fixture must load');
      const dom = collectAppDom();
      let state = renderApp(dom, { ...loaded.state, gameHitEffectMode: 'glow', gameMode: { kind: 'playing', summary: createEmptyGameScoreSummary(), pitchFrame: null } });
      const notes = state.analysis.trackResults[0].events.filter(event => event.eventKind === 'note');
      const hold = notes.find(event => event.sourceCells.length > 1);
      check(!!hold, 'real analyzer must merge hold');
      const normal = notes.find(event => event.sourceCells[0].col === 4);
      const tuplet = notes.find(event => event.tuplet != null);
      check(!!tuplet, 'real analyzer must produce tuplet notes');
      const effect = createGameHitEffectController(dom, () => state);
      const summaryBefore = JSON.stringify(state.gameMode.summary);
      let time = 0;
      const sample = (event = normal, extra = {}) => ({ targetEventId: event.eventId, trackId: 'basic', scoreSeconds: ++time / 10, targetMidi: 80, targetCentOffset: 0, label: 'Perfect', scoreEligible: true, status: 'hit', pitchAccuracy: 1, scoreContribution: 1, timing: { kind: 'none', offsetMs: null }, ...extra });
      const beam = () => dom.gameHitOverlay.querySelector('.game-hit-beam');
      const sparks = () => [...dom.gameHitOverlay.querySelectorAll('.game-hit-spark')];
      const emit = (event, extra) => { const s = sample(event, extra); showGameJudgeOverlay(dom, state, s, 1); effect.handleSample(s); return s; };
      const first = emit(hold);
      check(beam()?.style.height === '21px' && beam()?.style.width === '40px', 'first hold success: 40x21px');
      const firstNode = beam();
      effect.handleSample(first);
      check(beam() === firstNode, 'duplicate must not restart animation');
      emit(hold);
      check(beam()?.style.height === '21px' && beam()?.style.width === '40px', 'repeat hold uses the same 40x21px');
      effect.clear(true);
      emit(hold);
      check(beam()?.style.height === '21px', 'pause keeps uniform dimensions');
      effect.clear();
      emit(hold);
      check(beam()?.style.height === '21px', 'restart keeps uniform dimensions');
      emit(normal); emit(normal);
      check(beam()?.style.height === '21px', 'ordinary repeated samples stay full size');
      const latestNode = beam();
      effect.handleSample(first);
      check(beam() === latestNode, 'interleaved old result must not replay');
      emit(tuplet);
      check(beam()?.style.height === '21px', 'tuplet success visible');
      check(getComputedStyle(beam()).color === getComputedStyle(dom.gameJudgeOverlay.firstElementChild).color, 'shared judgment color');
      check(sparks().length > 0 && sparks().length <= 48, 'glow has bounded sparks');
      check(getComputedStyle(beam()).backgroundImage.includes('to right'), 'light fades toward the right');
      check(getComputedStyle(beam()).backgroundImage.includes('0, 0, 0, 0') && getComputedStyle(beam()).maskImage.includes('gradient'), 'both ends and vertical edges fade softly');
      effect.setMode('simple');
      check(sparks().length === 0 && getComputedStyle(beam()).boxShadow === 'none' && getComputedStyle(beam()).backgroundImage.includes('to right'), 'simple is only a rightward gradient');
      check(getComputedStyle(beam(), '::after').content === 'none', 'simple has no bright core');
      effect.setMode('glow');
      check(sparks().length === 0, 'mode change must not replay old success');
      emit(normal);
      check(sparks().length >= 4 && sparks().length <= 6, 'new success emits four to six sparks');
      check(getComputedStyle(beam(), '::after').content !== 'none', 'glow has a bright hit core');
      effect.setMode('off');
      check(!beam() && dom.gameJudgeOverlay.children.length > 0, 'off only removes beam');
      emit(normal);
      check(!beam(), 'off suppresses new beam');
      effect.setMode('glow');
      for (const mode of ['simple', 'glow']) {
        effect.setMode(mode);
        for (const extra of [{ label: 'Bad' }, { label: 'Miss', status: 'miss' }, { label: 'Bad', timing: { kind: 'bad', direction: 'late', offsetMs: 200 } }]) {
          effect.clear();
          const failed = emit(normal, extra);
          check(!!beam() && getComputedStyle(beam()).color === getComputedStyle(dom.gameJudgeOverlay.querySelector('[data-overlay-kind="main"]')).color, 'Bad/Miss use the final judgment color');
          check(sparks().length === 0 && getComputedStyle(beam(), '::after').content === 'none', 'Bad/Miss create only a gradient in either mode');
          effect.setMode('glow');
          check(sparks().length === 0 && getComputedStyle(beam(), '::after').content === 'none', 'mode switch cannot turn failure into a success effect');
          effect.setMode(mode);
          effect.clear();
          effect.handleSample({ ...failed, scoreSeconds: failed.scoreSeconds + 0.001, scoreEligible: false });
          check(!beam() && sparks().length === 0, 'ineligible judgment does not create visuals');
        }
      }
      effect.setMode('glow');
      emit(normal);
      const precedingSparks = sparks();
      emit(normal, { label: 'Miss', status: 'miss' });
      check(sparks().length === precedingSparks.length && precedingSparks.every(node => node.isConnected && node.classList.contains('game-judge-text-perfect')), 'Miss preserves earlier success tails without adding or recoloring particles');
      effect.setMode('off');
      emit(normal, { label: 'Bad' });
      emit(normal, { label: 'Miss', status: 'miss' });
      check(!beam() && sparks().length === 0, 'off suppresses Bad/Miss effects too');
      effect.setMode('glow');
      showGameEffectBonusOverlay(dom, state, { kind: 'gliss', displayText: 'Gliss!', targetMidi: 80, targetCentOffset: 0 });
      check(!beam(), 'bonus alone does not flash');
      // gliss anchor와 hold가 결합해도 gliss 성공은 일반 크기를 사용한다.
      hold.glissRole = { glissId: 'test', role: 'start' };
      state = { ...state, analysis: { ...state.analysis } };
      emit(hold); emit(hold);
      check(beam()?.style.height === '21px', 'gliss repeat keeps uniform dimensions');
      emit(normal, { trackId: 'optional' });
      check(beam()?.style.height === '21px', 'another track keeps independent event identity');
      effect.clear();
      emit(normal);
      const firstSparks = sparks();
      const firstPositions = firstSparks.map(node => new DOMMatrixReadOnly(node.style.transform));
      const sustainedBeam = beam();
      await wait(110);
      check(beam() === sustainedBeam && Number(beam().style.opacity) > 0, 'beam survives the judging interval');
      emit(normal);
      check(beam() === sustainedBeam && Number(beam().style.opacity) === 1, 'success refreshes brightness without replacing beam');
      check(firstSparks.every(node => node.isConnected) && sparks().length > firstSparks.length, 'old sparks overlap with new success');
      await wait(110);
      check(firstSparks.every((node, i) => {
        const position = new DOMMatrixReadOnly(node.style.transform);
        const distance = Math.hypot(position.m41 - firstPositions[i].m41, position.m42 - firstPositions[i].m42);
        return distance > 0 && distance < 24;
      }), 'old sparks disperse slowly without a forced downward direction');
      await wait(1250);
      check(!beam() && sparks().length === 0, 'all independent lifetimes expire without new samples');

      for (const theme of ['light', 'dark']) {
        dom.appShell.dataset.menuTheme = theme;
        for (const zoom of [0.5, 1, 2]) {
          state = { ...state, layout: { ...state.layout, rows: [{ rowId: 'target', kind: 'note', midi: 80, y: 100 * zoom, height: 10 * zoom }] } };
          emit(normal, { label: 'Ok' });
          check(beam()?.style.height === '21px' && beam()?.style.top === `${105 * zoom}px`, 'zoom position and fixed height');
          dom.scoreArea.scrollLeft = 100;
          effect.updateLayout();
          check(beam()?.style.left === '100px', 'horizontal scroll follows judgment line');
          dom.scoreArea.scrollTop = 20;
          effect.updateLayout();
          check(beam()?.style.top === `${105 * zoom}px`, 'vertical scroll uses stage coordinates');
          dom.scoreArea.scrollTop = 0;
        }
      }
      effect.clear();
      emit(normal, { targetMidi: 10 });
      check(!beam(), 'missing pitch must not clamp to edge');
      state = { ...state, layout: { ...state.layout, rows: [{ rowId: 'gap', kind: 'gap', midi: 80, y: 100, height: 10 }] } };
      emit(normal);
      check(!beam(), 'gap cannot receive beam');
      state = { ...state, layout: { ...state.layout, rows: [{ rowId: 'target', kind: 'note', midi: 80, y: 10000, height: 10 }] } };
      emit(normal);
      check(!beam(), 'offscreen pitch skipped');
      state = { ...state, layout: { ...state.layout, rows: [{ ...state.layout.rows[0], y: 100 }] } };
      emit(normal);
      state = { ...state, gameMode: { ...state.gameMode, kind: 'paused' } };
      effect.updateLayout();
      check(!beam(), 'pause clears active beam');
      state = { ...state, gameMode: { ...state.gameMode, kind: 'playing' } };
      emit(normal);
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
      check(!beam(), 'hidden tab clears active beam');
      emit(normal);
      check(!beam(), 'hidden tab suppresses new beam');
      delete document.hidden;
      effect.dispose();
      emit(normal);
      check(!beam(), 'dispose prevents further rendering');
      check(JSON.stringify(state.gameMode.summary) === summaryBefore, 'effect modes do not mutate score summary');
      // 제어 가능한 표시 시계로 프레임 누락·상한·자원 회수를 검증한다. 판정 시계는 변경하지 않는다.
      const originalRaf = window.requestAnimationFrame;
      const originalCancel = window.cancelAnimationFrame;
      const nowDescriptor = Object.getOwnPropertyDescriptor(performance, 'now');
      const originalRandom = Math.random;
      const frames = new Map();
      let now = 1000;
      let frameId = 0;
      let randomStep = 0;
      Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
      window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
      window.cancelAnimationFrame = id => frames.delete(id);
      Math.random = () => (++randomStep % 19) / 19;
      const controlled = createGameHitEffectController(dom, () => state);
      const advance = ms => {
        now += ms;
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach(callback => callback(now));
      };
      try {
        controlled.handleSample(sample());
        const initialSparks = sparks();
        const radialOrigins = initialSparks.map(node => new DOMMatrixReadOnly(node.style.transform));
        check(new Set(initialSparks.map(node => node.style.width)).size > 1, 'particles vary in size');
        check(initialSparks.every(node => Number(node.style.opacity) === 1), 'sparks start at full brightness');
        const initialBeam = beam();
        const duplicate = sample();
        controlled.handleSample(duplicate);
        const countBeforeDuplicate = sparks().length;
        controlled.handleSample(duplicate);
        check(sparks().length === countBeforeDuplicate, 'duplicate success does not emit particles');
        advance(100);
        const radialSteps = initialSparks.map((node, index) => {
          const position = new DOMMatrixReadOnly(node.style.transform);
          return { x: position.m41 - radialOrigins[index].m41, y: position.m42 - radialOrigins[index].m42 };
        });
        check(radialSteps.some(step => step.x > 0) && radialSteps.some(step => step.x < 0) &&
          radialSteps.some(step => step.y > 0) && radialSteps.some(step => step.y < 0), 'sparks spread in all radial directions');
        check(radialSteps.every(step => Math.hypot(step.x, step.y) < 6), 'first 100ms travel stays below 6px');
        check(beam() === initialBeam && Number(beam().style.opacity) > 0.8, '100ms cadence retains strong light');
        advance(100);
        check(initialSparks.every((node, index) => {
          const position = new DOMMatrixReadOnly(node.style.transform);
          const nextX = position.m41 - radialOrigins[index].m41 - radialSteps[index].x;
          const nextY = position.m42 - radialOrigins[index].m42 - radialSteps[index].y;
          return Math.hypot(nextX, nextY) < Math.hypot(radialSteps[index].x, radialSteps[index].y) &&
            Math.abs(nextX * radialSteps[index].y - nextY * radialSteps[index].x) < 0.001;
        }), 'radial particles slow down without gravity changing their direction');
        check(initialSparks.every(node => Number(node.style.opacity) === 1), 'early particle life stays clear');
        advance(500);
        check(initialSparks.every((node, index) => {
          const position = new DOMMatrixReadOnly(node.style.transform);
          const distance = Math.hypot(position.m41 - radialOrigins[index].m41, position.m42 - radialOrigins[index].m42);
          return node.isConnected && distance > Math.hypot(radialSteps[index].x, radialSteps[index].y) * 4 && distance < 42;
        }), '700ms particles travel farther at the same slow initial speed');
        const oldOrigin = initialSparks[0].style.top;
        state = { ...state, layout: { ...state.layout, rows: [
          { rowId: 'a', kind: 'note', midi: 80, y: 100, height: 10 },
          { rowId: 'b', kind: 'note', midi: 81, y: 150, height: 10 },
        ] } };
        controlled.handleSample(sample(normal, { targetMidi: 81, label: 'Ok' }));
        check(initialSparks.every(node => node.isConnected && node.style.top === oldOrigin), 'new pitch preserves old particle origins');
        check(initialSparks.every(node => node.classList.contains('game-judge-text-perfect')), 'new label preserves old particle colors');
        check(beam().style.top === '155px', 'beam moves to latest successful pitch');
        for (let i = 0; i < 30; i++) controlled.handleSample(sample());
        check(sparks().length <= 48 && sparks().length >= 43, 'rapid success is capped at 48 particles');
        check(frames.size === 1, 'only one display RAF is pending');
        advance(1500);
        check(!beam() && sparks().length === 0 && frames.size === 0, 'long frame gap expires all resources without catch-up emission');
        controlled.handleSample(sample());
        advance(230);
        check(!beam() && sparks().length > 0, 'particles outlive the gradient');
        advance(800);
        check(sparks().length > 0 && sparks().length < 6, 'individual particle lifetimes expire separately');
        controlled.setMode('simple');
        check(sparks().length === 0 && frames.size === 0, 'simple clears particle-only tail and stops RAF');
        controlled.setMode('glow');
        check(sparks().length === 0 && frames.size === 0, 'glow does not replay hidden particles');
        controlled.handleSample(sample());
        controlled.clear(true);
        check(dom.gameHitOverlay.children.length === 0 && frames.size === 0, 'clear removes beam, particles, and RAF');
        controlled.handleSample(sample());
        state = { ...state, analysis: { ...state.analysis } };
        controlled.updateLayout();
        check(dom.gameHitOverlay.children.length === 0 && frames.size === 0, 'analysis replacement clears existing visuals');

        // 20분 분량의 10Hz 성공을 가상 시계로 전달한다. 실제 20분/FPS 측정은 아니다.
        // 입자 수·이전 노드 연결·RAF 상한과 프레임 지연 후 최종 회수를 함께 확인한다.
        controlled.handleSample(sample());
        const earliestParticles = sparks();
        let maximumNodes = 0;
        let maximumFrames = 0;
        for (let index = 0; index < 12000; index++) {
          controlled.handleSample(sample(normal, { targetEventId: `long-run-${index}` }));
          advance(100);
          maximumNodes = Math.max(maximumNodes, dom.gameHitOverlay.children.length);
          maximumFrames = Math.max(maximumFrames, frames.size);
        }
        check(maximumNodes <= 49 && maximumFrames === 1, '20-minute simulation keeps at most 48 particles, one beam, one RAF');
        check(earliestParticles.every(node => !node.isConnected), 'early particles are not retained in the DOM later in the score');
        advance(1500);
        check(dom.gameHitOverlay.children.length === 0 && frames.size === 0, 'long simulation expires every visual and pending frame');

        // 실제 getter를 감싸 프레임별 DOM 읽기가 입자 수에 비례해 증가하지 않게 한다.
        // 앱의 다른 scroll/resize 리스너가 읽는 값과 섞이지 않도록 전용 viewport를 사용한다.
        const probeArea = document.createElement('div');
        probeArea.style.cssText = 'position:relative;width:800px;height:400px;overflow:auto';
        const probeOverlay = document.createElement('div');
        probeOverlay.style.cssText = 'position:relative;width:2000px;height:600px';
        probeArea.append(probeOverlay);
        document.body.append(probeArea);
        const probe = createGameHitEffectController({ ...dom, scoreArea: probeArea, gameHitOverlay: probeOverlay }, () => state);
        const properties = ['scrollLeft', 'scrollTop', 'clientWidth', 'clientHeight'];
        const reads = Object.fromEntries(properties.map(name => [name, 0]));
        const ownDescriptors = new Map(properties.map(name => [name, Object.getOwnPropertyDescriptor(probeArea, name)]));
        try {
          for (const name of properties) {
            let prototype = Object.getPrototypeOf(probeArea);
            while (prototype && !Object.getOwnPropertyDescriptor(prototype, name)) prototype = Object.getPrototypeOf(prototype);
            const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
            Object.defineProperty(probeArea, name, { configurable: true,
              get() { reads[name]++; return descriptor.get.call(this); },
              ...(descriptor.set ? { set(value) { descriptor.set.call(this, value); } } : {}),
            });
          }
          for (let index = 0; index < 12; index++) probe.handleSample(sample());
          for (const name of properties) reads[name] = 0;
          // 다수 scroll/resize 알림은 이미 대기 중인 RAF 하나로 합쳐진다.
          for (let index = 0; index < 20; index++) {
            probeArea.dispatchEvent(new Event('scroll'));
            window.dispatchEvent(new Event('resize'));
          }
          check(properties.every(name => reads[name] === 0) && frames.size === 1, 'scroll/resize do not synchronously redraw particles');
          advance(16);
          check(properties.every(name => reads[name] === 1), 'one frame reads each viewport property once with 48 particles');
          for (const name of properties) reads[name] = 0;
          probe.handleSample(sample());
          check(properties.every(name => reads[name] === 1), 'new hit shares one viewport snapshot across emission and draw');
        } finally {
          for (const name of properties) {
            const descriptor = ownDescriptors.get(name);
            if (descriptor) Object.defineProperty(probeArea, name, descriptor);
            else delete probeArea[name];
          }
          probe.dispose();
          probeArea.remove();
        }
        controlled.clear();
        check(dom.gameHitOverlay.children.length === 0 && frames.size === 0, 'long-run clear releases all visuals and scheduling');
      } finally {
        controlled.dispose();
        window.requestAnimationFrame = originalRaf;
        window.cancelAnimationFrame = originalCancel;
        Math.random = originalRandom;
        if (nowDescriptor) Object.defineProperty(performance, 'now', nowDescriptor);
        else delete performance.now;
      }
      check(prefs.saveGameHitEffectModeToLocalStorage('off') === 'off', 'blocked write retains runtime selection');
      for (const mode of ['glow', 'simple', 'off']) {
        Storage.prototype.getItem = () => mode;
        check(prefs.loadGameHitEffectModeFromLocalStorage() === mode, 'valid stored mode restored');
      }
      Storage.prototype.getItem = () => null;
      check(prefs.loadGameHitEffectModeFromLocalStorage() === 'glow', 'missing mode defaults to glow');
      Storage.prototype.getItem = () => 'corrupt';
      check(prefs.loadGameHitEffectModeFromLocalStorage() === 'glow', 'corrupt mode defaults to glow');
      Storage.prototype.getItem = () => { throw new Error('blocked'); };
      check(prefs.loadGameHitEffectModeFromLocalStorage() === 'glow', 'blocked read defaults to glow');
      clearGameJudgeOverlay(dom);
      return checks;
    }, template);
    assert.deepEqual(errors, []);
    console.log(`Settings persistence/keyboard/4 viewport checks and ${checks} effect checks passed. No microphone/performance claims.`);
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
