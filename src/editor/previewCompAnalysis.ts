import type { TimelineComposition } from "../core/schema";
import { DISPLACEMENT_EFFECT_TYPES, FAST_DISPLACEMENT_EFFECT_TYPES, LIVE_DISPLACEMENT_EFFECT_TYPES } from "../runtime/effectSvg";
import { hasEnabledLens } from "../runtime/effectRouting";
import { effectsAreFastDisplacementOnly } from "../runtime/previewDisplacement";
import { globalPluginRegistry } from "../runtime/pluginRegistry";

/** §28 L2 — enabled effect/component の previewBakeRequired 集約。 */
export function compRequiresPreviewBake(comp: TimelineComposition): boolean {
  for (const obj of comp.objects) {
    for (const fx of obj.effects ?? []) {
      if (!fx.enabled) continue;
      const def = globalPluginRegistry.getEffectDef(fx.type);
      if (def?.previewBakeRequired) return true;
    }
    for (const c of obj.components) {
      if (globalPluginRegistry.getComponentDef(c.type)?.previewBakeRequired) return true;
    }
  }
  return false;
}

/** enabled displacement 系 effect がある。 */
export function compHasDisplacementEffect(comp: TimelineComposition): boolean {
  for (const obj of comp.objects) {
    for (const fx of obj.effects ?? []) {
      if (!fx.enabled) continue;
      if (DISPLACEMENT_EFFECT_TYPES.has(fx.type)) return true;
    }
  }
  return false;
}

/** enabled **full** displacement（`wave`/`ripple`/`turbulentDisplace`）がある。Fast* は除外。 */
export function compHasFullDisplacementEffect(comp: TimelineComposition): boolean {
  for (const obj of comp.objects) {
    for (const fx of obj.effects ?? []) {
      if (!fx.enabled) continue;
      if (DISPLACEMENT_EFFECT_TYPES.has(fx.type) && !LIVE_DISPLACEMENT_EFFECT_TYPES.has(fx.type)) {
        return true;
      }
    }
  }
  return false;
}

/** processPixels を持つ enabled effect がある。 */
export function compHasProcessPixelsEffect(comp: TimelineComposition): boolean {
  for (const obj of comp.objects) {
    for (const fx of obj.effects ?? []) {
      if (!fx.enabled) continue;
      const def = globalPluginRegistry.getEffectDef(fx.type);
      if (def?.processPixels) return true;
    }
  }
  return false;
}

/** §27.12 — enabled displacement が fast* のみ（全オブジェクト集約）。 */
export function compHasOnlyFastDisplacement(comp: TimelineComposition): boolean {
  let hasDisp = false;
  for (const obj of comp.objects) {
    for (const fx of obj.effects ?? []) {
      if (!fx.enabled) continue;
      if (!DISPLACEMENT_EFFECT_TYPES.has(fx.type)) continue;
      hasDisp = true;
      if (!FAST_DISPLACEMENT_EFFECT_TYPES.has(fx.type)) return false;
    }
  }
  return hasDisp;
}

/** §28.9 — 再生開始時に Auto Preview Cache を起動する comp。 */
export type AutoPreviewCacheReason = "preview-bake" | "process-pixels" | "full-displacement" | "lens";
export function autoPreviewCacheReasons(comp: TimelineComposition): AutoPreviewCacheReason[] {
  const reasons: AutoPreviewCacheReason[] = [];
  if (compRequiresPreviewBake(comp)) reasons.push("preview-bake");
  if (compHasProcessPixelsEffect(comp)) reasons.push("process-pixels");
  if (compHasFullDisplacementEffect(comp)) reasons.push("full-displacement");
  if (comp.objects.some((obj) => hasEnabledLens(obj.effects))) reasons.push("lens");
  return reasons;
}
export function compNeedsAutoPreviewCache(comp: TimelineComposition): boolean {
  // A GPU implementation alone is not evidence of realtime parity/performance.
  return compRequiresPreviewBake(comp) || compHasProcessPixelsEffect(comp)
    || compHasFullDisplacementEffect(comp) || comp.objects.some(obj=>hasEnabledLens(obj.effects));
}

/** §27.12 — enabled displacement が fast* のみ（調整レイヤーは対象外）。 */
export function objectHasFastDisplacementOnly(
  effects: { type: string; enabled: boolean }[] | undefined,
  isAdjustment: boolean | undefined,
): boolean {
  return effectsAreFastDisplacementOnly(effects, isAdjustment);
}
