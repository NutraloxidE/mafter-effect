import "fake-indexeddb/auto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject } from "../src/core/createProject";
import { loadProject, saveProject } from "../src/core/projectFs";
import { serializeProject } from "../src/core/serialize";
import type { FileSystem } from "../src/fs/FileSystem";
import { IndexedDbFs } from "../src/fs/IndexedDbFs";
import { NodeFs } from "../src/fs/NodeFs";
import { exportZip, importZip } from "../src/fs/zip";

let root: string;
let fs: NodeFs;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mafter-nodefs-"));
  fs = new NodeFs(root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("NodeFs", () => {
  it("IndexedDbFs と同じファイル構成・同じ zip になる (INV-4)", async () => {
    const project = createProject({ now: "2026-01-01T00:00:00.000Z" });
    const fill = async (target: FileSystem) => {
      await saveProject(target, project);
      await target.write("assets/a.png", new Uint8Array([1, 2, 3]));
      await target.write("compositions/c1/script.js", "x");
      await target.write("assets/gone.png", "y");
      await target.delete("assets/gone.png");
      await target.delete("assets/never-existed.png");
      await target.delete("compositions/c1/script.js");
    };
    const idb = new IndexedDbFs(`nodefs-${Date.now()}`);
    await fill(idb);
    await fill(fs);
    expect(await fs.list("")).toEqual(await idb.list(""));
    expect(await fs.list("assets")).toEqual(await idb.list("assets"));
    expect(await fs.list("compositions/c1")).toEqual([]);
    expect(await exportZip(fs)).toEqual(await exportZip(idb));

    const other = new NodeFs(path.join(root, "nested-copy"));
    await mkdir(other.root);
    await importZip(other, await exportZip(fs));
    expect(serializeProject((await loadProject(other)).project)).toBe(serializeProject(project));
  });

  it("プロジェクトのものではないファイルは、一覧に出さず、触らない", async () => {
    await mkdir(path.join(root, ".git"));
    await writeFile(path.join(root, ".git", "HEAD"), "ref");
    await writeFile(path.join(root, "README.md"), "mine");
    await mkdir(path.join(root, "assets"));
    await writeFile(path.join(root, "assets", ".DS_Store"), "");
    await fs.write("assets/a.png", "a");
    expect(await fs.list("")).toEqual(["assets/a.png"]);
    for (const p of [".git/HEAD", "README.md", "../x", "assets/../../x", "assets", "", "assets/a:b"]) {
      await expect(fs.write(p, "bad"), p).rejects.toThrow("not a project path");
      await expect(fs.delete(p), p).rejects.toThrow("not a project path");
    }
    expect(await readFile(path.join(root, "README.md"), "utf8")).toBe("mine");
  });

  it("待たずに続けて保存しても、最後の内容が残り、一時ファイルを残さない", async () => {
    const writes = Array.from({ length: 30 }, (_, i) => fs.write("project.json", "x".repeat((30 - i) * 10_000) + i));
    expect((await fs.readText("project.json")).endsWith("29")).toBe(true);
    await Promise.all(writes);
    expect(await readdir(root)).toEqual(["project.json"]);
  });

  it("書き込みに失敗しても、次の書き込みは行う", async () => {
    await writeFile(path.join(root, "assets"), "ディレクトリを作れなくする");
    const bad = fs.write("assets/a.png", "a");
    const good = fs.write("project.json", "ok");
    await expect(bad).rejects.toThrow();
    await good;
    expect(await fs.readText("project.json")).toBe("ok");
  });

  it("フォルダー自体が消えたときは「ファイルが無い」と答えず、失敗する", async () => {
    expect(await fs.exists("project.json")).toBe(false);
    await rm(root, { recursive: true });
    await expect(fs.exists("project.json")).rejects.toThrow();
    await expect(fs.list("")).rejects.toThrow();
  });

  it("エディタの知らない project.json は上書きせず、取り込んだあとは保存できる", async () => {
    const bytes = (s: string) => new TextEncoder().encode(s);
    const file = path.join(root, "project.json");
    expect(await fs.saveProject(bytes("editor 1"))).toBe(true);
    expect(await fs.saveProject(bytes("editor 2"))).toBe(true);
    expect(await fs.externalProject()).toBeNull();

    await writeFile(file, "outside!");
    expect(await fs.saveProject(bytes("editor 3"))).toBe(false);
    expect(await readFile(file, "utf8")).toBe("outside!");
    const external = await fs.externalProject();
    expect(new TextDecoder().decode(external!.data)).toBe("outside!");

    // 読んだあとにもう一度書かれたら、読んだ版を取り込んでも上書きしない。
    await writeFile(file, "outside again");
    await fs.adoptProject(external!.version);
    expect(await fs.saveProject(bytes("editor 3"))).toBe(false);
    await fs.adoptProject((await fs.externalProject())!.version);
    expect(await fs.externalProject()).toBeNull();
    expect(await fs.saveProject(bytes("editor 3"))).toBe(true);

    // 別の NodeFs（開いたばかり）は、既にある内容を知らない。
    expect(await new NodeFs(root).saveProject(bytes("x"))).toBe(false);
  });

  it("監視は、外部の変更だけを知らせる", async () => {
    await fs.write("assets/a.png", "a");
    const seen = new Set<string>();
    const stop = fs.watch((paths) => paths.forEach((p) => seen.add(p)), () => {});
    try {
      await new Promise((r) => setTimeout(r, 300));
      await fs.write("assets/a.png", "own");
      await fs.saveProject(new TextEncoder().encode("own"));
      await fs.write("assets/b.png", "own");
      await fs.delete("assets/b.png");
      await writeFile(path.join(root, "README.md"), "not ours");
      await new Promise((r) => setTimeout(r, 600));
      expect([...seen].filter((p) => p.includes("."))).toEqual([]);
      await mkdir(path.join(root, "scripts", "o1"), { recursive: true });
      await writeFile(path.join(root, "scripts", "o1", "position.js"), "x");
      await writeFile(path.join(root, "project.json"), "outside");
      for (let i = 0; i < 60 && !(seen.has("project.json") && [...seen].some((p) => p.startsWith("scripts/o1"))); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(seen).toContain("project.json");
      expect([...seen].some((p) => p.startsWith("scripts/o1"))).toBe(true);

      // アプリの保存（rename での差し替え）のあとも、続けて知らせる。
      await fs.adoptProject((await fs.externalProject())!.version);
      await fs.saveProject(new TextEncoder().encode("own again"));
      await new Promise((r) => setTimeout(r, 400));
      seen.clear();
      await writeFile(path.join(root, "project.json"), "outside again");
      for (let i = 0; i < 60 && !seen.has("project.json"); i++) await new Promise((r) => setTimeout(r, 50));
      expect(seen).toContain("project.json");
    } finally {
      stop();
    }
  });

  it.skipIf(process.platform === "win32")("フォルダーの外を指すリンク越しには読み書きしない", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "mafter-outside-"));
    try {
      await writeFile(path.join(outside, "secret"), "s");
      await symlink(outside, path.join(root, "assets"));
      await expect(fs.read("assets/secret")).rejects.toThrow("outside the project folder");
      await expect(fs.write("assets/new", "x")).rejects.toThrow("outside the project folder");
      expect(await readdir(outside)).toEqual(["secret"]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
