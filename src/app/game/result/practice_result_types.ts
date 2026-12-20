/** 현재 결과창과 향후 재열람이 공유하는 확정 결과 계약. */

import type { TrackId } from "../../../core/score/types";
import type { PracticeJudgeMode } from "../game_types";
import type { PracticeGraphData } from "../graph/practice_graph_display_types";

/** 실제 연주 시작 시 복사하는 작은 조건 스냅샷. Pause/Resume에서는 유지한다. */
export type PracticeStartConditions = Readonly<{
  title: string;

  artist: string;

  mode: PracticeJudgeMode;

  activeTrackIds: readonly TrackId[];

  effectiveTrackDifficulty: Readonly<Record<TrackId, number>>;
}>;

/** 데이터 부재와 오류를 구분한다. 배열은 확정 결과가 소유하며 소비자는 수정하지 않는다. */
export type PracticeResultGraph =
  | Readonly<{
    kind: "data";
    data: PracticeGraphData;
  }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "error" }>;

/** 현재 악보나 AppState 없이 표시할 수 있는 확정 결과. */
export type PracticeResult = PracticeStartConditions & Readonly<{
  judgeVersion: number;

  totalScore: number;

  bestCombo: number;

  fullCombo: boolean;

  pitchAccuracyPercent: number;

  timingAccuracyPercent: number | null;

  pitchCounts: Readonly<{
    perfect: number;

    ok: number;

    bad: number;

    miss: number;
  }>;

  timingCounts: Readonly<{
    onTime: number;

    early: number;

    late: number;

    bad: number;

    miss: number;
  }>;

  effectCounts: Readonly<{
    gliss: number;

    vib: number;

    trem: number;
  }>;

  effectBonusScore: number;

  graph: PracticeResultGraph;
}>;
