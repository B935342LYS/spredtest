/** 공통 기록의 작성 권한과 계산용 읽기 권한을 분리한다. */

import type { GameScoringSampleResult, PracticeJudgeMode } from "../game_types";

/** 원본 TypedArray의 인덱스 읽기만 노출한다. 런타임 변경 방지는 대여 계약으로 보장한다. */
export type PracticeGraphNumericView = {
  readonly length: number;

  readonly byteLength: number;

  readonly [index: number]: number;
};

/** 청크의 유효 길이와 열. 마지막 청크의 length 밖은 읽지 않는다. */
export type PracticeGraphRecordChunk = Readonly<{
  length: number;

  atMs: PracticeGraphNumericView;

  pitchErrorCent: PracticeGraphNumericView;

  timingErrorMs: PracticeGraphNumericView;

  pitchTargetId: PracticeGraphNumericView;

  timingTargetId: PracticeGraphNumericView;

  pitchState: PracticeGraphNumericView;

  timingState: PracticeGraphNumericView;

  pitchGrade: PracticeGraphNumericView;

  timingGrade: PracticeGraphNumericView;

  boundaryFlags: PracticeGraphNumericView;
}>;

/** 세션 시작에 고정하는 값. 타임라인·AppState·작성기는 계산기에 전달하지 않는다. */
export type PracticeGraphRecordConditions = Readonly<{
  mode: PracticeJudgeMode;

  inputSyncMs: number;

  displaySyncMs: number;
}>;

/** 봉인된 청크를 복사 없이 순차 대여한다. dispose 후 열람할 수 없다. */
export type PracticeGraphRecordView = Readonly<{
  length: number;
  // 산점도의 정확 길이 버퍼를 재순회 없이 할당하기 위한 실측 개수다.

  pitchCount: number;

  timingCount: number;

  range: Readonly<{
    startMs: number;
    endMs: number;
  }>;

  conditions: PracticeGraphRecordConditions;

  /**
   * 청크를 순차 읽는다.
   * - 인수 : visit : 원본 수정/보관을 하지 않는 소비자.
   * - 반환값 : 없음.
   */

  forEachChunk(visit: (chunk: PracticeGraphRecordChunk) => void): void;
}>;

/** 숫자 배열 사용량과 등록 자료 개수를 구별하는 계측값. JS heap 측정값은 아니다. */
export type PracticeGraphRecordStats = Readonly<{
  state: "collecting" | "sealed" | "disposed";

  length: number;

  capacity: number;

  usedBytes: number;

  allocatedBytes: number;

  registeredTargets: number;
}>;

/** 세션만 소유하는 수집기. 최종 DTO 생성은 calculate의 별도 책임이다. */
export type PracticeGraphRecorder = {
  /**
   * 정규화하여 기록한다.
   * - 인수 : seconds : 보정된 원곡 초.
   * - 인수 : sample : 기존 판정.
   * - 반환값 : 기록 여부.
   */

  observe(seconds: number, sample: GameScoringSampleResult | null): boolean;

  /**
   * 기록 길이를 고정한다.
   * - 인수 : 없음.
   * - 반환값 : 쓰기 권한 없는 대여 뷰.
   */

  seal(): PracticeGraphRecordView;

  /**
   * 계산 없이 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */

  dispose(): void;

  /**
   * 수집량을 읽는다.
   * - 인수 : 없음.
   * - 반환값 : 논리 배열 사용량과 수명 상태.
   */

  getStats(): PracticeGraphRecordStats;
};
