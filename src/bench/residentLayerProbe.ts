import { retainedTextureBudget } from "../runtime/compositor/retainedSourceCache";
import { WebGl2Compositor, renderResidentLayer, type ResidentLayerLease } from "../runtime/compositor/WebGL2Compositor";
import { applyEffectsOnGpu } from "../runtime/compositor/gpuFilterBuffer";
import { applyFilterChainToBuffer } from "../runtime/effectRaster";
import { blockAverage, canvasToRasterBuffer, rasterBufferToCanvas } from "../runtime/pixelSort";
import type { ResolvedEffect } from "../runtime/resolved";

function requireCheck(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
const w = 64, h = 48;
function source(variant: boolean): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = variant ? "#20a080" : "#d03020";
  ctx.fillRect(1, 2, 39, 33);
  ctx.fillStyle = variant ? "rgba(255,50,220,.6)" : "rgba(20,100,255,.6)";
  ctx.fillRect(20, 12, 40, 34);
  return c;
}
const effects: ResolvedEffect[] = [
  { type:"blur", enabled:true, props:{blurriness:2} },
  { type:"mosaic", enabled:true, props:{blockSize:4} },
];
function compare(a: HTMLCanvasElement, b: HTMLCanvasElement) {
  const x = canvasToRasterBuffer(a).data, y = canvasToRasterBuffer(b).data;
  let maxAbs = 0, total = 0;
  for (let i=0;i<x.length;i++) {
    const delta = Math.abs(x[i]! - y[i]!);
    maxAbs = Math.max(maxAbs, delta); total += delta;
  }
  return {maxAbs,mean:total/x.length};
}

