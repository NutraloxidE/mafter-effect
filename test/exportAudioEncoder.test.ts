import {describe,it,expect,vi,afterEach} from "vitest";
import {encodeAudioToMuxer} from "../src/runtime/exporter";
class FakeAudioData {
  static created:FakeAudioData[]=[];
  closed=false;
  constructor(readonly init:AudioDataInit){FakeAudioData.created.push(this);}
  close(){this.closed=true;}
}
class FakeEncoder extends EventTarget {
  static instance:FakeEncoder;
  static mode:"normal"|"error"|"stall"="normal";
  state:CodecState="unconfigured";
  encodeQueueSize=0;
  peak=0;
  constructor(private init:AudioEncoderInit){super();FakeEncoder.instance=this;}
  configure(){this.state="configured";}
  encode(_data:AudioData){
    this.encodeQueueSize++;this.peak=Math.max(this.peak,this.encodeQueueSize);
    if(FakeEncoder.mode==="error"){queueMicrotask(()=>this.init.error(new DOMException("codec failed")));return;}
    if(FakeEncoder.mode==="stall")return;
    setTimeout(()=>{this.encodeQueueSize--;this.dispatchEvent(new Event("dequeue"));},0);
  }
  async flush(){if(FakeEncoder.mode==="stall")return new Promise<void>(()=>{});}
  close(){this.state="closed";}
}
function setup(mode:typeof FakeEncoder.mode="normal"){
  FakeEncoder.mode=mode;FakeAudioData.created=[];
  vi.stubGlobal("AudioEncoder",FakeEncoder);vi.stubGlobal("AudioData",FakeAudioData);
  const samples=new Float32Array(20*1024+17);
  return {buffer:{length:samples.length,getChannelData:()=>samples} as unknown as AudioBuffer,sampleRate:48000,numberOfChannels:2};
}
afterEach(()=>vi.unstubAllGlobals());
describe("bounded audio encoder",()=>{
  it("bounds queue, preserves sample timing, closes every input and encoder",async()=>{
    await encodeAudioToMuxer(setup(),()=>{},"opus",undefined);
    expect(FakeEncoder.instance.peak).toBeLessThanOrEqual(8);
    expect(FakeEncoder.instance.state).toBe("closed");
    expect(FakeAudioData.created).toHaveLength(21);
    expect(FakeAudioData.created.every(d=>d.closed)).toBe(true);
    expect(FakeAudioData.created.at(-1)?.init).toMatchObject({timestamp:Math.round(20480/48000*1e6),numberOfFrames:17});
  });
  it("propagates asynchronous error and closes resources",async()=>{
    await expect(encodeAudioToMuxer(setup("error"),()=>{},"opus",undefined)).rejects.toThrow("codec failed");
    expect(FakeEncoder.instance.state).toBe("closed");
    expect(FakeAudioData.created.every(d=>d.closed)).toBe(true);
  });
  it("aborts a stalled queue without waiting for timeout",async()=>{
    const ctrl=new AbortController();
    const task=encodeAudioToMuxer(setup("stall"),()=>{},"opus",undefined,ctrl.signal);
    setTimeout(()=>ctrl.abort(),10);
    await expect(task).rejects.toMatchObject({name:"AbortError"});
    expect(FakeEncoder.instance.state).toBe("closed");
    expect(FakeAudioData.created.every(d=>d.closed)).toBe(true);
  });
});
