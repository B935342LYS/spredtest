/** 로컬 Chrome과 격리된 midi-file 평가 의존성으로 G1 합성 시험을 실행한다. */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '../..');
const output = path.resolve(process.argv[2] || path.join(root, '../.agents/tmp/midi-g1-20261211'));
const midiPath = process.env.MIDI_FILE_MODULE || path.join(root, '../.agents/tmp/midi-library-eval-20261211/node_modules/midi-file');
const { writeMidi } = require(midiPath);
const chromePath = process.env.BROWSER_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const cpuRate = Number(process.env.CPU_RATE || 1);

/**
 * CDP WebSocket 요청과 응답을 연결한다.
 * - 인수 : url : 로컬 Chrome debugger URL
 * - 반환값 : send/close를 가진 연결
 */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0;
  const pending = new Map();
  socket.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (!msg.id) return;
    const task = pending.get(msg.id);
    if (!task) return;
    pending.delete(msg.id);
    clearTimeout(task.timeout);
    msg.error ? task.reject(new Error(JSON.stringify(msg.error))) : task.resolve(msg.result);
  };
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 60000);
        pending.set(id, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

/**
 * 생성 fixture를 해독하고 실제 제품 파이프라인의 합성 부하를 Chrome에서 측정한다.
 * - 인수 : 없음 (출력 경로 및 환경 변수 사용)
 * - 반환값 : 완료 Promise
 */
async function main() {
  fs.mkdirSync(output, { recursive: true });
  const options = { bundle: true, write: false, platform: 'browser', format: 'iife', alias: { 'midi-file': midiPath }, logLevel: 'silent' };
  const bundle = (await build({ ...options, entryPoints: [path.join(__dirname, 'probe.js')] })).outputFiles[0].text;
  const worker = (await build({ ...options, stdin: { contents: `import {parseMidi} from 'midi-file'; onmessage=e=>{postMessage({started:true});const t=performance.now();const p=parseMidi(new Uint8Array(e.data));postMessage({parseMs:performance.now()-t,events:p.tracks.reduce((n,t)=>n+t.length,0)});};`, resolveDir: root } })).outputFiles[0].text;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', req.url.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.end(req.url === '/probe.js' ? bundle : req.url === '/worker.js' ? worker : '<script src="/probe.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = fs.mkdtempSync(path.join(output, 'chrome-'));
  const child = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--enable-precise-memory-info', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let cdp;
  try {
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile) && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 100));
    const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    cdp = await connect(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    const evaluate = async expression => {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    for (let i = 0; i < 100 && !await evaluate('Boolean(globalThis.__g1)'); i++) await new Promise(resolve => setTimeout(resolve, 100));
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    const template = fs.readFileSync(path.join(root, 'dev/test_cases/minimal-valid-score.json'), 'utf8');
    const report = { runtime: process.version, browser: await cdp.send('Browser.getVersion'), cpu: os.cpus()[0].model, cpuRate,
      memoryBytes: os.totalmem(), midiVersion: require(path.join(midiPath, 'package.json')).version,
      bundleSha256: createHash('sha256').update(bundle).digest('hex'), workerSha256: createHash('sha256').update(worker).digest('hex'),
      runnerSha256: createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),
      scope: 'Synthetic fixed 120 BPM; browser pipeline excludes Canvas draw, audio preparation and product MIDI normalization. No real DAW files. Heap snapshots are retained live estimates, not peak memory.', scores: [], midi: [] };
    const cases = [
      { name: '5m-quarter', seconds: 300, spb: 4, voices: 1, noteColumns: 4 },
      { name: '20m-hold', seconds: 1200, spb: 4, voices: 1 },
      { name: '20m-chord-spb12', seconds: 1200, spb: 12, voices: 4 },
      { name: '60m-silence', seconds: 3600, spb: 4, voices: 1, silence: true },
      { name: '5m-spb96', seconds: 300, spb: 96, voices: 1 },
    ];
    // 한 번 워밍업 후 같은 조건을 세 번 수행한다. 매번 현재 5분 악보를 별도 보유한다.
    await evaluate(`__g1.runScore(${template},${JSON.stringify(cases[0])})`);
    for (const spec of cases) {
      for (let repeat = 0; repeat < 3; repeat++) {
        await evaluate('globalThis.__retained = null');
        await cdp.send('HeapProfiler.collectGarbage');
        const result = await evaluate(`__g1.runScore(${template},${JSON.stringify(spec)})`);
        result.liveHeap = await cdp.send('Runtime.getHeapUsage');
        report.scores.push(result);
        console.log(`${spec.name} #${repeat + 1}: ${result.cells} cells, ${result.timerDelayMs.toFixed(1)} ms blocked`);
      }
    }
    await evaluate('globalThis.__retained = null');
    // 많은 CC로 짧지만 이벤트 밀도가 높은 독립 해독 부하를 만든다.
    for (const count of [10000, 100000, 500000]) {
      const events = Array.from({ length: count }, (_, i) => ({ deltaTime: i % 100 === 0 ? 1 : 0, type: 'controller', channel: 0, controllerType: 1, value: i % 128 }));
      events.push({ deltaTime: 0, meta: true, type: 'endOfTrack' });
      const bytes = writeMidi({ header: { format: 0, numTracks: 1, ticksPerBeat: 480 }, tracks: [events] });
      await evaluate(`globalThis.__midiBytes = ${JSON.stringify(bytes)}`);
      for (let repeat = 0; repeat < 3; repeat++) {
        for (const mode of ['main', 'worker', 'cancel']) {
          const result = await evaluate(`__g1.runMidi(__midiBytes,${mode !== 'main'},${mode === 'cancel'})`);
          if (mode !== 'cancel' && result.events !== count + 1) throw new Error('MIDI event count mismatch');
          report.midi.push({ count, bytes: bytes.length, mode, repeat, ...result });
        }
      }
      console.log(`MIDI ${count} events: main/worker/cancel complete`);
    }
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
  } finally {
    if (cdp) { await cdp.send('Browser.close').catch(() => {}); cdp.close(); }
    child.kill();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
