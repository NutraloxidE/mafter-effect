import { describe, expect, it, vi } from "vitest";
import {
  isSourceContinuousAcrossCut,
  primeVideoElement,
  syncVideoElementTime,
  videoSeekThresholdSec,
  waitForVideoFrame,
} from "../src/runtime/videoElementSync";

function mockVideo(
  currentTime = 0,
  paused = true,
  extra: Record<string, unknown> = {},
): HTMLVideoElement {
  return {
    currentTime,
    paused,
    seeking: false,
    readyState: 2,
    videoWidth: 1920,
    videoHeight: 1080,
    muted: false,
    playbackRate: 1,
    play: vi.fn().mockResolvedValue(undefined),
    pause: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    ...extra,
  } as unknown as HTMLVideoElement;
}

describe("videoSeekThresholdSec", () => {
  it("is half a frame at 30fps", () => {
    expect(videoSeekThresholdSec(30)).toBeCloseTo(1 / 60, 6);
  });
});

describe("syncVideoElementTime", () => {
  it("seeks on scrub to frame center when drift exceeds half frame", () => {
    const video = mockVideo(0, true);
    syncVideoElementTime(video, 1, 30, { playbackMode: false });
    expect(video.currentTime).toBeCloseTo(1 + videoSeekThresholdSec(30), 6);
    expect(video.pause).not.toHaveBeenCalled();
  });

  it("skips micro-seek on scrub when already at the frame center", () => {
    const center = 1 + videoSeekThresholdSec(30);
    const video = mockVideo(center, true);
    syncVideoElementTime(video, 1, 30, { playbackMode: false });
    expect(video.currentTime).toBe(center);
  });

  it("starts playback with play() when paused", () => {
    const video = mockVideo(2, true);
    syncVideoElementTime(video, 2, 30, { playbackMode: true });
    expect(video.play).toHaveBeenCalled();
  });

  it("unmutes the video during playback (§11.4 embedded audio)", () => {
    const video = mockVideo(2, true, { muted: true });
    syncVideoElementTime(video, 2, 30, { playbackMode: true });
    expect(video.muted).toBe(false);
    expect(video.play).toHaveBeenCalled();
  });

  it("forceMuted keeps the video muted while playbackMode starts playback (§11.7 autoplay policy)", () => {
    const video = mockVideo(2, true, { muted: true });
    syncVideoElementTime(video, 2, 30, { playbackMode: true, forceMuted: true });
    expect(video.muted).toBe(true);
    expect(video.play).toHaveBeenCalled();
  });

  it("forceMuted keeps the video muted while already playing", () => {
    const video = mockVideo(1, false, { muted: true });
    syncVideoElementTime(video, 1 + 1 / 30, 30, { playbackMode: true, forceMuted: true });
    expect(video.muted).toBe(true);
  });

  it("keeps the video unmuted while already playing", () => {
    const video = mockVideo(1, false, { muted: true });
    syncVideoElementTime(video, 1 + 1 / 30, 30, { playbackMode: true });
    expect(video.muted).toBe(false);
  });

  it("applies playbackRate only during playback mode", () => {
    const video = mockVideo(1, false);
    syncVideoElementTime(video, 1 + 1 / 30, 30, { playbackMode: true });
    expect(video.playbackRate).toBe(1.04);
  });

  it("resets playbackRate when leaving playback mode", () => {
    const video = mockVideo(1, true, { playbackRate: 1.04 });
    syncVideoElementTime(video, 1, 30, { playbackMode: false });
    expect(video.playbackRate).toBe(1);
  });

  it("resets playbackRate for export step", () => {
    const video = mockVideo(1, true, { playbackRate: 0.96 });
    syncVideoElementTime(video, 1, 30, { playbackMode: false, exportStep: true });
    expect(video.playbackRate).toBe(1);
  });

  it("mutes the video on scrub", () => {
    const video = mockVideo(0, true, { muted: false });
    syncVideoElementTime(video, 1, 30, { playbackMode: false });
    expect(video.muted).toBe(true);
  });

  it("mutes the video on export frame step", () => {
    const video = mockVideo(0, true, { muted: false });
    syncVideoElementTime(video, 1 / 30, 30, { playbackMode: false, exportStep: true });
    expect(video.muted).toBe(true);
  });

  it("does not seek every frame while playing", () => {
    const video = mockVideo(1, false);
    const before = video.currentTime;
    syncVideoElementTime(video, 1 + 1 / 30, 30, { playbackMode: true });
    expect(video.currentTime).toBe(before);
    expect(video.play).not.toHaveBeenCalled();
  });

  it("does not resync on moderate decode-lag drift during playback", () => {
    // target 1.0 との差 0.2s（旧 100ms 閾値超だが新 0.5s 未満）。旧 HW で問題化していた領域。
    const video = mockVideo(0.8, false);
    syncVideoElementTime(video, 1.0, 30, { playbackMode: true });
    expect(video.currentTime).toBe(0.8);
    expect(video.play).not.toHaveBeenCalled();
  });

  it("resyncs only when drift exceeds the large playback threshold", () => {
    // 差 0.6s > 0.5s（ループ復帰・大ジャンプ相当）でのみ currentTime を矯正。
    const video = mockVideo(0.4, false);
    syncVideoElementTime(video, 1.0, 30, { playbackMode: true });
    expect(video.currentTime).toBe(1.0);
  });

  it("forceSeek resyncs at half-frame precision even within the loose playback threshold", () => {
    // カット境界（プール再取得）: 差 0.2s は旧閾値(0.5s)未満のため通常なら seek されないが、
    // forceSeek=true なら trim-in のズレを正しく検出して seek する。
    const video = mockVideo(0.8, false);
    syncVideoElementTime(video, 1.0, 30, { playbackMode: true, forceSeek: true });
    expect(video.currentTime).toBe(1.0);
  });

  it("forceSeek does not seek when the cut is truly contiguous (within half a frame)", () => {
    // trim-in が前クリップの停止位置と一致する連続カット: forceSeek でも無音継続を維持する。
    const video = mockVideo(1.0, false);
    syncVideoElementTime(video, 1.0 + 1 / 120, 30, { playbackMode: true, forceSeek: true });
    expect(video.currentTime).toBe(1.0);
  });

  describe("isSourceContinuousAcrossCut", () => {
    // カット境界の seek 要否は ct（decode lag を含む）ではなく target の軌道で判定する。
    // 実測: 再生中の ct は target から 1〜5 フレーム遅れるのが常態で、ct 基準だと
    // シームレス境界でも毎回 seek が発火して映像・内蔵音声の連続を壊す。
    it("returns true for a seamless cut (next target continues the trajectory)", () => {
      // 前クリップ f59 の target=59/30、次クリップ f60 の target=(60-60+60)/30=2.0 → 連続。
      expect(isSourceContinuousAcrossCut(59 / 30, 59, 2.0, 60, 30)).toBe(true);
    });

    it("returns false when trim-in is shifted beyond half a frame", () => {
      // trim-in +6f（0.2s）ずれ: 期待軌道 2.0 に対し target 2.2 → 不連続 = seek させる。
      expect(isSourceContinuousAcrossCut(59 / 30, 59, 2.2, 60, 30)).toBe(false);
    });

    it("tolerates skipped render frames when the source keeps advancing", () => {
      // f58 → f60（1 フレーム落ち）: 期待 = prev + 2/30。連続とみなす。
      expect(isSourceContinuousAcrossCut(58 / 30, 58, 2.0, 60, 30)).toBe(true);
    });

    it("returns false without previous target info (fresh or warm-up-only element)", () => {
      expect(isSourceContinuousAcrossCut(undefined, undefined, 2.0, 60, 30)).toBe(false);
      expect(isSourceContinuousAcrossCut(Number.NaN, 59, 2.0, 60, 30)).toBe(false);
    });

    it("returns false when frames go backwards (loop restart / scrub jump)", () => {
      expect(isSourceContinuousAcrossCut(59 / 30, 59, 0, 0, 30)).toBe(false);
    });
  });

  it("resyncs when drift is large during playback", () => {
    const video = mockVideo(0, false);
    syncVideoElementTime(video, 1, 30, { playbackMode: true });
    expect(video.currentTime).toBe(1);
  });

  it("pauses when leaving playback mode", () => {
    const video = mockVideo(1, false);
    syncVideoElementTime(video, 1, 30, { playbackMode: false });
    expect(video.pause).toHaveBeenCalled();
  });

  const halfFrame = videoSeekThresholdSec(30);

  it("exportStep seeks to frame center (target + half frame), no play", () => {
    const video = mockVideo(0, true);
    syncVideoElementTime(video, 1 / 30, 30, { playbackMode: false, exportStep: true });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBeCloseTo(1 / 30 + halfFrame, 6);
  });

  it("exportStep seeks on large forward jump (frame center)", () => {
    const video = mockVideo(0, true);
    syncVideoElementTime(video, 5, 30, { playbackMode: false, exportStep: true });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBeCloseTo(5 + halfFrame, 6);
  });

  it("exportStep seeks on backward jump (frame center)", () => {
    const video = mockVideo(2, true);
    syncVideoElementTime(video, 0.5, 30, { playbackMode: false, exportStep: true });
    expect(video.play).not.toHaveBeenCalled();
    expect(video.currentTime).toBeCloseTo(0.5 + halfFrame, 6);
  });

  it("exportStep pauses a playing video before seeking", () => {
    const video = mockVideo(0, false);
    syncVideoElementTime(video, 1, 30, { playbackMode: false, exportStep: true });
    expect(video.pause).toHaveBeenCalled();
    expect(video.currentTime).toBeCloseTo(1 + halfFrame, 6);
  });

  it("exportStep skips re-seek when already at the same frame center", () => {
    const video = mockVideo(1 + halfFrame, true);
    syncVideoElementTime(video, 1, 30, { playbackMode: false, exportStep: true });
    expect(video.currentTime).toBe(1 + halfFrame);
  });
});

