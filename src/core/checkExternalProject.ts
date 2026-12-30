import { deserializeProject } from "./serialize";
import { ProjectError, validateProject, type ValidationResult } from "./validate";

// アプリの外（AI やテキストエディタ）で書かれた project.json の検査（spec §20.4c）。
// validateProject はアプリ自身が書いた形を前提にしていて、キーの欠落や型違いを通す。
// そのまま描画へ渡すと画面全体が落ちるので、落ちる原因になる形だけをここで断る。

type Json = Record<string, unknown>;

const MAX_ERRORS = 5;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isString = (v: unknown): boolean => typeof v === "string" && v !== "";
const isNumber = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isPositive = (v: unknown): boolean => isNumber(v) && (v as number) > 0;
const isVec3 = (v: unknown): boolean => isObject(v) && isNumber(v.x) && isNumber(v.y) && isNumber(v.z);

class Checker {
  readonly errors: string[] = [];

  expect(ok: boolean, at: string, expected: string): boolean {
    if (!ok) this.errors.push(`${at}: ${expected}が必要です`);
    return ok;
  }

  list(v: unknown, at: string): Json[] {
    if (!this.expect(Array.isArray(v), at, "配列")) return [];
    return (v as unknown[]).filter((item, i): item is Json => this.expect(isObject(item), `${at}[${i}]`, "オブジェクト"));
  }

  uniqueIds(items: Json[], at: string): void {
    const seen = new Set<unknown>();
    for (const { id } of items) {
      if (!this.expect(isString(id), at, "各要素に文字列の id ")) continue;
      if (seen.has(id)) this.errors.push(`${at}: id が重複しています（${String(id)}）`);
      seen.add(id);
    }
  }

  /** §5.2 AnimatedProp。keyframes は frame 昇順が前提なので、順番だけの違いは直して受け入れる。 */
  animated(v: unknown, at: string, isValue: (v: unknown) => boolean, expected: string): void {
    if (!this.expect(isObject(v) && "value" in v && Array.isArray(v.keyframes), at, "{ value, keyframes: [] } の形")) return;
    const prop = v as Json & { keyframes: Json[] };
    this.expect(isValue(prop.value), `${at}.value`, expected);
    const keyframes = this.list(prop.keyframes, `${at}.keyframes`);
    let sorted = true;
    for (const [i, k] of keyframes.entries()) {
      const where = `${at}.keyframes[${i}]`;
      this.expect(isNumber(k.frame), `${where}.frame`, "数値");
      this.expect(isValue(k.value), `${where}.value`, expected);
      const easing = k.easing;
      this.expect(
        isObject(easing) && isString(easing.type)
          && (easing.type !== "bezier" || (Array.isArray(easing.bezier) && easing.bezier.length === 4 && easing.bezier.every(isNumber))),
        `${where}.easing`, "{ type: \"linear\" } などの形",
      );
      if (i > 0 && (k.frame as number) < (keyframes[i - 1]!.frame as number)) sorted = false;
    }
    if (!sorted) prop.keyframes.sort((a, b) => (a.frame as number) - (b.frame as number));
  }

  /** component / effect の props。キーごとの型は plugin が決めるので、アニメーションの形だけを見る。 */
  props(v: unknown, at: string): void {
    if (!this.expect(isObject(v), at, "オブジェクト")) return;
    for (const [key, prop] of Object.entries(v as Json)) {
      if (!isObject(prop) || !("keyframes" in prop)) continue;
      const kind = typeof prop.value;
      this.animated(prop, `${at}.${key}`, (x) => typeof x === kind, `value と同じ種類の値（${kind}）`);
    }
  }

  layer(o: Json, at: string): void {
    this.expect(typeof o.name === "string", `${at}.name`, "文字列");
    this.expect(o.parent === null || isString(o.parent), `${at}.parent`, "親の id か null ");
    for (const key of ["zOrder", "inPoint", "outPoint"]) this.expect(isNumber(o[key]), `${at}.${key}`, "数値");
    this.expect(typeof o.enabled === "boolean", `${at}.enabled`, "true か false ");
    if (this.expect(isObject(o.transform), `${at}.transform`, "オブジェクト")) {
      for (const key of ["anchor", "position", "rotation", "scale"]) {
        this.animated((o.transform as Json)[key], `${at}.transform.${key}`, isVec3, "{ x, y, z } の数値");
      }
    }
    this.animated(o.opacity, `${at}.opacity`, isNumber, "数値");
    for (const key of ["components", "effects", "expressionPresets"]) {
      if (key !== "components" && o[key] === undefined) continue;
      for (const [i, item] of this.list(o[key], `${at}.${key}`).entries()) {
        const where = `${at}.${key}[${i}]`;
        const typeKey = key === "expressionPresets" ? "presetId" : "type";
        this.expect(isString(item[typeKey]), `${where}.${typeKey}`, "文字列");
        if (key !== "components") this.expect(isString(item.id), `${where}.id`, "文字列");
        this.props(item.props, `${where}.props`);
      }
    }
  }

  project(p: Json): void {
    this.expect(isObject(p.meta) && typeof p.meta.name === "string", "meta.name", "文字列");
    const assets = this.list(p.assets, "assets");
    this.uniqueIds(assets, "assets");
    for (const a of assets) {
      this.expect(isString(a.path) && isString(a.kind), `assets「${String(a.id)}」`, "文字列の path と kind ");
    }
    this.list(p.pluginRefs, "pluginRefs");
    if (p.bins !== undefined) this.uniqueIds(this.list(p.bins, "bins"), "bins");
    const comps = this.list(p.compositions, "compositions");
    this.uniqueIds(comps, "compositions");
    this.expect(comps.some((c) => c.id === p.rootComposition), "rootComposition", "compositions にある id ");
    for (const c of comps) {
      const at = `コンプ「${String(c.name ?? c.id)}」`;
      this.expect(typeof c.name === "string", `${at}.name`, "文字列");
      this.expect(c.kind === "timeline" || c.kind === "html", `${at}.kind`, "\"timeline\" か \"html\" ");
      for (const key of ["width", "height", "fps", "duration"]) this.expect(isPositive(c[key]), `${at}.${key}`, "正の数値");
      if (c.kind !== "timeline") continue;
      const layers = this.list(c.objects, `${at}.objects`);
      this.uniqueIds(layers, `${at}.objects`);
      for (const o of layers) this.layer(o, `${at} レイヤー「${String(o.name ?? o.id)}」`);
    }
  }
}

/** 外部で書かれた project.json を読む。使えない形なら、どこが違うかを message にして throw する。 */
export function parseExternalProject(data: Uint8Array): ValidationResult {
  let raw: unknown;
  try {
    raw = deserializeProject(data);
  } catch (e) {
    throw new ProjectError(`JSON として読めません（${e instanceof Error ? e.message : String(e)}）`);
  }
  if (!isObject(raw)) throw new ProjectError("いちばん外側がオブジェクトではありません");
  const checker = new Checker();
  checker.project(raw);
  const { errors } = checker;
  if (errors.length > 0) {
    const rest = errors.length > MAX_ERRORS ? `\nほか ${errors.length - MAX_ERRORS} 件` : "";
    throw new ProjectError(errors.slice(0, MAX_ERRORS).join("\n") + rest);
  }
  return validateProject(raw);
}
