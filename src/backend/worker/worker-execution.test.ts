import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { resolve_desktop_bundle_dir_from_module_url } from "./worker-execution";

it("入口移入动态分包后仍从同一发行目录定位线程，保留路径中的特殊字符", () => {
  const root = path.resolve("应用 # 测试", "dist-electron");
  for (const entry of ["index.js", "chunks/runtime.js"]) {
    const url = pathToFileURL(path.join(root, entry));
    expect(resolve_desktop_bundle_dir_from_module_url(url.href)).toBe(root);
  }
});
