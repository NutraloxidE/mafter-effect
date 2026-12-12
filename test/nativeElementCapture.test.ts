import { afterEach, describe, expect, it } from "vitest";
import {
  __resetNativeCaptureProbe,
  captureElementNative,
  getNativeCaptureStats,
  hasNativeCaptureApi,
  isNativeCaptureEnabled,
  resetNativeCaptureStats,
} from "../src/runtime/nativeElementCapture";

// #78 Phase 1 — 非対応環境（node / 旧 Chromium / Electron 134 相当）では native を使わず、
// 理由付きで foreignObject へ戻すことを固定する。実機の描画 parity は bench-native-capture-parity.mjs。

const g = globalThis as { __mafterNativeCapture?: unknown };

afterEach(() => {
  delete g.__mafterNativeCapture;
  __resetNativeCaptureProbe();
  resetNativeCaptureStats();
});

describe("nativeElementCapture", () => {
  it("is enabled unless explicitly turned off", () => {
    expect(isNativeCaptureEnabled()).toBe(true);
    g.__mafterNativeCapture = false;
    expect(isNativeCaptureEnabled()).toBe(false);
    g.__mafterNativeCapture = 0;
    expect(isNativeCaptureEnabled()).toBe(true);
  });

  it("detects the API by feature, not by environment name", () => {
    expect(hasNativeCaptureApi()).toBe(false);
  });

  it("falls back with a reason when the API is missing, and counts it", async () => {
    const r = await captureElementNative({} as HTMLElement, { nw: 4, nh: 4, bg: "transparent", kind: "root" });
    expect(r).toEqual({ ok: false, reason: "unsupported-api" });
    const s = getNativeCaptureStats();
    expect(s.hits).toBe(0);
    expect(s.fallbacks["unsupported-api"]).toBe(1);
  });

  it("reports the kill switch before probing", async () => {
    g.__mafterNativeCapture = false;
    const r = await captureElementNative({} as HTMLElement, { nw: 4, nh: 4, bg: "transparent", kind: "layer" });
    expect(r).toEqual({ ok: false, reason: "disabled" });
    expect(getNativeCaptureStats().fallbacks.disabled).toBe(1);
  });

  it("returns stats snapshots that callers cannot mutate", async () => {
    await captureElementNative({} as HTMLElement, { nw: 4, nh: 4, bg: "transparent", kind: "root" });
    const s = getNativeCaptureStats();
    s.fallbacks["unsupported-api"] = 99;
    expect(getNativeCaptureStats().fallbacks["unsupported-api"]).toBe(1);
  });
});
