import { RamPreviewController } from "../src/editor/ramPreview";
import { MemoryFs } from "../src/fs/MemoryFs";
import { describe, expect, it, vi } from "vitest";
import { buildCompFrameCacheKey, compFrameCachePrefix, parseCompFrameFromKey, parseCompFrameKeyRevision } from "../src/cache/compFrameKey";
import { MemoryCacheTier } from "../src/cache/memoryCacheTier";
import { DefaultTieredCacheStore } from "../src/cache/tieredCacheStore";
import { InMemoryDiskCacheTier } from "../src/fs/PreviewCacheDb";
import {
  loadPreviewCacheSettings,
  DEFAULT_PREVIEW_CACHE_SETTINGS,
} from "../src/editor/previewCacheSettings";
import { RealtimeDetector, shouldForceNonRealtime } from "../src/editor/realtimeDetector";
import { compRequiresPreviewBake } from "../src/editor/previewCompAnalysis";
import { registerBuiltinEffects } from "../src/runtime/builtinEffects";
import { defaultTransform, staticProp } from "../src/core/props";
import type { Project, SceneObject, TimelineComposition } from "../src/core/schema";

function makeComp(objects: SceneObject[] = []): TimelineComposition {
  return {
    id: "COMP01",
    name: "Main",
    kind: "timeline",
    width: 1920,
    height: 1080,
    fps: 30,
    duration: 10,
    objects,
  };
}

