import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { default_native_fs } from "../../../native/native-fs";
import { create_pdf_printer, execute_print_pdf_request } from "./print-pdf";

it("父进程校验打印请求，正常返回绝对路径文件，停止后迟到结果不落盘", async () => {
  using directory = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-print-pdf-"));
  fs.mkdirSync(path.join(directory.path, "work"), { recursive: true });
  const signal = new AbortController().signal;

  const stub = vi.fn(async () => ({ path: "work/result.pdf" }));
  await expect(execute_print_pdf_request({ kind: "print_pdf" }, signal, stub)).rejects.toThrow();
  expect(stub).not.toHaveBeenCalled();

  const printer = create_pdf_printer({
    root: directory.path,
    nativeFs: default_native_fs,
    pdfHost: async () => new Uint8Array([1, 2, 3]),
  });
  const ok = await execute_print_pdf_request(
    { kind: "print_pdf", html: "<p>ok</p>" },
    signal,
    printer,
  );
  expect(path.isAbsolute(ok.path)).toBe(true);
  expect(fs.readFileSync(ok.path)).toEqual(Buffer.from([1, 2, 3]));
  fs.unlinkSync(ok.path);

  const controller = new AbortController();
  const late = create_pdf_printer({
    root: directory.path,
    nativeFs: default_native_fs,
    pdfHost: async () => {
      controller.abort();
      return new Uint8Array([1, 2]);
    },
  });
  await expect(
    late({ kind: "print_pdf", html: "<p>late</p>" }, controller.signal),
  ).rejects.toThrow();
  expect(fs.readdirSync(path.join(directory.path, "work"))).toEqual([]);
});
