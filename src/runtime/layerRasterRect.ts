// §27.12 — レイヤー直掛け effect 用の layer-local ラスタ矩形（純関数・INV-1）。
//
// 子要素（text 等）はレイヤー原点から負方向に配置されることがある（center/right 寄せの text は
// element.style.left = bounds.minX < 0）。旧実装は (0,0,w,h) で写し取っていたため、その領域が
// 欠落し effect ON で文字が欠ける／ずれた。ここでは子のローカル矩形を union し、
// floor(min) / ceil(max) で整数画素の矩形に揃える（(0,0) 始まりの子は従来と同じ結果）。

export interface LayerRasterRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayerLocalBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 子のローカル矩形を union したラスタ矩形。有効な箱が無ければ null。 */
export function unionLayerRasterRect(boxes: readonly LayerLocalBox[]): LayerRasterRect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    if (!(box.w > 0) || !(box.h > 0)) continue;
    if (!Number.isFinite(box.x + box.y + box.w + box.h)) continue;
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const x = Math.floor(minX);
  const y = Math.floor(minY);
  const right = Math.ceil(maxX);
  const bottom = Math.ceil(maxY);
  return { x, y, w: Math.max(1, right - x), h: Math.max(1, bottom - y) };
}
