import { describe, expect, it } from "vitest";
import { RasterRequest } from "../src/runtime/rasterRequest";

describe("raster request generation", () => {
  it("rejects A→B→A even when the old key matches", () => {
    const r = new RasterRequest();
    const a = r.begin("A");
    const b = r.begin("B");
    const a2 = r.begin("A");
    expect(r.isCurrent("A", a)).toBe(false);
    expect(r.isCurrent("B", b)).toBe(false);
    expect(r.isCurrent("A", a2)).toBe(true);
  });
  it("invalidates disabled requests and permits a new generation", () => {
    const r = new RasterRequest();
    const a = r.begin("A");
    r.invalidate();
    expect(r.isCurrent("A", a)).toBe(false);
    const a2 = r.begin("A");
    expect(a2).toBeGreaterThan(a);
    expect(r.isCurrent("A", a2)).toBe(true);
  });
  it("late rejected jobs cannot clear current result", async () => {
    const r = new RasterRequest();
    const a = r.begin("A");
    let reject!: (reason: Error) => void;
    const pending = new Promise((_, fail) => { reject = fail; });
    let cleared = false;
    const old = pending.catch(() => { if (r.isCurrent("A", a)) cleared = true; });
    const next = r.begin("A");
    reject(new Error("old capture"));
    await old;
    expect(cleared).toBe(false);
    expect(r.isCurrent("A", next)).toBe(true);
  });
});
