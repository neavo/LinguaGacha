import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { it } from "vitest";
import { bundle_electron_modules, run_electron_app } from "../test/electron-fixture";

it("真实 Electron 跳过残留语言包并正常创建文件控件", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-app-locale-"));
  try {
    await bundle_electron_modules({
      entry: path.resolve("src/native/app-locale.ts"),
      outDir: directory,
      fileName: "app-locale.mjs",
    });
    const entry = path.join(directory, "probe.mjs");
    await fs.writeFile(
      entry,
      `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { configure_app_locale } from './app-locale.mjs';

void (async () => {
  // 让 Chromium 确实能读到额外语言包，避免缺包回退掩盖故障。
  if (process.platform !== 'darwin') {
    assert.ok(existsSync(path.join(path.dirname(process.execPath), 'locales', 'zh-TW.pak')));
  }
  app.getPreferredSystemLanguages(); // 验证真实 API 可在 ready 前调用。
  app.getPreferredSystemLanguages = () => ['zh-TW']; // 固定系统偏好以隔离本机语言。
  configure_app_locale();
  await app.whenReady();
  const window = new BrowserWindow({ show: false });
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<input type="file"><input type="file" multiple>'
  ));
  assert.equal(await window.webContents.executeJavaScript('navigator.language'), 'zh-CN');
})().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
`,
    );
    await run_electron_app(entry, ["--lang=zh-TW"], { timeout: 20_000 });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
