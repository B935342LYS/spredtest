/** 봉인된 숫자 청크를 한 번 순회하여 Trend·특이점·산점도를 확정한다. */

import type { PracticeGraphRecordView } from "../practice_graph_record_types";
import type { PracticeGraphSeries } from "../practice_graph_aggregate_types";
import type { PracticeGraphDataV4, PracticeGraphScatter } from "../practice_graph_display_types";
import { createPracticeGraphAggregator } from "./practice_graph_aggregate";
import { createPracticeGraphDisplayCollector } from "./practice_graph_display";
import { createPrecisionStream } from "./practice_graph_precision_stream";
import { practicePrecision } from "./practice_graph_precision";
import { preparePracticeGraphTrend } from "./practice_graph_trend";

const PITCH_ACCURACY = [0, 1, 2 / 3, 1 / 3, 0];
const TIMING_ACCURACY = [0, 1, 2 / 3, 2 / 3, 1 / 3, 0];

/**
 * 산점도 결과의 정확 길이 버퍼를 할당한다.
 * - 인수 : count : 실측 수.
 * - 반환값 : 독립 버퍼.
 */
function scatter(count: number): PracticeGraphScatter {
  return {
    atMs: new Float64Array(count),
    error: new Float64Array(count),
    originalCount: count,
    sampled: false,
  };
}

/**
 * 기록을 복제하거나 정렬하지 않고 기존 계산기에 순차 전달한다.
 * - 인수 : record : 이 호출 동안만 대여하는 불변 기록
 * - 반환값 : 원본 청크를 참조하지 않는 포맷 4 결과
 */
export function calculatePracticeGraph(record: PracticeGraphRecordView): PracticeGraphDataV4 {
  const { startMs, endMs } = record.range;
  const timingEnabled = record.conditions.mode !== "easy";

  // 봉인된 기록의 실측 개수로 산점도 버퍼를 정확 길이로 미리 할당한다.
  const display = createPracticeGraphDisplayCollector(startMs, endMs, timingEnabled);
  const resultScatter = {
    pitch: scatter(record.pitchCount),
    timing: scatter(record.timingCount),
  };
  const indices = {
    pitch: 0,
    timing: 0,
  };
  let sequence = 0;
  let displayEndMs: number | null = null;

  /**
   * 기존 등급/연속값 계산기를 종료 시점에만 만든다.
   * - 인수 : series : 계열.
   * - 반환값 : 계산기 쌍.
   */
  function lane(series: PracticeGraphSeries) {
    return {
      grade: createPracticeGraphAggregator(series, {
        onPoint: () => { },
        onFeature: display.addFeature,
      }),
      precision: createPrecisionStream(series, display),
    };
  }

  const lanes = {
    pitch: lane("pitch"),
    timing: lane("timing"),
  };
  const seriesList: PracticeGraphSeries[] = timingEnabled ? ["pitch", "timing"] : ["pitch"];

  try {
    record.forEachChunk((chunk) => {
      // 열 선택은 청크당 한 번만 한다. 관측마다 필드명 문자열을 만들고 조회하지 않는다.
      const inputs = seriesList.map((series) => ({
        series,
        pitch: series === "pitch",
        current: lanes[series],
        states: chunk[`${series}State`],
        targets: chunk[`${series}TargetId`],
        grades: chunk[`${series}Grade`],
        errors: series === "pitch" ? chunk.pitchErrorCent : chunk.timingErrorMs,
        accuracy: series === "pitch" ? PITCH_ACCURACY : TIMING_ACCURACY,
        scatter: resultScatter[series],
      }));

      for (let i = 0;i < chunk.length;i++) {
        sequence++;
        const atMs = chunk.atMs[i];
        const flags = chunk.boundaryFlags[i];
        const sounding = (flags & 2) !== 0;

        for (const input of inputs) {
          const { series, current, pitch } = input;
          const state = input.states[i];

          // 경계/advance 순서를 이전 세션과 동일하게 유지한다.
          if ((flags & 1) !== 0 || !sounding) {
            current.grade.endSegment();
          }

          if ((flags & 4) !== 0) {
            current.grade.endSegment();
          }

          const synthetic = !pitch && state === 2;

          if (state === 1 || synthetic) {
            const error = input.errors[i];
            const rawError = synthetic
              ? null
              : pitch
                ? Math.abs(error)
                : error;
            current.grade.push({
              sequence,
              atMs,
              targetKey: input.targets[i],
              accuracy: input.accuracy[input.grades[i]],
              rawError,
              errorSource: synthetic ? "trem" : "measured",
            });
            current.precision.push(atMs, synthetic ? 1 : practicePrecision(series, rawError!));
            displayEndMs = atMs - startMs;

            if (!synthetic) {
              const index = indices[series]++;
              input.scatter.atMs[index] = atMs - startMs;
              input.scatter.error[index] = error;
            }

            if (!sounding) {
              current.grade.endSegment();
            }
          } else if (state === 0 || state === (pitch ? 3 : 4)) {
            current.grade.endSegment();
          }

          current.grade.advance(atMs);
          current.precision.advance(atMs);
        }
      }
    });

    for (const series of seriesList) {
      lanes[series].grade.finish();
      lanes[series].precision.finish();
    }

    // 모든 계열을 flush한 뒤 Trend와 산점도를 독립 결과로 결합한다.
    const trend = display.finish();

    if (indices.pitch !== record.pitchCount || indices.timing !== record.timingCount) {
      throw new Error("Scatter count mismatch.");
    }

    const result: PracticeGraphDataV4 = {
      ...trend,
      graphFormatVersion: 4,
      judgeMode: record.conditions.mode,
      displayEndMs,
      scatter: resultScatter,
    };
    preparePracticeGraphTrend(result);

    return result;
  } finally {
    // 오류에서도 출력/flush 없이 참조만 해제한다. 계산기 나머지는 이 호출과 함께 수명을 끝낸다.
    display.dispose();

    for (const series of seriesList) {
      lanes[series].precision.dispose();
    }
  }
}
