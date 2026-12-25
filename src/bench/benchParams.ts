export type BenchTest = "quads" | "filters" | "video" | "text";

export interface BenchParams {
  tests: BenchTest[];
  layers: number;
  frames: number;
  runs: number;
  formats: ("webm" | "mp4")[];
}

/** URL 引数を読む。範囲外や数でない値は既定値か上下限に直す（リンクの打ち間違いで固まらせない）。 */
export function readBenchParams(search: string): BenchParams {
  const q = new URLSearchParams(search);
  const int = (key: string, fallback: number, lo: number, hi: number) => {
    const v = Number(q.get(key) || fallback);
    return Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : fallback;
  };
  const tests = (q.get("tests") ?? "").split(",")
    .filter((t): t is BenchTest => t === "quads" || t === "filters" || t === "video" || t === "text");
  const formats = (q.get("formats") ?? "").split(",").filter((f): f is "webm" | "mp4" => f === "webm" || f === "mp4");
  return {
    tests: tests.length ? [...new Set(tests)] : ["quads"],
    layers: int("layers", 8, 1, 64),
    frames: int("frames", 60, 1, 120),
    runs: int("runs", 3, 1, 10),
    formats: formats.length ? [...new Set(formats)] : ["webm", "mp4"],
  };
}
