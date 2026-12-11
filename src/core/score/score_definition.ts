/**
 * ScoreFile의 공용 식별자·허용값 검사·새 악보 기본값을 정의한다.
 * UI/재생/저장소에 의존하지 않으며 변경 가능한 앱 상태를 보관하지 않는다.
 */
import type { MusicData } from "./types";

/** 현재 저장 계약에서는 아래 세 트랙이 모두 필수다. */
export const TRACK_IDS = ["basic", "optional", "extra"] as const;

/** 공용 허용 목록에서 유도한 트랙 식별자. */
export type TrackId = typeof TRACK_IDS[number];

/** 허용 ID 개수이며 중복·필수 누락 검사를 대신하지 않는다. */
export const MAX_TRACK_COUNT = TRACK_IDS.length;

/**
 * 외부 입력이 ScoreFile에서 허용하는 트랙 ID인지 검사한다.
 * - 인수 : value : JSON 또는 UI에서 받은 값
 * - 반환값 : 허용 ID이면 true이며 TrackId로 좁혀진다.
 */
export function isTrackId(value: unknown): value is TrackId {
  return TRACK_IDS.some((trackId) => trackId === value);
}

/**
 * 새 악보 또는 Clear All에서 사용할 musicData 기본값을 만든다.
 * - 인수 : timestamp : createdAt/updatedAt에 함께 사용할 ISO 시각 문자열
 * - 반환값 : 다른 악보와 중첩 객체를 공유하지 않는 기본 metadata
 */
export function createDefaultMusicData(timestamp: string): MusicData {
  return {
    musicTitle: "Unknown",
    musicArtist: "Unknown",
    musicGenre: "Unknown",
    scoreWriter: "Anonymous",
    comment: "",
    scoreDifficulty: { basic: 0, optional: 0, extra: 0 },
    createdAt: timestamp,
    updatedAt: timestamp,
    youtube: { videoId: "", offsetMs: 0 },
  };
}
