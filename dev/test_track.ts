import { readFileSync } from "node:fs";

import { buildAudioSchedule } from "../src/audio/audio_schedule_builder";
import { createRuntimeDocument } from "../src/core/score/create_runtime_document";
import type { ScoreFile, TrackId } from "../src/core/score/types";
import {
  applyActiveTrackIdsToState,
  buildRuntimeArtifacts,
  createInitialState,
  loadScoreTextAsInitialState,
} from "../src/app/app_runtime";
import { applyScoreCellRawTextBatch } from "../src/app/edit/edit_apply";
import { toggleActiveTrackId } from "../src/app/app_track_binding";
import { INACTIVE_TRACK_ALPHA, TRACK_UI_ORDER, TRACK_DRAW_ORDER, getTrackDrawOrder } from "../src/track/track_control";
import { TRACK_IDS, MAX_TRACK_COUNT, isTrackId } from "../src/core/score/score_definition";
import { loadActiveTrackIdsFromLocalStorage, saveActiveTrackIdsToLocalStorage } from "../src/infra/track_preferences";

/**
 * 테스트 조건이 거짓이면 프로세스를 실패 상태로 만든다.
 * - 인수 : condition : 통과 여부
 * - 인수 : message : 실패 시 출력할 설명
 * - 반환값 : 없음
 */
function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

const fixtureUrl = new URL("./test_cases/minimal-valid-score.json", import.meta.url);
// UI와 canvas는 역순이지만 공용 저장 순서 자체를 뒤집어서는 안 된다.
assert(TRACK_IDS.join() === "basic,optional,extra" && MAX_TRACK_COUNT === 3, "Score track contract must remain three tracks.");
assert(TRACK_UI_ORDER.join() === "basic,optional,extra", "UI order must remain unchanged.");
assert(TRACK_DRAW_ORDER.join() === "extra,optional,basic", "Draw order must preserve basic on top.");
assert(getTrackDrawOrder("extra") < getTrackDrawOrder("basic"), "Extra must draw before basic.");
for (const value of ["basic", "optional", "extra"]) {
  assert(isTrackId(value), "Supported track IDs should pass the shared guard.");
}
for (const value of ["track-4", "Basic", " basic", "", null, undefined, 0, {}, ["basic"]]) {
  assert(!isTrackId(value), "Unknown or non-string track IDs should fail the shared guard.");
}
const jsonText = readFileSync(fixtureUrl, "utf8");
const baseDocument = createRuntimeDocument(JSON.parse(jsonText) as ScoreFile);
const applyResult = applyScoreCellRawTextBatch(baseDocument.score, [
  {
    selection: {
      trackId: "optional",
      rowId: "s1-note-60",
      rowKind: "note",
      col: 0,
    },
    rawText: "C4",
  },
  {
    selection: {
      trackId: "extra",
      rowId: "s1-note-64",
      rowKind: "note",
      col: 0,
    },
    rawText: "E4",
  },
]);

assert(applyResult.ok, "Track fixture edits should apply.");

if (!applyResult.ok) {
  throw new Error("Track fixture setup failed.");
}

const document = createRuntimeDocument(applyResult.score);
const basicOnlyArtifacts = buildRuntimeArtifacts(document, ["basic"]);
const allTrackArtifacts = buildRuntimeArtifacts(document, ["basic", "optional", "extra"]);
const emptyTrackArtifacts = buildRuntimeArtifacts(document, []);
const basicOnlySchedule = buildAudioSchedule({
  analysis: basicOnlyArtifacts.analysis,
  activeTrackIds: ["basic"],
});
const optionalExtraSchedule = buildAudioSchedule({
  analysis: basicOnlyArtifacts.analysis,
  activeTrackIds: ["optional", "extra"],
});
const emptySchedule = buildAudioSchedule({
  analysis: basicOnlyArtifacts.analysis,
  activeTrackIds: [],
});
const initialState = createInitialState(document);
const emptyTrackState = applyActiveTrackIdsToState(initialState, []);

