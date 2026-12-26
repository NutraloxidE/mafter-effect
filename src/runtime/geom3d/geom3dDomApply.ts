import type { Font } from "opentype.js";
import type { RGBA } from "../../core/schema";
import { parseTextProps } from "../textRender";
import { curveQualitySegments } from "./geom3dParams";
import { extrudeGeometry } from "./extrudeMesh";
import { isPreparedGeomCacheEnabled } from "./geom3dCacheFlags";
import { geom3DGlContextEpoch, releaseGeom3DGl, renderGeom3D, type Geom3DDraw, type Geom3DRegion } from "./geom3dGl";
import { getCachedMesh, getPreparedGeom3DText, type PreparedGeom3DText } from "./geom3dMeshCache";
import { textToOutlineGlyphs } from "./outlineProvider";
import type { MeshData } from "./geom3dTypes";
import type { Geom3DParams } from "./geom3dTypes";
import { multiply, normalMatrix, translation, type Mat4 } from "../mat4";

/** DOM 上で geom3d canvas を識別するクラス（entry 削除時の GL 解放クエリ用・§entry-removal）。 */
export const GEOM3D_CANVAS_CLASS = "mafter-geom3d-canvas";

// メッシュの字形は「要求した weight」ではなく「実際に使えた face」で決まる。asset フォントは
// 非同期ロードのため、要求 weight のアウトラインが未ロードの間は近傍 face で描画されうる。
// 要求 weight をキーにするとその暫定メッシュが本来の weight のキーで焼き付き、後からフォントが
// 届いても永久にキャッシュヒットしてしまう（= weight 変更が 3D に反映されない）。
const fontIds = new WeakMap<Font, number>();
let nextFontId = 1;

/** 実際に使われた Font インスタンスの安定 ID。face が差し替われば必ずキャッシュミスさせる。 */
function fontIdentity(font: Font): number {
  let id = fontIds.get(font);
  if (id === undefined) {
    id = nextFontId++;
    fontIds.set(font, id);
  }
  return id;
}

/** §5.5f-1 group canvas も同じ規約で作る（DomRenderer が host 単位でプールする）。 */
export function createGeom3DCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.className = GEOM3D_CANVAS_CLASS;
  canvas.style.cssText = "position:absolute;top:0;left:0;pointer-events:none";
  return canvas;
}

function ensureCanvas(el: HTMLElement): HTMLCanvasElement {
  let canvas = el.querySelector(`canvas.${GEOM3D_CANVAS_CLASS}`) as HTMLCanvasElement | null;
  if (!canvas) {
    // 2D（draft span / precise svg）の残置を掃除してから canvas を追加する
    // （renderPreciseText が draft→precise で行う textContent="" 全消去と同じ規約）。
    el.textContent = "";
    canvas = createGeom3DCanvas();
    el.appendChild(canvas);
  }
  return canvas;
}

/** 3D OFF へ戻すとき（または他コンポーネント型へ切替時）に canvas と GL リソースを掃除する。 */
export function clearGeom3DCanvas(el: HTMLElement): void {
  const canvas = el.querySelector(`canvas.${GEOM3D_CANVAS_CLASS}`) as HTMLCanvasElement | null;
  if (canvas) {
    releaseGeom3DGl(canvas);
    canvas.remove();
  }
}

const DEFAULT_RGBA: RGBA = { r: 1, g: 1, b: 1, a: 1 };

/**
 * §5.5f 3D-extrude text に必要なカメラ/world/comp サイズ。DomRenderer の applyObject 呼び出し元が
 * 毎フレーム渡す（this.cameraPre・this.cameraFov は renderFrame で per-frame 更新済み）。
 */
export interface Geom3DCameraContext {
  /** §6.5b cameraPre = translate(cx,cy,P)·view。カメラ無し comp では null。 */
  cameraPre: Mat4 | null;
  /** cameraPre とペアの垂直画角（度）。cameraPre が null のときは無視される。 */
  fov: number | null;
  /** このオブジェクトの worldTransform（parent chain 込み・§4 座標系合成順）。 */
  world: Mat4;
  compW: number;
  compH: number;
  /** このレイヤーを描き込む canvas のまとまり。未指定なら `el` 内の自分専用 canvas に描く。 */
  run?: Geom3DRun | null;
  /** `run` 指定時のみ意味を持つ。true = この el が canvas の宿主で、run の最後に適用される。 */
  isHost?: boolean;
  /** §5.5f-1 depth を共有するグループの id。前のメンバーと違えば depth を捨てて上に重ねる。 */
  depthGroup?: string;
  /** GL の中で掛ける不透明度（§5.5f-2 でまとめたときだけ 1 以外になる）。 */
  opacity?: number;
}

