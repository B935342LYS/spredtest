/** DB나 화면을 참조하지 않는 Practice 저장 자격 정책. */
import type { AnalysisResult } from "../../../core/analyze/types";
import type { TrackId } from "../../../core/score/types";
import type { PracticeResult } from "../result/practice_result_types";
import type { PracticeCompletionReason, PracticeRecordEligibility, PracticeRun } from "./practice_record_types";
import type {
  PracticeRecordCandidate,
  PracticeRecordGroup,
  PracticeRecordRow,
  PracticeRecordSummary,
  PracticeSavePlan
} from "./practice_record_types";
import { readPracticeRecordSummary } from "./practice_record_codec";

/** 전체 기록 건수 상한. 상한에서도 기존 곡 Top 10 교체는 허용한다. */
export const PRACTICE_RECORD_LIMIT = 1000;

/** 리더보드 하단에서 보관 건수 안내를 강조하기 시작하는 기준. */
export const PRACTICE_RECORD_WARNING_COUNT = 950;

/**
 * 기록할 연주 트랙을 시작 당시 분석 결과로 확정한다. Miss 여부와 무관하게 음표가 있으면 포함한다.
 * - 인수 : analysis : 전체 악보의 분석 결과
 * - 인수 : activeTrackIds : 사용자가 활성화한 트랙 순서
 * - 반환값 : NoteEvent가 있는 활성 트랙의 새 배열. 앱의 활성 상태는 변경하지 않음
 */
export function collectPracticePerformedTracks(
  analysis: AnalysisResult,
  activeTrackIds: readonly TrackId[]
): TrackId[] {
  // 활성 순서를 유지하면서 분석 결과에 NoteEvent가 하나라도 있는 트랙만 선택한다.
  return activeTrackIds.filter(id => analysis.trackResults.some(track => track.trackId === id
    && track.events.some(event => event.eventKind === "note")));
}

/**
 * 저장에 사용할 전체 트랙의 분석된 NoteEvent 수를 센다.
 * - 인수 : analysis : 연주 준비 시점의 분석 결과
 * - 반환값 : 활성 트랙과 무관한 음표 수. Gliss 연결·효과·Trem 내부 타격은 별도 합산하지 않음
 */
export function countPracticeChartNotes(analysis: AnalysisResult): number {
  let count = 0;
  // hold는 이미 병합된 NoteEvent 한 개로 세고 다른 이벤트 종류는 제외한다.
  for (const track of analysis.trackResults) {
    for (const event of track.events) {
      if (event.eventKind === "note") count += 1;
    }
  }
  return count;
}

/** 순위 비교에 사용하는 저장 요약 필드. 아직 삽입하지 않은 후보는 순번을 생략한다. */
type RankingFields = Pick<PracticeRecordSummary, "totalScore" | "pitchAccuracyPercent" | "timingAccuracyPercent" | "mode" | "completedAtMs"> & { sequence?: number };

/**
 * 정확도 보정 순위값을 계산한다.
 * - 인수 : record : 저장된 확정 점수·정확도.
 * - 반환값 : 표시 점수를 바꾸지 않는 순위값.
 */
export function getPracticeRecordRankValue(record: RankingFields): number {
  // Easy와 미측정 Timing은 계수 1을 쓰며, 실제 0%는 0으로 반영한다.
  const timing = record.mode === "easy" || record.timingAccuracyPercent === null ? 1 : record.timingAccuracyPercent / 100;
  return record.totalScore * (record.pitchAccuracyPercent / 100) * timing;
}

/**
 * 순위값·총점·완료 시각·저장 순번 내림차순으로 비교한다.
 * - 인수 : left : 유효 요약
 * - 인수 : right : 유효 요약
 * - 반환값 : 정렬 비교값. 신규 후보는 같은 값의 기존 기록보다 최신으로 취급
 */
