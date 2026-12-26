/** preview 再生: 映像が遅れたときにタイムライン（カメラ）を待たせる判定。 */

import { clampToMediaEnd, videoSeekTargetSec, videoSeekThresholdSec } from "./videoElementSync";

/** HTMLMediaElement.HAVE_CURRENT_DATA — node テスト環境に定数が無いため直書き。 */
const HAVE_CURRENT_DATA = 2;

export interface VideoClockSample {
  targetSec: number;
  currentTimeSec: number;
  presentedSec?: number;
  paused: boolean;
  ended: boolean;
  error: boolean;
  /** 不明時は NaN / Infinity。有限かつ targetSec >= duration なら除外。 */
  duration: number;
  /**
   * "primary" = 表示に直結する主ストリーム（通常 video / split alpha の color）。
   * "companion" = 裏方ストリーム（split alpha の alpha mask 等・単独では画面に映らない）。
   * companion のドリフトは per-element の resync（syncVideoElementTime）で個別に補正されるため、
   * comp 全体を止めてまで待つ理由にはしない（holdTimeline の判定対象から除外する）。
   */
  role: "primary" | "companion";
}

/** comp 全体の hold 判定に使うサンプルだけを残す（companion を除外）。 */
export function filterPrimaryVideoSamples(
  samples: ReadonlyArray<VideoClockSample>,
): VideoClockSample[] {
  return samples.filter((s) => s.role === "primary");
}

export interface HoldThresholds {
  /** この秒数超の |error| でゲート開始（既定: 1 フレーム）。 */
  enterSec: number;
  /** この秒数以下の |error| でゲート解除（既定: 半フレーム）。 */
  exitSec: number;
  /** 連続ゲートの上限秒（既定: 1.0）。超えたら強制解除。 */
  maxHoldSec: number;
}

export interface PlaybackSyncState {
  /** 映像遅れ → タイムライン（カメラ）を止める */
  holdTimeline: boolean;
  holdStartedAtMs: number | null;
  /**
   * 上限まで待っても追いつかなかった。映像が一度追いつくまで再び止めない
   * （止め直すと 1 秒に 1 フレームしか進まなくなる）。
   */
  holdGaveUp: boolean;
}

export function holdThresholdsForFps(fps: number): HoldThresholds {
  const f = Math.max(1, fps);
  return {
    enterSec: 5 / f,
    exitSec: videoSeekThresholdSec(f),
    maxHoldSec: 1,
  };
}

function sampleClockSec(sample: VideoClockSample): number {
  return Number.isFinite(sample.presentedSec) ? sample.presentedSec! : sample.currentTimeSec;
}

export function initialPlaybackSyncState(): PlaybackSyncState {
  return { holdTimeline: false, holdStartedAtMs: null, holdGaveUp: false };
}

/**
 * hold 判定に使うサンプルか。
 */
export function isVideoSampleEligible(sample: VideoClockSample): boolean {
  if (sample.ended || sample.error) return false;
  if (
    Number.isFinite(sample.duration) &&
    sample.duration > 0 &&
    sample.targetSec >= sample.duration
  ) {
    return false;
  }
  return Number.isFinite(sample.targetSec) && Number.isFinite(sampleClockSec(sample));
}

/** 適格サンプルのうち最大のタイムライン先行量（秒）= 映像遅れ。適格なしは 0。 */
export function maxVideoLagSec(samples: ReadonlyArray<VideoClockSample>): number {
  let maxLag = 0;
  for (const s of samples) {
    if (!isVideoSampleEligible(s)) continue;
    const lag = s.targetSec - sampleClockSec(s);
    if (lag > maxLag) maxLag = lag;
  }
  return maxLag;
}

/**
 * 映像遅れでタイムラインを止めるかの状態遷移（ヒステリシス enter/exit・上限 maxHoldSec）。
 * 映像先行は動画ごとに syncVideoElementTime が扱う。
 */
export function computePlaybackSyncState(
  prev: PlaybackSyncState,
  samples: ReadonlyArray<VideoClockSample>,
  thresholds: HoldThresholds,
  nowMs: number,
): PlaybackSyncState {
  const lag = maxVideoLagSec(samples);
  if (lag <= thresholds.exitSec) return initialPlaybackSyncState();
  if (prev.holdGaveUp) return prev;
  if (prev.holdTimeline && prev.holdStartedAtMs !== null) {
    if (nowMs - prev.holdStartedAtMs < thresholds.maxHoldSec * 1000) return prev;
    console.warn(`[mafter] playback timeline hold exceeded ${thresholds.maxHoldSec}s; releasing (A/V may drift)`);
    return { holdTimeline: false, holdStartedAtMs: null, holdGaveUp: true };
  }
  if (lag > thresholds.enterSec) {
    return { holdTimeline: true, holdStartedAtMs: nowMs, holdGaveUp: false };
  }
  return prev;
}

/**
 * Play barrier: 実要素が既に target 近傍かつ data ready なら seek/pause 不要。
 * primed キャッシュは見ない（呼び出し側が毎回判定する）。
 */
export function isVideoReadyAtTarget(
  video: Pick<HTMLVideoElement, "currentTime" | "seeking" | "readyState"> & { duration?: number },
  targetSec: number,
  fps: number,
): boolean {
  if (!Number.isFinite(targetSec) || targetSec < 0) return false;
  if (video.seeking || video.readyState < HAVE_CURRENT_DATA) return false;
  const seekTo = videoSeekTargetSec(clampToMediaEnd(targetSec, video.duration ?? NaN, fps), fps);
  return Math.abs(video.currentTime - seekTo) <= videoSeekThresholdSec(fps);
}
