/** 한 행·한 칸의 모든 경계를 함께 배치한다. 인접 칸 연결은 호출자가 후보의 양 끝으로 검사한다. */
import { compareMidiNumber, midiPositionSecondsBetween, MidiQuantizeError, type MidiGridMap } from "./timing";

/** 1은 일반 칸. 추가 후보 5/7은 기본 1/2/3/4/6 뒤에 둔다. */
export const MIDI_DIVISIONS = [1, 2, 3, 4, 6, 5, 7] as const;
/** 시간순 음의 start/end 벡터 인덱스. 짝수는 시작, 홀수는 종료다. */
export type MidiBoundary = { index: number; source: bigint };
/** 같은 칸에 속한 경계 및 분할별 슬롯/오차 캐시. */
export type MidiCellSearch = {
  column: bigint;
  boundaries: MidiBoundary[];
  candidates: { division: number; slots: bigint[]; errors: number[][] }[];
};
/** 한 칸 후보의 확정 경계 벡터. 양 끝의 상태별로 최소 후보를 반환한다. */
export type MidiCellPlacement = {
  division: number;
  positions: bigint[];
  maxError: number;
  sumError: number;
  firstAtLeft: boolean;
  lastAtRight: boolean;
};

/**
 * 원래 칸 안의 후보 슬롯과 원본 시간축 기준 오차를 한 번 계산한다.
 * - 인수 : map : 원본 칸 축
 * - 인수 : column : 검사할 정수 칸
 * - 인수 : boundaries : 원본 시간순 경계
 * - 반환값 : 분할별 캐시. 7슬롯의 발음 수를 넘으면 실패
 */
export function createMidiCellSearch(map: MidiGridMap, column: bigint, boundaries: MidiBoundary[]): MidiCellSearch {
  // 7개의 양수 구간과 앞/뒤 칸으로 이어지는 각 경계 하나를 합쳐도 최대 16개다.
  if (boundaries.length > 16) throw new MidiQuantizeError("dense-boundaries", "한 칸의 발음 수를 최대 7분할로 표현할 수 없습니다.");
  const left = column * map.denominator;
  const candidates = MIDI_DIVISIONS.map((division) => {
    const slots = Array.from({ length: division + 1 }, (_, slot) => left + map.denominator * BigInt(slot) / BigInt(division));
    const errors = boundaries.map((boundary) => slots.map((position) => {
      // 정확한 정수 경계는 고정한다. fractional 경계도 원래 칸 양 끝 밖으로 보내지 않는다.
      if (boundary.source % map.denominator === 0n && position !== boundary.source) return Infinity;
      const delta = position > boundary.source ? position - boundary.source : boundary.source - position;
      return Math.max(Number(delta * 10n) / Number(map.denominator), midiPositionSecondsBetween(map, boundary.source, position) / 0.020);
    }));
    return { division, slots, errors };
  });
  return { column, boundaries, candidates };
}

/**
 * 두 경계 벡터를 시간순 사전식으로 비교한다.
 * - 인수 : left : 왼쪽 위치 벡터
 * - 인수 : right : 오른쪽 위치 벡터
 * - 반환값 : -1/0/1
 */
export function compareMidiPositions(left: readonly bigint[], right: readonly bigint[]): number {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

/**
 * 지정 최대 오차 안에서 양수 길이·발음 순서를 지키는 칸 후보를 찾는다.
 * - 인수 : search : 분할별 오차 캐시
 * - 인수 : limit : 정상 1 또는 fallback 탐색의 오차 상한
 * - 반환값 : 앞/뒤 정수 경계 접촉 상태별 최저 분할·최소 합·앞 배치 후보(최대 4개)
 */
export function findMidiCellPlacements(search: MidiCellSearch, limit: number): MidiCellPlacement[] {
  const result = new Map<string, MidiCellPlacement>();
  for (const candidate of search.candidates) {
    const { division, slots, errors } = candidate;
    // 첫 슬롯을 고정한 작은 DP를 수행한다. 매 단계에서 마지막 슬롯별 최소 합만 보존한다.
    for (let first = 0; first <= division; first++) {
      if (!within(errors[0][first], limit)) continue;
      let states = new Map<number, { positions: bigint[]; sum: number; max: number }>();
      states.set(first, { positions: [slots[first]], sum: errors[0][first], max: errors[0][first] });
      for (let boundary = 1; boundary < search.boundaries.length && states.size; boundary++) {
        const next = new Map<number, { positions: bigint[]; sum: number; max: number }>();
        const strict = search.boundaries[boundary - 1].index % 2 === 0;
        for (const [last, state] of states) {
          for (let slot = last + (strict ? 1 : 0); slot <= division; slot++) {
            const error = errors[boundary][slot];
            if (!within(error, limit)) continue;
            const positions = [...state.positions, slots[slot]];
            const sum = state.sum + error;
            const previous = next.get(slot);
            if (!previous || compareMidiNumber(sum, previous.sum) < 0
              || compareMidiNumber(sum, previous.sum) === 0 && compareMidiPositions(positions, previous.positions) < 0) {
              next.set(slot, { positions, sum, max: Math.max(state.max, error) });
            }
          }
        }
        states = next;
      }
      for (const [last, state] of states) {
        const key = `${first === 0}:${last === division}`;
        const previous = result.get(key);
        // 분할 우선순위로 순회하므로 같은 끝 상태에서는 앞서 선택한 분할을 유지한다.
        if (previous && previous.division !== division) continue;
        if (!previous || compareMidiNumber(state.sum, previous.sumError) < 0
          || compareMidiNumber(state.sum, previous.sumError) === 0 && compareMidiPositions(state.positions, previous.positions) < 0) {
          result.set(key, { division, positions: state.positions, maxError: state.max, sumError: state.sum,
            firstAtLeft: first === 0, lastAtRight: last === division });
        }
      }
    }
  }
  return [...result.values()];
}

/**
 * 무한 오차(이동 금지)를 제외하고 산술 반올림 범위 안에서 상한을 검사한다.
 * - 인수 : error : 정규화 오차
 * - 인수 : limit : 선택 상한
 * - 반환값 : 허용 여부
 */
function within(error: number, limit: number): boolean { return Number.isFinite(error) && compareMidiNumber(error, limit) <= 0; }
