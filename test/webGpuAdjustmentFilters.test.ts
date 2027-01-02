import {describe,it,expect} from "vitest";
import {gpuFilterOps} from "../src/runtime/compositor/gpuFilters";
import {WEBGPU_ADJUSTMENT_FILTERS,webGpuAdjustmentUniform,webGpuAdjustmentPasses,webGpuComplexAdjustmentPlan,ADJUSTMENT_UNIFORM_BYTES,webGpuAdjustmentEffectSupported} from "../src/runtime/compositor/webGpuAdjustmentFilters";

describe("D1 WebGPU adjustment uniform ABI",()=>{
  const compile=(type:string,props:Record<string,unknown>={})=>gpuFilterOps([{type,enabled:true,props}],{w:111,h:79,frame:0})!;
  it("has bounded finite payloads for each admitted effect",()=>{
    for(const type of WEBGPU_ADJUSTMENT_FILTERS){
      const ops=compile(type,{amount:.5,completion:.4,amplitude:5,fieldOfView:45,blurriness:4,length:64});
      expect(ops.length,type).toBe(1);
      const complex=webGpuComplexAdjustmentPlan(ops[0]!,111,79);
      const passes=complex?.passes.map(p=>p.uniform)??webGpuAdjustmentPasses(ops[0]!);
      expect(passes?.length,type).toBe(type==="hyperGlow"?6:type==="blur"?2:1);
      for(const u of passes??[]){expect(u.byteLength,type).toBeGreaterThanOrEqual(64);expect(u.byteLength,type).toBeLessThanOrEqual(ADJUSTMENT_UNIFORM_BYTES);expect(u.slice(0,16).every(Number.isFinite),type).toBe(true);}
    }
  });
  it("rounds both chroma offsets independently like the GL shader",()=>{
    const u=webGpuAdjustmentUniform({kind:"chroma",dx:2.5,dy:-1.5,screen:false})!;
    expect([...u.slice(0,6)]).toEqual([4,0,3,-1,-2,2]);
    expect(webGpuAdjustmentUniform({kind:"chroma",dx:1,dy:0,screen:false,subpixel:true})).toBeNull();
  });
  it("packs byte LUTs without losing high bits and bounds oversized maps",()=>{
    const op={kind:"displace" as const,map:{codes:Uint8Array.from([0,128,255,17,255]),scale:12},codeAxis:"x" as const,moveAxis:"x" as const,shift:0,scale:1};
    const payload=webGpuAdjustmentUniform(op)!;
    const words=new Uint32Array(payload.buffer);
    expect(words[16]).toBe(0x11ff8000);expect(words[17]).toBe(255);
    expect(webGpuAdjustmentUniform({...op,map:{...op.map,codes:new Uint8Array(ADJUSTMENT_UNIFORM_BYTES)}})).toBeNull();
  });
  it("uses the shared deterministic noise table and animated frame seed",()=>{
    const framePass=(frame:number)=>webGpuAdjustmentUniform(gpuFilterOps([{type:"noiseGrain",enabled:true,props:{seed:31,animated:true,amount:.2}}],{w:111,h:79,frame})![0]!)!;
    expect(framePass(2)).toEqual(framePass(2));expect(framePass(2)).not.toEqual(framePass(3));
    expect(framePass(2).byteLength).toBe(ADJUSTMENT_UNIFORM_BYTES);
  });
  it("uses two axes and routes larger blur through bounded scratch",()=>{
    const passes=webGpuAdjustmentPasses({kind:"blur",sigma:12})!;
    expect(passes.map(p=>[p[2],p[3]])).toEqual([[1,0],[0,1]]);
    expect(webGpuAdjustmentPasses({kind:"blur",sigma:13})).toBeNull();
    expect(webGpuAdjustmentEffectSupported("blur",{blurriness:13})).toBe(true);
    const p=webGpuComplexAdjustmentPlan({kind:"blur",sigma:13},111,79)!;
    expect(p.passes.map(x=>[x.src,x.dst])).toEqual([["input","small0"],["small0","small1"],["small1","small0"],["small0","output"]]);
    expect(webGpuComplexAdjustmentPlan({kind:"blur",sigma:501},111,79)).toBeNull();
    expect(webGpuAdjustmentEffectSupported("blur",{blurriness:501})).toBe(false);
    for(const radius of [7,36]){
      const glow=webGpuComplexAdjustmentPlan(compile("hyperGlow",{radius})[0]!,111,79)!;
      expect(glow.passes.length).toBe(radius<=12?4:6);
      expect(glow.passes.every(x=>x.dst!=="input"&&x.dst!==x.src&&x.dst!==x.aux)).toBe(true);
      expect(glow.passes.at(-1)?.src).toBe("input");
    }
  });
  it("preserves noops, rejects unsupported ops, and uses the shared wipe completion branch",()=>{
    expect(compile("tint",{amount:0})).toEqual([]);
    expect(webGpuAdjustmentUniform({kind:"blur",sigma:2})).toBeNull();
    expect(webGpuAdjustmentUniform(compile("angularWipe",{completion:1})[0]!)?.[0]).toBe(5);
  });
});
