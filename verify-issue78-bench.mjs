// Smoke only: physical GPU performance/parity must be measured in a foreground browser.
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import assert from "node:assert/strict";

const dir = join(process.cwd(), "dist-gpu-bench");
const server = createServer(async (req, res) => {
  try {
    const name = new URL(req.url, "http://localhost").pathname.slice(1);
    if (name.includes("..")) throw Error("invalid path");
    const data = await readFile(join(dir, name));
    res.setHeader("Content-Type", name.endsWith(".js") ? "text/javascript" : "text/html");
    res.end(data);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1`);
  await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("計測終了"), {}, {timeout:180000});
  const event = page.waitForEvent("download");
  await page.locator("#download").click();
  const download = await event;
  const report = JSON.parse(await readFile(await download.path(), "utf8"));
  assert.equal(report.version, "issue78-v4");
  assert.equal(report.selection.forceNativeReadback, false);
  assert.equal(report.rows.length, 21);
  assert.deepEqual(errors, []);
  for (const row of report.rows.filter(r => r.mode === "cpu")) {
    assert.equal(row.status, "PASS", JSON.stringify(row));
    assert.equal(row.samples.length, 3);
  }
  assert.equal(report.rows.filter(r => r.mode === "cpu").length, 3);
  const raster = report.rows.find(r => r.fixture === "layer-raster" && r.mode === "cpu");
  assert.ok(raster.canvasApi.readCalls > 0 && raster.canvasApi.readBytes > 0, "raster fixture must exercise CPU readback");
  assert.ok(raster.canvasApi.writeCalls > 0 && raster.canvasApi.writeBytes > 0, "raster fixture must exercise putImageData");
  console.log("Layer raster CPU API baseline:", raster.canvasApi);
  console.log(report.rows.map(r => `${r.fixture}/${r.mode}: ${r.status}`).join("\n"));
  // A targeted A/B must retain both CPU references and record the requested output mode.
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&fixture=layer-raster&mode=native-upload&readback=1`);
  await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("計測終了"), {}, {timeout:180000});
  const targetedEvent = page.waitForEvent("download");
  await page.locator("#download").click();
  const targeted = JSON.parse(await readFile(await (await targetedEvent).path(), "utf8"));
  assert.deepEqual(targeted.selection, {fixtures:["layer-raster"],modes:["cpu","cpu-native","native-upload"],forceNativeReadback:true});
  assert.deepEqual(targeted.rows.map(r=>r.mode), targeted.selection.modes);
  assert.equal(targeted.rows[0].status, "PASS");
  assert.equal(targeted.rows[0].parity[0].vsCpu.bbox, null);
  assert.deepEqual(errors, []);
  console.log("Targeted native-upload:", targeted.rows[2].status, JSON.stringify(targeted.rows[2].parity));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&resident=1`);
  await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("計測終了") || document.querySelector("#status")?.textContent?.includes("中断"), {}, {timeout:180000});
  const residentStatus = await page.locator("#status").textContent();
  assert.ok(residentStatus.includes("計測終了"), residentStatus);
  const residentEvent = page.waitForEvent("download");
  await page.locator("#download").click();
  const residentReport = JSON.parse(await readFile(await (await residentEvent).path(), "utf8"));
  assert.equal(residentReport.rows[0].status, "PASS");
  console.log("Resident seam:", JSON.stringify(residentReport.rows[0]));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&fixture=layer-raster&mode=webgl2&layerResident=1`);
  await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("計測終了"), {}, {timeout:180000});
  const layerEvent = page.waitForEvent("download");
  await page.locator("#download").click();
  const layerReport = JSON.parse(await readFile(await (await layerEvent).path(), "utf8"));
  const layer = layerReport.rows.find(r => r.mode === "webgl2");
  assert.ok(layer.residentLayer.adopted > 0, JSON.stringify(layer));
  assert.equal(layer.residentLayer.fallback, 0);
  assert.ok(layer.canvasApi.readCalls < layerReport.rows[0].canvasApi.readCalls);
  assert.ok(layer.canvasApi.writeCalls < layerReport.rows[0].canvasApi.writeCalls);
  assert.deepEqual(errors, []);
  console.log("Resident normal layer:", layer.status, JSON.stringify({residentLayer:layer.residentLayer,canvasApi:layer.canvasApi,parity:layer.parity}));
  for (const probe of ["generation","stages"]) {
    await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&${probe}=1`);
    await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
    const probeStatus=await page.locator("#status").textContent();
    assert.ok(probeStatus.includes("計測終了"),probeStatus);
    const probeEvent=page.waitForEvent("download");
    await page.locator("#download").click();
    const probeReport=JSON.parse(await readFile(await (await probeEvent).path(),"utf8"));
    assert.equal(probeReport.rows[0].status,probe==="generation"?"PASS":"COMPLETE");
    if(probe==="generation") assert.equal(probeReport.rows[0].cases.length,6);
    else {
      for (const name of ["blurVsLegacyGpu","mosaicVsCpu","mosaicColoredVsCpu","chainVsGpuCpu","mosaicOnSameBlurVsCpu"]) {
        const c=probeReport.rows[0].comparisons[name];
        assert.ok(c.opaque.maxAbs<=3, name+": "+JSON.stringify(c));
      }
    }
    console.log(probe+":",JSON.stringify(probeReport.rows[0]));
  }
  assert.deepEqual(errors, []);
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&c2=1`);
  await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
  const c2Status=await page.locator("#status").textContent();
  assert.ok(c2Status.includes("計測終了"),c2Status);
  const c2Event=page.waitForEvent("download");
  await page.locator("#download").click();
  const c2=JSON.parse(await readFile(await (await c2Event).path(),"utf8"));
  assert.equal(c2.rows[0].status,"PASS");
  assert.equal(c2.rows[0].cases.length,11);
  for (const test of c2.rows[0].cases.filter(c=>c.stats.draws===1)) {
    assert.equal(test.canvasApi.readCalls,0); assert.equal(test.canvasApi.writeCalls,0);
    assert.ok(test.canvasApi.encodeCalls<test.referenceCanvasApi.encodeCalls);
  }
  assert.deepEqual(errors,[]);
  console.log("C2:",JSON.stringify(c2.rows[0]));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&c3=1`);
  await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
  const c3Status=await page.locator("#status").textContent();
  assert.ok(c3Status.includes("計測終了"),c3Status);
  const c3Event=page.waitForEvent("download");
  await page.locator("#download").click();
  const c3=JSON.parse(await readFile(await (await c3Event).path(),"utf8"));
  assert.equal(c3.rows[0].status,"PASS");
  assert.equal(c3.rows[0].cases.length,13);
  const c3Base=c3.rows[0].cases.filter(c=>!c.name.startsWith("warm-"));
  const c3Warm=c3.rows[0].cases.filter(c=>c.name.startsWith("warm-"));
  assert.equal(c3Base.length,9);
  for (const test of c3Base) {
    assert.equal(test.budgetBefore,test.budgetAfter);
    if (test.prepared>0) {
      assert.equal(test.canvasApi.readCalls,0); assert.equal(test.canvasApi.writeCalls,0);
      assert.equal(test.canvasApi.encodeCalls,0);
      assert.ok(test.referenceCanvasApi.encodeCalls>0);
    }
  }
  assert.deepEqual(c3Warm.map(c=>c.name),["warm-repeat","warm-frame","warm-epoch","warm-evict"]);
  for (const test of c3Warm) assert.equal(test.status,"PASS",JSON.stringify(test));
  const warmRepeat=c3Warm[0];
  assert.equal(warmRepeat.afterFirst.prepared,1); assert.equal(warmRepeat.afterFirst.reused??0,0);
  assert.equal(warmRepeat.afterSecond.prepared,1); assert.equal(warmRepeat.afterSecond.reused,1);
  assert.equal(warmRepeat.repeat.maxAbs,0); assert.equal(warmRepeat.dispose,"PASS");
  assert.deepEqual(errors,[]);
  console.log("C3:",JSON.stringify(c3.rows[0]));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&codec=1`);
  await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:240000});
  const codecStatus=await page.locator("#status").textContent();
  assert.ok(codecStatus.includes("計測終了"),codecStatus);
  const codecEvent=page.waitForEvent("download");
  await page.locator("#download").click();
  const codec=JSON.parse(await readFile(await (await codecEvent).path(),"utf8"));
  assert.ok(["PASS","UNSUPPORTED"].includes(codec.rows[0].status));
  assert.equal(codec.rows[0].cases.length,7);
  for (const test of codec.rows[0].cases.filter(c=>c.status==="PASS")) {
    assert.equal(test.inputFrames,8);assert.equal(test.decodedFrames,8);
  }
  assert.deepEqual(errors,[]);
  console.log("CODEC:",JSON.stringify(codec.rows[0]));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&d1=1`);
  await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
  const d1Status=await page.locator("#status").textContent();
  assert.ok(d1Status.includes("計測終了"),d1Status);
  const d1Event=page.waitForEvent("download");
  await page.locator("#download").click();
  const d1=JSON.parse(await readFile(await (await d1Event).path(),"utf8")).rows[0];
  assert.ok(["PASS","UNSUPPORTED"].includes(d1.status),JSON.stringify(d1));
  if(d1.status==="PASS"){
    assert.equal(d1.seam.cases.length,82);
    assert.equal(d1.production.length,37);
    assert.ok(d1.seam.cases.every(c=>c.stable.straightMax===0&&c.parity.pass));
    assert.ok(d1.production.every(c=>c.status==="PASS"));
  }
  assert.deepEqual(errors,[]);
  console.log("D1:",JSON.stringify(d1));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&sorter=1`);
  await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
  assert.ok((await page.locator("#status").textContent()).includes("計測終了"));
  const sorterEvent=page.waitForEvent("download");
  await page.locator("#download").click();
  const sorter=JSON.parse(await readFile(await (await sorterEvent).path(),"utf8")).rows[0];
  assert.ok(["PASS","UNSUPPORTED"].includes(sorter.status),JSON.stringify(sorter));
  if(sorter.status==="PASS"){
    assert.equal(sorter.seam.cases.length,sorter.seam.limit===4096?38:36);
    assert.equal(sorter.production.length,2);
    assert.ok(sorter.production.every(c=>c.status==="PASS"));
  }
  assert.deepEqual(errors,[]);
  console.log("D2a:",JSON.stringify(sorter));
  await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&finalgpu=1`);
  await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
  assert.ok((await page.locator("#status").textContent()).includes("計測終了"));
  const finalEvent=page.waitForEvent("download");
  await page.locator("#download").click();
  const finalGpu=JSON.parse(await readFile(await (await finalEvent).path(),"utf8")).rows[0];
  assert.ok(["PASS","UNSUPPORTED"].includes(finalGpu.status),JSON.stringify(finalGpu));
  if(finalGpu.status==="PASS"){assert.equal(finalGpu.seam.cases.length,4);assert.equal(finalGpu.production.length,4);}
  assert.deepEqual(errors,[]);
  console.log("D1e/C1c:",JSON.stringify(finalGpu));
  for (const probe of ["audio","audioav","sortervisual"]) {
    await page.goto(`http://127.0.0.1:${server.address().port}/gpu-bench.html?autorun=1&${probe}=1`);
    await page.waitForFunction(() => /計測終了|中断/.test(document.querySelector("#status")?.textContent ?? ""), {}, {timeout:180000});
    assert.ok((await page.locator("#status").textContent()).includes("計測終了"));
    const event=page.waitForEvent("download");
    await page.locator("#download").click();
    const row=JSON.parse(await readFile(await (await event).path(),"utf8")).rows[0];
    if(probe==="audio"||probe==="audioav"){
      assert.ok(["PASS","UNSUPPORTED"].includes(row.status),JSON.stringify(row));
      if(row.status==="PASS")assert.equal(row.cases.length,2);
    }else{
      // Experimental path: retain diagnostic failures and deploy the visual comparison
      // so the user's physical device can review them. Never turn REVIEW into parity PASS.
      assert.ok(["REVIEW","FAIL","UNSUPPORTED"].includes(row.status),JSON.stringify(row));
      if(row.status!=="UNSUPPORTED"){
        assert.equal(row.cases.length,6);
        assert.ok(await page.locator("#sorter-visual canvas").count()>=18);
      }
    }
    assert.deepEqual(errors,[]);
    console.log(probe+":",JSON.stringify(row));
  }
  console.log("PASS — page execution, CPU references, JSON download; GPU parity is diagnostic");
} finally {
  await browser?.close();
  server.close();
}
