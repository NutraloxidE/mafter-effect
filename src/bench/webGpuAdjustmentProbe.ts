import type { ExportChain } from "../runtime/exportComposite";
import type { ResolvedEffect } from "../runtime/resolved";
import { WebGl2Compositor } from "../runtime/compositor/WebGL2Compositor";
import * as wg from "../runtime/compositor/WebGpuCompositor";
import { gpuAdjustmentCapability } from "../runtime/compositor/gpuChainCapability";

const effect = (type:string, props:ResolvedEffect["props"]={}):ResolvedEffect => ({type,enabled:true,props});
export const filterFixtures = [
  ["tint", effect("tint",{amount:.71,mapBlack:{r:.1,g:.2,b:.3,a:1},mapWhite:{r:.9,g:.8,b:.5,a:1}})],
  ["posterize",effect("posterize",{levels:5})],
  ["scanlines",effect("scanlines",{direction:"vertical",opacity:.41,lineHeight:7,duty:.55,phase:-72})],
  ["chromaSplit",effect("chromaSplit",{amount:5,angle:35,mode:"rgb"})],
  ["chroma-screen",effect("chromaSplit",{amount:4,angle:135,mode:"screen"})],
  ["linearWipe",effect("linearWipe",{completion:.42,angle:23,feather:8})],
  ["angularWipe",effect("angularWipe",{completion:.73,startAngle:19,centerX:.42,centerY:.61,feather:5})],
  ["angular-hard",effect("angularWipe",{completion:.31,startAngle:36,feather:0})],
  ["gradient",effect("gradientMap",{preset:"thermal",amount:.7,phase:17})],
  ["blur-gauss",effect("blur",{blurriness:1.4})],
  ["blur-box",effect("blur",{blurriness:8})],
  ["blur-limit",effect("blur",{blurriness:12})],
  ["lens",effect("opticsCompensation",{fieldOfView:45,centerX:.42,centerY:.58})],
  ["lens-reverse",effect("opticsCompensation",{fieldOfView:65,reverse:true,orientation:"diagonal",centerX:.52,centerY:.49})],
  ["wave",effect("wave",{amplitude:5,wavelength:37,phase:25,direction:"horizontal"})],
  ["ripple",effect("ripple",{amplitude:5,radius:40,frequency:2,centerX:.45,centerY:.6})],
  ["grain-mono",effect("noiseGrain",{amount:.28,size:1.3,seed:42,monochrome:true})],
  ["grain-rgb",effect("noiseGrain",{amount:.31,size:2.5,seed:12,monochrome:false})],
  ["turbulence",effect("turbulentDisplace",{amount:9,size:41,complexity:3,evolution:25,randomSeed:31})],
  ["fast-turbulence",effect("fastTurbulentDisplace",{amount:13,size:26,complexity:2,randomSeed:22})],
  ["fast-wave",effect("fastWave",{amplitude:8,wavelength:32,phase:31,direction:"vertical"})],
  ["fast-ripple",effect("fastRipple",{amplitude:8,radius:62,frequency:3,centerX:.42,centerY:.58})],
  ["dither-bayer",effect("ditherDissolve",{completion:.45,pattern:"bayer"})],
  ["dither-blue",effect("ditherDissolve",{completion:.52,pattern:"blueNoise"})],
  ["mosaic-lite",effect("mosaicLite",{blockSize:9})],
  ["glitch",effect("glitchSlice",{intensity:.9,maxShift:18,sliceHeight:6,seed:12,evolution:15})],
  ["stretch",effect("pixelStretch",{length:64,linePos:.4,density:.7,direction:"right"})],
  ["stretch-two-stage",effect("pixelStretch",{length:180,linePos:.4,density:.7,direction:"left"})],
  ["strips",effect("pixelSortLite",{streakLength:20,intensity:.8,threshold:.2,stripWidth:6,angle:27,phase:15})],
  ["blur-down-boundary",effect("blur",{blurriness:13})],
  ["blur-down-48",effect("blur",{blurriness:48})],
  ["blur-down-200",effect("blur",{blurriness:200})],
  ["blur-down-500",effect("blur",{blurriness:500})],
  ["glow-small",effect("hyperGlow",{radius:7,threshold:.35,intensity:1.8,tint:{r:.7,g:.8,b:1,a:1}})],
  ["glow-large",effect("hyperGlow",{radius:36,threshold:.3,intensity:1.4,tint:{r:1,g:.7,b:.4,a:1}})],
  ["glow-quality",effect("hyperGlow",{radius:48,quality:.2,threshold:.25,intensity:.8})],
] as const;
export const filterPassCount=(fx:ResolvedEffect)=>fx.type==="blur"?Number(fx.props.blurriness)>12?4:2:
  fx.type==="hyperGlow"?Number(fx.props.radius??24)*Number(fx.props.quality??1)>12?6:4:
  fx.type==="pixelStretch"&&Number(fx.props.length)>127.5?2:1;

