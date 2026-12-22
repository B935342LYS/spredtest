/** 저장 형식의 추출·검증·복원. 점수 재계산과 필드별 부분 복원은 하지 않는다. */
import { TRACK_IDS } from "../../../core/score/score_definition";
import type { TrackId } from "../../../core/score/types";
import { isPracticeGraphData } from "../graph/data/practice_graph_data";
import type { PracticeResult, PracticeResultGraph } from "../result/practice_result_types";
import {
  PRACTICE_RECORD_SCHEMA_VERSION,
  type PracticeCompletion,
  type PracticeDetailRead,
  type PracticeRecordCandidate,
  type PracticeRecordDetail,
  type PracticeRecordRow,
  type PracticeRecordSummary,
  type PracticeSummaryRead,
} from "./practice_record_types";

const encoder = new TextEncoder();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;

/**
 * 객체 검사.
 * - 인수 : value : 외부 값.
 * - 반환값 : 배열이 아닌 객체인지.
 */
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 유한수 검사.
 * - 인수 : value : 외부 값.
 * - 반환값 : 유한 number인지.
 */
function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 집계 검사.
 * - 인수 : value : 외부 값.
 * - 반환값 : 음수가 아닌 안전 정수인지.
 */
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 순번/버전 검사.
 * - 인수 : value : 외부 값.
 * - 반환값 : 양의 안전 정수인지.
 */
function positiveInteger(value: unknown): value is number {
  return count(value) && value > 0;
}

/**
 * 정확도 검사.
 * - 인수 : value : 외부 값.
 * - 반환값 : 0~100 유한수인지.
 */
function accuracy(value: unknown): value is number {
  return finite(value) && value >= 0 && value <= 100;
}

/**
 * 활성 트랙의 저장 순서를 검사한다.
 * - 인수 : value : 저장된 목록
 * - 반환값 : 중복 없는 TRACK_IDS 부분열인지
 */
function tracks(value: unknown): value is readonly TrackId[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > TRACK_IDS.length) return false;

  // TRACK_IDS의 인덱스가 계속 증가해야 중복과 순서 역전을 함께 배제할 수 있다.
  let previous = -1;
  for (const id of value) {
    const index = TRACK_IDS.indexOf(id);
    if (index <= previous) return false;
    previous = index;
  }
  return true;
}

/**
 * 결과/요약의 공통 필수값을 검사한다. 상세가 없으면 타이밍 무판정 여부까지 추정하지 않는다.
 * - 인수 : value : 검사할 객체
 * - 반환값 : 공통 필드가 유효한지
 */
function validResultSummary(value: Record<string, unknown>): boolean {
  // 모드·트랙·난이도와 점수 표시 필드를 검사하고, Easy의 Timing은 null만 허용한다.
  const difficulty = value.effectiveTrackDifficulty;
  return (value.mode === "easy" || value.mode === "standard" || value.mode === "pro")
    && tracks(value.activeTrackIds)
    && object(difficulty)
    && TRACK_IDS.every(id => finite(difficulty[id]) && difficulty[id] > 0)
    && typeof value.title === "string"
    && typeof value.artist === "string"
    && positiveInteger(value.judgeVersion)
    && count(value.totalScore)
    && count(value.bestCombo)
    && typeof value.fullCombo === "boolean"
    && accuracy(value.pitchAccuracyPercent)
    && (value.timingAccuracyPercent === null || accuracy(value.timingAccuracyPercent))
    && (value.mode !== "easy" || value.timingAccuracyPercent === null);
}

/**
 * 지정된 집계 필드의 합을 검사한다.
 * - 인수 : value : 집계 객체
 * - 인수 : keys : 필수 집계 필드
 * - 반환값 : 안전한 합계 또는 형식 오류인 경우 null
 */
function countSum(value: unknown, keys: readonly string[]): number | null {
  if (!object(value)) return null;

  // 필수 집계마다 안전 정수를 확인한 뒤 합산하며 누락된 필드는 0으로 보정하지 않는다.
  let sum = 0;
  for (const key of keys) {
    if (!count(value[key])) return null;
    sum += value[key];
  }
  return Number.isSafeInteger(sum) ? sum : null;
}

