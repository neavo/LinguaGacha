import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { AGENT_DOCUMENT_MAX_BYTES } from "../../../shared/agent";
import { workspace_execution } from "../../../test/agent-workspace-fixture";
import { create_fixture, run_ws } from "../../../test/agent-workspace-service-fixture";

describe("AgentWorkspaceFileAccess", () => {
  it("文件入口描述、文档与图片预览、外部文件与脚本运行期互斥", async () => {
    const f = await create_file_fixture();
    expect(f.service.describe_file(f.href)).toMatchObject({
      kind: "file",
      preview: "markdown",
      name: "结果 # %23.md",
    });
    expect(f.service.describe_file("work/")).toMatchObject({ kind: "directory", preview: null });
    expect(f.service.describe_file(pathToFileURL(f.workspace_root).href)).toMatchObject({
      path: ".",
      kind: "directory",
    });

    for (const fmt of ["json", "jsonl"] as const) {
      const name = `data.${fmt.toUpperCase()}`;
      fs.writeFileSync(path.join(f.workspace_root, "work", name), '{"id":1}\n{bad');
      expect(f.service.describe_file(`work/${name}?v=1`)).toMatchObject({
        preview: fmt,
        path: `work/${name}`,
      });
      expect((await f.service.read_document(`work/${name}?v=1`)).content).toBe('{"id":1}\n{bad');
    }

    // UTF-16LE 探测、上传图片与外部文件预览，及脚本运行期互斥边界。
    fs.writeFileSync(
      f.file,
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# 结论", "utf16le")]),
    );
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const uploaded = await f.service.uploads.upload(
      "原名.png",
      new Blob([png]).stream(),
      new AbortController().signal,
    );
    expect(
      f.service.describe_file(uploaded.path.split("/").map(encodeURIComponent).join("/")),
    ).toMatchObject({ name: uploaded.name, preview: "image" });
    expect(await f.service.list_files()).toContainEqual({
      kind: "image",
      path: uploaded.path,
      size: uploaded.size,
    });

    const outside = path.join(f.temp_dir, "外部");
    fs.mkdirSync(outside);
    const ext_doc = path.join(outside, "报告.md");
    fs.writeFileSync(ext_doc, "外部译文");
    const ext_href = pathToFileURL(ext_doc).href;

    fs.writeFileSync(path.join(f.workspace_root, "work/shot.png"), png);
    f.run.mockImplementationOnce(async () => {
      await expect(f.service.read_document(`${f.href}#结论`)).resolves.toEqual({
        path: f.href,
        content: "# 结论",
      });
      for (const image of ["work/shot.png", uploaded.path]) {
        await expect(f.service.read_document_image(image)).resolves.toEqual({
          bytes: Buffer.from(png),
          mime: "image/png",
        });
      }
      await expect(f.service.activate_path(f.href)).rejects.toMatchObject({ code: "runtime.busy" });
      await expect(f.service.activate_path("work/")).resolves.toEqual({ status: "opened" });
      expect((await f.service.read_document(`${ext_href}#s`)).content).toBe("外部译文");
      await expect(f.service.activate_path(ext_href)).resolves.toEqual({ status: "opened" });
      expect(f.open_directory).toHaveBeenLastCalledWith(outside);
      return workspace_execution();
    });
    await run_ws(f);

    fs.writeFileSync(path.join(f.workspace_root, "work/data.bin"), "x");
    await expect(f.service.read_document("../outside.md")).rejects.toMatchObject({
      code: "request.validation_failed",
    });
    await expect(f.service.read_document("work/missing.md")).rejects.toMatchObject({
      code: "file.not_found",
    });
    await expect(f.service.read_document("work/data.bin")).rejects.toMatchObject({
      code: "file.invalid_structure",
    });
    fs.writeFileSync(f.file, Buffer.alloc(AGENT_DOCUMENT_MAX_BYTES + 1));
    await expect(f.service.read_document(f.href)).rejects.toMatchObject({
      code: "file.preview_too_large",
    });
  });

  it("内部链接与 URL 保存、取消、刷新与关闭失效，拒绝非法链接与写回工作区", async () => {
    const f = await create_file_fixture();
    const url = pathToFileURL(f.file).href;
    expect(f.service.describe_file(`${url}#s`)).toEqual(f.service.describe_file(f.href));
    await expect(f.service.activate_path(url)).resolves.toEqual({ status: "saved" });
    expect(fs.readFileSync(f.destination, "utf8")).toBe("报告");

    f.pick_save_path.mockResolvedValueOnce(null);
    await expect(f.service.activate_path(f.href)).resolves.toEqual({ status: "cancelled" });
    const cause = new Error("dialog failed");
    f.pick_save_path.mockRejectedValueOnce(cause);
    await expect(f.service.activate_path(f.href)).rejects.toMatchObject({
      code: "file.io_failed",
      cause,
    });

    // 普通快照刷新保留 work 链接；invalidate_links 与 close 使待保存链接失效。
    f.pick_save_path.mockImplementationOnce(async () => {
      f.revisions.items = 2;
      await run_ws(f);
      fs.writeFileSync(f.file, "定稿");
      return f.destination;
    });
    await expect(f.service.activate_path(f.href)).resolves.toEqual({ status: "saved" });
    expect(fs.readFileSync(f.destination, "utf8")).toBe("定稿");

    f.pick_save_path.mockImplementationOnce(async () => {
      f.service.invalidate_links();
      return f.destination;
    });
    await expect(f.service.activate_path(url)).rejects.toMatchObject({ code: "file.not_found" });

    // 非法链接与通过目录联接写回工作区均被拒绝。
    for (const bad of [
      undefined,
      "",
      "../out",
      "work/%2e%2e/out",
      "/tmp/a",
      "C:/a",
      "work\\a",
      "work/%00",
      "work/%ZZ",
      "file:///C:/bad%2Fa.md",
    ]) {
      await expect(f.service.activate_path(bad)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }
    const alias = path.join(f.temp_dir, "ws-alias");
    fs.symlinkSync(f.workspace_root, alias, "junction");
    for (const target of [f.file, path.join(alias, "copy.md")]) {
      f.pick_save_path.mockResolvedValueOnce(target);
      await expect(f.service.activate_path(f.href)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }

    // 跟随 work 内链接交付文件，关闭后重建同名文件不可复用旧链接。
    const outside = path.join(f.temp_dir, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(
      outside,
      path.join(f.workspace_root, "work/output"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.writeFileSync(path.join(outside, "r.md"), "外部");
    await expect(f.service.activate_path("work/output/r.md")).resolves.toEqual({ status: "saved" });
    expect(fs.readFileSync(f.destination, "utf8")).toBe("外部");

    f.pick_save_path.mockImplementationOnce(async () => {
      await f.service.close();
      await f.service.activate_chat("test0001", [], async () => {});
      fs.mkdirSync(path.dirname(f.file), { recursive: true });
      fs.writeFileSync(f.file, "新文件");
      return path.join(f.temp_dir, "late.md");
    });
    await expect(f.service.activate_path(f.href)).rejects.toMatchObject({ code: "file.not_found" });
    expect(fs.existsSync(path.join(f.temp_dir, "late.md"))).toBe(false);
  });
});
async function create_file_fixture() {
  const f = await create_fixture();
  const file = path.join(f.workspace_root, "work", "结果 # %23.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "报告");
  const destination = path.join(f.temp_dir, "saved.md");
  f.pick_save_path.mockResolvedValue(destination);
  return { ...f, file, destination, href: "work/%E7%BB%93%E6%9E%9C%20%23%20%2523.md" };
}
