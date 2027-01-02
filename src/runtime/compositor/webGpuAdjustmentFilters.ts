// D1a: WebGPU adjustment-only passes. Shared parameter compilation is in gpuFilters.ts.
import { MOSAIC_TILE_MIN_DIM, MOSAIC_TILE_MAX_DIM } from "../effectSvg";
import { BOX_MIN_SIGMA, MAX_FULL_RES_SIGMA, boxBlurKernel, gaussBlurKernel, linearTaps, gradientLut, downscaledBlur, type GpuFilterOp } from "./gpuFilters";

export const WEBGPU_ADJUSTMENT_FILTERS: ReadonlySet<string> = new Set([
  "tint", "posterize", "scanlines", "chromaSplit", "linearWipe", "angularWipe",
  "gradientMap", "opticsCompensation", "wave", "ripple", "blur",
  "noiseGrain", "turbulentDisplace", "fastTurbulentDisplace", "fastWave", "fastRipple",
  "ditherDissolve", "mosaicLite", "glitchSlice", "pixelStretch", "pixelSortLite", "hyperGlow",
]);

export const ADJUSTMENT_UNIFORM_BYTES = 64 + 10240;

/** UI ranges bound reduction work. Out-of-range imports retain the GL route. */
export function webGpuAdjustmentEffectSupported(type:string, props:Record<string,unknown>): boolean {
  if(!WEBGPU_ADJUSTMENT_FILTERS.has(type))return false;
  const limit=type==="blur"?500:type==="hyperGlow"?200:undefined;
  const size=type==="blur"?props.blurriness:props.radius;
  return limit===undefined || typeof size!=="number" || !Number.isFinite(size) || size<=limit;
}

/** Pack byte LUTs without float conversion (WGSL reads bytes in little-endian word order). */
function bytePayload(header:readonly number[],bytes:Uint8Array):Float32Array<ArrayBuffer>|null {
  if(!bytes.length||bytes.length>ADJUSTMENT_UNIFORM_BYTES-64||!header.every(Number.isFinite))return null;
  const out=new Float32Array(16+Math.ceil(bytes.length/4));out.set(header);
  const raw=new Uint32Array(out.buffer);
  for(let i=0;i<bytes.length;i++)raw[16+(i>>2)]!|=bytes[i]!<<((i&3)*8);
  return out;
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
    const payload=new Float32Array(16+256);
    payload.set([7,op.amount]);
    const bytes=gradientLut(op.table);
    const raw=new Uint32Array(payload.buffer);
    for(let i=0;i<256;i++)raw[16+i]=bytes[4*i]! | (bytes[4*i+1]!<<8) | (bytes[4*i+2]!<<16);
    return payload;
  }
  if(op.kind==="mosaic"){
    out.set([15,op.block,Math.min(MOSAIC_TILE_MAX_DIM,Math.max(MOSAIC_TILE_MIN_DIM,op.block))]);return out;
  }
  if(op.kind==="displace"){
    if(op.scale!==1)return null;
    return bytePayload([16,op.map.scale,op.codeAxis==="x"?1:0,op.moveAxis==="x"?1:0,op.shift,op.map.codes.length],op.map.codes);
  }
  if (op.kind !== "pass" || op.scale !== 1) return null;
  if(op.lut){
    const data=op.lut.data(),f=op.floats,i=op.ints;
    if((op.pass==="grain"||op.pass==="turbulence")&&data instanceof Float32Array&&op.lut.w===256&&op.lut.h===5&&data.length===2560){
      const payload=new Float32Array(ADJUSTMENT_UNIFORM_BYTES/4);
      payload.set([op.pass==="grain"?12:13,i?.uOctaves?.[0]??0,f.uFreq![0]!,f.uFreq![1]!]);
      payload.set(i?.uStitch??[0,0],4);
      if(op.pass==="grain"){payload[6]=f.uAmount![0]!;payload[7]=i?.uMono?.[0]??0;}
      else {payload[6]=f.uScale![0]!;payload.set(f.uBias!,8);payload.set(f.uOffset!,10);}
      payload.set(data,16);return payload.every(Number.isFinite)?payload:null;
    }
    if(op.pass==="dither"&&data instanceof Uint8Array&&data.length===op.lut.w*op.lut.h)
      return bytePayload([14,op.lut.w,op.lut.h],data);
    if(op.pass==="strips"&&data instanceof Uint8Array&&data.length===op.lut.w)
      return bytePayload([17,f.uAngle![0]!,f.uWidth![0]!,f.uScale![0]!,...f.uLayer!,...f.uGate!,data.length],data);
    return null;
  }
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
    const p=new Float32Array(16+taps.length);
    p.set([11,taps.length/2,axis===0?1:0,axis===1?1:0]);p.set(taps,16);
    return p;
  });
}

