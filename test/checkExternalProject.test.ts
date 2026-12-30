import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseExternalProject } from "../src/core/checkExternalProject";
import { createProject } from "../src/core/createProject";
import { serializeProject } from "../src/core/serialize";
import type { SceneObject, TimelineComposition } from "../src/core/schema";

const prop = <T,>(value: T) => ({ value, keyframes: [] });
const vec = (x: number, y = x, z = 0) => prop({ x, y, z });

function layer(id: string): SceneObject {
  return {
    id, name: "タイトル", parent: null, zOrder: 1, enabled: true, inPoint: 0, outPoint: 30,
    transform: { anchor: vec(0), position: vec(0), rotation: vec(0), scale: vec(1, 1, 1) },
    opacity: prop(1),
    components: [{ type: "text", props: { text: prop("Hi"), size: prop(48), font: "sans-serif" } }],
  };
}

/** 正しいプロジェクトの JSON を edit で書き換えて読む。 */
function parse(edit: (o: any, comp: any, project: any) => void) {
  const project = createProject({ now: "2026-01-01T00:00:00.000Z" });
  (project.compositions[0] as TimelineComposition).objects.push(layer("o1"));
  const raw = JSON.parse(serializeProject(project));
  edit(raw.compositions[0].objects[0], raw.compositions[0], raw);
  return parseExternalProject(new TextEncoder().encode(JSON.stringify(raw)));
}

describe("parseExternalProject", () => {
  it("正しい内容は、そのまま読む", () => {
    const { project } = parse((o) => { o.components[0].props.text.value = "変えた"; });
    expect((project.compositions[0] as TimelineComposition).objects[0]!.components[0]!.props.text).toEqual(prop("変えた"));
  });

  it("キーフレームの順番だけの違いは、直して受け入れる", () => {
    const kf = (frame: number) => ({ frame, value: frame / 30, easing: { type: "linear" } });
    const { project } = parse((o) => { o.opacity.keyframes = [kf(30), kf(0), kf(10)]; });
    const [o] = (project.compositions[0] as TimelineComposition).objects;
    expect(o!.opacity.keyframes.map((k) => k.frame)).toEqual([0, 10, 30]);
  });

  it.each<[string, (o: any, comp: any, project: any) => void, string]>([
    ["transform が無い", (o) => { delete o.transform; }, "transform"],
    ["位置が素の値", (o) => { o.transform.position = { x: 1, y: 2, z: 3 }; }, "transform.position"],
    ["座標が欠けている", (o) => { o.transform.scale.value = { x: 1, y: 1 }; }, "transform.scale.value"],
    ["KF の easing が無い", (o) => { o.opacity.keyframes = [{ frame: 0, value: 1 }]; }, "keyframes[0].easing"],
    ["文字の KF が数値", (o) => { o.components[0].props.text.keyframes = [{ frame: 0, value: 1, easing: { type: "hold" } }]; }, "text.keyframes[0].value"],
    ["components が配列でない", (o) => { o.components = {}; }, "components"],
    ["effect に id が無い", (o) => { o.effects = [{ type: "blur", enabled: true, props: {} }]; }, "effects[0].id"],
    ["id の重複", (o, c) => { c.objects.push({ ...o }); }, "重複"],
    ["fps が 0", (_o, c) => { c.fps = 0; }, "fps"],
    ["root が無い", (_o, _c, p) => { p.rootComposition = "none"; }, "rootComposition"],
    ["親の循環", (o) => { o.parent = o.id; }, "cycle"],
  ])("%s → 場所を示して断る", (_name, edit, where) => {
    expect(() => parse(edit)).toThrow(where);
  });

  it("書きかけの JSON は断る", () => {
    expect(() => parseExternalProject(new TextEncoder().encode('{"meta": '))).toThrow("JSON として読めません");
    expect(() => parseExternalProject(new Uint8Array())).toThrow("JSON として読めません");
  });

  it.each(["_pj15", "_pj17"])("実際の作品 %s を断らない", (name) => {
    const file = new URL(`../for-debug-data/${name}/project.json`, import.meta.url);
    if (!existsSync(file)) return;
    expect(parseExternalProject(readFileSync(file)).project.compositions.length).toBeGreaterThan(0);
  });
});
