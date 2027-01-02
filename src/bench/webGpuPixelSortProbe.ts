import { applyTrackMatte } from "../runtime/trackMatteApply";
import { TRACK_MATTE_MODES } from "../core/schema";
import * as wg from "../runtime/compositor/WebGpuCompositor";
import { PIXEL_SORT_METRICS, processPixelSort, pixelSortMetric, type PixelSortParams } from "../runtime/pixelSort";
import type { ExportChain } from "../runtime/exportComposite";

const defaults:PixelSortParams={direction:"horizontal",sortKey:"luma",maskMetric:"luma",thresholdLow:0,thresholdHigh:1,reverse:false,mix:1};
const chain=(p:PixelSortParams):ExportChain=>({
  preFilterStr:"",preSvgFilters:[],preFilterEffects:[],postFilterStr:"",postSvgFilters:[],postFilterEffects:[],
  rasterChain:[{effect:{type:"pixelSorter",enabled:true,props:{...p}},def:{} as ExportChain["rasterChain"][number]["def"]}],
  region:{fxLayerW:0,fxLayerH:0,fxUseBackdropDisplace:false,fxMaxDisplaceScale:0},frame:0,
});
function input(w:number,h:number,alpha=false,initialSeed=39){
  const src=document.createElement("canvas");src.width=w;src.height=h;
  const ctx=src.getContext("2d")!, img=ctx.createImageData(w,h);
  let seed=initialSeed;
  const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
  for(let i=0;i<img.data.length;i+=4){img.data.set([next(),next(),next(),alpha?next():255],i);}
  // Deliberate equal red keys with distinct RGB; exact threshold endpoints; primary hues.
  const special=[[128,26,212],[128,255,7],[0,0,0],[128,60,25],[255,0,0],[0,255,0],[0,0,255],[255,255,255],[31,1,0],[11,3,0]];
  for(let i=0;i<Math.min(w*h,special.length);i++)img.data.set([...special[i]!,255],4*i);
  ctx.putImageData(img,0,0);
  return {src,buffer:{data:alpha?ctx.getImageData(0,0,w,h).data:img.data,width:w,height:h}};
}
function compare(a:Uint8ClampedArray,b:Uint8ClampedArray){
  let max=0,different=0;
  for(let i=0;i<a.length;i++){const d=Math.abs(a[i]!-b[i]!);max=Math.max(max,d);if(d)different++;}
  return {max,different};
}
function comparePremult(a:Uint8ClampedArray,b:Uint8ClampedArray){
  let max=0,alphaMax=0;
  for(let i=0;i<a.length;i+=4){
    const x=a[i+3]!,y=b[i+3]!;
    alphaMax=Math.max(alphaMax,Math.abs(x-y));
    for(let c=0;c<3;c++)max=Math.max(max,Math.abs(Math.round(a[i+c]!*x/255)-Math.round(b[i+c]!*y/255)));
  }
  return {max,alphaMax};
}
function quantized(data:Uint8ClampedArray,w:number,h:number) {
  const c=document.createElement("canvas");c.width=w;c.height=h;
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(data),w,h),0,0);
  return read(c);
}
function read(c:HTMLCanvasElement){
  const copy=document.createElement("canvas");copy.width=c.width;copy.height=c.height;
  const ctx=copy.getContext("2d")!;ctx.drawImage(c,0,0);return ctx.getImageData(0,0,c.width,c.height).data;
}
export async function runWebGpuPixelSortProbe(){
  const g=globalThis as typeof globalThis&{__mafterWebGpuOutput?:"readback"|"canvas"};
  wg.__disposeWebGpuCompositor();g.__mafterWebGpuOutput="readback";
  if(!await wg.ensureWebGpuCompositor())return {status:"UNSUPPORTED",cases:[]};
  const adapter=await navigator.gpu.requestAdapter();
  const limit=adapter&&adapter.limits.maxComputeWorkgroupStorageSize>=32768?4096:2048;
  const tests: {name:string;w:number;h:number;p:PixelSortParams;alpha?:boolean}[]=[
    ...PIXEL_SORT_METRICS.flatMap((metric,i)=>["horizontal","vertical"].map(direction=>({
      name:metric+"-"+direction,w:113,h:79,p:{...defaults,sortKey:metric,maskMetric:PIXEL_SORT_METRICS[(i+2)%6]!,direction:direction as PixelSortParams["direction"],thresholdLow:.1,thresholdHigh:.85,reverse:direction==="vertical"}
    }))),
    ...PIXEL_SORT_METRICS.map(metric=>({name:"full-"+metric,w:257,h:29,p:{...defaults,sortKey:metric}})),
    {name:"exact-mask-ties",w:113,h:9,p:{...defaults,sortKey:"red" as const,maskMetric:"red" as const,thresholdLow:128/255,thresholdHigh:128/255}},
    {name:"exact-luma-boundary",w:113,h:9,p:{...defaults,thresholdLow:pixelSortMetric(128,26,212,"luma"),thresholdHigh:1}},
    {name:"mix",w:113,h:79,p:{...defaults,mix:.375}},
    {name:"identity",w:113,h:79,p:{...defaults,mix:0}},
    {name:"reversed-thresholds",w:113,h:79,p:{...defaults,thresholdLow:.9,thresholdHigh:.2}},
    {name:"width-1920",w:1920,h:7,p:defaults},
    {name:"height-2048",w:7,h:2048,p:{...defaults,direction:"vertical" as const,reverse:true}},
    ...PIXEL_SORT_METRICS.map((metric,i)=>({name:"alpha-"+metric,w:113,h:79,p:{...defaults,sortKey:metric,maskMetric:PIXEL_SORT_METRICS[(i+2)%6]!,thresholdLow:.1,thresholdHigh:.85,direction:i%2?"vertical" as const:"horizontal" as const,reverse:!!(i%2)},alpha:true})),
    {name:"alpha-mix",w:113,h:79,p:{...defaults,mix:.375},alpha:true},
    {name:"alpha-full",w:113,h:79,p:defaults,alpha:true},
    ...(limit===4096?[{name:"width-3840",w:3840,h:5,p:{...defaults,sortKey:"hue" as const}},{name:"height-4096",w:5,h:4096,p:{...defaults,direction:"vertical" as const}}]:[]),
  ];
  const cases=[];
  for(const t of tests){
    const {src,buffer}=input(t.w,t.h,t.alpha);
    const rawExpected=processPixelSort(buffer,t.p).data;
    const expected=t.alpha?quantized(rawExpected,t.w,t.h):rawExpected;
    const gpu=new wg.WebGpuCompositor(t.w,t.h,t.alpha?"transparent":"#000000");
    wg.resetWebGpuCompositorStats();
    try{
      gpu.drawLayer(src,"normal");await gpu.applyAdjustment(chain(t.p),t.w,t.h);await gpu.settle();
      const pixels=read(gpu.finish()), stats=wg.getWebGpuCompositorStats();
      const parity=compare(expected,pixels);
      const premult=comparePremult(expected,pixels);
      // Isolate upload/blend/readback from sorting on the identical fixture.
      let inputParity;
      if(t.alpha){
        const baseline=new wg.WebGpuCompositor(t.w,t.h,"transparent");
        try {
          baseline.drawLayer(src,"normal");await baseline.settle();
          const baselinePixels=read(baseline.finish());
          inputParity={straight:compare(buffer.data,baselinePixels),
            premult:comparePremult(buffer.data,baselinePixels),
            sorted:comparePremult(quantized(processPixelSort({...buffer,data:baselinePixels},t.p).data,t.w,t.h),pixels)};
        }catch(e){baseline.abort();throw e;}
      }
      const repeat=new wg.WebGpuCompositor(t.w,t.h,t.alpha?"transparent":"#000000");
      let stable;
      try{
        repeat.drawLayer(src,"normal");await repeat.applyAdjustment(chain(t.p),t.w,t.h);await repeat.settle();stable=compare(pixels,read(repeat.finish()));
      }catch(e){repeat.abort();throw e;}
      const expectedPasses=t.p.mix===0||t.p.thresholdLow>t.p.thresholdHigh?0:1;
      cases.push({name:t.name,parity,premult,inputParity,stable,passes:stats.pixelSortPasses,status:(t.alpha?premult.max===0&&premult.alphaMax===0:parity.max<=(t.p.mix===1?0:1))&&stable.max===0&&stats.frames===1&&stats.pixelSortPasses===expectedPasses?"PASS":"FAIL"});
    }catch(e){gpu.abort();cases.push({name:t.name,error:String(e),status:"FAIL"});}
  }
  for(const name of ["oversize","after-filter","multi-raster"]){
    const w=name==="oversize"?limit+1:113,h=5;
    const gpu=new wg.WebGpuCompositor(w,h,name==="transparent"?"transparent":"#000000");
    let rejected=false;
    try {
      const c=chain(defaults);
      if(name==="after-filter")c.preFilterEffects=[{type:"tint",enabled:true,props:{amount:.5}}];
      if(name==="multi-raster")c.rasterChain.push(c.rasterChain[0]!);
      await gpu.applyAdjustment(c,w,h);
    }catch{rejected=true;}finally{gpu.abort();}
    cases.push({name,status:rejected?"PASS":"FAIL"});
  }
  return {status:cases.every(c=>c.status==="PASS")?"PASS":"FAIL",limit,cases};
}

