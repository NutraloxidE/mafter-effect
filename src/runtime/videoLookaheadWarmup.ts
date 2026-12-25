// §11.4 — preview / bundle 再生中の「異なるアセット間カット境界」先読み warm-up 判定（純関数・DOM 非依存）。
// 入場 in 点が近い video クリップを列挙し、DomRenderer が offscreen <video> をプールへ先行投入する。

import type { Frame, TimelineComposition } from "../core/schema";
import { isCompNestDepthAllowed } from "./compLayer";

/** 先読み判定に使う video クリップの最小情報。 */
export interface VideoClipLookaheadInput {
  objectId: string;
  assetId: string;
  inPoint: Frame;
  outPoint: Frame;
  trimStart: Frame;
  enabled: boolean;
  /** §11.4b 画質ティア（省略 = original）。packed レイヤーは PACKED_SAME_AS_EXPORT も取りうる。 */
  footageQuality?: string;
  /** §16.2b packed レイヤー専用の Export Quality（省略 = original）。 */
  packedExportQuality?: string;
}

/** 先読み warm-up すべきクリップ（in 点のソース trim 時刻付き）。 */
export interface VideoLookaheadTarget {
  objectId: string;
  assetId: string;
  /** in 点でのソース時刻（秒）= trimStart / fps。 */
  targetSec: number;
  inPoint: Frame;
  reason?: "upcoming" | "loop";
}

export interface VideoLookaheadOptions {
  /** 先読み窓（フレーム）。省略時は fps（≈1 秒）。 */
  lookaheadFrames?: number;
  /** 現フレームで表示中の video assetId。そのまま続くカットだけはプール再利用で足りるため除外。 */
  activeAssetIds?: ReadonlySet<string>;
  /** loop 折り返し直前に loopStart で active なクリップを先読みする。 */
  loop?: { enabled: boolean; loopStart: Frame; loopEnd: Frame };
}

const DEFAULT_LOOKAHEAD_SEC = 1;

/** prev の読み出し終端が next の読み出し始端に続くか（要素をそのまま引き継げるカット）。 */
function isSeamlessPredecessor(prev: VideoClipLookaheadInput, next: VideoClipLookaheadInput): boolean {
  return prev.enabled
    && prev.assetId === next.assetId
    && prev.outPoint === next.inPoint
    && prev.trimStart + (prev.outPoint - prev.inPoint) === next.trimStart;
}

/**
 * 現在フレームから先読み窓内に in 点がある enabled video クリップを返す。
 * 既に表示中（currentFrame >= inPoint）・窓外・表示中の同一 asset から途切れず続くクリップは除外。
 */
export function computeVideoLookaheadWarmupTargets(
  currentFrame: Frame,
  fps: number,
  clips: readonly VideoClipLookaheadInput[],
  options?: VideoLookaheadOptions,
): VideoLookaheadTarget[] {
  const safeFps = Math.max(1, fps);
  const lookahead =
    options?.lookaheadFrames ?? Math.max(1, Math.round(safeFps * DEFAULT_LOOKAHEAD_SEC));
  const active = options?.activeAssetIds;
  const out: VideoLookaheadTarget[] = [];
  const pushUnique = (target: VideoLookaheadTarget): void => {
    if (out.some((t) => t.objectId === target.objectId)) return;
    out.push(target);
  };

  for (const clip of clips) {
    if (!clip.enabled) continue;
    if (currentFrame >= clip.inPoint) continue;
    const framesUntilIn = clip.inPoint - currentFrame;
    if (framesUntilIn > lookahead) continue;
    if (active?.has(clip.assetId) && clips.some((c) => isSeamlessPredecessor(c, clip))) continue;

    pushUnique({
      objectId: clip.objectId,
      assetId: clip.assetId,
      targetSec: Math.max(0, clip.trimStart / safeFps),
      inPoint: clip.inPoint,
    });
  }

  const loop = options?.loop;
  if (loop?.enabled) {
    const framesUntilLoopEnd = loop.loopEnd - currentFrame;
    if (framesUntilLoopEnd >= 0 && framesUntilLoopEnd <= lookahead) {
      for (const clip of clips) {
        if (!clip.enabled) continue;
        if (!(clip.inPoint <= loop.loopStart && loop.loopStart < clip.outPoint)) continue;
        pushUnique({
          objectId: clip.objectId,
          assetId: clip.assetId,
          targetSec: Math.max(0, (clip.trimStart + (loop.loopStart - clip.inPoint)) / safeFps),
          inPoint: loop.loopStart,
          reason: "loop",
        });
      }
    }
  }

  out.sort((a, b) => a.inPoint - b.inPoint || a.objectId.localeCompare(b.objectId));
  return out;
}

/**
 * 編集中 comp から video クリップ一覧を抽出（PreviewPanel / BundlePlayer 向け）。
 * resolveComp を渡すとネスト comp の中も集める。in / out / trimStart は comp の frame 単位へ写し、
 * ネストの表示範囲で切り詰める。同じ comp を複数置けるので、ネスト内の objectId は経路つきにする。
 */
export function collectVideoClipsFromComp(
  comp: TimelineComposition,
  resolveComp?: (compId: string) => TimelineComposition | undefined,
  depth = 0,
): VideoClipLookaheadInput[] {
  const clips: VideoClipLookaheadInput[] = [];
  for (const obj of comp.objects) {
    if (!obj.enabled) continue;
    for (const c of obj.components) {
      if (c.type !== "comp" || !resolveComp || !isCompNestDepthAllowed(depth + 1)) continue;
      const child = resolveComp(String(c.props["compId"]));
      if (!child) continue;
      const layerTrim = (c.props["trimStart"] as number | undefined) ?? 0;
      const ratio = comp.fps / child.fps;
      const toParent = (frame: Frame): Frame => Math.round(obj.inPoint + (frame - layerTrim) * ratio);
      for (const clip of collectVideoClipsFromComp(child, resolveComp, depth + 1)) {
        const start = toParent(clip.inPoint);
        const inPoint = Math.max(obj.inPoint, start);
        const outPoint = Math.min(obj.outPoint, toParent(clip.outPoint));
        if (inPoint >= outPoint) continue;
        clips.push({
          ...clip,
          objectId: `${obj.id}/${clip.objectId}`,
          inPoint,
          outPoint,
          trimStart: clip.trimStart * ratio + (inPoint - start),
        });
      }
    }
    const videoComp = obj.components.find((c) => c.type === "video");
    if (!videoComp) continue;
    const assetId = videoComp.props["asset"];
    if (typeof assetId !== "string" || assetId === "") continue;
    clips.push({
      objectId: obj.id,
      assetId,
      inPoint: obj.inPoint,
      outPoint: obj.outPoint,
      trimStart: (videoComp.props["trimStart"] as number | undefined) ?? 0,
      enabled: obj.enabled,
      footageQuality: videoComp.props["footageQuality"] as string | undefined,
      packedExportQuality: videoComp.props["packedExportQuality"] as string | undefined,
    });
  }
  return clips;
}
