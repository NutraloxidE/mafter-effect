import { afterEach, describe, expect, it, vi } from "vitest";
import { isWorkerVideoExportEnabled } from "../src/runtime/workerVideoExport";

describe("worker video export feature gate", () => {
  const originalWorker = globalThis.Worker;

  afterEach(() => {
    delete (globalThis as { __mafterWorkerVideoExport?: unknown }).__mafterWorkerVideoExport;
    vi.stubGlobal("Worker", originalWorker);
  });

  it("stays off by default after a regressive A/B result", () => {
    vi.stubGlobal("Worker", class {});
    expect(isWorkerVideoExportEnabled()).toBe(false);
  });

  it("requires both explicit opt-in and Worker support", () => {
    (globalThis as { __mafterWorkerVideoExport?: unknown }).__mafterWorkerVideoExport = true;
    vi.stubGlobal("Worker", class {});
    expect(isWorkerVideoExportEnabled()).toBe(true);
    vi.stubGlobal("Worker", undefined);
    expect(isWorkerVideoExportEnabled()).toBe(false);
  });
});

import { createWorkerVideoExportSession } from "../src/runtime/workerVideoExport";

class FakeWorker {
  static last:FakeWorker;
  onmessage:((e:{data:unknown})=>void)|null=null;
  onerror:((e:{message:string})=>void)|null=null;
  terminated=false;
  messages:{type:string;id?:number}[]=[];
  failTransfer=false;
  static autoReady=true;
  constructor(){FakeWorker.last=this;}
  postMessage(message:{type:string;id?:number}) {
    this.messages.push(message);
    if(message.type==="init" && FakeWorker.autoReady) queueMicrotask(()=>this.emit({type:"ready"}));
    if(message.type==="frame" && this.failTransfer) throw Error("transfer failed");
    if(message.type==="finish") queueMicrotask(()=>this.emit({type:"complete",buffer:new ArrayBuffer(1),mimeType:"video/webm"}));
  }
  emit(data:unknown){this.onmessage?.({data});}
  terminate(){this.terminated=true;}
}
const init={format:"webm" as const,width:64,height:64,fps:30,alpha:false,encoderConfig:{codec:"vp09.00.10.08",width:64,height:64}};
const fakeFrame=()=>({close:vi.fn()} as unknown as VideoFrame);

describe("worker ownership and terminal paths",()=>{
  afterEach(()=>{vi.unstubAllGlobals();FakeWorker.autoReady=true;});
  it("aborts during initialization, terminates the worker",async()=>{
    vi.stubGlobal("Worker",FakeWorker);FakeWorker.autoReady=false;
    const abort=new AbortController();
    const p=createWorkerVideoExportSession(init,abort.signal);
    abort.abort();
    await expect(p).rejects.toThrow("aborted");
    expect(FakeWorker.last.terminated).toBe(true);
  });
  it("bounds transfer, waits for acks, then finishes",async()=>{
    vi.stubGlobal("Worker",FakeWorker);
    const s=await createWorkerVideoExportSession(init);
    const w=FakeWorker.last;
    await s.encode(fakeFrame(),0,true);await s.encode(fakeFrame(),1,false);
    const p=s.encode(fakeFrame(),2,false);
    expect(w.messages.filter(m=>m.type==="frame")).toHaveLength(3);
    w.emit({type:"frame-done",id:0});w.emit({type:"frame-done",id:1});w.emit({type:"frame-done",id:2});
    await p;
    await expect(s.finish()).resolves.toMatchObject({mimeType:"video/webm"});
    expect(w.terminated).toBe(true);
  });
  it("closes untransferred frame and releases pending waits on failure",async()=>{
    vi.stubGlobal("Worker",FakeWorker);
    const s=await createWorkerVideoExportSession(init);
    const w=FakeWorker.last;
    w.failTransfer=true;
    const f=fakeFrame();
    await expect(s.encode(f,0,true)).rejects.toThrow("transfer failed");
    expect(f.close).toHaveBeenCalledTimes(1);
    w.failTransfer=false;
    await s.encode(fakeFrame(),1,true);await s.encode(fakeFrame(),2,false);
    const p=s.encode(fakeFrame(),3,false);
    w.emit({type:"error",message:"codec failed"});
    await expect(p).rejects.toThrow("codec failed");
    const late=fakeFrame();
    await expect(s.encode(late,4,false)).rejects.toThrow("codec failed");
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(w.terminated).toBe(true);
  });
  it("aborts while finish awaits frame ack",async()=>{
    vi.stubGlobal("Worker",FakeWorker);
    const abort=new AbortController();
    const s=await createWorkerVideoExportSession(init,abort.signal);
    await s.encode(fakeFrame(),0,true,abort.signal);
    const p=s.finish(abort.signal);
    abort.abort();
    await expect(p).rejects.toThrow("aborted");
    expect(FakeWorker.last.terminated).toBe(true);
  });
});