/** Warm full-frame comparison, separate from narrow-line correctness fixtures.
 * Read after finish forces presentation consumption; report both timings. */
export async function runPixelSorterThroughput(w:number,h:number,fps:number){
  const g=globalThis as typeof globalThis&{__mafterWebGpuOutput?:"readback"|"canvas"};
  wg.__disposeWebGpuCompositor();
  // User-supplied forced output remains honored; otherwise use normal device probe.
  const adapter=await navigator.gpu?.requestAdapter();
  if(!adapter||!await wg.ensureWebGpuCompositor())return {status:"UNSUPPORTED",w,h,fps};
  const limit=adapter.limits.maxComputeWorkgroupStorageSize>=32768?4096:2048;
  if(w>limit)return {status:"UNSUPPORTED",reason:"line-capacity",w,h,fps,limit};
  const {src,buffer}=input(w,h);
  const p={...defaults,thresholdLow:.1,thresholdHigh:.85};
  const samples=[];
  for(let i=0;i<5;i++){
    const t0=performance.now();const expected=processPixelSort(buffer,p).data;
    const cpuMs=performance.now()-t0;
    const gpu=new wg.WebGpuCompositor(w,h,"#000000");
    wg.resetWebGpuCompositorStats();
    try{
      const t1=performance.now();gpu.drawLayer(src,"normal");await gpu.applyAdjustment(chain(p),w,h);
      await gpu.settle();const result=gpu.finish();const finishMs=performance.now()-t1;
      const pixels=read(result),consumeMs=performance.now()-t1;
      const stats=wg.getWebGpuCompositorStats();
      samples.push({warmup:i===0,cpuKernelMs:cpuMs,gpuFinishMs:finishMs,gpuConsumedMs:consumeMs,parity:compare(expected,pixels),stats});
    }catch(e){gpu.abort();return {status:"FAIL",error:String(e),w,h,fps,samples};}
  }
  const measured=samples.filter(s=>!s.warmup);
  const median=(a:number[])=>[...a].sort((a,b)=>a-b)[Math.floor(a.length/2)]!;
  return {status:samples.every(s=>s.parity.max===0&&s.stats.pixelSortPasses===1&&s.stats.frames===1)?"PASS":"FAIL",
    w,h,fps,limit,adapter:{vendor:adapter.info.vendor,architecture:adapter.info.architecture,device:adapter.info.device,description:adapter.info.description,isFallbackAdapter:adapter.info.isFallbackAdapter},
    output:g.__mafterWebGpuOutput??"auto",samples,medianCpuKernelMs:median(measured.map(s=>s.cpuKernelMs)),medianGpuConsumedMs:median(measured.map(s=>s.gpuConsumedMs)),
    frameBudgetMs:1000/fps,meetsKernelBudget:measured.every(s=>s.gpuConsumedMs<=1000/fps*.85),
    note:"Kernel/canvas consumption only; not actual preview presentation or full export throughput."};
}


