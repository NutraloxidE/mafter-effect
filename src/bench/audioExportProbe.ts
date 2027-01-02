import {encodeAudioToMuxer} from "../runtime/exporter";

/** Synthetic electrical test signal, not music. Actual encode/decode of fractional tail. */
export async function runAudioExportProbe(){
  const cases=[];
  const rate=48000,length=rate/2+17;
  if(typeof AudioEncoder==="undefined"||typeof AudioDecoder==="undefined"||typeof AudioBuffer==="undefined")
    return {status:"UNSUPPORTED",cases:[]};
  for(const codec of ["opus","mp4a.40.2"]){
    const config={codec,numberOfChannels:2,sampleRate:rate,bitrate:192000};
    if(!(await AudioEncoder.isConfigSupported(config).catch(()=>({supported:false}))).supported){
      cases.push({codec,status:"UNSUPPORTED",reason:"encoder config"});continue;
    }
    const buffer=new AudioBuffer({length,numberOfChannels:2,sampleRate:rate});
    // Alternating signal/silence, different channel levels; test that content isn't blank.
    for(let ch=0;ch<2;ch++){
      const samples=buffer.getChannelData(ch);
      for(let i=0;i<length;i++)samples[i]=(i>rate/10&&i<rate*3/10? .2*Math.sin(i*.037):0)*(ch===0?1:.6);
    }
    const chunks:EncodedAudioChunk[]=[];
    let decoderConfig:AudioDecoderConfig|undefined;
    try{
      const begin=performance.now();
      await encodeAudioToMuxer({buffer,sampleRate:rate,numberOfChannels:2},(chunk,meta)=>{
        chunks.push(chunk);if(meta?.decoderConfig)decoderConfig=meta.decoderConfig;
      },codec,192000);
      if(!chunks.length||!decoderConfig)throw new Error("missing audio chunks/config");
      if(!(await AudioDecoder.isConfigSupported(decoderConfig).catch(()=>({supported:false}))).supported){
        cases.push({codec,status:"UNSUPPORTED",reason:"decoder config",encodedChunks:chunks.length});continue;
      }
      let samples=0,energy=0,channels=0,error:unknown;
      const pts:number[]=[];
      const dec=new AudioDecoder({output:data=>{
        try {
          samples+=data.numberOfFrames;channels=data.numberOfChannels;pts.push(data.timestamp);
          const plane=new Float32Array(data.numberOfFrames);
          data.copyTo(plane,{planeIndex:0,format:"f32-planar"});
          for(const x of plane)energy+=x*x;
        }finally{data.close();}
      },error:e=>{error=e;}});
      try{
        dec.configure(decoderConfig);
        for(const chunk of chunks)dec.decode(chunk);
        await dec.flush();
      }finally{if(dec.state!=="closed")dec.close();}
      // Encoder delay/padding is codec-dependent; a tolerance of 2 AAC frames or ~40ms
      // admits codec padding, not a missing half-second track.
      const durationErrorSamples=Math.abs(samples-length);
      const monotonic=pts.every((p,i)=>i===0||p>pts[i-1]!);
      const ok=!error&&channels===2&&durationErrorSamples<=2048&&energy>1&&monotonic;
      cases.push({codec,status:ok?"PASS":"FAIL",encodedChunks:chunks.length,decodedSamples:samples,expectedSamples:length,durationErrorSamples,channels,energy,monotonic,firstPts:pts[0],lastPts:pts.at(-1),wallMs:performance.now()-begin});
    }catch(e){cases.push({codec,status:"FAIL",reason:String(e)});}
  }
  return {status:cases.some(c=>c.status==="FAIL")?"FAIL":cases.some(c=>c.status==="PASS")?"PASS":"UNSUPPORTED",cases};
}
