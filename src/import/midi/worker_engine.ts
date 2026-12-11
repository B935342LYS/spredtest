/** Worker 한 개의 정규화/준비 캐시. DOM·앱 상태·저장소에 접근하지 않는다. */
import { decodeMidi } from "./decode";
import { normalizeMidi } from "./normalize";
import { prepareMidiScore, buildMidiScoreCandidate, type PreparedMidiScore } from "./scorefile";
import type { NormalizedMidi } from "./types";
import type { MidiWorkerRequest, MidiWorkerResponse } from "./worker_protocol";

/**
 * 파일당 정규화 결과 하나와 현재 준비 계획 하나만 유지한다.
 * - 인수 : 없음
 * - 반환값 : 동기 요청 처리 함수. 실행 중 취소는 외부 Worker.terminate가 담당한다.
 */
export function createMidiWorkerEngine(): (request: MidiWorkerRequest) => MidiWorkerResponse {
  let midi: NormalizedMidi | null = null;
  let prepared: { id: number; score: PreparedMidiScore } | null = null;
  /**
   * 요청에 따라 캐시를 교체하거나 후보를 생성한다.
   * - 인수 : request : 메인 세션 요청
   * - 반환값 : 동일 요청 ID의 결과 또는 오류
   */
  return function handle(request) {
    const id = request.id;
    try {
      if (request.type === "load") {
        // 이전 파일/후보를 먼저 버려 실패 후에도 재사용되지 않게 한다.
        midi = null;
        prepared = null;
        const decoded = decodeMidi(new Uint8Array(request.bytes));
        if (!decoded.ok) return { id, type: "error", error: decoded.error };
        midi = normalizeMidi(decoded.midi, request.grouping);
        return { id, type: "loaded", source: { durationSeconds: midi.durationSeconds,
          groups: midi.groups.map(({ notes, ...group }) => ({ ...group, noteCount: notes.length })) } };
      }
      if (request.type === "discard") {
        prepared = null;
        return { id, type: "discarded" };
      }
      if (request.type === "prepare") {
        prepared = null;
        if (!midi) return { id, type: "error", error: { code: "missing-source", message: "MIDI 파일을 다시 선택해 주세요." } };
        const result = prepareMidiScore(midi, request.options);
        if (!result.ok) return { id, type: "error", error: result.error };
        prepared = { id, score: result.value };
        const { excluded, noteCount, cellCount, jsonBytes, confirmations, plan } = result.value;
        return { id, type: "prepared", summary: { candidateId: id, excluded, noteCount, cellCount, jsonBytes,
          confirmations, columnCount: plan.columnCount, durationSeconds: midi.durationSeconds } };
      }
      if (!prepared || prepared.id !== request.candidateId) {
        return { id, type: "error", error: { code: "stale-candidate", message: "설정이 변경되었습니다. 다시 변환해 주세요." } };
      }
      // 생성 후 큰 후보는 캐시하지 않는다. postMessage가 끝나면 Worker의 후보 참조도 해제된다.
      const score = prepared.score;
      prepared = null;
      const result = buildMidiScoreCandidate(score);
      return result.ok ? { id, type: "built", candidate: result.value } : { id, type: "error", error: result.error };
    } catch {
      prepared = null;
      return { id, type: "error", error: { code: "worker-computation", message: "MIDI 처리에 실패했습니다. 설정을 바꾸거나 파일을 다시 선택해 주세요." } };
    }
  };
}
