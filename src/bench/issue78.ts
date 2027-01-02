import { runAudioExportProbe } from "./audioExportProbe";
import { runWebGpuPixelSortProbe, runWebGpuMatteProbe, runPixelSorterThroughput } from "./webGpuPixelSortProbe";
import { runWebGpuAdjustmentProbe, filterFixtures, filterPassCount } from "./webGpuAdjustmentProbe";
import { exportComposition, avcCodecString } from "../runtime/exporter";
import { demuxPackedVideo } from "../runtime/packedDemux";
import { videoFrameTiming } from "../runtime/videoFrameTiming";
import type { ExportEncodeEvent } from "../runtime/exportEncodeTelemetry";
import { retainedTextureBudget } from "../runtime/compositor/retainedSourceCache";
import { nestedResidentWarmCache } from "../runtime/compositor/nestedResidentCache";
import { WebGl2Compositor } from "../runtime/compositor/WebGL2Compositor";
import { runRasterGenerationProbe } from "./rasterGenerationProbe";
import { runResidentLayerProbe, runResidentStageProbe } from "./residentLayerProbe";
import { createProject } from "../core/createProject";
import { newObjectId } from "../core/ids";
import { defaultTransform, staticProp, vec3 } from "../core/props";
import type { BlendMode, RGBA, SceneObject } from "../core/schema";
import { MemoryFs } from "../fs/MemoryFs";
import { registerBuiltinComponents } from "../runtime/builtinComponents";
import { registerBuiltinEffects } from "../runtime/builtinEffects";
import { createCompFrameCaptureContext } from "../runtime/compFrameCapture";
import { compositeExportFrame } from "../runtime/exportComposite";
import { resolve } from "../runtime/resolve";
import * as wg from "../runtime/compositor/WebGpuCompositor";
import * as nc from "../runtime/nativeElementCapture";

registerBuiltinComponents();
registerBuiltinEffects();
const MODES = ["cpu", "cpu-native", "webgl2", "webgpu-canvas", "webgpu-readback", "native-upload", "direct"] as const;
type Mode = typeof MODES[number];
const FIXTURES = ["blend", "mosaic", "layer-raster"] as const;
type Fixture = typeof FIXTURES[number];
const SIZES = { smoke: [640, 360, 30], "1080": [1920, 1080, 60], "4k": [3840, 2160, 30] } as const;
type Size = keyof typeof SIZES;
const g = globalThis as typeof globalThis & {
  __mafterGpuCompositor?: boolean;
  __mafterWebGpuCompositor?: boolean;
  __mafterWebGpuPixelSorter?: boolean;
  __mafterWebGpuMixedSorter?: boolean;
  __mafterWebGpuMatte?: boolean;
  __mafterWebGpuLayerRaster?: boolean;
  __mafterNativeCapture?: boolean;
  __mafterWebGpuDirectInput?: boolean;
  __mafterWebGpuOutput?: "canvas" | "readback";
  __mafterGpuCompositorFrames?: number;
  __mafterGpuFilters?: boolean;
  __mafterResidentLayer?: boolean;
  __mafterResidentLayerStats?: {adopted:number;fallback:number};
  __mafterResidentExport?: boolean;
  __mafterGpuDirectSurface?: boolean;
  __mafterWorkerVideoExport?: boolean;
  __mafterAudioMixOverlap?: boolean;
  __mafterMultiRenderContext?: boolean;
  __mafterExportEncodeObserver?: (e:ExportEncodeEvent)=>void;
  __mafterResidentNested?: boolean;
  __mafterResidentNestedStats?: {prepared:number; reused?:number};
  __mafterResidentWarm?: boolean;
  __mafterResidentWarmLimitBytes?: number;
  __mafterRetainedSources?: boolean;
  __mafterResidentExportStats?: {draws:number;replays:number};
};
const button = document.querySelector<HTMLButtonElement>("#run")!;
const download = document.querySelector<HTMLButtonElement>("#download")!;
const select = document.querySelector<HTMLSelectElement>("#size")!;
const status = document.querySelector<HTMLElement>("#status")!;
const results = document.querySelector<HTMLElement>("#results")!;
const tick = () => new Promise<void>(r => setTimeout(r, 0));

function makeFixture(size: Size, fixture: Fixture, dimensions?:readonly [number,number,number]) {
  const [width, height, fps] = dimensions??SIZES[size];
  const project = createProject({ width, height, fps, durationSeconds: 1 });
  const comp = project.compositions[0]!;
  if (comp.kind !== "timeline") throw new Error("Expected timeline");
  comp.background = { r: .12, g: .1, b: .16, a: 1 };
  const layer = (z: number, color: RGBA, blendMode: BlendMode, x: number, y: number): SceneObject => {
    const start = vec3(width * x, height * y, 0);
    return {
      id: newObjectId(), name: "Solid " + z, parent: null, zOrder: z, enabled: true, inPoint: 0, outPoint: fps - 1,
      transform: { ...defaultTransform(), anchor: staticProp(vec3(width * .17, height * .2)),
        position: { value: start, keyframes: [{ frame: 0, value: start, easing: { type: "linear" } },
          { frame: fps - 1, value: vec3(start.x + width * .1, start.y, 0), easing: { type: "linear" } }] } },
      opacity: staticProp(1), blendMode,
      components: [{type: "solid", props: { color: staticProp(color), size: staticProp(vec3(width * .34, height * .4)) }}],
    };
  };
  comp.objects = [
    layer(0, {r:.85,g:.35,b:.2,a:1}, "normal", .35, .4),
    layer(1, {r:.25,g:.9,b:.65,a:.7}, "multiply", .50, .50),
    layer(2, {r:.7,g:.2,b:.9,a:.8}, "screen", .59, .6),
  ];
  comp.objects.push({
    ...layer(3, {r:1,g:1,b:1,a:1}, "normal", .5, .25),
    name: "Text", transform: {...defaultTransform(), position: staticProp(vec3(width * .3, height * .15))},
    components: [{type:"text", props: {text:"MAFTER #78", size: Math.round(height * .08)}}],
  });
  if (fixture === "layer-raster") {
    comp.objects[3]!.effects = [
      {id:newObjectId(), type:"blur", enabled:true, props:{blurriness:staticProp(6)}},
      {id:newObjectId(), type:"mosaic", enabled:true, props:{blockSize:staticProp(8)}},
    ];
  }
  if (fixture === "mosaic") comp.objects.push({
    ...layer(4, {r:1,g:1,b:1,a:1}, "normal", .5, .5),
    name: "Mosaic adjustment", components: [], isAdjustment: true, adjustmentMode: "raster",
    effects: [{id:newObjectId(), type:"mosaic", enabled:true, props:{blockSize:staticProp(16)}}],
  });
  return { project, comp };
}

function setup(mode: Mode, forceNativeReadback: boolean) {
  wg.__disposeWebGpuCompositor();
  g.__mafterGpuCompositor = mode !== "cpu" && mode !== "cpu-native";
  g.__mafterWebGpuCompositor = mode.startsWith("webgpu") || mode === "native-upload" || mode === "direct";
  g.__mafterNativeCapture = ["cpu-native", "native-upload", "direct"].includes(mode) ? undefined : false;
  g.__mafterWebGpuDirectInput = mode === "direct" ? undefined : false;
  g.__mafterWebGpuOutput = mode === "webgpu-canvas" ? "canvas" : mode === "webgpu-readback" || (forceNativeReadback && (mode === "native-upload" || mode === "direct")) ? "readback" : undefined;
}

function read(canvas: HTMLCanvasElement) {
  const c = document.createElement("canvas");
  c.width = canvas.width; c.height = canvas.height;
  const ctx = c.getContext("2d", {willReadFrequently: true})!;
  ctx.drawImage(canvas, 0, 0);
  return ctx.getImageData(0, 0, c.width, c.height).data;
}

