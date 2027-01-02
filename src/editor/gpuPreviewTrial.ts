import type { TimelineComposition } from "../core/schema";
import type { WebGpuCompositorStats } from "../runtime/compositor/WebGpuCompositor";

type Snapshot=Pick<WebGpuCompositorStats,"frames"|"pixelSortPasses"|"failures"|"output">;
export interface GpuPreviewSample {id:number;frame:number;started:number;before:Snapshot}
export function sorterTrialEligible(comp:TimelineComposition,proxy:string,flags:{
  __mafterGpuPreviewTrial?:boolean;__mafterWebGpuCompositor?:boolean;__mafterWebGpuPixelSorter?:boolean;__mafterWebGpuLayerRaster?:boolean;__mafterWebGpuMixedSorter?:boolean;
}):boolean{
  if(flags.__mafterWebGpuMixedSorter||proxy!=="full"||!flags.__mafterGpuPreviewTrial||!flags.__mafterWebGpuCompositor||!flags.__mafterWebGpuPixelSorter)return false;
  let sorts=0;
  for(const obj of comp.objects){
    if(!obj.enabled)continue;
    if(obj.threeD||obj.trackMatteMode||obj.components.some(c=>c.type!=="solid"&&c.type!=="text"))return false;
    for(const fx of obj.effects??[]){
      if(!fx.enabled)continue;
      if(fx.type!=="pixelSorter"||(!obj.isAdjustment&&!flags.__mafterWebGpuLayerRaster))return false;
      sorts++;
    }
  }
  return sorts===1;
}
export class GpuPreviewTrial{
  private next=0;
  private pending:number|null=null;
  private samples:{frame:number;at:number;output:Snapshot["output"]}[]=[];
  reset(){this.next++;this.pending=null;this.samples=[];}
  begin(frame:number,now:number,before:Snapshot):GpuPreviewSample{
    if(this.pending!==null)this.reset();
    const id=++this.next;this.pending=id;
    return {id,frame,started:now,before};
  }
  finish(t:GpuPreviewSample,now:number,after:Snapshot,fps:number,visible:boolean):void{
    if(t.id!==this.pending)return;
    this.pending=null;
    const failures=(x:Snapshot)=>Object.values(x.failures).reduce((a,b)=>a+b,0);
    if(!visible||!Number.isFinite(now-t.started)||now<t.started||now-t.started>1000/fps*.85
      ||after.pixelSortPasses-t.before.pixelSortPasses!==1||after.frames<=t.before.frames
      ||failures(after)!==failures(t.before)||!after.output||after.output!==t.before.output){
      this.samples=[];return;
    }
    this.samples=this.samples.filter(s=>s.frame!==t.frame&&now-s.at<=15000&&s.output===after.output);
    this.samples.push({frame:t.frame,at:now,output:after.output});
    if(this.samples.length>8)this.samples.shift();
  }
  ready(now:number,output:Snapshot["output"]):boolean{
    return !!output&&this.samples.length===8&&this.samples.every(s=>s.output===output&&now-s.at<=15000);
  }
}
