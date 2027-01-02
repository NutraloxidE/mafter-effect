import { normalizePath } from "../fs/FileSystem";

/** Half-open frame range. No scheduled source for disjoint or empty clips. */
export function audioClipIntersects(inPoint:number,outPoint:number,start:number,end:number):boolean {
  return Math.max(inPoint,start)<Math.min(outPoint,end);
}

/** Scope owned by a single OfflineAudioContext/mix. Failed decode is memoized too. */
export class ExportAudioSourceCache<T> {
  private readonly sources = new Map<string,Promise<T | null>>();
  constructor(private readonly load:(path:string)=>Promise<T|null>) {}
  get(path:string):Promise<T|null> {
    path=normalizePath(path);
    let result=this.sources.get(path);
    if(!result){
      result=this.load(path);
      this.sources.set(path,result);
    }
    return result;
  }
}
