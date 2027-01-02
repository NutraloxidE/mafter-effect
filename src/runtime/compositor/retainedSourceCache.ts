// #78 — GPU 合成 backend 共通: 内容の変わらないレイヤ canvas の texture をフレーム間で保持する。
//
// 前提（契約）: compositor に渡る capture canvas は、作った後に描き換えられない。変化したレイヤは毎回
// 新しい canvas で届き、変化のないレイヤは staticLayerCaptureCache が同じ canvas を返す。よって
// 「同じ canvas オブジェクト = 同じ画素」として再利用でき、別の無効化条件を持たなくてよい。
// 1 フレームの中で同じ canvas を 2 つのレイヤに使わない（canvas はレイヤ div ごとに作られる）。
//
// 2 回目に見えた canvas だけを保持する。毎フレーム新しい canvas が届く動くレイヤでは texture を作らない。

/** 保持 texture の上限（1080p RGBA8 で約 31 枚）。超えた分は従来どおり毎フレーム転送する。 */
export const RETAINED_SOURCE_BUDGET_BYTES = 256 * 1024 * 1024;

/** Logical retained texture bytes across compositor APIs; scratch targets are excluded. */
export class TextureBudget {
  private used = 0;
  constructor(readonly limit: number) {}
  get bytes(): number { return this.used; }
  reserve(bytes: number): (() => void) | null {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > this.limit - this.used) return null;
    this.used += bytes;
    let released = false;
    return () => { if (!released) { released = true; this.used -= bytes; } };
  }
}
export const retainedTextureBudget = new TextureBudget(RETAINED_SOURCE_BUDGET_BYTES);

/** 実行時 kill switch（非直列化・A/B 計測用）。false 明示時だけ止める。 */
export function isRetainedSourcesEnabled(): boolean {
  return (globalThis as { __mafterRetainedSources?: unknown }).__mafterRetainedSources !== false;
}

/** 計測用: 転送した枚数と、転送せず再利用した枚数。 */
export function recordSourceUse(kind: "uploads" | "reuses"): void {
  const g = globalThis as { __mafterGpuSourceUse?: { uploads: number; reuses: number } };
  g.__mafterGpuSourceUse ??= { uploads: 0, reuses: 0 };
  g.__mafterGpuSourceUse[kind] += 1;
}

interface Entry<T> {
  resource: T;
  format: string;
  bytes: number;
  lastFrame: number;
  releaseBudget: () => void;
}

export class RetainedSourceCache<T> {
  private readonly entries = new Map<object, Entry<T>>();
  private seen = new WeakSet<object>();
  private bytes = 0;
  private frame = 0;

  constructor(
    private readonly destroy: (resource: T) => void,
    private readonly budgetBytes = RETAINED_SOURCE_BUDGET_BYTES,
    private readonly aggregate = retainedTextureBudget,
  ) {}

  /**
   * 合成開始時（GPU 命令の記録前）に呼ぶ。直前のフレームで使われなかった texture を捨てる。
   * 記録済み・未 submit の命令が参照する texture を壊さないよう、破棄はここと clear だけで行う。
   */
  beginFrame(): void {
    this.frame += 1;
    if (!isRetainedSourcesEnabled()) {
      this.clear();
      return;
    }
    for (const [key, e] of this.entries) {
      if (e.lastFrame < this.frame - 1) this.drop(key, e);
    }
  }

  /**
   * 保持 texture を返す。無ければ、2 回目以降に見た canvas で予算内のときだけ `create` で作る。
   * null のときは呼び出し側が従来どおり使い回しの texture へ転送する。
   * `immediate` は初回から作る（描き換わらないと分かっている素材用）。
   * `format` は転送形式（premultiplied / straight）。同じ canvas でも形式が違えば共有しない。
   */
  acquire(key: object, format: string, bytes: number, create: () => T, immediate = false): T | null {
    if (!isRetainedSourcesEnabled()) return null;
    const hit = this.entries.get(key);
    if (hit) {
      // 形式違いは作り直さず従来転送へ落とす（保持中の texture は submit 前かもしれない）。
      if (hit.format !== format) return null;
      hit.lastFrame = this.frame;
      recordSourceUse("reuses");
      return hit.resource;
    }
    if (!immediate && !this.seen.has(key)) {
      this.seen.add(key);
      return null;
    }
    if (this.bytes + bytes > this.budgetBytes) return null;
    const releaseBudget = this.aggregate.reserve(bytes);
    if (!releaseBudget) return null;
    let resource: T;
    try { resource = create(); } catch (e) { releaseBudget(); throw e; }
    recordSourceUse("uploads");
    this.entries.set(key, { resource, format, bytes, lastFrame: this.frame, releaseBudget });
    this.bytes += bytes;
    return resource;
  }

  clear(): void {
    for (const [key, e] of this.entries) this.drop(key, e);
    this.seen = new WeakSet();
  }

  get size(): number {
    return this.entries.size;
  }

  private drop(key: object, e: Entry<T>): void {
    this.entries.delete(key);
    this.bytes -= e.bytes;
    try { this.destroy(e.resource); } finally { e.releaseBudget(); }
  }
}
