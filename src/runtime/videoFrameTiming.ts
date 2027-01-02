// §11.2 #78 E1: export-relative integer frame boundaries in microseconds.
export function videoFrameTiming(fi: number, fps: number): {timestamp: number; duration: number} {
  if (!Number.isSafeInteger(fi) || fi < 0 || !Number.isFinite(fps) || fps <= 0) {
    throw new RangeError("Invalid video frame index or fps");
  }
  const timestamp = Math.round(fi * 1_000_000 / fps);
  const end = Math.round((fi + 1) * 1_000_000 / fps);
  if (!Number.isSafeInteger(timestamp) || !Number.isSafeInteger(end) || end <= timestamp) {
    throw new RangeError("Invalid video frame boundary");
  }
  return {timestamp, duration: end-timestamp};
}

/** mp4-muxer accepts only integer frameRate; omit for fractional rates so its finer timescale preserves PTS. */
export function mp4MuxFrameRate(fps:number): {frameRate?:number} {
  return Number.isInteger(fps) && fps>0 ? {frameRate:fps} : {};
}
