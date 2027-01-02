import { describe, expect, it, vi } from "vitest";
import { NestedResidentWarmCache, type NestedResidentWarmParts, type NestedResidentWarmValue } from "./nestedResidentCache";

const parts: NestedResidentWarmParts = { owner: 1, compId: "child", instance: 1, frame: 0, mode: 0, resource: 0, evaluator: 0, context: 0, width: 1, height: 1, background: "", perspective: "" };
function value() {
  const release = vi.fn();
  return { release, value: { lease: { release }, snapshot: {} } as unknown as NestedResidentWarmValue };
}

describe("warm cache pinned lease lifetime", () => {
  it("rejects same-key replacement without releasing either lease", () => {
    const cache = new NestedResidentWarmCache();
    const a = value(), b = value();
    const token = cache.put(parts, a.value, 8)!;
    expect(cache.put(parts, b.value, 8)).toBeNull();
    expect(a.release).not.toHaveBeenCalled();
    expect(b.release).not.toHaveBeenCalled();
    token.unpin();
    cache.clear();
    expect(a.release).toHaveBeenCalledTimes(1);
  });

  const invalidators: Array<[string, (cache: NestedResidentWarmCache) => void]> = [
    ["key", c => c.invalidateKey(parts)],
    ["owner", c => c.invalidateOwner(parts.owner)],
    ["inactive", c => c.pruneInactive(() => false)],
    ["clear", c => c.clear()],
  ];
  it.each(invalidators)("defers %s invalidation until final unpin", (_name, invalidate) => {
    const cache = new NestedResidentWarmCache();
    const a = value();
    const first = cache.put(parts, a.value, 8)!;
    const second = cache.get(parts)!;
    invalidate(cache);
    expect(cache.get(parts)).toBeNull();
    expect(cache.stats().bytes).toBe(8);
    first.unpin();
    first.unpin();
    expect(a.release).not.toHaveBeenCalled();
    second.unpin();
    second.unpin();
    expect(a.release).toHaveBeenCalledTimes(1);
    expect(cache.stats().bytes).toBe(0);
    expect(cache.stats().entries).toBe(0);
  });
});
