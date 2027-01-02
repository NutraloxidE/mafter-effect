import {describe,it,expect} from "vitest";
import {gpuFilterOps} from "../src/runtime/compositor/gpuFilters";
import {WEBGPU_ADJUSTMENT_FILTERS,webGpuAdjustmentUniform,webGpuAdjustmentPasses,ADJUSTMENT_UNIFORM_BYTES,webGpuAdjustmentEffectSupported} from "../src/runtime/compositor/webGpuAdjustmentFilters";

describe("D1 WebGPU adjustment uniform ABI",()=>{
  const compile=(type:string,props:Record<string,unknown>={})=>gpuFilterOps([{type,enabled:true,props}],{w:111,h:79,frame:0})!;
  it("has bounded finite payloads for each admitted effect",()=>{
    for(const type of WEBGPU_ADJUSTMENT_FILTERS){
      const ops=compile(type,{amount:.5,completion:.4,amplitude:5,fieldOfView:45,blurriness:4});
      expect(ops.length,type).toBe(1);
      const passes=webGpuAdjustmentPasses(ops[0]!);
      expect(passes?.length,type).toBe(type==="blur"?2:1);
      for(const u of passes??[]){expect([64,ADJUSTMENT_UNIFORM_BYTES],type).toContain(u.byteLength);expect(u.every(Number.isFinite),type).toBe(true);}
    }
  });
  it("rounds both chroma offsets independently like the GL shader",()=>{
    const u=webGpuAdjustmentUniform({kind:"chroma",dx:2.5,dy:-1.5,screen:false})!;
    expect([...u.slice(0,6)]).toEqual([4,0,3,-1,-2,2]);
    expect(webGpuAdjustmentUniform({kind:"chroma",dx:1,dy:0,screen:false,subpixel:true})).toBeNull();
  });
  it("uses two axes and enforces the full-resolution blur limit",()=>{
    const passes=webGpuAdjustmentPasses({kind:"blur",sigma:12})!;
    expect(passes.map(p=>[p[2],p[3]])).toEqual([[1,0],[0,1]]);
    expect(webGpuAdjustmentPasses({kind:"blur",sigma:13})).toBeNull();
    expect(webGpuAdjustmentEffectSupported("blur",{blurriness:13})).toBe(false);
  });
  it("preserves noops, rejects unsupported ops, and uses the shared wipe completion branch",()=>{
    expect(compile("tint",{amount:0})).toEqual([]);
    expect(webGpuAdjustmentUniform({kind:"blur",sigma:2})).toBeNull();
    expect(webGpuAdjustmentUniform(compile("angularWipe",{completion:1})[0]!)?.[0]).toBe(5);
  });
});
