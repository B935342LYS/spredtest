/** MIDI G1용 합성 부하 측정. 제품 변환기나 실제 MIDI 호환성 시험이 아니다. */
import { parseMidi } from 'midi-file';
import { validateScoreFile } from '../../src/core/score/score_validate';
import { createRuntimeDocument } from '../../src/core/score/create_runtime_document';
import { buildParsedDocument } from '../../src/core/parse/build_parsed_document';
import { analyzeDocument } from '../../src/core/analyze/analyze_full';
import { buildAnalyzedCanvasRenderInput } from '../../src/app/app_runtime';

/**
 * 고정 120 BPM/4분음표 박의 합성 ScoreFile을 만든다.
 * - 인수 : template : 검증된 기존 fixture
 * - 인수 : spec : 초·SPB·트랙당 화음 수·음 길이 조건
 * - 반환값 : 생성 셀 수가 예측 가능한 악보
 */
function makeScore(template, spec) {
  const score = structuredClone(template);
  score.globalLines.columnCount = spec.seconds * 2 * spec.spb;
  score.globalLines.cells.find(cell => cell.rowId === 'global-spb').rawText = String(spec.spb);
  for (const track of score.tracks) {
    track.cells = [];
    // 모든 대상에 같은 수의 성부를 배치하되 같은 트랙 내 음정은 구별한다.
    for (let voice = 0; voice < spec.voices; voice++) {
      const midi = 60 + voice;
      const row = score.layout.rowDefinitions.find(row => row.type === 'note' && row.midi === midi);
      const end = spec.silence ? Math.min(spec.spb, score.globalLines.columnCount) : score.globalLines.columnCount;
      for (let col = 0; col < end; col++) {
        track.cells.push({ rowId: row.rowId, col,
          rawText: col % (spec.noteColumns || end) === 0 ? row.displayLabel : '-' });
      }
    }
  }
  return score;
}

/**
 * 실제 제품의 구조 검사·인덱스·parser·analyzer·렌더 입력 비용을 분리한다.
 * - 인수 : score : 합성 후보
 * - 인수 : times : 단계별 측정 결과
 * - 반환값 : 참조 수명과 결과 검증에 사용할 산출물
 */
function pipeline(score, times) {
  const checked = measure(times, 'validate', () => validateScoreFile(score));
  if (!checked.ok) throw new Error(JSON.stringify(checked.error));
  const document = measure(times, 'index', () => createRuntimeDocument(score));
  const parsed = measure(times, 'parse', () => buildParsedDocument(document));
  const analysis = measure(times, 'analyze', () => analyzeDocument({ ...document, parsed }));
  const render = measure(times, 'renderInput', () => buildAnalyzedCanvasRenderInput(document, analysis));
  if (analysis.analysisIssues.length) throw new Error('Unexpected analysis issues');
  return { document, parsed, analysis, render };
}

/**
 * 동기 단계의 벽시계 시간을 기록한다.
 * - 인수 : times : 결과 객체
 * - 인수 : name : 단계명
 * - 인수 : work : 측정할 함수
 * - 반환값 : 함수 결과
 */
function measure(times, name, work) {
  const start = performance.now();
  const value = work();
  times[name] = performance.now() - start;
  return value;
}

/**
 * 현재 문서를 유지한 상태에서 후보 생성과 JSON 왕복을 측정한다.
 * - 인수 : template : 기본 fixture
 * - 인수 : spec : 실험 조건
 * - 반환값 : 단계별 시간, 셀 수, JSON 크기 및 타이머 지연
 */
async function runScore(template, spec) {
  const current = pipeline(makeScore(template, { seconds: 300, spb: 4, voices: 1, noteColumns: 4 }), {});
  const times = {};
  const heapBefore = performance.memory?.usedJSHeapSize;
  let timerDelayMs;
  const scheduled = performance.now();
  const heartbeat = new Promise(resolve => setTimeout(() => { timerDelayMs = performance.now() - scheduled; resolve(); }, 0));
  const score = measure(times, 'generate', () => makeScore(template, spec));
  const cells = score.tracks.reduce((sum, track) => sum + track.cells.length, 0);
  const expected = 3 * spec.voices * (spec.silence ? spec.spb : spec.seconds * 2 * spec.spb);
  if (cells !== expected) throw new Error('Unexpected cell count');
  const candidate = pipeline(score, times);
  const json = measure(times, 'stringify', () => JSON.stringify(score));
  const bytes = measure(times, 'utf8', () => new TextEncoder().encode(json).byteLength);
  const reloaded = measure(times, 'jsonParse', () => JSON.parse(json));
  const reloadCheck = measure(times, 'reloadValidate', () => validateScoreFile(reloaded));
  if (!reloadCheck.ok) throw new Error('Roundtrip structure failed');
  const notes = candidate.analysis.trackResults.flatMap(track => track.events).filter(event => event.eventKind === 'note').length;
  const expectedNotes = spec.silence || !spec.noteColumns ? 3 * spec.voices : 3 * spec.voices * Math.ceil(score.globalLines.columnCount / spec.noteColumns);
  if (notes !== expectedNotes) throw new Error(`Note count ${notes} != ${expectedNotes}`);
  // CDP로 측정 직후 힙을 조회할 때 현재/후보/JSON/왕복 사본이 살아 있게 한다.
  globalThis.__retained = { current, candidate, json, reloaded };
  const heapAfter = performance.memory?.usedJSHeapSize;
  await heartbeat;
  return { spec, columns: score.globalLines.columnCount, cells, notes, bytes, times, timerDelayMs, heapBefore, heapAfter };
}

/**
 * 같은 해독을 주 스레드 또는 Worker에서 실행하고 타이머 반응을 비교한다.
 * - 인수 : bytes : 합성 SMF 바이트
 * - 인수 : workerMode : Worker 사용 여부
 * - 인수 : cancel : 실행 시작 통지를 받은 뒤 종료할지 여부
 * - 반환값 : 해독 시간, 응답 횟수, 종료 지연
 */
async function runMidi(bytes, workerMode, cancel = false) {
  const data = new Uint8Array(bytes);
  let pulses = 0;
  const timer = setInterval(() => pulses++, 10);
  const start = performance.now();
  try {
    if (!workerMode) {
      const t = performance.now();
      const parsed = parseMidi(data);
      return { wallMs: performance.now() - start, parseMs: performance.now() - t, pulses,
        events: parsed.tracks.reduce((sum, track) => sum + track.length, 0) };
    }
    const worker = new Worker('/worker.js');
    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = event => reject(new Error(event.message));
        worker.onmessage = event => {
          if (event.data.started) {
            if (cancel) {
              const t = performance.now();
              worker.terminate();
              resolve({ cancelled: true, terminateCallMs: performance.now() - t, wallMs: performance.now() - start, pulses });
            }
          } else resolve({ ...event.data, wallMs: performance.now() - start, pulses });
        };
        worker.postMessage(data.buffer, [data.buffer]);
      });
    } finally { worker.terminate(); }
  } finally { clearInterval(timer); }
}

globalThis.__g1 = { runScore, runMidi };
