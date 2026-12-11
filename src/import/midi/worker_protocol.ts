/** MIDI Worker 메시지 계약. 원본 이벤트/정규화 음 목록은 Worker 밖으로 보내지 않는다. */
import type { MidiInputGroup } from "./types";
import type { MidiGrouping } from "./types";
import type { MidiScoreOptions, MidiScoreCandidate, PreparedMidiScore } from "./scorefile";

/** 선택 화면용 그룹 요약. noteCount는 중첩 정리 후 양수 음수다. */
export type MidiGroupSummary = Omit<MidiInputGroup, "notes"> & { noteCount: number };
/** 파일 해석 후 메인 스레드가 보관하는 작은 요약. */
export type MidiSourceSummary = { groups: MidiGroupSummary[]; durationSeconds: number };
/** 실제 셀 생성 전 표시/확인할 정보. candidateId와 동의를 함께 취급한다. */
export type MidiCandidateSummary = Pick<PreparedMidiScore, "excluded" | "noteCount" | "cellCount" | "jsonBytes" | "confirmations"> & {
  candidateId: number; columnCount: number; durationSeconds: number;
};
/** 각 요청은 세션 내 단조 증가 ID를 갖는다. build는 prepare의 ID에 귀속한다. */
export type MidiWorkerRequest = { id: number } & (
  | { type: "load"; bytes: ArrayBuffer; grouping?: MidiGrouping }
  | { type: "prepare"; options: MidiScoreOptions }
  | { type: "build"; candidateId: number }
  | { type: "discard" }
);
/** 오류는 부분 후보를 반환하지 않는다. candidate는 한 번의 구조화 복제로 전달한다. */
export type MidiWorkerResponse = { id: number } & (
  | { type: "loaded"; source: MidiSourceSummary }
  | { type: "prepared"; summary: MidiCandidateSummary }
  | { type: "built"; candidate: MidiScoreCandidate }
  | { type: "discarded" }
  | { type: "error"; error: { code: string; message: string } }
);
