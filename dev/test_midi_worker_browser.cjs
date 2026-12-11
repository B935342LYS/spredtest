/** 제품 Worker/세션을 Chrome에서 검증하고 합성 부하의 전달 시간·관측 heap을 기록한다. */
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { writeMidi } = require('midi-file');

/**
 * 세 트랙의 긴 화음 또는 짧은 음 뒤 무음을 갖는 합성 SMF를 만든다.
 * - 인수 : seconds : 원본 길이
 * - 인수 : chord : 트랙당 화음 수
 * - 인수 : silence : 첫 박 후 무음 여부
 * - 반환값 : MIDI byte 배열
 */
function midi(seconds, chord, silence = false) {
  return writeMidi({ header: { format: 1, numTracks: 3, ticksPerBeat: 480 }, tracks: Array.from({ length: 3 }, (_, channel) => [
    ...Array.from({ length: chord }, (_, i) => ({ deltaTime: 0, type: 'noteOn', channel, noteNumber: 60 + i, velocity: 100 })),
    ...Array.from({ length: chord }, (_, i) => ({ deltaTime: i ? 0 : (silence ? 480 : seconds * 960), type: 'noteOff', channel, noteNumber: 60 + i, velocity: 0 })),
    { deltaTime: silence ? seconds * 960 - 480 : 0, meta: true, type: 'endOfTrack' },
  ]) });
}

/**
 * Chrome의 Worker target에 CDP 명령을 보내 heap을 관측한다.
 * - 인수 : cdp : 브라우저 CDP 연결
 * - 반환값 : Worker heap 합계의 비동기 표본 함수
 */
function workerSampler(cdp) {
  let serial = 0;
  const pending = new Map();
  const attached = new Map();
  cdp.on('Target.receivedMessageFromTarget', ({ message }) => {
    const response = JSON.parse(message);
    const resolve = pending.get(response.id);
    if (resolve) { pending.delete(response.id); resolve(response.result?.usedSize || 0); }
  });
  return async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    let total = 0;
    for (const target of targetInfos.filter(t => t.type === 'worker')) {
      try {
        let sessionId = attached.get(target.targetId);
        if (!sessionId) {
          ({ sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false }));
          attached.set(target.targetId, sessionId);
        }
        const id = ++serial;
        total += await new Promise(resolve => {
          const timer = setTimeout(() => { pending.delete(id); resolve(0); }, 1000);
          pending.set(id, value => { clearTimeout(timer); resolve(value); });
          cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method: 'Runtime.getHeapUsage' }) })
            .catch(() => { clearTimeout(timer); pending.delete(id); resolve(0); });
        });
      } catch { /* 종료된 Worker 표본은 다음 관측에서 제외한다. */ }
    }
    return total;
  };
}

/**
 * Vite 개발 Worker와 production Worker 번들을 검사한다.
 * - 인수 : 없음. PLAYWRIGHT_MODULE/CHROME_PATH/RESULT_PATH 환경변수 지원
 * - 반환값 : 완료 Promise
 */