export function comparePracticeRecords(left: RankingFields, right: RankingFields): number {
  return getPracticeRecordRankValue(right) - getPracticeRecordRankValue(left)
    || right.totalScore - left.totalScore
    || right.completedAtMs - left.completedAtMs
    || (right.sequence ?? Infinity) - (left.sequence ?? Infinity);
}

/**
 * DB 조회 원본을 검증하고 같은 곡/버전의 유효 요약만 순위순으로 반환한다.
 * - 인수 : rows : 물리적 첫 10행으로 자르지 않은 요약 원본
 * - 인수 : chartHash : 선택 곡
 * - 인수 : judgeVersion : 선택 채점 버전
 * - 반환값 : 유효 요약 최대 10건. 손상/미지원 원본은 변경하지 않음
 */
export function rankPracticeRecords(
  rows: readonly PracticeRecordRow[],
  chartHash: string,
  judgeVersion: number
): PracticeRecordSummary[] {
  // 요약 검증과 곡·버전 필터를 먼저 적용한 뒤 같은 비교 함수로 Top 10을 결정한다.
  return rows.map(readPracticeRecordSummary)
    .flatMap(read => read.kind === "valid" && read.summary.chartHash === chartHash
      && read.summary.judgeVersion === judgeVersion
      ? [read.summary]
      : [])
    .sort(comparePracticeRecords).slice(0, 10);
}

/**
 * 트랜잭션 안의 읽기 결과로 신규 저장/교체 계획만 결정한다.
 * - 인수 : candidate : 해시·필수값 검증을 마친 후보
 * - 인수 : duplicate : runId 인덱스로 찾은 기존 행 또는 null
 * - 인수 : rows : 해당 곡/버전의 전체 요약 행
 * - 인수 : totalCount : records.count()의 실제 전체 건수
 * - 인수 : limit : 서비스에서 전달할 전체 저장 건수 상한
 * - 반환값 : 추가/교체·중복·순위 밖·상한 보류 중 하나. DB 변경은 하지 않음
 */
export function planPracticeRecordSave(
  candidate: PracticeRecordCandidate,
  duplicate: PracticeRecordRow | null,
  rows: readonly PracticeRecordRow[],
  totalCount: number,
  limit: number,
): PracticeSavePlan {
  if (!Number.isSafeInteger(totalCount) || totalCount < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Invalid Practice record capacity inputs.");
  }

  // 같은 runId가 있으면 중복 저장을 막고 기존 행의 검증 결과에 따라 후속 상태를 반환한다.
  if (duplicate) {
    const read = readPracticeRecordSummary(duplicate);
    if (read.kind === "valid") return { kind: "already-saved", sequence: read.summary.sequence };
    return { kind: read.kind === "corrupted" ? "cleanup-required" : "duplicate-unavailable" };
  }

  // 후보와 같은 악보·채점 버전의 유효 기록만 순위 경쟁 대상으로 읽는다.
  const next = candidate.summary;
  const ranked = rankPracticeRecords(rows, next.chartHash, next.judgeVersion);
  // 표시와 저장/교체에 같은 비교 함수를 사용한다. 새 순번은 동률 기존 행보다 크다.
  const rank = 1 + ranked.filter(row => comparePracticeRecords(row, next) < 0).length;

  // 10위 교체는 전체 건수를 늘리지 않으므로 상한 검사보다 먼저 허용한다.
  if (rank > 10) return { kind: "outside-top-ten" };
  if (ranked.length === 10) return { kind: "insert", rank, replaceSequence: ranked[9].sequence };
  if (totalCount >= limit) return { kind: "capacity-reached" };
  return { kind: "insert", rank, replaceSequence: null };
}

/**
 * 전체 요약 순회 결과에서 곡 목록과 확인 정리 후보를 만든다.
 * - 인수 : rows : records 원본에서 읽은 모든 행. 상세는 필요하지 않음
 * - 반환값 : 유효 곡 묶음·실제 손상 주키·미지원 건수. 화면 검색은 groups에서 수행
 */
