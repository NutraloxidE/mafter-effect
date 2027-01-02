import {describe,it,expect} from "vitest";
import {gpu78QaFlags} from "../src/editor/gpu78QaFlags";
describe("editor-only #78 rollout profile",()=>{
  it("defaults to visual and preserves legacy opt-out and unknown query",()=>{
    expect(gpu78QaFlags("")).toEqual(gpu78QaFlags("?gpu78=visual"));
    expect(gpu78QaFlags("?gpu78=off")).toBeNull();
    expect(gpu78QaFlags("?unrelated=1")).toEqual(gpu78QaFlags(""));
    expect(gpu78QaFlags("?gpu78=true")).toBeNull();
  });
  it("allows explicit strict and visual profiles without disabling auto-bake",()=>{
    expect(gpu78QaFlags("?gpu78=strict")?.__mafterWebGpuMixedSorter).toBe(false);
    const flags=gpu78QaFlags("?gpu78=visual&gpu78output=readback");
    expect(flags).toMatchObject({__mafterWebGpuCompositor:true,__mafterWebGpuPixelSorter:true,__mafterWebGpuMixedSorter:true,__mafterWebGpuOutput:"readback"});
    expect(flags).not.toHaveProperty("__mafterGpuPreviewTrial");
  });
});
