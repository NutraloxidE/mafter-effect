import { WebGl2Compositor, renderResidentLayer, type ResidentLayerLease } from "../runtime/compositor/WebGL2Compositor";
import { applyEffectsOnGpu } from "../runtime/compositor/gpuFilterBuffer";
import { canvasToRasterBuffer, rasterBufferToCanvas } from "../runtime/pixelSort";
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
    const result = applyEffectsOnGpu(canvasToRasterBuffer(src), effects, {w,h,frame:0});
    requireCheck(result, "legacy GPU bridge unavailable");
    const compositor = new WebGl2Compositor(w,h,bg);
    compositor.drawLayer(rasterBufferToCanvas(result), "normal");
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
    const preLoss = new WebGl2Compositor(w,h,bg).finish(false);
    const lose = preLoss.getContext("webgl2")?.getExtension("WEBGL_lose_context");
    requireCheck(lose, "context loss extension unavailable");
    const lost = new Promise<void>((resolve,reject) => {
      const timer = setTimeout(()=>reject(new Error("context loss timeout")),3000);
      preLoss.addEventListener("webglcontextlost",()=>{clearTimeout(timer);resolve();},{once:true});
    });
    lose.loseContext();
    await lost;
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