export async function runWebGpuMatteProbe(){
  const g=globalThis as typeof globalThis&{__mafterWebGpuOutput?:"readback"|"canvas";__mafterWebGpuCompositor?:boolean;__mafterWebGpuMatte?:boolean};
  wg.__disposeWebGpuCompositor();g.__mafterWebGpuOutput="readback";g.__mafterWebGpuCompositor=true;g.__mafterWebGpuMatte=true;
  if(!await wg.ensureWebGpuCompositor())return {status:"UNSUPPORTED",cases:[]};
  const w=113,h=79,fill=input(w,h,true),matte=input(w,h,true,123);
  const cases=[];
  for(const mode of TRACK_MATTE_MODES){
    const expected=quantized(applyTrackMatte(fill.buffer,matte.buffer,mode).data,w,h);
    wg.resetWebGpuCompositorStats();
    const gpu=await wg.tryWebGpuTrackMatte(fill.src,matte.src,mode);
    if(!gpu){cases.push({mode,status:"FAIL",error:"GPU fallback",stats:wg.getWebGpuCompositorStats()});continue;}
    const pixels=read(gpu),parity=comparePremult(expected,pixels),stats=wg.getWebGpuCompositorStats();
    cases.push({mode,parity,stats,status:parity.max<=1&&parity.alphaMax<=1&&stats.mattePasses===1&&stats.frames===1?"PASS":"FAIL"});
  }
  return {status:cases.every(c=>c.status==="PASS")?"PASS":"FAIL",cases};
}