/** Tests the real owner/runner seam; reference/diagnostic reads are outside the monitored region. */
export async function runResidentLayerProbe() {
  const g = globalThis as {__mafterGpuFilters?: boolean; __mafterGpuSourceUse?: {uploads:number;reuses:number}};
  const old = g.__mafterGpuFilters;
  g.__mafterGpuFilters = true; // explicitly allow SwiftShader for correctness only
  const leases: ResidentLayerLease[] = [];
  const bg = "#203040";
  const srcA = source(false), srcB = source(true);
  const reference = (src: HTMLCanvasElement) => {
    const result = applyEffectsOnGpu(canvasToRasterBuffer(src), effects.slice(0,1), {w,h,frame:0});
    requireCheck(result, "legacy GPU bridge unavailable");
    const compositor = new WebGl2Compositor(w,h,bg);
    compositor.drawLayer(rasterBufferToCanvas(blockAverage(result,4)), "normal");
    return compositor.finish();
  };
  try {
    const refA = reference(srcA), refB = reference(srcB);
    const p = CanvasRenderingContext2D.prototype, c = HTMLCanvasElement.prototype;
    const get = p.getImageData, put = p.putImageData, url = c.toDataURL, blob = c.toBlob;
    const api = {read:0,write:0,encode:0};
    p.getImageData = function(...args: Parameters<typeof get>) { api.read++; return get.apply(this,args); };
    p.putImageData = function(this:CanvasRenderingContext2D,...args: Parameters<typeof put>) { api.write++; return Reflect.apply(put,this,args); } as typeof put;
    c.toDataURL = function(...args: Parameters<typeof url>) {api.encode++; return url.apply(this,args);};
    c.toBlob = function(...args: Parameters<typeof blob>) {api.encode++; return blob.apply(this,args);};
    let outA: HTMLCanvasElement, outB: HTMLCanvasElement, againA: HTMLCanvasElement;
    let bindingUploads = -1;
    try {
      const a = renderResidentLayer(srcA,effects,0);
      requireCheck(a, "lease A allocation failed"); leases.push(a);
      const b = renderResidentLayer(srcB,effects,0);
      requireCheck(b, "lease B allocation failed"); leases.push(b);
      requireCheck(!renderResidentLayer(srcA,[{...effects[0]!,type:"pixelSorter"}],0), "unsupported chain accepted");
      requireCheck(!renderResidentLayer(srcA,[{type:"mosaic",enabled:true,props:{blockSize:33}}],0), "large exact block accepted");
      const oversize = document.createElement("canvas");
      oversize.width = oversize.height = 8192;
      requireCheck(!renderResidentLayer(oversize,effects,0), "resident budget exceeded");
      const first = new WebGl2Compositor(w,h,bg);
      requireCheck(!renderResidentLayer(srcA,effects,0), "owner lock not respected");
      const uploads = g.__mafterGpuSourceUse?.uploads ?? 0;
      requireCheck(first.drawResidentLayer(a), "same owner A rejected");
      outA = first.finish();
      const second = new WebGl2Compositor(w,h,bg);
      requireCheck(second.drawResidentLayer(b,true), "same owner mixed B rejected");
      outB = second.finish();
      const third = new WebGl2Compositor(w,h,bg);
      requireCheck(third.drawResidentLayer(a), "lease A overwritten by intervening jobs");
      againA = third.finish();
      bindingUploads = (g.__mafterGpuSourceUse?.uploads ?? 0) - uploads;
      a.release(); a.release();
      const fourth = new WebGl2Compositor(w,h,bg);
      requireCheck(!fourth.drawResidentLayer(a), "released texture accepted");
      requireCheck(fourth.drawResidentLayer(b), "release invalidated distinct texture");
      fourth.finish();
    } finally {
      p.getImageData=get; p.putImageData=put; c.toDataURL=url; c.toBlob=blob;
      WebGl2Compositor.releaseLock();
    }
    const comparisons = {a:compare(refA,outA),b:compare(refB,outB),again:compare(outA,againA),different:compare(outA,outB)};
    requireCheck(api.read===0 && api.write===0 && api.encode===0 && bindingUploads===0, "CPU API or re-upload in resident path");
    requireCheck(comparisons.a.maxAbs<=3 && comparisons.b.maxAbs<=3 && comparisons.again.maxAbs===0 && comparisons.different.maxAbs>20, "resident parity or independence failed: "+JSON.stringify(comparisons));
    const beforeNested=retainedTextureBudget.bytes;
    const child=new WebGl2Compositor(w,h,"transparent");
    child.drawLayer(srcA,"normal");
    const nested=child.finishResident();
    requireCheck(nested,"nested result allocation failed");
    leases.push(nested.lease);
    new WebGl2Compositor(w+7,h+5,bg).finish();
    const parent=new WebGl2Compositor(w,h,bg);
    requireCheck(parent.drawResidentLayer(nested.lease),"nested lease invalidated by resize");
    const nestedOut=parent.finish();
    const replay=new WebGl2Compositor(w,h,bg);
    replay.drawLayer(nested.snapshot,"normal");
    requireCheck(compare(nestedOut,replay.finish()).maxAbs<=3,"nested snapshot parity failed");
    nested.lease.release();
    requireCheck(retainedTextureBudget.bytes===beforeNested,"nested result release leaked budget");
    const afterRelease=new WebGl2Compositor(w,h,bg);
    requireCheck(!afterRelease.drawResidentLayer(nested.lease),"released nested lease accepted");
    afterRelease.finish();
    const preLoss = new WebGl2Compositor(w,h,bg).finish(false);
    const lose = preLoss.getContext("webgl2")?.getExtension("WEBGL_lose_context");
    requireCheck(lose, "context loss extension unavailable");
    const lost = new Promise<void>((resolve,reject) => {
      const timer = setTimeout(()=>reject(new Error("context loss timeout")),3000);
      preLoss.addEventListener("webglcontextlost",()=>{clearTimeout(timer);resolve();},{once:true});
    });
    const beforeLoss=retainedTextureBudget.bytes;
    lose.loseContext();
    await lost;
    requireCheck(retainedTextureBudget.bytes <= beforeLoss-w*h*4, "context loss leaked resident budget");
    const fresh = renderResidentLayer(srcA,effects,0);
    requireCheck(fresh, "owner could not recover after loss"); leases.push(fresh);
    const recovered = new WebGl2Compositor(w,h,bg);
    try {
      requireCheck(!recovered.drawResidentLayer(leases[1]!), "old-owner lease accepted");
      requireCheck(recovered.drawResidentLayer(fresh), "new-owner lease rejected");
      requireCheck(compare(refA,recovered.finish()).maxAbs<=3,"recovery parity failed");
    } finally { WebGl2Compositor.releaseLock(); }
    return {status:"PASS",api,bindingUploads,comparisons,contextLoss:"PASS"};
  } finally {
    for (const lease of leases) lease.release();
    g.__mafterGpuFilters=old;
  }
}

