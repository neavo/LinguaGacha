import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { AGENT_IMAGE_MAX_BYTES, AGENT_IMAGE_MAX_EDGE } from "../shared/agent-image";
import { bundle_electron_modules, run_electron_app } from "../test/electron-fixture";

it("Chromium 图片宿主按目标格式处理透明度和体积上限，复用窗口并在失败或取消后重建", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-image-"));
  try {
    await bundle_electron_modules({
      entry: {
        host: path.resolve("src/native/agent-image-host.ts"),
        service: path.resolve("src/backend/agent/agent-image-service.ts"),
      },
      outDir: path.join(directory, "bundle"),
    });
    const entry = path.join(directory, "main.mjs");
    await fs.writeFile(
      entry,
      `
      import { app, BrowserWindow } from 'electron';
      import assert from 'node:assert/strict';
      import { create_agent_image_host } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/host.mjs")).href)};
      import { AgentImageService } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/service.mjs")).href)};
      app.on('window-all-closed', () => {});
      void (async () => {
        await app.whenReady();
        const host = create_agent_image_host();
        try {
          const fixture = new BrowserWindow({show:false});
          await fixture.loadURL('about:blank');
          const { png, medium, large } = await fixture.webContents.executeJavaScript(\`(() => {
            const c = document.createElement('canvas');
            const x = c.getContext('2d');
            c.width = 4000;
            c.height = 2000;
            x.fillStyle = 'red';
            x.fillRect(100, 100, 300, 300);
            const png = () => c.toDataURL().split(',')[1];
            // 固定噪声让两张图分别落在降质和缩图区间，避免依赖外部样本。
            function noise(edge) {
              c.width = c.height = edge;
              const { data } = x.createImageData(edge, edge);
              let seed = 1;
              for (let i = 0; i < data.length; i += 4) {
                seed = (seed * 1664525 + 1013904223) >>> 0;
                data[i] = seed & 255;
                data[i+1] = (seed >> 8) & 255;
                data[i+2] = (seed >> 16) & 255;
                data[i+3] = 255;
              }
              x.putImageData(new ImageData(data, edge), 0, 0);
              return png();
            }
            return { png: png(), medium: noise(940), large: noise(1200) };
          })()\`);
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
          assert.equal(image.width, ${AGENT_IMAGE_MAX_EDGE});
          assert.equal(image.height, ${AGENT_IMAGE_MAX_EDGE} / 2);

          // 按需转为 JPEG 时对透明区域铺棋盘格衬底。
          const asJpeg = await images.prepare_content(
            { type: "image", data: image.data, mimeType: image.mimeType },
            "image/jpeg",
          );
          assert.equal(asJpeg.mimeType, 'image/jpeg');
          assert.equal(asJpeg.width, image.width);

          // 动图先红后蓝，模型只应收到第一帧。
          const animated = Buffer.from('R0lGODlhAgACAIEAAP8AAAAAAAAAAAAAACH5BAAKAAAALAAAAAACAAIAAAgGAAEIBBAQACH5BAEKAAEALAAAAAACAAIAgQAA/wAAAAAAAAAAAAgGAAEIBBAQADs=', 'base64');
          const gif = await images.prepare(animated);
          assert.equal(gif.mimeType, 'image/webp');
          const reused = await images.prepare(Buffer.from(image.data, "base64"));
          assert.equal(reused.data, image.data);
          assert.equal(reused.width, image.width);

          const degraded = await images.prepare(Buffer.from(medium, 'base64'));
          assert.equal(degraded.width, 940);
          const resized = await images.prepare(Buffer.from(large, 'base64'));
          assert.ok(resized.width < 1200 && resized.width === resized.height);
          for (const output of [degraded, resized])
            assert.ok(Buffer.byteLength(output.data, 'base64') <= ${AGENT_IMAGE_MAX_BYTES});

          // 连续正常转码均复用同一个常驻隐藏窗口。
          assert.equal(hostWindows, 1);
          assert.equal(BrowserWindow.getAllWindows().length, 1);

          const verifier = new BrowserWindow({show:false});
          await verifier.loadURL('about:blank');
          // 在真实解码结果上检查动图首帧、WebP 透明通道与按需 JPEG 的棋盘格衬底。
          const sample = (data, points) => verifier.webContents.executeJavaScript(\`
            (async (data, points) => {
              const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)]));
              const canvas = document.createElement("canvas");
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
              const ctx = canvas.getContext("2d");
              ctx.drawImage(bitmap, 0, 0);
              bitmap.close();
              return points.map(([x,y]) => Array.from(ctx.getImageData(x,y,1,1).data));
            })(\${JSON.stringify(data)}, \${JSON.stringify(points)})
          \`);
          const [[red,,blue]] = await sample(gif.data, [[0, 0]]);
          assert.ok(red > 235 && blue < 20);
          const [[,,,alpha]] = await sample(image.data, [[0, 0]]);
          assert.equal(alpha, 0);
          const [[light], [dark]] = await sample(asJpeg.data, [[8, 8], [24, 8]]);
          assert.ok(light > dark && dark > 160);
          verifier.destroy();

          // 解码失败立即销毁旧窗口，下次正常请求自动重建。
          await assert.rejects(images.prepare(Buffer.from([137,80,78,71,13,10,26,10])));
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          const webpRequest = {kind:'prepare_image', bytes:Buffer.from(image.data,'base64'), mimeType:'image/webp', outputMimeType:'image/webp'};
          const rebuilt = await host(webpRequest, new AbortController().signal);
          assert.equal(rebuilt.width, image.width);
          assert.equal(BrowserWindow.getAllWindows().length, 1);

          // 活动转码被取消时销毁当前窗口，取消后仍可重建；dispose 后窗口归零且拒绝新请求。
          const bytes = Buffer.from(png, 'base64');
          const pngRequest = {kind:'prepare_image', bytes, mimeType:'image/png', outputMimeType:'image/webp'};
          const controller = new AbortController();
          const execute = activeHostContents.executeJavaScript.bind(activeHostContents);
          activeHostContents.executeJavaScript = (...args) => {
            setImmediate(() => controller.abort(new Error('cancel-active')));
            return execute(...args);
          };
          await assert.rejects(host(pngRequest, controller.signal));
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          const recovered = await host(webpRequest, new AbortController().signal);
          assert.equal(recovered.width, image.width);
          await host.dispose();
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          await assert.rejects(host(pngRequest, new AbortController().signal));
          images.clear();
          await assert.rejects(images.prepare(bytes), { code: 'runtime.cancelled' });
          process.stdout.write('IMAGE_HOST_OK');
          app.exit(0);
        } catch (error) { console.error(error); await host.dispose(); app.exit(1); }
      })();
    `,
    );
    const result = await run_electron_app(entry);
    expect(result.stdout).toContain("IMAGE_HOST_OK");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
