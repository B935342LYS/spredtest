import { fixtureMidi } from "./midi-import-fixtures/source_fixture";
/** 희소 경계 양자화의 한 칸/인접 칸 탐색을 완전 열거와 비교하고 단계 0 수기 구간을 실제 계산과 대조한다. */
import assert from "node:assert/strict";
import { createMidiGridMap, compareMidiNumber } from "../src/import/midi/timing";
import { createMidiCellSearch, findMidiCellPlacements, compareMidiPositions, type MidiCellSearch, type MidiCellPlacement } from "../src/import/midi/quantize_cell";
import { normalizeMidi } from "../src/import/midi/normalize";
import { decodeMidi } from "../src/import/midi/decode";
import { smf } from "./midi-import-fixtures/decode_cases";
import { outputFixtures, denseFailureFixture, type OutputFixture, type Fraction } from "./midi-import-fixtures/contract_cases";
import { quantizeMidi, type MidiQuantizedPosition } from "../src/import/midi/quantize";

/**
 * DP를 사용하지 않고 작은 칸의 가능한 모든 경계 벡터를 열거한다.
 * - 인수 : search : 원본 경계/후보 슬롯
 * - 인수 : limit : 최대 정규화 오차
 * - 반환값 : 끝 접촉 상태별 최선의 후보
 */
function exhaustive(search: MidiCellSearch, limit: number): MidiCellPlacement[] {
  const winners = new Map<string, MidiCellPlacement>();
  for (const candidate of search.candidates) {
    /**
     * 앞 경계와 호환되는 슬롯을 전부 방문한다.
     * - 인수 : indices : 앞 경계들의 슬롯 번호
     * - 반환값 : 없음
     */
    function visit(indices: number[]): void {
      if (indices.length === search.boundaries.length) {
        const positions = indices.map((index) => candidate.slots[index]);
        const errors = indices.map((index, boundary) => candidate.errors[boundary][index]);
        if (errors.some((error) => !Number.isFinite(error) || compareMidiNumber(error, limit) > 0)) return;
        const entry: MidiCellPlacement = { division: candidate.division, positions, sumError: errors.reduce((a, b) => a + b, 0),
          maxError: Math.max(...errors), firstAtLeft: indices[0] === 0, lastAtRight: indices.at(-1) === candidate.division };
        const key = `${entry.firstAtLeft}:${entry.lastAtRight}`;
        const previous = winners.get(key);
        if (!previous || previous.division === entry.division && (compareMidiNumber(entry.sumError, previous.sumError) < 0
          || compareMidiNumber(entry.sumError, previous.sumError) === 0 && compareMidiPositions(entry.positions, previous.positions) < 0)) winners.set(key, entry);
        return;
      }
      for (let slot = 0; slot <= candidate.division; slot++) {
        const previous = indices.at(-1);
        const strict = indices.length > 0 && search.boundaries[indices.length - 1].index % 2 === 0;
        if (previous !== undefined && (slot < previous || strict && slot === previous)) continue;
        visit([...indices, slot]);
      }
    }
    visit([]);
  }
  return [...winners.values()].sort((a, b) => String([a.firstAtLeft, a.lastAtRight]).localeCompare(String([b.firstAtLeft, b.lastAtRight])));
}

const decoded = decodeMidi(smf([[0, 0xff, 0x2f, 0]], 0, 25200));
assert(decoded.ok);
const grid = createMidiGridMap(normalizeMidi(decoded.midi), 4);
let comparisons = 0;
for (const source of [[0, 25, 50, 75], [1, 2], [49, 51], [2, 98], [0, 100], [10, 20, 80, 90], [20, 40, 40, 100]]) {
  for (const initialIndex of [0, 1]) {
    const search = createMidiCellSearch(grid, 0n, source.map((position, index) => ({ source: BigInt(position) * grid.denominator / 100n, index: initialIndex + index })));
    for (const limit of [1, 2, 10, 60]) {
      const actual = findMidiCellPlacements(search, limit).sort((a, b) => String([a.firstAtLeft, a.lastAtRight]).localeCompare(String([b.firstAtLeft, b.lastAtRight])));
      assert.deepEqual(actual, exhaustive(search, limit));
      comparisons++;
    }
  }
}
const oneTenth = createMidiCellSearch(grid, 0n, [{ source: grid.denominator / 10n, index: 0 }]);
assert.equal(oneTenth.candidates[0].errors[0][0], 1);
assert(findMidiCellPlacements(oneTenth, 1).some((entry) => entry.division === 1 && entry.positions[0] === 0n));
const outside = createMidiCellSearch(grid, 0n, [{ source: grid.denominator / 10n + 1n, index: 0 }]);
assert(!findMidiCellPlacements(outside, 1).some((entry) => entry.division === 1));
console.log(`MIDI cell quantization: ${comparisons} DP/exhaustive comparisons and inclusive boundary checks passed (${process.version}).`);

