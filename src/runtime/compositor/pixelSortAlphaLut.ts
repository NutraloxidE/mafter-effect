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

/** Pair actual GPU premultiplied bytes with Canvas2D straight bytes.
 * Reject ambiguous mappings rather than silently changing sort keys. */
export function buildMeasuredPixelSortAlphaLut(
  premult: Uint8Array, straight: Uint8ClampedArray,
  report?: (reason: string) => void,
): Uint8Array<ArrayBuffer> | null {
  const fail=(reason: string): null => { report?.(reason); return null; };
  if(premult.length!==262144||straight.length!==262144)return fail("measured-length");
  const table=new Uint8Array(65536),seen=new Uint8Array(65536);
  for(let i=0;i<premult.length;i+=4){
    const a=premult[i+3]!,p=premult[i]!,q=straight[i]!;
    if(p>a||premult[i+1]!==p||premult[i+2]!==p||
       straight[i+1]!==q||straight[i+2]!==q||straight[i+3]!==a)return fail("measured-channels");
    const index=a*256+p;
    if(seen[index]&&table[index]!==q)return fail("measured-collision");
    table[index]=q;seen[index]=1;
  }
  for(let a=0;a<256;a++)for(let p=0;p<=a;p++)if(!seen[a*256+p])return fail("measured-coverage");
  return table;
}

/** One-time synthetic probe; no project pixels are read back. */
export async function calibrateMeasuredPixelSortAlphaLut(
  device: GPUDevice, report?: (reason: string) => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const canvas=document.createElement("canvas");canvas.width=canvas.height=256;
  const ctx=canvas.getContext("2d");
  if(!ctx){report?.("measured-context");return null;}
  const im=ctx.createImageData(256,256);
  for(let a=0;a<256;a++)for(let q=0;q<256;q++)im.data.set([q,q,q,a],(a*256+q)*4);
  ctx.putImageData(im,0,0);
  const texture=device.createTexture({size:[256,256],format:"rgba8unorm",
    usage:GPUTextureUsage.COPY_DST|GPUTextureUsage.COPY_SRC|GPUTextureUsage.RENDER_ATTACHMENT});
  let buffer: GPUBuffer | undefined;
  try {
    buffer=device.createBuffer({size:262144,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    device.queue.copyExternalImageToTexture({source:canvas},{texture,premultipliedAlpha:true},[256,256]);
    const encoder=device.createCommandEncoder();
    encoder.copyTextureToBuffer({texture},{buffer,bytesPerRow:1024},[256,256]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const measured=new Uint8Array(buffer.getMappedRange()).slice();
    buffer.unmap();
    return buildMeasuredPixelSortAlphaLut(measured,ctx.getImageData(0,0,256,256).data,report);
  } catch(error) {
    report?.("measured-probe");console.warn("PixelSorter measured alpha probe",error);return null;
  } finally {buffer?.destroy();texture.destroy();}
}
