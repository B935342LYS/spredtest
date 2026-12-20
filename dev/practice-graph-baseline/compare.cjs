/** 동일 Chrome/입력에서 기준 커밋과 현재 그래프의 비용·해제·이벤트 지연을 비교한다. */
const { execFileSync, spawn } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { cpus } = require('node:os');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const project = resolve(__dirname, '../..'), workspace = resolve(project, '..');
const temporary = join(workspace, '.agents/tmp/practice-perf');
const commit = 'b371e2c27f5e6f72339c1c62a7fcc74575f4c262';

/** 기준 모듈을 격리 추출한다. 작업 트리는 변경하지 않는다. - 인수 : 없음. - 반환값 : Vite 설정 경로. */
function prepare() {
  mkdirSync(temporary, { recursive: true });
  writeFileSync(join(temporary, 'package.json'), JSON.stringify({ type: 'module' }));
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, 'regression-code/src/app/game'], { cwd: workspace, encoding: 'utf8' }).trim().split('\n');
  for (const path of files.filter(path => /\/practice_graph_[^/]+\.ts$/.test(path))) {
    writeFileSync(join(temporary, path.split('/').at(-1)), execFileSync('git', ['show', `${commit}:${path}`], { cwd: workspace }));
  }
  const css = execFileSync('git', ['show', `${commit}:regression-code/styles/practice-dialog.css`], { cwd: workspace, encoding: 'utf8' });
  writeFileSync(join(temporary, 'legacy.css'), css.split('.practice-result-form')[0]);
  const config = join(temporary, 'vite.config.mjs');
  writeFileSync(config, `export default ${JSON.stringify({ root: project, server: { host: '127.0.0.1', fs: { allow: [workspace] } } })};`);
  return config;
}

/** 분포를 요약한다. - 인수 : values : 원시 ms. - 반환값 : 중앙값/p95/최대. */
function distribution(values) {
  const a = [...values].sort((x,y) => x-y);
  return { median: a[Math.floor(a.length / 2)] ?? 0, p95: a[Math.min(a.length - 1, Math.ceil(a.length * .95) - 1)] ?? 0, max: a.at(-1) ?? 0 };
}