/**
 * 기약 슬롯 위치가 수기 유리수와 정확히 같은지 교차 곱으로 확인한다.
 * - 인수 : actual : 실제 계획 위치
 * - 인수 : expected : 수기 위치
 * - 반환값 : 없음
 */
function equalPosition(actual: MidiQuantizedPosition, expected: Fraction): void {
  assert.equal((BigInt(actual.column) * BigInt(actual.division) + BigInt(actual.slot)) * BigInt(expected[1]),
    BigInt(expected[0]) * BigInt(actual.division));
}

for (const fixture of outputFixtures) {
  const midi = fixtureMidi(fixture);
  const before = structuredClone(midi);
  const result = quantizeMidi(midi, midi.groups.map((group) => group.id));
  assert(result.ok, `${fixture.id}: ${JSON.stringify(result)}`);
  assert.deepEqual(midi, before, fixture.id);
  assert.deepEqual(quantizeMidi(midi, midi.groups.map((group) => group.id)), result, fixture.id);
  assert.deepEqual(structuredClone(result), result, fixture.id);
  const plan = result.plan;
  assert.equal(plan.columnCount, fixture.expected.columns, fixture.id);
  assert.equal(plan.mode, fixture.expected.mode, fixture.id);
  if (fixture.id.startsWith("E05")) assert.equal(plan.maxMillisecondsError, 0, "출력 tempo 이동을 note 경계 오차로 더하지 않는다.");
  const notes = plan.groups.flatMap((group) => group.rows.flatMap((row) => row.notes));
  assert.equal(notes.length, fixture.expected.notes.length, fixture.id);
  notes.forEach((note, index) => {
    const expected = fixture.expected.notes[index];
    assert.equal(note.pitch, expected[0], fixture.id);
    try { equalPosition(note.start, expected[1]); equalPosition(note.end, expected[2]); }
    catch (error) { throw new Error(fixture.id, { cause: error }); }
  });
  const divisions = plan.groups.flatMap((group) => group.rows.flatMap((row) => row.divisions.map((cell) => [cell.column, cell.division])));
  assert.deepEqual(divisions, fixture.expected.tuplets ?? [], fixture.id);
  if (fixture.expected.durationSeconds !== undefined) assert(Math.abs(plan.durationSeconds - fixture.expected.durationSeconds) < 1e-12, fixture.id);
}
const dense: OutputFixture = { id: "F01", purpose: "7분할 상한", sourceNotes: denseFailureFixture.notes, sourceEnd: [1, 1],
  sourceMidiTiming: { ppq: 480, endTick: 120, tempo: [], durationSeconds: 0.125 },
  expected: { columns: 1, cells: [], notes: [], mode: "approximate" } };
const denseMidi = fixtureMidi(dense);
const denseBefore = structuredClone(denseMidi);
const failure = quantizeMidi(denseMidi, denseMidi.groups.map((group) => group.id));
assert(!failure.ok);
assert.equal(failure.error.code, "dense-boundaries");
assert.equal("plan" in failure, false);
assert.deepEqual(denseMidi, denseBefore);
const invalidMidi = fixtureMidi(outputFixtures[0]);
assert.equal(quantizeMidi(invalidMidi, ["missing"]).ok, false);
assert.equal(quantizeMidi(invalidMidi, [invalidMidi.groups[0].id, invalidMidi.groups[0].id]).ok, false);
assert.equal(quantizeMidi(invalidMidi, [], 0).ok, false);
console.log(`MIDI quantization: 28 stage-0 note/timing plans, dense failure and option guards passed (${process.version}). This test does not exercise ScoreFile generation/UI.`);

/**
 * 작은 칸의 모든 가능한 슬롯 배치를 독립적으로 열거한다. DP/후보 가지치기를 쓰지 않는다.
 * - 인수 : search : 검사할 원본 칸
 * - 반환값 : 유한 오차와 순서를 만족하는 모든 분할/위치 후보
 */
