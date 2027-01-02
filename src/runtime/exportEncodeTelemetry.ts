// Opt-in A0 bench telemetry. No pixels are read; observer errors cannot change export behavior.
export type ExportEncodeEvent =
  | {kind:"input"; sink:"window"|"worker"; fi:number; timestamp:number; duration:number|null; gpuSurface:boolean}
  | {kind:"queue"; sink:"window"|"worker"; depth:number; waitMs:number}
  | {kind:"stage"; frame:number; renderMs:number; rasterMs:number; mediaMs:number; yieldMs:number; compositeMs:number};
export function recordExportEncode(event:ExportEncodeEvent): void {
  const observer=(globalThis as {__mafterExportEncodeObserver?: (event:ExportEncodeEvent)=>void}).__mafterExportEncodeObserver;
  try {observer?.(event);} catch {/* diagnostics only */}
}
export function observeExportInput(canvas:HTMLCanvasElement,frame:VideoFrame,fi:number,sink:"window"|"worker"):void {
  if (!(globalThis as {__mafterExportEncodeObserver?:unknown}).__mafterExportEncodeObserver) return;
  // A 2D context cannot coexist with a GL/WebGPU context on the same canvas.
  // This identifies the actual input surface, not physical zero-copy or hardware encode.
  try {recordExportEncode({kind:"input",sink,fi,timestamp:frame.timestamp,duration:frame.duration,gpuSurface:canvas.getContext("2d")===null});}
  catch {/* diagnostics only */}
}
