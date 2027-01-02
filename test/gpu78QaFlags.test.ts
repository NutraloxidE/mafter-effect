import {describe,it,expect} from "vitest";
import {gpu78QaFlags} from "../src/editor/gpu78QaFlags";
describe("editor-only #78 QA profile",()=>{
  it("does not affect the default or unknown query",()=>{
    expect(gpu78QaFlags("")).toBeNull();
    expect(gpu78QaFlags("?gpu78=true")).toBeNull();
  });
  it("allows explicit strict and visual profiles without disabling auto-bake",()=>{
    expect(gpu78QaFlags("?gpu78=strict")?.__mafterWebGpuMixedSorter).toBe(false);
    const flags=gpu78QaFlags("?gpu78=visual&gpu78output=readback");
    expect(flags).toMatchObject({__mafterWebGpuCompositor:true,__mafterWebGpuPixelSorter:true,__mafterWebGpuMixedSorter:true,__mafterWebGpuOutput:"readback"});
    expect(flags).not.toHaveProperty("__mafterGpuPreviewTrial");
  });
});
