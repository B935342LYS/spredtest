/**
 * RuntimeDocument에서 app 상태와 renderer 입력을 재생성하는 경계를 담당한다.
 */

import { collectScoreWarnings } from "../core/score/score_warnings";
import { loadYoutubeLocalOffsetMs } from "../infra/youtube_preferences";
import { analyzeDocument } from "../core/analyze/analyze_full";
import type { AnalysisResult } from "../core/analyze/types";
import { buildParsedDocument } from "../core/parse/build_parsed_document";
import type { ParsedScoreDocument } from "../core/parse/types";
import {
  createRuntimeDocument,
  loadRuntimeDocument,
} from "../core/score/create_runtime_document";
import type {
  GlobalKind,
  MusicData,
  RuntimeDocument,
  ScoreFile,
  TrackId,
} from "../core/score/types";
import {
  buildCanvasGlobalTextRenderItems,
  buildCanvasGlobalMarkerItems,
  buildCanvasMuteRenderItems,
  buildCanvasNoteMarkerItems,
  buildCanvasNoteRenderItems,
} from "../renderer/canvas_item_builder";
import { sortCanvasMarkerItems } from "../renderer/canvas_item_order";
import type { CanvasAnalyzedRenderInput } from "../renderer/canvas_types";
import type { CanvasRenderInput } from "../renderer/canvas_types";
import { buildScoreTextEditPartialArtifacts } from "../orchestration/partial_rebuild/partial_rebuild_artifacts";
import { createCanvasRenderInput } from "./canvas_renderer_adapter";
import {
  applyNoteCellRawText,
  applyScoreCellRawTextBatch,
} from "./edit/edit_apply";
import type { ScoreTextEdit } from "../core/score/score_text_edit";
import { createUndoHistoryState } from "./edit/edit_history";
import { measurePerf } from "../infra/perf_profiler";
import type {
  AppState,
  LoopState,
  ScoreOrigin,
  ScoreSelection,
} from "./app_types";
import { applyLayoutDraftToScore } from "./layout/layout_apply";
import { createLayoutDraftBundle } from "./layout/layout_draft";
import type { LayoutDraftBundle } from "./layout/layout_types";
import { DEFAULT_ACTIVE_TRACK_IDS } from "../track/track_control";
import { loadGameHitEffectModeFromLocalStorage, loadGameSyncOffsetMsFromLocalStorage, loadGameDisplayOffsetMsFromLocalStorage } from "../infra/game_preferences";
import { touchScoreUpdatedAt } from "./score_timestamp";
import {
  clampYoutubeOffsetMs,
  allowLargeScoreOperation,
  type ConfirmLargeScore,
} from "../core/score/score_limits";

const CLEAR_ALL_COLUMN_COUNT = 1000;
const DEFAULT_GLOBAL_RAW_TEXT_BY_KIND: Record<GlobalKind, string> = {
  bpm: "120",
  beatsPerBar: "4",
  stepsPerBeat: "4",
  dynamics: "100",
};
const DEFAULT_LOOP_STATE: LoopState = {
  enabled: false,
  startTick: null,
  endTick: null,
  pickMode: null,
};

/**
 * 새 악보 또는 Clear All에서 사용할 musicData 기본값을 만든다.
 * - 인수 : timestamp : createdAt/updatedAt에 함께 사용할 ISO 시각 문자열
 * - 반환값 : 필수 musicData 필드를 모두 채운 기본 metadata
 */
