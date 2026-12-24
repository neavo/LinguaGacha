import { builtinModules } from "node:module";
import { pathToFileURL } from "node:url";
import { createPackage } from "@electron/asar";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NativeFs, normalize_native_file_bytes } from "./native-fs";
import { NativePathPolicy } from "./native-path";
import {
  bundle_electron_modules,
  run_electron_app,
  run_electron_node,
} from "../test/electron-fixture";

let temp_dir = "";

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-native-fs-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new NativeFs(new NativePathPolicy(process.platform)).remove_async(temp_dir, {
    recursive: true,
    force: true,
  });
});

it("Electron 主进程、后端线程与 Node 子进程把 ASAR 档案按普通文件处理", async () => {
  const source = path.join(temp_dir, "archive-source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "hidden.txt"), "archive");
  const archive = path.join(temp_dir, "archive.asar");
  await createPackage(source, archive);
  await bundle_electron_modules({
    entry: {
      native: path.resolve("src/native/native-fs.ts"),
      discovery: path.resolve("src/backend/file/source-discovery.ts"),
    },
    outDir: path.join(temp_dir, "bundle"),
    external: [...builtinModules, /^node:/u],
  });
  const entry = path.join(temp_dir, "probe.cjs");
  // 探针在主进程与 worker 中各跑一次。ASAR 包装会把档案当目录，并拒绝首次异步创建同名目录。
  fs.writeFileSync(
    entry,
    `
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { Worker, isMainThread } = require('node:worker_threads');
    (async () => {
      const { NativeFs } = await import(${JSON.stringify(pathToFileURL(path.join(temp_dir, "bundle/native.mjs")).href)});
      const { discover_sources } = await import(${JSON.stringify(pathToFileURL(path.join(temp_dir, "bundle/discovery.mjs")).href)});
      const native = new NativeFs();
      const root = path.join(${JSON.stringify(temp_dir)}, process.env.ELECTRON_RUN_AS_NODE ? 'node' : 'electron', isMainThread ? 'main' : 'worker');
      const file = path.join(root, 'app.asar', 'nested', 'story.txt');
      const copy = path.join(root, 'archive.asar');
      await native.write_file(file, 'story');
      native.copy_file(${JSON.stringify(archive)}, copy);
      assert.equal(native.stat(copy).isFile(), true);
      await assert.rejects(native.write_file(path.join(copy, 'nested', 'blocked.txt'), 'blocked'));
      assert.deepEqual(native.read_file(copy), native.read_file(${JSON.stringify(archive)}));
      assert.deepEqual((await discover_sources([root], native)).map(x => x.source_path), [file]);
      const material = path.join(root, 'app.asar');
      const material_copy = path.join(root, 'material-copy');
      native.create_directory_link(path.join(material, 'nested'), path.join(material, 'linked'));
      await native.copy_dir_async(material, material_copy);
      assert.equal(native.read_text_file(path.join(material_copy, 'nested', 'story.txt')), 'story');
      assert.deepEqual(native.read_dir_names(material_copy), ['nested']);
      if (isMainThread) {
        await new Promise((resolve,reject) => new Worker(__filename).on('error',reject).on('exit',code => code === 0 ? resolve() : reject(new Error('worker exit '+code))));
        console.log('real-fs-ok');
        if (!process.env.ELECTRON_RUN_AS_NODE) require('electron').app.exit(0);
      }
    })().catch(error => { console.error(error); if(isMainThread && !process.env.ELECTRON_RUN_AS_NODE) require('electron').app.exit(1); else process.exit(1); });
  `,
  );
  const app_result = await run_electron_app(entry);
  expect(app_result.stdout).toContain("real-fs-ok");
  const node_result = await run_electron_node([entry], { allowDeployed: false });
  expect(node_result.stdout).toContain("real-fs-ok");
}, 45_000);

describe("原生文件系统门面", () => {
  it("预览读取限制字节数并保留短文件的完整字节", () => {
    const target = path.join(temp_dir, "preview.bin");
    fs.writeFileSync(target, Buffer.from([0, 255, 1, 128]));
    const native_fs = new NativeFs();
    expect(native_fs.read_prefix(target, 2).equals(Buffer.from([0, 255]))).toBe(true);
    expect(native_fs.read_prefix(target, 8).equals(Buffer.from([0, 255, 1, 128]))).toBe(true);
  });

  it.each(["copy", "write"])("%s 完成后替换目标并保留原始字节", (operation) => {
    const native_fs = new NativeFs();
    const source = path.join(temp_dir, "source.bin");
    const target = path.join(temp_dir, "target.bin");
    const bytes = Buffer.from([0, 255, 13, 10, 128]);
    fs.writeFileSync(source, bytes);
    fs.writeFileSync(target, "旧文件");
    if (operation === "copy") native_fs.copy_file_atomic(source, target);
    else native_fs.write_file_atomic(target, bytes);
    expect(fs.readFileSync(target).equals(bytes)).toBe(true);
    expect(fs.readFileSync(source).equals(bytes)).toBe(true);
    expect(fs.readdirSync(temp_dir).sort()).toEqual(["source.bin", "target.bin"]);
  });

  it("原子写入和复制保留文件软链接，目标消失后写入报告 ENOENT", (ctx) => {
    const native_fs = new NativeFs();
    const directory = path.join(temp_dir, "data");
    const target = path.join(directory, "target.txt");
    const link = path.join(temp_dir, "link.txt");
    const source = path.join(temp_dir, "source.txt");
    fs.mkdirSync(directory);
    fs.writeFileSync(target, "旧内容");
    try {
      fs.symlinkSync(target, link, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
        ctx.skip("当前 Windows 用户无权创建文件软链接");
      throw error;
    }

    native_fs.write_file_atomic(link, "写入内容");
    expect(fs.readFileSync(target, "utf8")).toBe("写入内容");
    fs.writeFileSync(source, "复制内容");
    native_fs.copy_file_atomic(source, link);
    expect(fs.readFileSync(target, "utf8")).toBe("复制内容");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);

    fs.unlinkSync(target);
    expect(() => native_fs.write_file_atomic(link, "新内容")).toThrowError(
      expect.objectContaining({ code: "ENOENT" }),
    );
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it.each(["copy", "write", "rename"])("%s 失败保留已有目标并清理半成品", (failure) => {
    const native_fs = new NativeFs();
    const source = path.join(temp_dir, "source.txt");
    const target = path.join(temp_dir, "target.txt");
    fs.writeFileSync(source, "新文件");
    fs.writeFileSync(target, "旧文件");
    const cause = new Error("disk failed");
    if (failure === "copy") {
      vi.spyOn(native_fs, "copy_file").mockImplementation((_source, temporary) => {
        fs.writeFileSync(temporary, "半成品");
        throw cause;
      });
    } else if (failure === "write") {
      vi.spyOn(native_fs, "write_file_sync").mockImplementation((temporary) => {
        fs.writeFileSync(temporary, "半成品");
        throw cause;
      });
    } else {
      vi.spyOn(native_fs, "rename").mockImplementation(() => {
        throw cause;
      });
    }
    expect(() => {
      if (failure === "copy") native_fs.copy_file_atomic(source, target);
      else native_fs.write_file_atomic(target, "新文件");
    }).toThrow(cause);
    expect(fs.readFileSync(target, "utf8")).toBe("旧文件");
    expect(fs.readdirSync(temp_dir).sort()).toEqual(["source.txt", "target.txt"]);
  });

  it("Windows 根目录创建视为已存在", () => {
    const native_fs = new NativeFs(new NativePathPolicy("win32"));
    const mkdir_sync = vi.spyOn(fs, "mkdirSync").mockImplementation(() => {
      throw new Error("不应创建文件系统根目录");
    });

    expect(() => native_fs.make_dir("E:\\")).not.toThrow();
    expect(mkdir_sync).not.toHaveBeenCalled();
  });

  it("写文件前会自动创建父目录", async () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const target_path = path.join(temp_dir, "nested", "deep", "payload.txt");

    await native_fs.write_file(target_path, "译文");

    expect(fs.readFileSync(target_path, "utf-8")).toBe("译文");
  });

  it("异步写入根目录文件时不创建盘符根目录", async () => {
    const native_fs = new NativeFs(new NativePathPolicy("win32"));
    const mkdir = vi
      .spyOn(fs.promises, "mkdir")
      .mockRejectedValue(new Error("不应创建文件系统根目录"));
    const write_file = vi.spyOn(fs.promises, "writeFile").mockResolvedValue(undefined);

    await native_fs.write_file("E:\\root-project.lg", "内容");

    expect(mkdir).not.toHaveBeenCalled();
    expect(write_file.mock.calls[0]?.[0]).toBe("\\\\?\\E:\\root-project.lg");
  });

  it("显式创建嵌套目录时仍会递归创建", () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const target_dir = path.join(temp_dir, "explicit", "nested");

    native_fs.make_dir(target_dir);

    expect(fs.statSync(target_dir).isDirectory()).toBe(true);
  });

  it("真实路径解析会跟随符号链接并兼容 Windows namespaced path", () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const target_dir = path.join(temp_dir, "target");
    const linked_dir = path.join(temp_dir, "linked");
    fs.mkdirSync(target_dir);
    fs.symlinkSync(target_dir, linked_dir, "junction");

    expect(native_fs.to_identity_path(native_fs.real_path(linked_dir))).toBe(
      native_fs.to_identity_path(target_dir),
    );
  });

  it("同步写入和追加都复用同一父目录策略", () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const target_path = path.join(temp_dir, "log", "app.log");

    native_fs.write_file_sync(target_path, "第一行\n");
    native_fs.append_text_file(target_path, "第二行\n");

    expect(fs.readFileSync(target_path, "utf-8")).toBe("第一行\n第二行\n");
  });

  it("可以写入和读取超过 Windows 传统长度限制的路径", async () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const long_segments = Array.from(
      { length: 12 },
      (_, index) => `segment-${index.toString().padStart(2, "0")}-abcdefghijklmnopqrst`,
    );
    const target_path = path.join(temp_dir, ...long_segments, "payload.txt");

    expect(target_path.length).toBeGreaterThan(260);
    await native_fs.write_file(target_path, "长路径译文");

    expect(native_fs.read_text_file(target_path)).toBe("长路径译文");
  });

  it("删除目录时保留调用方指定的递归语义", async () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const target_dir = path.join(temp_dir, "removable", "child");
    fs.mkdirSync(target_dir, { recursive: true });
    fs.writeFileSync(path.join(target_dir, "file.txt"), "内容", "utf-8");

    await native_fs.remove_async(path.join(temp_dir, "removable"), {
      recursive: true,
      force: true,
    });

    expect(fs.existsSync(path.join(temp_dir, "removable"))).toBe(false);
  });

  it("流式接口复用父目录与路径策略，并支持异步清理临时目录", async () => {
    const native_fs = new NativeFs(new NativePathPolicy(process.platform));
    const target_dir = path.join(temp_dir, "stream");
    const target_path = path.join(target_dir, "payload.jsonl");

    await pipeline(
      Readable.from(["第一行\n", "第二行\n"]),
      native_fs.create_write_stream(target_path),
    );
    const chunks: Buffer[] = [];
    for await (const chunk of native_fs.create_read_stream(target_path)) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString("utf-8")).toBe("第一行\n第二行\n");

    await native_fs.remove_async(target_dir, { recursive: true, force: true });
    expect(fs.existsSync(target_dir)).toBe(false);
  });

  it("第三方二进制输出会收窄成 Uint8Array", () => {
    const bytes = normalize_native_file_bytes(Buffer.from("xlsx", "utf-8"));

    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(bytes).toString("utf-8")).toBe("xlsx");
  });

  it("Windows 释放短暂占用后继续提交，持续占用则返回原始错误", async () => {
    // 固定文件系统调用的完成时机，避免真实 IO 与假时钟竞争。
    const native = new NativeFs(new NativePathPolicy("win32"));
    vi.spyOn(native, "make_dir_async").mockResolvedValue(undefined);
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const denied = Object.assign(new Error("locked"), { code: "EPERM" });
    const rename = vi
      .spyOn(fs.promises, "rename")
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(denied);

    vi.useFakeTimers();
    const pending = native.rename_async("stage", "target");
    await vi.runAllTimersAsync();
    await pending;
    expect(rename).toHaveBeenCalledTimes(3);

    rename.mockClear();
    const failed = expect(native.rename_async("stage", "target")).rejects.toBe(denied);
    await vi.runAllTimersAsync();
    await failed;
    expect(rename).toHaveBeenCalledTimes(6);
  });

  it("退避期间出现同名目标时停止重试，保留外部文件", async () => {
    const policy = new NativePathPolicy();
    vi.spyOn(policy, "is_windows").mockReturnValue(true);
    const native = new NativeFs(policy);
    const source = path.join(temp_dir, "stage");
    const target = path.join(temp_dir, "target");
    fs.writeFileSync(source, "stage");
    vi.spyOn(fs.promises, "rename").mockImplementationOnce(async () => {
      fs.writeFileSync(target, "external");
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    await expect(native.rename_async(source, target, { overwrite: false })).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(fs.readFileSync(target, "utf8")).toBe("external");
    expect(fs.readFileSync(source, "utf8")).toBe("stage");
  });

  it("退避等待可立即取消并保留任务的原始原因", async () => {
    const native = new NativeFs(new NativePathPolicy("win32"));
    vi.spyOn(native, "make_dir_async").mockResolvedValue(undefined);
    const rename = vi
      .spyOn(fs.promises, "rename")
      .mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }));
    const controller = new AbortController();
    const reason = new Error("cancel");
    vi.useFakeTimers();
    const pending = native.rename_async("stage", "target", { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0); // 进入首次退避，不推进重试时间。
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(rename).toHaveBeenCalledOnce();
  });

  it.each([
    ["win32", "EIO"],
    ["linux", "EPERM"],
  ] as const)("%s 遇到 %s 时直接报告重命名失败", async (platform, code) => {
    const native = new NativeFs(new NativePathPolicy(platform));
    vi.spyOn(native, "make_dir_async").mockResolvedValue(undefined);
    const error = Object.assign(new Error("rename failed"), { code });
    const rename = vi.spyOn(fs.promises, "rename").mockRejectedValue(error);
    await expect(native.rename_async("stage", "target")).rejects.toBe(error);
    expect(rename).toHaveBeenCalledOnce();
  });
});

