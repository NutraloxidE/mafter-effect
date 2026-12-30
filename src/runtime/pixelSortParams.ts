import {
  PIXEL_SORT_DIRECTIONS,
  PIXEL_SORT_METRICS,
  type PixelSortParams,
} from "./pixelSort";

function unit(v: unknown, fallback: number): number {
  return Math.min(1, Math.max(0, typeof v === "number" && Number.isFinite(v) ? v : fallback));
}

function option<T extends string>(v: unknown, options: readonly T[], fallback: T): T {
  return options.find((o) => o === v) ?? fallback;
}

/** 既定値は MV の PIXEL_SORT_DEFAULTS と同じ。旧版だけにあった param は読まない。 */
export function parsePixelSortParams(props: Record<string, unknown>): PixelSortParams {
  return {
    direction: option(props["direction"], PIXEL_SORT_DIRECTIONS, "vertical"),
    sortKey: option(props["sortKey"], PIXEL_SORT_METRICS, "luma"),
    maskMetric: option(props["maskMetric"], PIXEL_SORT_METRICS, "luma"),
    thresholdLow: unit(props["thresholdLow"], 0.3),
    thresholdHigh: unit(props["thresholdHigh"], 0.85),
    reverse: props["reverse"] === true,
    mix: unit(props["mix"], 1),
  };
}