/**
 * 1 枚の canvas に描くレイヤーのまとまり。フレームごとに作り、z 順にメンバーを積んで、
 * 最上位（host）が適用されたところで 1 回だけ描く。
 */
export interface Geom3DRun {
  canvas: HTMLCanvasElement;
  draws: Geom3DDraw[];
  depthGroup: string | null;
  /** true = 文字が写る範囲だけの canvas にする。effect 等が canvas の寸法に依存しない場合だけ使う。 */
  tight: boolean;
  /** canvas の画素密度（canvas px / comp px）。 */
  pixelScale: number;
}

export function createGeom3DRun(canvas: HTMLCanvasElement, tight = false, pixelScale = devicePixelScale()): Geom3DRun {
  return { canvas, draws: [], depthGroup: null, tight, pixelScale };
}

function devicePixelScale(): number {
  return typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}

const REGION_STEP = 64;

/**
 * draws が写る矩形（canvas px・comp 範囲でクリップ）。何も写らなければ null。
 * 視点の後ろに回る頂点があると投影で範囲を出せないので全面にする。
 */
export function geom3DDrawBounds(draws: readonly Geom3DDraw[], fullW: number, fullH: number): Geom3DRegion | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const { mesh, mvp: m, opacity } of draws) {
    if (mesh.triangleCount === 0 || opacity <= 0) continue;
    const [ax, ay, az, bx, by, bz] = meshBounds(mesh);
    for (let i = 0; i < 8; i++) {
      const x = i & 1 ? bx : ax;
      const y = i & 2 ? by : ay;
      const z = i & 4 ? bz : az;
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (!(w > 1e-3)) return { x: 0, y: 0, w: fullW, h: fullH, fullW, fullH };
      const px = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / w * 0.5 + 0.5) * fullW;
      const py = (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w * 0.5) * fullH;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
    }
  }
  const x = Math.max(0, Math.floor(x0) - 1);
  const y = Math.max(0, Math.floor(y0) - 1);
  const w = Math.min(fullW, Math.ceil(x1) + 1) - x;
  const h = Math.min(fullH, Math.ceil(y1) + 1) - y;
  return w > 0 && h > 0 ? { x, y, w, h, fullW, fullH } : null;
}

const boundsByMesh = new WeakMap<MeshData, readonly [number, number, number, number, number, number]>();

function meshBounds(mesh: MeshData): readonly [number, number, number, number, number, number] {
  const hit = boundsByMesh.get(mesh);
  if (hit) return hit;
  const p = mesh.positions;
  const b: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 2 < p.length; i += 3) {
    const x = p[i]!;
    const y = p[i + 1]!;
    const z = p[i + 2]!;
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (z < b[2]) b[2] = z;
    if (x > b[3]) b[3] = x;
    if (y > b[4]) b[4] = y;
    if (z > b[5]) b[5] = z;
  }
  boundsByMesh.set(mesh, b);
  return b;
}

interface PaintedState {
  numbers: number[];
  meshes: MeshData[];
}
const paintedByCanvas = new WeakMap<HTMLCanvasElement, PaintedState>();

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** run を canvas に描く。前回とまったく同じ内容なら何もしない。 */
function paintRun(run: Geom3DRun, compW: number, compH: number): boolean {
  const { canvas, draws } = run;
  const fullW = Math.max(1, Math.round(Math.ceil(compW) * run.pixelScale));
  const fullH = Math.max(1, Math.round(Math.ceil(compH) * run.pixelScale));
  const region = geom3DDrawBounds(draws, fullW, fullH);
  if (!region && run.tight) {
    canvas.style.display = "none";
    return true;
  }
  canvas.style.display = "";

  let bw = fullW;
  let bh = fullH;
  let originX = 0;
  let originY = 0;
  if (run.tight && region) {
    originX = region.x;
    originY = region.y;
    // 動くたびに backing を作り直さないよう、段階的な大きさにして余りは透明のまま残す。
    bw = Math.ceil(region.w / REGION_STEP) * REGION_STEP;
    bh = Math.ceil(region.h / REGION_STEP) * REGION_STEP;
    if (canvas.width >= bw && canvas.height >= bh && canvas.width * canvas.height <= bw * bh * 2) {
      bw = canvas.width;
      bh = canvas.height;
    }
  }

  const numbers = [originX, originY, fullW, fullH, bw, bh, geom3DGlContextEpoch()];
  for (const d of draws) {
    numbers.push(...d.mvp, ...d.normalMatrix, ...d.baseColor, ...d.lightDirWorld, d.ambient, d.opacity, d.clearDepth ? 1 : 0);
  }
  const meshes = draws.map((d) => d.mesh);
  const painted = paintedByCanvas.get(canvas);
  if (
    painted && canvas.width === bw && canvas.height === bh &&
    sameItems(painted.meshes, meshes) && sameItems(painted.numbers, numbers)
  ) {
    return true;
  }

  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;
  const cssX = Math.ceil(compW) / fullW;
  const cssY = Math.ceil(compH) / fullH;
  canvas.style.left = `${originX * cssX}px`;
  canvas.style.top = `${originY * cssY}px`;
  canvas.style.width = `${bw * cssX}px`;
  canvas.style.height = `${bh * cssY}px`;
  const bounded = draws.map((draw) => ({ draw, bounds: geom3DDrawBounds([draw], fullW, fullH) }));
  // 全部が画面外でも、前のフレームの絵を消すために 1px だけ描く。
  const drawn = region ?? { x: 0, y: 0, w: 1, h: 1, fullW, fullH };
  if (!renderGeom3D(canvas, drawn, drawn.x - originX, drawn.y - originY, bounded)) {
    paintedByCanvas.delete(canvas);
    return false;
  }
  paintedByCanvas.set(canvas, { numbers, meshes });
  return true;
}

