// §11.4c GPU プレビューで描けるコンプかを、再生前に 1 度だけ調べる。1 つでも描けない物があれば従来の DOM 描画を使う。

import type { SceneObject, TimelineComposition } from "../../core/schema";
import { isCompNestDepthAllowed } from "../compLayer";

export type CompLookup = (compId: string) => TimelineComposition | undefined;

const SUPPORTED_COMPONENTS = new Set(["solid", "image", "video", "text", "comp", "audio", "camera"]);
export const GPU_PREVIEW_EFFECTS: ReadonlySet<string> = new Set([
  "blur", "chromaSplit", "gradientMap", "mosaicLite", "hyperGlow", "glitchSlice", "pixelStretch",
]);

/** 描けない理由（開発用の文）。描けるなら null。 */
export function gpuPreviewUnsupportedReason(
  comp: TimelineComposition,
  lookup: CompLookup,
  hasSeparateAlpha: (assetId: string) => boolean,
): string | null {
  const seen = new Set<string>();
  const visit = (c: TimelineComposition, depth: number): string | null => {
    if (seen.has(c.id) || !isCompNestDepthAllowed(depth)) return null;
    seen.add(c.id);
    for (const obj of c.objects) {
      if (!obj.enabled) continue;
      const reason = objectReason(obj, hasSeparateAlpha);
      if (reason) return `${c.name} / ${obj.name}: ${reason}`;
      for (const component of obj.components) {
        if (component.type !== "comp") continue;
        const child = lookup(String(component.props["compId"]));
        const childReason = child ? visit(child, depth + 1) : null;
        if (childReason) return childReason;
      }
    }
    return null;
  };
  return visit(comp, 0);
}

function objectReason(obj: SceneObject, hasSeparateAlpha: (assetId: string) => boolean): string | null {
  if (obj.trackMatteMode) return "trackMatte";
  const effect = (obj.effects ?? []).find((e) => e.enabled && !GPU_PREVIEW_EFFECTS.has(e.type));
  if (effect) return `effect ${effect.type}`;
  if (obj.isAdjustment) return (obj.blendMode ?? "normal") === "normal" ? null : "adjustment blendMode";
  // 透過を別の絵（mask 動画・上下に並べた絵）で持つ動画は、DOM 側で合成している。
  if (obj.components.some((c) => c.type === "video" && hasSeparateAlpha(String(c.props["assetId"])))) return "video alpha";
  const component = obj.components.find((c) => !SUPPORTED_COMPONENTS.has(c.type));
  return component ? `component ${component.type}` : null;
}