function allCellPlacements(search: MidiCellSearch): MidiCellPlacement[] {
  const placements: MidiCellPlacement[] = [];
  for (const candidate of search.candidates) {
    /**
     * 현재 경계의 슬롯을 하나씩 추가한다.
     * - 인수 : indices : 선택한 슬롯 번호
     * - 반환값 : 없음
     */
    function visit(indices: number[]): void {
      if (indices.length === search.boundaries.length) {
        const errors = indices.map((slot, index) => candidate.errors[index][slot]);
        if (errors.some((error) => !Number.isFinite(error))) return;
        placements.push({ division: candidate.division, positions: indices.map((slot) => candidate.slots[slot]),
          maxError: Math.max(...errors), sumError: errors.reduce((a, b) => a + b, 0),
          firstAtLeft: indices[0] === 0, lastAtRight: indices.at(-1) === candidate.division });
        return;
      }
      for (let slot = 0; slot <= candidate.division; slot++) {
        if (indices.length) {
          const previous = indices.at(-1)!;
          if (slot < previous || search.boundaries[indices.length - 1].index % 2 === 0 && slot === previous) continue;
        }
        visit([...indices, slot]);
      }
    }
    visit([]);
  }
  return placements;
}

/**
 * 2~3칸의 모든 조합을 열거하여 확정 비교 순서의 최적 경계를 찾는다.
 * - 인수 : searches : 양수 길이 제약으로 연결된 칸
 * - 반환값 : 최적 경계 벡터와 분할 목록
 */
function exhaustiveChain(searches: MidiCellSearch[]) {
  const order = [1, 2, 3, 4, 6, 5, 7];
  type Candidate = { positions: bigint[]; divisions: number[]; ranks: number[]; max: number; sum: number };
  let best: Candidate | undefined;
  const choices = searches.map(allCellPlacements);
  /**
   * 확정 음악적 우선순위를 수기 열거 결과에 적용한다.
   * - 인수 : left : 후보
   * - 인수 : right : 기존 최선
   * - 반환값 : 음수이면 후보 우선
   */
  function compare(left: Candidate, right: Candidate): number {
    const leftNormal = compareMidiNumber(left.max, 1) <= 0, rightNormal = compareMidiNumber(right.max, 1) <= 0;
    if (leftNormal !== rightNormal) return leftNormal ? -1 : 1;
    if (!leftNormal && compareMidiNumber(left.max, right.max)) return compareMidiNumber(left.max, right.max);
    for (let index = 0; index < left.ranks.length; index++) if (left.ranks[index] !== right.ranks[index]) return left.ranks[index] - right.ranks[index];
    return compareMidiNumber(left.sum, right.sum) || compareMidiPositions(left.positions, right.positions);
  }
  /**
   * 다음 칸 후보를 모두 연결하고 양수 길이를 보존한다.
   * - 인수 : selected : 지금까지 선택한 칸
   * - 반환값 : 없음
   */
  function visit(selected: MidiCellPlacement[]): void {
    if (selected.length === searches.length) {
      const candidate: Candidate = { positions: selected.flatMap((cell) => cell.positions), divisions: selected.map((cell) => cell.division),
        ranks: selected.map((cell) => order.indexOf(cell.division)).sort((a, b) => b - a),
        max: Math.max(...selected.map((cell) => cell.maxError)), sum: selected.reduce((sum, cell) => sum + cell.sumError, 0) };
      if (!best || compare(candidate, best) < 0) best = candidate;
      return;
    }
    for (const cell of choices[selected.length]) {
      if (selected.length && selected.at(-1)!.positions.at(-1)! >= cell.positions[0]) continue;
      visit([...selected, cell]);
    }
  }
  visit([]);
  assert(best);
  return best;
}