type AdjustmentSurface = "input"|"output"|"full0"|"full1"|"small0"|"small1";
export interface ComplexAdjustmentPass {
  src:AdjustmentSurface; dst:AdjustmentSurface; aux?:AdjustmentSurface;
  uniform:Float32Array<ArrayBuffer>;
}
export interface ComplexAdjustmentPlan {
  passes:ComplexAdjustmentPass[];
  sizes:Partial<Record<AdjustmentSurface,readonly [number,number]>>;
}
const header=(values:readonly number[])=>{const u=new Float32Array(16);u.set(values);return u;};

/** Route only complex ops here. The input accumulator remains immutable for glow. */
export function webGpuComplexAdjustmentPlan(op:GpuFilterOp,w:number,h:number):ComplexAdjustmentPlan|null {
  if(op.kind!=="glow"&&(op.kind!=="blur"||op.sigma<=MAX_FULL_RES_SIGMA))return null;
  if(!Number.isFinite(op.sigma)||op.sigma<=0||op.sigma>(op.kind==="glow"?200:500))return null;
  const passes:ComplexAdjustmentPass[]=[];
  const sizes:ComplexAdjustmentPlan["sizes"]={};
  const glow=op.kind==="glow";
  const source=glow?"full0":"input";
  const result=glow?"full1":"output";
  if(glow){
    sizes.full0=[w,h];sizes.full1=[w,h];
    passes.push({src:"input",dst:"full0",uniform:header([20,op.slope,op.intercept])});
  }
  if(op.sigma<=MAX_FULL_RES_SIGMA){
    const u=webGpuAdjustmentPasses({kind:"blur",sigma:op.sigma});
    if(!u)return null;
    // Bright is full0; use full1 then full0 to preserve original accumulator.
    passes.push({src:"full0",dst:"full1",uniform:u[0]!},{src:"full1",dst:"full0",uniform:u[1]!});
  } else {
    const small=downscaledBlur(op.sigma),pad=boxBlurKernel(small.sigma).length;
    const taps=linearTaps(boxBlurKernel(small.sigma));
    if(taps.length>256||!taps.every(Number.isFinite))return null;
    const dims=[Math.ceil(w/small.factor)+2*pad,Math.ceil(h/small.factor)+2*pad] as const;
    sizes.small0=dims;sizes.small1=dims;
    const axis=(x:number,y:number)=>{
      const u=new Float32Array(16+taps.length);u.set([11,taps.length/2,x,y]);u.set(taps,16);return u;
    };
    passes.push({src:source,dst:"small0",uniform:header([18,small.factor,pad])},
      {src:"small0",dst:"small1",uniform:axis(1,0)},{src:"small1",dst:"small0",uniform:axis(0,1)},
      {src:"small0",dst:result,uniform:header([19,small.factor,pad])});
  }
  if(glow)passes.push({src:"input",dst:"output",aux:op.sigma<=MAX_FULL_RES_SIGMA?"full0":"full1",
    uniform:header([21,op.intensity,0,0,op.tint.r,op.tint.g,op.tint.b])});
  return passes.every(p=>p.src!==p.dst&&p.aux!==p.dst&&p.uniform.slice(0,16).every(Number.isFinite))?{passes,sizes}:null;
}

