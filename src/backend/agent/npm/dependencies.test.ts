import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { find_missing_npm_specs } from "./dependencies";

const npm_cli_directory = path.resolve(process.cwd(), "node_modules/npm");
let root = "";

/** 在隔离的共享工程 node_modules 中写入包清单夹具。 */
function write_installed(name: string, content: string): void {
  const dir = path.join(root, "node_modules", ...name.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), content, "utf8");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-npm-missing-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it("按共享工程 node_modules 实际版本校验包名、精确版本与范围，不误读仓库依赖", () => {
  write_installed("katex", JSON.stringify({ name: "katex", version: "0.19.1" }));
  write_installed(
    "@streamdown/math",
    JSON.stringify({ name: "@streamdown/math", version: "1.1.0" }),
  );
  write_installed("exceljs", JSON.stringify({ name: "exceljs", version: "4.4.2" }));
  write_installed("broken-pkg", "{invalid json");

  expect(find_missing_npm_specs(root, npm_cli_directory, [])).toEqual([]);
  expect(
    find_missing_npm_specs(root, npm_cli_directory, [
      "katex",
      "katex@0.19.1",
      "@streamdown/math@1.1.0",
      "exceljs@^4.4.0",
    ]),
  ).toEqual([]);

  expect(
    find_missing_npm_specs(root, npm_cli_directory, [
      "katex@0.19.2", // 精确版本不符
      "@streamdown/math@1.2.0", // scoped 精确版本不符
      "exceljs@^5.0.0", // 范围不满足
      "katex@latest", // 显式 dist-tag 无法离线确认
      "broken-pkg@1.0.0", // 损坏清单视为缺失
      "vitest", // 仓库存在但共享工程未安装，仍须判定缺失
    ]),
  ).toEqual([
    "katex@0.19.2",
    "@streamdown/math@1.2.0",
    "exceljs@^5.0.0",
    "katex@latest",
    "broken-pkg@1.0.0",
    "vitest",
  ]);
});