function diff(a: Uint8ClampedArray | undefined, b: Uint8ClampedArray, width: number) {
  if (!a || a.length !== b.length) return null;
  let maxAbs = 0, total = 0, over = 0;
  let minX = width, minY = b.length / 4 / width, maxX = -1, maxY = -1;
  for (let i = 0; i < a.length; i += 4) {
    let px = 0;
    for (let c = 0; c < 4; c++) {
      const d = Math.abs(a[i+c]! - b[i+c]!);
      total += d; maxAbs = Math.max(maxAbs, d); px = Math.max(px, d);
    }
    if (px > 3) {
      over++;
      const x = i / 4 % width, y = Math.floor(i / 4 / width);
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
  }
  const mean = total / a.length;
  return {maxAbs, mean, overPixels:over, bbox:over ? {minX,minY,maxX,maxY} : null, pass:maxAbs<=3 && mean<=.5};
}

function instrumentCanvas() {
  const proto = CanvasRenderingContext2D.prototype;
  const canvas = HTMLCanvasElement.prototype;
  const get = proto.getImageData, put = proto.putImageData, blob = canvas.toBlob, data = canvas.toDataURL;
  const stats = {readCalls:0, readBytes:0, writeCalls:0, writeBytes:0, encodeCalls:0};
  proto.getImageData = function(...args: Parameters<typeof get>) {
    stats.readCalls++;
    stats.readBytes += Math.abs(args[2] * args[3]) * 4;
    return get.apply(this,args);
  };
  proto.putImageData = function(this: CanvasRenderingContext2D, ...args: Parameters<typeof put>) {
    stats.writeCalls++;
    stats.writeBytes += args[0].data.byteLength;
    return Reflect.apply(put, this, args);
  } as typeof put;
  canvas.toBlob = function(...args: Parameters<typeof blob>) { stats.encodeCalls++; return blob.apply(this,args); };
  canvas.toDataURL = function(...args: Parameters<typeof data>) { stats.encodeCalls++; return data.apply(this,args); };
  return {stats, restore() {proto.getImageData=get; proto.putImageData=put; canvas.toBlob=blob; canvas.toDataURL=data;}};
}

async function runD1Probe() {
  const seam=await runWebGpuAdjustmentProbe();
  if(seam.status==="UNSUPPORTED")return seam;
  const cases=[];
  for(const [name, fx] of [...filterFixtures,["unsupported-blur",{type:"blur",enabled:true,props:{blurriness:501}}] as const]) {
    const {project,comp}=makeFixture("smoke","mosaic");
    const layer=comp.objects.at(-1)!;
    layer.effects=[{id:newObjectId(),type:fx.type,enabled:true,props:Object.fromEntries(Object.entries(fx.props).map(([k,v])=>[k,staticProp(v)]))}];
    let baseline:Uint8ClampedArray|undefined;
    for(const mode of ["webgl2","webgpu-readback"] as const){
      g.__mafterGpuCompositor=true;g.__mafterGpuFilters=true;g.__mafterWebGpuCompositor=mode==="webgpu-readback";g.__mafterNativeCapture=false;g.__mafterWebGpuDirectInput=false;
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        ctx.renderer.renderFrame(resolve(comp,0,{expressions:ctx.evaluator}),0);
        await ctx.renderer.flushRasterEffects();await tick();
        wg.resetWebGpuCompositorStats();
        const glBefore=g.__mafterGpuCompositorFrames??0;
        const c=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,"rgba(31,26,41,1)");
        const pixels=read(c),stats=wg.getWebGpuCompositorStats();
        if(mode==="webgl2"){
          if((g.__mafterGpuCompositorFrames??0)<=glBefore)throw new Error(name+": GL fallback");
          baseline=pixels;
        } else {
          const parity=diff(baseline,pixels,ctx.nw);
          const fallback=name==="unsupported-blur", glFrames=(g.__mafterGpuCompositorFrames??0)-glBefore;
          const backendOk=fallback?stats.frames===0&&glFrames===1&&stats.adjustmentPasses===0:stats.frames===1&&stats.adjustmentPasses===filterPassCount(fx);
          cases.push({name,parity,frames:stats.frames,passes:stats.adjustmentPasses,glFrames,status:parity?.pass&&backendOk?"PASS":"FAIL"});
        }
      }finally{ctx.dispose();}
    }
  }
  return {status:seam.status==="PASS"&&cases.every(c=>c.status==="PASS")?"PASS":"FAIL",seam,production:cases};
}

async function runSorterProbe(){
  g.__mafterWebGpuPixelSorter=true;
  const seam=await runWebGpuPixelSortProbe();
  if(seam.status==="UNSUPPORTED")return seam;
  const production=[];
  for(const transparent of [false,true]){
    const {project,comp}=makeFixture("smoke","mosaic");
    comp.objects=comp.objects.filter((_,i)=>i!==3);
    const layer=comp.objects.at(-1)!;
    layer.effects=[{id:newObjectId(),type:"pixelSorter",enabled:true,props:{
      direction:staticProp("horizontal"),sortKey:staticProp("red"),maskMetric:staticProp("red"),
      thresholdLow:staticProp(0),thresholdHigh:staticProp(1),mix:staticProp(1),
    }}];
    // Exact integer-aligned opaque solids avoid upstream blend precision changing sort order.
    for(const obj of comp.objects.slice(0,-1)){obj.blendMode="normal";obj.components[0]!.props.color=staticProp({r:obj.zOrder===0?1:0,g:obj.zOrder===1?1:0,b:obj.zOrder===2?1:0,a:1});}
    let ref:Uint8ClampedArray|undefined;
    for(const mode of ["cpu","webgpu-readback"] as const){
      g.__mafterGpuCompositor=mode!=="cpu";g.__mafterGpuFilters=true;g.__mafterWebGpuCompositor=mode!=="cpu";g.__mafterNativeCapture=false;g.__mafterWebGpuDirectInput=false;
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try{
        ctx.renderer.renderFrame(resolve(comp,0,{expressions:ctx.evaluator}),0);
        await ctx.renderer.flushRasterEffects();await tick();wg.resetWebGpuCompositorStats();
        const c=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,transparent?"transparent":"#000000");
        const pixels=read(c),stats=wg.getWebGpuCompositorStats();
        if(mode==="cpu")ref=pixels;
        else{
          const parity=diff(ref,pixels,ctx.nw);
          const backendOk=stats.frames===1&&stats.pixelSortPasses===1;
          production.push({transparent,parity,stats,status:parity?.pass&&backendOk?"PASS":"FAIL"});
        }
      }finally{ctx.dispose();}
    }
  }
  return {status:seam.status==="PASS"&&production.every(c=>c.status==="PASS")?"PASS":"FAIL",seam,production};
}

