import { describe, expect, it } from "vitest";
import {
  collectVideoClipsFromComp,
  computeVideoLookaheadWarmupTargets,
  type VideoClipLookaheadInput,
} from "../src/runtime/videoLookaheadWarmup";
import type { TimelineComposition } from "../src/core/schema";

function clip(
  objectId: string,
  assetId: string,
  inPoint: number,
  opts?: Partial<VideoClipLookaheadInput>,
): VideoClipLookaheadInput {
  return {
    objectId,
    assetId,
    inPoint,
    outPoint: inPoint + 100,
    trimStart: 0,
    enabled: true,
    ...opts,
  };
}

describe("computeVideoLookaheadWarmupTargets", () => {
  it("returns empty when no clips or all already visible", () => {
    expect(computeVideoLookaheadWarmupTargets(60, 30, [])).toEqual([]);
    expect(
      computeVideoLookaheadWarmupTargets(60, 30, [clip("a", "assetA", 30)]),
    ).toEqual([]);
  });

  it("includes clip whose inPoint is within default 1s lookahead window", () => {
    const targets = computeVideoLookaheadWarmupTargets(50, 30, [
      clip("b", "assetB", 60, { trimStart: 15 }),
    ]);
    expect(targets).toEqual([
      { objectId: "b", assetId: "assetB", targetSec: 0.5, inPoint: 60 },
    ]);
  });

  it("excludes clip beyond lookahead window", () => {
    expect(
      computeVideoLookaheadWarmupTargets(0, 30, [clip("b", "assetB", 60)]),
    ).toEqual([]);
  });

  it("excludes disabled clips", () => {
    expect(
      computeVideoLookaheadWarmupTargets(50, 30, [
        clip("b", "assetB", 60, { enabled: false }),
      ]),
    ).toEqual([]);
  });

  it("同じ asset から途切れず続くクリップは先読みせず、読み出し位置が飛ぶカットは先読みする", () => {
    const prev = { ...clip("a", "assetA", 0), outPoint: 60 };
    const activeAssetIds = new Set(["assetA"]);
    const run = (trimStart: number) =>
      computeVideoLookaheadWarmupTargets(50, 30, [prev, { ...clip("b", "assetA", 60), trimStart }], { activeAssetIds });
    expect(run(60)).toEqual([]);
    expect(run(300).map((t) => t.objectId)).toEqual(["b"]);
  });

  it("returns multiple different assets in inPoint order", () => {
    const targets = computeVideoLookaheadWarmupTargets(40, 30, [
      clip("c", "assetC", 70),
      clip("b", "assetB", 55),
    ]);
    expect(targets.map((t) => t.objectId)).toEqual(["b", "c"]);
  });

  it("respects custom lookaheadFrames", () => {
    expect(
      computeVideoLookaheadWarmupTargets(10, 30, [clip("b", "assetB", 20)], {
        lookaheadFrames: 15,
      }),
    ).toEqual([
      { objectId: "b", assetId: "assetB", targetSec: 0, inPoint: 20 },
    ]);
    expect(
      computeVideoLookaheadWarmupTargets(0, 30, [clip("b", "assetB", 20)], {
        lookaheadFrames: 15,
      }),
    ).toEqual([]);
  });

  it("includes loopStart-active clip near loopEnd using loopStart source time", () => {
    const targets = computeVideoLookaheadWarmupTargets(125, 30, [
      clip("looping", "assetA", 0, { outPoint: 150, trimStart: 15 }),
    ], {
      loop: { enabled: true, loopStart: 0, loopEnd: 150 },
    });
    expect(targets).toEqual([
      {
        objectId: "looping",
        assetId: "assetA",
        targetSec: 0.5,
        inPoint: 0,
        reason: "loop",
      },
    ]);
  });

  it("does not include loopStart-active clip outside the loop lookahead window", () => {
    expect(
      computeVideoLookaheadWarmupTargets(100, 30, [
        clip("looping", "assetA", 0, { outPoint: 150 }),
      ], {
        loop: { enabled: true, loopStart: 0, loopEnd: 150 },
      }),
    ).toEqual([]);
  });

  it("keeps loop disabled behavior identical to normal lookahead", () => {
    expect(
      computeVideoLookaheadWarmupTargets(125, 30, [
        clip("looping", "assetA", 0, { outPoint: 150 }),
      ], {
        loop: { enabled: false, loopStart: 0, loopEnd: 150 },
      }),
    ).toEqual([]);
  });

  it("excludes disabled and loopStart-out-of-range clips from loop warm-up", () => {
    expect(
      computeVideoLookaheadWarmupTargets(125, 30, [
        clip("disabled", "assetA", 0, { outPoint: 150, enabled: false }),
        clip("late", "assetB", 10, { outPoint: 150 }),
      ], {
        loop: { enabled: true, loopStart: 0, loopEnd: 150 },
      }),
    ).toEqual([]);
  });

  it("returns both normal cut and loop warm-up targets without duplicate object ids", () => {
    const targets = computeVideoLookaheadWarmupTargets(125, 30, [
      clip("upcoming", "assetB", 140),
      clip("looping", "assetA", 0, { outPoint: 150 }),
    ], {
      loop: { enabled: true, loopStart: 0, loopEnd: 150 },
    });
    expect(targets).toEqual([
      { objectId: "looping", assetId: "assetA", targetSec: 0, inPoint: 0, reason: "loop" },
      { objectId: "upcoming", assetId: "assetB", targetSec: 0, inPoint: 140 },
    ]);
  });
});

