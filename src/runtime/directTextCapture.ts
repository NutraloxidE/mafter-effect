import { gpuFilterOps } from "./compositor/gpuFilters";
import type { ResolvedObject } from "./resolved";

/** GPU の文字描画へ渡す 1 レイヤ分（compositor/gpuText.ts）。 */
export interface DirectTextCaptureSource {
  /** 文字を描いた DOM 要素（レイヤ div の唯一の子）。 */
  element: HTMLElement;
  /** 文字の見た目だけの signature。位置・変形・不透明度を含まない。 */
  contentKey: string;
  /** レイヤ div に掛かっている CSS transform（カメラ込み）。 */
  transform: string;
  opacity: number;
}

/** 文字 1 個だけの通常レイヤなら、見た目の signature を返す。それ以外は null。 */
export function directTextContentKey(obj: ResolvedObject): string | null {
  const component = obj.components[0];
  if (
    obj.isAdjustment
    || obj.trackMatte
    || obj.isTrackMatteSource
    || obj.components.length !== 1
    || component?.type !== "text"
    || component.props["geomEnabled"] === true
    || obj.mode3d === "raster3d"
  ) return null;
  // 値が 0 の blur は無いものとして扱う（他の effect はノイズ生成などが重いので、ここでは評価しない）。
  const idle = (obj.effects ?? []).every((e) => (
    !e.enabled || (e.type === "blur" && gpuFilterOps([e], { w: 1, h: 1 })?.length === 0)));
  if (!idle) return null;
  return JSON.stringify(component.props);
}
