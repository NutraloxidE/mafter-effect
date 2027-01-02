// #78 C3 — ネスト comp の resident 結果をフレーム間で温存する有界キャッシュ（opt-in）。
//
// 再利用できるのは「同じ owner・同じ comp インスタンス・同じ子 frame・同じ epoch・同じ寸法/背景」の
// 結果だけ。DOM の内容が変わらないことを key で証明できないときは呼び出し側が使わない。
// lease は WebGL2 の owner が所有する。ここでは所有権を移さず、pin 中の entry を追い出さない。
// 予算は入口で全 owner 合算の retained budget とは別にこの cache 専用の上限で締める。

import type { ResidentLayerLease } from "./WebGL2Compositor";

/** 温存 cache の論理 byte 上限（texture + snapshot の見積もり）。 */
export const NESTED_RESIDENT_WARM_LIMIT_BYTES = 32 * 1024 * 1024;

export interface NestedResidentWarmParts {
  owner: number;
  compId: string;
  /** comp オブジェクトの同一性 id（編集で新しい object になれば変わる）。 */
  instance: number;
  frame: number;
  mode: number;
  resource: number;
  evaluator: number;
  context: number;
  width: number;
  height: number;
  background: string;
  perspective: string;
}

export interface NestedResidentWarmValue {
  lease: ResidentLayerLease;
  snapshot: HTMLCanvasElement;
}

export interface NestedResidentWarmToken {
  key: string;
  lease: ResidentLayerLease;
  snapshot: HTMLCanvasElement;
  /** 現在のフレームでの使用完了を通知する（冪等）。 */
  unpin(): void;
}

interface Entry {
  key: string;
  parts: NestedResidentWarmParts;
  lease: ResidentLayerLease;
  snapshot: HTMLCanvasElement;
  bytes: number;
  seq: number;
  pins: number;
  stale: boolean;
}

export interface NestedResidentWarmStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  puts: number;
  evictions: number;
}

export function isNestedResidentWarmEnabled(): boolean {
  return (globalThis as { __mafterResidentWarm?: unknown }).__mafterResidentWarm === true;
}

export function nestedResidentWarmLimit(): number {
  const override = (globalThis as { __mafterResidentWarmLimitBytes?: unknown }).__mafterResidentWarmLimitBytes;
  return typeof override === "number" && Number.isSafeInteger(override) && override > 0
    ? override
    : NESTED_RESIDENT_WARM_LIMIT_BYTES;
}

export function nestedResidentWarmKey(p: NestedResidentWarmParts): string {
  return [p.owner, p.compId, p.instance, p.frame, p.mode, p.resource, p.evaluator, p.context,
    p.width, p.height, p.background, p.perspective].join("|");
}

export class NestedResidentWarmCache {
  private entries = new Map<string, Entry>();
  private bytes = 0;
  private seq = 0;
  private hits = 0;
  private misses = 0;
  private puts = 0;
  private evictions = 0;

  /** 同じ key の生存 entry を pin して返す。stale/不明は miss。 */
  get(parts: NestedResidentWarmParts): NestedResidentWarmToken | null {
    const key = nestedResidentWarmKey(parts);
    const entry = this.entries.get(key);
    if (!entry || entry.stale) {
      this.misses++;
      if (entry && entry.pins === 0) this.drop(entry);
      return null;
    }
    entry.pins++;
    entry.seq = ++this.seq;
    this.hits++;
    return this.token(entry);
  }

  /**
   * 新しい結果を entry として預かる。同じ owner+comp の古い世代は無効化する。
   * 上限に収まらない・pin 中で追い出せない場合は null（呼び出し側が従来どおり即 release する）。
   */
  put(parts: NestedResidentWarmParts, value: NestedResidentWarmValue, bytes: number): NestedResidentWarmToken | null {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
    const key = nestedResidentWarmKey(parts);
    const existing = this.entries.get(key);
    if (existing && existing.pins > 0) return null;
    if (existing) this.drop(existing);
    // 同じ comp の別 frame/epoch/寸法は現行 DOM と一致しないので残さない。
    for (const entry of [...this.entries.values()]) {
      if (entry.parts.owner !== parts.owner || entry.parts.compId !== parts.compId) continue;
      if (entry.pins === 0) this.drop(entry);
      else entry.stale = true;
    }
    const limit = nestedResidentWarmLimit();
    while (this.bytes + bytes > limit) {
      const victim = this.lruVictim();
      if (!victim) return null;
      this.drop(victim);
    }
    const entry: Entry = {
      key, parts, lease: value.lease, snapshot: value.snapshot, bytes, seq: ++this.seq, pins: 1, stale: false,
    };
    this.entries.set(key, entry);
    this.bytes += bytes;
    this.puts++;
    return this.token(entry);
  }

  /** 指定 key を破棄する（lease が失効したときなど）。 */
  invalidateKey(parts: NestedResidentWarmParts): void {
    const entry = this.entries.get(nestedResidentWarmKey(parts));
    if (entry) this.retire(entry);
  }

  /** renderer の dispose で、その owner の entry をすべて破棄する。 */
  invalidateOwner(owner: number): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.parts.owner === owner) this.retire(entry);
    }
  }

  /** lease が失効した entry（context loss 等）を掃除する。 */
  pruneInactive(isActive: (lease: ResidentLayerLease) => boolean): void {
    for (const entry of [...this.entries.values()]) {
      if (!isActive(entry.lease)) this.retire(entry);
    }
  }

  clear(): void {
    for (const entry of [...this.entries.values()]) this.retire(entry);
  }

  stats(): NestedResidentWarmStats {
    return {
      entries: this.entries.size,
      bytes: this.bytes,
      hits: this.hits,
      misses: this.misses,
      puts: this.puts,
      evictions: this.evictions,
    };
  }

  private token(entry: Entry): NestedResidentWarmToken {
    let released = false;
    return {
      key: entry.key,
      lease: entry.lease,
      snapshot: entry.snapshot,
      unpin: () => {
        if (released) return;
        released = true;
        this.unpin(entry);
      },
    };
  }

  private unpin(entry: Entry): void {
    entry.pins = Math.max(0, entry.pins - 1);
    if (entry.pins === 0 && entry.stale) this.drop(entry);
  }

  /** 追い出せる中で最も古い entry。stale を優先し、pinned は避ける。 */
  private lruVictim(): Entry | null {
    let best: Entry | null = null;
    for (const entry of this.entries.values()) {
      if (entry.pins > 0) continue;
      if (!best || (entry.stale && !best.stale) || (entry.stale === best.stale && entry.seq < best.seq)) best = entry;
    }
    return best;
  }

  private retire(entry: Entry): void {
    entry.stale = true;
    if (entry.pins === 0) this.drop(entry);
  }

  private drop(entry: Entry): void {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    this.bytes -= entry.bytes;
    this.evictions++;
    try { entry.lease.release(); } catch { /* 失効済みの解放は無視 */ }
  }
}

/** モジュール全体で 1 つの cache（GL owner は常に 1 つ）。 */
export const nestedResidentWarmCache = new NestedResidentWarmCache();

// comp オブジェクトの同一性 id。プロジェクト編集で新しい comp object になれば別 id になる。
const compInstances = new WeakMap<object, number>();
let nextCompInstance = 1;
export function nestedCompInstanceId(comp: object): number {
  let id = compInstances.get(comp);
  if (id === undefined) {
    id = nextCompInstance++;
    compInstances.set(comp, id);
  }
  return id;
}