describe("syncVideoElementTime playback (per video)", () => {
  /** currentTime への代入 = seek 開始、として数える <video>。 */
  function playingVideo(at: number, extra: Record<string, unknown> = {}) {
    const seeks: number[] = [];
    let ct = at;
    const video = mockVideo(at, false, extra);
    Object.defineProperty(video, "currentTime", {
      get: () => ct,
      set: (v: number) => { ct = v; seeks.push(v); Object.assign(video, { seeking: true }); },
    });
    Object.assign(video, {
      pause: vi.fn(() => Object.assign(video, { paused: true })),
      play: vi.fn(async () => { Object.assign(video, { paused: false }); }),
    });
    return { video, seeks, setTime: (v: number) => { ct = v; } };
  }
  const play = (video: HTMLVideoElement, t: number, extra = {}) =>
    syncVideoElementTime(video, t, 30, { playbackMode: true, ...extra });
  const withClock = (run: (tick: (ms: number) => void) => void) => {
    let now = 10_000;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try { run((ms) => { now += ms; }); } finally { spy.mockRestore(); }
  };

  it("never restarts an in-flight seek while the timeline keeps running", () => withClock((tick) => {
    // 旧実装は 0.5 秒ごとに seek し直し、1 秒かかる seek が永久に終わらず固まった。
    const { video, seeks } = playingVideo(0);
    let t = 5;
    play(video, t);
    for (let i = 0; i < 90; i++) { tick(1000 / 30); t += 1 / 30; play(video, t); }
    expect(seeks).toEqual([5]);
  }));

  it("aims the next catch-up seek ahead by the measured seek time", () => withClock((tick) => {
    const { video, seeks } = playingVideo(0);
    play(video, 5, { compensateSeek: true });
    tick(800);
    Object.assign(video, { seeking: false });
    play(video, 5.8, { compensateSeek: true }); // 着地した時点で 0.8 秒遅れ。連続 seek はしない
    expect(seeks).toHaveLength(1);
    tick(2400);
    play(video, 8.2, { compensateSeek: true });
    expect(seeks[1]).toBeCloseTo(9, 3);
  }));

  it("redirects an in-flight seek when the playhead jumps", () => withClock((tick) => {
    const { video, seeks } = playingVideo(0);
    play(video, 5);
    tick(33);
    play(video, 1);
    expect(seeks).toEqual([5, 1]);
  }));

  it("pauses a leading video without seeking, then resumes when the timeline catches up", () => {
    const { video, seeks, setTime } = playingVideo(1.3);
    play(video, 1);
    expect(video.paused).toBe(true);
    play(video, 1.2);
    expect(video.paused).toBe(true);
    setTime(1.3);
    play(video, 1.3);
    expect(video.paused).toBe(false);
    expect(seeks).toEqual([]);
  });

  it("ignores a stale presented time", () => {
    const { video } = playingVideo(1);
    play(video, 1, { presentedSec: 9 });
    expect(video.paused).toBe(false);
  });

  it("rests on the last frame past the end instead of replaying from the start", () => {
    const { video, seeks } = playingVideo(10, { paused: true, ended: true, duration: 10 });
    play(video, 12);
    play(video, 12.1);
    expect(video.play).not.toHaveBeenCalled();
    expect(seeks).toEqual([]);
  });

  it("scrub and export past the end stop at the last frame", () => {
    for (const exportStep of [false, true]) {
      const { video, seeks } = playingVideo(0, { paused: true, duration: 10 });
      syncVideoElementTime(video, 12, 30, { playbackMode: false, exportStep });
      expect(seeks[0]).toBeCloseTo(10 - videoSeekThresholdSec(30), 6);
    }
  });
});