/** Diagnostic metrics on a neutral backdrop, not an exact parity gate. */
function visualDiff(a:Uint8ClampedArray,b:Uint8ClampedArray){
  let total=0,large=0,alphaMax=0,max=0;
  for(let i=0;i<a.length;i+=4){
    let peak=0;
    alphaMax=Math.max(alphaMax,Math.abs(a[i+3]!-b[i+3]!));
    for(let c=0;c<3;c++){
      const x=(a[i+c]!*a[i+3]!+96*(255-a[i+3]!))/255;
      const y=(b[i+c]!*b[i+3]!+96*(255-b[i+3]!))/255;
      const d=Math.abs(x-y);total+=d;peak=Math.max(peak,d);max=Math.max(max,d);
    }
    if(peak>32)large++;
  }
  return {mean:total/(a.length/4*3),max,largeFraction:large/(a.length/4),alphaMax};
}
function visualCard(parent:HTMLElement,label:string,pixels:Uint8ClampedArray,w:number,h:number){
  const figure=document.createElement("figure");figure.style.cssText="margin:0;min-width:0;flex:1";
  const cap=document.createElement("figcaption");cap.textContent=label;
  const c=document.createElement("canvas");c.width=w;c.height=h;
  c.style.cssText="width:100%;background:#606060;border-radius:4px;display:block";
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(pixels),w,h),0,0);
  figure.append(cap,c);parent.append(figure);
}
async function runSorterVisualProbe(){
  g.__mafterWebGpuOutput="readback";
  const adapter=await navigator.gpu?.requestAdapter();
  if(!adapter||!await wg.ensureWebGpuCompositor())return {status:"UNSUPPORTED",cases:[]};
  const host=document.createElement("section");host.id="sorter-visual";
  results.before(host);
  const note=document.createElement("p");note.textContent="固定320 × 180の描画比較。REVIEWは目視確認用、完全一致・性能合格を意味しません。";host.append(note);
  const cases=[];
  const info={vendor:adapter.info.vendor,architecture:adapter.info.architecture,description:adapter.info.description,isFallbackAdapter:adapter.info.isFallbackAdapter};
  const oldMixed=g.__mafterWebGpuMixedSorter;
  try {
  for(const name of ["opaque","alpha","mixed"]){
    const {project,comp}=makeFixture("smoke","mosaic",[320,180,30]);
    if(name==="alpha")comp.background={r:0,g:0,b:0,a:0};
    const aj=comp.objects.at(-1)!;
    const sorter={id:newObjectId(),type:"pixelSorter",enabled:true,props:{
      direction:staticProp("horizontal"),sortKey:staticProp("luma"),maskMetric:staticProp("luma"),
      thresholdLow:staticProp(.12),thresholdHigh:staticProp(.92),mix:staticProp(1)}};
    const effects=name==="mixed"?[
      {id:newObjectId(),type:"blur",enabled:true,props:{blurriness:staticProp(3)}},
      sorter,
      {id:newObjectId(),type:"mosaic",enabled:true,props:{blockSize:staticProp(4)}},
      {id:newObjectId(),type:"posterize",enabled:true,props:{levels:staticProp(8)}},
    ]:[sorter];
    // Different source blends, animated positions, visible typography and transparency.
    for(const frame of [0,10]){
      const w=comp.width,h=comp.height;
      const bg=name==="alpha"?"transparent":"#1f1a29";
      const variants:Uint8ClampedArray[]=[];
      let adoption=0,passes=0,repeatMax:number|null=null;
      let preview:Uint8ClampedArray|undefined,previewPasses=0;
      for(const mode of ["input","cpu","gpu"] as const){
        status.textContent="比較中 — "+name+" / "+frame+" / "+mode;
        aj.effects=mode==="input"?[]:effects;
        const gpu=mode==="gpu";
        g.__mafterGpuCompositor=gpu;g.__mafterWebGpuCompositor=gpu;g.__mafterNativeCapture=false;
        g.__mafterWebGpuDirectInput=false;g.__mafterWebGpuOutput="readback";
        g.__mafterWebGpuPixelSorter=gpu;g.__mafterWebGpuMixedSorter=gpu&&name==="mixed";g.__mafterGpuFilters=true;
        const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
        try{
          const render=async()=>{
            ctx.renderer.renderFrame(resolve(comp,frame,{expressions:ctx.evaluator}),frame);
            await ctx.renderer.flushRasterEffects();await tick();
            return read(await compositeExportFrame(ctx.renderer,w,h,w,h,bg));
          };
          wg.resetWebGpuCompositorStats();
          const pixels=await render();variants.push(pixels);
          if(gpu){
            const stats=wg.getWebGpuCompositorStats();adoption=stats.pixelSortPasses;passes=stats.adjustmentPasses;
            repeatMax=diff(pixels,await render(),w)?.maxAbs??null;
            if(frame===0){
              // Mount a fresh live renderer, rather than reusing export-mode overlays.
              const live=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
              try{
                live.renderer.setPreviewRenderOptions({exportCompositeMode:false,exportVideoStep:false});
                wg.resetWebGpuCompositorStats();
                live.renderer.renderFrame(resolve(comp,frame,{expressions:live.evaluator}),frame);
                await live.renderer.flushRasterEffects();await tick();
                const overlay=live.renderer.getExportLayers().find(l=>l.isAdjustment)?.div.querySelector("canvas");
                if(overlay)preview=read(overlay);
                previewPasses=wg.getWebGpuCompositorStats().pixelSortPasses;
              }finally{live.dispose();}
            }
          }
        }finally{ctx.dispose();}
      }
      const [input,cpu,gpu]=variants as [Uint8ClampedArray,Uint8ClampedArray,Uint8ClampedArray];
      const title=document.createElement("h3");title.textContent=name+" / frame "+frame;host.append(title);
      const row=document.createElement("div");row.style.cssText="display:flex;gap:12px;align-items:flex-start";host.append(row);
      visualCard(row,"効果なし",input,w,h);visualCard(row,"CPU 正準",cpu,w,h);visualCard(row,"WebGPU",gpu,w,h);
      if(preview?.length===gpu.length)visualCard(row,"WebGPU live overlay",preview,w,h);
      const parity=visualDiff(cpu,gpu),cpuEffect=visualDiff(input,cpu),gpuEffect=visualDiff(input,gpu);
      const summary=document.createElement("p");summary.textContent=
        "GPU passes "+adoption+" | mean "+parity.mean.toFixed(2)+" | >32: "+(parity.largeFraction*100).toFixed(2)+"% | repeat max "+repeatMax;
      host.append(summary);
      // Report evidence without declaring visual acceptance on numeric thresholds alone.
      cases.push({name,frame,adoption,passes,repeatMax,parity,cpuEffect,gpuEffect,
        livePreview:frame===0?{passes:previewPasses,parity:preview?.length===gpu.length?visualDiff(gpu,preview):null}:null,
        status:adoption===1&&repeatMax===0&&cpuEffect.mean>0&&gpuEffect.mean>0
          &&(frame!==0||previewPasses===1&&preview?.length===gpu.length)?"REVIEW":"FAIL"});
    }
  }
  } finally {g.__mafterWebGpuMixedSorter=oldMixed;}
  return {status:cases.some(c=>c.status==="FAIL")?"FAIL":"REVIEW",width:320,height:180,adapter:info,cases};
}

async function runFinalGpuProbe(){
  const seam=await runWebGpuMatteProbe();
  if(seam.status==="UNSUPPORTED")return seam;
  const production=[];
  for(const name of ["matte-alpha","matte-luma","normal-sorter","live-adjustment"]){
    const {project,comp}=makeFixture("smoke",name==="live-adjustment"?"mosaic":"blend");
    // Deliberately use integer colors; no changing upstream blend order for the sorter fixture.
    for(const obj of comp.objects.slice(0,3))obj.blendMode="normal";
    if(name.startsWith("matte")){
      comp.objects[0]!.trackMatteMode=name==="matte-alpha"?"alpha":"lumaInverted";
    }else{
      const layer=comp.objects.at(-1)!;
      layer.effects=[{id:newObjectId(),type:"pixelSorter",enabled:true,props:{direction:staticProp("horizontal"),
        sortKey:staticProp("luma"),maskMetric:staticProp("luma"),thresholdLow:staticProp(.1),thresholdHigh:staticProp(1),mix:staticProp(1)}}];
      if(name==="live-adjustment")comp.objects=comp.objects.filter((_,i)=>i!==3);
    }
    let ref:Uint8ClampedArray|undefined;
    for(const gpu of [false,true]){
      g.__mafterGpuCompositor=gpu;g.__mafterWebGpuCompositor=gpu;g.__mafterWebGpuPixelSorter=gpu;
      g.__mafterWebGpuLayerRaster=gpu;g.__mafterWebGpuMatte=gpu;g.__mafterGpuFilters=true;g.__mafterNativeCapture=false;
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try{
        wg.resetWebGpuCompositorStats();
        if(name==="live-adjustment")ctx.renderer.setPreviewRenderOptions({exportCompositeMode:false,exportVideoStep:false});
        const frame=0;
        ctx.renderer.renderFrame(resolve(comp,frame,{expressions:ctx.evaluator}),frame);
        await ctx.renderer.flushRasterEffects();await tick();
        let c:HTMLCanvasElement;
        if(name==="live-adjustment"){
          const layer=ctx.renderer.getExportLayers().find(l=>l.isAdjustment);
          const overlay=layer?.div.querySelector("canvas");
          if(!overlay)throw new Error("live adjustment overlay missing");
          c=overlay;
        }else c=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,"rgba(31,26,41,1)");
        const pixels=read(c),stats=wg.getWebGpuCompositorStats();
        if(!gpu)ref=pixels;
        else{
          const parity=diff(ref,pixels,ctx.nw);
          const adopted=name.startsWith("matte")?stats.mattePasses>0:stats.pixelSortPasses>0;
          production.push({name,parity,stats,status:adopted&&parity?.pass?"PASS":"FAIL"});
        }
      }catch(error){production.push({name,gpu,error:String(error),status:"FAIL"});}
      finally{ctx.dispose();}
    }
  }
  return {status:seam.status==="PASS"&&production.every(c=>c.status==="PASS")?"PASS":"FAIL",seam,production};
}

