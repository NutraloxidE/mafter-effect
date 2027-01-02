/** Skia unpremultiply at half-byte ties is browser dependent. Calibrate once using
 * synthetic grayscale values, not the project's pixels. Every valid pm byte must
 * have an unambiguous canonical straight equivalent. */
export function buildPixelSortAlphaLut(samples: Uint8ClampedArray, report?: (reason: string) => void): Uint8Array<ArrayBuffer> | null {
  const fail=(reason: string): null => { report?.(reason); return null; };
  if(samples.length!==256*256*4) return fail("length");
  const table=new Uint8Array(65536), seen=new Uint8Array(65536);
  for(let a=0;a<256;a++) for(let q=0;q<256;q++){
    const i=(a*256+q)*4;
    const pm=Math.floor((q*a+127)/255), index=a*256+pm;
    const straight=samples[i]!;
    if(samples[i+1]!==straight||samples[i+2]!==straight||samples[i+3]!==a) return fail("channels");
    if(Math.floor((straight*a+127)/255)!==pm) return fail("roundtrip");
    if(seen[index]&&table[index]!==straight) return fail("collision");
    table[index]=straight;seen[index]=1;
  }
  for(let a=0;a<256;a++)for(let pm=0;pm<=a;pm++)if(!seen[a*256+pm])return fail("coverage");
  return table;
}
export function calibratePixelSortAlphaLut(report?: (reason: string) => void): Uint8Array<ArrayBuffer> | null {
  const canvas=document.createElement("canvas");canvas.width=canvas.height=256;
  const ctx=canvas.getContext("2d");
  if(!ctx){report?.("context");return null;}
  const im=ctx.createImageData(256,256);
  for(let a=0;a<256;a++)for(let q=0;q<256;q++) im.data.set([q,q,q,a],(a*256+q)*4);
  ctx.putImageData(im,0,0);
  return buildPixelSortAlphaLut(ctx.getImageData(0,0,256,256).data, report);
}
