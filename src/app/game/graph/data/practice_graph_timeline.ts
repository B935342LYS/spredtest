/**
 * analyzer 출력의 실제 발음 구간으로 그래프 전용 쉼 경계를 만든다. 채점 후보는 변경하지 않는다.
 */
import type { AnalysisResult } from "../../../../core/analyze/types";
import type { TrackId } from "../../../../core/score/types";
import type { TickTimeMapper } from "../../../../audio/audio_types";
import type { PracticeGraphRange, PracticeGraphTimeline } from "../practice_graph_types";

/**
 * 연습 범위 안의 활성 NoteEvent 구간을 합치고 여집합을 실제 쉼으로 만든다.
 * - 인수 : analysis : 현재 악보의 analyzer 출력
 * - 인수 : activeTrackIds : 연습 시작 당시 활성 트랙
 * - 인수 : mapper : 기존 템포 기반 tick/seconds 변환기
 * - 인수 : range : 원곡 기준 ms의 연습 시작·종료 범위
 * - 반환값 : 정렬된 발음 합집합과 쉼. 길이가 0인 연습은 빈 구간 목록
 */
export function buildPracticeGraphTimeline(
  analysis: AnalysisResult,
  activeTrackIds: readonly TrackId[],
  mapper: TickTimeMapper,
  range: PracticeGraphRange,
): PracticeGraphTimeline {
  if (!Number.isFinite(range.startMs) || !Number.isFinite(range.endMs) ||
      range.startMs < 0 || range.endMs < range.startMs) {
    throw new RangeError("Invalid practice graph range.");
  }
  const active = new Set(activeTrackIds);
  const notes: PracticeGraphRange[] = [];
  // 전환 grace를 더하지 않으며, 다른 활성 트랙이 덮은 쉼은 합집합에서 제거한다.
  for (const track of analysis.trackResults) {
    if (!active.has(track.trackId)) continue;
    for (const event of track.events) {
      if (event.eventKind !== "note") continue;
      const startMs = Math.max(range.startMs, mapper.tickToSeconds(event.time.startTick) * 1000);
      const endMs = Math.min(range.endMs, mapper.tickToSeconds(event.time.endTick) * 1000);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        throw new RangeError("Invalid practice note time.");
      }
      if (startMs < endMs) notes.push({ startMs, endMs });
    }
  }
  notes.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const sounding: PracticeGraphRange[] = [];
  for (const note of notes) {
    const last = sounding.at(-1);
    if (last && note.startMs <= last.endMs) {
      sounding[sounding.length - 1] = { startMs: last.startMs, endMs: Math.max(last.endMs, note.endMs) };
    } else {
      sounding.push(note);
    }
  }
  const rests: PracticeGraphRange[] = [];
  let cursor = range.startMs;
  for (const note of sounding) {
    if (cursor < note.startMs) rests.push({ startMs: cursor, endMs: note.startMs });
    cursor = note.endMs;
  }
  if (cursor < range.endMs) rests.push({ startMs: cursor, endMs: range.endMs });
  return { range: { ...range }, sounding, rests };
}

/**
 * 조회 시각보다 뒤에 끝나는 첫 구간을 이분 탐색한다.
 * - 인수 : ranges : 시작·끝이 증가하는 겹치지 않는 구간
 * - 인수 : atMs : 원곡 기준 조회 시각
 * - 반환값 : 첫 후보 인덱스 또는 배열 길이
 */
function findFirstEndingAfter(ranges: readonly PracticeGraphRange[], atMs: number): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ranges[middle].endMs <= atMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * 원래 활성 발음 구간에 시각이 포함되는지 확인한다.
 * - 인수 : timeline : 생성된 그래프 타임라인
 * - 인수 : atMs : Input Sync 적용 후 원곡 시각
 * - 반환값 : [start,end) 안에서 발음 중이면 true
 */
export function isPracticeGraphSounding(timeline: PracticeGraphTimeline, atMs: number): boolean {
  const range = timeline.sounding[findFirstEndingAfter(timeline.sounding, atMs)];
  return range !== undefined && range.startMs <= atMs && atMs < range.endMs;
}

/**
 * 두 관측 사이에 양수 길이의 쉼이 있는지 배열 생성 없이 확인한다.
 * - 인수 : timeline : 불변 타임라인
 * - 인수 : fromMs : 직전 시각 또는 범위 시작
 * - 인수 : toMs : 현재 시각
 * - 반환값 : 실제 쉼 조각의 존재 여부
 */
export function hasPracticeGraphRestBetween(timeline: PracticeGraphTimeline, fromMs: number, toMs: number): boolean {
  if (toMs <= fromMs) return false;
  const rest = timeline.rests[findFirstEndingAfter(timeline.rests, fromMs)];
  return rest !== undefined && rest.startMs < toMs;
}

/**
 * 두 수집 시각 사이의 실제 쉼 범위를 잘라 반환한다.
 * - 인수 : timeline : 생성된 그래프 타임라인
 * - 인수 : fromMs : 직전 수집 시각 또는 연습 시작
 * - 인수 : toMs : 이번 수집 시각
 * - 반환값 : 길이가 양수인 쉼 조각. 수집에 걸리지 않은 짧은 쉼도 포함
 */
export function getPracticeGraphRestsBetween(
  timeline: PracticeGraphTimeline, fromMs: number, toMs: number,
): PracticeGraphRange[] {
  const result: PracticeGraphRange[] = [];
  for (let index = findFirstEndingAfter(timeline.rests, fromMs); index < timeline.rests.length; index += 1) {
    const rest = timeline.rests[index];
    if (rest.startMs >= toMs) break;
    const startMs = Math.max(fromMs, rest.startMs);
    const endMs = Math.min(toMs, rest.endMs);
    if (startMs < endMs) result.push({ startMs, endMs });
  }
  return result;
}