function makeRamConfig(comp: TimelineComposition) {
  const project: Project = {
    schemaVersion: 1,
    meta: { name: "Test", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    assets: [],
    compositions: [comp],
    rootComposition: comp.id,
    pluginRefs: [],
  };
  return {
    project,
    comp,
    projectRevision: 1,
    quality: "draft" as const,
    proxy: "full" as const,
    proxyScale: 1,
    workArea: { inPoint: 0, outPoint: comp.duration },
  };
}

describe("compFrameCacheKey", () => {
  it("builds deterministic keys", () => {
    const key = buildCompFrameCacheKey({
      compId: "C1",
      frame: 5,
      projectRevision: 3,
      quality: "draft",
      proxy: "full",
      width: 1920,
      height: 1080,
    });
    expect(key).toBe("comp:C1:f5:rev3:qdraft:proxyfull:w1920:h1080");
    expect(compFrameCachePrefix("C1")).toBe("comp:C1:");
    expect(parseCompFrameFromKey(key)).toBe(5);
    expect(parseCompFrameKeyRevision(key)).toBe(3);
  });

  it("parseCompFrameKeyRevision returns null for non-comp keys", () => {
    expect(parseCompFrameKeyRevision("layer:O1:f3:hashabc")).toBeNull();
    expect(parseCompFrameKeyRevision("comp:C1:f5:revX:qdraft")).toBeNull();
  });
});

describe("MemoryCacheTier", () => {
  it("tracks LRU order for eviction", () => {
    const tier = new MemoryCacheTier(10);
    const meta = { byteSize: 6, width: 1, height: 1, format: "png" as const };
    tier.put("a", new Uint8Array(6), meta);
    tier.put("b", new Uint8Array(6), meta);
    const evicted = tier.evictKey(tier.lruKeys()[0]!);
    expect(evicted?.data.byteLength).toBe(6);
    expect(tier.get("a")).toBeNull();
    expect(tier.get("b")?.byteLength).toBe(6);
  });
});

describe("DefaultTieredCacheStore", () => {
  it("spills to disk tier on memory pressure", async () => {
    const disk = new InMemoryDiskCacheTier();
    const store = new DefaultTieredCacheStore({
      maxRamBytes: 12,
      diskEnabled: true,
      disk,
    });
    const meta = { byteSize: 8, width: 2, height: 2, format: "png" as const };
    await store.put("k1", new Uint8Array(8), meta);
    await store.put("k2", new Uint8Array(8), meta);
    const v1 = await store.get("k1");
    expect(v1?.byteLength).toBe(8);
    const stats = await store.stats();
    expect(stats.entryCount).toBeGreaterThanOrEqual(2);
  });

  it("clears by prefix", async () => {
    const disk = new InMemoryDiskCacheTier();
    const store = new DefaultTieredCacheStore({
      maxRamBytes: 1024,
      diskEnabled: true,
      disk,
    });
    const meta = { byteSize: 4, width: 1, height: 1, format: "png" as const };
    await store.put("comp:A:f0", new Uint8Array(4), meta);
    await store.put("comp:B:f0", new Uint8Array(4), meta);
    await store.clear("comp:A:");
    expect(await store.get("comp:A:f0")).toBeNull();
    expect(await store.get("comp:B:f0")).not.toBeNull();
  });
});

describe("RealtimeDetector", () => {
  it("detects realtime when median render time is under budget", () => {
    const d = new RealtimeDetector();
    for (let i = 0; i < 3; i++) d.recordRenderMs(5);
    expect(d.isRealtimeCapable(30)).toBe(true);
    for (let i = 0; i < 8; i++) d.recordRenderMs(100);
    expect(d.isRealtimeCapable(30)).toBe(false);
  });
});

describe("shouldForceNonRealtime", () => {
  it("forces non-realtime when raster effects are present", () => {
    const comp = makeComp();
    expect(shouldForceNonRealtime("draft", "full", comp)).toBe(false);
    registerBuiltinEffects();
    const obj: SceneObject = {
      id: "O1",
      name: "solid",
      parent: null,
      zOrder: 1,
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      transform: defaultTransform(),
      opacity: staticProp(1),
      components: [],
      effects: [{ id: "FX1", type: "pixelSorter", enabled: true, props: {} }],
    };
    expect(shouldForceNonRealtime("draft", "full", makeComp([obj]))).toBe(true);
  });

  it("forces non-realtime for non-full proxy", () => {
    expect(shouldForceNonRealtime("draft", "half", makeComp())).toBe(true);
  });
});

describe("previewCacheSettings", () => {
  it("has sane defaults", () => {
    expect(DEFAULT_PREVIEW_CACHE_SETTINGS.enabled).toBe(false);
    expect(loadPreviewCacheSettings().maxRamMB).toBeGreaterThan(0);
  });
});

describe("comp preview bake", () => {
  it("compRequiresPreviewBake is true for pixelSorter only among builtins", () => {
    registerBuiltinEffects();

    const bakeObj: SceneObject = {
      id: "O1",
      name: "solid",
      parent: null,
      zOrder: 1,
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      transform: defaultTransform(),
      opacity: staticProp(1),
      components: [],
      effects: [{ id: "FX1", type: "pixelSorter", enabled: true, props: {} }],
    };
    const blurObj: SceneObject = {
      ...bakeObj,
      id: "O2",
      effects: [{ id: "FX2", type: "blur", enabled: true, props: { blurriness: 4 } }],
    };
    expect(compRequiresPreviewBake(makeComp([bakeObj]))).toBe(true);
    expect(compRequiresPreviewBake(makeComp([blurObj]))).toBe(false);
    expect(shouldForceNonRealtime("draft", "full", makeComp([bakeObj]))).toBe(true);
    expect(shouldForceNonRealtime("draft", "full", makeComp([blurObj]))).toBe(false);
  });
});

describe("parseCompFrameFromKey", () => {
  it("extracts frame from comp cache keys", () => {
    const key = buildCompFrameCacheKey({
      compId: "C1",
      frame: 42,
      projectRevision: 1,
      quality: "draft",
      proxy: "full",
      width: 100,
      height: 100,
    });
    expect(parseCompFrameFromKey(key)).toBe(42);
    expect(parseCompFrameFromKey("layer:O1:f0:hashabc")).toBeNull();
  });
});

describe("listKeys", () => {
  it("lists keys by prefix across tiers", async () => {
    const disk = new InMemoryDiskCacheTier();
    const store = new DefaultTieredCacheStore({
      maxRamBytes: 1024,
      diskEnabled: true,
      disk,
    });
    const meta = { byteSize: 4, width: 1, height: 1, format: "png" as const };
    await store.put("comp:A:f0:rev1", new Uint8Array(4), meta);
    await store.put("comp:A:f1:rev1", new Uint8Array(4), meta);
    await store.put("comp:B:f0:rev1", new Uint8Array(4), meta);
    const keys = await store.listKeys("comp:A:");
    expect(keys.sort()).toEqual(["comp:A:f0:rev1", "comp:A:f1:rev1"]);
  });
});

describe("layerFrameCacheKey", () => {
  it("builds deterministic layer keys", async () => {
    const { buildLayerFrameCacheKey, layerFrameCachePrefix } = await import("../src/cache/layerFrameKey");
    expect(buildLayerFrameCacheKey({ objectId: "O1", frame: 3, propsHash: "abc" }))
      .toBe("layer:O1:f3:hashabc");
    expect(layerFrameCachePrefix("O1")).toBe("layer:O1:");
  });
});

describe("shouldPreferCacheDisplay", () => {
  it("returns false when controller has no config", () => {
    const store = new DefaultTieredCacheStore({ maxRamBytes: 1024, diskEnabled: true, disk: new InMemoryDiskCacheTier() });
    const ctrl = new RamPreviewController(store, new MemoryFs(), { enabled: true, maxRamMB: 256, enableDiskCache: true });
    expect(ctrl.shouldPreferCacheDisplay()).toBe(false);
    expect(ctrl.shouldUseCacheForPlayback()).toBe(false);
  });
});

describe("RamPreviewController enabled toggle", () => {
  it("skips cache when disabled", () => {
    registerBuiltinEffects();
    const obj: SceneObject = {
      id: "O1",
      name: "solid",
      parent: null,
      zOrder: 1,
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      transform: defaultTransform(),
      opacity: staticProp(1),
      components: [],
      effects: [{ id: "FX1", type: "pixelSorter", enabled: true, props: {} }],
    };
    const comp = makeComp([obj]);
    const store = new DefaultTieredCacheStore({ maxRamBytes: 1024, diskEnabled: false, disk: new InMemoryDiskCacheTier() });
    const settings = { enabled: false, maxRamMB: 256, enableDiskCache: false };
    const ctrl = new RamPreviewController(store, new MemoryFs(), settings);
    ctrl.updateConfig(makeRamConfig(comp));
    expect(ctrl.shouldPreferCacheDisplay()).toBe(false);
    expect(ctrl.getDisplayStatus(false)).toEqual({ kind: "off" });
    ctrl.cacheScrubbedFrame(0);
    ctrl.startBackgroundBuildIfNeeded();
    expect(ctrl.getDisplayStatus(false)).toEqual({ kind: "off" });
  });

  it("aborts background build when disabled via updateSettings", () => {
    registerBuiltinEffects();
    const obj: SceneObject = {
      id: "O1",
      name: "solid",
      parent: null,
      zOrder: 1,
      enabled: true,
      inPoint: 0,
      outPoint: 10,
      transform: defaultTransform(),
      opacity: staticProp(1),
      components: [],
      effects: [{ id: "FX1", type: "pixelSorter", enabled: true, props: {} }],
    };
    const comp = makeComp([obj]);
    const store = new DefaultTieredCacheStore({ maxRamBytes: 1024, diskEnabled: false, disk: new InMemoryDiskCacheTier() });
    const settings = { enabled: true, maxRamMB: 256, enableDiskCache: false };
    const ctrl = new RamPreviewController(store, new MemoryFs(), settings);
    ctrl.updateConfig(makeRamConfig(comp));
    ctrl.startBackgroundBuildIfNeeded();
    expect(ctrl.getDisplayStatus(false).kind).toBe("building");
    ctrl.updateSettings({ ...settings, enabled: false });
    expect(ctrl.getDisplayStatus(false)).toEqual({ kind: "off" });
  });
});

describe("RamPreviewController comp switch and revision purge", () => {
  const cacheKeyParams = {
    quality: "draft" as const,
    proxy: "full" as const,
    width: 1920,
    height: 1080,
  };
  const meta = { byteSize: 4, width: 1, height: 1, format: "png" as const };

  function makeTwoCompProject() {
    const compA = makeComp();
    compA.id = "COMPA";
    const compB = makeComp();
    compB.id = "COMPB";
    const project: Project = {
      schemaVersion: 1,
      meta: { name: "Test", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      assets: [],
      compositions: [compA, compB],
      rootComposition: compA.id,
      pluginRefs: [],
    };
    return { compA, compB, project };
  }

  it("preserves cache for previous comp when switching comps", async () => {
    const { compA, compB, project } = makeTwoCompProject();
    const store = new DefaultTieredCacheStore({
      maxRamBytes: 1024,
      diskEnabled: false,
      disk: new InMemoryDiskCacheTier(),
    });
    const ctrl = new RamPreviewController(store, new MemoryFs(), {
      enabled: true,
      maxRamMB: 256,
      enableDiskCache: false,
    });
    const keyA = buildCompFrameCacheKey({
      compId: compA.id,
      frame: 0,
      projectRevision: 1,
      ...cacheKeyParams,
    });
    await store.put(keyA, new Uint8Array(4), meta);

    const base = {
      project,
      projectRevision: 1,
      quality: "draft" as const,
      proxy: "full" as const,
      proxyScale: 1,
      workArea: { inPoint: 0, outPoint: compA.duration },
    };
    ctrl.updateConfig({ ...base, comp: compA });
    ctrl.updateConfig({ ...base, comp: compB });
    ctrl.updateConfig({ ...base, comp: compA });

    expect(await store.get(keyA)).not.toBeNull();
  });

  it("purges only stale revision entries on projectRevision change", async () => {
    const comp = makeComp();
    const store = new DefaultTieredCacheStore({
      maxRamBytes: 1024,
      diskEnabled: false,
      disk: new InMemoryDiskCacheTier(),
    });
    const ctrl = new RamPreviewController(store, new MemoryFs(), {
      enabled: true,
      maxRamMB: 256,
      enableDiskCache: false,
    });
    const keyRev1 = buildCompFrameCacheKey({
      compId: comp.id,
      frame: 0,
      projectRevision: 1,
      ...cacheKeyParams,
    });
    const keyRev2 = buildCompFrameCacheKey({
      compId: comp.id,
      frame: 1,
      projectRevision: 2,
      ...cacheKeyParams,
    });
    await store.put(keyRev1, new Uint8Array(4), meta);
    await store.put(keyRev2, new Uint8Array(4), meta);

    const cfg1 = makeRamConfig(comp);
    ctrl.updateConfig(cfg1);
    ctrl.updateConfig({ ...cfg1, projectRevision: 2 });
    await vi.waitFor(async () => {
      expect(await store.get(keyRev1)).toBeNull();
    });

    expect(await store.get(keyRev2)).not.toBeNull();
  });
});

describe("workAreaStorage", () => {
  it("defaults to full comp duration", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
      clear: () => { storage.clear(); },
    });
    const { loadWorkArea, saveWorkArea } = await import("../src/editor/workAreaStorage");
    saveWorkArea("WA1", { inPoint: 5, outPoint: 20 });
    expect(loadWorkArea("WA1", 30)).toEqual({ inPoint: 5, outPoint: 20 });
    expect(loadWorkArea("NEW", 100)).toEqual({ inPoint: 0, outPoint: 100 });
    vi.unstubAllGlobals();
  });
});
