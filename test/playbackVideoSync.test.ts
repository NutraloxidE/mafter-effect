import { describe, expect, it, vi } from "vitest";
import {
  computePlaybackSyncState,
  filterPrimaryVideoSamples,
  holdThresholdsForFps,
  initialPlaybackSyncState,
  isVideoReadyAtTarget,
  isVideoSampleEligible,
  maxVideoLagSec,
  type VideoClockSample,
} from "../src/runtime/playbackVideoSync";
import { computePlaybackRateForSync } from "../src/runtime/playbackRate";
import { videoSeekThresholdSec } from "../src/runtime/videoElementSync";

function sample(partial: Partial<VideoClockSample> & Pick<VideoClockSample, "targetSec" | "currentTimeSec">): VideoClockSample {
  return {
    paused: false,
    ended: false,
    error: false,
    duration: Number.POSITIVE_INFINITY,
    role: "primary",
    ...partial,
  };
}

describe("holdThresholdsForFps", () => {
  it("uses five-frame failsafe enter and half-frame exit at 30fps", () => {
    const t = holdThresholdsForFps(30);
    expect(t.enterSec).toBeCloseTo(5 / 30, 6);
    expect(t.exitSec).toBeCloseTo(videoSeekThresholdSec(30), 6);
    expect(t.maxHoldSec).toBe(1);
  });
});

describe("computePlaybackRateForSync", () => {
  it("returns 1.0 inside the quarter-frame deadband", () => {
    expect(computePlaybackRateForSync(0.25 / 30, 30)).toBe(1);
    expect(computePlaybackRateForSync(-0.25 / 30, 30)).toBe(1);
  });

  it("speeds up lagging video and slows down leading video", () => {
    expect(computePlaybackRateForSync(0.05, 30)).toBeGreaterThan(1);
    expect(computePlaybackRateForSync(-0.05, 30)).toBeLessThan(1);
  });

  it("clamps correction to +/-4 percent", () => {
    expect(computePlaybackRateForSync(10, 30)).toBe(1.04);
    expect(computePlaybackRateForSync(-10, 30)).toBe(0.96);
  });

  it("allows a faster catch-up while the video is muted", () => {
    expect(computePlaybackRateForSync(10, 30, true)).toBe(1.5);
    expect(computePlaybackRateForSync(-10, 30, true)).toBe(0.5);
  });
});

describe("isVideoSampleEligible", () => {
  it("rejects ended, error, and duration-exceeded samples", () => {
    expect(isVideoSampleEligible(sample({ targetSec: 1, currentTimeSec: 1, ended: true }))).toBe(false);
    expect(isVideoSampleEligible(sample({ targetSec: 1, currentTimeSec: 1, error: true }))).toBe(false);
    expect(
      isVideoSampleEligible(sample({ targetSec: 10, currentTimeSec: 9, duration: 10 })),
    ).toBe(false);
  });

  it("accepts paused samples", () => {
    expect(isVideoSampleEligible(sample({ targetSec: 1, currentTimeSec: 1.2, paused: true }))).toBe(true);
  });
});

describe("maxVideoLagSec", () => {
  it("returns the max lag among eligible samples", () => {
    expect(maxVideoLagSec([
      sample({ targetSec: 2, currentTimeSec: 1 }),
      sample({ targetSec: 1, currentTimeSec: 1.5 }),
      sample({ targetSec: 5, currentTimeSec: 0, ended: true }),
    ])).toBeCloseTo(1, 6);
  });

  it("uses presentedSec when available", () => {
    expect(maxVideoLagSec([sample({ targetSec: 2, currentTimeSec: 1, presentedSec: 1.9 })])).toBeCloseTo(0.1, 6);
  });
});

