import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { default_native_fs } from "../../../native/native-fs";
import { create_image_text_renderer, execute_render_image_text_request } from "./render-image-text";

/** 构造合法单区域绘字布局记录，默认附带合法长度的零距离场。 */
function make_region(width = 16, height = 16) {
  return {
    regionId: "r1",
    kind: "bubble" as const,
    direction: "horizontal-tb" as const,
    textColor: [0, 0, 0] as const,
    size: [width, height] as const,
    distance: Buffer.alloc(width * height * 4).toString("base64"),
    text: "译文",
  };
}

it("校验工作区边界与距离场长度，落盘图集并在取消或写入失败时清理残留", async () => {
  using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-render-image-text-"));
  const workDir = path.join(directory.path, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const signal = new AbortController().signal;

  // 非法 IPC 载荷与缺失端口直接拒绝。
  const stub = vi.fn(async () => ({ sheets: [], pages: [] }));
  await expect(
    execute_render_image_text_request({ kind: "render_image_text", paths: [] }, signal, stub),
  ).rejects.toThrow("Invalid workspace render_image_text request.");
  await expect(
    execute_render_image_text_request(
      { kind: "render_image_text", paths: ["work/a.json"] },
      signal,
      undefined,
    ),
  ).rejects.toThrow("Image text renderer unavailable.");
  expect(stub).not.toHaveBeenCalled();

  const layoutFile = path.join(workDir, "page.json");
  const outsideFile = path.join(directory.path, "outside.json");
  fs.writeFileSync(outsideFile, JSON.stringify([make_region()]));
  const host = vi.fn(async () => ({
    sheets: [new Uint8Array([1, 2, 3])],
    pages: [
      [
        {
          regionId: "r1",
          sheet: 0,
          rect: [0, 0, 16, 16] as [number, number, number, number],
          fontSize: 12,
        },
      ],
    ],
  }));
  const renderer = create_image_text_renderer({
    root: directory.path,
    nativeFs: default_native_fs,
    host,
  });

  // 拒绝工作区外布局文件与长度不匹配的距离场。
  await expect(
    renderer({ kind: "render_image_text", paths: [outsideFile] }, signal),
  ).rejects.toThrow("outside the workspace");
  fs.writeFileSync(layoutFile, JSON.stringify([{ ...make_region(16, 16), distance: "AA==" }]));
  await expect(
    renderer({ kind: "render_image_text", paths: ["work/page.json"] }, signal),
  ).rejects.toThrow("Invalid image text distance field");
  expect(host).not.toHaveBeenCalled();

  // 正常批绘字将图集 PNG 落盘到 work 目录并透传定位结果。
  fs.writeFileSync(layoutFile, JSON.stringify([make_region()]));
  const ok = await execute_render_image_text_request(
    { kind: "render_image_text", paths: ["work/page.json"] },
    signal,
    renderer,
  );
  expect(ok.sheets).toHaveLength(1);
  expect(fs.readFileSync(ok.sheets[0]!)).toEqual(Buffer.from([1, 2, 3]));
  fs.unlinkSync(ok.sheets[0]!);

  // 宿主返回后若已取消则不落盘临时图集。
  const abort = new AbortController();
  const late = create_image_text_renderer({
    root: directory.path,
    nativeFs: default_native_fs,
    host: async () => {
      abort.abort(new Error("stopped"));
      return { sheets: [new Uint8Array([9])], pages: [[]] };
    },
  });
  await expect(
    late({ kind: "render_image_text", paths: ["work/page.json"] }, abort.signal),
  ).rejects.toThrow("stopped");
  expect(fs.readdirSync(workDir)).toEqual(["page.json"]);

  // 写第二张图集失败时回滚清理已写入的第一张图集。
  const writeSpy = vi
    .spyOn(default_native_fs, "write_file")
    .mockImplementationOnce(async (file, data) => {
      await fs.promises.writeFile(file, data);
    })
    .mockRejectedValueOnce(new Error("disk full"));
  try {
    const failing = create_image_text_renderer({
      root: directory.path,
      nativeFs: default_native_fs,
      host: async () => ({
        sheets: [new Uint8Array([1]), new Uint8Array([2])],
        pages: [[]],
      }),
    });
    await expect(
      failing({ kind: "render_image_text", paths: ["work/page.json"] }, signal),
    ).rejects.toThrow("disk full");
    expect(fs.readdirSync(workDir)).toEqual(["page.json"]);
  } finally {
    writeSpy.mockRestore();
  }
});
