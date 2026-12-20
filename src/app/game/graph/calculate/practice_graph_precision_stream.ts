/** 실제 유효 관측만 시간 제한 중심 창으로 평활화한다. 쉼·누락의 표시 상태는 만들지 않는다. */

import type { PracticeGraphSeries } from "../practice_graph_aggregate_types";
import type { PracticeGraphDisplayCollector } from "./practice_graph_display";

/** 짧은 평균 창의 실제 관측. */
type Sample = {
  atMs: number;
  value: number;
};

/**
 * 한 계열의 표시 평균 수집기를 만든다.
 * - 인수 : series : 계열
 * - 인수 : sink : 최종 표시 수집기
 * - 반환값 : 시간순 관측 처리기
 */
export function createPrecisionStream(
  series: PracticeGraphSeries,
  sink: PracticeGraphDisplayCollector,
) {
  const radius = series === "pitch" ? 500 : 2000;
  const side = series === "pitch" ? Infinity : 2;
  let samples: Sample[] = [];
  let next = 0;

  /**
   * 확정된 짧은 창만 출력한다.
   * - 인수 : throughMs : 시간 경계.
   * - 인수 : flush : 구간 끝.
   * - 반환값 : 없음.
   */
  function drain(throughMs: number, flush = false): void {
    while (next < samples.length) {
      const sample = samples[next];

      if (!flush && sample.atMs + radius > throughMs + 1e-7) {
        break;
      }

      let sum = 0;
      let count = 0;

      for (let i = Math.max(0, next - side);i <= Math.min(samples.length - 1, next + side);i += 1) {
        if (Math.abs(samples[i].atMs - sample.atMs) <= radius + 1e-7) {
          sum += samples[i].value;
          count += 1;
        }
      }

      const mean = count >= 3 ? sum / count : null;
      sink.addPoint({
        series,
        atMs: sample.atMs,
        rawAccuracy: sample.value,
        shortMean: mean,
        breakBefore: false,
      });
      next += 1;
    }
    // 다음 중심의 왼쪽 창만 남긴다. 정상 noOnset 중에도 오래된 표본은 해제된다.
    const keepFrom = (samples[next]?.atMs ?? throughMs) - radius;
    let remove = 0;
    while (remove < next && samples[remove].atMs < keepFrom - 1e-7) {
      remove += 1;
    }

    if (remove) {
      samples.splice(0, remove);
      next -= remove;
    }
  }

  /**
   * 실제 유효 관측을 추가한다.
   * - 인수 : atMs : 시각.
   * - 인수 : value : 0~1 지표.
   * - 반환값 : 없음.
   */
  function push(atMs: number, value: number): void {
    samples.push({
      atMs,
      value,
    });
    drain(atMs - 1e-6);
  }

  /**
   * 무효/부재 관측에서도 지난 창을 해제한다.
   * - 인수 : atMs : 시각.
   * - 반환값 : 없음.
   */
  function advance(atMs: number): void {
    drain(atMs);
  }

  /**
   * 종료 때 잔여 실제 표본을 확정한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function finish(): void {
    drain(Infinity, true);
    dispose();
  }

  /**
   * 중단 시 참조만 해제한다.
   * - 인수 : 없음.
   * - 반환값 : 없음.
   */
  function dispose(): void {
    samples = [];
    next = 0;
  }

  return {
    push,
    advance,
    finish,
    dispose,
  };
}