/** 普通 Node 无法复现 Electron 的同步递归删除差异，正式门面必须在发行运行时中验证。 */
it.skipIf(process.platform !== "win32")(
  "真实 Electron 删除只读目录与文件，同步清理限于单文件",
  async () => {
    const directory = temp_dir;
    await bundle_electron_modules({
      entry: path.resolve("src/native/native-fs.ts"),
      outDir: path.join(directory, "bundle"),
      fileName: "native-fs.mjs",
      external: [...builtinModules, /^node:/u],
    });
    const entry = path.join(directory, "probe.mjs");
    await fs.promises.writeFile(
      entry,
      `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { NativeFs } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/native-fs.mjs")).href)};
      const native = new NativeFs();
      const root = ${JSON.stringify(path.join(directory, "fixtures"))};
      const nested = path.join(root, 'references', 'nested');
      const file = path.join(nested, 'note.md');
      native.make_dir(nested);
      native.write_file_sync(file, 'fixture');
      for (const target of [root, nested, file]) fs.chmodSync(target, 0o444);
      await native.remove_async(root, {recursive: true});
      assert.equal(native.exists(root), false);
      native.make_dir(root);
      const cleanup = path.join(root, 'temporary.tmp');
      native.write_file_sync(cleanup, 'temporary');
      fs.chmodSync(cleanup, 0o444);
      native.unlink(cleanup);
      native.unlink(cleanup, {force: true});
      assert.throws(() => native.unlink(cleanup), {code: 'ENOENT'});
      native.write_file_sync(path.join(root, 'keep.txt'), 'kept');
      assert.throws(() => native.unlink(root));
      assert.equal(native.read_text_file(path.join(root, 'keep.txt')), 'kept');
      await native.remove_async(root, {recursive: true});
      console.log('native-delete-ok');
    `,
    );
    const result = await run_electron_node([entry], { allowDeployed: false });
    expect(result.stdout).toContain("native-delete-ok");
  },
);
