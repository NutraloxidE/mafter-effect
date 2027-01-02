import { describe, expect, it } from "vitest";
import { gpuTextRasterKey, textInverse, textPlacement, textRasterScale } from "../src/runtime/compositor/gpuText";
import { directTextContentKey } from "../src/runtime/directTextCapture";
import { multiply, translation } from "../src/runtime/mat4";
import type { ResolvedObject } from "../src/runtime/resolved";

const RECT = { x: -20, y: -10, w: 200, h: 80 };
const rotateY = (deg: number): number[] => {
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
};
/** CSS の perspective を直接たどった画面座標（検算用）。 */
function project(m: readonly number[], P: number, x: number, y: number): [number, number] {
  const X = m[0]! * x + m[4]! * y + m[12]!, Y = m[1]! * x + m[5]! * y + m[13]!, Z = m[2]! * x + m[6]! * y + m[14]!;
  const k = P / (P - Z);
  return [320 + (X - 320) * k, 180 + (Y - 180) * k];
}

describe("textPlacement / textInverse", () => {
  it("遠近つきの画面座標から元の位置へ戻る", () => {
    const m = multiply(translation(300, 150, -80), rotateY(50) as unknown as ReturnType<typeof translation>);
    const p = textPlacement(m, 600, RECT, 640, 360)!;
    const inv = textInverse(p.forward, RECT)!;
    for (const [x, y] of [[0, 0], [120, 40], [180, 70]] as const) {
      const [sx, sy] = project(m, 600, x, y);
      const f = (r: number) => inv[r]! * sx + inv[3 + r]! * sy + inv[6 + r]!;
      expect(f(0) / f(2)).toBeCloseTo((x - RECT.x) / RECT.w, 4);
      expect(f(1) / f(2)).toBeCloseTo(1 - (y - RECT.y) / RECT.h, 4);
    }
  });

  it("画面外は bounds なし、視点の後ろに回る面は対象外", () => {
    expect(textPlacement(translation(2000, 0, 0), null, RECT, 640, 360)?.bounds).toBeNull();
    expect(textPlacement(translation(0, 0, 700), 600, RECT, 640, 360)).toBeNull();
  });
});

describe("textRasterScale", () => {
  it("使う倍率の 2〜4 倍で、2 のべき乗", () => {
    expect(textRasterScale(1, RECT)).toBe(2);
    expect(textRasterScale(1.1, RECT)).toBe(4);
    expect(textRasterScale(0.3, RECT)).toBe(1);
  });
  it("回転の丸め誤差では段が変わらない", () => {
    for (const base of [1, 2]) {
      const scales = Array.from({ length: 720 }, (_, i) => {
        const c = base * Math.cos((i * Math.PI) / 360), s = base * Math.sin((i * Math.PI) / 360);
        // CSS の transform は有効 6 桁で読み戻される。
        const m = [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 300, 200, 0, 1].map((v) => Number(v.toPrecision(6)));
        return textPlacement(m, null, RECT, 640, 360)!.scale;
      });
      expect(scales.some((v) => v > base)).toBe(true); // 誤差が実際に出ている
      expect(new Set(scales.map((v) => textRasterScale(v, RECT)))).toEqual(new Set([base * 2]));
    }
  });
  it("大きすぎれば下げ、等倍に届かなければ null", () => {
    expect(textRasterScale(10, RECT)).toBe(16);
    expect(textRasterScale(40, RECT)).toBeNull();
  });
});

describe("directTextContentKey", () => {
  const text = (patch: Partial<ResolvedObject> = {}, props: Record<string, unknown> = {}): ResolvedObject => ({
    id: "a", worldTransform: translation(0, 0, 0), zOrder: 0, opacity: 1, blendMode: "normal", inPoint: 0,
    components: [{ type: "text", props: { text: "あ", ...props } }], ...patch,
  }) as ResolvedObject;
  const blur = (blurriness: number) => [{ type: "blur", enabled: true, props: { blurriness } }];

  it("位置・不透明度が変わっても同じ、文字が変われば別", () => {
    expect(directTextContentKey(text({ worldTransform: translation(9, 0, 0), opacity: 0.5 }))).toBe(directTextContentKey(text()));
    expect(directTextContentKey(text({}, { text: "い" }))).not.toBe(directTextContentKey(text()));
  });
  it("効いている effect・3D 押し出し・マットは対象外、値 0 の blur は対象", () => {
    expect(directTextContentKey(text({ effects: blur(4) }))).toBeNull();
    expect(directTextContentKey(text({ effects: blur(0) }))).not.toBeNull();
    expect(directTextContentKey(text({}, { geomEnabled: true }))).toBeNull();
    expect(directTextContentKey(text({ isTrackMatteSource: true }))).toBeNull();
  });
});

describe("gpuTextRasterKey", () => {
  it("ローカル矩形・倍率段・撮り方・見た目が変わると別 key", () => {
    const base = gpuTextRasterKey(2, RECT, "props|q:precise|f:fallback", "foreignObject");
    expect(gpuTextRasterKey(2, { ...RECT }, "props|q:precise|f:fallback", "foreignObject")).toBe(base);
    expect(gpuTextRasterKey(4, RECT, "props|q:precise|f:fallback", "foreignObject")).not.toBe(base);
    expect(gpuTextRasterKey(2, { ...RECT, x: -21 }, "props|q:precise|f:fallback", "foreignObject")).not.toBe(base);
    expect(gpuTextRasterKey(2, { ...RECT, w: 201 }, "props|q:precise|f:fallback", "foreignObject")).not.toBe(base);
    expect(gpuTextRasterKey(2, RECT, "props|q:draft|f:fallback", "foreignObject")).not.toBe(base);
    expect(gpuTextRasterKey(2, RECT, "props|q:precise|f:fallback", "native")).not.toBe(base);
  });
});