describe("syncVideoElementTime scrub seek coalescing", () => {
  const halfFrame = videoSeekThresholdSec(30);
  /** seeking 中の <video> を模し、seeked リスナを1つだけ捕捉する。 */
  function seekingVideo(currentTime = 0): {
    video: HTMLVideoElement;
    fireSeeked: () => void;
    listenerCount: number;
  } {
    const state = { listenerCount: 0, cb: undefined as (() => void) | undefined };
    const video = mockVideo(currentTime, true, {
      seeking: true,
      addEventListener: vi.fn((ev: string, cb: () => void) => {
        if (ev === "seeked") {
          state.listenerCount += 1;
          state.cb = cb;
        }
      }),
    });
    return {
      video,
      fireSeeked: () => {
        Object.assign(video, { seeking: false });
        state.cb?.();
      },
      get listenerCount() {
        return state.listenerCount;
      },
    };
  }

  it("does not assign currentTime while a seek is inflight", () => {
    const h = seekingVideo(0);
    syncVideoElementTime(h.video, 1, 30, { playbackMode: false });
    expect(h.video.currentTime).toBe(0); // 重ね seek しない
    expect(h.listenerCount).toBe(1); // seeked を1回だけ購読
  });

  it("coalesces a burst of scrub seeks into one, applying the latest target", () => {
    const h = seekingVideo(0);
    // 高速ドラッグを模して inflight 中に複数回呼ぶ
    syncVideoElementTime(h.video, 1, 30, { playbackMode: false });
    syncVideoElementTime(h.video, 2, 30, { playbackMode: false });
    syncVideoElementTime(h.video, 3, 30, { playbackMode: false });
    expect(h.video.currentTime).toBe(0); // まだ適用されない
    expect(h.listenerCount).toBe(1); // リスナは貼り直さず1つ

    h.fireSeeked(); // seek 完了 → 最新 target(3) に追従
    expect(h.video.currentTime).toBeCloseTo(3 + halfFrame, 6);
  });

  it("does not re-apply on seeked when already at the latest target", () => {
    const center = 1 + halfFrame;
    const h = seekingVideo(0);
    syncVideoElementTime(h.video, 1, 30, { playbackMode: false });
    Object.assign(h.video, { currentTime: center }); // settle が target に到達
    h.fireSeeked();
    expect(h.video.currentTime).toBe(center); // 余計な再 seek なし
  });
});

