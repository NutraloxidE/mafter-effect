import { afterEach, describe, expect, it } from "vitest";
import {
  NestedResidentWarmCache,
  nestedResidentWarmKey,
  type NestedResidentWarmParts,
  type NestedResidentWarmValue,
} from "../src/runtime/compositor/nestedResidentCache";
import type { ResidentLayerLease } from "../src/runtime/compositor/WebGL2Compositor";

const g = globalThis as { __mafterResidentWarmLimitBytes?: number };
afterEach(() => { delete g.__mafterResidentWarmLimitBytes; });

function parts(over: Partial<NestedResidentWarmParts> = {}): NestedResidentWarmParts {
  return {
    owner: 1, compId: "comp-a", instance: 1, frame: 0, mode: 0, resource: 0, evaluator: 0, context: 0,
    width: 64, height: 48, background: "transparent", perspective: "", ...over,
  };
}

function value(): NestedResidentWarmValue & { released: number } {
  const holder = { released: 0, width: 64, height: 48, snapshot: {} as HTMLCanvasElement };
  const lease: ResidentLayerLease = {
    width: 64,
    height: 48,
    release() { holder.released++; },
  };
  return { lease, snapshot: holder.snapshot, get released() { return holder.released; } };
}

describe("nested resident warm cache", () => {
  it("keys on owner, comp identity, frame, epochs, size, background and perspective", () => {
    const base = nestedResidentWarmKey(parts());
    for (const over of [
      { owner: 2 }, { compId: "comp-b" }, { instance: 2 }, { frame: 1 }, { mode: 1 }, { resource: 1 },
      { evaluator: 1 }, { context: 1 }, { width: 65 }, { height: 49 }, { background: "rgba(1,2,3,1)" }, { perspective: "10px" },
    ] as Partial<NestedResidentWarmParts>[]) {
      expect(nestedResidentWarmKey(parts(over))).not.toBe(base);
    }
    expect(nestedResidentWarmKey(parts())).toBe(base);
  });

  it("pins a hit and keeps the entry alive until unpinned", () => {
    const cache = new NestedResidentWarmCache();
    const v = value();
    const stored = cache.put(parts(), v, 100);
    expect(stored).not.toBeNull();
    const hit = cache.get(parts());
    expect(hit?.lease).toBe(v.lease);
    expect(cache.stats()).toMatchObject({ entries: 1, bytes: 100, puts: 1, hits: 1, misses: 0 });
    // Same key acquired while pinned still sees the same entry.
    expect(cache.get(parts())?.lease).toBe(v.lease);
    stored!.unpin();
    hit!.unpin();
    hit!.unpin(); // idempotent
    expect(cache.stats().entries).toBe(1);
    expect(v.released).toBe(0);
  });

  it("drops superseded frames/epochs of the same comp", () => {
    const cache = new NestedResidentWarmCache();
    const old = value();
    cache.put(parts({ frame: 0 }), old, 100)!.unpin();
    const next = value();
    cache.put(parts({ frame: 1 }), next, 100)!.unpin();
    expect(old.released).toBe(1);
    expect(next.released).toBe(0);
    expect(cache.get(parts({ frame: 0 }))).toBeNull();
    expect(cache.get(parts({ frame: 1 }))?.lease).toBe(next.lease);
    expect(cache.stats().entries).toBe(1);
    expect(cache.stats().bytes).toBe(100);
  });

  it("marks a pinned superseded entry stale and drops it on unpin", () => {
    const cache = new NestedResidentWarmCache();
    const old = value();
    const token = cache.put(parts({ frame: 0 }), old, 100)!;
    const next = value();
    cache.put(parts({ frame: 1 }), next, 100)!.unpin();
    // Pinned entry is not released mid-frame, but can no longer be reused.
    expect(old.released).toBe(0);
    expect(cache.get(parts({ frame: 0 }))).toBeNull();
    token.unpin();
    expect(old.released).toBe(1);
    expect(cache.stats().entries).toBe(1);
    expect(cache.stats().bytes).toBe(100);
  });

  it("evicts least recently used unpinned entries to stay under the limit", () => {
    g.__mafterResidentWarmLimitBytes = 250;
    const cache = new NestedResidentWarmCache();
    const a = value(), b = value(), c = value();
    cache.put(parts({ compId: "a" }), a, 100)!.unpin();
    cache.put(parts({ compId: "b" }), b, 100)!.unpin();
    // Touch a so b becomes the least recently used.
    const aToken = cache.get(parts({ compId: "a" }))!;
    aToken.unpin();
    cache.put(parts({ compId: "c" }), c, 100)!.unpin();
    expect(b.released).toBe(1);
    expect(a.released).toBe(0);
    expect(c.released).toBe(0);
    expect(cache.stats()).toMatchObject({ entries: 2, bytes: 200 });
  });

  it("does not evict pinned entries and refuses to store when nothing can be dropped", () => {
    g.__mafterResidentWarmLimitBytes = 150;
    const cache = new NestedResidentWarmCache();
    const a = value();
    const pinned = cache.put(parts({ compId: "a" }), a, 100)!;
    const b = value();
    expect(cache.put(parts({ compId: "b" }), b, 100)).toBeNull();
    expect(a.released).toBe(0);
    expect(cache.stats().entries).toBe(1);
    expect(b.released).toBe(0); // caller still owns the rejected value
    pinned.unpin();
    expect(cache.put(parts({ compId: "b" }), b, 100)).not.toBeNull();
    expect(a.released).toBe(1);
  });

  it("rejects values larger than the whole limit", () => {
    g.__mafterResidentWarmLimitBytes = 50;
    const cache = new NestedResidentWarmCache();
    const v = value();
    expect(cache.put(parts(), v, 100)).toBeNull();
    expect(cache.stats().entries).toBe(0);
  });

  it("invalidates by key, owner, and inactive leases", () => {
    const cache = new NestedResidentWarmCache();
    const a = value(), b = value(), c = value();
    cache.put(parts({ owner: 1, compId: "a" }), a, 100)!.unpin();
    cache.put(parts({ owner: 2, compId: "b" }), b, 100)!.unpin();
    cache.invalidateKey(parts({ owner: 1, compId: "a" }));
    expect(a.released).toBe(1);
    expect(cache.get(parts({ owner: 1, compId: "a" }))).toBeNull();
    cache.put(parts({ owner: 1, compId: "a" }), c, 100)!.unpin();
    cache.invalidateOwner(1);
    expect(c.released).toBe(1);
    expect(b.released).toBe(0);
    const active = new Set<ResidentLayerLease>([b.lease]);
    cache.pruneInactive((lease) => active.has(lease));
    expect(cache.stats().entries).toBe(1);
    active.clear();
    cache.pruneInactive((lease) => active.has(lease));
    expect(b.released).toBe(1);
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });
});
