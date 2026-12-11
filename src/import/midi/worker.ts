/** MIDI 전용 module Worker 진입점. 동기 계산 중 취소는 메인 세션의 terminate로 처리한다. */
import { createMidiWorkerEngine } from "./worker_engine";
import type { MidiWorkerRequest, MidiWorkerResponse } from "./worker_protocol";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<MidiWorkerRequest>) => void) | null;
  postMessage: (message: MidiWorkerResponse) => void;
};
const handle = createMidiWorkerEngine();
/**
 * Worker 요청 결과를 단일 메시지로 전달하여 내부 공유 참조를 보존한다.
 * - 인수 : event : 세션 요청
 * - 반환값 : 없음
 */
scope.onmessage = (event) => { scope.postMessage(handle(event.data)); };