describe("computePlaybackSyncState", () => {
  const th = holdThresholdsForFps(30);
  const lagging = (lag: number) => [sample({ targetSec: 1 + lag, currentTimeSec: 1 })];

  it("holds the timeline only beyond the five-frame threshold", () => {
    expect(computePlaybackSyncState(initialPlaybackSyncState(), lagging(th.enterSec * 0.99), th, 0).holdTimeline).toBe(false);
    expect(computePlaybackSyncState(initialPlaybackSyncState(), lagging(th.enterSec * 1.01), th, 0).holdTimeline).toBe(true);
  });

  it("does not hold when the video leads", () => {
    const next = computePlaybackSyncState(initialPlaybackSyncState(), [sample({ targetSec: 1, currentTimeSec: 3 })], th, 0);
    expect(next.holdTimeline).toBe(false);
  });

  it("keeps holding until the lag drops to half a frame (hysteresis)", () => {
    const held = computePlaybackSyncState(initialPlaybackSyncState(), lagging(1), th, 0);
    expect(computePlaybackSyncState(held, lagging(th.enterSec / 2), th, 100).holdTimeline).toBe(true);
    expect(computePlaybackSyncState(held, lagging(th.exitSec * 0.5), th, 100).holdTimeline).toBe(false);
  });

  it("gives up after maxHoldSec and does not hold again until the video has caught up", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let state = computePlaybackSyncState(initialPlaybackSyncState(), lagging(1), th, 0);
    state = computePlaybackSyncState(state, lagging(1), th, 1000);
    expect(state).toMatchObject({ holdTimeline: false, holdGaveUp: true });
    // 止め直すと 1 秒に 1 フレームしか進まなくなる。
    state = computePlaybackSyncState(state, lagging(1), th, 1016);
    expect(state.holdTimeline).toBe(false);
    state = computePlaybackSyncState(state, lagging(0), th, 1032);
    expect(computePlaybackSyncState(state, lagging(1), th, 1048).holdTimeline).toBe(true);
    warn.mockRestore();
  });
});

describe("filterPrimaryVideoSamples", () => {
  it("keeps primary samples and drops companion samples", () => {
    const samples = [
      sample({ targetSec: 1, currentTimeSec: 1, role: "primary" }),
      sample({ targetSec: 1, currentTimeSec: 0.4, role: "companion" }),
    ];
    const filtered = filterPrimaryVideoSamples(samples);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.role).toBe("primary");
  });

  it("regression guard: a lagging split-alpha companion no longer forces a global timeline hold", () => {
    // doc/issue/subject-extract-split-alpha-webm-preview-instability.md 修正1 — companion
    // （見えない alpha mask ストリーム）だけが大きく遅れても、primary（color/通常video）に絞れば
    // holdTimeline は発火しない。companion 込みだと発火することも併せて固定する（対照実験）。
    const th = holdThresholdsForFps(30);
    const samplesWithLaggingCompanion: VideoClockSample[] = [
      sample({ targetSec: 1, currentTimeSec: 1, role: "primary" }), // color: on time
      sample({ targetSec: 1, currentTimeSec: 0.3, role: "companion" }), // alpha companion: 0.7s behind
    ];

    const withCompanion = computePlaybackSyncState(
      initialPlaybackSyncState(),
      samplesWithLaggingCompanion,
      th,
      1000,
    );
    expect(withCompanion.holdTimeline).toBe(true);

    const primaryOnly = computePlaybackSyncState(
      initialPlaybackSyncState(),
      filterPrimaryVideoSamples(samplesWithLaggingCompanion),
      th,
      1000,
    );
    expect(primaryOnly.holdTimeline).toBe(false);
  });
});

describe("isVideoReadyAtTarget", () => {
  it("treats the last frame as ready when the target is past the end of the source", () => {
    const video = { currentTime: 10 - videoSeekThresholdSec(30), seeking: false, readyState: 2, duration: 10 };
    expect(isVideoReadyAtTarget(video, 14, 30)).toBe(true);
  });

  it("is true when currentTime is within half-frame of seek target and data is ready", () => {
    const fps = 30;
    const targetSec = 1;
    const seekTo = targetSec + videoSeekThresholdSec(fps);
    expect(
      isVideoReadyAtTarget(
        { currentTime: seekTo, seeking: false, readyState: 2 },
        targetSec,
        fps,
      ),
    ).toBe(true);
  });
});
