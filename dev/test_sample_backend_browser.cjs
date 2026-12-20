/** 실제 Web Audio offline 렌더로 공통 backend의 파형 회귀와 sample 예약/수명을 검사한다. */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** 브라우저에서 고정 기준 backend와 새 backend를 비교한다.
 * - 인수 : 없음. TEST_URL·CHROME_PATH·PLAYWRIGHT_MODULE 환경변수 사용 가능
 * - 반환값 : 없음. 실패하면 비정상 종료
 */
async function main() {
  // 기준 커밋은 음색 확장 전의 배포된 oscillator 구현이다. working tree 파일과 비교하지 않는다.
  const baselineTs = execFileSync('git', ['show', '137b710:regression-code/src/audio/oscillator_backend.ts'], { encoding: 'utf8' });
  const baselineJs = ts.transpileModule(baselineTs, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage();
    await page.route('**/baseline-backend.js', route => route.fulfill({ contentType: 'text/javascript', body: baselineJs }));
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5197/');
    const report = await page.evaluate(async () => {
      const current = await import('/src/audio/oscillator_backend.ts');
      const baseline = await import('/baseline-backend.js');
      const { PIANO_SAMPLES, createSampleBank } = await import('/src/audio/sample_bank.ts');
      const { createAudioEventQueue } = await import('/src/audio/audio_event_queue.ts');
      const { createAudioLookaheadScheduler } = await import('/src/audio/audio_scheduler.ts');
      const { createPlaybackController } = await import('/src/audio/playback_controller.ts');
      const originalConstructor = window.AudioContext;
      const note = { eventId: 'note', trackId: 'basic', sourceEventKind: 'note', startTick: { numerator: 0, denominator: 1 },
        endTick: { numerator: 1, denominator: 1 }, startSeconds: 0, endSeconds: 0.3, midi: 69, centOffset: 0,
        velocity: 0.1, effects: [], automation: [] };
      const gliss = { ...note, sourceEventKind: 'gliss', startMidi: 69, startCentOffset: 0, endMidi: 81,
        endCentOffset: 0, curve: 'linear', crossfadeSeconds: 0.02 };
      const chain = { ...note, sourceEventKind: 'glissChain', fadeSeconds: 0.02, segments: [
        { ...gliss, startSeconds: 0, endSeconds: 0.15 },
        { ...gliss, startSeconds: 0.15, endSeconds: 0.3, startMidi: 81, endMidi: 69 },
      ] };
      /** 인수 : 렌더 길이. 반환값 : offline context와 추적 기록. */
      function environment(duration = 0.5) {
        const context = new OfflineAudioContext(2, Math.ceil(44100 * duration), 44100);
        const sources = [], oscillators = [];
        for (const [method, records] of [['createBufferSource', sources], ['createOscillator', oscillators]]) {
          const create = context[method].bind(context);
          context[method] = () => {
            const node = create();
            const record = { node, starts: [], stops: [], disconnects: 0 };
            for (const action of ['start', 'stop', 'disconnect']) {
              const call = node[action].bind(node);
              node[action] = (...args) => {
                if (action === 'disconnect') record.disconnects++;
                else record[action === 'start' ? 'starts' : 'stops'].push(args);
                return call(...args);
              };
            }
            records.push(record);
            return node;
          };
        }
        context.resume = async () => {};
        context.close = async () => {};
        window.AudioContext = function () { return context; };
        return { context, sources, oscillators };
      }
      /** 인수 : 출력 배열. 반환값 : RMS. */
      function rms(data) { return Math.sqrt(data.reduce((sum, value) => sum + value * value, 0) / data.length); }
      /** 인수 : 샘플 gain/길이. 반환값 : 준비된 sample 설정과 버퍼. */
      function sampleConfig(gain = 1, duration = 3) {
        const helper = new OfflineAudioContext(2, 1, 44100);
        const buffer = helper.createBuffer(2, Math.ceil(duration * 44100), 44100);
        for (let ch = 0; ch < 2; ch++) {
          const data = buffer.getChannelData(ch);
          for (let i = 0; i < data.length; i++) data[i] = Math.sin(2 * Math.PI * 440 * i / 44100) * Math.exp(-i / 44100);
        }
        const sample = { ...PIANO_SAMPLES.find(item => item.rootMidi === 69), gain };
        const lease = { getBuffer: () => buffer, release: () => { throw new Error('Backend must not own shared lease release'); } };
        return { source: { kind: 'sample', samples: [sample], lease }, buffer };
      }
      try {
        const regression = [];
        for (const waveType of ['sine', 'square', 'triangle', 'sawtooth']) for (const original of [note, gliss, chain]) {
          for (const effected of [false, true]) {
            const event = effected ? { ...original, effects: [
              { kind: 'vibrato', startSeconds: 0, endSeconds: 0.3 },
              { kind: 'tremolo', startSeconds: 0, endSeconds: 0.3, durationTicks: 4, division: 4 },
            ], automation: [{ kind: 'gainRamp', startSeconds: 0, endSeconds: 0.3, startValue: 0.4, endValue: 0.8, curve: 'linear' },
              { kind: 'gainScale', startSeconds: 0, endSeconds: 0.3, startValue: 0.5, endValue: 0.5, curve: 'instant' }] } : original;
            const outputs = [];
            for (const module of [baseline, current]) {
              const { context } = environment();
              const backend = module.createOscillatorBackend({ waveType, masterVolume: 0.3 });
              await backend.ensureStarted(); backend.scheduleEvent(event, 0);
              outputs.push((await context.startRendering()).getChannelData(0));
              backend.dispose();
            }
            let maxError = 0;
            for (let i = 0; i < outputs[0].length; i++) maxError = Math.max(maxError, Math.abs(outputs[0][i] - outputs[1][i]));
            regression.push({ waveType, kind: event.sourceEventKind, effected, maxError, rms: rms(outputs[1]) });
          }
        }
        const sampleCases = [];
        for (const original of [note, gliss, chain]) for (const effected of [false, true]) {
          const event = { ...original, effects: effected ? [
            { kind: 'vibrato', startSeconds: 0, endSeconds: 0.3 },
            { kind: 'tremolo', startSeconds: 0, endSeconds: 0.3, durationTicks: 4, division: 4 },
          ] : [] };
          const { context, sources, oscillators } = environment();
          const { source } = sampleConfig();
          const backend = current.createWebAudioBackend({ source, masterVolume: 0.1 });
          await backend.ensureStarted(); backend.scheduleEvent(event, 0);
          const data = (await context.startRendering()).getChannelData(0);
          sampleCases.push({ kind: event.sourceEventKind, effected, sources: sources.length, rms: rms(data),
            stopped: sources[0].stops[0][0], loop: sources[0].node.loop,
            disconnected: sources.every(record => record.disconnects > 0), lfoCleaned: oscillators.every(record => record.disconnects > 0) });
          backend.dispose();
        }
        const resume = [];
        for (const original of [{ ...note, endSeconds: 2 }, { ...gliss, endSeconds: 2 }]) {
          const { context, sources } = environment();
          const { source } = sampleConfig();
          const backend = current.createWebAudioBackend({ source, masterVolume: 0.1 });
          // clip 후 pitch를 일부러 다른 값으로 전달해 원본 sourceContext 사용을 확인한다.
          backend.scheduleEvent({ ...original, midi: 10, startMidi: 10, startSeconds: 0.5, endSeconds: 0.7 }, 0, original);
          await context.startRendering();
          resume.push({ kind: original.sourceEventKind, offset: sources[0].starts[0][1], stop: sources[0].stops[0][0] });
          backend.dispose();
        }
        const natural = environment();
        const { source: shortSource } = sampleConfig(1, 0.05);
        const naturalBackend = current.createWebAudioBackend({ source: shortSource });
        naturalBackend.scheduleEvent({ ...note, endSeconds: 10, effects: [{ kind: 'vibrato', startSeconds: 0, endSeconds: 10 }] }, 0);
        await natural.context.startRendering();
        const naturalCleanup = natural.sources[0].disconnects > 0 && natural.oscillators[0].disconnects > 0
          && natural.oscillators[0].stops.some(args => args.length === 0);
        naturalBackend.dispose();

        const tiny = environment();
        const tinyBackend = current.createWebAudioBackend({ source: sampleConfig().source });
        tinyBackend.scheduleEvent({ ...note, endSeconds: 0.005 }, 0);
        const shortStop = tiny.sources[0].stops[0][0];
        const savedCount = tiny.sources.length;
        tinyBackend.scheduleEvent({ ...note, startSeconds: 4, endSeconds: 5 }, 0, { ...note, endSeconds: 6 });
        const exhaustedSkipped = tiny.sources.length === savedCount;
        tinyBackend.stopAll();
        tinyBackend.dispose();

        const cap = environment();
        const capBackend = current.createWebAudioBackend({ source: sampleConfig().source });
        for (let i = 0; i < 260; i++) capBackend.scheduleEvent(note, 0);
        const capped = cap.sources.length;
        capBackend.stopAll(); capBackend.scheduleEvent(note, 0);
        const afterStop = cap.sources.length;
        capBackend.dispose(); capBackend.scheduleEvent(note, 0);
        const afterDispose = cap.sources.length;
        let disposedRejected = false;
        try { await capBackend.ensureStarted(); } catch { disposedRejected = true; }

        const missing = current.createWebAudioBackend({ source: { kind: 'sample', samples: [PIANO_SAMPLES[0]],
          lease: { getBuffer: () => undefined, release() {} } } });
        let missingRejected = false;
        try { await missing.ensureStarted(); } catch { missingRejected = true; }
        missing.dispose();
        const gains = [];
        for (const gain of [1, 0.5]) {
          const { context } = environment();
          const backend = current.createWebAudioBackend({ source: sampleConfig(gain).source, masterVolume: 0.1 });
          backend.scheduleEvent(note, 0);
          const data = (await context.startRendering()).getChannelData(0);
          gains.push(rms(data.subarray(3000, 7000)));
          backend.dispose();
        }
        const sampleGainRatio = gains[1] / gains[0];
        const schedulerCases = [];
        for (const original of [{ ...note, endSeconds: 2 }, { ...gliss, endSeconds: 2 },
          { ...chain, endSeconds: 2, segments: [
            { ...gliss, startSeconds: 0, endSeconds: 1 },
            { ...gliss, startSeconds: 1, endSeconds: 2, startMidi: 81, endMidi: 69 },
          ] }]) {
          const { context, sources } = environment(1.5);
          const backend = current.createWebAudioBackend({ source: sampleConfig().source, masterVolume: 0.1 });
          const schedule = { events: [original], durationSeconds: 2 };
          let clock = 0;
          const controlledBackend = { ...backend, getCurrentTime: () => clock };
          const scheduler = createAudioLookaheadScheduler({ queue: createAudioEventQueue(schedule), backend: controlledBackend, lookaheadSeconds: 0.2 });
          const controller = createPlaybackController({ schedule, scheduler, backend: controlledBackend, schedulerIntervalMs: 100000 });
          try {
            await controller.playFromSeconds(0.5);
            clock = 0.25; controller.pause();
            clock = 100; await controller.resume();
            const resumedOffset = sources.at(-1).starts[0][1];
            await controller.seekToSeconds(1.25);
            const soughtOffset = sources.at(-1).starts[0][1];
            controller.pause();
            const beforeLoop = sources.length;
            const loop = { enabled: true, startSeconds: 0.25, endSeconds: 1 };
            scheduler.scheduleLookahead(0.9, loop);
            const wrap = sources.slice(beforeLoop).map(record => ({ start: record.starts[0][0], offset: record.starts[0][1], end: record.stops[0][0] }));
            const count = sources.length;
            scheduler.scheduleLookahead(0.25, loop, 1);
            const noDuplicate = sources.length === count;
            const data = (await context.startRendering()).getChannelData(0);
            schedulerCases.push({ kind: original.sourceEventKind, resumedOffset, soughtOffset, wrap, noDuplicate,
              audible: rms(data) > 0, cleaned: sources.every(record => record.disconnects > 0) });
          } finally { controller.dispose(); }
        }
        const bank = createSampleBank();
        const piano = PIANO_SAMPLES.find(item => item.rootMidi === 69);
        const lease = await bank.prepare([piano]);
        const actualPiano = [];
        for (const original of [note, gliss, chain]) {
          const { context, sources } = environment();
          const backend = current.createWebAudioBackend({ source: { kind: 'sample', samples: [piano], lease }, masterVolume: 0.7 });
          await backend.ensureStarted();
          backend.scheduleEvent({ ...original, velocity: 1, effects: [
            { kind: 'vibrato', startSeconds: 0, endSeconds: 0.3 },
            { kind: 'tremolo', startSeconds: 0, endSeconds: 0.3, durationTicks: 4, division: 4 },
          ] }, 0);
          const data = (await context.startRendering()).getChannelData(0);
          actualPiano.push({ kind: original.sourceEventKind, rms: rms(data),
            finite: data.every(Number.isFinite), sources: sources.length });
          backend.dispose();
        }
        lease.release(); bank.dispose();
        return { regression, sampleCases, actualPiano, sampleGainRatio, schedulerCases, resume, naturalCleanup, shortStop, exhaustedSkipped,
          capped, afterStop, afterDispose, disposedRejected, missingRejected };
      } finally { window.AudioContext = originalConstructor; }
    });
    assert.equal(report.regression.length, 24);
    for (const test of report.regression) { assert.equal(test.maxError, 0, JSON.stringify(test)); assert(test.rms > 0); }
    for (const test of report.sampleCases) {
      assert.equal(test.sources, 1); assert(test.rms > 0); assert.equal(test.stopped, 0.3);
      assert(!test.loop && test.disconnected && test.lfoCleaned);
    }
    for (const test of report.actualPiano) { assert(test.finite && test.rms > 0); assert.equal(test.sources, 1); }
    assert(Math.abs(report.sampleGainRatio - 0.5) < 1e-5);
    for (const [index, test] of report.schedulerCases.entries()) {
      assert(Math.abs(test.resumedOffset - [0.75, 0.890625, 1.03125][index]) < 1e-9, JSON.stringify(test));
      assert(Math.abs(test.soughtOffset - [1.25, 1.640625, 1.96875][index]) < 1e-9, JSON.stringify(test));
      assert.equal(test.wrap.length, 2);
      assert(Math.abs(test.wrap[0].end - 0.1) < 1e-9);
      assert(Math.abs(test.wrap[1].start - 0.1) < 1e-9);
      assert(Math.abs(test.wrap[1].end - 0.85) < 1e-9);
      assert(Math.abs(test.wrap[1].offset - [0.25, 0.265625, 0.28125][index]) < 1e-9);
      assert(test.noDuplicate && test.audible && test.cleaned);
    }
    assert(Math.abs(report.resume[0].offset - 0.5) < 1e-9);
    assert(Math.abs(report.resume[1].offset - 0.5625) < 1e-9);
    for (const test of report.resume) assert(Math.abs(test.stop - 0.2) < 1e-9);
    assert(report.naturalCleanup && report.exhaustedSkipped && report.disposedRejected && report.missingRejected);
    assert.equal(report.shortStop, 0.005);
    assert.equal(report.capped, 256); assert.equal(report.afterStop, 257); assert.equal(report.afterDispose, 257);
    console.log(JSON.stringify(report, null, 2));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