async function runMode(mode: Mode, size: Size, fixture: Fixture, forceNativeReadback: boolean) {
  setup(mode, forceNativeReadback);
  const oldFilters = g.__mafterGpuFilters;
  const oldResident = g.__mafterResidentLayer;
  const oldStats = g.__mafterResidentLayerStats;
  const testResident = query.get("layerResident") === "1" && mode === "webgl2" && fixture === "layer-raster";
  g.__mafterResidentLayer = testResident;
  if (testResident) g.__mafterGpuFilters = true;
  g.__mafterResidentLayerStats = {adopted:0,fallback:0};
  const {project, comp} = makeFixture(size, fixture);
  const ctx = await createCompFrameCaptureContext(project, comp.id, new MemoryFs(), {textQuality:"precise"});
  const bg = "rgba(31,26,41,1)";
  const samples = [];
  const pixels = new Map<number, Uint8ClampedArray>();
  const frames = [0, Math.floor(comp.fps/3), Math.floor(comp.fps*2/3)];
  const render = async (frame: number) => {
    const t0 = performance.now();
    const scene = resolve(comp, frame, {expressions:ctx.evaluator});
    const t1 = performance.now();
    ctx.renderer.renderFrame(scene,frame);
    await ctx.renderer.flushRasterEffects();
    await ctx.renderer.flushVideoFrames(4000);
    await tick();
    const t2 = performance.now();
    const canvas = await compositeExportFrame(ctx.renderer, ctx.nw, ctx.nh, ctx.nw, ctx.nh, bg);
    return {canvas, resolveMs:t1-t0, renderFlushMs:t2-t1, compositeMs:performance.now()-t2};
  };
  let glStart = 0;
  const api = {readCalls:0, readBytes:0, writeCalls:0, writeBytes:0, encodeCalls:0};
  try {
    await render(0);
    wg.resetWebGpuCompositorStats(); nc.resetNativeCaptureStats();
    g.__mafterResidentLayerStats = {adopted:0,fallback:0};
    glStart = g.__mafterGpuCompositorFrames ?? 0;
    for (const frame of frames) {
      if (document.hidden) throw new Error("Tab hidden; rerun in foreground.");
      const monitor = instrumentCanvas();
      let sample;
      try { sample = await render(frame); }
      finally { monitor.restore(); for (const k of Object.keys(api) as (keyof typeof api)[]) api[k] += monitor.stats[k]; }
      const t = performance.now();
      pixels.set(frame, read(sample.canvas));
      samples.push({frame, resolveMs:sample.resolveMs, renderFlushMs:sample.renderFlushMs, compositeMs:sample.compositeMs, diagnosticReadMs:performance.now()-t});
    }
    const webgpu = wg.getWebGpuCompositorStats(), native = nc.getNativeCaptureStats();
    const glFrames = (g.__mafterGpuCompositorFrames ?? 0) - glStart;
    const expected = mode === "cpu" ? webgpu.frames===0 && glFrames===0 && native.hits===0
      : mode === "cpu-native" ? native.hits>0 && webgpu.frames===0 && glFrames===0
      : mode === "webgl2" ? glFrames>0 && webgpu.frames===0
      : webgpu.frames===frames.length && (mode === "webgpu-canvas" ? webgpu.readbackFrames===0 && webgpu.elementUploads===0 && webgpu.output==="canvas"
        : mode === "webgpu-readback" ? webgpu.readbackFrames===frames.length && webgpu.elementUploads===0
        : mode === "direct" ? webgpu.elementUploads>0 : native.hits>0 && webgpu.elementUploads===0)
        && (!forceNativeReadback || (mode !== "direct" && mode !== "native-upload") || webgpu.readbackFrames === frames.length);
    const timings = samples.map(s => s.resolveMs + s.renderFlushMs + s.compositeMs).sort((a,b)=>a-b);
    const p = (fraction:number) => timings[Math.ceil(timings.length*fraction)-1]!;
    const nonUniform = [...pixels.values()].every(data => {
      for (let i=4; i<data.length; i+=4) {
        if (data[i]!==data[0] || data[i+1]!==data[1] || data[i+2]!==data[2] || data[i+3]!==data[3]) return true;
      }
      return false;
    });
    return {pixels, metrics:{samples,p50Ms:p(.5),p95Ms:p(.95),nonUniform,webgpu,native,glFrames,canvasApi:api,residentLayer:g.__mafterResidentLayerStats,backendVerified:expected && (!testResident || g.__mafterResidentLayerStats.adopted > 0),
      // API calls are not proof of physical transfers; WebGPU RGBA lower bound excludes row padding.
      webgpuReadbackBytesLowerBound:webgpu.readbackFrames*ctx.nw*ctx.nh*4}};
  } finally { ctx.dispose(); g.__mafterGpuFilters=oldFilters; g.__mafterResidentLayer=oldResident; g.__mafterResidentLayerStats=oldStats; }
}

/** Same C1 snapshot reference vs actual C2 dispatcher, including invalidated lease replay. */
async function runResidentExportProbe() {
  const old={layer:g.__mafterResidentLayer,filters:g.__mafterGpuFilters,direct:g.__mafterResidentExport,stats:g.__mafterResidentExportStats};
  setup("webgl2",false);
  g.__mafterResidentLayer=true; g.__mafterGpuFilters=true;
  const cases=[];
  try {
    for(const name of ["mixed","clipped","normal","fractional","opacity","rotation","scale","mirrored","shrink","released","released-scale"] as const) {
      g.__mafterResidentExport=true;
      const {project,comp}=makeFixture("smoke","layer-raster");
      if(name==="clipped") comp.objects[3]!.transform.position=staticProp(vec3(-40,55,0));
      if(name==="fractional") comp.objects[3]!.transform.position=staticProp(vec3(192.5,54,0));
      if(name==="rotation") comp.objects[3]!.transform.rotation=staticProp(vec3(0,0,20));
      if(name==="scale" || name==="released-scale") comp.objects[3]!.transform.scale=staticProp(vec3(1.5,1.25,1));
      if(name==="shrink") comp.objects[3]!.transform.scale=staticProp(vec3(.5,.5,1));
      if(name==="mirrored") comp.objects[3]!.transform.scale=staticProp(vec3(-1,1,1));
      if(name==="released-scale") comp.objects[3]!.transform.position=staticProp(vec3(192.5,54.5,0));
      if(name==="opacity" || name.startsWith("released")) comp.objects[3]!.opacity=staticProp(.5);
      if(name==="normal") for(const obj of comp.objects) obj.blendMode="normal";
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        ctx.renderer.renderFrame(resolve(comp,0,{expressions:ctx.evaluator}),0);
        await ctx.renderer.flushRasterEffects();
        const layer=ctx.renderer.getExportLayers().find(l=>l.residentLayer)?.residentLayer;
        const unsupported=name==="rotation" || name==="shrink";
        if(unsupported===Boolean(layer)) throw new Error(name+": unexpected eligibility");
        g.__mafterWebGpuCompositor=true;
        try {if(ctx.renderer.getExportLayers().some(l=>l.residentLayer)) throw new Error(name+": GL descriptor leaked to WebGPU");}
        finally {g.__mafterWebGpuCompositor=false;}
        const bg="rgba(31,26,41,1)";
        g.__mafterResidentExport=false;
        const referenceMonitor=instrumentCanvas();
        let referenceCanvas:HTMLCanvasElement;
        try {referenceCanvas=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,bg);}
        finally {referenceMonitor.restore();}
        const reference=read(referenceCanvas);
        g.__mafterResidentExport=true;
        if(name.startsWith("released")) layer!.lease.release();
        const monitor=instrumentCanvas();
        g.__mafterResidentExportStats={draws:0,replays:0};
        let result:HTMLCanvasElement;
        try {result=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,bg);}
        finally {monitor.restore();}
        const parity=diff(reference,read(result),ctx.nw)!;
        const stats={...g.__mafterResidentExportStats};
        if(unsupported ? stats.draws!==0 || stats.replays!==0 : name.startsWith("released") ? stats.draws!==0 || stats.replays!==1 : stats.draws!==1 || stats.replays!==0)
          throw new Error(name+": direct adoption mismatch "+JSON.stringify(stats));
        if(!parity.pass) throw new Error(name+": parity "+JSON.stringify(parity));
        if(layer) {
          // Request a new generation. The old descriptor's texture must be gone; its snapshot remains.
          ctx.renderer.renderFrame(resolve(comp,1,{expressions:ctx.evaluator}),1);
          await ctx.renderer.flushRasterEffects();
          const gl=new WebGl2Compositor(ctx.nw,ctx.nh,bg);
          try {if(gl.drawResidentLayerAt(layer.lease,layer.x,layer.y)) throw new Error(name+": previous lease survived new request");}
          finally {gl.finish();}
          const newLayer=ctx.renderer.getExportLayers().find(l=>l.residentLayer)?.residentLayer;
          if(!newLayer) throw new Error(name+": new lease missing");
          ctx.renderer.dispose();
          const afterDispose=new WebGl2Compositor(ctx.nw,ctx.nh,bg);
          try {if(afterDispose.drawResidentLayerAt(newLayer.lease,newLayer.x,newLayer.y)) throw new Error(name+": lease survived dispose");}
          finally {afterDispose.finish();}
        }
        cases.push({name,status:"PASS",stats,canvasApi:monitor.stats,referenceCanvasApi:referenceMonitor.stats,parity});
      } finally {ctx.dispose();}
    }
    return {status:"PASS",cases};
  } finally {g.__mafterResidentLayer=old.layer;g.__mafterGpuFilters=old.filters;g.__mafterResidentExport=old.direct;g.__mafterResidentExportStats=old.stats;}
}

