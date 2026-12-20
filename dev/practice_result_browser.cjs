/** 현재 악보와 분리된 결과창 재사용과 화면 수명을 검사한다. */
const assert = require('node:assert/strict');

/** 결과 A를 악보 B에서 재열람한다. - 인수 : page : 실제 앱 브라우저. - 반환값 : 검사 완료 Promise. */
async function testPracticeResult(page) {
  const checked = await page.evaluate(async () => {
    const { collectAppDom } = await import('/src/app/app_dom.ts');
    const { openPracticeResultDialog } = await import('/src/app/game/result/practice_result_ui.ts');
    const { buildPracticeResult, createPracticeStartConditions } = await import('/src/app/game/result/practice_result_builder.ts');
    const dom = collectAppDom(), app = window.__graphApp, saved = app.getState(), result = window.__practiceResult;
    const before = structuredClone(result), graph = result.graph.kind === 'data' ? result.graph.data : null;
    dom.practiceResultDialog.close();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    app.setState({ ...saved, practiceJudgeMode: 'pro', document: { ...saved.document,
      score: { ...saved.document.score, musicData: { ...saved.document.score.musicData, musicTitle: 'Other score B' } } } });
    openPracticeResultDialog(dom, result);
    const matches = dom.resultTitle.textContent === result.title && dom.resultMode.textContent === 'Standard' && dom.resultScore.textContent === String(result.totalScore);
    for (const mode of ['easy', 'standard', 'pro', 'easy', 'standard']) {
      const built = buildPracticeResult(createPracticeStartConditions({ ...result, mode }),
        { ...saved.gameMode.summary, score: 100.4 }, { kind: 'missing' });
      openPracticeResultDialog(dom, built);
      if (dom.resultTimingAccuracy.parentElement.hidden !== (mode === 'easy')) throw new Error('stale timing visibility');
      if (dom.resultScore.textContent !== String({ easy: 80, standard: 100, pro: 151 }[mode])) throw new Error('final score mismatch');
    }
    const broken = buildPracticeResult(result, saved.gameMode.summary, { kind: 'data', data: { ...graph, rows: { ...graph.rows, extra: null } } });
    openPracticeResultDialog(dom, broken);
    const errorVisible = /failed/.test(dom.practiceResultDialog.querySelector('.practice-graph-message').textContent);
    const scorePreserved = dom.resultScore.textContent === String(result.totalScore);
    app.setState(saved); openPracticeResultDialog(dom, result);
    return { matches, errorVisible, scorePreserved, unchanged: JSON.stringify(result) === JSON.stringify(before) };
  });
  assert.deepEqual(checked, { matches: true, errorVisible: true, scorePreserved: true, unchanged: true });
}
module.exports = { testPracticeResult };
