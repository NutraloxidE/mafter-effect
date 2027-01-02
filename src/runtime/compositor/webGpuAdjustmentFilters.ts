// D1a: WebGPU adjustment-only passes. Shared parameter compilation is in gpuFilters.ts.
import type { GpuFilterOp } from "./gpuFilters";

export const WEBGPU_ADJUSTMENT_FILTERS: ReadonlySet<string> = new Set([
  "tint", "posterize", "scanlines", "chromaSplit", "linearWipe", "angularWipe",
]);

/** Four aligned vec4s, all f32. Each slot is written once per submission. */
export function webGpuAdjustmentUniform(op: GpuFilterOp): Float32Array<ArrayBuffer> | null {
  const out = new Float32Array(16);
  if (op.kind === "chroma") {
    if (op.subpixel) return null;
    const px = (v:number) => Math.floor(v+0.5);
    out.set([4, op.screen ? 1 : 0, px(op.dx), px(op.dy)]);
    out.set([px(-op.dx),px(-op.dy)],4);
    return out.every(Number.isFinite) ? out : null;
  }
  if (op.kind !== "pass" || op.scale !== 1 || op.lut) return null;
  const f = op.floats;
  switch (op.pass) {
    case "tint":
      out.set([1, f.uAmount![0]!]); out.set(f.uBlack!, 4); out.set(f.uWhite!, 8); break;
    case "posterize":
      out.set([2, f.uLevels![0]!]); break;
    case "scanlines":
      out.set([3, f.uPeriod![0]!, f.uDark![0]!, f.uGray![0]!]);
      out.set([f.uPhase![0]!, op.ints?.uVertical?.[0] ?? 0], 4); break;
    case "linearWipe":
      out.set([5, f.uFeather![0]!]); out.set(f.uLayer!, 4); out.set(f.uEdge!, 8); break;
    case "angularWipe":
      out.set([6, f.uFeather![0]!]); out.set(f.uLayer!, 4); out.set(f.uCenter!, 6); out.set(f.uSector!, 8); break;
    default: return null;
  }
  return out.every(Number.isFinite) ? out : null;
}

export const ADJUSTMENT_FILTER_WGSL = /* wgsl */ `
struct Params { a: vec4f, b: vec4f, c: vec4f, d: vec4f };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: Params;
fn at(p: vec2i) -> vec4f {
  if (any(p < vec2i(0)) || any(p >= vec2i(textureDimensions(src)))) { return vec4f(0.0); }
  return textureLoad(src, p, 0);
}
fn straight(s: vec4f) -> vec3f {
  if (s.a <= 0.0) { return vec3f(0.0); }
  return s.rgb / s.a;
}
fn inside(d: f32) -> f32 {
  if (u.a.y <= 0.0) { return clamp(d + 0.5, 0.0, 1.0); }
  return 1.0 / (1.0 + exp(-1.702 * d / u.a.y));
}
fn border(q: vec2f) -> f32 {
  if (u.a.y <= 0.0) { return 1.0; }
  return inside(q.x) * inside(u.b.x-q.x) * inside(q.y) * inside(u.b.y-q.y);
}
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let s = at(vec2i(pos.xy));
  switch i32(u.a.x) {
    case 1: {
      let cover = s.a * u.a.y;
      let mapped = clamp(u.b.rgb + dot(straight(s), vec3f(0.213, 0.715, 0.072)) * (u.c.rgb-u.b.rgb), vec3f(0.0), vec3f(1.0));
      return vec4f(mapped * cover + s.rgb * (1.0-cover), cover + s.a * (1.0-cover));
    }
    case 2: {
      let n = u.a.y;
      return vec4f(min(floor(straight(s)*n), vec3f(n-1.0))/(n-1.0)*s.a, s.a);
    }
    case 3: {
      let v = select(pos.y, pos.x, u.b.y != 0.0) + u.b.x;
      let t = v - u.a.y * floor(v/u.a.y);
      return vec4f(s.rgb * select(1.0, u.a.w, floor(t)<u.a.z), s.a);
    }
    case 4: {
      let r = at(vec2i(floor(pos.xy-u.a.zw)));
      let b = at(vec2i(floor(pos.xy-u.b.xy)));
      let a = 1.0-(1.0-r.a)*(1.0-s.a)*(1.0-b.a);
      let c = select(vec3f(r.r,s.g,b.b), vec3f(r.r+s.r-r.r*s.r,s.g,b.b+s.b-b.b*s.b), u.a.y!=0.0);
      return vec4f(c,a)*s.a;
    }
    case 5: {
      return s * inside(u.c.z-dot(pos.xy,u.c.xy)) * border(pos.xy);
    }
    case 6: {
      let d = pos.xy-u.b.zw;
      let a = vec2f(cos(u.c.x),sin(u.c.x));
      let b = vec2f(cos(u.c.x+u.c.y),sin(u.c.x+u.c.y));
      let fromA = a.x*d.y-a.y*d.x;
      let fromB = d.x*b.y-d.y*b.x;
      let hidden = select(1.0-inside(-fromA)*inside(-fromB), inside(fromA)*inside(fromB), u.c.y<=3.14159265);
      return s*(1.0-hidden)*border(pos.xy);
    }
    default: { return s; }
  }
}
`;
