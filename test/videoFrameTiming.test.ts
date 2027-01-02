import { describe,expect,it } from "vitest";
import { videoFrameTiming, mp4MuxFrameRate } from "../src/runtime/videoFrameTiming";

describe("video frame timing",()=>{
  it.each([24,30,60,24000/1001,30000/1001,60000/1001,23.976,29.97,59.94])("uses shared boundaries at %s fps",fps=>{
    let sum=0;
    const n=Math.round(fps*3600);
    for(let i=0;i<n;i++) {
      const f=videoFrameTiming(i,fps);
      if(f.timestamp!==sum || f.duration<=0) throw Error("boundary discontinuity at "+i);
      sum+=f.duration;
    }
    expect(sum).toBe(Math.round(n*1e6/fps));
    expect(videoFrameTiming(0,fps).timestamp).toBe(0);
  });
  it("omits fractional frameRate from MP4 mux options",()=>{
    expect(mp4MuxFrameRate(30000/1001)).toEqual({});
    expect(mp4MuxFrameRate(60)).toEqual({frameRate:60});
  });
  it("rejects invalid or unsafe frame timing",()=>{
    for(const [i,fps] of [[-1,30],[1.5,30],[1,0],[1,NaN],[Number.MAX_SAFE_INTEGER,30]]) {
      expect(()=>videoFrameTiming(i!,fps!)).toThrow();
    }
  });
});
