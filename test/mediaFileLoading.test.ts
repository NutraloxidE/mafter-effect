import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject } from "../src/core/createProject";
import type { Project } from "../src/core/schema";
import { IndexedDbFs } from "../src/fs/IndexedDbFs";
import { ImageAssetCache } from "../src/runtime/imageAssetCache";

const BIG = 33 * 1024 * 1024;
const PATH = "assets/v.mp4";

/** OPFS の、このキャッシュが使う範囲だけのメモリ実装。 */
class FakeDir {
  readonly dirs = new Map<string, FakeDir>();
  readonly files = new Map<string, File>();
  async getDirectoryHandle(name: string, { create = false } = {}) {
    if (!this.dirs.has(name)) {
      if (!create) throw new DOMException("missing", "NotFoundError");
      this.dirs.set(name, new FakeDir());
    }
    return this.dirs.get(name)!;
  }
  async getFileHandle(name: string, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) throw new DOMException("missing", "NotFoundError");
      this.files.set(name, new File([], name));
    }
    return {
      getFile: async () => this.files.get(name)!,
      createWritable: async () => {
        const parts: BlobPart[] = [];
        return {
          write: async (part: Uint8Array<ArrayBuffer>) => { parts.push(part.slice()); },
          close: async () => { this.files.set(name, new File(parts, name)); },
          abort: async () => {},
        };
      },
      createSyncAccessHandle: async () => {
        if (failWrites) throw new DOMException("busy", "NoModificationAllowedError");
        const parts: BlobPart[] = [];
        return {
          truncate: () => {},
          write: (part: Uint8Array<ArrayBuffer>) => { parts.push(part.slice()); return part.byteLength; },
          flush: () => {},
          close: () => { this.files.set(name, new File(parts, name)); },
        };
      },
      move: async (to: string) => { this.files.set(to, this.files.get(name)!); this.files.delete(name); },
    };
  }
  async removeEntry(name: string) { this.files.delete(name); }
}

let root: FakeDir;
let quota: number;
let failWrites = false;
let dbSeq = 0;

function big(fill: number): Uint8Array {
  return new Uint8Array(BIG).fill(fill);
}

function projectWithVideo(): Project {
  const p = createProject({ name: "t" });
  return { ...p, assets: [{ id: "v", path: PATH, kind: "video", meta: { width: 10, height: 10, mime: "video/mp4" } }] };
}