/**
 * comp ピクセル空間 → clip 空間の投影行列（camera 有り）。DomRenderer.setupCameraRig の
 * `translate(cx,cy,P)·view` と CSS `perspective:${P}px` を数式的に再現し、CSS 3D リグと
 * 厳密に一致する投影を GL 側で行う（§6.5b の中立性: camera 無し・回転無し・depth=0 で 2D と一致、
 * を「実カメラで動いても一致し続ける」よう一般化したもの）。
 * 導出: Q = cameraPre·world·p = (Vx+cx, Vy+cy, Vz+P)（P=focalP）。視点は Q.z=P にあるので
 * 視点からの距離は d = P - Q.z で、CSS の透視除算は screen = center + (Q-center)·P/d。
 * これを NDC (screen→[-1,1]、Y反転込み) に変換し、w=d の同次線形写像として解いた結果が下記行列。
 * 深度は far を持たない（CSS 側に far clip が無いため）NDC z = 1 - 2·near/d。
 */
export function perspectivePixelMvp(compW: number, compH: number, focalP: number): Mat4 {
  const near = focalP * 0.01;
  return [
    (2 * focalP) / compW, 0, 0, 0,
    0, (-2 * focalP) / compH, 0, 0,
    0, 0, -1, -1,
    -focalP, focalP, focalP - 2 * near, focalP,
  ];
}

/** camera 無し comp 用の正射影（CSS 側も perspective 無し＝z を無視した平面表示に一致）。 */
function orthoPixelMvp(compW: number, compH: number): Mat4 {
  return [
    2 / compW, 0, 0, 0,
    0, -2 / compH, 0, 0,
    0, 0, -1 / 10000, 0,
    -1, 1, 0, 1,
  ];
}

/**
 * 押し出し済みの geometry を用意する（内容・フォント・押し出し設定が同じなら使い回す）。
 * system フォント（アウトライン抽出不可）など 3D にできないときは null。
 */
export function prepareGeom3DText(
  props: Record<string, unknown>,
  font: Font | null,
  geom: Geom3DParams,
): PreparedGeom3DText | null {
  if (!font) return null;
  const p = parseTextProps(props);

  // fontIdentity が字形の正体（family×weight×italic の解決結果）を表すため、要求 weight は
  // キーに含めない — 含めると未ロード時の暫定メッシュを本来の weight で焼き付けてしまう。
  const meshKey = [
    p.text, p.size, p.tracking, p.leading, p.align, p.boxWidth, p.boxHeight,
    fontIdentity(font),
    geom.depth, geom.bevelSize, geom.bevelStyle, geom.bevelSegments, geom.curveQuality,
  ].join("|");

  // outline のグリフ座標は content bbox 基準（font.getPath に -bounds.minX 済み）。
  const buildOutline = () =>
    textToOutlineGlyphs(
      { text: p.text, size: p.size, tracking: p.tracking, leading: p.leading, align: p.align, boxWidth: p.boxWidth, boxHeight: p.boxHeight },
      font,
      curveQualitySegments(geom.curveQuality),
    );
  const extrude = (glyphs: Parameters<typeof extrudeGeometry>[0]) =>
    extrudeGeometry(glyphs, {
      depth: geom.depth,
      bevelSize: geom.bevelSize,
      bevelStyle: geom.bevelStyle,
      bevelSegments: geom.bevelSegments,
    });

  if (isPreparedGeomCacheEnabled()) {
    return getPreparedGeom3DText(meshKey, () => {
      const outline = buildOutline();
      return outline && { mesh: extrude(outline.glyphs), minX: outline.minX, minY: outline.minY, width: outline.width, height: outline.height };
    });
  }
  const outline = buildOutline();
  return outline && {
    mesh: getCachedMesh(meshKey, () => extrude(outline.glyphs)),
    minX: outline.minX, minY: outline.minY, width: outline.width, height: outline.height,
  };
}

