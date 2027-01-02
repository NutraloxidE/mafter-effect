import {describe,it,expect} from "vitest";
import {createProject} from "../src/core/createProject";
import {defaultTransform,staticProp} from "../src/core/props";
import {GpuPreviewTrial,sorterTrialEligible} from "../src/editor/gpuPreviewTrial";
const snap=(n:number,failures:Record<string,number>={})=>({frames:n,pixelSortPasses:n,output:"canvas" as const,failures});
function populate(t:GpuPreviewTrial){
  for(let i=0;i<8;i++){const a=t.begin(i,i*20,snap(i));t.finish(a,i*20+10,snap(i+1),60,true);}
}
describe("experimental GPU preview bake trial",()=>{
  it("requires eight recent distinct completed frames with actual GPU dispatch",()=>{
    const t=new GpuPreviewTrial();populate(t);
    expect(t.ready(160,"canvas")).toBe(true);
    expect(t.ready(20000,"canvas")).toBe(false);
    expect(t.ready(160,"readback")).toBe(false);
  });
  it("invalidates on slow, failed, or overlapping render",()=>{
    const t=new GpuPreviewTrial();populate(t);
    let a=t.begin(9,160,snap(8));t.finish(a,200,snap(9),60,true);expect(t.ready(200,"canvas")).toBe(false);
    populate(t);a=t.begin(10,160,snap(8));t.finish(a,170,snap(9,{fallback:1}),60,true);expect(t.ready(170,"canvas")).toBe(false);
    populate(t);a=t.begin(11,160,snap(8));t.begin(12,161,snap(8));t.finish(a,165,snap(9),60,true);expect(t.ready(165,"canvas")).toBe(false);
  });
  it("does not count repeated frame or fallback",()=>{
    const t=new GpuPreviewTrial();for(let i=0;i<8;i++){const a=t.begin(1,i*20,snap(i));t.finish(a,i*20+10,snap(i+1),60,true);}
    expect(t.ready(160,"canvas")).toBe(false);
    const a=t.begin(2,170,snap(8));t.finish(a,180,snap(8),60,true);expect(t.ready(180,"canvas")).toBe(false);
  });
});

it("only admits the simple 2D strict single-sorter scene",()=>{
  const comp=createProject({width:320,height:180,fps:30,durationSeconds:1}).compositions[0]!;
  if(comp.kind!=="timeline")throw new Error("expected timeline");
  comp.objects=[{id:"sorter",name:"sorter",parent:null,zOrder:0,enabled:true,inPoint:0,outPoint:30,
    transform:defaultTransform(),opacity:staticProp(1),isAdjustment:true,components:[],
    effects:[{id:"fx",enabled:true,type:"pixelSorter",props:{}}]}];
  const flags={__mafterGpuPreviewTrial:true,__mafterWebGpuCompositor:true,__mafterWebGpuPixelSorter:true};
  expect(sorterTrialEligible(comp,"full",flags)).toBe(true);
  expect(sorterTrialEligible(comp,"full",{...flags,__mafterWebGpuMixedSorter:true})).toBe(false);
  comp.objects[0]!.threeD=true;
  expect(sorterTrialEligible(comp,"full",flags)).toBe(false);
});