describe("primeVideoElement", () => {
  const halfFrame = videoSeekThresholdSec(30);

  it("scrub-seeks to the target frame center and resolves true when data is ready", async () => {
    const video = mockVideo(0, true);
    await expect(primeVideoElement(video, 1, 30, 200)).resolves.toBe(true);
    expect(video.currentTime).toBeCloseTo(1 + halfFrame, 6);
    expect(video.play).not.toHaveBeenCalled();
  });

  it("returns true immediately when already at the frame and ready (no re-seek)", async () => {
    const center = 1 + halfFrame;
    const video = mockVideo(center, true);
    await expect(primeVideoElement(video, 1, 30, 200)).resolves.toBe(true);
    expect(video.currentTime).toBe(center);
  });

  it("waits for loadeddata before resolving when not yet decoded", async () => {
    let dataCb: (() => void) | undefined;
    const video = mockVideo(1, true, {
      readyState: 0,
      videoWidth: 0,
      addEventListener: vi.fn((ev: string, cb: () => void) => {
        if (ev === "loadeddata") dataCb = cb;
      }),
    });
    const p = primeVideoElement(video, 1, 30, 500);
    Object.assign(video, { readyState: 2, videoWidth: 1920 });
    dataCb?.();
    await expect(p).resolves.toBe(true);
  });

  it("resolves false on timeout when data never becomes ready", async () => {
    const video = mockVideo(1, true, { readyState: 0, videoWidth: 0 });
    await expect(primeVideoElement(video, 1, 30, 30)).resolves.toBe(false);
  });

  it("rejects negative / non-finite targets without seeking", async () => {
    const video = mockVideo(0, true);
    await expect(primeVideoElement(video, -1, 30, 50)).resolves.toBe(false);
    expect(video.currentTime).toBe(0);
  });
});

