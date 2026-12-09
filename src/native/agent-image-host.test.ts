import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";
import { AGENT_IMAGE_MAX_EDGE } from "../shared/agent-image";

it("真实 Chromium 常驻热窗口转换、缩小、透明度、规范字节复用、取消重建与 dispose 释放", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-image-"));
  try {
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: path.join(directory, "bundle"),
        lib: {
          entry: {
            host: path.resolve("src/native/agent-image-host.ts"),
            service: path.resolve("src/backend/agent/agent-image-service.ts"),
          },
          formats: ["es"],
          fileName: (_format, name) => `${name}.mjs`,
        },
        rolldownOptions: { external: ["electron", /^node:/u], platform: "node" },
        minify: false,
      },
    });
    const entry = path.join(directory, "main.mjs");
    await fs.writeFile(
      entry,
      `
      import { app, BrowserWindow } from 'electron';
      import assert from 'node:assert/strict';
      import { create_agent_image_host } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/host.mjs")).href)};
      import { AgentImageService, AGENT_IMAGE_POLICY } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/service.mjs")).href)};
      app.commandLine.appendSwitch('disable-gpu');
      app.on('window-all-closed', () => {});
      void (async () => {
        await app.whenReady();
        const host = create_agent_image_host();
        try {
          const fixture = new BrowserWindow({show:false});
          await fixture.loadURL('about:blank');
          const png = await fixture.webContents.executeJavaScript(
            "(() => { const c=document.createElement('canvas'); c.width=4000;c.height=2000; const x=c.getContext('2d'); x.fillStyle='red';x.fillRect(100,100,300,300); return c.toDataURL('image/png').split(',')[1]; })()"
          );
          fixture.destroy();
          let hostWindows = 0;
          let activeHostContents = null;
          app.on('web-contents-created', (_event, contents) => {
            hostWindows++;
            activeHostContents = contents;
          });
          const images = new AgentImageService(host);
          const image = await images.prepare(Buffer.from(png, "base64"));
          assert.equal(image.mimeType, 'image/webp');
          assert.equal(image.originalWidth, 4000);
          assert.equal(image.originalHeight, 2000);
          assert.ok(image.width < 4000 && image.width / image.height === 2);
          const detailEdge = Math.min(${AGENT_IMAGE_MAX_EDGE}, 4000);
          const detailed = await images.prepare(Buffer.from(png, 'base64'), undefined, {maxEdge:detailEdge});
          assert.equal(detailed.width, detailEdge);
          assert.equal(detailed.height, detailEdge / 2);
          // Two frames, red then blue. The model receives one WebP frame.
          const animated = Buffer.from('R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH5BAAKAAAALAAAAAACAAIAAAgGAAEIBBAQACH5BAEKAAEALAAAAAACAAIAgQAA/wAAAAAAAAAAAAgGAAEIBBAQADs=', 'base64');
          const gif = await images.prepare(animated);
          assert.equal(gif.mimeType, 'image/webp');
          const reused = await images.prepare(Buffer.from(image.data, "base64"));
          assert.equal(reused.data, image.data);
          assert.equal(reused.originalWidth, image.width);
          const bytes = Buffer.from(png, 'base64');
          const small = await host({ kind:'prepare_image',bytes,mimeType:'image/png',policy:{...AGENT_IMAGE_POLICY,maxBytes:2048}}, new AbortController().signal);
          assert.ok(small.bytes.length <= 2048);
          // 连续五次正常转码均复用同一个常驻隐藏窗口。
          assert.equal(hostWindows, 1);
          assert.equal(BrowserWindow.getAllWindows().length, 1);

          const verifier = new BrowserWindow({show:false});
          await verifier.loadURL('about:blank');
          const firstPixel = data => verifier.webContents.executeJavaScript(
            '(async data => { const b=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:"image/webp"})); const c=document.createElement("canvas"); c.width=b.width;c.height=b.height;const x=c.getContext("2d");x.drawImage(b,0,0);const result={width:b.width,rgba:Array.from(x.getImageData(0,0,1,1).data)};b.close();return result; })(' + JSON.stringify(data) + ')'
          );
          const { rgba } = await firstPixel(gif.data);
          assert.ok(rgba[0] > 240 && rgba[2] < 15);
          const decoded = await firstPixel(image.data);
          verifier.destroy();
          assert.equal(decoded.width, image.width);
          assert.equal(decoded.rgba[3], 0);

          // 解码失败立即销毁旧窗口，下次正常请求自动重建。
          await assert.rejects(images.prepare(Buffer.from([137,80,78,71,13,10,26,10])));
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          const rebuilt = await host({kind:'prepare_image',bytes:Buffer.from(image.data,'base64'),mimeType:'image/webp',policy:AGENT_IMAGE_POLICY}, new AbortController().signal);
          assert.equal(rebuilt.width, image.width);
          assert.equal(BrowserWindow.getAllWindows().length, 1);

          // 活动转码被取消时销毁当前窗口，取消后仍可重建；dispose 后窗口归零且拒绝新请求。
          const controller = new AbortController();
          const execute = activeHostContents.executeJavaScript.bind(activeHostContents);
          activeHostContents.executeJavaScript = (...args) => {
            setImmediate(() => controller.abort(new Error('cancel-active')));
            return execute(...args);
          };
          await assert.rejects(host({kind:'prepare_image',bytes,mimeType:'image/png',policy:AGENT_IMAGE_POLICY}, controller.signal));
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          const recovered = await host({kind:'prepare_image',bytes:Buffer.from(image.data,'base64'),mimeType:'image/webp',policy:AGENT_IMAGE_POLICY}, new AbortController().signal);
          assert.equal(recovered.width, image.width);
          await host.dispose();
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          await assert.rejects(host({kind:'prepare_image',bytes,mimeType:'image/png',policy:AGENT_IMAGE_POLICY}, new AbortController().signal));
          images.clear();
          await assert.rejects(images.prepare(bytes), { code: 'runtime.cancelled' });
          process.stdout.write('IMAGE_HOST_OK');
          app.exit(0);
        } catch (error) { console.error(error); await host.dispose(); app.exit(1); }
      })();
    `,
    );
    const environment: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "" };
    delete environment.ELECTRON_RUN_AS_NODE;
    const electron =
      process.env.LINGUAGACHA_TEST_ELECTRON ??
      (createRequire(import.meta.url)("electron") as string);
    const result = await promisify(execFile)(electron, [entry], {
      windowsHide: true,
      timeout: 60_000,
      env: environment,
      maxBuffer: 2 * 1024 * 1024,
    });
    expect(result.stdout).toContain("IMAGE_HOST_OK");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 90_000);
