/** 실제 브라우저에서 전체 MP3의 decode 길이·시작 좌표와 중간 재생을 검증한다. */
const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/** Vite 개발 서버와 보관 원본으로 디코딩 결과를 비교한다.
 * - 인수 : 없음. TEST_URL, CHROME_PATH, PLAYWRIGHT_MODULE, RESULT_PATH 환경변수 사용 가능
 * - 반환값 : 없음. 검사 실패 시 비정상 종료
 */
async function main() {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage();
    page.on('requestfailed', request => console.error(`Request failed: ${request.url()} ${request.failure()?.errorText}`));
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5197/');
    const result = await page.evaluate(async () => {
      const manifest = await (await fetch('audio/vsco-upright/v1/manifest.json')).json();
      const context = new OfflineAudioContext(2, 1, 44100);
      const results = [];
      for (const sample of manifest.samples) {
        const mp3Bytes = await (await fetch(`audio/vsco-upright/v1/${sample.file}`)).arrayBuffer();
        const start = performance.now();
        const decoded = await context.decodeAudioData(mp3Bytes);
        const decodeMs = performance.now() - start;
        const sourceUrl = `dev/timbre-assets/vsco-upright/v1/${sample.sourcePath.split('/').map(encodeURIComponent).join('/')}`;
        const original = await context.decodeAudioData(await (await fetch(sourceUrl)).arrayBuffer());
        const a = original.getChannelData(0);
        const b = decoded.getChannelData(0);
        // 시작 0.2초의 32-frame 에너지 창을 비교해 부호/손실 압축의 미세 차이를 줄인다.
        const count = Math.floor(44100 * 0.2 / 32);
        const envelopes = [a, b].map(data => Array.from({ length: count }, (_, i) => {
          let square = 0;
          for (let j = 0; j < 32; j++) square += data[i * 32 + j] ** 2;
          return Math.sqrt(square / 32);
        }));
        let bestLag = 0;
        let bestCorrelation = -Infinity;
        for (let lag = -64; lag <= 64; lag++) {
          let dot = 0, aa = 0, bb = 0;
          // 모든 후보에 같은 길이/구간을 사용한다.
          for (let i = 64; i < count - 64; i++) {
            const x = envelopes[0][i], y = envelopes[1][i + lag];
            dot += x * y; aa += x * x; bb += y * y;
          }
          const correlation = dot / Math.sqrt(aa * bb);
          if (correlation > bestCorrelation) { bestLag = lag; bestCorrelation = correlation; }
        }
        // 중간 offset에서 시작한 출력이 이미 디코딩된 같은 구간을 읽는지 확인한다.
        const render = new OfflineAudioContext(2, 4096, 44100);
        const node = render.createBufferSource();
        node.buffer = decoded;
        node.connect(render.destination);
        const offsetFrames = Math.floor(decoded.length / 2);
        node.start(0, offsetFrames / 44100);
        const rendered = await render.startRendering();
        let maxError = 0;
        for (let ch = 0; ch < 2; ch++) for (let i = 0; i < 4096; i++) {
          maxError = Math.max(maxError, Math.abs(rendered.getChannelData(ch)[i] - decoded.getChannelData(ch)[offsetFrames + i]));
        }
        results.push({ rootMidi: sample.rootMidi, frames: decoded.length, expectedFrames: sample.frames,
          channels: decoded.numberOfChannels, sampleRate: decoded.sampleRate, decodeMs,
          onsetLagFrames: bestLag * 32, onsetCorrelation: bestCorrelation, resumeMaxError: maxError });
      }
      return { userAgent: navigator.userAgent, results };
    });
    // 실제 bank의 기본 decoder·상대 URL·공유 요청·해제/재사용을 브라우저에서 확인한다.
    result.bank = await page.evaluate(async () => {
      const { createSampleBank, PIANO_SAMPLES, SAMPLE_PREPARATION_TIMEOUT_MS } = await import('/src/audio/sample_bank.ts');
      let requests = 0;
      const bank = createSampleBank({ fetch: (...args) => { requests++; return fetch(...args); } });
      const selected = PIANO_SAMPLES.slice(0, 3);
      const started = performance.now();
      const [first, second] = await Promise.all([bank.prepare(selected), bank.prepare(selected)]);
      const readyMs = performance.now() - started;
      const shared = first.getBuffer(selected[0]) === second.getBuffer(selected[0]);
      const used = bank.getStats();
      first.release();
      const stillProtected = second.getBuffer(selected[0]) !== undefined;
      second.release();
      const unused = bank.getStats();
      const reused = await bank.prepare(selected);
      reused.release(); bank.dispose();
      return { requests, shared, stillProtected, readyMs, used, unused, final: bank.getStats(), timeoutMs: SAMPLE_PREPARATION_TIMEOUT_MS };
    });
    assert.equal(result.bank.requests, 3);
    assert(result.bank.shared && result.bank.stillProtected);
    assert.equal(result.bank.used.buffers, 3);
    assert.equal(result.bank.unused.unusedBytes, result.bank.used.usedBytes);
    assert.deepEqual(result.bank.final, { buffers: 0, pending: 0, usedBytes: 0, unusedBytes: 0 });
    assert.equal(result.bank.timeoutMs, 60000);
    if (process.env.RESULT_PATH) writeFileSync(process.env.RESULT_PATH, JSON.stringify(result, null, 2) + '\n');
    assert.equal(result.results.length, 23);
    for (const row of result.results) {
      assert.equal(row.frames, row.expectedFrames, `Decode length: ${row.rootMidi}`);
      assert.equal(row.channels, 2);
      assert.equal(row.sampleRate, 44100);
      assert(Math.abs(row.onsetLagFrames) <= 32, `Onset shift: ${JSON.stringify(row)}`);
      assert(row.onsetCorrelation > 0.95, `Onset correlation: ${JSON.stringify(row)}`);
      assert(row.resumeMaxError < 0.0001, `Resume offset: ${JSON.stringify(row)}`);
    }
    console.log(JSON.stringify(result, null, 2));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
