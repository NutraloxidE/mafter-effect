// D1a: WebGPU adjustment-only passes. Shared parameter compilation is in gpuFilters.ts.
import { BOX_MIN_SIGMA, MAX_FULL_RES_SIGMA, boxBlurKernel, gaussBlurKernel, linearTaps, gradientLut, type GpuFilterOp } from "./gpuFilters";

export const WEBGPU_ADJUSTMENT_FILTERS: ReadonlySet<string> = new Set([
  "tint", "posterize", "scanlines", "chromaSplit", "linearWipe", "angularWipe",
  "gradientMap", "opticsCompensation", "wave", "ripple", "blur",
]);

export const ADJUSTMENT_UNIFORM_BYTES = 64 + 1024;

/** Shared static admission: large sigma uses GL down/upscale, not this full-resolution pass. */
export function webGpuAdjustmentEffectSupported(type:string, props:Record<string,unknown>): boolean {
  if(!WEBGPU_ADJUSTMENT_FILTERS.has(type))return false;
  const sigma=props.blurriness;
  return type!=="blur" || typeof sigma!=="number" || !Number.isFinite(sigma) || sigma<=MAX_FULL_RES_SIGMA;
}

/** Four aligned vec4s, plus optional packed table. Each slot is written once per submission. */
export function webGpuAdjustmentUniform(op: GpuFilterOp): Float32Array<ArrayBuffer> | null {
  const out = new Float32Array(16);
  if (op.kind === "chroma") {
    if (op.subpixel) return null;
    const px = (v:number) => Math.floor(v+0.5);
    out.set([4, op.screen ? 1 : 0, px(op.dx), px(op.dy)]);
    out.set([px(-op.dx),px(-op.dy)],4);
    return out.every(Number.isFinite) ? out : null;
  }
  if (op.kind === "gradient") {
    const payload=new Float32Array(ADJUSTMENT_UNIFORM_BYTES/4);
    payload.set([7,op.amount]);
    const bytes=gradientLut(op.table);
    const raw=new Uint32Array(payload.buffer);
    for(let i=0;i<256;i++)raw[16+i]=bytes[4*i]! | (bytes[4*i+1]!<<8) | (bytes[4*i+2]!<<16);
    return payload;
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
    case "lens":
      out.set([8, f.uAxisPx![0]!,f.uA![0]!,f.uB![0]!]);out.set(f.uCenter!,4);out[6]=op.ints?.uTan?.[0]??0;break;
    case "wave":
      out.set([9,f.uAmplitude![0]!,f.uWavelength![0]!,f.uPhase![0]!]);out[4]=op.ints?.uVertical?.[0]??0;break;
    case "ripple":
      out.set([10,f.uRadius![0]!,f.uAmplitude![0]!,f.uFrequency![0]!]);out.set(f.uCenter!,4);break;
    default: return null;
  }
  return out.every(Number.isFinite) ? out : null;
}

/** Expand the separable blur into the same X/Y passes as the GL runner. */
export function webGpuAdjustmentPasses(op:GpuFilterOp):Float32Array<ArrayBuffer>[]|null {
  if(op.kind!=="blur"){
    const p=webGpuAdjustmentUniform(op);
    return p?[p]:null;
  }
  if(!Number.isFinite(op.sigma)||op.sigma<=0||op.sigma>MAX_FULL_RES_SIGMA)return null;
  const taps=linearTaps(op.sigma<BOX_MIN_SIGMA?gaussBlurKernel(op.sigma):boxBlurKernel(op.sigma));
  if(taps.length>256||!taps.every(Number.isFinite))return null;
  return [0,1].map(axis=>{
    const p=new Float32Array(ADJUSTMENT_UNIFORM_BYTES/4);
    p.set([11,taps.length/2,axis===0?1:0,axis===1?1:0]);p.set(taps,16);
    return p;
  });
}

export const ADJUSTMENT_FILTER_WGSL = /* wgsl */ `
struct Params { a: vec4f, b: vec4f, c: vec4f, d: vec4f, table: array<vec4u,64> };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: Params;
@group(0) @binding(2) var linearSampler: sampler;
fn tableAt(i:u32)->u32 { return u.table[i/4u][i%4u]; }
fn linearAt(p:vec2f)->vec4f {
  return textureSampleLevel(src,linearSampler,p/vec2f(textureDimensions(src)),0.0);
}
fn warped(p:vec2f)->vec4f {
  if(any(p<vec2f(0.0))||any(p>vec2f(textureDimensions(src)))){return vec4f(0.0);}
  return linearAt(p);
}
fn at(p: vec2i) -> vec4f {
  if (any(p < vec2i(0)) || any(p >= vec2i(textureDimensions(src)))) { return vec4f(0.0); }
  return textureLoad(src, p, 0);
}
fn smoothAt(p:vec2f)->vec4f {
  let i=vec2i(floor(p));let f=fract(p);
  return mix(mix(at(i),at(i+vec2i(1,0)),f.x),mix(at(i+vec2i(0,1)),at(i+vec2i(1,1)),f.x),f.y);
}
fn blurTap(p:vec2f)->vec4f {
  if(all(p>=vec2f(.5))&&all(p<=vec2f(textureDimensions(src))-.5)){return linearAt(p);}
  return smoothAt(p-.5);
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
    case 7: {
      if(s.a==0.0){return vec4f(0.0);}
      let l=i32(floor(dot(straight(s),vec3f(.213,.715,.072))*255.0+.5));
      var mapped=vec3f(0.0);
      if(l>=0&&l<256){mapped=unpack4x8unorm(tableAt(u32(l))).rgb*s.a;}
      return vec4f(mapped*u.a.y+s.rgb*(1.0-u.a.y),s.a);
    }
    case 8: {
      let p=(pos.xy-u.b.xy)/u.a.y;
      let r=length(p);
      let distance=select(atan(r*u.a.z),tan(r*u.a.z),u.b.z!=0.0)*u.a.w;
      let ratio=select(1.0,distance/r,r>1e-6);
      return warped(u.b.xy+p*ratio*u.a.y);
    }
    case 9: {
      let v=u.b.x!=0.0;
      let d=u.a.y*sin(6.283185307*select(pos.x,pos.y,v)/u.a.z+u.a.w);
      return warped(pos.xy+select(vec2f(0.0,d),vec2f(d,0.0),v));
    }
    case 10: {
      var q=pos.xy;
      let d=q-u.b.xy;let r=length(d);
      if(r>1e-6&&r<u.a.y){
        q+=d/r*u.a.z*(1.0-r/u.a.y)*sin(6.283185307*u.a.w*r/u.a.y);
      }
      return warped(q);
    }
    case 11: {
      var sum=s*bitcast<f32>(tableAt(1u));
      for(var i=1u;i<u32(u.a.y);i++){
        let offset=u.a.zw*bitcast<f32>(tableAt(2u*i));
        sum+=(blurTap(pos.xy+offset)+blurTap(pos.xy-offset))*bitcast<f32>(tableAt(2u*i+1u));
      }
      return sum;
    }
    default: { return s; }
  }
}
`;