async function runNestedResidentProbe() {
  const old={nested:g.__mafterResidentNested, direct:g.__mafterResidentExport, retained:g.__mafterRetainedSources, stats:g.__mafterResidentExportStats, nestedStats:g.__mafterResidentNestedStats, warm:g.__mafterResidentWarm, warmLimit:g.__mafterResidentWarmLimitBytes};
  setup("webgl2",false);
  g.__mafterResidentExport=true;
  g.__mafterRetainedSources=false;
  const cases=[];
  try {
    for (const name of ["one","depth2","siblings","different-size","transparent","opacity-fallback","background-fallback","unsupported-fallback","budget-fallback"] as const) {
      const {project,comp}=makeFixture("smoke","blend");
      const child=makeFixture("smoke","mosaic").comp;
      // A partial-alpha child with asymmetric geometry, adjustment and mixed layers.
      child.background=name==="transparent"?undefined:{r:.12,g:.2,b:.3,a:name==="background-fallback"?.5:1};
      if(name==="different-size") {child.width=384;child.height=216;}
      if(name==="unsupported-fallback") child.objects[4]!.effects=[{id:newObjectId(),type:"pixelSorter",enabled:true,props:{}}];
      project.compositions.push(child);
      const host=(id:string,x:number,y:number): SceneObject => ({
        id:newObjectId(),name:"Nested",parent:null,zOrder:5,enabled:true,inPoint:0,outPoint:29,
        transform:{...defaultTransform(),position:staticProp(vec3(x,y,0))},
        opacity:staticProp(1),blendMode:"normal",components:[{type:"comp",props:{compId:id,trimStart:0}}],
      });
      let childId=child.id;
      if (name==="depth2") {
        const middle=makeFixture("smoke","blend").comp;
        middle.objects=[host(child.id,32,16)]; middle.background=undefined;
        project.compositions.push(middle); childId=middle.id;
      }
      const first=host(childId,-24,12);
      if(name==="opacity-fallback") first.opacity=staticProp(.5);
      comp.objects.push(first);
      if(name==="siblings") {const second=host(child.id,90,66);second.zOrder=6;comp.objects.push(second);}
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        ctx.renderer.renderFrame(resolve(comp,0,{expressions:ctx.evaluator}),0);
        await ctx.renderer.flushRasterEffects();
        if (!ctx.renderer.hasNestedComposite()) throw new Error(name+": missing recursive metadata");
        const bg="rgba(31,26,41,1)";
        g.__mafterResidentNested=false;
        const refMonitor=instrumentCanvas();
        let ref:HTMLCanvasElement;
        try {ref=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,bg);}
        finally {refMonitor.restore();}
        const expected=read(ref);
        const before=retainedTextureBudget.bytes;
        const hold=name==="budget-fallback" ? retainedTextureBudget.reserve(retainedTextureBudget.limit-before) : null;
        if(name==="budget-fallback" && !hold) throw new Error("budget pressure setup failed");
        g.__mafterResidentNested=true;
        g.__mafterResidentExportStats={draws:0,replays:0};g.__mafterResidentNestedStats={prepared:0};
        const monitor=instrumentCanvas();
        let actual:HTMLCanvasElement;
        try {actual=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,bg);}
        finally {monitor.restore();hold?.();}
        const parity=diff(expected,read(actual),ctx.nw)!;
        const prepared=g.__mafterResidentNestedStats.prepared;
        const draws=g.__mafterResidentExportStats.draws;
        const wanted=name==="depth2" || name==="siblings" ? 2 : name.endsWith("fallback") ? 0 : 1;
        if (prepared!==wanted || draws!==wanted || retainedTextureBudget.bytes!==before) throw new Error(name+": adoption/lifetime "+JSON.stringify({prepared,draws,wanted,before,after:retainedTextureBudget.bytes}));
        if (!parity.pass) throw new Error(name+": parity "+JSON.stringify(parity));
        if (wanted && (monitor.stats.readCalls!==0 || monitor.stats.writeCalls!==0 || monitor.stats.encodeCalls!==0
          || refMonitor.stats.encodeCalls===0)) throw new Error(name+": intermediate Canvas2D/encode regression");
        cases.push({name,status:"PASS",prepared,draws,parity,canvasApi:monitor.stats,referenceCanvasApi:refMonitor.stats,budgetBefore:before,budgetAfter:retainedTextureBudget.bytes});
      } finally {ctx.dispose();}
    }
    // C3 warm reuse (opt-in `__mafterResidentWarm`). Each case leaves cache and retained budget clean.
    type WarmCtx = Awaited<ReturnType<typeof createCompFrameCaptureContext>>;
    const warmFixture = () => {
      const {project,comp}=makeFixture("smoke","blend");
      const child=makeFixture("smoke","mosaic").comp;
      child.background={r:.12,g:.2,b:.3,a:1};
      project.compositions.push(child);
      comp.objects.push({
        id:newObjectId(),name:"Nested",parent:null,zOrder:5,enabled:true,inPoint:0,outPoint:29,
        transform:{...defaultTransform(),position:staticProp(vec3(-24,12,0))},
        opacity:staticProp(1),blendMode:"normal",components:[{type:"comp",props:{compId:child.id,trimStart:0}}],
      });
      return {project,comp,child};
    };
    const renderAt=async(ctx:WarmCtx,comp:ReturnType<typeof makeFixture>["comp"],frame:number)=>{
      ctx.renderer.renderFrame(resolve(comp,frame,{expressions:ctx.evaluator}),frame);
      await ctx.renderer.flushRasterEffects();
    };
    const shoot=async(ctx:WarmCtx,warm:boolean,bg:string)=>{
      g.__mafterResidentNested=warm; g.__mafterResidentWarm=warm;
      const monitor=instrumentCanvas();
      let canvas:HTMLCanvasElement;
      try { canvas=await compositeExportFrame(ctx.renderer,ctx.nw,ctx.nh,ctx.nw,ctx.nh,bg); }
      finally { monitor.restore(); }
      return {canvas,pixels:read(canvas),api:monitor.stats};
    };
    const nestedStats=()=>({
      ...(g.__mafterResidentNestedStats??{prepared:0}),
      draws:g.__mafterResidentExportStats?.draws??0, replays:g.__mafterResidentExportStats?.replays??0,
      budget:retainedTextureBudget.bytes,
    });
    const warmBg="rgba(31,26,41,1)";
    const warmCase=async (name:string, run:()=>Promise<Record<string,unknown>>)=>{
      nestedResidentWarmCache.clear();
      const result=await run();
      cases.push({name,status:"PASS",...result});
    };
    await warmCase("warm-repeat",async()=>{
      const {project,comp,child}=warmFixture();
      const textureBytes=child.width*child.height*4;
      const entryBytes=textureBytes*2;
      const before=retainedTextureBudget.bytes;
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        await renderAt(ctx,comp,0);
        if(!ctx.renderer.hasNestedComposite()) throw new Error("warm-repeat: missing recursive metadata");
        const ref=await shoot(ctx,false,warmBg);
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        const first=await shoot(ctx,true,warmBg);
        const afterFirst=nestedStats();
        const second=await shoot(ctx,true,warmBg);
        const afterSecond=nestedStats();
        const parity=diff(ref.pixels,first.pixels,ctx.nw)!;
        const repeat=diff(first.pixels,second.pixels,ctx.nw)!;
        if(afterFirst.prepared!==1||(afterFirst.reused??0)!==0) throw new Error("warm-repeat: first composite was not a fresh prepare "+JSON.stringify(afterFirst));
        if(afterSecond.prepared!==1||(afterSecond.reused??0)!==1) throw new Error("warm-repeat: second composite did not reuse "+JSON.stringify(afterSecond));
        if(!parity.pass||repeat.maxAbs!==0) throw new Error("warm-repeat: parity "+JSON.stringify({parity,repeat}));
        if(first.api.readCalls||first.api.writeCalls||first.api.encodeCalls||second.api.readCalls||second.api.writeCalls||second.api.encodeCalls||ref.api.encodeCalls===0)
          throw new Error("warm-repeat: unexpected Canvas2D/encode work "+JSON.stringify({first:first.api,second:second.api,ref:ref.api}));
        if(afterFirst.budget!==before+textureBytes||afterSecond.budget!==afterFirst.budget)
          throw new Error("warm-repeat: cache budget "+JSON.stringify({before,afterFirst:afterFirst.budget,afterSecond:afterSecond.budget,textureBytes,entryBytes}));
        const entries=nestedResidentWarmCache.stats().entries;
        if(entries!==1) throw new Error("warm-repeat: cache entries "+entries);
        ctx.renderer.dispose();
        if(retainedTextureBudget.bytes!==before||nestedResidentWarmCache.stats().entries!==0)
          throw new Error("warm-repeat: dispose leaked "+JSON.stringify({budget:retainedTextureBudget.bytes,before,entries:nestedResidentWarmCache.stats().entries}));
        return {parity,repeat,afterFirst,afterSecond,canvasApi:second.api,referenceCanvasApi:ref.api,budgetBefore:before,budgetAfter:afterSecond.budget,dispose:"PASS"};
      } finally {ctx.dispose();}
    });
    await warmCase("warm-frame",async()=>{
      const {project,comp,child}=warmFixture();
      const textureBytes=child.width*child.height*4;
      const before=retainedTextureBudget.bytes;
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        await renderAt(ctx,comp,0);
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        await shoot(ctx,true,warmBg);
        const frame0=nestedStats();
        await renderAt(ctx,comp,1);
        const ref=await shoot(ctx,false,warmBg);
        const reset={prepared:g.__mafterResidentNestedStats?.prepared??0,reused:g.__mafterResidentNestedStats?.reused??0};
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        const second=await shoot(ctx,true,warmBg);
        const frame1=nestedStats();
        const parity=diff(ref.pixels,second.pixels,ctx.nw)!;
        const entries=nestedResidentWarmCache.stats().entries;
        if(frame0.prepared!==1||(frame0.reused??0)!==0) throw new Error("warm-frame: frame0 prepare "+JSON.stringify(frame0));
        // Turning warm off for the reference clears nothing, so frame1 must still be a fresh prepare.
        if(reset.prepared!==1||(reset.reused??0)!==0) throw new Error("warm-frame: reference composite affected cache "+JSON.stringify(reset));
        if(frame1.prepared!==1||(frame1.reused??0)!==0) throw new Error("warm-frame: stale reuse across frames "+JSON.stringify(frame1));
        if(!parity.pass) throw new Error("warm-frame: parity "+JSON.stringify(parity));
        if(entries!==1) throw new Error("warm-frame: superseded entry kept "+entries);
        if(frame1.budget!==before+textureBytes) throw new Error("warm-frame: budget "+JSON.stringify({before,after:frame1.budget,textureBytes}));
        return {parity,frame0,frame1,canvasApi:second.api,budgetBefore:before,budgetAfter:frame1.budget};
      } finally {ctx.dispose();}
    });
    await warmCase("warm-epoch",async()=>{
      const {project,comp}=warmFixture();
      const before=retainedTextureBudget.bytes;
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        await renderAt(ctx,comp,0);
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        await shoot(ctx,true,warmBg);
        const first=nestedStats();
        // Bump a renderer epoch without changing the child frame; the key must change.
        ctx.renderer.setCompEvaluators(new Map());
        await renderAt(ctx,comp,0);
        const ref=await shoot(ctx,false,warmBg);
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        const second=await shoot(ctx,true,warmBg);
        const after=nestedStats();
        const parity=diff(ref.pixels,second.pixels,ctx.nw)!;
        if(first.prepared!==1||(first.reused??0)!==0) throw new Error("warm-epoch: first prepare "+JSON.stringify(first));
        if(after.prepared!==1||(after.reused??0)!==0) throw new Error("warm-epoch: stale reuse across epoch "+JSON.stringify(after));
        if(!parity.pass) throw new Error("warm-epoch: parity "+JSON.stringify(parity));
        if(nestedResidentWarmCache.stats().entries!==1) throw new Error("warm-epoch: entries "+JSON.stringify(nestedResidentWarmCache.stats()));
        return {parity,first,after,canvasApi:second.api,budgetBefore:before,budgetAfter:after.budget};
      } finally {ctx.dispose();}
    });
    await warmCase("warm-evict",async()=>{
      const firstFixture=warmFixture();
      const textureBytes=firstFixture.child.width*firstFixture.child.height*4;
      const entryBytes=textureBytes*2; // cache accounting: texture + snapshot
      g.__mafterResidentWarmLimitBytes=entryBytes+64; // room for exactly one child result
      nestedResidentWarmCache.clear();
      const evictionsBefore=nestedResidentWarmCache.stats().evictions;
      const before=retainedTextureBudget.bytes;
      const ctxA=await createCompFrameCaptureContext(firstFixture.project,firstFixture.comp.id,new MemoryFs(),{textQuality:"precise"});
      const secondFixture=warmFixture();
      const ctxB=await createCompFrameCaptureContext(secondFixture.project,secondFixture.comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        await renderAt(ctxA,firstFixture.comp,0);
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        const a=await shoot(ctxA,true,warmBg);
        const afterA={...nestedStats(),entries:nestedResidentWarmCache.stats().entries};
        await renderAt(ctxB,secondFixture.comp,0);
        g.__mafterResidentExportStats={draws:0,replays:0}; g.__mafterResidentNestedStats={prepared:0,reused:0};
        const b=await shoot(ctxB,true,warmBg);
        const stats=nestedResidentWarmCache.stats();
        const afterB={...nestedStats(),entries:stats.entries};
        if(afterA.prepared!==1||afterA.entries!==1||afterA.budget!==before+textureBytes)
          throw new Error("warm-evict: first entry "+JSON.stringify({afterA,textureBytes,entryBytes}));
        if(afterB.prepared!==1||afterB.entries!==1||stats.evictions<=evictionsBefore||afterB.budget!==before+textureBytes)
          throw new Error("warm-evict: LRU eviction "+JSON.stringify({afterB,stats,textureBytes,entryBytes,before}));
        if(a.api.encodeCalls||b.api.encodeCalls) throw new Error("warm-evict: unexpected encode");
        ctxA.renderer.dispose();
        ctxB.renderer.dispose();
        if(retainedTextureBudget.bytes!==before||nestedResidentWarmCache.stats().entries!==0)
          throw new Error("warm-evict: dispose leaked "+JSON.stringify({budget:retainedTextureBudget.bytes,before,entries:nestedResidentWarmCache.stats().entries}));
        return {first:afterA,second:afterB,cache:{entries:stats.entries,bytes:stats.bytes,limit:entryBytes+64},evictions:stats.evictions-evictionsBefore,budgetBefore:before,budgetAfter:retainedTextureBudget.bytes};
      } finally {ctxA.dispose(); ctxB.dispose(); delete g.__mafterResidentWarmLimitBytes;}
    });
    return {status:"PASS",cases};
  } finally {
    g.__mafterResidentNested=old.nested;g.__mafterResidentExport=old.direct;g.__mafterRetainedSources=old.retained;g.__mafterResidentExportStats=old.stats;g.__mafterResidentNestedStats=old.nestedStats;
    g.__mafterResidentWarm=old.warm;g.__mafterResidentWarmLimitBytes=old.warmLimit;
    nestedResidentWarmCache.clear();
  }
}

