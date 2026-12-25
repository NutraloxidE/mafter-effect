import { describe, expect, it } from "vitest";
import type { SceneObject, TimelineComposition } from "../src/core/schema";
import { gpuPreviewFilterOps, scaleFilterOps } from "../src/runtime/compositor/gpuFilters";
import { gpuPreviewUnsupportedReason } from "../src/runtime/gpuPreview/support";
import type { ResolvedEffect } from "../src/runtime/resolved";

const effect = (type: string, props: Record<string, unknown> = {}, enabled = true): ResolvedEffect => ({ type, enabled, props });
const layer = (type: string, extra: Partial<SceneObject> = {}, props: Record<string, unknown> = {}): SceneObject =>
  ({ id: type, name: type, enabled: true, components: [{ type, props }], effects: [], ...extra }) as unknown as SceneObject;
const comp = (id: string, objects: SceneObject[]): TimelineComposition => ({ id, name: id, kind: "timeline", objects }) as unknown as TimelineComposition;

describe("gpuPreviewUnsupportedReason", () => {
  const none = () => undefined;
  const reasonOf = (c: TimelineComposition, lookup: Parameters<typeof gpuPreviewUnsupportedReason>[1]) =>
    gpuPreviewUnsupportedReason(c, lookup, (assetId) => assetId === "alpha");

  it("対応している物だけのコンプは描ける", () => {
    const c = comp("a", [layer("solid"), layer("text"), layer("video"), layer("camera"), layer("audio")]);
    expect(reasonOf(c, none)).toBeNull();
  });

  it("対応していない component / effect / trackMatte が 1 つでもあれば描かない", () => {
    expect(reasonOf(comp("a", [layer("solid"), layer("html")]), none)).toContain("component html");
    const wave = layer("solid", { effects: [effect("wave")] as unknown as SceneObject["effects"] });
    expect(reasonOf(comp("a", [wave]), none)).toContain("effect wave");
    expect(reasonOf(comp("a", [layer("solid", { trackMatteMode: "alpha" })]), none)).toContain("trackMatte");
  });

  it("透過を別の絵で持つ動画は描かない", () => {
    const video = (assetId: string) =>
      layer("video", { components: [{ type: "video", props: { assetId } }] as unknown as SceneObject["components"] });
    expect(reasonOf(comp("a", [video("alpha")]), none)).toContain("video alpha");
    expect(reasonOf(comp("a", [video("plain")]), none)).toBeNull();
  });

  it("無効なレイヤーと無効な effect は数えない", () => {
    const off = layer("html", { enabled: false });
    const fxOff = layer("solid", { effects: [effect("wave", {}, false)] as unknown as SceneObject["effects"] });
    expect(reasonOf(comp("a", [off, fxOff]), none)).toBeNull();
  });

  it("ネストした comp の中も調べ、循環していても止まる", () => {
    const inner = comp("inner", [layer("shape"), layer("comp", {}, { compId: "outer" })]);
    const outer = comp("outer", [layer("comp", {}, { compId: "inner" })]);
    const lookup = (id: string) => [inner, outer].find((c) => c.id === id);
    expect(reasonOf(outer, lookup)).toContain("component shape");
  });
});

describe("gpuPreviewFilterOps", () => {
  it("値が 0 の effect と無効な effect は何もしない", () => {
    expect(gpuPreviewFilterOps([
      effect("hyperGlow", { radius: 0 }), effect("glitchSlice", { intensity: 0 }), effect("pixelStretch", { length: 0 }),
      effect("blur", { blurriness: 5 }, false),
    ], 100, 50)).toEqual([]);
  });

  it("対応していない effect があれば null", () => {
    expect(gpuPreviewFilterOps([effect("wave")], 100, 50)).toBeNull();
  });

  it("pixelStretch の中立のずれは最後の段でまとめて戻す", () => {
    const ops = gpuPreviewFilterOps([effect("pixelStretch", { direction: "left", linePos: 0.5, length: 2000 })], 1011, 58)!;
    expect(ops).toHaveLength(2);
    expect(ops.map((op) => (op.kind === "displace" ? op.shift : null))).toEqual([0, 8]);
  });

  it("縮小して描くときは px 単位の量だけが縮む", () => {
    const ops = gpuPreviewFilterOps([
      effect("blur", { blurriness: 6 }), effect("chromaSplit", { amount: 4, angle: 0 }), effect("mosaicLite", { blockSize: 10 }),
      effect("gradientMap", { amount: 0.3 }),
    ], 100, 50)!;
    const half = scaleFilterOps(ops, 0.5);
    expect(half[0]).toMatchObject({ sigma: 3 });
    expect(half[1]).toMatchObject({ dx: 2, dy: 0, subpixel: true });
    expect(half[2]).toMatchObject({ block: 5 });
    expect(half[3]).toEqual(ops[3]);
  });
});