describe("collectVideoClipsFromComp", () => {
  it("extracts enabled video layers with trimStart", () => {
    const comp = {
      kind: "timeline",
      id: "comp1",
      name: "Main",
      width: 1920,
      height: 1080,
      fps: 30,
      duration: 300,
      objects: [
        {
          id: "obj1",
          name: "V1",
          parent: null,
          zOrder: 1,
          enabled: true,
          inPoint: 0,
          outPoint: 100,
          transform: {
            anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
            position: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
            rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
            scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] },
          },
          opacity: { value: 1, keyframes: [] },
          components: [
            { type: "video", props: { asset: "assetV", trimStart: 30, footageQuality: "medium" } },
          ],
        },
        {
          id: "obj2",
          name: "Solid",
          parent: null,
          zOrder: 2,
          enabled: true,
          inPoint: 0,
          outPoint: 100,
          transform: {
            anchor: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
            position: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
            rotation: { value: { x: 0, y: 0, z: 0 }, keyframes: [] },
            scale: { value: { x: 1, y: 1, z: 1 }, keyframes: [] },
          },
          opacity: { value: 1, keyframes: [] },
          components: [{ type: "solid", props: {} }],
        },
      ],
    } as unknown as TimelineComposition;

    expect(collectVideoClipsFromComp(comp)).toEqual([
      {
        objectId: "obj1",
        assetId: "assetV",
        inPoint: 0,
        outPoint: 100,
        trimStart: 30,
        enabled: true,
        footageQuality: "medium",
      },
    ]);
  });

  describe("ネスト comp", () => {
    const videoObj = (id: string, inPoint: number, outPoint: number, trimStart: number) =>
      ({ id, enabled: true, inPoint, outPoint, components: [{ type: "video", props: { asset: "v", trimStart } }] });
    const compObj = (id: string, compId: string, inPoint: number, outPoint: number, trimStart: number) =>
      ({ id, enabled: true, inPoint, outPoint, components: [{ type: "comp", props: { compId, trimStart } }] });
    const make = (id: string, fps: number, objects: unknown[]) =>
      ({ id, kind: "timeline", fps, duration: 1000, objects }) as unknown as TimelineComposition;
    const collect = (root: TimelineComposition, ...rest: TimelineComposition[]) =>
      collectVideoClipsFromComp(root, (id) => rest.find((c) => c.id === id))
        .map(({ objectId, inPoint, outPoint, trimStart }) => ({ objectId, inPoint, outPoint, trimStart }));

    it("親の frame へ写し、表示範囲で切り詰めた分だけ読み出し位置を進める", () => {
      const child = make("child", 30, [videoObj("a", 0, 60, 10), videoObj("b", 60, 200, 5), videoObj("c", 300, 400, 0)]);
      expect(collect(make("root", 30, [compObj("n", "child", 100, 200, 20)]), child)).toEqual([
        { objectId: "n/a", inPoint: 100, outPoint: 140, trimStart: 30 },
        { objectId: "n/b", inPoint: 140, outPoint: 200, trimStart: 5 },
      ]);
    });

    it("fps が違う子は秒で合わせる", () => {
      const child = make("child", 60, [videoObj("a", 60, 120, 30)]);
      expect(collect(make("root", 30, [compObj("n", "child", 0, 500, 0)]), child)).toEqual([
        { objectId: "n/a", inPoint: 30, outPoint: 60, trimStart: 15 },
      ]);
    });

    it("循環していても深さの上限で止まる", () => {
      const loop = make("loop", 30, [videoObj("a", 0, 10, 0), compObj("n", "loop", 0, 100, 0)]);
      expect(collect(loop, loop).length).toBeLessThan(10);
    });
  });
});
