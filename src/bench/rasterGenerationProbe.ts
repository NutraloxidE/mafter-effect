// Browser-only integration harness. Delay real renderer calls at controlled await boundaries.
// Private members are accessed only by this diagnostic, not by product or project data.
import type { DomRenderer } from "../runtime/DomRenderer";
import type { ResolvedScene } from "../runtime/resolved";
import type { CachedFrame, FrameRenderCacheKey } from "../runtime/frameRenderCache";

type Entry = { div: HTMLElement };
type Hooks = {
  captureLayerContent(entry: Entry, w: number, h: number): Promise<HTMLCanvasElement>;
  presentRasterCanvas(entry: Entry, canvas: HTMLCanvasElement): void;
  clearRasterOverlay(entry: Entry): void;
  settleSeekingVideos(scope: HTMLElement): Promise<void>;
};
type Context = {
  renderer: DomRenderer;
  scene(frame: number): ResolvedScene;
  target: string;
  dispose(): void;
};
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return {promise,open};
}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
async function deadline<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => {
      timer=setTimeout(()=>reject(new Error("generation probe timeout")), 12000);
    })]);
  } finally { if(timer!==undefined) clearTimeout(timer); }
}

export async function runRasterGenerationProbe(make: (adjustment: boolean) => Promise<Context>) {
  const cases = ["ABA", "stale-reject", "delayed-cache", "dispose", "adjustment-ABA", "adjustment-export-mode"] as const;
  const results = [];
  for (const name of cases) {
    const adjustment = name.startsWith("adjustment");
    const ctx = await make(adjustment);
    const hooks = ctx.renderer as unknown as Hooks;
    const entered=gate(), resume=gate();
    let captures=0, presents=0, clears=0, cacheGets=0, cachePuts=0, settles=0;
    const target = (entry: Entry) => entry.div.dataset.objectId===ctx.target;
    const capture = hooks.captureLayerContent.bind(hooks);
    const present = hooks.presentRasterCanvas.bind(hooks);
    const clear = hooks.clearRasterOverlay.bind(hooks);
    const settle = hooks.settleSeekingVideos.bind(hooks);
    hooks.presentRasterCanvas = (entry,canvas) => { if(target(entry)) presents++; present(entry,canvas); };
    hooks.clearRasterOverlay = entry => { if(target(entry)) clears++; clear(entry); };
    hooks.captureLayerContent = async (entry,w,h) => {
      if (!target(entry)) return capture(entry,w,h);
      ++captures;
      // Use the real layer capture, freeze the first completed result until A→B→A is queued.
      const canvas = await capture(entry,w,h);
      if(captures===1 && name!=="delayed-cache") {
        entered.open(); await resume.promise;
        if(name==="stale-reject") throw new Error("injected stale capture rejection");
      }
      return canvas;
    };
    if (name==="delayed-cache") {
      ctx.renderer.setFrameRenderCache({
        async get(_key: FrameRenderCacheKey): Promise<CachedFrame|null> {
          ++cacheGets;
          if(cacheGets===1) {
            entered.open(); await resume.promise;
            // Deliberately bogus cached result, must not be presented after generation changes.
            return {data:{data:new Uint8ClampedArray([255,0,0,255]),width:1,height:1}};
          }
          return null;
        },
        async put() { ++cachePuts; },
        async invalidate() {},
      });
    }
    if (adjustment) {
      hooks.settleSeekingVideos = async scope => {
        if(scope===ctx.renderer.getRoot() && ++settles===1) {
          entered.open(); await resume.promise;
        }
        await settle(scope);
      };
    }
    const render = (frame: number) => ctx.renderer.renderFrame(ctx.scene(frame),frame);
    try {
      render(0);
      await deadline(entered.promise);
      if(name==="dispose") {
        ctx.renderer.dispose();
      } else if(name==="adjustment-export-mode") {
        ctx.renderer.setPreviewRenderOptions({exportCompositeMode:true});
        render(0);
      } else {
        render(1); render(0);
      }
      const intentionalClears = clears;
      resume.open();
      await deadline(ctx.renderer.flushRasterEffects());
      const noOutput = name==="dispose" || name==="adjustment-export-mode";
      check(presents===(noOutput?0:1), name+" wrong presentation count: "+presents);
      check(clears===intentionalClears, name+" stale catch cleared overlay");
      if(name==="delayed-cache") check(cacheGets===2 && cachePuts===1 && captures===1, name+" stale cache accepted");
      if(name==="ABA" || name==="stale-reject") check(captures===2,name+" latest capture missing");
      if(name==="adjustment-ABA") check(settles===2,name+" latest adjustment missing");
      results.push({name,status:"PASS",captures,presents,clears,cacheGets,cachePuts,settles});
    } finally {
      resume.open(); ctx.dispose();
    }
  }
  return {status:"PASS",cases:results};
}