/**
 * 상세 집계와 요약의 관계만 확인하며 현재 채점 산식을 적용하지 않는다.
 * - 인수 : summary : 공통 필수값 검사에 통과한 요약
 * - 인수 : detail : 집계가 담긴 객체
 * - 반환값 : 필수 집계와 합계 관계가 유효한지
 */
function validCounts(summary: Record<string, unknown>, detail: Record<string, unknown>): boolean {
  // 음정·타이밍·효과 집계를 각각 합산해 콤보 상한과 미측정 Timing의 일관성을 검사한다.
  const pitch = countSum(detail.pitchCounts, ["perfect", "ok", "bad", "miss"]);
  const timing = countSum(detail.timingCounts, ["onTime", "early", "late", "bad", "miss"]);
  const effects = countSum(detail.effectCounts, ["gliss", "vib", "trem"]);
  return pitch !== null && pitch >= 1 && count(summary.bestCombo) && summary.bestCombo <= pitch
    && timing !== null
    && effects !== null
    && finite(detail.effectBonusScore)
    && detail.effectBonusScore >= 0
    && (timing === 0 ? summary.timingAccuracyPercent === null : accuracy(summary.timingAccuracyPercent))
    && (summary.mode !== "easy" || timing === 0);
}

/**
 * 저장 의사 확인 전에 결과의 점수/필수 집계만 검사한다. 해시·실행 메타데이터·그래프는 별도다.
 * - 인수 : value : 기존 결과 생성 경로에서 받은 값
 * - 반환값 : 저장 의사 확인에 사용할 수 있는지
 */
export function isPracticeResultRecordable(value: unknown): boolean {
  return object(value) && validResultSummary(value) && validCounts(value, value);
}

/**
 * UTF-8 제한을 넘는 문자열만 코드 포인트 경계에서 자른다.
 * - 인수 : value : 원래 표시 문자열
 * - 반환값 : 최대 1024바이트 문자열과 축약 여부
 */
function truncateLabel(value: string): { text: string; truncated: boolean } {
  if (encoder.encode(value).byteLength <= 1024) return { text: value, truncated: false };

  // 코드 포인트별 UTF-8 바이트 수를 누적해 다중 바이트 문자의 중간에서 자르지 않는다.
  let text = "", size = 0;
  for (const point of value) {
    const bytes = encoder.encode(point).byteLength;
    if (size + bytes > 1024) break;
    text += point;
    size += bytes;
  }
  return { text, truncated: true };
}

/**
 * 그래프만 잘못되면 오류 상태로 치환하고 TypedArray는 복사하지 않는다.
 * - 인수 : value : 그래프 상태
 * - 인수 : mode : 당시 모드
 * - 반환값 : 고정한 그래프 외피
 */
function readGraph(value: unknown, mode: PracticeResult["mode"]): PracticeResultGraph {
  if (object(value)) {
    if (value.kind === "missing") return Object.freeze({ kind: "missing" });
    if (value.kind === "data" && isPracticeGraphData(value.data) && value.data.judgeMode === mode) {
      const data = value.data;
      // DB 복제로 사라진 외피의 freeze를 복원하고 큰 TypedArray 버퍼는 공유한다.
      return Object.freeze({
        kind: "data",
        data: Object.freeze({
          ...data,
          rows: Object.freeze({ ...data.rows }),
          features: Object.freeze({ ...data.features }),
          scatter: Object.freeze({
            pitch: Object.freeze({ ...data.scatter.pitch }),
            timing: Object.freeze({ ...data.scatter.timing })
          })
        })
      });
    }
  }
  return Object.freeze({ kind: "error" });
}

/**
 * 필수 요약값과 실제 DB 주키의 일치를 확인한다.
 * - 인수 : value : 지원 형식의 요약 객체
 * - 인수 : key : DB가 반환한 실제 주키
 * - 반환값 : 저장 요약 계약을 만족하는지
 */