function canvas(w:number,h:number,alpha:boolean) {
  const c=document.createElement("canvas"); c.width=w;c.height=h;
  const ctx=c.getContext("2d")!;
  const grad=ctx.createLinearGradient(0,0,w,h);
  grad.addColorStop(0,alpha?"rgba(30,100,200,.32)":"#1e64c8");
  grad.addColorStop(1,alpha?"rgba(220,70,20,.82)":"#dc4614");
  ctx.fillStyle=grad;ctx.fillRect(4,6,w-8,h-12);
  ctx.fillStyle=alpha?"rgba(94,212,132,.57)":"#5ed484";ctx.fillRect(12,11,31,37);
  return c;
}
function read(c:HTMLCanvasElement) {
  const copy=document.createElement("canvas");copy.width=c.width;copy.height=c.height;
  const ctx=copy.getContext("2d")!;ctx.drawImage(c,0,0);return ctx.getImageData(0,0,c.width,c.height).data;
}
function compare(a:Uint8ClampedArray,b:Uint8ClampedArray) {
  let straightMax=0,opaqueMax=0,pmMax=0,total=0,alphaMax=0;
  for(let i=0;i<a.length;i+=4){
    for(let c=0;c<4;c++){
      const d=Math.abs(a[i+c]!-b[i+c]!);
      straightMax=Math.max(straightMax,d);
      if(a[i+3]===255&&b[i+3]===255)opaqueMax=Math.max(opaqueMax,d);
      const pm=c===3?d:Math.abs(Math.round(a[i+c]!*a[i+3]!/255)-Math.round(b[i+c]!*b[i+3]!/255));
      pmMax=Math.max(pmMax,pm);total+=pm;
      if(c===3)alphaMax=Math.max(alphaMax,d);
    }
  }
  return {straightMax,opaqueMax,pmMax,alphaMax,pmMean:total/a.length,pass:pmMax<=3&&opaqueMax<=3&&total/a.length<=.5};
}
export async function runWebGpuAdjustmentProbe(){
  const w=111,h=79;
  const makeChain=(pre:ResolvedEffect[],post:ResolvedEffect[]=[],mosaic=false):ExportChain=>({
    preFilterEffects:pre,postFilterEffects:post,preFilterStr:"",postFilterStr:"",preSvgFilters:[],postSvgFilters:[],
    rasterChain:mosaic?[{effect:effect("mosaic",{blockSize:7}),def:{} as ExportChain["rasterChain"][number]["def"]}]:[],
    region:{fxLayerW:w,fxLayerH:h,fxUseBackdropDisplace:false,fxMaxDisplaceScale:0},frame:0,
  });
  const tests=[
    ...filterFixtures.map(([name,fx])=>({name,chain:makeChain([fx]),count:filterPassCount(fx)})),
    {name:"mixed-slot-rollover",chain:makeChain(Array.from({length:9},(_,i)=>filterFixtures[i%3]![1]),[filterFixtures[5]![1],filterFixtures[0]![1]],true),count:11},
    {name:"lut-blur-rollover",chain:makeChain([filterFixtures[8]![1],filterFixtures[9]![1],filterFixtures[10]![1],filterFixtures[8]![1],filterFixtures[11]![1]], [filterFixtures[8]![1],filterFixtures[9]![1]],true),count:11},
    {name:"noise-table-rollover",chain:makeChain(Array.from({length:9},(_,i)=>filterFixtures[16+i%6]![1]),[filterFixtures[17]![1],filterFixtures[22]![1]],true),count:11},
    {name:"complex-resize-rollover",chain:makeChain([filterFixtures[29]![1],filterFixtures[34]![1],filterFixtures[31]![1]],[filterFixtures[33]![1],filterFixtures[30]![1]],true),count:22},
    {name:"zero-disabled",chain:makeChain([effect("tint",{amount:0}),{...effect("blur"),enabled:false}]),count:0},
  ];
  const g=globalThis as typeof globalThis&{__mafterWebGpuOutput?:"canvas"|"readback"};
  wg.__disposeWebGpuCompositor();g.__mafterWebGpuOutput="readback";
  if(!await wg.ensureWebGpuCompositor())return {status:"UNSUPPORTED",cases:[]};
  const cases=[];
  for(const test of tests)for(const alpha of [false,true]){
    const bg=alpha?"rgba(0,0,0,0)":"#32254a",source=canvas(w,h,alpha);
    const untreated=new WebGl2Compositor(w,h,bg);
    untreated.drawLayerBlend(source,"normal");const original=read(untreated.finish());
    const gl=new WebGl2Compositor(w,h,bg);
    gl.drawLayerBlend(source,"normal");await gl.applyAdjustment(test.chain,w,h);
    const ref=read(gl.finish());
    const gpu=new wg.WebGpuCompositor(w,h,bg);
    wg.resetWebGpuCompositorStats();
    try {
      gpu.drawLayer(source,"normal");await gpu.applyAdjustment(test.chain,w,h);await gpu.settle();
      const pix=read(gpu.finish()),stats=wg.getWebGpuCompositorStats();
      const parity=compare(ref,pix);
      const changed=compare(original,ref).pmMax>0;
      const repeat=new wg.WebGpuCompositor(w,h,bg);
      try {
        repeat.drawLayer(source,"normal");await repeat.applyAdjustment(test.chain,w,h);await repeat.settle();
        const stable=compare(pix,read(repeat.finish()));
        cases.push({name:test.name,alpha,parity,stable,changed,passes:stats.adjustmentPasses,submits:stats.submits,status:parity.pass&&stable.straightMax===0&&changed===(test.count>0)&&stats.adjustmentPasses===test.count&&stats.frames===1?"PASS":"FAIL"});
      }catch(e){repeat.abort();throw e;}
    } catch(e){gpu.abort();cases.push({name:test.name,alpha,error:String(e),status:"FAIL"});}
  }
  const unsupported=!gpuAdjustmentCapability(makeChain([effect("blur",{blurriness:501})]),"webgpu").ok;
  return {status:cases.every(c=>c.status==="PASS")&&unsupported?"PASS":"FAIL",cases,unsupported};
}
