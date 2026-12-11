/** MIDI 세션 수명. 현재 앱 문서/DOM과 분리하며 적용할 후보만 한 번 인계한다. */
import type { MidiScoreCandidate, MidiScoreOptions } from "./scorefile";
import type { MidiGrouping } from "./types";
import type { MidiCandidateSummary, MidiSourceSummary, MidiWorkerRequest, MidiWorkerResponse } from "./worker_protocol";

/** 테스트에서도 종료/늦은 전달을 주입할 수 있는 Worker 최소 경계. */
export type MidiWorkerPort = Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror" | "onmessageerror">;
/** 후보 객체를 포함하지 않는 UI 상태. 읽기 때 복사되므로 승인 조건을 외부에서 바꿀 수 없다. */
export type MidiSessionState = {
  phase: "idle" | "loading" | "source" | "preparing" | "confirming" | "building" | "ready" | "error" | "closed";
  source: MidiSourceSummary | null;
  summary: MidiCandidateSummary | null;
  error: { code: string; message: string } | null;
};

/**
 * Vite가 별도 번들로 만드는 전용 Worker를 연다.
 * - 인수 : 없음
 * - 반환값 : 새 Worker
 */
export function createMidiWorker(): MidiWorkerPort {
  return new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
}

/**
 * 독립 가져오기 세션을 만든다. 호출자는 설정/현재 문서 변경 시 invalidate를 호출한다.
 * - 인수 : factory : 브라우저 Worker 생성 또는 테스트 대역
 * - 반환값 : 파일/변환/확인/취소 및 후보 인계 API
 */
