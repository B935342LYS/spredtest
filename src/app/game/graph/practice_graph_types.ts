/**
 * Practice 그래프의 관측 입력 계약을 정의한다. 저장 DTO와 채점 요약은 별도 경계다.
 */
import type { TrackId } from "../../../core/score/types";
import type { GameScoringSampleResult } from "../game_types";

/** Input Sync 적용 후 원곡 기준 ms의 반열린 시간 범위. */
export type PracticeGraphRange = Readonly<{ startMs: number; endMs: number }>;

/** 전환 보정을 제외한 활성 NoteEvent 합집합과 연습 범위 내 실제 쉼. */
export type PracticeGraphTimeline = Readonly<{
  range: PracticeGraphRange;
  sounding: readonly PracticeGraphRange[];
  rests: readonly PracticeGraphRange[];
}>;

/** 쉼과 보간 가능한 입력 무효, 보간 불가능한 득점 제외를 구분한다. */
export type PracticeGraphMissing =
  | { kind: "rest" }
  | { kind: "missing"; reason: "invalidInput" | "attackRequired" };

/** 유효 Miss의 정확도 0은 missing과 다르다. accuracy는 0~1이다. */
export type PracticeGraphPitch = PracticeGraphMissing | {
  kind: "valid";
  targetId: string;
  trackId: TrackId;
  label: GameScoringSampleResult["rawPitchLabel"];
  accuracy: number;
  errorCent: number;
};

/** 타이밍은 정상적인 새 판정 부재와 Easy 숨김을 별도 상태로 전달한다. */
export type PracticeGraphTiming = PracticeGraphMissing
  | { kind: "noOnset" }
  | { kind: "disabled" }
  | {
    kind: "valid";
    // Input Sync 적용 후 판정 관측 시각을 그대로 사용한다.
    atMs: number;
    targetId: string;
    trackId: TrackId;
    grade: "onTime" | "early" | "late" | "bad" | "miss";
    accuracy: number;
    source: "onset" | "trem";
    offsetMs: number | null;
    matchedOffsetMs: number | null;
  };

/** 수집 시도 한 번의 관측. 프레임·판정 객체를 보관하지 않고 필요한 값만 복사한다. */
export type PracticeGraphObservation = Readonly<{
  sequence: number;
  atMs: number;
  // 수집 사이의 짧은 쉼도 downstream 평균과 실패 연속성을 끊는다.
  restsBefore: readonly PracticeGraphRange[];
  collectionGapBefore: boolean;
  pitch: PracticeGraphPitch;
  timing: PracticeGraphTiming;
}>;

/**
 * 세션별 그래프 입력 변환기. seek/새 연습에는 새 인스턴스를 만들고 pause 중 호출하지 않는다.
 */
export type PracticeGraphInput = {
  /**
   * 기존 채점 경로의 반환 전 분기에서도 수집 시도를 전달한다.
   * - 인수 : scoreSeconds : Input Sync가 이미 적용된 원곡 시각
   * - 인수 : sample : 기존 판정 결과 또는 입력 무효의 null
   * - 반환값 : 정규화한 관측. 범위 밖·중복 시각이면 null
   */
  observe(scoreSeconds: number, sample: GameScoringSampleResult | null): PracticeGraphObservation | null;
};