async function runCodecProbe(size:Size) {
  const fps=30000/1001, start=3, count=8;
  const {project,comp}=makeFixture(size,"layer-raster");
  comp.fps=fps;
  const width=comp.width,height=comp.height;
  const cases=[];
  const old={direct:g.__mafterGpuDirectSurface,worker:g.__mafterWorkerVideoExport,multi:g.__mafterMultiRenderContext,observer:g.__mafterExportEncodeObserver,layer:g.__mafterResidentLayer,resident:g.__mafterResidentExport,filters:g.__mafterGpuFilters};
  let reference:Uint8ClampedArray[]|null=null;
  try {
    for (const name of ["window-copy","window-direct","worker-direct","worker-error-fallback","multi-context","mp4-direct","mp4-worker"] as const) {
      const format=name.startsWith("mp4")?"mp4":"webm";
      const codec=format==="mp4"?avcCodecString(width,height,fps):"vp09.00.10.08";
      if (typeof VideoEncoder==="undefined" || typeof VideoDecoder==="undefined" || !(await VideoEncoder.isConfigSupported({codec,width,height,framerate:fps,bitrate:8_000_000})).supported) {
        cases.push({name,status:"UNSUPPORTED",reason:"WebCodecs config unavailable"});continue;
      }
      setup("webgl2",false);
      g.__mafterGpuDirectSurface=name!=="window-copy";
      g.__mafterWorkerVideoExport=name==="worker-direct" || name==="mp4-worker" || name==="worker-error-fallback";
      g.__mafterMultiRenderContext=name==="multi-context";
      if(name==="multi-context") g.__mafterGpuCompositor=false;
      g.__mafterResidentLayer=name!=="multi-context";g.__mafterResidentExport=name!=="multi-context";g.__mafterGpuFilters=true;
      g.__mafterResidentExportStats={draws:0,replays:0};
      const events:ExportEncodeEvent[]=[];
      g.__mafterExportEncodeObserver=e=>events.push(e);
      const monitor=instrumentCanvas();
      const begin=performance.now();
      const RealWorker=globalThis.Worker;
      if(name==="worker-error-fallback") globalThis.Worker=class extends RealWorker {
        constructor(url:string|URL,options?:WorkerOptions) {
          if(String(url).includes("videoExport.worker")) throw new Error("injected worker initialization failure");
          super(url,options);
        }
      };
      const abort=new AbortController();
      const timer=setTimeout(()=>abort.abort(),120000);
      let result;
      try {result=await exportComposition(project,comp.id,new MemoryFs(),{range:[start,start+count],fps,scale:1,format,alpha:false,textRenderMode:"precise"},()=>{},abort.signal);}
      finally {clearTimeout(timer);monitor.restore();g.__mafterExportEncodeObserver=undefined;globalThis.Worker=RealWorker;}
      const wallMs=performance.now()-begin;
      if(result.format!==format) throw new Error(name+": fell back to "+result.format+" "+result.fallbackReason);
      const inputs=events.filter(e=>e.kind==="input"), queues=events.filter(e=>e.kind==="queue"),stages=events.filter(e=>e.kind==="stage");
      if(stages.length!==count || stages.map(e=>e.frame).sort((a,b)=>a-b).some((f,i)=>f!==start+i)) throw new Error(name+": readiness stage mismatch");
      const stageTotals=stages.reduce((a,e)=>({renderMs:a.renderMs+e.renderMs,rasterMs:a.rasterMs+e.rasterMs,mediaMs:a.mediaMs+e.mediaMs,yieldMs:a.yieldMs+e.yieldMs,compositeMs:a.compositeMs+e.compositeMs}),{renderMs:0,rasterMs:0,mediaMs:0,yieldMs:0,compositeMs:0});
      if(inputs.length!==count || inputs.some((e,i)=>e.fi!==i || e.timestamp!==videoFrameTiming(i,fps).timestamp || e.duration!==videoFrameTiming(i,fps).duration)) throw new Error(name+": incorrect input frame timing");
      const direct=inputs.filter(e=>e.gpuSurface).length,sink=name==="worker-direct" || name==="mp4-worker"?"worker":"window";
      if(inputs.some(e=>e.sink!==sink) || queues.some(e=>e.sink!==sink || e.depth>(sink==="worker"?3:7))) throw new Error(name+": sink/queue mismatch");
      if(name==="window-copy" || name==="multi-context") {if(direct!==0) throw new Error(name+": expected stable 2D input");}
      else if(direct!==count || g.__mafterResidentExportStats.draws===0) throw new Error(name+": required resident/GPU input not adopted");
      const stream=await demuxPackedVideo(new Uint8Array(await result.blob.arrayBuffer()),result.blob.type);
      if(stream.frameCount!==count || stream.codedWidth!==width || stream.codedHeight!==height) throw new Error(name+": mux frame count/dimensions mismatch");
      // WebM timecode ticks are 1ms; exact microsecond timing is checked at the input above.
      const timestampError=Math.max(...stream.chunks.map(c=>c.timestamp).sort((a,b)=>a-b).map((pts,i)=>Math.abs(pts-videoFrameTiming(i,fps).timestamp)));
      if(timestampError>1000) throw new Error(name+": mux PTS error "+timestampError);
      let decodeError:Error|null=null;
      const decoded:Uint8ClampedArray[]=[];
      const diagnosticWidth=Math.min(width,640),diagnosticHeight=Math.round(height*diagnosticWidth/width);
      const decoder=new VideoDecoder({output:f=>{
        try {
          const c=document.createElement("canvas");c.width=diagnosticWidth;c.height=diagnosticHeight;
          const ctx=c.getContext("2d")!;ctx.drawImage(f,0,0,diagnosticWidth,diagnosticHeight);
          decoded.push(ctx.getImageData(0,0,diagnosticWidth,diagnosticHeight).data);
        } finally {f.close();}
      },error:e=>{decodeError=e;}});
      try {
        decoder.configure({codec:stream.codec,codedWidth:width,codedHeight:height,...(stream.description?{description:new Uint8Array(stream.description)}:{})});
        for(const chunk of stream.chunks) decoder.decode(new EncodedVideoChunk({type:chunk.keyFrame?"key":"delta",timestamp:chunk.timestamp,data:new Uint8Array(chunk.data)}));
        await decoder.flush();
        if(decodeError || decoded.length!==count) throw new Error(name+": decode failed "+decodeError);
      } finally {if(decoder.state!=="closed")decoder.close();}
      const changed=diff(decoded[0],decoded[count-1]!,diagnosticWidth)!;
      if(changed.maxAbs<10) throw new Error(name+": decoded animation did not change");
      let decodedParity=null;
      if(name==="window-copy") reference=decoded;
      else if(reference && (name==="window-direct" || name==="worker-direct" || name==="worker-error-fallback")) {
        const comparisons=decoded.map((pixels,i)=>diff(reference![i],pixels,diagnosticWidth)!);
        decodedParity={maxAbs:Math.max(...comparisons.map(d=>d.maxAbs)),mean:Math.max(...comparisons.map(d=>d.mean))};
        // Same codec/quality, decoded lossy differences are diagnostic, never the raw pixel gate.
        if(decodedParity.mean>1) throw new Error(name+": decoded mean difference "+JSON.stringify(decodedParity));
      }
      cases.push({name,status:"PASS",wallMs,bytes:result.blob.size,inputFrames:inputs.length,gpuInputs:direct,sink,queuePeak:Math.max(0,...queues.map(e=>e.depth)),queueWaitMs:queues.reduce((n,e)=>n+e.waitMs,0),stageTotals,timestampError,decodedFrames:decoded.length,diagnosticWidth,diagnosticHeight,decodedParity,canvasApi:monitor.stats,resident:g.__mafterResidentExportStats,first:inputs[0],last:inputs.at(-1)});
    }
    return {status:cases.some(c=>c.status==="PASS")?"PASS":"UNSUPPORTED",fps,start,count,cases};
  } finally {
    g.__mafterGpuDirectSurface=old.direct;g.__mafterWorkerVideoExport=old.worker;g.__mafterMultiRenderContext=old.multi;g.__mafterExportEncodeObserver=old.observer;g.__mafterResidentLayer=old.layer;g.__mafterResidentExport=old.resident;g.__mafterGpuFilters=old.filters;
  }
}

