import { afterEach, describe, expect, it } from "vitest";
import { RetainedSourceCache, TextureBudget } from "../src/runtime/compositor/retainedSourceCache";

const g = globalThis as { __mafterRetainedSources?: unknown };

function setup(budget = 100) {
  const destroyed: number[] = [];
  let next = 0;
  const cache = new RetainedSourceCache<number>((r) => destroyed.push(r), budget, new TextureBudget(budget));
  const use = (key: object, format = "straight", bytes = 10) => cache.acquire(key, format, bytes, () => next++);
  return { cache, destroyed, use };
}

describe("RetainedSourceCache", () => {
  afterEach(() => { delete g.__mafterRetainedSources; });

  it("同じ canvas を 2 回目に見たとき作り、以後は再利用する", () => {
    const { cache, use } = setup();
    const c = {};
    const got = [0, 1, 2].map(() => { cache.beginFrame(); return use(c); });
    expect(got).toEqual([null, 0, 0]);
  });

  it("毎フレーム新しい canvas（動くレイヤ）では作らない", () => {
    const { cache, use } = setup();
    for (let i = 0; i < 5; i++) { cache.beginFrame(); expect(use({})).toBeNull(); }
    expect(cache.size).toBe(0);
  });

  it("使われないフレームが挟まると捨てる", () => {
    const { cache, use, destroyed } = setup();
    const c = {};
    cache.beginFrame(); use(c);
    cache.beginFrame(); use(c);
    cache.beginFrame();
    expect(destroyed).toEqual([]);
    cache.beginFrame();
    expect(destroyed).toEqual([0]);
  });

  it("予算を超える分は保持せず、空いたら保持する", () => {
    const { cache, use } = setup(15);
    const a = {}, b = {};
    cache.beginFrame(); use(a); use(b);
    cache.beginFrame(); expect([use(a), use(b)]).toEqual([0, null]);
    cache.beginFrame(); expect(use(b)).toBeNull();
    cache.beginFrame(); expect(use(b)).toBe(1);
  });

  it("転送形式が違えば共有しない", () => {
    const { cache, use } = setup();
    const c = {};
    cache.beginFrame(); use(c);
    cache.beginFrame(); expect(use(c)).toBe(0);
    expect(use(c, "premultiplied")).toBeNull();
  });

  it("kill switch で止まり、保持分も捨てる", () => {
    const { cache, use, destroyed } = setup();
    const c = {};
    cache.beginFrame(); use(c);
    cache.beginFrame(); use(c);
    g.__mafterRetainedSources = false;
    cache.beginFrame();
    expect(use(c)).toBeNull();
    expect(destroyed).toEqual([0]);
  });
});

describe("aggregate texture budget", () => {
  it("shares allowance, reserves before creating, releases once and retries", () => {
    const budget = new TextureBudget(100);
    const a = new RetainedSourceCache<number>(()=>{},100,budget);
    const b = new RetainedSourceCache<number>(()=>{},100,budget);
    const held = budget.reserve(30)!;
    expect(a.acquire({},"a",60,()=>1,true)).toBe(1);
    expect(b.acquire({},"b",11,()=>{throw Error("must not allocate")},true)).toBeNull();
    expect(budget.bytes).toBe(90);
    held();held();
    expect(b.acquire({},"b",40,()=>2,true)).toBe(2);
    expect(budget.bytes).toBe(100);
    a.clear();b.clear();expect(budget.bytes).toBe(0);
  });
  it("rolls back failed allocations and rejects invalid sizes", () => {
    const budget = new TextureBudget(100);
    const cache = new RetainedSourceCache<number>(()=>{},100,budget);
    expect(()=>cache.acquire({},"a",80,()=>{throw Error("allocation failure")},true)).toThrow();
    expect(budget.bytes).toBe(0);
    for(const n of [0,-1,NaN,Infinity,1.5,101]) expect(budget.reserve(n)).toBeNull();
  });
});