function validStoredSummary(
  value: Record<string, unknown>,
  key: unknown
): value is Record<string, unknown> & PracticeRecordSummary {
  return positiveInteger(key) && value.sequence === key && validResultSummary(value)
    && typeof value.runId === "string"
    && UUID.test(value.runId)
    && typeof value.chartHash === "string"
    && HASH.test(value.chartHash)
    && finite(value.completedAtMs)
    && Number.isInteger(value.completedAtMs)
    && Math.abs(value.completedAtMs) <= 8.64e15
    && finite(value.chartDurationMs)
    && value.chartDurationMs > 0
    && count(value.chartNoteCount)
    && typeof value.title === "string"
    && encoder.encode(value.title).byteLength <= 1024
    && typeof value.artist === "string"
    && encoder.encode(value.artist).byteLength <= 1024
    && typeof value.titleTruncated === "boolean"
    && typeof value.artistTruncated === "boolean";
}

/**
 * 정상 요약의 명시된 필드만 복사하고 작은 외피를 고정한다.
 * - 인수 : value : 검증된 요약
 * - 반환값 : 입력과 분리한 요약. 알 수 없는 추가 필드는 저장/복원하지 않음
 */
function copySummary(value: PracticeRecordSummary): PracticeRecordSummary {
  return Object.freeze({
    recordSchemaVersion: PRACTICE_RECORD_SCHEMA_VERSION,
    sequence: value.sequence,
    runId: value.runId,
    chartHash: value.chartHash,
    judgeVersion: value.judgeVersion,
    completedAtMs: value.completedAtMs,
    mode: value.mode,
    activeTrackIds: Object.freeze([...value.activeTrackIds]),
    effectiveTrackDifficulty: Object.freeze({
      basic: value.effectiveTrackDifficulty.basic,
      optional: value.effectiveTrackDifficulty.optional,
      extra: value.effectiveTrackDifficulty.extra
    }),
    title: value.title,
    artist: value.artist,
    titleTruncated: value.titleTruncated,
    artistTruncated: value.artistTruncated,
    chartDurationMs: value.chartDurationMs,
    chartNoteCount: value.chartNoteCount,
    totalScore: value.totalScore,
    pitchAccuracyPercent: value.pitchAccuracyPercent,
    timingAccuracyPercent: value.timingAccuracyPercent,
    bestCombo: value.bestCombo,
    fullCombo: value.fullCombo
  });
}

/**
 * 읽기에 성공한 요약을 정상/지원 형식 손상/미지원으로 분류한다.
 * - 인수 : row : 실제 주키와 unknown payload
 * - 반환값 : 정상 요약 또는 원본을 수정하지 않는 분류
 */
export function readPracticeRecordSummary(row: PracticeRecordRow): PracticeSummaryRead {
  if (!object(row.value) || row.value.recordSchemaVersion !== PRACTICE_RECORD_SCHEMA_VERSION) {
    return { kind: "unsupported", key: row.key };
  }

  // 지원하는 형식에 대해서만 필수값 손상을 판정한다. 미지원 형식은 정리 대상으로 바꾸지 않는다.
  if (!validStoredSummary(row.value, row.key)) return { kind: "corrupted", key: row.key };
  return { kind: "valid", summary: copySummary(row.value) };
}

/**
 * 검증된 집계에서 명시 필드만 복사한다.
 * - 인수 : value : 검증된 상세 집계
 * - 반환값 : 고정한 집계/보너스 객체
 */
function copyCounts(value: Pick<PracticeResult, "pitchCounts" | "timingCounts" | "effectCounts" | "effectBonusScore">) {
  const p = value.pitchCounts, t = value.timingCounts, e = value.effectCounts;
  return {
    pitchCounts: Object.freeze({ perfect: p.perfect, ok: p.ok, bad: p.bad, miss: p.miss }),
    timingCounts: Object.freeze({ onTime: t.onTime, early: t.early, late: t.late, bad: t.bad, miss: t.miss }),
    effectCounts: Object.freeze({ gliss: e.gliss, vib: e.vib, trem: e.trem }),
    effectBonusScore: value.effectBonusScore
  };
}