export function collectPracticeRecordGroups(rows: readonly PracticeRecordRow[]): {
  groups: PracticeRecordGroup[];
  corruptedKeys: unknown[];
  unsupportedCount: number;
} {
  const groups = new Map<string, PracticeRecordGroup>();
  const corruptedKeys: unknown[] = [];
  let unsupportedCount = 0;

  // 원본 행을 검증해 손상 키와 미지원 건수를 분리하고 유효 기록만 묶는다.
  for (const row of rows) {
    const read = readPracticeRecordSummary(row);
    if (read.kind === "corrupted") {
      corruptedKeys.push(read.key);
      continue;
    }
    if (read.kind === "unsupported") {
      unsupportedCount += 1;
      continue;
    }

    // 악보·채점 버전별 건수를 누적하고 완료 시각·순번이 가장 최신인 요약을 대표로 선택한다.
    const summary = read.summary, key = `${summary.chartHash}|${summary.judgeVersion}`;
    const previous = groups.get(key);
    const latest = !previous || summary.completedAtMs > previous.latest.completedAtMs
      || (summary.completedAtMs === previous.latest.completedAtMs
        && summary.sequence > previous.latest.sequence)
      ? summary
      : previous.latest;
    groups.set(key, {
      chartHash: summary.chartHash,
      judgeVersion: summary.judgeVersion,
      count: (previous?.count ?? 0) + 1,
      latest
    });
  }
  return { groups: [...groups.values()], corruptedKeys, unsupportedCount };
}

/**
 * 일반 곡 묶음 삭제에 사용할 유효 주키 집합을 반환한다.
 * - 인수 : rows : 확인 시점에 같은 트랜잭션에서 읽은 요약 행
 * - 인수 : chartHash : 선택 곡
 * - 인수 : judgeVersion : 선택 버전
 * - 반환값 : 오름차순 실제 순번. 손상/미지원 및 다른 묶음 제외
 */
export function getPracticeRecordDeletionKeys(
  rows: readonly PracticeRecordRow[],
  chartHash: string,
  judgeVersion: number
): number[] {
  return rows.map(readPracticeRecordSummary).flatMap(read =>
    read.kind === "valid" && read.summary.chartHash === chartHash
      && read.summary.judgeVersion === judgeVersion
      ? [read.summary.sequence]
      : []).sort((a, b) => a - b);
}

/**
 * 손상 정리 승인 뒤 같은 주키에서 다시 읽은 행을 재검사한다.
 * - 인수 : row : 재조회 성공 결과 또는 사라진 행(null)
 * - 반환값 : 여전히 지원 형식의 손상 요약인지. 객체 전체 동등성은 요구하지 않음
 */
export function canCleanupPracticeRecord(row: PracticeRecordRow | null): boolean {
  return row !== null && readPracticeRecordSummary(row).kind === "corrupted";
}

/**
 * 실제 시작과 정상 완료가 확인된 실행의 저장 자격을 판정한다.
 * - 인수 : run : 최초 시작 위치와 구간 여부가 고정된 실행
 * - 인수 : reason : 정상 완료를 발생시킨 경로
 * - 인수 : counts : 확정 결과의 음정 판정 집계
 * - 반환값 : 완주 후보 또는 제외 사유. 점수·그래프 유무로 자격을 추정하지 않음
 */
export function getPracticeRecordEligibility(
  run: PracticeRun,
  reason: PracticeCompletionReason,
  counts: PracticeResult["pitchCounts"],
): PracticeRecordEligibility {
  // 시작 위치·구간 종료·음정 판정 수를 차례로 검사해 전체 연주 후보만 남긴다.
  if (run.isRangePractice || reason === "range-end") {
    return Object.freeze({ kind: "excluded", reason: "range-practice" });
  }
  if (run.startSeconds !== 0) {
    return Object.freeze({ kind: "excluded", reason: "mid-start" });
  }
  if (counts.perfect + counts.ok + counts.bad + counts.miss < 1) {
    return Object.freeze({ kind: "excluded", reason: "no-judgments" });
  }
  return Object.freeze({ kind: "eligible" });
}
