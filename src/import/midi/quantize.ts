/** 경계 칸만 탐색하고 인접 칸의 양수 길이 제약을 연결하여 숫자 기반 변환 계획을 만든다. */
import type { MidiNoteInterval, NormalizedMidi } from "./types";
import { createMidiCellSearch, findMidiCellPlacements, compareMidiPositions, MIDI_DIVISIONS,
  type MidiBoundary, type MidiCellSearch, type MidiCellPlacement } from "./quantize_cell";
import { createMidiGridMap, createMidiOutputTiming, midiTickToPosition, midiPositionSecondsBetween,
  safeColumn, ceilDivision, compareMidiNumber, MidiQuantizeError,
  type MidiGridMap, type MidiOutputTiming, type MidiQuantizeErrorCode } from "./timing";

/** 정수 열 + 기약 슬롯 위치. 정수 위치는 slot=0, division=1로 반환한다. */
export type MidiQuantizedPosition = { column: number; slot: number; division: number };
/** 원본 구간과 양자화된 양수 구간. rawText나 셀은 아직 만들지 않는다. */
export type MidiQuantizedNote = MidiNoteInterval & { start: MidiQuantizedPosition; end: MidiQuantizedPosition };
/** 한 음정 행의 구간과 잇단음 경계 칸. 장음 중간 hold 칸은 열거하지 않는다. */
export type MidiQuantizedRow = { pitch: number; notes: MidiQuantizedNote[]; divisions: { column: number; division: number }[] };
/** 선택한 입력 그룹의 양자화 결과. 목적지 트랙 배정은 ScoreFile 단계의 책임이다. */
export type MidiQuantizedGroup = { groupId: string; rows: MidiQuantizedRow[] };
/** 시간축/음 구간 계획과 검증용 오차 요약. 별도 사용자 경고 목록이 아니다. */
export type MidiQuantizationPlan = MidiOutputTiming & {
  stepsPerBeat: number;
  sourceDurationSeconds: number;
  groups: MidiQuantizedGroup[];
  mode: "normal" | "approximate";
  maxNormalizedError: number;
  maxColumnError: number;
  maxMillisecondsError: number;
  approximateBoundaryCount: number;
};
/** 후보 전체 성공 또는 부분 결과 없는 실패. */
export type MidiQuantizationResult =
  | { ok: true; plan: MidiQuantizationPlan }
  | { ok: false; error: { code: MidiQuantizeErrorCode; message: string } };

type PlacementPath = {
  previous?: PlacementPath;
  placement: MidiCellPlacement;
  ranks: number[];
  sumError: number;
  lexRank: number;
};

/**
 * 명시적으로 선택한 그룹을 숫자 기반 양자화 계획으로 변환한다.
 * - 인수 : midi : 검증/정규화 결과(전역 시간축은 전체 원본 유지)
 * - 인수 : groupIds : 선택한 배정 가능 그룹 ID, 빈 목록도 시간축 계산은 가능
 * - 인수 : stepsPerBeat : 사용자 SPB, 기본 4
 * - 반환값 : 새 계획 또는 변환 실패. 기존 입력/악보를 변경하지 않는다.
 */