export const ADJUSTMENT_FILTER_WGSL = /* wgsl */ `
struct Params { a: vec4f, b: vec4f, c: vec4f, d: vec4f, table: array<vec4u,640> };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<uniform> u: Params;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var auxTexture: texture_2d<f32>;
fn tableAt(i:u32)->u32 { return u.table[i/4u][i%4u]; }
fn byteAt(i:u32)->f32 {return f32((tableAt(i/4u)>>((i%4u)*8u))&255u)/255.0;}
fn noisePerm(i:i32)->i32 {return i32(bitcast<f32>(tableAt(2048u+2u*u32(i&255))));}
fn gradientDot(i:i32,row:u32,v:vec2f)->f32{
  let j=2u*(256u*row+u32(i&255));
  return dot(vec2f(bitcast<f32>(tableAt(j)),bitcast<f32>(tableAt(j+1u))),v);
}
fn fractalNoise(p:vec2f)->vec3f{
  var sum=vec3f(0.0);var v=p*u.a.zw;var stitch=vec2i(u.b.xy);var amp=1.0;
  for(var i=0;i<i32(u.a.y);i++){
    let cell=floor(v);let r0=v-cell;let r1=r0-1.0;
    var b0=vec2i(cell);var b1=b0+1;
    if(stitch.x>0){if(b0.x>=stitch.x){b0.x-=stitch.x;}if(b1.x>=stitch.x){b1.x-=stitch.x;}}
    if(stitch.y>0){if(b0.y>=stitch.y){b0.y-=stitch.y;}if(b1.y>=stitch.y){b1.y-=stitch.y;}}
    let l0=noisePerm(b0.x);let l1=noisePerm(b1.x);
    let b00=noisePerm(l0+b0.y);let b10=noisePerm(l1+b0.y);let b01=noisePerm(l0+b1.y);let b11=noisePerm(l1+b1.y);
    let s=r0*r0*(3.0-2.0*r0);
    for(var c=0u;c<3u;c++){
      let a=mix(gradientDot(b00,c,r0),gradientDot(b10,c,vec2f(r1.x,r0.y)),s.x);
      let b=mix(gradientDot(b01,c,vec2f(r0.x,r1.y)),gradientDot(b11,c,r1),s.x);
      sum[c]+=mix(a,b,s.y)*amp;
    }
    v*=2.0;stitch*=2;amp*=.5;
  }
  return clamp((sum+1.0)*.5,vec3f(0.0),vec3f(1.0));
}
fn mosaicChannel(v:f32)->f32{
  let hi=(1.0-.5/u.a.y)*255.0;let lo=(.5/u.a.y)*255.0;
  let t=clamp(v,0.0,u.a.z-1.0);let i=floor(t);
  let a=floor(hi+(lo-hi)*(i/u.a.z)+.5);
  let b=floor(hi+(lo-hi)*(min(i+1.0,u.a.z-1.0)/u.a.z)+.5);
  return floor(mix(a,b,t-i)+.5)/255.0;
}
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
    case 12: {
      var n=fractalNoise(pos.xy);
      if(u.b.w!=0.0){n=vec3f(.33*(n.r+n.g+n.b));}
      let g=clamp(s+u.b.z*vec4f(n,1.0)-.5*u.b.z,vec4f(0.0),vec4f(1.0));
      return vec4f(min(g.rgb,vec3f(g.a)),g.a)*s.a;
    }
    case 13: {
      let n=clamp(fractalNoise(pos.xy-u.c.zw).rg+u.c.xy,vec2f(0.0),vec2f(1.0));
      return warped(pos.xy+u.b.z*(n-.5));
    }
    case 14: {
      let q=vec2u(pos.xy)%vec2u(u.a.yz);
      return s*byteAt(q.y*u32(u.a.y)+q.x);
    }
    case 15: {
      let q=pos.xy-.5;let k=(q-u.a.y*floor(q/u.a.y)+.5)*u.a.z/u.a.y-.5;
      return at(vec2i(floor(pos.xy+u.a.y*(vec2f(mosaicChannel(k.x),mosaicChannel(k.y))-.5))));
    }
    case 16: {
      let p=pos.xy-u.b.x;
      if(any(p<vec2f(0.0))||any(p>vec2f(textureDimensions(src)))){return vec4f(0.0);}
      let code=min(u32(select(p.y,p.x,u.a.z!=0.0)),u32(u.b.y)-1u);
      let moved=u.a.y*(byteAt(code)-.5);let neutral=u.a.y*(128.0/255.0-.5);
      return at(vec2i(floor(p+select(vec2f(neutral,moved),vec2f(moved,neutral),u.a.w!=0.0))));
    }
    case 17: {
      let d=pos.xy-u.b.xy*.5;let c=cos(u.a.y);let n=sin(u.a.y);
      let local=vec2f(c*d.x+n*d.y,-n*d.x+c*d.y)+u.b.xy*.5;
      let strip=i32(floor(local.x/u.a.z));
      var moved=0.0;
      if(strip>=0&&strip<i32(u.c.x)&&local.y>=0.0&&local.y<=u.b.y){moved=u.a.w*(byteAt(u32(strip))-.5);}
      let gate=clamp(dot(straight(s),vec3f(.2125,.7154,.0721))*u.b.z+u.b.w,0.0,1.0);
      let streak=warped(pos.xy+vec2f(0.0,moved))*gate;
      return streak+s*(1.0-gate)*(1.0-streak.a);
    }
    case 18: {
      let factor=i32(u.a.y);
      let base=(vec2i(pos.xy)-i32(u.a.z))*factor;
      var sum=vec4f(0.0);
      for(var y=0;y<factor;y++){for(var x=0;x<factor;x++){sum+=at(base+vec2i(x,y));}}
      return sum/f32(factor*factor);
    }
    case 19: {return smoothAt(pos.xy/u.a.y+u.a.z-.5);}
    case 20: {return vec4f(clamp(straight(s)*u.a.y+u.a.z,vec3f(0.0),vec3f(1.0))*s.a,s.a);}
    case 21: {
      var g=textureLoad(auxTexture,vec2i(pos.xy),0);
      g=vec4f(min(g.rgb*u.a.y,vec3f(g.a))*u.b.rgb,g.a);
      return s+g-s*g;
    }
    default: { return s; }
  }
}
`;