/**
 * 저장값으로 결과를 복원한다. 요약은 readPracticeRecordSummary에서 검증한 값이어야 한다.
 * - 인수 : summary : 유효 요약
 * - 인수 : row : 성공적으로 읽은 상세 또는 실제 부재(null)
 * - 반환값 : 기존 PracticeResult 또는 상세 열람 불가 사유
 */
export function restorePracticeRecord(
  summary: PracticeRecordSummary,
  row: PracticeRecordRow | null
): PracticeDetailRead {
  if (!row) return { kind: "unavailable", reason: "missing" };
  const value = row.value;
  if (!object(value) || value.recordSchemaVersion !== PRACTICE_RECORD_SCHEMA_VERSION) return { kind: "unavailable", reason: "unsupported" };
  if (row.key !== summary.sequence || value.sequence !== summary.sequence || !validCounts(summary, value)) {
    return { kind: "unavailable", reason: "invalid" };
  }

  // 필수 집계가 유효한 상세만 결과로 복원하며 그래프 오류는 별도 상태로 분리한다.
  const detail = value as unknown as PracticeRecordDetail;
  return {
    kind: "valid",
    result: Object.freeze({
      title: summary.title,
      artist: summary.artist,
      mode: summary.mode,
      activeTrackIds: summary.activeTrackIds,
      effectiveTrackDifficulty: summary.effectiveTrackDifficulty,
      judgeVersion: summary.judgeVersion,
      totalScore: summary.totalScore,
      bestCombo: summary.bestCombo,
      fullCombo: summary.fullCombo,
      pitchAccuracyPercent: summary.pitchAccuracyPercent,
      timingAccuracyPercent: summary.timingAccuracyPercent,
      ...copyCounts(detail),
      graph: readGraph(value.graph, summary.mode)
    })
  };
}

/**
 * 실행 정보와 확정 결과로 DB 순번 부여 전 후보를 만든다.
 * - 인수 : completion : 저장 자격을 확인한 정상 완료
 * - 인수 : chartHash : 해당 실행 준비 때 고정한 입력의 식별값
 * - 반환값 : 최종 필수값 검사에 통과한 후보 또는 null. 사용자 승인은 서비스에서 별도 확인
 */
export function createPracticeRecordCandidate(
  completion: PracticeCompletion,
  chartHash: string
): PracticeRecordCandidate | null {
  const { run, result } = completion;
  if (completion.eligibility.kind !== "eligible" || !isPracticeResultRecordable(result)
    || run.chartNoteCount === null) return null;

  // 표시 문자열만 저장 길이에 맞춰 축약하고 점수·정확도는 확정값을 그대로 사용한다.
  const title = truncateLabel(result.title), artist = truncateLabel(result.artist);
  // 임시 순번은 검증에만 쓰고 반환 후보에는 넣지 않는다. 실제 순번은 DB add에서 부여한다.
  const read = readPracticeRecordSummary({
    key: 1,
    value: {
      ...result,
      recordSchemaVersion: PRACTICE_RECORD_SCHEMA_VERSION,
      sequence: 1,
      runId: run.runId,
      chartHash,
      completedAtMs: completion.completedAtMs,
      chartDurationMs: run.chartDurationMs,
      chartNoteCount: run.chartNoteCount,
      title: title.text,
      artist: artist.text,
      titleTruncated: title.truncated,
      artistTruncated: artist.truncated
    }
  });
  if (read.kind !== "valid") return null;

  // 검증용 순번을 제거한 요약과 집계·그래프 상세를 서로 다른 저장소의 입력으로 나눈다.
  const { sequence: _sequence, ...summary } = read.summary;
  return Object.freeze({
    summary: Object.freeze(summary),
    detail: Object.freeze({
      recordSchemaVersion: PRACTICE_RECORD_SCHEMA_VERSION,
      ...copyCounts(result),
      graph: readGraph(result.graph, result.mode)
    })
  });
}
