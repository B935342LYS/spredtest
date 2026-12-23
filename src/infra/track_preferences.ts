/** 악보와 독립된 활성 트랙 선택을 브라우저 사용자 설정으로 보관한다. */
import type { TrackId } from "../core/score/types";
import { isTrackId } from "../core/score/score_definition";
import { DEFAULT_ACTIVE_TRACK_IDS, TRACK_UI_ORDER } from "../track/track_control";

const ACTIVE_TRACK_IDS_STORAGE_KEY = "regression-code:active-track-ids";

/**
 * 저장된 활성 목록을 읽고 중복·순서를 정규화한다. 정상적인 빈 배열은 유지한다.
 * - 인수 : 없음
 * - 반환값 : 복원한 목록. 부재·손상·접근 실패 시 기본 목록의 복사본
 */
export function loadActiveTrackIdsFromLocalStorage(): TrackId[] {
  try {
    const raw = localStorage.getItem(ACTIVE_TRACK_IDS_STORAGE_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    // 일부만 복구하여 의도하지 않은 조합을 만들지 않고 손상된 목록 전체를 기본값으로 대체한다.
    if (Array.isArray(value) && value.every(isTrackId)) {
      return TRACK_UI_ORDER.filter(trackId => value.includes(trackId));
    }
  } catch {
    // 저장소 차단·JSON 오류가 앱 초기화를 막지 않게 한다.
  }
  return [...DEFAULT_ACTIVE_TRACK_IDS];
}

/**
 * 사용자가 선택한 활성 목록을 고정 순서로 저장한다.
 * - 인수 : activeTrackIds : 현재 세션에 적용한 선택
 * - 반환값 : 없음. 저장 실패 시에도 호출자의 세션 상태는 유지한다.
 */
export function saveActiveTrackIdsToLocalStorage(activeTrackIds: readonly TrackId[]): void {
  const normalized = TRACK_UI_ORDER.filter(trackId => activeTrackIds.includes(trackId));
  try {
    localStorage.setItem(ACTIVE_TRACK_IDS_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // 저장 용량·접근 오류는 현재 선택과 편집·재생을 되돌리지 않는다.
  }
}
