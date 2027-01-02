import * as wg from "../runtime/compositor/WebGpuCompositor";
import { PIXEL_SORT_METRICS, processPixelSort, pixelSortMetric, type PixelSortParams } from "../runtime/pixelSort";
import type { ExportChain } from "../runtime/exportComposite";

const defaults:PixelSortParams={direction:"horizontal",sortKey:"luma",maskMetric:"luma",thresholdLow:0,thresholdHigh:1,reverse:false,mix:1};
const chain=(p:PixelSortParams):ExportChain=>({
  preFilterStr:"",preSvgFilters:[],preFilterEffects:[],postFilterStr:"",postSvgFilters:[],postFilterEffects:[],
  rasterChain:[{effect:{type:"pixelSorter",enabled:true,props:{...p}},def:{} as ExportChain["rasterChain"][number]["def"]}],
  region:{fxLayerW:0,fxLayerH:0,fxUseBackdropDisplace:false,fxMaxDisplaceScale:0},frame:0,
});
function input(w:number,h:number){
  const src=document.createElement("canvas");src.width=w;src.height=h;
  const ctx=src.getContext("2d")!, img=ctx.createImageData(w,h);
  let seed=39;
  const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed>>>24;};
  for(let i=0;i<img.data.length;i+=4){img.data.set([next(),next(),next(),255],i);}
  // Deliberate equal red keys with distinct RGB; exact threshold endpoints; primary hues.
  const special=[[128,26,212],[128,255,7],[0,0,0],[128,60,25],[255,0,0],[0,255,0],[0,0,255],[255,255,255],[31,1,0],[11,3,0]];
  for(let i=0;i<Math.min(w*h,special.length);i++)img.data.set([...special[i]!,255],4*i);
  ctx.putImageData(img,0,0);
  return {src,buffer:{data:img.data,width:w,height:h}};
}
function compare(a:Uint8ClampedArray,b:Uint8ClampedArray){
  let max=0,different=0;
  for(let i=0;i<a.length;i++){const d=Math.abs(a[i]!-b[i]!);max=Math.max(max,d);if(d)different++;}
  return {max,different};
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
  const tests=[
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
    ...(limit===4096?[{name:"width-3840",w:3840,h:5,p:{...defaults,sortKey:"hue" as const}},{name:"height-4096",w:5,h:4096,p:{...defaults,direction:"vertical" as const}}]:[]),
  ];
  const cases=[];
  for(const t of tests){
    const {src,buffer}=input(t.w,t.h);
    const expected=processPixelSort(buffer,t.p).data;
    const gpu=new wg.WebGpuCompositor(t.w,t.h,"#000000");
    wg.resetWebGpuCompositorStats();
    try{
      gpu.drawLayer(src,"normal");await gpu.applyAdjustment(chain(t.p),t.w,t.h);await gpu.settle();
      const pixels=read(gpu.finish()), stats=wg.getWebGpuCompositorStats();
      const parity=compare(expected,pixels);
      const repeat=new wg.WebGpuCompositor(t.w,t.h,"#000000");
      let stable;
      try{
        repeat.drawLayer(src,"normal");await repeat.applyAdjustment(chain(t.p),t.w,t.h);await repeat.settle();stable=compare(pixels,read(repeat.finish()));
      }catch(e){repeat.abort();throw e;}
      const expectedPasses=t.p.mix===0||t.p.thresholdLow>t.p.thresholdHigh?0:1;
      cases.push({name:t.name,parity,stable,passes:stats.pixelSortPasses,status:parity.max<=(t.p.mix===1?0:1)&&stable.max===0&&stats.frames===1&&stats.pixelSortPasses===expectedPasses?"PASS":"FAIL"});
    }catch(e){gpu.abort();cases.push({name:t.name,error:String(e),status:"FAIL"});}
  }
  for(const name of ["transparent","after-filter","oversize"]){
    const w=name==="oversize"?limit+1:113,h=5;
    const gpu=new wg.WebGpuCompositor(w,h,name==="transparent"?"transparent":"#000000");
    let rejected=false;
    try {
      const c=chain(defaults);
      if(name==="after-filter")c.preFilterEffects=[{type:"tint",enabled:true,props:{amount:.5}}];
      await gpu.applyAdjustment(c,w,h);
    }catch{rejected=true;}finally{gpu.abort();}
    cases.push({name,status:rejected?"PASS":"FAIL"});
  }
  return {status:cases.every(c=>c.status==="PASS")?"PASS":"FAIL",limit,cases};
}
