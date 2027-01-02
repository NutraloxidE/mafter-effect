import { PIXEL_SORT_METRICS, pixelSortMetric, type PixelSortParams } from "../pixelSort";

/** Two u32 arrays per line; never split a run at a workgroup boundary. */
export function pixelSortCapacity(storage: number): number {
  return storage >= 32768 ? 4096 : storage >= 16384 ? 2048 : 0;
}

export function pixelSortUniform(p: PixelSortParams, length: number): Uint32Array<ArrayBuffer> {
  const u = new Uint32Array(8);
  u.set([length, 2 ** Math.ceil(Math.log2(length)), Number(p.direction === "vertical"),
    PIXEL_SORT_METRICS.indexOf(p.sortKey), PIXEL_SORT_METRICS.indexOf(p.maskMetric), Number(p.reverse)]);
  new Float32Array(u.buffer)[6] = p.thresholdLow;
  new Float32Array(u.buffer)[7] = p.thresholdHigh;
  // mix is in a second aligned vec4.
  const out = new Uint32Array(12);
  out.set(u);
  new Float32Array(out.buffer)[8] = p.mix;
  return out;
}

/** CPU double round-off at exact rational halves. Generate only the rare luma ties. */
function lumaHalfExceptions(): string {
  const exceptions: number[] = [];
  for (const n of [425000, 1275000, 2125000]) {
    for (let r=0;r<256;r++) for(let g=0;g<256;g++){
      const b=(n-2126*r-7152*g)/722;
      if (b<0||b>255||!Number.isInteger(b)) continue;
      if(Math.round(1023*pixelSortMetric(r,g,b,"luma"))<Math.round(n*1023/2550000))
        exceptions.push(r*65536+g*256+b);
    }
  }
  return exceptions.map(n=>`packed == ${n}u`).join(" || ") || "false";
}

/** Reduced hue ratios whose JS f64 sector arithmetic rounds below a 10-bit half. */
const hueHalfExceptions = [
  [0,11,3],[1,11,-9],[1,11,1],[1,11,3],[2,11,3],[2,11,5],
  [0,31,1],[0,31,17],[1,31,-29],[1,31,-27],[1,31,3],[1,31,5],[1,31,7],
  [2,31,5],[2,31,7],[2,31,9],[2,31,11],[2,31,13],
];

