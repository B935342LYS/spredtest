/** 원본 tick/칸 위치와 출력 전역 시간축을 분리한다. 칸 경계 산술은 공통 분모의 BigInt로 유지한다. */
import type { MidiTimingPoint, NormalizedMidi } from "./types";

/** 모든 1~7분할을 정확히 표현하는 공통 슬롯 수. */
export const MIDI_GRID_SLOTS = 420n;

/** 원본 시각 구간. position/denominator가 연속 칸 위치이고 rate는 tick당 position 증가량이다. */
export type MidiGridPoint = MidiTimingPoint & { position: bigint; rate: bigint };
/** SPB를 적용한 원본 칸 축. 출력 BPM 반올림에 영향받지 않는다. */
export type MidiGridMap = { denominator: bigint; stepsPerBeat: number; ppq: number; points: MidiGridPoint[]; endPosition: bigint };
/** 정수 열에서 적용할 결합 전역값. rawText 직렬화는 ScoreFile 단계에서 수행한다. */
export type MidiGlobalPoint = { column: number; bpm: number; beatsPerBar: number };
/** 원본 종료 이상을 보장하도록 보완한 출력 시간축. */
export type MidiOutputTiming = { columnCount: number; durationSeconds: number; globals: MidiGlobalPoint[] };
/** 계산/표현 실패 종류. 문서 교체나 입력 변경 없이 반환한다. */
export type MidiQuantizeErrorCode = "invalid-options" | "unrepresentable-global" | "unrepresentable-position" | "dense-boundaries";

/** 내부 수치 검사 실패. 상위 양자화 진입점에서 직렬화 가능한 오류로 변환한다. */
export class MidiQuantizeError extends Error {
  /**
   * 실패 코드와 안내 문구를 보관한다.
   * - 인수 : code : 실패 분류
   * - 인수 : message : 안내 문구
   * - 반환값 : 오류 인스턴스
   */
  constructor(readonly code: MidiQuantizeErrorCode, message: string) { super(message); this.name = "MidiQuantizeError"; }
}

/**
 * 원본 박자 분모 변화마다 정확한 연속 칸 위치를 누적한다.
 * - 인수 : midi : 검증된 정규화 결과
 * - 인수 : stepsPerBeat : 사용자 SPB
 * - 반환값 : 원본 칸 축 또는 표현 범위 오류
 */
export function createMidiGridMap(midi: NormalizedMidi, stepsPerBeat: number): MidiGridMap {
  if (!Number.isInteger(stepsPerBeat) || stepsPerBeat < 1 || stepsPerBeat > 999) {
    throw new MidiQuantizeError("invalid-options", "SPB는 1~999의 정수여야 합니다.");
  }
  const denominator = BigInt(4 * midi.ticksPerBeat) * MIDI_GRID_SLOTS;
  const points: MidiGridPoint[] = [];
  for (const point of midi.timing) {
    const bpm = 60000000 / point.microsecondsPerBeat * point.denominator / 4;
    if (!Number.isFinite(bpm) || bpm < 1 || bpm > 999 || !Number.isInteger(point.numerator)
      || point.numerator < 1 || point.numerator > 999) {
      throw new MidiQuantizeError("unrepresentable-global", "원본 템포·박자를 SPRED 전역값 범위로 표현할 수 없습니다.");
    }
    const previous = points.at(-1);
    const position = previous ? previous.position + BigInt(point.tick - previous.tick) * previous.rate : 0n;
    points.push({ ...point, position, rate: BigInt(point.denominator) * BigInt(stepsPerBeat) * MIDI_GRID_SLOTS });
  }
  const map: MidiGridMap = { denominator, stepsPerBeat, ppq: midi.ticksPerBeat, points, endPosition: 0n };
  map.endPosition = midiTickToPosition(map, midi.endTick);
  safeColumn(ceilDivision(map.endPosition, denominator));
  return map;
}

/**
 * 원본 정수 tick을 공통 분모의 칸 좌표로 변환한다.
 * - 인수 : map : 원본 칸 축
 * - 인수 : tick : 원본 정수 tick
 * - 반환값 : map.denominator를 분모로 하는 분자
 */
export function midiTickToPosition(map: MidiGridMap, tick: number): bigint {
  let low = 0, high = map.points.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (map.points[middle].tick <= tick) low = middle;
    else high = middle;
  }
  const point = map.points[low];
  return point.position + BigInt(tick - point.tick) * point.rate;
}

/**
 * 두 칸 좌표 사이의 원본 경과 시간을 적분한다. 큰 절대 초끼리 빼는 정밀도 손실을 피한다.
 * - 인수 : map : 원본 칸 축
 * - 인수 : first : 첫 좌표 분자
 * - 인수 : second : 둘째 좌표 분자
 * - 반환값 : 두 위치 사이의 절대 초 차이
 */
export function midiPositionSecondsBetween(map: MidiGridMap, first: bigint, second: bigint): number {
  let start = first < second ? first : second;
  const end = first < second ? second : first;
  let low = 0, high = map.points.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (map.points[middle].position <= start) low = middle;
    else high = middle;
  }
  let seconds = 0;
  // 1칸 이내의 이동이 여러 tempo/박자 경계를 지나도 각 원본 구간의 시간 비율을 적용한다.
  for (let index = low; start < end; index++) {
    const point = map.points[index];
    const next = map.points[index + 1];
    const finish = next && next.position < end ? next.position : end;
    seconds += Number(finish - start) / Number(point.rate) * point.microsecondsPerBeat / map.ppq / 1e6;
    start = finish;
  }
  return seconds;
}