/** 브라우저 비교를 실행하고 원자료를 보존한다. - 인수 : 없음. - 반환값 : 완료 Promise. */
async function main() {
  const config = prepare(), tag = process.env.PERF_TAG || 'latest';
  assert.match(tag, /^[a-z0-9-]+$/);
  const server = spawn(process.execPath, [join(project, 'node_modules/vite/bin/vite.js'), '--config', config, '--port', '5199', '--strictPort'],
    { cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', b => { serverLog += b; }); server.stderr.on('data', b => { serverLog += b; });
  let browser;
  try {
    for (let i = 0; i < 100 && !serverLog.includes('Local:'); i++) {
      if (server.exitCode !== null) throw new Error(serverLog);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.match(serverLog, /Local:/);
    browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    await page.goto('http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
    const cdp = await page.context().newCDPSession(page);
    const prefix = '/@fs/' + temporary.replaceAll('\\', '/');
    await page.evaluate(async prefix => {
      const legacy = await import(`${prefix}/practice_graph_session.ts`);
      const legacyUi = await import(`${prefix}/practice_graph_ui.ts`);
      const current = await import('/src/app/game/graph/practice_graph_session.ts');
      const currentUi = await import('/src/app/game/graph/render/practice_graph_ui.ts');
      const fixtures = await import('/dev/practice-graph-baseline/fixtures.ts');
      const style = document.createElement('style'); document.head.append(style);
      const oldCss = await (await fetch(`${prefix}/legacy.css`)).text();
      document.querySelectorAll('dialog[open]').forEach(d => d.close());
      window.__perf = { variants: { legacy: { ...legacy, ...legacyUi }, current: { ...current, ...currentUi } }, fixtures, style, oldCss };
    }, prefix);
    const report = { recordedAt: new Date().toISOString(), browser: browser.version(), node: process.version, cpu: cpus()[0].model,
      baselineCommit: commit, currentCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim(),
      currentWorkingDiff: execFileSync('git', ['diff', '--stat'], { cwd: workspace, encoding: 'utf8' }).trim(),
      viewport: { width: 1280, height: 900, dpr: 1 }, warmups: 2, repeats: 7,
      scope: 'Synthetic prebuilt judge samples; graph only, no microphone/target search/audio. Dev modules, headless Chrome. JS time and next RAF are not GPU completion. Forced-GC heap excludes DOM/native Canvas buffers; typed-array bytes reported separately. CPU throttle is simulation, not a low-end device.', results: [] };
    for (const rate of [1, 4]) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate });
      for (const count of [1800, 36000, 72000, 216000]) {
        await page.evaluate(count => { window.__perf.fixture = window.__perf.fixtures.createBaselineFixture(`count-${count}`, count, 'standard'); }, count);
        for (const variant of ['legacy', 'current']) {
          const row = { rate, count, variant, runs: [] };
          // 개선 전 긴 경로의 반복 정지는 이미 확인했다. 비싼 스트레스 사례는 제한 횟수를 명시한다.
          if (tag === 'before' && variant === 'current' && rate === 4 && count === 216000) {
            report.results.push({ ...row, skipped: 'Unthrottled long-path stall already established; avoid repeated multi-second stalls.' }); continue;
          }
          const repeats = tag === 'before' && variant === 'current' && count >= 72000 ? (count === 216000 ? 1 : 3) : 7;
          const warmups = repeats === 7 ? 2 : 0;
          row.repeats = repeats; row.warmups = warmups;
          for (let repeat = -warmups; repeat < repeats; repeat++) {
            const run = await page.evaluate(async variant => {
              const p = window.__perf, api = p.variants[variant], f = p.fixture;
              p.style.textContent = variant === 'legacy' ? p.oldCss : '';
              const session = api.createPracticeGraphSession(f.timeline, f.mode);
              let before = performance.now();
              for (const o of f.observations) session.observe(o.seconds, o.sample);
              const observeMs = performance.now() - before, record = session.getRecordStats?.() ?? null;
              before = performance.now(); const data = session.finish(); const finishMs = performance.now() - before;
              const dtoBytes = [...Object.values(data.rows), ...Object.values(data.features)].reduce((n,a) => n+a.byteLength, 0) +
                (data.scatter ? 16 * (data.scatter.pitch.originalCount + data.scatter.timing.originalCount) : 0);
              const cancelled = api.createPracticeGraphSession(f.timeline, f.mode);
              for (const o of f.observations) cancelled.observe(o.seconds, o.sample);
              before = performance.now(); cancelled.dispose(); const disposeMs = performance.now() - before;
              const dialog = document.querySelector('#practice-result');
              dialog.showModal(); before = performance.now(); api.renderPracticeGraph(dialog, data); dialog.getBoundingClientRect();
              const renderMs = performance.now() - before;
              const elements = dialog.querySelectorAll('.practice-graph *').length;
              const canvas = dialog.querySelector('canvas'), canvasBytes = canvas ? canvas.width * canvas.height * 4 : 0;
              const nextFrame = () => new Promise(resolve => requestAnimationFrame(resolve));
              await nextFrame(); await nextFrame();
              const switchMs = {};
              if (variant === 'current') {
                const select = dialog.querySelector('.practice-graph-select');
                for (const view of ['pitch', 'timing', 'trend']) {
                  before = performance.now(); select.value = view; select.dispatchEvent(new Event('change'));
                  // 앞서 예약한 draw가 같은 RAF에서 실행된 뒤 측정한다.
                  await nextFrame(); switchMs[view] = performance.now() - before;
                }
              }
              const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }));
              before = performance.now(); dialog.close(); await closed;
              const closeMs = performance.now() - before;
              if (dialog.querySelector('.practice-graph')) throw new Error('close retained graph');
              if (variant === 'current' && canvas.width !== 0) throw new Error('close retained canvas');
              return { observeMs, finishMs, disposeMs, renderMs, switchMs, closeMs, elements, canvasBytes, dtoBytes, record };
            }, variant);
            if (repeat >= 0) row.runs.push(run);
          }
          row.summary = Object.fromEntries(['observeMs','finishMs','disposeMs','renderMs','closeMs'].map(k => [k, distribution(row.runs.map(r => r[k]))]));
          if (variant === 'current') row.switchSummary = Object.fromEntries(['pitch','timing','trend'].map(k => [k, distribution(row.runs.map(r => r.switchMs[k]))]));
          report.results.push(row);
          writeFileSync(join(__dirname, `compare-${tag}.json`), JSON.stringify(report, null, 2) + '\n');
          console.log(JSON.stringify({ rate, count, variant, summary: row.summary, switches: row.switchSummary }));
        }
      }
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    await cdp.send('Profiler.enable'); await cdp.send('Profiler.start');
    await page.evaluate(() => {
      const p = window.__perf;
      for (let i=0;i<5;i++) { const s=p.variants.current.createPracticeGraphSession(p.fixture.timeline,p.fixture.mode); for(const o of p.fixture.observations) s.observe(o.seconds,o.sample); s.finish(); }
    });
    const { profile } = await cdp.send('Profiler.stop');
    report.cpuProfile = profile.nodes.filter(n=>n.hitCount).sort((a,b)=>b.hitCount-a.hitCount).slice(0,25).map(n=>({function:n.callFrame.functionName,url:n.callFrame.url,line:n.callFrame.lineNumber+1,hits:n.hitCount}));
    // 합성 입력을 나눠 투입하며 RAF 간격과 개별 observe 상위 지연을 측정한다.
    report.paced = [];
    for (const variant of ['legacy','current']) {
      report.paced.push(await page.evaluate(async variant => {
        const p = window.__perf, f = p.fixtures.createBaselineFixture('paced', 1800, 'standard'), api = p.variants[variant];
        const s = api.createPracticeGraphSession(f.timeline, f.mode), calls = [], frames = [];
        let previous = performance.now();
        for (let i = 0; i < f.observations.length; i += 10) {
          await new Promise(resolve => requestAnimationFrame(resolve)); const now = performance.now(); frames.push(now-previous); previous = now;
          for (const o of f.observations.slice(i,i+10)) { const t = performance.now(); s.observe(o.seconds,o.sample); calls.push(performance.now()-t); }
        }
        s.dispose(); return { variant, calls, frames };
      }, variant));
    }
    // 강제 GC 후 그래프 수집/결과/반복 열기/해제의 JS heap과 별도 ArrayBuffer 크기를 측정한다.
    report.memory = [];
    await page.evaluate(() => { window.__perf.fixture = window.__perf.fixtures.createBaselineFixture('heap',72000,'standard'); });
    for (const variant of ['legacy','current']) {
      const samples = [];
      for (const phase of ['base','collect','finish','cycles','release']) {
        await page.evaluate(async ({variant,phase}) => {
          const p = window.__perf, api = p.variants[variant];
          if (phase === 'collect') { p.session = api.createPracticeGraphSession(p.fixture.timeline,p.fixture.mode); for (const o of p.fixture.observations) p.session.observe(o.seconds,o.sample); }
          if (phase === 'finish') { p.data = p.session.finish(); p.session.dispose(); p.session = null; }
          if (phase === 'cycles') {
            p.style.textContent = variant === 'legacy' ? p.oldCss : '';
            const d = document.querySelector('#practice-result');
            for (let i=0;i<20;i++) {
              d.showModal(); api.renderPracticeGraph(d,p.data);
              if (variant === 'current') for (const v of ['pitch','timing','trend']) { const select=d.querySelector('select'); select.value=v; select.dispatchEvent(new Event('change')); await new Promise(resolve=>requestAnimationFrame(resolve)); }
              const closed = new Promise(resolve=>d.addEventListener('close',resolve,{once:true})); d.close(); await closed;
            }
          }
          if (phase === 'release') { p.data = null; p.session = null; }
        }, {variant,phase});
        await cdp.send('HeapProfiler.collectGarbage');
        samples.push({ phase, ...await cdp.send('Runtime.getHeapUsage') });
      }
      report.memory.push({ variant, samples });
    }
    for (const row of report.paced) row.summary = { calls: distribution(row.calls), frames: distribution(row.frames) };
    writeFileSync(join(__dirname, `compare-${tag}.json`), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ paced: report.paced.map(r=>({ variant:r.variant,summary:r.summary })), memory:report.memory }));
  } finally { await browser?.close(); server.kill(); }
}
main().catch(e => { console.error(e); process.exitCode=1; });