describe("waitForVideoFrame", () => {
  it("resolves when at target time", async () => {
    const video = mockVideo(1, true);
    await expect(waitForVideoFrame(video, 1, 100)).resolves.toBeUndefined();
  });

  it("waits for seeked when seeking", async () => {
    let seekCb: (() => void) | undefined;
    const video = mockVideo(0, true, {
      seeking: true,
      addEventListener: vi.fn((ev: string, cb: () => void) => {
        if (ev === "seeked") seekCb = cb;
      }),
    });
    const p = waitForVideoFrame(video, 1, 200);
    seekCb?.();
    Object.assign(video, { seeking: false, currentTime: 1 });
    await p;
  });
});

describe("export seek presentation tracking", () => {
  type FrameCallback = (now: number, meta: { mediaTime: number }) => void;
  function seekable() {
    const callbacks: FrameCallback[] = [];
    const video = mockVideo(0, true, {
      requestVideoFrameCallback: vi.fn((cb: FrameCallback) => callbacks.push(cb)),
    });
    const present = (mediaTime: number) => callbacks.splice(0).forEach((cb) => cb(0, { mediaTime }));
    return { video, present };
  }
  const settled = async (p: Promise<void>, ms: number) =>
    Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

  it("does not wait again when the target frame was presented before seeked", async () => {
    const { video, present } = seekable();
    syncVideoElementTime(video, 1, 30, { playbackMode: false, exportStep: true });
    present(1);
    expect(await settled(waitForVideoFrame(video, 1, 1000), 50)).toBe(true);
  });

  it("does not accept a late presentation of the previous frame", async () => {
    const { video, present } = seekable();
    syncVideoElementTime(video, 1, 30, { playbackMode: false, exportStep: true });
    present(1 - 1 / 30);
    expect(await settled(waitForVideoFrame(video, 1, 1000), 50)).toBe(false);
  });

  it("forgets the presentation once another seek starts", async () => {
    const { video, present } = seekable();
    syncVideoElementTime(video, 1, 30, { playbackMode: false, exportStep: true });
    present(1);
    syncVideoElementTime(video, 1 + 1 / 30, 30, { playbackMode: false, exportStep: true });
    expect(await settled(waitForVideoFrame(video, 1 + 1 / 30, 1000), 50)).toBe(false);
  });
});

describe("media readiness cleanup", () => {
  it("removes losing event listeners at timeout", async () => {
    const video=mockVideo(0,true,{readyState:0,videoWidth:0});
    await waitForVideoFrame(video,0,10);
    expect(video.addEventListener).toHaveBeenCalledWith("loadeddata",expect.any(Function),{once:true});
    expect(video.removeEventListener).toHaveBeenCalledWith("loadeddata",expect.any(Function));
    expect(video.removeEventListener).toHaveBeenCalledWith("loadedmetadata",expect.any(Function));
  });
  it("cancels stale presentation callbacks and ignores late callbacks", async () => {
    const callbacks: VideoFrameRequestCallback[]=[];
    const video=mockVideo(0,true,{
      requestVideoFrameCallback:vi.fn((cb:VideoFrameRequestCallback)=>callbacks.push(cb)),
      cancelVideoFrameCallback:vi.fn(),
    });
    syncVideoElementTime(video,1,30,{playbackMode:false,exportStep:true});
    syncVideoElementTime(video,2,30,{playbackMode:false,exportStep:true});
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(1);
    await waitForVideoFrame(video,2,10);
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(2);
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(3);
    for(const cb of [...callbacks]) cb(0,{mediaTime:0} as VideoFrameCallbackMetadata);
    expect(callbacks).toHaveLength(3);
  });
  it("does not register a callback on expired budget",async()=>{
    const video=mockVideo(0,true,{requestVideoFrameCallback:vi.fn()});
    await waitForVideoFrame(video,0,0);
    expect(video.requestVideoFrameCallback).not.toHaveBeenCalled();
  });
});
