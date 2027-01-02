import { describe,expect,it } from "vitest";
import { gpuAdjustmentCapability } from "../src/runtime/compositor/gpuChainCapability";
import type { ExportChain } from "../src/runtime/exportComposite";
import { WEBGPU_ADJUSTMENT_FILTERS } from "../src/runtime/compositor/webGpuAdjustmentFilters";
import { GPU_FILTER_EFFECTS } from "../src/runtime/compositor/gpuFilters";

const chain=(partial:Partial<ExportChain>={}):ExportChain=>({
  preFilterStr:"",preSvgFilters:[],preFilterEffects:[],postFilterStr:"",postSvgFilters:[],postFilterEffects:[],rasterChain:[],
  region:{fxLayerW:640,fxLayerH:360,fxMaxDisplaceScale:0,fxUseBackdropDisplace:false},frame:0,...partial
});
const raster=(type:string,blockSize:unknown)=>({effect:{type,enabled:true,props:{blockSize}},def:{} as ExportChain["rasterChain"][number]["def"]});
describe("backend capability",()=>{
  it("distinguishes filter vs raster phases for every registered type",()=>{
    for(const type of GPU_FILTER_EFFECTS) {
      const c=chain({preFilterEffects:[{type,enabled:true,props:{}}],preFilterStr:"filter"});
      expect(gpuAdjustmentCapability(c,"webgl2").ok,type).toBe(true);
      expect(gpuAdjustmentCapability(c,"webgpu").ok,type).toBe(WEBGPU_ADJUSTMENT_FILTERS.has(type));
    }
    const mosaic=chain({rasterChain:[raster("mosaic",16)]});
    expect(gpuAdjustmentCapability(mosaic,"webgl2").ok).toBe(true);
    expect(gpuAdjustmentCapability(mosaic,"webgpu").ok).toBe(true);
  });
  it("keeps out-of-range blur on WebGL2",()=>{
    const c=(n:number)=>chain({postFilterEffects:[{type:"blur",enabled:true,props:{blurriness:n}}]});
    expect(gpuAdjustmentCapability(c(12),"webgpu")).toEqual({ok:true});
    expect(gpuAdjustmentCapability(c(13),"webgpu")).toEqual({ok:true});
    expect(gpuAdjustmentCapability(c(501),"webgpu")).toMatchObject({ok:false,phase:"post",reason:"unsupported:blur"});
    expect(gpuAdjustmentCapability(c(501),"webgl2")).toEqual({ok:true});
  });
  it("does not quantize straight intermediates in a mixed sorter chain",()=>{
    const sorter=raster("pixelSorter",4);
    expect(gpuAdjustmentCapability(chain({rasterChain:[sorter,sorter]}),"webgpu")).toMatchObject({ok:false,reason:"sorter-chain-straight-intermediate"});
    expect(gpuAdjustmentCapability(chain({rasterChain:[sorter],preFilterEffects:[{type:"tint",enabled:true,props:{}}]}),"webgpu").ok).toBe(false);
  });
  it("reports unsupported phases and invalid parameters",()=>{
    for(const backend of ["webgl2","webgpu"] as const) {
      expect(gpuAdjustmentCapability(chain({rasterChain:[raster("pixelSorter",4)]}),backend).ok).toBe(backend==="webgpu");
      expect(gpuAdjustmentCapability(chain({rasterChain:[raster("mosaic",NaN)]}),backend)).toMatchObject({ok:false,reason:"invalid-mosaic-block"});
      expect(gpuAdjustmentCapability(chain({postFilterStr:"url(#unknown)"}),backend)).toMatchObject({ok:false,phase:"post"});
      expect(gpuAdjustmentCapability(chain({preFilterEffects:[{type:"unknown",enabled:false,props:{}}]}),backend).ok).toBe(true);
    }
  });
});

describe("experimental mixed sorter",()=>{
  it("admits supported phases only when opted in and rejects unknown effects",()=>{
    const flags=globalThis as {__mafterWebGpuMixedSorter?:boolean};
    const old=flags.__mafterWebGpuMixedSorter;
    try {
      flags.__mafterWebGpuMixedSorter=true;
      const c=chain({preFilterEffects:[{type:"tint",enabled:true,props:{}}],rasterChain:[raster("pixelSorter",4),raster("mosaic",8)]});
      expect(gpuAdjustmentCapability(c,"webgpu")).toEqual({ok:true});
      expect(gpuAdjustmentCapability(c,"webgl2").ok).toBe(false);
      expect(gpuAdjustmentCapability({...c,postFilterEffects:[{type:"unknown",enabled:true,props:{}}]},"webgpu").ok).toBe(false);
    } finally {flags.__mafterWebGpuMixedSorter=old;}
  });
});
