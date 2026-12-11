/**
 * 단계 0: 수기 기대 ScoreFile의 기존 파이프라인 호환성과 정책 산술을 검사한다.
 * MIDI 변환기/후보 탐색/Worker/UI 구현의 성공을 판정하는 테스트가 아니다.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRuntimeDocument } from '../src/core/score/create_runtime_document';
import { validateScoreFile } from '../src/core/score/score_validate';
import { buildParsedDocument } from '../src/core/parse/build_parsed_document';
import { analyzeDocument } from '../src/core/analyze/analyze_full';
import type { TimeFraction } from '../src/core/analyze/types';
import { createTickTimeMapper } from '../src/audio/tick_time_mapper';
import type { NoteRowDefinition, ScoreFile } from '../src/core/score/types';
import { MAX_CELL_RAW_TEXT_LENGTH, allowLargeScoreOperation } from '../src/core/score/score_limits';
import {
  outputFixtures, rankingFixtures, sessionFixtures, denseFailureFixture,
  type Fraction, type OutputFixture, type RankedCandidate, type NoteInterval,
} from './midi-import-fixtures/contract_cases';

const template = JSON.parse(readFileSync(new URL('./test_cases/minimal-valid-score.json', import.meta.url), 'utf8')) as ScoreFile;
const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const candidateOrder = [1, 2, 3, 4, 6, 5, 7];

/** 테스트 산술의 정확한 유리수. 제품 타입/계산기를 정의하지 않는다. */
type Rational = readonly [bigint, bigint];

/**
 * fixture 유리수를 BigInt로 읽고 잘못된 기대값을 거부한다.
 * - 인수 : value : 수기 유리수
 * - 반환값 : 정확 비교용 유리수
 */
function rational(value: Fraction): Rational {
  assert(Number.isSafeInteger(value[0]) && Number.isSafeInteger(value[1]) && value[1] > 0);
  return [BigInt(value[0]), BigInt(value[1])];
}

/**
 * 반올림 없이 두 유리수의 순서를 비교한다.
 * - 인수 : left : 왼쪽 값
 * - 인수 : right : 오른쪽 값
 * - 반환값 : -1/0/1
 */