function createDefaultMusicData(timestamp: string): MusicData {
  return {
    musicTitle: "Unknown",
    musicArtist: "Unknown",
    musicGenre: "Unknown",
    scoreWriter: "Anonymous",
    comment: "",
    scoreDifficulty: {
      basic: 0,
      optional: 0,
      extra: 0,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
    youtube: {
      videoId: "",
      offsetMs: 0,
    },
  };
}

/**
 * 현재 score의 표시 열 범위를 사용자 메시지로 만든다.
 * - 인수 : score : 현재 런타임 score JSON
 * - 반환값 : 0-based column 범위 메시지
 */
export function formatLoadedColumnStatus(score: ScoreFile): string {
  const lastCol = Math.max(0, score.globalLines.columnCount - 1);

  return `Loaded. cols 0-${lastCol}`;
}

/**
 * RuntimeDocument에서 parser/analyzer/renderer 입력을 재생성한다.
 * - 인수 : document : 인덱스가 생성된 런타임 문서
 * - 반환값 : 현재 score에서 파생된 분석 및 렌더 입력 묶음
 */
export function buildRuntimeArtifacts(
  document: RuntimeDocument,
  activeTrackIds: readonly TrackId[] = DEFAULT_ACTIVE_TRACK_IDS,
  reverseRows = false,
): {
  parsed: ParsedScoreDocument;
  analysis: AnalysisResult;
  renderInput: CanvasAnalyzedRenderInput;
} {
  // parser와 analyzer는 RuntimeDocument의 score/index를 기준으로 전체 산출물을 다시 만든다.
  const parsed = buildParsedDocument(document);
  const analysis = analyzeDocument({
    score: document.score,
    indexes: document.indexes,
    parsed,
  });
  return {
    parsed,
    analysis,
    // note layer는 analyzer 결과만 소비하도록 renderer 입력에 noteItems를 덧붙인다.
    renderInput: buildAnalyzedCanvasRenderInput(document, analysis, activeTrackIds, reverseRows),
  };
}

/**
 * 기존 analyzer 결과와 active track 상태에서 renderer 입력만 다시 만든다.
 * - 인수 : document : 현재 런타임 문서
 * - 인수 : analysis : 기존 analyzer 결과
 * - 인수 : activeTrackIds : renderer alpha에 반영할 active track 목록
 * - 반환값 : renderer가 소비할 분석 포함 canvas 입력
 */
export function buildAnalyzedCanvasRenderInput(
  document: RuntimeDocument,
  analysis: AnalysisResult,
  activeTrackIds: readonly TrackId[],
  reverseRows = false,
): CanvasAnalyzedRenderInput {
  const renderInput = applyReverseRowsOption(
    createCanvasRenderInput(document),
    reverseRows,
  );
  const globalMarkerItems = buildCanvasGlobalMarkerItems(analysis);
  const noteMarkerItems = buildCanvasNoteMarkerItems(analysis, activeTrackIds);

  return {
    ...renderInput,
    globalTextItems: buildCanvasGlobalTextRenderItems(document.score),
    noteItems: buildCanvasNoteRenderItems(analysis, activeTrackIds),
    muteItems: buildCanvasMuteRenderItems(analysis, activeTrackIds),
    globalMarkerItems,
    noteMarkerItems,
    // 분리 목록의 객체를 재사용하되 새 배열만 정렬하여 각 그룹의 순서를 보존한다.
    markerItems: sortCanvasMarkerItems([...globalMarkerItems, ...noteMarkerItems]),
  };
}

/**
 * renderer source row에서 전역 행은 유지하고 나머지 score body 행만 뒤집는다.
 * - 인수 : input : score 저장 순서로 만든 renderer 입력
 * - 인수 : reverseRows : score body 행 순서를 뒤집을지 여부
 * - 반환값 : 표시용 행 순서가 반영된 renderer 입력
 */
export function applyReverseRowsOption(
  input: CanvasRenderInput,
  reverseRows: boolean,
): CanvasRenderInput {
  if (!reverseRows) {
    return input;
  }

  const globalRows = input.rows.filter((row) => row.kind === "global");
  const bodyRows = input.rows.filter((row) => row.kind !== "global").reverse();

  return {
    ...input,
    rows: [...globalRows, ...bodyRows],
  };
}

/**
 * RuntimeDocument를 AppState 초기값으로 변환한다.
 * - 인수 : document : 로드된 런타임 문서
 * - 인수 : scoreOrigin : 현재 score가 앱에 들어온 출처
 * - 인수 : activeTrackIds : 첫 표시·편집·재생에 사용할 활성 트랙 목록
 * - 반환값 : 첫 렌더에 필요한 앱 상태
 */
export function createInitialState(
  document: RuntimeDocument,
  scoreOrigin: ScoreOrigin = "loaded",
  activeTrackIds: readonly TrackId[] = DEFAULT_ACTIVE_TRACK_IDS,
): AppState {
  const artifacts = buildRuntimeArtifacts(document, activeTrackIds);

  return {
    document,
    scoreOrigin,
    parsed: artifacts.parsed,
    analysis: artifacts.analysis,
    renderInput: artifacts.renderInput,
    activeTrackIds: [...activeTrackIds],
    reverseRows: false,
    menuTheme: "light",
    speedScale: 1,
    textOff: false,
    loop: { ...DEFAULT_LOOP_STATE },
    gameSyncOffsetMs: loadGameSyncOffsetMsFromLocalStorage(),
    gameDisplayOffsetMs: loadGameDisplayOffsetMsFromLocalStorage(),
    gameHitEffectMode: loadGameHitEffectModeFromLocalStorage(),
    youtubeLocalOffsetMs: loadYoutubeLocalOffsetMs(),
    practiceJudgeMode: "standard",
    gameMode: { kind: "off" },
    history: createUndoHistoryState(),
    mode: { kind: "view" },
    busy: { kind: "idle" },
    statusMessage: {
      level: "info",
      text: formatLoadedColumnStatus(document.score),
    },
    selection: null,
    rangeSelection: null,
    rangeClipboard: null,
    pastePreview: {
      anchorCol: null,
    },
    layout: null,
    defaultLayoutDraft: createLayoutDraftBundle(document.score),
  };
}

/**
 * active track 목록만 바꾸고 parse/analyze 없이 renderer 입력을 갱신한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : activeTrackIds : 다음 active track 목록
 * - 반환값 : track layer 상태와 renderer 입력이 갱신된 앱 상태
 */
export function applyActiveTrackIdsToState(
  state: AppState,
  activeTrackIds: TrackId[],
): AppState {
  return {
    ...state,
    activeTrackIds: [...activeTrackIds],
    renderInput: buildAnalyzedCanvasRenderInput(
      state.document,
      state.analysis,
      activeTrackIds,
      state.reverseRows,
    ),
    statusMessage: {
      level: "info",
      text: activeTrackIds.length === 0
        ? "All tracks inactive."
        : `Active tracks: ${activeTrackIds.join(", ")}`,
    },
  };
}

/**
 * score body 행 표시 순서만 전환하고 parse/analyze 없이 renderer 입력을 갱신한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : reverseRows : score body 행을 뒤집을지 여부
 * - 반환값 : reverse 표시 옵션이 반영된 앱 상태
 */
export function applyReverseRowsToState(
  state: AppState,
  reverseRows: boolean,
): AppState {
  return {
    ...state,
    reverseRows,
    renderInput: buildAnalyzedCanvasRenderInput(
      state.document,
      state.analysis,
      state.activeTrackIds,
      reverseRows,
    ),
    statusMessage: {
      level: "info",
      text: reverseRows ? "Reverse row view enabled." : "Normal row view enabled.",
    },
  };
}

/**
 * 메뉴 영역 theme 상태를 앱 상태에 반영한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : menuTheme : 적용할 메뉴 theme
 * - 반환값 : theme 상태가 바뀐 앱 상태
 */
export function applyMenuThemeToState(
  state: AppState,
  menuTheme: AppState["menuTheme"],
): AppState {
  return {
    ...state,
    menuTheme,
    statusMessage: {
      level: "info",
      text: `Menu theme: ${menuTheme}`,
    },
  };
}

/**
 * score 오른쪽에 column을 추가하고 full rebuild 산출물을 만든다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : additionalColumns : 오른쪽에 추가할 column 수
 * - 인수 : confirm : 대용량 확장 확인 함수
 * - 반환값 : columnCount와 runtime artifact가 갱신된 앱 상태
 */
export function applyExpandColumnsToState(
  state: AppState,
  additionalColumns: number,
  confirm?: ConfirmLargeScore,
): AppState {
  if (!Number.isSafeInteger(additionalColumns) || additionalColumns <= 0) {
    return {
      ...state,
      statusMessage: {
        level: "warning",
        text: "Expand columns requires a positive integer.",
      },
    };
  }

  const nextColumnCount = state.document.score.globalLines.columnCount + additionalColumns;

  if (!Number.isSafeInteger(nextColumnCount)) {
    return {
      ...state,
      statusMessage: {
        level: "warning",
        text: "Column count must remain a positive safe integer.",
      },
    };
  }

  // 취소 시 악보·이력·재생 상태를 교체하지 않는다.
  if (!allowLargeScoreOperation(0, nextColumnCount, confirm)) return state;

  const nextScore: ScoreFile = {
    ...state.document.score,
    globalLines: {
      ...state.document.score.globalLines,
      columnCount: nextColumnCount,
    },
  };
  const nextDocument = createRuntimeDocument(nextScore);
  const artifacts = buildRuntimeArtifacts(
    nextDocument,
    state.activeTrackIds,
    state.reverseRows,
  );

  return {
    ...state,
    document: nextDocument,
    parsed: artifacts.parsed,
    analysis: artifacts.analysis,
    renderInput: artifacts.renderInput,
    history: createUndoHistoryState(state.history.maxEntries),
    loop: { ...DEFAULT_LOOP_STATE },
    statusMessage: {
      level: "info",
      text: `Expanded ${additionalColumns} columns. cols 0-${nextColumnCount - 1}`,
    },
  };
}

/**
 * score 오른쪽 끝 column을 제거하고 범위를 벗어난 cell을 삭제한 full rebuild 산출물을 만든다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : trimColumns : 오른쪽에서 제거할 column 수
 * - 반환값 : columnCount와 runtime artifact가 갱신된 앱 상태
 */
export function applyTrimRightColumnsToState(
  state: AppState,
  trimColumns: number,
): AppState {
  if (!Number.isInteger(trimColumns) || trimColumns <= 0) {
    return {
      ...state,
      statusMessage: {
        level: "warning",
        text: "Trim columns requires a positive integer.",
      },
    };
  }

  const currentColumnCount = state.document.score.globalLines.columnCount;
  const nextColumnCount = currentColumnCount - trimColumns;

  if (nextColumnCount < 1) {
    return {
      ...state,
      statusMessage: {
        level: "warning",
        text: "Trim Right must leave at least 1 column.",
      },
    };
  }

  const nextGlobalCells = state.document.score.globalLines.cells
    .filter((cell) => cell.col < nextColumnCount);
  const nextTracks = state.document.score.tracks.map((track) => ({
    ...track,
    cells: track.cells.filter((cell) => cell.col < nextColumnCount),
  }));
  const removedCellCount =
    state.document.score.globalLines.cells.length -
    nextGlobalCells.length +
    state.document.score.tracks.reduce((total, track, index) => (
      total + track.cells.length - (nextTracks[index]?.cells.length ?? 0)
    ), 0);
  const nextScore: ScoreFile = {
    ...state.document.score,
    globalLines: {
      columnCount: nextColumnCount,
      cells: nextGlobalCells,
    },
    tracks: nextTracks,
  };
  const nextDocument = createRuntimeDocument(nextScore);
  const artifacts = buildRuntimeArtifacts(
    nextDocument,
    state.activeTrackIds,
    state.reverseRows,
  );

  return {
    ...state,
    document: nextDocument,
    parsed: artifacts.parsed,
    analysis: artifacts.analysis,
    renderInput: artifacts.renderInput,
    selection: state.selection !== null && state.selection.col >= nextColumnCount
      ? null
      : state.selection,
    rangeSelection: null,
    pastePreview: {
      anchorCol: null,
    },
    history: createUndoHistoryState(state.history.maxEntries),
    loop: { ...DEFAULT_LOOP_STATE },
    statusMessage: {
      level: "info",
      text: `Trimmed ${trimColumns} columns. Removed ${removedCellCount} cell(s). cols 0-${nextColumnCount - 1}`,
    },
  };
}

/**
 * 현재 layout/instData는 유지하고 악보 입력 내용과 metadata를 기본 1000열 score로 초기화한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : timestamp : musicData 생성/수정 시각에 사용할 ISO 시각 문자열
 * - 반환값 : 초기 global 0열과 빈 tracks가 반영된 앱 상태
 */
export function applyClearAllScoreToState(
  state: AppState,
  timestamp = new Date().toISOString(),
): AppState {
  const nextScore: ScoreFile = {
    ...state.document.score,
    musicData: createDefaultMusicData(timestamp),
    globalLines: {
      columnCount: CLEAR_ALL_COLUMN_COUNT,
      cells: state.document.score.layout.rowDefinitions
        .filter((row) => row.type === "global")
        .map((row) => ({
          rowId: row.rowId,
          col: 0,
          rawText: DEFAULT_GLOBAL_RAW_TEXT_BY_KIND[row.kind],
        })),
    },
    tracks: state.document.score.tracks.map((track) => ({
      ...track,
      cells: [],
    })),
  };
  const nextDocument = createRuntimeDocument(nextScore);
  const artifacts = buildRuntimeArtifacts(
    nextDocument,
    state.activeTrackIds,
    state.reverseRows,
  );

  return {
    ...state,
    document: nextDocument,
    parsed: artifacts.parsed,
    analysis: artifacts.analysis,
    renderInput: artifacts.renderInput,
    selection: null,
    rangeSelection: null,
    pastePreview: {
      anchorCol: null,
    },
    history: createUndoHistoryState(state.history.maxEntries),
    loop: { ...DEFAULT_LOOP_STATE },
    statusMessage: {
      level: "info",
      text: `Cleared score. cols 0-${CLEAR_ALL_COLUMN_COUNT - 1}`,
    },
  };
}

/**
 * JSON 문자열을 RuntimeDocument로 로드한 뒤 AppState 초기값으로 변환한다.
 * - 인수 : jsonText : ScoreFile JSON 문자열
 * - 인수 : sourceLabel : 사용자 상태 메시지에 표시할 로드 출처
 * - 인수 : scoreOrigin : 현재 score가 앱에 들어온 출처
 * - 인수 : activeTrackIds : 악보 교체 후 유지할 활성 트랙 목록. 생략 시 최초 실행 기본값
 * - 인수 : confirm : 이번 로드의 대용량 확인 함수
 * - 반환값 : 로드 성공 시 새 AppState, 실패 시 기존 상태에 표시할 오류 메시지
 */
export function loadScoreTextAsInitialState(
  jsonText: string,
  sourceLabel: string,
  scoreOrigin: ScoreOrigin = "loaded",
  activeTrackIds: readonly TrackId[] = DEFAULT_ACTIVE_TRACK_IDS,
  confirm?: ConfirmLargeScore,
):
  | {
      ok: true;
      state: AppState;
    }
  | {
      ok: false;
      message: string;
    } {
  const loadResult = loadRuntimeDocument(jsonText, confirm);

  if (!loadResult.ok) {
    return {
      ok: false,
      message: loadResult.error.message,
    };
  }

  const initialState = createInitialState(loadResult.document, scoreOrigin, activeTrackIds);
  const warnings = collectScoreWarnings(loadResult.document.score);
  // 기존 parser 결과를 재사용해 오류 위치와 시작 기본값 적용을 함께 안내한다.
  for (const [kind, entries] of initialState.parsed.globalCellsByKindAndCol) {
    const invalid = [...entries.values()].filter((entry) => entry.parsedCell.kind === "invalid");
    if (invalid.length === 0) continue;
    const positions = invalid.slice(0, 5).map((entry) => `${entry.rowId}@${entry.col}`).join(", ");
    const fallback = entries.get(0)?.parsedCell.kind === "invalid"
      ? ` Start default: ${DEFAULT_GLOBAL_RAW_TEXT_BY_KIND[kind]}.` : " Invalid cells are ignored; valid global values and ramps remain in effect.";
    warnings.push(`${kind}: ${invalid.length} invalid cell(s) (${positions}${invalid.length > 5 ? ", …" : ""}).${fallback}`);
  }
  return {
    ok: true,
    state: {
      ...initialState,
      practiceJudgeMode: "standard",
      statusMessage: {
        level: warnings.length > 0 ? "warning" : "info",
        text: [`${sourceLabel} loaded.`, ...warnings].join("\n"),
      },
    },
  };
}

/**
 * ScoreFile의 musicData만 교체해 AppState에 반영한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : musicData : Details dialog에서 확정된 새 metadata
 * - 반환값 : metadata가 갱신된 앱 상태
 */
export function applyMusicDataEditToState(
  state: AppState,
  musicData: MusicData,
): AppState {
  const nextScore: ScoreFile = {
    ...state.document.score,
    musicData,
  };

  return {
    ...state,
    // metadata만 교체하므로 행·트랙·셀 참조를 조회하는 기존 인덱스는 유효하다.
    document: { ...state.document, score: nextScore },
    statusMessage: {
      level: "info",
      text: "Score details updated.",
    },
  };
}

/**
 * YouTube 패널에서 확정한 video id와 offset을 score metadata에 반영한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : videoId : 저장할 YouTube video id
 * - 인수 : offsetMs : 저장할 악보 기준 YouTube offset ms
 * - 반환값 : YouTube metadata와 updatedAt이 갱신된 앱 상태
 */
export function applyYoutubeSyncEditToState(
  state: AppState,
  videoId: string,
  offsetMs: number,
): AppState {
  const boundedOffsetMs = clampYoutubeOffsetMs(offsetMs);
  const current = state.document.score.musicData.youtube;
  // 동일 영상 URL 재입력이나 중복 change는 문서 시각과 산출물을 갱신하지 않는다.
  if (current.videoId === videoId && current.offsetMs === boundedOffsetMs) return state;
  const nextScore = touchScoreUpdatedAt({
    ...state.document.score,
    musicData: {
      ...state.document.score.musicData,
      youtube: {
        videoId,
        offsetMs: boundedOffsetMs,
      },
    },
  });
  return {
    ...state,
    // YouTube 메타데이터는 셀·행 인덱스의 원본 참조를 바꾸지 않는다.
    document: { ...state.document, score: nextScore },
    statusMessage: {
      level: "info",
      text: "YouTube sync updated.",
    },
  };
}

/**
 * 레이아웃 draft를 ScoreFile에 적용하고 full rebuild 산출물을 만든다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : draft : Layout dialog에서 확정한 layout draft
 * - 인수 : allowCellDeletion : 삭제될 track cell이 있을 때 적용을 허용할지 여부
 * - 반환값 : full rebuild가 반영된 앱 상태
 */
export function applyLayoutDraftEditToState(
  state: AppState,
  draft: LayoutDraftBundle,
  allowCellDeletion: boolean,
): AppState {
  const applyResult = applyLayoutDraftToScore(state.document.score, draft, {
    allowCellDeletion,
  });

  if (!applyResult.ok) {
    return {
      ...state,
      statusMessage: {
        level: applyResult.level,
        text: applyResult.message,
      },
    };
  }

  const nextDocument = createRuntimeDocument(applyResult.score);
  const artifacts = buildRuntimeArtifacts(nextDocument, state.activeTrackIds, state.reverseRows);

  return {
    ...state,
    document: nextDocument,
    parsed: artifacts.parsed,
    analysis: artifacts.analysis,
    renderInput: artifacts.renderInput,
    selection: null,
    layout: null,
    rangeSelection: null,
    pastePreview: {
      anchorCol: null,
    },
    history: createUndoHistoryState(state.history.maxEntries),
    loop: { ...DEFAULT_LOOP_STATE },
    statusMessage: {
      level: "info",
      text: applyResult.deletedCells.totalCount > 0
        ? `Layout applied. Deleted ${applyResult.deletedCells.totalCount} track cell(s).`
        : "Layout applied.",
    },
  };
}

/**
 * active track의 note cell에 rawText를 적용하고 full rebuild 산출물을 만든다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : editTarget : 이번 rawText 편집을 적용할 score 좌표와 track
 * - 인수 : rawText : parser가 읽을 note cell rawText
 * - 반환값 : full rebuild가 반영된 앱 상태
 */
export function applyRawTextToScore(
  state: AppState,
  editTarget: ScoreSelection,
  rawText: string,
): AppState {
  const applyResult = applyNoteCellRawText(
    state.document.score,
    editTarget,
    rawText,
  );

  if (!applyResult.ok) {
    return {
      ...state,
      selection: editTarget,
      statusMessage: {
        level: applyResult.level,
        text: applyResult.message,
      },
    };
  }

  const nextDocument = createRuntimeDocument(applyResult.score);
  const artifacts = buildRuntimeArtifacts(nextDocument, state.activeTrackIds, state.reverseRows);

  return {
    ...state,
    document: nextDocument,
    parsed: artifacts.parsed,
    analysis: artifacts.analysis,
    renderInput: artifacts.renderInput,
    selection: editTarget,
    statusMessage: {
      level: "info",
      text: applyResult.isDelete
        ? `Cleared ${editTarget.trackId} ${editTarget.rowId}:${editTarget.col}`
        : `Applied ${editTarget.trackId} ${editTarget.rowId}:${editTarget.col}`,
    },
  };
}

/** 변경·무변경 후보와 거절 사유를 구분하여 상위 계층의 상태 확정을 제어한다. */
export type ScoreTextEditResult =
  | { kind: "applied"; state: AppState }
  | { kind: "unchanged"; state: AppState }
  | { kind: "rejected"; message: AppState["statusMessage"] };

/**
 * 여러 score cell rawText 편집의 부분 산출물 또는 전체 fallback 후보를 만든다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : edits : 적용할 score cell 편집 목록
 * - 반환값 : 변경·무변경 상태 후보 또는 적용 거절 사유
 */
export function applyRawTextBatchToScore(
  state: AppState,
  edits: ScoreTextEdit[],
): ScoreTextEditResult {
  if (edits.length === 0) {
    return { kind: "unchanged", state };
  }

  const applyResult = measurePerf("runtime.applyScoreCellRawTextBatch", () =>
    applyScoreCellRawTextBatch(state.document.score, edits)
  );
  const lastSelection = edits[edits.length - 1]?.selection ?? state.selection;

  if (!applyResult.ok) {
    return {
      kind: "rejected",
      message: {
        level: applyResult.level,
        text: applyResult.message,
      },
    };
  }

  // 하위 계층의 원본 참조 계약에 따라 무변경이면 인덱스·분석 재생성을 생략한다.
  if (applyResult.score === state.document.score) {
    return { kind: "unchanged", state: {
      ...state,
      selection: lastSelection,
      statusMessage: { level: "info", text: "No score changes." },
    } };
  }

  const nextDocument = measurePerf("runtime.createRuntimeDocument", () =>
    createRuntimeDocument(applyResult.score)
  );
  const partialArtifacts = measurePerf("runtime.buildScoreTextEditPartialArtifacts", () =>
    // 앱 UI 상태를 넘기지 않고 이전 산출물의 참조와 활성 트랙만 전달한다.
    buildScoreTextEditPartialArtifacts({
      previousArtifacts: {
        parsed: state.parsed,
        analysis: state.analysis,
        renderInput: state.renderInput,
      },
      activeTrackIds: state.activeTrackIds,
      nextDocument,
      edits,
    })
  );
  const artifacts = partialArtifacts ?? measurePerf("runtime.buildRuntimeArtifactsFallback", () =>
    buildRuntimeArtifacts(nextDocument, state.activeTrackIds, state.reverseRows)
  );

  return {
    kind: "applied",
    state: {
      ...state,
      document: nextDocument,
      parsed: artifacts.parsed,
      analysis: artifacts.analysis,
      renderInput: artifacts.renderInput,
      selection: lastSelection,
      statusMessage: {
        level: "info",
        text: applyResult.isDelete
          ? `Cleared ${applyResult.updated} cells.`
          : `Applied ${applyResult.updated} cells.`,
      },
    },
  };
}

/**
 * edit 적용 전후 busy/status 전환을 포함해 rawText full rebuild를 실행한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : editTarget : rawText 편집을 적용할 score 좌표와 track
 * - 인수 : rawText : parser가 읽을 note cell rawText
 * - 반환값 : 성공/실패 상태 메시지가 반영된 앱 상태
 */
export function applyRawTextEditToState(
  state: AppState,
  editTarget: ScoreSelection,
  rawText: string,
): AppState {
  const actionState: AppState = {
    ...state,
    busy: { kind: "idle" },
  };

  try {
    return {
      ...applyRawTextToScore(actionState, editTarget, rawText),
      busy: { kind: "idle" },
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown edit error.";

    return {
      ...state,
      busy: { kind: "idle" },
      statusMessage: {
        level: "error",
        text: message,
      },
    };
  }
}

/**
 * batch 편집과 산출물 계산을 시도하고 성공 여부를 명시적으로 반환한다.
 * - 인수 : state : 현재 앱 상태
 * - 인수 : edits : 적용할 score cell 편집 목록
 * - 반환값 : 변경·무변경 상태 후보 또는 거절 사유. 전달된 상태는 확정하거나 변경하지 않는다.
 */
export function applyRawTextBatchEditToState(
  state: AppState,
  edits: ScoreTextEdit[],
): ScoreTextEditResult {
  try {
    return measurePerf("runtime.applyRawTextBatchToScore", () =>
      applyRawTextBatchToScore(state, edits)
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown edit error.";

    return {
      kind: "rejected",
      message: {
        level: "error",
        text: message,
      },
    };
  }
}
