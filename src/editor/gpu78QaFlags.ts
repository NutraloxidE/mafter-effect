/** Explicit one-document editor QA opt-in; never persist or affect default/player. */
export function gpu78QaFlags(search:string){
  const query=new URLSearchParams(search);
  const profile=query.get("gpu78");
  if(profile!=="strict"&&profile!=="visual")return null;
  return {
    __mafterGpuCompositor:true,
    __mafterGpuFilters:true,
    __mafterWebGpuCompositor:true,
    __mafterWebGpuPixelSorter:true,
    __mafterWebGpuMatte:true,
    __mafterWebGpuLayerRaster:true,
    __mafterWebGpuMixedSorter:profile==="visual",
    ...(query.get("gpu78output")==="readback"?{__mafterWebGpuOutput:"readback" as const}:{}),
  };
}