/**
 * 비음수 정수를 양수 분모로 정확히 올림한다.
 * - 인수 : numerator : 분자
 * - 인수 : denominator : 분모
 * - 반환값 : 정수 올림
 */
export function ceilDivision(numerator: bigint, denominator: bigint): bigint { return (numerator + denominator - 1n) / denominator; }

/**
 * 저장 열을 정확한 JavaScript 정수로 표현할 수 있는지 확인한다.
 * - 인수 : column : 열 또는 열 개수
 * - 반환값 : 안전한 정수
 */
export function safeColumn(column: bigint): number {
  if (column < 0n || column > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MidiQuantizeError("unrepresentable-position", "생성할 열 위치를 정확한 정수로 표현할 수 없습니다.");
  }
  return Number(column);
}

/**
 * 부동소수 계산의 마지막 비트 차이만 동률로 취급한다. 음악적 허용 오차와 별개다.
 * - 인수 : left : 왼쪽 수
 * - 인수 : right : 오른쪽 수
 * - 반환값 : 음수/0/양수
 */
export function compareMidiNumber(left: number, right: number): number {
  return Math.abs(left - right) <= Number.EPSILON * 32 * Math.max(1, Math.abs(left), Math.abs(right)) ? 0 : left - right;
}

/**
 * 원본 전역 변화를 정수 열에 배치하고 원본보다 짧아진 끝을 최소 열로 보완한다.
 * - 인수 : map : 원본 칸 축
 * - 인수 : sourceDuration : 원본 전체 길이(초)
 * - 인수 : noteEnd : 양자화된 마지막 음의 끝 분자
 * - 반환값 : 저장 범위 안의 전역 상태와 출력 길이
 */
export function createMidiOutputTiming(map: MidiGridMap, sourceDuration: number, noteEnd: bigint): MidiOutputTiming {
  const rounded: MidiGlobalPoint[] = [];
  for (const point of map.points) {
    const column = safeColumn((point.position * 2n + map.denominator) / (map.denominator * 2n));
    const next = { column, bpm: 60000000 / point.microsecondsPerBeat * point.denominator / 4, beatsPerBar: point.numerator };
    if (rounded.at(-1)?.column === column) rounded[rounded.length - 1] = next;
    else rounded.push(next);
  }
  let columnCount = safeColumn(ceilDivision(map.endPosition > noteEnd ? map.endPosition : noteEnd, map.denominator));
  // 같은 열의 마지막 결합 상태를 사용하고 값이 같은 후속 구간은 생략한다.
  const globals = rounded.filter((point, index) => index === 0 || point.bpm !== rounded[index - 1].bpm || point.beatsPerBar !== rounded[index - 1].beatsPerBar);
  let durationSeconds = midiOutputSecondsAt(globals, map.stepsPerBeat, columnCount);
  if (compareMidiNumber(durationSeconds, sourceDuration) < 0) {
    const last = globals[globals.length - 1];
    // 마지막 원본 변화는 ceil(EOT) 이하에 있다. 마지막 상태로 필요한 빈 열만 더한다.
    const secondsPerColumn = 60 / last.bpm / map.stepsPerBeat;
    const extra = Math.max(1, Math.ceil((sourceDuration - durationSeconds) / secondsPerColumn));
    columnCount = safeColumn(BigInt(columnCount) + BigInt(extra));
    durationSeconds = midiOutputSecondsAt(globals, map.stepsPerBeat, columnCount);
    // 나눗셈 반올림으로 한 열이 남는 경우 줄여 최소 종료를 유지한다.
    if (compareMidiNumber(midiOutputSecondsAt(globals, map.stepsPerBeat, columnCount - 1), sourceDuration) >= 0) {
      columnCount--;
      durationSeconds = midiOutputSecondsAt(globals, map.stepsPerBeat, columnCount);
    }
    if (compareMidiNumber(durationSeconds, sourceDuration) < 0) {
      columnCount = safeColumn(BigInt(columnCount) + 1n);
      durationSeconds = midiOutputSecondsAt(globals, map.stepsPerBeat, columnCount);
    }
  }
  return { columnCount, durationSeconds, globals: globals.filter((point) => point.column < columnCount) };
}

/**
 * 양자화된 전역값으로 특정 열까지의 출력 재생 시간을 구한다.
 * - 인수 : globals : 열 오름차순의 결합 전역 상태
 * - 인수 : stepsPerBeat : 출력 SPB
 * - 인수 : column : 종료 열
 * - 반환값 : 출력 초
 */
export function midiOutputSecondsAt(globals: readonly MidiGlobalPoint[], stepsPerBeat: number, column: number): number {
  let seconds = 0;
  for (let index = 0; index < globals.length && globals[index].column < column; index++) {
    const point = globals[index];
    const end = Math.min(column, globals[index + 1]?.column ?? column);
    seconds += (end - point.column) * 60 / point.bpm / stepsPerBeat;
  }
  return seconds;
}