beforeEach(() => {
  root = new FakeDir();
  quota = 1024 ** 3;
  failWrites = false;
  vi.stubGlobal("navigator", {
    storage: { getDirectory: async () => root, estimate: async () => ({ quota, usage: 0 }) },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("IndexedDbFs.readMedia（§11.1）", () => {
  it("大きい素材は File で返し、2 回目は正本のバイト列を読まない", async () => {
    const fs = new IndexedDbFs(`media-${dbSeq++}`);
    await fs.write(PATH, big(1));
    const first = await fs.readMedia(PATH);
    expect(first).toBeInstanceOf(File);
    expect((first as File).size).toBe(BIG);
    const read = vi.spyOn(fs, "read");
    expect(await fs.readMedia(PATH)).toBeInstanceOf(File);
    expect(read).not.toHaveBeenCalled();
  });

  it("小さい素材と、写しを置く空きが無いときはバイト列で返す", async () => {
    const fs = new IndexedDbFs(`media-${dbSeq++}`);
    await fs.write("assets/small.mp4", new Uint8Array([1, 2]));
    expect(await fs.readMedia("assets/small.mp4")).toBeInstanceOf(Uint8Array);
    quota = BIG;
    await fs.write(PATH, big(1));
    expect(await fs.readMedia(PATH)).toBeInstanceOf(Uint8Array);
  });

  it("書き換え・削除のあとに古い写しを返さない。同じ中身の書き直しでは写しを残す", async () => {
    const fs = new IndexedDbFs(`media-${dbSeq++}`);
    await fs.write(PATH, big(1));
    const first = await fs.readMedia(PATH);
    await fs.write(PATH, big(1));
    expect(await fs.readMedia(PATH)).toBe(first);
    await fs.write(PATH, big(2));
    const next = (await fs.readMedia(PATH)) as File;
    expect(new Uint8Array(await next.slice(0, 1).arrayBuffer())[0]).toBe(2);
    await fs.delete(PATH);
    expect(await fs.readMedia(PATH)).toBeNull();
  });

  it("写しは FS の一覧に出ない（INV-4）", async () => {
    const fs = new IndexedDbFs(`media-${dbSeq++}`);
    await fs.write(PATH, big(1));
    await fs.readMedia(PATH);
    expect(await fs.list("")).toEqual([PATH]);
  });
});

describe("写しを Worker で作る（§11.1）", () => {
  /** 本物の Worker のコードを同じスレッドで動かす。 */
  async function useWorker(): Promise<void> {
    vi.resetModules();
    const scope: { onmessage?: (ev: { data: unknown }) => void; postMessage?: (data: unknown) => void } = {};
    vi.stubGlobal("self", scope);
    await import("../src/fs/mediaCache.worker");
    vi.stubGlobal("Worker", class {
      onmessage?: (ev: { data: unknown }) => void;
      constructor() { scope.postMessage = (data) => this.onmessage?.({ data }); }
      postMessage(data: unknown) { scope.onmessage?.({ data }); }
      terminate() {}
    });
  }
  async function openFs(): Promise<IndexedDbFs> {
    const mod = await import("../src/fs/IndexedDbFs");
    return new mod.IndexedDbFs(`media-${dbSeq++}`);
  }

  it("メインスレッドで正本を読まずに File を返し、書きかけの写しを残さない", async () => {
    await useWorker();
    const fs = await openFs();
    await fs.write(PATH, big(3));
    const read = vi.spyOn(fs, "read");
    const file = (await fs.readMedia(PATH)) as File;
    expect(file.size).toBe(BIG);
    expect(new Uint8Array(await file.slice(BIG - 1).arrayBuffer())[0]).toBe(3);
    expect(read).not.toHaveBeenCalled();
    const names = [...[...root.dirs.get("media-cache")!.dirs.values()][0]!.files.keys()];
    expect(names).toEqual([encodeURIComponent(PATH)]);
  });

  it("小さい・空きが無い・書けないときはバイト列、無い素材は null", async () => {
    await useWorker();
    const fs = await openFs();
    await fs.write("assets/small.mp4", new Uint8Array([1, 2]));
    expect(await fs.readMedia("assets/small.mp4")).toEqual(new Uint8Array([1, 2]));
    expect(await fs.readMedia("assets/none.mp4")).toBeNull();
    await fs.write(PATH, big(1));
    failWrites = true;
    expect(((await fs.readMedia(PATH)) as Uint8Array).byteLength).toBe(BIG);
    failWrites = false;
    quota = BIG;
    expect(((await fs.readMedia(PATH)) as Uint8Array).byteLength).toBe(BIG);
  });
});

describe("ImageAssetCache の動画の読み込み失敗", () => {
  it("中身を保持できない Blob は失敗として残し、やり直すまで読み直さない", async () => {
    const fs = new IndexedDbFs(`media-${dbSeq++}`);
    await fs.write(PATH, new Uint8Array([1, 2]));
    const readMedia = vi.spyOn(fs, "readMedia");
    const slice = vi.spyOn(Blob.prototype, "slice").mockImplementation(() => {
      throw new DOMException("out of memory", "NotReadableError");
    });
    const cache = new ImageAssetCache();
    const project = projectWithVideo();
    await cache.loadFromProject(project, fs);
    await cache.loadFromProject(project, fs);
    expect(cache.getUrl("v")).toBeNull();
    expect(cache.getVideoFailures().get("v")).toContain("容量");
    expect(readMedia).toHaveBeenCalledTimes(1);
    expect(cache.getUnreadableVideos()).toEqual(["v"]);

    slice.mockRestore();
    cache.evictAsset("v");
    await cache.loadFromProject(project, fs);
    expect(cache.getUrl("v")).toMatch(/^blob:/);
    expect(cache.getVideoFailures().size).toBe(0);
  });

  it("読み込み済みのファイルが読めなくなっていたら、読み直す", async () => {
    const fs = new IndexedDbFs(`media-${dbSeq++}`);
    await fs.write(PATH, new Uint8Array([1, 2]));
    const cache = new ImageAssetCache();
    const project = projectWithVideo();
    await cache.loadFromProject(project, fs);
    const before = cache.getUrl("v");
    vi.spyOn(Blob.prototype, "slice").mockImplementationOnce(() => { throw new DOMException("gone", "NotReadableError"); });
    await cache.loadFromProject(project, fs);
    expect(cache.getUrl("v")).toMatch(/^blob:/);
    expect(cache.getUrl("v")).not.toBe(before);
  });

  it("ファイルが無い動画は、理由つきで失敗に載る", async () => {
    const cache = new ImageAssetCache();
    await cache.loadFromProject(projectWithVideo(), new IndexedDbFs(`media-${dbSeq++}`));
    expect(cache.getVideoFailures().get("v")).toContain("見つかりません");
  });
});
