import path from "node:path";
import { expect, it } from "vitest";
import { NativePathPolicy } from "./native-path";

it("按平台处理长路径命名空间、大小写身份与根目录判定", () => {
  const win = new NativePathPolicy("win32");
  expect(win.to_native_path("C:\\very\\deep\\file.txt")).toBe("\\\\?\\C:\\very\\deep\\file.txt");
  expect(win.to_identity_path("C:\\Project\\Demo.lg")).toBe(
    path.win32.resolve("C:\\Project\\Demo.lg").toLowerCase(),
  );
  for (const [p, expected] of [
    ["C:\\", true],
    ["C:/", true],
    ["C:\\Project\\Demo.lg", false],
    ["\\\\server\\share\\", true],
    ["\\\\server\\share\\Demo.lg", false],
  ] as const) {
    expect(win.is_filesystem_root(p)).toBe(expected);
  }

  const linux = new NativePathPolicy("linux");
  expect(linux.to_native_path("/tmp/file.txt")).toBe("/tmp/file.txt");
  expect(linux.is_filesystem_root("/")).toBe(true);
  expect(linux.is_filesystem_root("/tmp/demo.lg")).toBe(false);
});