export function quantizeMidi(midi: NormalizedMidi, groupIds: readonly string[], stepsPerBeat = 4): MidiQuantizationResult {
  try {
    const selected = new Set(groupIds);
    if (selected.size !== groupIds.length || groupIds.some((id) => !midi.groups.some((group) => group.id === id && group.assignable))) {
      throw new MidiQuantizeError("invalid-options", "존재하는 선율 그룹을 중복 없이 선택해 주세요.");
    }
    const map = createMidiGridMap(midi, stepsPerBeat);
    const groups: MidiQuantizedGroup[] = [];
    let noteEnd = 0n;
    let maxColumnError = 0, maxMillisecondsError = 0, maxNormalizedError = 0, approximateBoundaryCount = 0;
    for (const group of midi.groups) {
      if (!selected.has(group.id)) continue;
      const pitches = new Map<number, MidiNoteInterval[]>();
      for (const note of group.notes) {
        const row = pitches.get(note.pitch) ?? [];
        row.push(note);
        pitches.set(note.pitch, row);
      }
      const rows: MidiQuantizedRow[] = [];
      for (const [pitch, notes] of [...pitches].sort((a, b) => a[0] - b[0])) {
        const boundaries: MidiBoundary[] = [];
        notes.forEach((note, index) => {
          boundaries.push({ index: index * 2, source: midiTickToPosition(map, note.startTick) },
            { index: index * 2 + 1, source: midiTickToPosition(map, note.endTick) });
        });
        const searches = createRowSearches(map, boundaries);
        const positions: bigint[] = [];
        const divisions: MidiQuantizedRow["divisions"] = [];
        // 음 사이의 비엄격 제약과 떨어진 칸은 자동으로 순서를 만족한다. 0길이가 될 수 있는 인접 칸만 연결한다.
        for (let first = 0; first < searches.length;) {
          let last = first + 1;
          while (last < searches.length && searches[last].column === searches[last - 1].column + 1n
            && searches[last - 1].boundaries.at(-1)!.index % 2 === 0) last++;
          const component = searches.slice(first, last);
          const placements = solveComponent(component);
          for (let index = 0; index < component.length; index++) {
            const search = component[index], placement = placements[index];
            search.boundaries.forEach((boundary, offset) => { positions[boundary.index] = placement.positions[offset]; });
            if (placement.positions.some((position) => position % map.denominator !== 0n)) {
              divisions.push({ column: safeColumn(search.column), division: placement.division });
            }
          }
          first = last;
        }
        // 행 전체의 순서·양수 길이를 다시 확인하고 원본 경계와의 오차를 집계한다.
        for (let index = 0; index < boundaries.length; index++) {
          const position = positions[index];
          if (index && (position < positions[index - 1] || index % 2 === 1 && position === positions[index - 1])) {
            throw new Error("MIDI quantization boundary invariant failed");
          }
          const delta = position > boundaries[index].source ? position - boundaries[index].source : boundaries[index].source - position;
          const colError = Number(delta) / Number(map.denominator);
          const msError = midiPositionSecondsBetween(map, boundaries[index].source, position) * 1000;
          const error = Math.max(colError / 0.1, msError / 20);
          maxColumnError = Math.max(maxColumnError, colError);
          maxMillisecondsError = Math.max(maxMillisecondsError, msError);
          maxNormalizedError = Math.max(maxNormalizedError, error);
          if (compareMidiNumber(error, 1) > 0) approximateBoundaryCount++;
        }
        if (positions.at(-1)! > noteEnd) noteEnd = positions.at(-1)!;
        rows.push({ pitch, divisions, notes: notes.map((note, index) => ({ ...note,
          start: toPosition(positions[index * 2], map.denominator), end: toPosition(positions[index * 2 + 1], map.denominator) })) });
      }
      groups.push({ groupId: group.id, rows });
    }
    return { ok: true, plan: { ...createMidiOutputTiming(map, midi.durationSeconds, noteEnd), stepsPerBeat,
      sourceDurationSeconds: midi.durationSeconds, groups, mode: approximateBoundaryCount ? "approximate" : "normal",
      maxColumnError, maxMillisecondsError, maxNormalizedError, approximateBoundaryCount } };
  } catch (error) {
    if (error instanceof MidiQuantizeError) return { ok: false, error: { code: error.code, message: error.message } };
    throw error;
  }
}

/**
 * 시작/종료가 있는 칸만 수집한다. 정수 종료는 앞 칸, 정수 시작은 뒤 칸에 속한다.
 * - 인수 : map : 원본 칸 축
 * - 인수 : boundaries : 시간순 음 경계 벡터
 * - 반환값 : 열 오름차순의 희소 칸 탐색 캐시
 */
function createRowSearches(map: MidiGridMap, boundaries: MidiBoundary[]): MidiCellSearch[] {
  const cells = new Map<bigint, MidiBoundary[]>();
  for (const boundary of boundaries) {
    const column = boundary.index % 2 === 0 ? boundary.source / map.denominator : ceilDivision(boundary.source, map.denominator) - 1n;
    const cell = cells.get(column) ?? [];
    cell.push(boundary);
    cells.set(column, cell);
  }
  return [...cells].map(([column, cell]) => createMidiCellSearch(map, column, cell));
}

/**
 * 연결된 칸들의 정상 후보를 찾고 실패하면 유한 오차 집합에서 최소 fallback 상한을 찾는다.
 * - 인수 : searches : 양수 길이 제약으로 연결된 인접 칸
 * - 반환값 : 분할 구성·오차 합·앞 배치 순서의 최적 후보들
 */