function diagnosticWave():Uint8Array<ArrayBuffer>{
  const rate=48000,n=rate;
  const bytes=new Uint8Array(44+n*2),v=new DataView(bytes.buffer);
  const tag=(offset:number,value:string)=>bytes.set(new TextEncoder().encode(value),offset);
  tag(0,"RIFF");v.setUint32(4,bytes.length-8,true);tag(8,"WAVE");tag(12,"fmt ");
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,rate,true);v.setUint32(28,rate*2,true);v.setUint16(32,2,true);v.setUint16(34,16,true);
  tag(36,"data");v.setUint32(40,n*2,true);
  // Known non-musical signal burst after subrange start; silent before/after.
  for(let i=0;i<n;i++)if(i>=rate*.17&&i<rate*.24)v.setInt16(44+i*2,Math.round(9000*Math.sin(i*.075)),true);
  return bytes;
}

async function runAudioMuxProbe(){
  if(typeof AudioEncoder==="undefined"||typeof OfflineAudioContext==="undefined"||typeof VideoEncoder==="undefined")
    return {status:"UNSUPPORTED",cases:[]};
  if(!(await AudioEncoder.isConfigSupported({codec:"opus",numberOfChannels:2,sampleRate:48000,bitrate:192000})).supported)
    return {status:"UNSUPPORTED",cases:[]};
  const fps=30000/1001,start=3,count=8,cases=[];
  const {project,comp}=makeFixture("smoke","blend");comp.fps=fps;
  const asset=newObjectId(),outside=newObjectId(),path="assets/audio-test.wav",other="assets/outside.wav";
  project.assets.push({id:asset,path,kind:"audio"},{id:outside,path:other,kind:"audio"});
  for(const [id,inPoint,outPoint,gain] of [[asset,0,30,.5],[asset,0,30,.5],[outside,15,25,1]] as const){
    comp.objects.push({id:newObjectId(),name:"diagnostic audio",zOrder:comp.objects.length,parent:null,enabled:true,inPoint,outPoint,
      transform:defaultTransform(),opacity:staticProp(1),components:[{type:"audio",props:{asset:id,gain,trimStart:0,autoFade:false}}]});
  }
  const old=g.__mafterAudioMixOverlap;
  try{
    for(const overlap of [false,true]){
      const fs=new MemoryFs();await fs.write(path,diagnosticWave());await fs.write(other,diagnosticWave());
      const read=fs.read.bind(fs),reads:Record<string,number>={};
      fs.read=async p=>{reads[p]=(reads[p]??0)+1;return read(p);};
      setup("cpu",false);g.__mafterAudioMixOverlap=overlap;g.__mafterWorkerVideoExport=false;g.__mafterMultiRenderContext=false;
      const t0=performance.now(),result=await exportComposition(project,comp.id,fs,{range:[start,start+count],fps,scale:.5,format:"webm",alpha:false,textRenderMode:"precise"},()=>{});
      const wallMs=performance.now()-t0;
      if(result.format!=="webm")throw new Error("A/V export fallback "+result.fallbackReason);
      const bytes=await result.blob.arrayBuffer();
      const stream=await demuxPackedVideo(new Uint8Array(bytes),result.blob.type);
      const decoded=await new OfflineAudioContext(2,1,48000).decodeAudioData(bytes.slice(0));
      const s=decoded.getChannelData(0);
      const rms=(lo:number,hi:number)=>{let energy=0,n=0;for(let i=Math.round(lo*48000);i<Math.min(s.length,Math.round(hi*48000));i++){energy+=s[i]!**2;n++;}return Math.sqrt(energy/Math.max(1,n));};
      const silentBefore=rms(.005,.035),signal=rms(.09,.12),silentAfter=rms(.18,.23);
      const timestamps=stream.chunks.map(c=>c.timestamp);
      const ptsError=Math.max(...timestamps.map((t,i)=>Math.abs(t-videoFrameTiming(i,fps).timestamp)));
      const durationErrorMs=Math.abs(decoded.duration-count/fps)*1000;
      const ok=reads[path]===1&&!reads[other]&&stream.frameCount===count&&ptsError<=1000&&durationErrorMs<=45&&signal>.03&&silentBefore<.015&&silentAfter<.015;
      cases.push({overlap,status:ok?"PASS":"FAIL",reads,videoFrames:stream.frameCount,ptsError,durationErrorMs,silentBefore,signal,silentAfter,decodedSamples:decoded.length,wallMs});
    }
  } catch(error){cases.push({status:"FAIL",reason:String(error)});}
  finally{g.__mafterAudioMixOverlap=old;}
  return {status:cases.every(c=>c.status==="PASS")?"PASS":"FAIL",fps,start,count,cases};
}