const chains = [
  [[98, 102]], [[50, 133]], [[91, 109]], [[2, 198]],
  [[98, 102], [198, 202]], [[80, 110], [190, 220]], [[91, 109], [189, 211]],
];
for (let index = 0; index < chains.length; index++) {
  const notes = chains[index];
  const fixture: OutputFixture = { id: `chain-${index}`, purpose: "인접 칸 완전 열거", sourceEnd: [3, 1],
    sourceNotes: notes.map(([start, end]) => [60, [start, 100], [end, 100]]),
    expected: { columns: 3, cells: [], notes: [], mode: "normal" } };
  const midi = fixtureMidi(fixture);
  const map = createMidiGridMap(midi, 4);
  const cells = new Map<bigint, { index: number; source: bigint }[]>();
  notes.flat().forEach((value, boundary) => {
    const column = BigInt(Math.floor(value / 100));
    const cell = cells.get(column) ?? [];
    cell.push({ index: boundary, source: BigInt(value) * map.denominator / 100n });
    cells.set(column, cell);
  });
  const oracle = exhaustiveChain([...cells].map(([column, boundaries]) => createMidiCellSearch(map, column, boundaries)));
  const result = quantizeMidi(midi, midi.groups.map((group) => group.id));
  assert(result.ok);
  const positions = result.plan.groups[0].rows[0].notes.flatMap((note) => [note.start, note.end]).map((p) =>
    BigInt(p.column) * map.denominator + BigInt(p.slot) * map.denominator / BigInt(p.division));
  assert.deepEqual(positions, oracle.positions, fixture.id);
  assert.equal(result.plan.mode, compareMidiNumber(oracle.max, 1) <= 0 ? "normal" : "approximate", fixture.id);
}
console.log(`MIDI connected quantization: ${chains.length} exhaustive 2/3-cell searches matched.`);

// 느린 tempo에서는 0.1칸보다 20ms 조건이 더 엄격하다. 정확한 경계와 한 MIDI tick 초과를 구분한다.
for (const tick of [126, 127]) {
  const fixture: OutputFixture = { id: `20ms-${tick}`, purpose: "20ms 포함 경계", sourceEnd: [1, 1],
    sourceNotes: [[60, [tick, 6300], [1, 1]]], expected: { bpm: "15", columns: 1, cells: [], notes: [], mode: tick === 126 ? "normal" : "approximate" } };
  const midi = fixtureMidi(fixture);
  const result = quantizeMidi(midi, [midi.groups[0].id]);
  assert(result.ok);
  assert.equal(result.plan.mode, fixture.expected.mode);
  equalPosition(result.plan.groups[0].rows[0].notes[0].start, [0, 1]);
}
// 긴 hold의 중간 칸을 탐색/생성하지 않는다. 10,000열/20분 초과는 계산 단계의 하드 제한이 아니다.
const longFixture: OutputFixture = { id: "long-hold", purpose: "희소 경계", sourceEnd: [20000, 1],
  sourceNotes: [[60, [0, 1], [20000, 1]]], expected: { columns: 20000, cells: [], notes: [], mode: "normal" } };
const longMidi = fixtureMidi(longFixture);
const longResult = quantizeMidi(longMidi, [longMidi.groups[0].id]);
assert(longResult.ok);
assert.equal(longResult.plan.columnCount, 20000);
assert.equal(longResult.plan.durationSeconds, 2500);
assert.equal(longResult.plan.groups[0].rows[0].notes.length, 1);
assert.deepEqual(longResult.plan.groups[0].rows[0].divisions, []);
const deselected = quantizeMidi(longMidi, []);
assert(deselected.ok);
assert.equal(deselected.plan.columnCount, 20000);
assert.equal(deselected.plan.groups.length, 0);
// 수백 칸이 제약으로 연결되어도 경로를 매번 복사하거나 재귀로 따라가지 않는다.
const chainFixture: OutputFixture = { id: "long-connected", purpose: "긴 연결 경로", sourceEnd: [201, 1],
  sourceNotes: Array.from({ length: 200 }, (_, index) => [60, [index * 100 + 98, 100], [index * 100 + 102, 100]]),
  expected: { columns: 201, cells: [], notes: [], mode: "approximate" } };
const longChainMidi = fixtureMidi(chainFixture);
const longChainResult = quantizeMidi(longChainMidi, [longChainMidi.groups[0].id]);
assert(longChainResult.ok);
assert.equal(longChainResult.plan.groups[0].rows[0].notes.length, 200);
assert.equal(longChainResult.plan.mode, "approximate");
const chainNotes = longChainResult.plan.groups[0].rows[0].notes;
for (let index = 0; index < chainNotes.length; index++) {
  const note = chainNotes[index];
  const start = note.start.column + note.start.slot / note.start.division;
  const end = note.end.column + note.end.slot / note.end.division;
  assert(start < end);
  if (index) {
    const previous = chainNotes[index - 1].end;
    assert(previous.column + previous.slot / previous.division <= start);
  }
}
console.log("MIDI quantization: 20ms boundary, 20,000-column sparse hold, deselection and 200-note connected path passed.");
