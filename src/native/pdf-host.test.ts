import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { inject, expect, it } from "vitest";

it("真实打印嵌入共享字体、常驻热窗口复用、隔离脚本并在取消后重建调度", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-pdf-host-"));
  try {
    const fonts_directory = inject("appResources").fontsDirectory;
    await build({
      configFile: false,
      logLevel: "silent",
      resolve: { conditions: ["node"], mainFields: ["module", "main"] },
      build: {
        outDir: path.join(directory, "bundle"),
        lib: {
          entry: {
            host: path.resolve("src/native/pdf-host.ts"),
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
      import fs from 'node:fs/promises';
      import assert from 'node:assert/strict';
      import { create_pdf_host } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/host.mjs")).href)};
      app.setPath('userData', ${JSON.stringify(path.join(directory, "user-data"))}); // 并发 Electron 实例各用独立缓存。
      app.commandLine.appendSwitch('disable-gpu');
      void (async () => {
      await app.whenReady();
      app.on('window-all-closed', () => {});
      const host = create_pdf_host(${JSON.stringify({ fontsDirectory: fonts_directory })});
      try {
        let createdWindows = 0;
        let onFontsWait = null;
        // 持续拦截窗口创建，在复用或重建窗口的字体等待阶段按需注入取消或关闭动作。
        app.on('web-contents-created', (_event, contents) => {
          createdWindows++;
          const execute = contents.executeJavaScript.bind(contents);
          contents.executeJavaScript = (...args) => {
            const result = execute(...args);
            if (onFontsWait && typeof args[0] === 'string' && args[0].includes('document.fonts.ready')) {
              const action = onFontsWait;
              onFontsWait = null;
              setImmediate(action);
            }
            return result;
          };
        });
        const html = \`<style>body { font-family: LGBaseFont } .second { break-before: page }</style><p>中文报告</p><p class="second">Second page</p><script>document.body.replaceChildren()</script>\`;
        const output = await host({kind:"print_pdf", html});
        await fs.writeFile(${JSON.stringify(path.join(directory, "host.pdf"))}, output);
        assert.equal(createdWindows, 1);
        assert.equal(BrowserWindow.getAllWindows().length, 1);
        let activeFinished = false;
        const active = host({kind:'print_pdf',html:'<p>Active print</p>'}).finally(() => { activeFinished = true; });
        const queuedController = new AbortController();
        const queuedReason = new Error('cancel queued preview');
        const queued = host({kind:'print_pdf',html:'<p>Queued preview</p>'}, queuedController.signal);
        queuedController.abort(queuedReason);
        await assert.rejects(queued, error => error === queuedReason);
        assert.equal(activeFinished, false, "排队取消应在活动打印完成前返回");
        assert.ok((await active).length > 0);
        // 连续打印复用同一个常驻隐藏窗口。
        assert.equal(createdWindows, 1);
        assert.equal(BrowserWindow.getAllWindows().length, 1);
        const interrupted = new AbortController();
        const reason = new Error('cancel active preview');
        let following;
        const cancellation = Promise.withResolvers();
        let guard;
        onFontsWait = () => {
          following = host({kind:'print_pdf',html:'<p>Agent after preview</p>'});
          // 只计取消收尾时间，窗口加载和字体准备由外层进程超时约束。
          guard = setTimeout(() => cancellation.reject(new Error('Cancellation did not settle')), 3000);
          interrupted.abort(reason);
        };
        try {
          await assert.rejects(Promise.race([
            host({kind:'print_pdf',html:'<p>Preview to cancel</p>'}, interrupted.signal),
            cancellation.promise,
          ]), error => error === reason);
        } finally { clearTimeout(guard); }
        // 活动取消销毁旧窗口，后续打印自动重建新窗口。
        assert.ok((await following).length > 0);
        assert.equal(createdWindows, 2);
        assert.equal(BrowserWindow.getAllWindows().length, 1);
        // 关闭宿主也须中断活动脚本、跳过排队任务并排空资源。
        let closing;
        onFontsWait = () => { closing = host.dispose(); };
        await Promise.all([
          assert.rejects(host({kind:'print_pdf',html:'<p>Active during dispose</p>'})),
          assert.rejects(host({kind:'print_pdf',html:'<p>Queued during dispose</p>'})),
        ]);
        await closing;
        await assert.rejects(host({kind:'print_pdf',html:'<p>After dispose</p>'}));
        assert.equal(BrowserWindow.getAllWindows().length, 0);
        process.stdout.write('PDF_HOST_OK'); app.exit(0);
      } catch (error) { console.error(error); await host.dispose(); app.exit(1); }
      })();
    `,
    );
    // 打包应用只启动产品入口，打印探针必须由开发 Electron 加载自己的入口。
    const electron = createRequire(import.meta.url)("electron") as string;
    const environment: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "" };
    delete environment.ELECTRON_RUN_AS_NODE;
    const result = await promisify(execFile)(electron, [entry], {
      windowsHide: true,
      timeout: 60_000,
      env: environment,
      maxBuffer: 2 * 1024 * 1024,
    });
    expect(result.stdout).toContain("PDF_HOST_OK");
    const pdf = await fs.readFile(path.join(directory, "host.pdf"), "latin1");
    expect(pdf).toMatch(/^%PDF-/u);
    expect(pdf.match(/\/Type\s*\/Page\b/gu)).toHaveLength(2);
    expect(pdf).toMatch(/\/FontFile2\s+\d+\s+0\s+R/u);
    expect(pdf).toMatch(/\/BaseFont\s*\/[^\s]*LGBaseFont/u);
    const qa = process.env.LINGUAGACHA_PDF_QA_DIR;
    if (qa) {
      await fs.mkdir(qa, { recursive: true });
      await fs.copyFile(path.join(directory, "host.pdf"), path.join(qa, "host.pdf"));
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 90_000);
