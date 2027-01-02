import {describe,it,expect,vi} from "vitest";
import {audioClipIntersects,ExportAudioSourceCache} from "../src/runtime/exportAudioSources";
describe("export audio source reuse",()=>{
  it("selects overlapping half-open clips only",()=>{
    expect(audioClipIntersects(0,3,3,11)).toBe(false);
    expect(audioClipIntersects(11,20,3,11)).toBe(false);
    expect(audioClipIntersects(4,4,3,11)).toBe(false);
    expect(audioClipIntersects(0,4,3,11)).toBe(true);
    expect(audioClipIntersects(10,20,3,11)).toBe(true);
  });
  it("decodes on first use, shares results and failed decodes only within the mix",async()=>{
    const load=vi.fn(async(path:string)=>path==="missing"?null:{path});
    const cache=new ExportAudioSourceCache(load);
    const a=cache.get("a");
    expect(cache.get("a")).toBe(a);
    expect(cache.get("/a/")).toBe(a);
    expect(await cache.get("a")).toEqual({path:"a"});
    expect(await cache.get("missing")).toBeNull();
    expect(await cache.get("missing")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
    await new ExportAudioSourceCache(load).get("a");
    expect(load).toHaveBeenCalledTimes(3);
  });
});