/** prepared を comp に投影して描くための行列・色。DOM 版と GPU プレビューの共通の元。 */
export function geom3DTextDraw(
  prepared: PreparedGeom3DText,
  props: Record<string, unknown>,
  geom: Geom3DParams,
  camera: Pick<Geom3DCameraContext, "cameraPre" | "fov" | "world" | "compW" | "compH" | "opacity">,
): Geom3DDraw {
  // object のローカル原点（= worldTransform が仮定する座標系）へ戻すには (minX, minY) を足し戻す
  // ＝ 旧実装が div の left/top=minX/minY で行っていたのと同じ補正を world 側の平行移動で行う。
  const meshWorld = multiply(camera.world, translation(prepared.minX, prepared.minY, 0));
  const color = parseTextProps(props).color ?? DEFAULT_RGBA;
  return {
    mesh: prepared.mesh,
    mvp: multiply(compPixelProjection(camera.compW, camera.compH, camera.cameraPre, camera.fov), meshWorld),
    normalMatrix: normalMatrix(meshWorld),
    baseColor: [color.r, color.g, color.b, color.a],
    lightDirWorld: [geom.lightDir.x, geom.lightDir.y, geom.lightDir.z],
    ambient: geom.ambient,
    opacity: camera.opacity ?? 1,
    clearDepth: true,
  };
}

/** comp px 空間 → clip 空間（カメラがあれば view 込み）。 */
export function compPixelProjection(compW: number, compH: number, cameraPre: Mat4 | null, fov: number | null): Mat4 {
  if (!cameraPre || fov === null) return orthoPixelMvp(compW, compH);
  const focalP = compH / 2 / Math.tan((fov * Math.PI) / 360);
  return multiply(perspectivePixelMvp(compW, compH, focalP), cameraPre);
}

/**
 * §5.5f text の 3D 押し出し描画。3D にできないときは false を返し、
 * 呼び出し側が既存 2D 描画へフォールバックする（§26.4.1 と同じ制約）。
 *
 * GL に `mvp = Proj·cameraPre·worldTransform` を渡して実メッシュを投影する（呼び出し側が親 div の
 * CSS 3D transform を打ち消している前提）。
 */
export function applyGeom3DText(
  el: HTMLElement,
  props: Record<string, unknown>,
  font: Font | null,
  geom: Geom3DParams,
  camera: Geom3DCameraContext,
): boolean {
  const prepared = prepareGeom3DText(props, font, geom);
  if (!prepared) return false;

  // canvas は host レイヤーの el だけが宿す。member の el は空にして何も描かない
  // （ピクセルは host の div の z-index に出る — まとまりは連続する描画レイヤーに限られるため合成順は保たれる）。
  const run = camera.run ?? createGeom3DRun(ensureCanvas(el));
  const isHost = !camera.run || camera.isHost === true;
  if (!isHost) {
    if (el.firstChild) el.textContent = "";
  } else if (run.canvas.parentElement !== el) {
    el.textContent = ""; // 2D（draft span / precise svg）の残置を掃除してから canvas を載せる
    el.appendChild(run.canvas);
  }

  // el 自体は comp 原点に固定（親 div の CSS 3D transform は呼び出し側が打ち消す）。
  // 投影は GL 側の mvp が一手に担うため、el/canvas はスクリーン空間 2D 配置のみでよい。
  el.style.left = "0px";
  el.style.top = "0px";
  el.style.width = `${camera.compW}px`;
  el.style.height = `${camera.compH}px`;
  el.style.overflow = "visible";
  el.style.transform = "";

  const depthGroup = camera.depthGroup ?? "";
  run.draws.push({
    ...geom3DTextDraw(prepared, props, geom, camera),
    clearDepth: run.depthGroup !== depthGroup,
  });
  run.depthGroup = depthGroup;
  return isHost ? paintRun(run, camera.compW, camera.compH) : true;
}
