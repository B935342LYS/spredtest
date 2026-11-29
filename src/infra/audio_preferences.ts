/** 악보와 분리한 사용자 음색 선호를 검증하고 저장한다. */
import type { PlaybackTimbreId } from "../audio/audio_types";
const KEY = "regression-code:playback-timbre";

/** 유효한 선택만 반환한다. 인수 : value : 저장/DOM 값. 반환값 : 음색 ID. */
export function parsePlaybackTimbre(value: unknown): PlaybackTimbreId {
  return value === "square" || value === "triangle" || value === "sawtooth" || value === "piano-vsco" ? value : "sine";
}
/** 선호를 복원한다. 인수 없음. 반환값 : 실패 시 sine. */
export function loadPlaybackTimbre(): PlaybackTimbreId {
  try { return parsePlaybackTimbre(localStorage.getItem(KEY)); } catch { return "sine"; }
}
/** 확정 선택만 저장한다. 인수 : value : 음색 ID. 반환값 : 저장 성공 여부. */
export function savePlaybackTimbre(value: PlaybackTimbreId): boolean {
  try { localStorage.setItem(KEY, value); return true; } catch { return false; }
}
