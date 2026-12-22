/** Practice 실행·완료 전달·저장 레코드 계약. 승인과 비동기 작업은 서비스가 관리한다. */
import type { PracticeResult, PracticeStartConditions } from "../result/practice_result_types";

/** 시작 준비 시 고정하며 Pause/Resume에서 교체하지 않는 실행 스냅샷. */
export type PracticeRun = Readonly<{
  runId: string;
  conditions: PracticeStartConditions;
  // 실제 최초 재생 위치(초). 0부터 시작한 전체 연주만 저장 후보가 된다.
  startSeconds: number;
  isRangePractice: boolean;
  // 선택 구간 길이가 아닌 전체 악보 길이(ms).
  chartDurationMs: number;
  // 구간/중간 시작은 저장 대상이 아니므로 전체 음표 순회를 생략한다.
  chartNoteCount: number | null;
}>;

/** 실제 정상 완료 경로. Stop·모드 종료·시작 실패는 완료가 아니라 실행 폐기다. */
export type PracticeCompletionReason = "targets-complete" | "range-end" | "playback-end";

/** 완주 자격만 나타낸다. eligible도 사용자 승인·레코드 검증·DB 저장 성공을 의미하지 않는다. */
export type PracticeRecordEligibility =
  | Readonly<{ kind: "eligible" }>
  | Readonly<{ kind: "excluded"; reason: "range-practice" | "mid-start" | "no-judgments" }>;

/** 완료 시각은 그래프 계산 전에 고정한다. result의 점수·배열은 복사하거나 다시 계산하지 않는다. */
export type PracticeCompletion = Readonly<{
  run: PracticeRun;
  completedAtMs: number;
  reason: PracticeCompletionReason;
  eligibility: PracticeRecordEligibility;
  result: PracticeResult;
}>;

/** 지원하는 저장 계약. 미지원 형식의 필드를 부분 구제하지 않는다. */
export const PRACTICE_RECORD_SCHEMA_VERSION = 1;

/** 순위/검색만으로 읽을 요약. 점수·정확도는 PracticeResult의 확정값이다. */
export type PracticeRecordSummary = Readonly<Omit<PracticeResult,
  "pitchCounts" | "timingCounts" | "effectCounts" | "effectBonusScore" | "graph"> & {
    recordSchemaVersion: typeof PRACTICE_RECORD_SCHEMA_VERSION;
  // IndexedDB가 부여한 실제 주키. 표시 순위와는 별개다.
    sequence: number;
    runId: string;
    chartHash: string;
  // 그래프 계산 전에 고정한 완료 시각(Unix epoch ms).
    completedAtMs: number;
    chartDurationMs: number;
    chartNoteCount: number;
    titleTruncated: boolean;
    artistTruncated: boolean;
  }>;

/** 선택한 한 건의 상세. 그래프는 기존 포맷과 TypedArray를 그대로 사용한다. */
export type PracticeRecordDetail = Readonly<Pick<PracticeResult,
  "pitchCounts" | "timingCounts" | "effectCounts" | "effectBonusScore" | "graph"> & {
    recordSchemaVersion: typeof PRACTICE_RECORD_SCHEMA_VERSION;
    sequence: number;
  }>;

/** DB가 자동 순번을 부여하기 전의 검증된 후보. */
export type PracticeRecordCandidate = Readonly<{
  summary: Omit<PracticeRecordSummary, "sequence">;
  detail: Omit<PracticeRecordDetail, "sequence">;
}>;

/** DB 읽기 성공 후 받은 원본과 실제 주키. payload의 sequence를 삭제 키로 신뢰하지 않는다. */
export type PracticeRecordRow = Readonly<{ key: unknown; value: unknown }>;

/** 지원 형식 손상만 확인 정리 대상이며 미지원/판별 불가는 보존한다. */
export type PracticeSummaryRead =
  | Readonly<{ kind: "valid"; summary: PracticeRecordSummary }>
  | Readonly<{ kind: "corrupted"; key: unknown }>
  | Readonly<{ kind: "unsupported"; key: unknown }>;

/** 상세 오류는 유효 요약의 순위에 영향을 주지 않는다. */
export type PracticeDetailRead =
  | Readonly<{ kind: "valid"; result: PracticeResult }>
  | Readonly<{ kind: "unavailable"; reason: "missing" | "unsupported" | "invalid" }>;

/** 같은 트랜잭션에서 계산하고 적용할 저장 결정. 실제 성공은 DB complete 이후다. */
export type PracticeSavePlan =
  | Readonly<{ kind: "already-saved"; sequence: number }>
  | Readonly<{ kind: "cleanup-required" | "duplicate-unavailable" | "outside-top-ten" | "capacity-reached" }>
  | Readonly<{ kind: "insert"; rank: number; replaceSequence: number | null }>;

/** 곡 선택 목록의 한 묶음. 대표 문자열은 가장 최근 완료 기록을 사용한다. */
export type PracticeRecordGroup = Readonly<{
  chartHash: string;
  judgeVersion: number;
  count: number;
  latest: PracticeRecordSummary;
}>;
