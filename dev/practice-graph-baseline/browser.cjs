/** 현재 Canvas Trend의 최초 구성·강제 layout 비용을 고정 fixture로 측정한다. */
const assert = require('node:assert/strict');
const { writeFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

/**
 * 실제 앱 CSS 아래 결과창 그래프를 구성한다.
 * - 인수 : 없음 (TEST_URL, CHROME_PATH, PLAYWRIGHT_MODULE)
 * - 반환값 : 완료 Promise
 */
async function main() {
  const destination = join(__dirname, process.argv.includes('--capture') ? 'browser-baseline.json' : 'browser-latest.json');
  if (process.argv.includes('--capture') && existsSync(destination)) throw new Error('기준선 자동 덮어쓰기 금지');
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5199/', { waitUntil: 'networkidle' });
    const measured = await page.evaluate(async () => {
      const { baselineFixtures } = await import('/dev/practice-graph-baseline/fixtures.ts');
      const { createPracticeGraphSession } = await import('/src/app/game/graph/practice_graph_session.ts');
      const { renderPracticeGraph } = await import('/src/app/game/graph/render/practice_graph_ui.ts');
      document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
      const dialog = document.querySelector('#practice-result');
      dialog.showModal();
      const results = [];
      for (const fixture of baselineFixtures()) {
        const run = createPracticeGraphSession(fixture.timeline, fixture.mode);
        for (const item of fixture.observations) run.observe(item.seconds, item.sample);
        const data = run.finish();
        const renderMs = [], layoutMs = [];
        // 예열 1회 후 5회, 그래프 수집·종료는 화면 측정에서 제외한다.
        for (let i = -1; i < 5; i++) {
          const start = performance.now(); renderPracticeGraph(dialog, data);
          const rendered = performance.now(); dialog.getBoundingClientRect();
          const laidOut = performance.now();
          if (i >= 0) { renderMs.push(rendered - start); layoutMs.push(laidOut - rendered); }
        }
        results.push({ name: fixture.name, renderMs, forcedLayoutMs: layoutMs,
          graphElements: dialog.querySelectorAll('.practice-graph *').length,
          chartHeight: dialog.querySelector('.practice-graph-chart')?.getBoundingClientRect().height ?? null });
      }
      dialog.close();
      return { results };
    });
    // close 이벤트는 다음 이벤트 순서에서 전달되므로 실제 정리 완료를 기다린다.
    await page.waitForFunction(() => document.querySelectorAll('.practice-graph').length === 0);
    assert.deepEqual(errors, []);
    const report = { recordedAt: new Date().toISOString(), browser: browser.version(), viewport: { width: 1280, height: 900 },
      scope: 'Headless Chrome, Vite dev, Canvas Trend setup/draw and forced layout; excludes paint/composite completion, microphone, realtime frames, heap/GC measurement. Historical baseline used SVG.', ...measured };
    writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