export function pixelSortShader(capacity: number, alpha=false): string {
  if(capacity!==2048&&capacity!==4096) throw new Error("PixelSorter storage capacity unsupported");
  return /* wgsl */`
struct Params { length:u32, padded:u32, vertical:u32, sortKey:u32, maskKey:u32, reverse:u32, low:f32, high:f32, mixAmount:f32, pad0:u32, pad1:u32, pad2:u32 };
@group(0) @binding(0) var src:texture_2d<f32>;
@group(0) @binding(1) var dst:texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(2) var<uniform> p:Params;
${alpha?"@group(0) @binding(3) var straightLut:texture_2d<f32>;":""}
var<workgroup> segments:array<u32,${capacity}>;
var<workgroup> tokens:array<u32,${capacity}>;
struct Metric { n:u32, d:u32, correction:u32 };
fn metric(c:vec3u, kind:u32)->Metric {
  if(kind==0u){
    let packed=c.r*65536u+c.g*256u+c.b;
    return Metric(2126u*c.r+7152u*c.g+722u*c.b,2550000u,select(0u,1u,${lumaHalfExceptions()}));
  }
  if(kind>=3u){return Metric(c[kind-3u],255u,0u);}
  let hi=max(max(c.r,c.g),c.b);
  let delta=hi-min(min(c.r,c.g),c.b);
  if(delta==0u){return Metric(0u,1u,0u);}
  if(kind==2u){return Metric(delta,hi,0u);}
  var s=0;var diff=i32(c.g)-i32(c.b);
  if(hi!=c.r){
    if(hi==c.g){s=1;diff=i32(c.b)-i32(c.r);}
    else{s=2;diff=i32(c.r)-i32(c.g);}
  }
  let d=i32(delta);
  var n=2*s*d+diff;
  if(n<0){n+=6*d;}
  let fix=${hueHalfExceptions.map(([s,d,n])=>`(s==${s} && diff*${d}==${n}*i32(delta))`).join(" || ")};
  return Metric(u32(n),6u*delta,select(0u,1u,fix));
}
fn key(m:Metric)->u32 {
  let v=m.n*1023u;
  return v/m.d+select(0u,1u,2u*(v%m.d)>=m.d)-m.correction;
}
fn pos(line:u32,i:u32)->vec2i {
  return vec2i(select(vec2u(i,line),vec2u(line,i),p.vertical!=0u));
}
fn rgb(line:u32,i:u32)->vec3u{
  ${alpha?`let bytes=vec4u(round(textureLoad(src,pos(line,i),0)*255.0));
  let a=i32(bytes.a);
  return vec3u(round(vec3f(
    textureLoad(straightLut,vec2i(i32(bytes.r),a),0).r,
    textureLoad(straightLut,vec2i(i32(bytes.g),a),0).r,
    textureLoad(straightLut,vec2i(i32(bytes.b),a),0).r)*255.0));`:"return vec3u(round(textureLoad(src,pos(line,i),0).rgb*255.0));"}
}
@compute @workgroup_size(128)
fn main(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){
  let line=group.x;
  for(var i=lane;i<p.padded;i+=128u){
    var outside=true;
    var token=0xffffffffu;
    if(i<p.length){
      let c=rgb(line,i);
      let m=metric(c,p.maskKey);
      let f=f32(m.n)/f32(m.d);
      outside=f<p.low||f>p.high;
      if(outside){token=0x80000000u|i;}
      else{
        let k=key(metric(c,p.sortKey));
        token=select(k,1023u-k,p.reverse!=0u)*p.length+i;
      }
    }
    segments[i]=select(0u,i+1u,outside);
    tokens[i]=token;
  }
  workgroupBarrier();
  // Blelloch exclusive prefix maximum over mask gaps.
  for(var stride=1u;stride<p.padded;stride*=2u){
    for(var pair=lane;pair<p.padded/(2u*stride);pair+=128u){
      let b=(pair+1u)*2u*stride-1u;
      segments[b]=max(segments[b],segments[b-stride]);
    }
    workgroupBarrier();
  }
  if(lane==0u){segments[p.padded-1u]=0u;}
  workgroupBarrier();
  for(var stride=p.padded/2u;stride>0u;stride/=2u){
    for(var pair=lane;pair<p.padded/(2u*stride);pair+=128u){
      let b=(pair+1u)*2u*stride-1u;
      let a=b-stride;
      let t=segments[a];
      segments[a]=segments[b];
      segments[b]=max(t,segments[b]);
    }
    workgroupBarrier();
  }
  for(var i=lane;i<p.padded;i+=128u){
    if(i>=p.length){segments[i]=0xffffffffu;}
    else if((tokens[i]&0x80000000u)!=0u){segments[i]=2u*i+1u;tokens[i]=i;}
    else{segments[i]*=2u;}
  }
  workgroupBarrier();
  // Stable lexicographic (segment,key/index) bitonic network. Each pair has one writer.
  for(var k=2u;k<=p.padded;k*=2u){
    for(var j=k/2u;j>0u;j/=2u){
      for(var i=lane;i<p.padded;i+=128u){
        let other=i^j;
        if(other>i){
          let a=segments[i];let b=segments[other];
          let x=tokens[i];let y=tokens[other];
          let greater=a>b||(a==b&&x>y);
          if(greater==((i&k)==0u)){
            segments[i]=b;segments[other]=a;tokens[i]=y;tokens[other]=x;
          }
        }
      }
      workgroupBarrier();
    }
  }
  for(var i=lane;i<p.length;i+=128u){
    let sourceIndex=tokens[i]%p.length;
    let col=vec3f(rgb(line,sourceIndex));
    let orig=vec3f(rgb(line,i));
    let mixed=floor(orig*(1.0-p.mixAmount)+col*p.mixAmount+0.5);
    ${alpha?`let a=u32(round(textureLoad(src,pos(line,i),0).a*255.0));
    let pm=(vec3u(mixed)*a+vec3u(127u))/vec3u(255u);
    textureStore(dst,pos(line,i),vec4f(vec3f(pm),f32(a))/255.0);`:"textureStore(dst,pos(line,i),vec4f(mixed/255.0,1.0));"}
  }
}
`;
}
