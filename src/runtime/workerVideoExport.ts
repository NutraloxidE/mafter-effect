import { recordExportEncode } from "./exportEncodeTelemetry";
import type { WorkerVideoInit, WorkerVideoRequest, WorkerVideoResponse } from "./workerVideoExportProtocol";

const MAX_IN_FLIGHT_FRAMES = 3;

export function isWorkerVideoExportEnabled(): boolean {
  const g = globalThis as { __mafterWorkerVideoExport?: unknown };
  return g.__mafterWorkerVideoExport === true && typeof Worker !== "undefined";
}

export interface WorkerVideoExportSession {
  encode(frame: VideoFrame, id: number, keyFrame: boolean, signal?: AbortSignal): Promise<void>;
  finish(signal?: AbortSignal): Promise<{ buffer: ArrayBuffer; mimeType: string }>;
  abort(): void;
}

function deferred<T>() {
  let resolve!: (value:T)=>void, reject!: (error:unknown)=>void;
  const promise = new Promise<T>((res,rej)=>{resolve=res;reject=rej;});
  // A worker can reject an ack before the producer reaches its next capacity barrier.
  void promise.catch(()=>undefined);
  return {promise,resolve,reject};
}

export async function createWorkerVideoExportSession(
  init: Omit<WorkerVideoInit, "type">,
  signal?: AbortSignal,
): Promise<WorkerVideoExportSession> {
  const worker = new Worker(new URL("./workers/videoExport.worker.ts", import.meta.url), { type: "module" });
  let terminalError: Error | null = null;
  let closed = false;
  const pending = new Map<number,ReturnType<typeof deferred<void>>>();
  const ready = deferred<void>();
  const finished = deferred<{buffer:ArrayBuffer;mimeType:string}>();
  const abortError = () => new DOMException("Export aborted","AbortError");
  const cleanup = () => { signal?.removeEventListener("abort",abort); worker.terminate(); };
  const fail = (error:Error) => {
    if (closed) return;
    terminalError=error;closed=true;
    ready.reject(error);finished.reject(error);
    for (const ack of pending.values()) ack.reject(error);
    pending.clear();
    cleanup();
  };
  const abort = () => {
    if (closed) return;
    try {worker.postMessage({type:"abort"} satisfies WorkerVideoRequest);} catch {/* gone */}
    fail(abortError());
  };
  const assertOpen = () => {
    if (terminalError) throw terminalError;
    if (closed) throw new Error("Video export worker is closed");
  };
  const awaitWithAbort = async <T>(p:Promise<T>, local?:AbortSignal):Promise<T> => {
    if (local?.aborted) abort();
    const scoped = local !== signal ? local : undefined;
    scoped?.addEventListener("abort",abort,{once:true});
    try {return await p;} finally { scoped?.removeEventListener("abort",abort); }
  };
  worker.onmessage=(event:MessageEvent<WorkerVideoResponse>)=>{
    if (closed) return;
    const m=event.data;
    if(m.type==="ready") ready.resolve();
    else if(m.type==="frame-done") {
      const ack=pending.get(m.id);pending.delete(m.id);ack?.resolve();
    } else if(m.type==="complete") {
      closed=true;finished.resolve({buffer:m.buffer,mimeType:m.mimeType});cleanup();
    } else if(m.type==="error") fail(new Error(m.message));
  };
  worker.onerror=e=>fail(new Error(e.message || "Video export worker failed"));
  signal?.addEventListener("abort",abort,{once:true});
  try {
    if(signal?.aborted) abort();
    assertOpen();
    worker.postMessage({type:"init",...init} satisfies WorkerVideoRequest);
    await ready.promise;
  } catch(e) {
    fail(e instanceof Error?e:new Error(String(e)));
    throw e;
  }
  return {
    async encode(frame,id,keyFrame,local) {
      let transferred=false;
      try {
        if(local?.aborted) abort();
        assertOpen();
        while(pending.size>=MAX_IN_FLIGHT_FRAMES) {
          await awaitWithAbort(pending.values().next().value!.promise,local);
          assertOpen();
        }
        if (pending.has(id)) throw new Error("Duplicate worker frame id");
        const ack=deferred<void>();pending.set(id,ack);
        try {worker.postMessage({type:"frame",id,frame,keyFrame} satisfies WorkerVideoRequest,[frame]);transferred=true;}
        catch(e) {pending.delete(id);ack.reject(e);throw e;}
        // Bound the producer and retain the original ordering of frames.
        const depth=pending.size,t=performance.now();
        if(pending.size>=MAX_IN_FLIGHT_FRAMES) await awaitWithAbort(ack.promise,local);
        recordExportEncode({kind:"queue",sink:"worker",depth,waitMs:performance.now()-t});
        assertOpen();
      } finally {if(!transferred) frame.close();}
    },
    async finish(local) {
      if(local?.aborted) abort();
      assertOpen();
      await awaitWithAbort(Promise.all([...pending.values()].map(a=>a.promise)),local);
      assertOpen();
      worker.postMessage({type:"finish"} satisfies WorkerVideoRequest);
      return await awaitWithAbort(finished.promise,local);
    },
    abort,
  };
}