let json = "";
async function run() {
  button.disabled=true; select.disabled=true; download.disabled=true;
  results.textContent="";document.querySelector("#sorter-visual")?.remove();
  const size = select.value as Size;
  const requestedFixture = query.get("fixture");
  const requestedMode = query.get("mode");
  const fixtures = FIXTURES.filter(f => !FIXTURES.some(known => known === requestedFixture) || f === requestedFixture);
  const modes = MODES.filter(m => !MODES.some(known => known === requestedMode) || m === requestedMode || m === "cpu" || m === "cpu-native");
  const forceNativeReadback = query.get("readback") === "1";
  const selection = {fixtures,modes,forceNativeReadback};
  const report: {version:string; timestamp:string; size:Size; dimensions:readonly number[]; userAgent:string; adapter:unknown; selection:typeof selection; rows:unknown[]} = {
    version:"issue78-v4",timestamp:new Date().toISOString(),size,dimensions:SIZES[size],
    userAgent:navigator.userAgent,adapter:null,selection,rows:[],
  };
  try {
    if(query.get("sortervisual")==="1"){
      const result=await runSorterVisualProbe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — visual review";return;
    }
    if(query.get("audioav")==="1"){
      const result=await runAudioMuxProbe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — A/V mux";return;
    }
    if(query.get("audio")==="1"){
      const result=await runAudioExportProbe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — audio codec";return;
    }
    if(query.get("finalgpu")==="1"){
      const result=await runFinalGpuProbe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — matte / preview";return;
    }
    if(query.get("sorterperf")==="1"){
      const [w,h,fps]=SIZES[size];if(query.get("readback")==="1")g.__mafterWebGpuOutput="readback";
      const result=await runPixelSorterThroughput(w,h,fps);report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — sorter throughput";return;
    }
    if(query.get("sorter") === "1"){
      const result=await runSorterProbe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — PixelSorter";return;
    }
    if(query.get("d1") === "1") {
      const result=await runD1Probe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — D1";return;
    }
    if(query.get("codec") === "1") {
      const result=await runCodecProbe(size);report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — codec";return;
    }
    if(query.get("c3") === "1") {
      const result=await runNestedResidentProbe();report.rows.push(result);results.textContent=JSON.stringify(result,null,2);status.textContent="計測終了 — nested resident";return;
    }
    if(query.get("c2") === "1") {
      const result=await runResidentExportProbe();
      report.rows.push(result);
      results.textContent=JSON.stringify(result,null,2);
      status.textContent="計測終了 — resident export";
      return;
    }
    if (query.get("generation") === "1") {
      setup("cpu",false);
      g.__mafterResidentLayer=false;
      const result=await runRasterGenerationProbe(async adjustment => {
        const {project,comp}=makeFixture("smoke",adjustment?"mosaic":"layer-raster");
        const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
        if(adjustment) ctx.renderer.setPreviewRenderOptions({exportCompositeMode:false,exportVideoStep:false});
        return {renderer:ctx.renderer,scene:frame=>resolve(comp,frame,{expressions:ctx.evaluator}),
          target:comp.objects.at(-1)!.id,dispose:ctx.dispose};
      });
      report.rows.push(result);
      results.textContent=JSON.stringify(result,null,2);
      status.textContent="計測終了 — generation";
      return;
    }
    if (query.get("stages") === "1") {
      setup("cpu",false);
      g.__mafterResidentLayer=false;
      const {project,comp}=makeFixture("smoke","layer-raster");
      const ctx=await createCompFrameCaptureContext(project,comp.id,new MemoryFs(),{textQuality:"precise"});
      try {
        // Capture the actual fixture source once, before any filter or raster processing.
        const hooks=ctx.renderer as unknown as {captureLayerContent(entry:unknown,w:number,h:number):Promise<HTMLCanvasElement>};
        const capture=hooks.captureLayerContent.bind(hooks);
        let captured:HTMLCanvasElement|undefined;
        hooks.captureLayerContent=async(entry,w,h)=>{const c=await capture(entry,w,h);captured=c;return c;};
        ctx.renderer.renderFrame(resolve(comp,0,{expressions:ctx.evaluator}),0);
        await ctx.renderer.flushRasterEffects();
        if(!captured) throw new Error("stage fixture capture missing");
        const result=await runResidentStageProbe(captured);
        report.rows.push(result);results.textContent=JSON.stringify(result,null,2);
        status.textContent="計測終了 — stages";
      } finally {ctx.dispose();}
      return;
    }
    if (query.get("resident") === "1") {
      const result = await runResidentLayerProbe();
      report.rows.push(result);
      results.textContent = JSON.stringify(result,null,2);
      status.textContent = "計測終了 — resident seam";
      return;
    }
    const adapter = await navigator.gpu?.requestAdapter();
    report.adapter = adapter ? {vendor:adapter.info.vendor,architecture:adapter.info.architecture,device:adapter.info.device,
      description:adapter.info.description,isFallbackAdapter:adapter.info.isFallbackAdapter} : null;
    for (const fixture of fixtures) {
      const refs = new Map<Mode, Map<number,Uint8ClampedArray>>();
      for (const mode of modes) {
        status.textContent = fixture+" / "+mode+" …";
        await tick();
        try {
          const {pixels,metrics} = await runMode(mode,size,fixture,forceNativeReadback);
          if ((mode==="cpu" || mode==="cpu-native") && metrics.backendVerified && metrics.nonUniform) refs.set(mode,pixels);
          const parity = [...pixels].map(([frame,p]) => ({
            frame, vsCpu:diff(refs.get("cpu")?.get(frame),p,SIZES[size][0]), vsCpuNative:diff(refs.get("cpu-native")?.get(frame),p,SIZES[size][0]),
          }));
          const pass = metrics.nonUniform && metrics.backendVerified && parity.every(p=>p.vsCpu?.pass);
          report.rows.push({fixture,mode,status:!metrics.nonUniform?"EMPTY":!metrics.backendVerified?"FALLBACK / UNSUPPORTED":pass?"PASS":"DIFF",...metrics,parity});
        } catch (e) { report.rows.push({fixture,mode,status:"ERROR",error:String(e)}); }
        const row = report.rows.at(-1) as {status:string};
        results.textContent += fixture+" / "+mode+": "+row.status+"\n";
      }
    }
    status.textContent="計測終了 — JSON を保存して #78 に共有してください。";
  } catch(e) {status.textContent="中断: "+String(e);}
  finally {
    wg.__disposeWebGpuCompositor();
    json=JSON.stringify(report,null,2);
    download.disabled=false; button.disabled=false; select.disabled=false;
  }
}
button.onclick=()=>void run();
download.onclick=()=>{
  const url=URL.createObjectURL(new Blob([json],{type:"application/json"}));
  const a=document.createElement("a"); a.href=url; a.download="mafter-issue78-"+select.value+".json"; a.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
};
const query=new URLSearchParams(location.search);
if (Object.hasOwn(SIZES,query.get("size")??"")) select.value=query.get("size")!;
status.textContent="テスト開始できます";
if (query.get("autorun")==="1") void run();
