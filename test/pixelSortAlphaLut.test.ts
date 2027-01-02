import {describe,it,expect} from "vitest";
import {buildPixelSortAlphaLut} from "../src/runtime/compositor/pixelSortAlphaLut";
function samples(){
  const data=new Uint8ClampedArray(256*256*4);
  for(let a=0;a<256;a++)for(let q=0;q<256;q++){
    const pm=Math.round(q*a/255),v=a?Math.round(pm*255/a):0;
    data.set([v,v,v,a],(a*256+q)*4);
  }
  return data;
}
describe("PixelSorter canonical alpha lookup",()=>{
  it("covers every possible premultiplied byte and preserves opaque bytes",()=>{
    const lut=buildPixelSortAlphaLut(samples())!;
    expect(lut).not.toBeNull();
    for(let a=0;a<256;a++)for(let p=0;p<=a;p++)expect(Math.round(lut[a*256+p]!*a/255)).toBe(p);
    expect([...lut.slice(255*256)]).toEqual(Array.from({length:256},(_,i)=>i));
  });
  it("rejects inconsistent samples and invalid length",()=>{
    const d=samples();d[4]=1;
    expect(buildPixelSortAlphaLut(d)).toBeNull();
    expect(buildPixelSortAlphaLut(new Uint8ClampedArray(4))).toBeNull();
  });
});