async function main() {
  const { createServer, build } = await import('vite');
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  await server.listen();
  const address = server.httpServer.address();
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  try {
    const page = await browser.newPage();
    await page.route('**/__midi_session_test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>MIDI Worker test</title>' }));
    await page.goto(`http://127.0.0.1:${address.port}/__midi_session_test`);
    const cdp = await browser.newBrowserCDPSession();
    const pageCdp = await page.context().newCDPSession(page);
    const sampleWorker = workerSampler(cdp);
    const results = [];
    for (const spec of [
      { seconds: 1200, chord: 1, spb: 4 },
      { seconds: 1200, chord: 4, spb: 12 },
      { seconds: 3600, chord: 1, spb: 4, silence: true },
      { seconds: 300, chord: 1, spb: 96 },
    ]) {
      // 이전 사례의 후보가 GC 전 heap에 섞이지 않도록 새 문서에서 측정한다.
      await page.goto(`http://127.0.0.1:${address.port}/__midi_session_test`);
      await pageCdp.send('HeapProfiler.collectGarbage');
      let sampling = true;
      let maxObservedHeap = 0, samples = 0, maxWorkerHeap = 0;
      const sampleLoop = (async () => {
        while (sampling) {
          const [mainHeap, workerHeap] = await Promise.all([pageCdp.send('Runtime.getHeapUsage'), sampleWorker()]);
          maxObservedHeap = Math.max(maxObservedHeap, mainHeap.usedSize + workerHeap);
          maxWorkerHeap = Math.max(maxWorkerHeap, workerHeap);
          samples++;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      })();
      let result;
      try {
        result = await page.evaluate(async ({ bytes, spec }) => {
          const { createMidiImportSession, createMidiWorker } = await import('/src/import/midi/session.ts');
          let builtAt = 0, transferMs = 0;
          const session = createMidiImportSession(() => {
            const worker = createMidiWorker();
            worker.addEventListener('message', event => {
              if (event.data.type === 'built') { builtAt = performance.now(); transferMs = builtAt - requestedAt; }
            });
            return worker;
          });
          let requestedAt = 0;
          let ticks = 0, maxGap = 0, previous = performance.now();
          const timer = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - previous); previous = now; ticks++; }, 10);
          try {
            const start = performance.now();
            if (!await session.load(new Blob([new Uint8Array(bytes)]))) throw new Error(JSON.stringify(session.getState()));
            const decoded = performance.now();
            const assignments = session.getState().source.groups.map((g, i) => ({ trackId: ['basic', 'optional', 'extra'][i], groupId: g.id }));
            requestedAt = performance.now();
            if (!await session.convert({ layout: { mode: 'full' }, assignments, stepsPerBeat: spec.spb })) throw new Error(JSON.stringify(session.getState()));
            const prepared = performance.now();
            const summary = session.getState().summary;
            const neededApproval = session.getState().phase === 'confirming';
            if (neededApproval) {
              requestedAt = performance.now();
              if (!await session.confirm(summary.candidateId, true)) throw new Error(JSON.stringify(session.getState()));
            }
            const candidate = session.takeCandidate(summary.candidateId);
            if (!candidate || !(candidate.parsed.noteCellsByTrackAndCol instanceof Map)) throw new Error('Parsed Map lost');
            const row = candidate.document.score.layout.rowDefinitions[0];
            if (candidate.document.indexes.rowById.get(row.rowId) !== row) throw new Error('Shared row reference lost');
            const expectedCells = spec.chord * 3 * (spec.silence ? spec.spb : spec.seconds * 2 * spec.spb) + 4;
            if (summary.cellCount !== expectedCells) throw new Error('Cell count mismatch');
            // 제품 생성기가 이미 검증한 byte 수를 확인한다. 메인 JSON 직렬화를 측정에 추가하지 않는다.
            const jsonBytes = candidate.jsonBytes;
            if (jsonBytes !== summary.jsonBytes) throw new Error('JSON byte count mismatch');
            await new Promise(resolve => setTimeout(resolve, 30));
            return { loadMs: decoded - start, prepareOrBuildMs: prepared - decoded, buildAndDeliveryMs: transferMs,
              totalMs: builtAt - start, cells: summary.cellCount, jsonBytes, neededApproval, ticks, maxTimerGapMs: maxGap };
          } finally { clearInterval(timer); session.close(); }
        }, { bytes: midi(spec.seconds, spec.chord, spec.silence), spec });
      } finally { sampling = false; await sampleLoop; }
      assert(result.ticks > 0);
      assert(maxWorkerHeap > 0, 'Worker heap must actually be sampled');
      results.push({ ...spec, ...result, maxObservedHeap, maxWorkerHeap, samples });
    }

    const cancellation = await page.evaluate(async bytes => {
      const { createMidiImportSession } = await import('/src/import/midi/session.ts');
      const session = createMidiImportSession();
      if (!await session.load(new Blob([new Uint8Array(bytes)]))) throw new Error('load failed');
      const assignments = session.getState().source.groups.map((g, i) => ({ trackId: ['basic', 'optional', 'extra'][i], groupId: g.id }));
      await session.convert({ layout: { mode: 'full' }, assignments, stepsPerBeat: 96 });
      const oldId = session.getState().summary.candidateId;
      const started = performance.now();
      const pending = session.confirm(oldId, true);
      await new Promise(resolve => setTimeout(resolve, 20));
      session.cancel();
      const cancelMs = performance.now() - started;
      if (await pending || session.takeCandidate(oldId)) throw new Error('Cancelled candidate escaped');
      if (!await session.convert({ layout: { mode: 'full' }, assignments, stepsPerBeat: 1 })) throw new Error('Retry failed');
      if (session.getState().phase === 'confirming') await session.confirm(session.getState().summary.candidateId, true);
      if (!session.takeCandidate(session.getState().summary.candidateId)) throw new Error('Retry candidate missing');
      return { cancelMs, retry: true };
    }, midi(1200, 4));

    // 앱 연결 전에도 Vite의 module Worker production 변환을 실제로 검사한다.
    const bundle = await build({ configFile: false, logLevel: 'error', build: { write: false,
      rollupOptions: { input: 'src/import/midi/session.ts', preserveEntrySignatures: 'strict' } } });
    const outputs = (Array.isArray(bundle) ? bundle : [bundle]).flatMap(b => b.output);
    assert(outputs.some(file => /worker-.*\.js$/.test(file.fileName)), 'Production Worker chunk missing');
    const report = { node: process.version, browser: await browser.version(), results, cancellation,
      memoryNote: '25ms polling observed JS heap maximum, not guaranteed peak/RSS; worker termination and GC can miss samples. Build+delivery includes computation and clone, not isolated transfer cost.' };
    if (process.env.RESULT_PATH) writeFileSync(process.env.RESULT_PATH, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally { await browser.close(); await server.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