function solveComponent(searches: MidiCellSearch[]): MidiCellPlacement[] {
  let path = connectAtLimit(searches, 1);
  if (!path) {
    const errors = new Set<number>();
    for (const search of searches) for (const candidate of search.candidates) for (const boundary of candidate.errors) {
      for (const error of boundary) if (Number.isFinite(error) && error > 1) errors.add(error);
    }
    const limits = [...errors].sort((a, b) => a - b);
    let low = 0, high = limits.length - 1;
    if (!limits.length || !connectAtLimit(searches, limits[high])) {
      throw new MidiQuantizeError("dense-boundaries", "발음 수와 양수 길이를 최대 7분할로 표현할 수 없습니다.");
    }
    // 최적 최대 오차는 경계/슬롯 오차 중 하나다. 상한을 높일수록 가능한 배치는 줄지 않는다.
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (connectAtLimit(searches, limits[middle])) high = middle;
      else low = middle + 1;
    }
    path = connectAtLimit(searches, limits[low])!;
  }
  const result: MidiCellPlacement[] = [];
  for (let current: PlacementPath | undefined = path; current; current = current.previous) result.push(current.placement);
  return result.reverse();
}

/**
 * 오차 상한을 고정하고 칸별 끝 접촉 상태를 연결한다. 경로를 복사하지 않고 이전 경로를 참조한다.
 * - 인수 : searches : 연결된 칸 탐색 캐시
 * - 인수 : limit : 경계 오차 상한
 * - 반환값 : 최적 연결 경로, 불가능하면 undefined
 */
function connectAtLimit(searches: MidiCellSearch[], limit: number): PlacementPath | undefined {
  let paths: PlacementPath[] = [];
  for (let index = 0; index < searches.length; index++) {
    const next = new Map<boolean, PlacementPath>();
    for (const placement of findMidiCellPlacements(searches[index], limit)) {
      for (const previous of index === 0 ? [undefined] : paths) {
        if (previous?.placement.lastAtRight && placement.firstAtLeft) continue;
        const ranks = previous ? [...previous.ranks] : MIDI_DIVISIONS.map(() => 0);
        ranks[MIDI_DIVISIONS.indexOf(placement.division as typeof MIDI_DIVISIONS[number])]++;
        const path: PlacementPath = { previous, placement, ranks, sumError: (previous?.sumError ?? 0) + placement.sumError, lexRank: 0 };
        const old = next.get(placement.lastAtRight);
        if (!old || comparePaths(path, old) < 0) next.set(placement.lastAtRight, path);
      }
    }
    paths = [...next.values()];
    if (!paths.length) return undefined;
    // 같은 깊이의 경계 벡터 순서를 작은 순위로 보관하여 긴 경로를 반복 순회하지 않는다.
    paths.sort(comparePathPositions);
    paths.forEach((path, rank) => { path.lexRank = rank; });
  }
  return paths.sort(comparePaths)[0];
}

/**
 * 가장 복잡한 분할의 개수부터 비교하고 동률이면 오차 합과 경계 순서를 비교한다.
 * - 인수 : left : 왼쪽 경로
 * - 인수 : right : 오른쪽 경로
 * - 반환값 : 음수/0/양수
 */
function comparePaths(left: PlacementPath, right: PlacementPath): number {
  for (let rank = MIDI_DIVISIONS.length - 1; rank > 0; rank--) {
    if (left.ranks[rank] !== right.ranks[rank]) return left.ranks[rank] - right.ranks[rank];
  }
  return compareMidiNumber(left.sumError, right.sumError) || comparePathPositions(left, right);
}

/**
 * 같은 깊이의 경로를 이전 경로의 위치 순위와 마지막 경계 벡터로 비교한다.
 * - 인수 : left : 왼쪽 경로
 * - 인수 : right : 오른쪽 경로
 * - 반환값 : 음수/0/양수
 */
function comparePathPositions(left: PlacementPath, right: PlacementPath): number {
  return (left.previous?.lexRank ?? 0) - (right.previous?.lexRank ?? 0)
    || compareMidiPositions(left.placement.positions, right.placement.positions);
}

/**
 * 공통 분모 내부 좌표를 정수 열과 기약 슬롯 위치로 변환한다.
 * - 인수 : value : 내부 좌표 분자
 * - 인수 : denominator : 공통 분모
 * - 반환값 : 직렬화 가능한 숫자 위치
 */
function toPosition(value: bigint, denominator: bigint): MidiQuantizedPosition {
  const remainder = value % denominator;
  let a = remainder, b = denominator;
  while (b) { const next = a % b; a = b; b = next; }
  return { column: safeColumn(value / denominator), slot: Number(remainder / a), division: Number(denominator / a) };
}