function compare(left: Rational, right: Rational): number {
  const difference = left[0] * right[1] - right[0] * left[1];
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/**
 * 정확한 유리수 합을 구한다.
 * - 인수 : left : 왼쪽 값
 * - 인수 : right : 오른쪽 값
 * - 반환값 : 합 (기약화 불필요)
 */
function add(left: Rational, right: Rational): Rational {
  return [left[0] * right[1] + right[0] * left[1], left[1] * right[1]];
}

/**
 * fixture 유리수를 시각 비교용 number로 읽는다.
 * - 인수 : value : 유리수
 * - 반환값 : 분자/분모
 */
function numeric(value: Fraction): number {
  rational(value);
  return value[0] / value[1];
}

/**
 * MIDI 0~127의 canonical 표시 문자열을 만든다. 사용자 라벨은 사용하지 않는다.
 * - 인수 : midi : MIDI 음정
 * - 반환값 : sharp+옥타브 이름
 */
function noteName(midi: number): string {
  return `${names[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

/**
 * canonical 음 이름의 음수 옥타브 기호를 기존 note 문법에 맞게 escape한다.
 * - 인수 : midi : MIDI 음정
 * - 반환값 : 표시 문자열이 아닌 저장 rawText의 머리
 */
function noteHead(midi: number): string { return noteName(midi).replaceAll('-', '\\-'); }

/**
 * 수기 예상 셀을 담을 독립 ScoreFile을 만든다. 원본 입력을 변환하지 않는다.
 * - 인수 : fixture : 기대 출력
 * - 반환값 : 전 음역 레이아웃과 필수 세 트랙을 가진 악보
 */
function expectedScore(fixture: OutputFixture): ScoreFile {
  const score = structuredClone(template);
  score.musicData = { musicTitle: 'Unknown', musicArtist: 'Unknown', musicGenre: 'Unknown', scoreWriter: 'Anonymous', comment: '',
    scoreDifficulty: { basic: 0, optional: 0, extra: 0 }, createdAt: '2000-01-01T00:00:00.000Z', updatedAt: '2000-01-01T00:00:00.000Z',
    youtube: { videoId: '', offsetMs: 0 } };
  score.instData = { family: 'custom', instName: 'MIDI', supportsOpen: false,
    strings: [{ stringId: 's1', stringName: 'MIDI', minMidi: 0, maxMidi: 127 }] };
  const globalRows = score.layout.rowDefinitions.filter(row => row.type === 'global');
  const noteRows: NoteRowDefinition[] = Array.from({ length: 128 }, (_, index) => {
    const midi = 127 - index;
    return { type: 'note', rowId: `s1-note-${midi}`, stringId: 's1', midi, height: 21, displayLabel: noteName(midi) };
  });
  score.layout = { baseColumnWidthPx: 21, rowDefinitions: [...globalRows, ...noteRows] };
  score.globalLines = { columnCount: fixture.expected.columns, cells: [
    { rowId: 'global-bpm', col: 0, rawText: fixture.expected.bpm ?? '120' },
    { rowId: 'global-bpb', col: 0, rawText: '4' },
    { rowId: 'global-spb', col: 0, rawText: '4' },
    { rowId: 'global-dyn', col: 0, rawText: '100' },
    ...(fixture.expected.bpmChanges ?? []).map(([col, rawText]) => ({ rowId: 'global-bpm', col, rawText })),
    ...(fixture.expected.bpbChanges ?? []).map(([col, rawText]) => ({ rowId: 'global-bpb', col, rawText })),
  ] };
  for (const track of score.tracks) { track.cells = []; track.trackName = track.trackId; }
  score.tracks[0].cells = fixture.expected.cells.map(([midi, col, rawText]) => ({ rowId: `s1-note-${midi}`, col, rawText }));
  return score;
}

/**
 * analyzer의 시간 분수가 fixture와 정확히 같은지 확인한다.
 * - 인수 : actual : analyzer 시간
 * - 인수 : expected : 기대 시간
 * - 반환값 : 없음; 불일치 시 실패
 */
function assertFraction(actual: TimeFraction, expected: Fraction): void {
  assert.equal(compare(rational([actual.numerator, actual.denominator]), rational(expected)), 0);
}

/**
 * 기대 ScoreFile을 기존 구조/parser/analyzer/audio 시간축으로 검사한다.
 * - 인수 : score : 생성한 기대 문서 또는 JSON 왕복 사본
 * - 인수 : fixture : 독립된 음 구간 기대값
 * - 반환값 : 없음
 */
function verifyOutput(score: ScoreFile, fixture: OutputFixture): void {
  const checked = validateScoreFile(score);
  assert(checked.ok, `${fixture.id}: structure ${JSON.stringify(checked)}`);
  const document = createRuntimeDocument(score);
  const parsed = buildParsedDocument(document);
  for (const cellsByCol of parsed.noteCellsByTrackAndCol.values()) {
    for (const entries of cellsByCol.values()) for (const entry of entries) {
      assert.notEqual(entry.parsedCell.kind, 'invalid', `${fixture.id}: note parser ${entry.rowId}@${entry.col}`);
    }
  }
  for (const entries of parsed.globalCellsByKindAndCol.values()) {
    for (const entry of entries.values()) assert.notEqual(entry.parsedCell.kind, 'invalid', `${fixture.id}: global parser`);
  }
  const analysis = analyzeDocument({ ...document, parsed });
  assert.deepEqual(analysis.analysisIssues, [], fixture.id);
  const events = analysis.trackResults.flatMap(track => track.events);
  const notes = events.filter(event => event.eventKind === 'note').sort((a, b) => a.sound.midi - b.sound.midi || fractionNumber(a.time.startTick) - fractionNumber(b.time.startTick));
  const expectedNotes = [...fixture.expected.notes].sort((a, b) => a[0] - b[0] || numeric(a[1]) - numeric(b[1]));
  assert.equal(notes.length, expectedNotes.length, `${fixture.id}: attacks`);
  notes.forEach((note, i) => {
    assert.equal(note.sound.midi, expectedNotes[i][0], fixture.id);
    assertFraction(note.time.startTick, expectedNotes[i][1]);
    assertFraction(note.time.endTick, expectedNotes[i][2]);
    assert(compare(rational(expectedNotes[i][1]), rational(expectedNotes[i][2])) < 0);
  });
  if (fixture.expected.rests) {
    const rests = events.filter(event => event.eventKind === 'rest');
    assert.equal(rests.length, fixture.expected.rests.length, `${fixture.id}: explicit slot rests`);
    rests.forEach((rest, i) => {
      assertFraction(rest.time.startTick, fixture.expected.rests![i][0]);
      assertFraction(rest.time.endTick, fixture.expected.rests![i][1]);
    });
  }
  const tuplets = events.filter(event => event.eventKind === 'tupletGroup');
  assert.deepEqual(tuplets.map(event => [event.headCell.col, event.divNum]), fixture.expected.tuplets ?? [], fixture.id);
  assert(!events.some(event => event.eventKind === 'tupletExtendGroup'), `${fixture.id}: orphan extension`);
  const mapper = createTickTimeMapper(analysis.timingTimeline);
  if (fixture.expected.durationSeconds !== undefined) {
    assert(Math.abs(mapper.getDurationSeconds() - fixture.expected.durationSeconds) < 1e-9, `${fixture.id}: output duration`);
  }
  if (fixture.sourceMidiTiming) {
    assert(mapper.getDurationSeconds() + 1e-9 >= fixture.sourceMidiTiming.durationSeconds, `${fixture.id}: no early end`);
    const originalEnd = Math.ceil(numeric(fixture.sourceEnd));
    const lastNoteEnd = Math.ceil(Math.max(...fixture.expected.notes.map(note => numeric(note[2]))));
    if (fixture.expected.columns > Math.max(originalEnd, lastNoteEnd)) {
      assert(mapper.tickToSeconds({ numerator: fixture.expected.columns - 1, denominator: 1 }) < fixture.sourceMidiTiming.durationSeconds,
        `${fixture.id}: padding must be minimal`);
    }
  }
  if (fixture.id === 'E05-source-output-time-separation') {
    assert.equal(mapper.tickToSeconds({ numerator: 1, denominator: 1 }), 0.25);
    assert.equal(mapper.tickToSeconds({ numerator: 2, denominator: 1 }), 0.5);
  }
}

/**
 * 정렬에만 사용하는 analyzer 시간 값.
 * - 인수 : value : 시간 분수
 * - 반환값 : 숫자 위치
 */
function fractionNumber(value: TimeFraction): number { return value.numerator / value.denominator; }

/**
 * 주어진 후보의 최대 정규화 오차와 합을 정확한 유리수로 구한다.
 * - 인수 : candidate : 수기 후보 오차
 * - 반환값 : max와 sum
 */
function candidateScore(candidate: RankedCandidate): { max: Rational; sum: Rational } {
  let max: Rational = [0n, 1n];
  let sum: Rational = [0n, 1n];
  for (const error of candidate.errors) {
    const col = rational(error.col);
    const ms = rational(error.ms);
    const colScore: Rational = [col[0] * 10n, col[1]];
    const msScore: Rational = [ms[0], ms[1] * 20n];
    const score = compare(colScore, msScore) >= 0 ? colScore : msScore;
    if (compare(score, max) > 0) max = score;
    sum = add(sum, score);
  }
  return { max, sum };
}

/**
 * 주어진 후보 목록의 순위를 검산한다. 실제 슬롯 후보를 생성하거나 탐색하지 않는다.
 * - 인수 : candidates : 이미 주어진 유효 후보
 * - 반환값 : 선택 ID와 정상/근사 모드
 */
function rankProvidedCandidates(candidates: readonly RankedCandidate[]) {
  const scored = candidates.map(candidate => ({ candidate, ...candidateScore(candidate) }));
  const normal = scored.filter(item => compare(item.max, [1n, 1n]) <= 0);
  const mode = normal.length > 0 ? 'normal' : 'approximate';
  const available = normal.length ? normal : scored;
  available.sort((a, b) => {
    // 정상은 후보 우선순위, 근사는 최대 오차를 먼저 비교한다.
    const maximum = mode === 'approximate' ? compare(a.max, b.max) : 0;
    const division = candidateOrder.indexOf(a.candidate.division) - candidateOrder.indexOf(b.candidate.division);
    const sum = compare(a.sum, b.sum);
    if (maximum || division || sum) return maximum || division || sum;
    for (let i = 0; i < Math.min(a.candidate.positions.length, b.candidate.positions.length); i++) {
      const order = compare(rational(a.candidate.positions[i]), rational(b.candidate.positions[i]));
      if (order) return order;
    }
    return a.candidate.positions.length - b.candidate.positions.length;
  });
  return { id: available[0].candidate.id, mode };
}

/**
 * 원본 칸 안의 후보 범위를 정확히 계산한다. 정수 위치는 이미 정확한 경계로 고정한다.
 * - 인수 : position : 원본 경계
 * - 반환값 : 포함할 칸 양 끝 또는 같은 정수 경계
 */
function boundaryWindow(position: Fraction): readonly [number, number] {
  const [numerator, denominator] = position;
  assert(numerator >= 0 && denominator > 0);
  return [Math.floor(numerator / denominator), Math.ceil(numerator / denominator)];
}

/**
 * 출력 fixture에서 원본 양수 음·유효 범위와 기대값 형식을 검사한다.
 * - 인수 : fixture : 수기 입력/출력
 * - 반환값 : 없음
 */
function verifyFixtureShape(fixture: OutputFixture): void {
  assert(Number.isSafeInteger(fixture.expected.columns) && fixture.expected.columns > 0);
  for (const [midi, start, end] of fixture.sourceNotes) {
    assert(Number.isInteger(midi) && midi >= 0 && midi <= 127);
    assert(compare(rational(start), rational(end)) < 0, fixture.id);
    assert(compare(rational(end), rational(fixture.sourceEnd)) <= 0, fixture.id);
  }
  for (const [, , rawText] of fixture.expected.cells) assert(rawText.length <= MAX_CELL_RAW_TEXT_LENGTH, fixture.id);
}

/**
 * 명시된 소수의 tempo/박자 구간을 직접 합산하여 수기 시간 기대값을 검산한다.
 * - 인수 : fixture : 원본 시간 입력이 있는 사례
 * - 반환값 : 없음; 제품 MIDI 정규화 구현과는 독립된 테스트 산술
 */
function verifySourceTiming(fixture: OutputFixture): void {
  const source = fixture.sourceMidiTiming;
  if (!source) return;
  const boundaries = [...new Set([0, source.endTick, ...source.tempo.map(event => event[0]), ...(source.meter ?? []).map(event => event[0])])].sort((a, b) => a - b);
  let endPosition: Rational = [0n, 1n];
  let seconds: Rational = [0n, 1n];
  // 끝 시각의 변화는 양수 길이 구간을 가지지 않으며 합산에 쓰이지 않는다.
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const delta = boundaries[i + 1] - start;
    const tempo = source.tempo.filter(event => event[0] <= start).at(-1)?.[1] ?? 500000;
    const denominator = source.meter?.filter(event => event[0] <= start).at(-1)?.[2] ?? 4;
    // SPB4: Δcol=Δtick/PPQ × meterDenominator/4 × 4.
    endPosition = add(endPosition, [BigInt(delta * denominator), BigInt(source.ppq)]);
    seconds = add(seconds, [BigInt(delta * tempo), BigInt(source.ppq) * 1000000n]);
  }
  assert.equal(compare(endPosition, rational(fixture.sourceEnd)), 0, `${fixture.id}: source position`);
  assert(Math.abs(Number(seconds[0]) / Number(seconds[1]) - source.durationSeconds) < 1e-12, `${fixture.id}: source duration`);
}

// 수기 기대 출력을 실제 parser/analyzer와 JSON 왕복으로 두 번 검사한다.
const ids = [...outputFixtures, ...rankingFixtures, ...sessionFixtures, denseFailureFixture].map(fixture => fixture.id);
assert.equal(new Set(ids).size, ids.length, 'Fixture IDs must be unique');
for (const fixture of outputFixtures) {
  verifyFixtureShape(fixture);
  verifySourceTiming(fixture);
  const score = expectedScore(fixture);
  verifyOutput(score, fixture);
  verifyOutput(JSON.parse(JSON.stringify(score)) as ScoreFile, fixture);
}
for (const fixture of rankingFixtures) {
  const expected = { id: fixture.expectedId, mode: fixture.expectedMode };
  assert.deepEqual(rankProvidedCandidates(fixture.candidates), expected, fixture.id);
  assert.deepEqual(rankProvidedCandidates([...fixture.candidates].reverse()), expected, `${fixture.id}: order independence`);
}

// 양자화 허용 오차와 원본/출력 tempo 시간축을 별도로 계산한다.
assert.equal(60_000 / (120 * 4), 125);
assert.equal(Math.min(0.1 * 125, 20), 12.5);
assert.equal(Math.min(0.1 * 1000, 20), 20);
assert.equal(0.4 * 125 + (1 - 0.4) * 250, 200);
assert.equal(1 * 250 - 200, 50);
assert.equal(1.8 * 125 + 0.2 * 250, 275);
assert.equal(1.8 * 125 + 0.2 * 62.5, 237.5);
assert.equal(60_000_000 / 500001, Number('119.99976000048'));
assert.equal(String(60_000_000 / 500001), '119.99976000048');

// 원래 칸을 벗어나 밀어내지 않고 정확한 경계는 고정한다.
assert.deepEqual(boundaryWindow([49, 50]), [0, 1]);
assert.deepEqual(boundaryWindow([101, 100]), [1, 2]);
assert.deepEqual(boundaryWindow([1, 1]), [1, 1]);
assert.equal(denseFailureFixture.notes.length, 8);
for (const division of candidateOrder) assert(denseFailureFixture.notes.length > division);
for (const [, start, end] of denseFailureFixture.notes) {
  assert(numeric(start) >= 0 && numeric(end) <= 1);
}

// 모든 음정과 분할에서 canonical 머리/연장 문자열을 검사한다. mixed slot도 각 slot의 최대 길이를 넘지 않는다.
let maxLength = 0;
for (let midi = 0; midi < 128; midi++) {
  for (const division of [2, 3, 4, 5, 6, 7]) {
    const head = `${noteHead(midi)}@n(${midi})`;
    const hold = `-@n(${midi})`;
    const rawText = `/${division}(${Array(division).fill(head).join('|')})`;
    maxLength = Math.max(maxLength, rawText.length, `/${division}(${Array(division).fill(hold).join('|')})`.length);
    const intervals: NoteInterval[] = Array.from({ length: division }, (_, i) => [midi, [i, division], [i + 1, division]]);
    const fixture: OutputFixture = { id: `canonical-${midi}-${division}`, purpose: 'canonical text bound', sourceNotes: intervals, sourceEnd: [1, 1],
      expected: { columns: 1, cells: [[midi, 0, rawText]], notes: intervals, tuplets: [[0, division]], mode: 'normal' } };
    verifyOutput(expectedScore(fixture), fixture);
    const holdFixture: OutputFixture = { ...fixture, sourceNotes: [[midi, [0, 1], [2, 1]]], sourceEnd: [2, 1], expected: { ...fixture.expected, columns: 2,
      cells: [[midi, 0, noteHead(midi)], [midi, 1, `/${division}(${Array(division).fill(hold).join('|')})`]],
      notes: [[midi, [0, 1], [2, 1]]], tuplets: [[1, division]] } };
    verifyOutput(expectedScore(holdFixture), holdFixture);
  }
}
assert.equal(maxLength, 87);
assert(maxLength <= MAX_CELL_RAW_TEXT_LENGTH);

// 기존 대용량 경고의 정확한 경계는 실제 helper로 확인한다. 20분 조건은 아직 MIDI 제품 경로가 없다.
let confirmationCount = 0;
assert(allowLargeScoreOperation(8 * 1024 * 1024, 10000, () => { confirmationCount++; return false; }));
assert.equal(confirmationCount, 0);
assert(allowLargeScoreOperation(8 * 1024 * 1024 + 1, 10001, () => { confirmationCount++; return true; }));
assert.equal(confirmationCount, 1);
assert.equal(1200 > 20 * 60, false);
assert.equal(1200.001 > 20 * 60, true);
for (const fixture of sessionFixtures) {
  assert(fixture.actions.length > 0 && fixture.next.length > 0);
  assert(['old', 'new', 'current'].includes(fixture.document));
}
console.log(`MIDI contract (${process.version}): ${outputFixtures.length} expected outputs + JSON roundtrip, ${rankingFixtures.length} supplied-candidate rankings, 1536 canonical text cases passed.`);
console.log(`MIDI contract: ${sessionFixtures.length} session scenarios catalogued ONLY; this test does not run converter/search/Worker/UI integration.`);
