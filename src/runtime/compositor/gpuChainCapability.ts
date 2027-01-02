import type { ExportChain } from "../exportComposite";
import { webGpuAdjustmentEffectSupported } from "./webGpuAdjustmentFilters";
import { GPU_FILTER_EFFECTS } from "./gpuFilters";
import { isGpuEffectSupported } from "./gpuEffectRegistry";

export type GpuChainBackend = "webgl2" | "webgpu";
export type GpuChainCapability = {ok:true} | {ok:false; phase:"pre"|"raster"|"post"; reason:string};

/** Mixed sorter input is intentionally experimental: premultiplied intermediate
 * rounding can reorder ties, even when the resulting effect is visually valid. */
export function isWebGpuMixedSorterEnabled():boolean {
  return (globalThis as {__mafterWebGpuMixedSorter?:boolean}).__mafterWebGpuMixedSorter===true;
}

/** Static phase/backend contract; device support and real shader allocation are separate gates. */
export function gpuAdjustmentCapability(chain: ExportChain, backend: GpuChainBackend): GpuChainCapability {
  const filter = (phase:"pre"|"post", list:ExportChain["preFilterEffects"], css:string): GpuChainCapability => {
    if (css && !list.some(e=>e.enabled)) return {ok:false,phase,reason:"unmapped-css-filter"};
    const unsupported=list.find(e=>e.enabled && !(backend === "webgpu" ? webGpuAdjustmentEffectSupported(e.type,e.props) : GPU_FILTER_EFFECTS.has(e.type)));
    return unsupported ? {ok:false,phase,reason:"unsupported:"+unsupported.type} : {ok:true};
  };
  if(backend==="webgpu"&&!isWebGpuMixedSorterEnabled()&&chain.rasterChain.some(e=>e.effect.type==="pixelSorter")&&
     (chain.rasterChain.length!==1||!!chain.preFilterStr||!!chain.postFilterStr||
       chain.preFilterEffects.some(e=>e.enabled)||chain.postFilterEffects.some(e=>e.enabled)))
    return {ok:false,phase:"raster",reason:"sorter-chain-straight-intermediate"};
  const pre=filter("pre",chain.preFilterEffects,chain.preFilterStr);
  if (!pre.ok) return pre;
  for (const entry of chain.rasterChain) {
    if (backend === "webgpu" && entry.effect.type === "pixelSorter") continue;
    if (!isGpuEffectSupported(entry.effect.type)) return {ok:false,phase:"raster",reason:"unsupported:"+entry.effect.type};
    const n=entry.effect.props["blockSize"];
    if (n!==undefined && (typeof n!=="number" || !Number.isFinite(n))) return {ok:false,phase:"raster",reason:"invalid-mosaic-block"};
  }
  return filter("post",chain.postFilterEffects,chain.postFilterStr);
}