assert(
  toggleActiveTrackId(["basic"], "basic").length === 0,
  "Track toggle should allow empty activeTrackIds.",
);
assert(
  toggleActiveTrackId(["extra"], "basic").join(",") === "basic,extra",
  "Track toggle should normalize active track order to UI order.",
);
assert(
  basicOnlyArtifacts.renderInput.noteItems.some((item) =>
    item.trackId === "basic" && item.renderAlpha === 1
  ),
  "Basic active renderer items should use full alpha.",
);
assert(
  basicOnlyArtifacts.renderInput.noteItems.some((item) =>
    item.trackId === "optional" && item.renderAlpha === INACTIVE_TRACK_ALPHA
  ),
  "Optional inactive renderer items should use inactive alpha.",
);
assert(
  allTrackArtifacts.renderInput.noteItems.every((item) => item.renderAlpha === 1),
  "All active renderer items should use full alpha.",
);
assert(
  emptyTrackArtifacts.renderInput.noteItems.every((item) =>
    item.renderAlpha === INACTIVE_TRACK_ALPHA
  ),
  "Empty activeTrackIds should render all note items with inactive alpha.",
);
assert(
  basicOnlySchedule.events.every((event) => event.trackId === "basic"),
  "Basic-only schedule should include only basic events.",
);
assert(
  optionalExtraSchedule.events.length === 2 &&
    optionalExtraSchedule.events.every((event) => event.trackId !== "basic"),
  "Optional+extra schedule should include only optional and extra events.",
);
assert(emptySchedule.events.length === 0, "Empty activeTrackIds should create an empty schedule.");
assert(
  emptyTrackState.activeTrackIds.length === 0 &&
    emptyTrackState.renderInput.noteItems.every((item) => item.renderAlpha === INACTIVE_TRACK_ALPHA),
  "App state track update should rebuild renderer input without parse/analyze changes.",
);

// 3개 트랙의 모든 조합으로 로드하여 상태·첫 렌더·재생 필터가 일치하는지 확인한다.
const trackIds: TrackId[] = ["basic", "optional", "extra"];
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
let stored: string | null = null;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: () => stored,
  setItem: (_key: string, value: string) => { stored = value; },
} });
for (let mask = 0; mask < 8; mask += 1) {
  const activeTrackIds = trackIds.filter((_, index) => (mask & (1 << index)) !== 0);
  saveActiveTrackIdsToLocalStorage(activeTrackIds);
  const restored = loadActiveTrackIdsFromLocalStorage();
  assert(restored.join() === activeTrackIds.join(), "All eight selections, including empty, must survive storage.");
  const loaded = loadScoreTextAsInitialState(JSON.stringify(document.score), "Track test", "loaded", restored);
  if (!loaded.ok) throw new Error(loaded.message);
  assert(loaded.state.activeTrackIds.join() === activeTrackIds.join(), "Load should preserve the selected tracks.");
  assert(loaded.state.activeTrackIds !== activeTrackIds, "Loaded state should own its track array.");
  assert(loaded.state.renderInput.noteItems.every((item) =>
    item.renderAlpha === (activeTrackIds.includes(item.trackId as TrackId) ? 1 : INACTIVE_TRACK_ALPHA)
  ), "First loaded render should use the preserved track selection.");
  const schedule = buildAudioSchedule({ analysis: loaded.state.analysis, activeTrackIds: loaded.state.activeTrackIds });
  assert(schedule.events.every((event) => activeTrackIds.includes(event.trackId)), "Loaded playback should exclude inactive tracks.");
  assert(activeTrackIds.length === 0 ? schedule.events.length === 0 : schedule.events.length > 0, "Loaded schedule should reflect empty/nonempty track selection.");
}
for (const invalid of [null, "", "{", "null", "{}", "true", '"basic"', '["unknown"]', '["extra",null]', '["extra","unknown"]']) {
  stored = invalid;
  assert(loadActiveTrackIdsFromLocalStorage().join() === "basic", "Missing/corrupt selection must fall back to basic.");
  assert(stored === invalid, "Reading must not rewrite storage.");
}
stored = '["extra","basic","extra","optional"]';
assert(loadActiveTrackIdsFromLocalStorage().join() === "basic,optional,extra", "Duplicate and unordered IDs normalize.");
const firstRead = loadActiveTrackIdsFromLocalStorage(); firstRead.length = 0;
assert(loadActiveTrackIdsFromLocalStorage().length === 3, "Reads own their arrays.");
Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
assert(loadActiveTrackIdsFromLocalStorage().join() === "basic", "Blocked storage must not prevent boot.");
const sessionSelection: TrackId[] = ["extra"];
saveActiveTrackIdsToLocalStorage(sessionSelection);
assert(sessionSelection.join() === "extra", "Failed write must not mutate the session selection.");
if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
else Reflect.deleteProperty(globalThis, "localStorage");
assert(initialState.activeTrackIds.join() === "basic", "First launch should retain basic as its default.");

console.log("Track layer test completed.");