// Isolate differences using the identical captured source for all stages (diagnostic readback only).
export async function runResidentStageProbe(captured: HTMLCanvasElement) {
  const g=globalThis as {__mafterGpuFilters?:boolean};
  const old=g.__mafterGpuFilters;
  const w=captured.width,h=captured.height;
  const blur:ResolvedEffect={type:"blur",enabled:true,props:{blurriness:6}};
  const mosaic:ResolvedEffect={type:"mosaic",enabled:true,props:{blockSize:8}};
  const input=canvasToRasterBuffer(captured);
  const toCanvas=rasterBufferToCanvas;
  const opaque=(src:HTMLCanvasElement)=>{
    const c=document.createElement("canvas"); c.width=src.width;c.height=src.height;
    const ctx=c.getContext("2d")!;
    ctx.fillStyle="#1f1a29";ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(src,0,0);
    return c;
  };
  const diff=(a:HTMLCanvasElement,b:HTMLCanvasElement)=>({rgba:compare(a,b),opaque:compare(opaque(a),opaque(b))});
  const resident=(source:HTMLCanvasElement,effects:ResolvedEffect[])=>{
    const lease=renderResidentLayer(source,effects,0);
    requireCheck(lease,"stage resident allocation failed");
    let comp:WebGl2Compositor|null=null;
    try {comp=new WebGl2Compositor(source.width,source.height,"transparent");requireCheck(comp.drawResidentLayer(lease),"stage draw failed");return comp.finish();}
    finally {if(comp) WebGl2Compositor.releaseLock();lease.release();}
  };
  try {
    g.__mafterGpuFilters=false;
    const cssBlur=await applyFilterChainToBuffer(input,w,h,"blur(6px)",[],
      {fxLayerW:w,fxLayerH:h,fxMaxDisplaceScale:0,fxUseBackdropDisplace:false},{list:[blur],frame:0});
    const cpuMosaic=blockAverage(input,8);
    const cpuChain=blockAverage(cssBlur,8);
    g.__mafterGpuFilters=true;
    const bridgeBlur=applyEffectsOnGpu(input,[blur],{w,h,frame:0});
    requireCheck(bridgeBlur,"legacy blur unavailable");
    const legacyChain=blockAverage(bridgeBlur,8);
    const residentBlur=resident(captured,[blur]);
    const residentMosaic=resident(captured,[mosaic]);
    const residentChain=resident(captured,[blur,mosaic]);
    const isolatedMosaic=resident(toCanvas(bridgeBlur),[mosaic]);
    const colored=source(false);
    const coloredMosaic=resident(colored,[mosaic]);
    return {status:"COMPLETE",width:w,height:h,comparisons:{
      mosaicColoredVsCpu:diff(coloredMosaic,toCanvas(blockAverage(canvasToRasterBuffer(colored),8))),
      blurVsCss:diff(residentBlur,toCanvas(cssBlur)),
      blurVsLegacyGpu:diff(residentBlur,toCanvas(bridgeBlur)),
      mosaicVsCpu:diff(residentMosaic,toCanvas(cpuMosaic)),
      chainVsCssCpu:diff(residentChain,toCanvas(cpuChain)),
      chainVsGpuCpu:diff(residentChain,toCanvas(legacyChain)),
      mosaicOnSameBlurVsCpu:diff(isolatedMosaic,toCanvas(legacyChain)),
    }};
  } finally {g.__mafterGpuFilters=old;}
}