export function createMidiImportSession(factory: () => MidiWorkerPort = createMidiWorker) {
  let state: MidiSessionState = { phase: "idle", source: null, summary: null, error: null };
  let worker: MidiWorkerPort | null = null;
  let file: Blob | null = null;
  let loaded = false;
  let grouping: MidiGrouping = "instrument";
  let generation = 0;
  let sequence = 0;
  let candidate: MidiScoreCandidate | null = null;
  let pending: { id: number; resolve: (value: MidiWorkerResponse | null) => void } | null = null;

  /**
   * 계산과 대기 Promise를 함께 종료한다. 원본 Blob은 재시도용으로 별도 유지한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function stopWorker() {
    const previous = worker;
    worker = null;
    loaded = false;
    if (previous) {
      previous.onmessage = previous.onerror = previous.onmessageerror = null;
      previous.terminate();
    }
    pending?.resolve(null);
    pending = null;
  }

  /**
   * 오류를 표시하고 실패 후보를 제거한다.
   * - 인수 : error : 짧은 실패 원인
   * - 반환값 : 없음
   */
  function fail(error: { code: string; message: string }) {
    candidate = null;
    state = { ...state, phase: "error", summary: null, error };
  }

  /**
   * 한 요청만 실행한다. 종료된 Worker의 늦은 결과는 객체와 요청 ID로 거른다.
   * - 인수 : request : Worker 요청
   * - 반환값 : 응답, 취소 시 null
   */
  function send(request: MidiWorkerRequest): Promise<MidiWorkerResponse | null> {
    return new Promise((resolve) => {
      try {
        if (!worker) {
          const port = factory();
          worker = port;
          port.onmessage = (event: MessageEvent<MidiWorkerResponse>) => {
            if (worker !== port || pending?.id !== event.data.id) return;
            const done = pending;
            pending = null;
            done.resolve(event.data);
          };
          // Worker 실행/메시지 역직렬화 실패는 현재 요청만 끝내며 재시도 가능 상태로 둔다.
          port.onerror = port.onmessageerror = () => {
            if (worker !== port) return;
            stopWorker();
            fail({ code: "worker-failed", message: "MIDI 작업을 완료하지 못했습니다. 다시 시도해 주세요." });
          };
        }
        pending = { id: request.id, resolve };
        worker.postMessage(request, request.type === "load" ? [request.bytes] : []);
      } catch {
        stopWorker();
        fail({ code: "worker-start", message: "MIDI 작업을 시작하지 못했습니다. 다시 시도해 주세요." });
        resolve(null);
      }
    });
  }

  /**
   * Blob을 다시 읽어 버퍼 소유권을 Worker로 이전한다.
   * - 인수 : token : 현재 작업 세대
   * - 반환값 : 해당 세대에서 원본 해석 완료 여부
   */
  async function ensureLoaded(token: number): Promise<boolean> {
    if (loaded) return true;
    if (!file) return false;
    try {
      state.phase = "loading";
      const bytes = await file.arrayBuffer();
      if (token !== generation) return false;
      const response = await send({ id: ++sequence, type: "load", bytes, grouping });
      if (token !== generation || !response) return false;
      if (response.type === "error") { fail(response.error); return false; }
      if (response.type !== "loaded") return false;
      loaded = true;
      state = { phase: "source", source: response.source, summary: null, error: null };
      return true;
    } catch {
      if (token === generation) fail({ code: "file-read", message: "MIDI 파일을 읽지 못했습니다. 다시 선택해 주세요." });
      return false;
    }
  }

  /**
   * 설정/문서 변경 시 후보와 동의를 무효화한다. 유휴 Worker의 원본 캐시는 유지한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function invalidate() {
    if (state.phase === "closed") return;
    generation++;
    candidate = null;
    if (pending || state.phase === "loading") stopWorker();
    else if (worker) {
      try { worker.postMessage({ id: ++sequence, type: "discard" } satisfies MidiWorkerRequest); }
      catch { stopWorker(); }
    }
    state = { phase: state.source ? "source" : "idle", source: state.source, summary: null, error: null };
  }

  /**
   * 새 파일 또는 같은 파일 재선택을 새 수명으로 처리한다.
   * - 인수 : selected : 다시 읽을 수 있는 원본 File/Blob
   * - 반환값 : 해석 성공 여부
   */
  async function load(selected: Blob): Promise<boolean> {
    if (state.phase === "closed") return false;
    invalidate();
    stopWorker();
    file = selected;
    state.source = null;
    return ensureLoaded(generation);
  }

  /**
   * 승인된 준비 계획으로만 셀을 생성하고 후보를 보관한다.
   * - 인수 : token : 현재 세대
   * - 인수 : candidateId : 준비 계획 ID
   * - 반환값 : 후보 준비 성공 여부
   */
  async function build(token: number, candidateId: number): Promise<boolean> {
    state.phase = "building";
    const response = await send({ id: ++sequence, type: "build", candidateId });
    if (token !== generation || !response) return false;
    if (response.type === "error") { fail(response.error); return false; }
    if (response.type !== "built") return false;
    candidate = response.candidate;
    state.phase = "ready";
    return true;
  }

  /**
   * 명시적 Convert. 확인이 필요하면 생성 전에 confirming 상태에서 멈춘다.
   * - 인수 : options : 배정/SPB/레이아웃 선택의 복사 가능한 값
   * - 반환값 : 준비 성공 여부(확인 대기 또는 최종 후보 준비)
   */
  async function convert(options: MidiScoreOptions): Promise<boolean> {
    if (state.phase === "closed" || !file) return false;
    invalidate();
    const token = generation;
    // 파일 재읽기 중 호출자 설정이 바뀌어도 이 Convert의 설정은 고정한다.
    const snapshot = structuredClone(options);
    if (!await ensureLoaded(token) || token !== generation) return false;
    state.phase = "preparing";
    const response = await send({ id: ++sequence, type: "prepare", options: snapshot });
    if (token !== generation || !response) return false;
    if (response.type === "error") { fail(response.error); return false; }
    if (response.type !== "prepared") return false;
    state.summary = response.summary;
    if (Object.values(response.summary.confirmations).some(Boolean)) {
      state.phase = "confirming";
      return true;
    }
    return build(token, response.summary.candidateId);
  }

  /**
   * 20분/열/용량/음정 제외를 현재 후보에 묶어 한 번 확인한다.
   * - 인수 : candidateId : 화면에 표시한 요약 ID
   * - 인수 : accepted : 사용자 명시적 동의
   * - 반환값 : 승인 후 후보 생성 성공 여부
   */
  async function confirm(candidateId: number, accepted: boolean): Promise<boolean> {
    if (state.phase !== "confirming" || state.summary?.candidateId !== candidateId) return false;
    if (!accepted) { invalidate(); return false; }
    return build(generation, candidateId);
  }

  /**
   * 취소는 실제 Worker를 종료한다. 같은 파일 재시도용 Blob은 유지한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function cancel() { invalidate(); stopWorker(); }

  /**
   * 대화상자 닫기/적용 완료 시 파일과 모든 후보 참조를 해제한다.
   * - 인수 : 없음
   * - 반환값 : 없음
   */
  function close() {
    cancel();
    file = null;
    state = { phase: "closed", source: null, summary: null, error: null };
  }

  /**
   * Import 직전에 준비 후보의 소유권을 한 번만 넘기고 세션을 닫는다.
   * - 인수 : candidateId : 화면에서 Import한 후보 ID
   * - 반환값 : 적용할 산출물 또는 무효/미승인 시 null
   */
  function takeCandidate(candidateId: number): MidiScoreCandidate | null {
    if (state.phase !== "ready" || state.summary?.candidateId !== candidateId || !candidate) return null;
    const result = candidate;
    close();
    return result;
  }

  /**
   * 외부 변이에 영향받지 않는 작은 상태 snapshot을 반환한다.
   * - 인수 : 없음
   * - 반환값 : 현재 상태 복사본
   */
  function getState(): MidiSessionState { return structuredClone(state); }
  /**
   * 그룹 모드 변경은 이전 캐시/승인을 폐기하고 보관한 파일을 다시 해석한다.
   * - 인수 : mode : 사용자가 선택한 그룹 모드
   * - 반환값 : 재해석 성공 여부. 파일 선택 전에는 모드만 보관한다.
   */
  async function regroup(mode: MidiGrouping): Promise<boolean> {
    if (state.phase === "closed") return false;
    grouping = mode;
    invalidate();
    stopWorker();
    state.source = null;
    if (!file) { state.phase = "idle"; return true; }
    return ensureLoaded(generation);
  }
  return { load, regroup, convert, confirm, invalidate, cancel, close, takeCandidate, getState };
}
