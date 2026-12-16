import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { find_missing_python_specs, is_venv_ready } from "./dependencies";

let root = "";

/** 在临时目录构造最小 `.venv` 与 `.dist-info/METADATA` 布局。 */
function prepare_venv(
  platform: NodeJS.Platform,
  packages: ReadonlyArray<readonly [string, string]>,
): void {
  const python =
    platform === "win32"
      ? path.join(root, ".venv", "Scripts", "python.exe")
      : path.join(root, ".venv", "bin", "python");
  const site_packages =
    platform === "win32"
      ? path.join(root, ".venv", "Lib", "site-packages")
      : path.join(root, ".venv", "lib", "python3.14", "site-packages");
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, "", "utf8");
  fs.mkdirSync(site_packages, { recursive: true });
  for (const [name, version] of packages) {
    const dir = path.join(site_packages, `${name.replace(/-/gu, "_")}-${version}.dist-info`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "METADATA"),
      `Metadata-Version: 2.4\nName: ${name}\nVersion: ${version}\n\nSummary body\n`,
      "utf8",
    );
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-uv-deps-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it("缺少 .venv 解释器或目录时全部视为缺失，存在时按 Windows 与 POSIX 布局读取元数据", () => {
  const specs = ["numpy==2.5.5", "opencv-python-headless==5.1.0.95", "UnityPy"];
  expect(find_missing_python_specs(root, [], "win32")).toEqual([]);
  expect(find_missing_python_specs(root, specs, "win32")).toEqual(specs);

  prepare_venv("win32", [
    ["numpy", "2.5.5"],
    ["opencv_python_headless", "5.1.0.95"],
    ["UnityPy", "1.25.4"],
  ]);
  expect(find_missing_python_specs(root, specs, "win32")).toEqual([]);
  expect(find_missing_python_specs(root, ["numpy==2.6.0", "pillow==13.0.0"], "win32")).toEqual([
    "numpy==2.6.0",
    "pillow==13.0.0",
  ]);

  expect(is_venv_ready(root, "win32")).toBe(false);
  fs.writeFileSync(path.join(root, ".venv", "pyvenv.cfg"), `home = ${root}\n`, "utf8");
  expect(is_venv_ready(root, "win32")).toBe(true);
  fs.writeFileSync(
    path.join(root, ".venv", "pyvenv.cfg"),
    `home = ${path.join(root, "relocated-missing")}\n`,
    "utf8",
  );
  expect(is_venv_ready(root, "win32")).toBe(false);

  fs.rmSync(path.join(root, ".venv"), { recursive: true, force: true });
  prepare_venv("linux", [["Kaldi_Native_Fbank", "1.23.3"]]);
  expect(find_missing_python_specs(root, ["kaldi-native-fbank==1.23.3"], "linux")).toEqual([]);
  expect(find_missing_python_specs(root, ["kaldi-native-fbank==1.24.0"], "linux")).toEqual([
    "kaldi-native-fbank==1.24.0",
  ]);
});

it("按 PEP 503 与 PEP 440 比较包名、精确版本、通配、范围、预发布、post 与 local 后缀", () => {
  prepare_venv("win32", [
    ["OpenCV_Python.Headless", "5.1.0.95"],
    ["pillow", "13.0.0"],
    ["UnityPy", "1.25.4"],
    ["alpha-pkg", "1.2.0rc1"],
    ["post-pkg", "1.0.post"],
    ["torch", "2.7.0+cu128"],
  ]);

  expect(
    find_missing_python_specs(
      root,
      [
        "opencv-python-headless==5.1.0.95",
        "pillow==13.0",
        "pillow==13.0.*",
        "UnityPy[extra]>=1.25.4,<2.0",
        "unitypy~=1.25.0",
        "alpha-pkg>=1.2.0b1,<1.2.0",
        "post-pkg>1.0,==1.0.post0",
        "torch==2.7.0",
        "torch==2.7.0+cu128",
      ],
      "win32",
    ),
  ).toEqual([]);

  const unmatched = [
    "pillow==13.1.0",
    "unitypy~=1.26.0",
    "unitypy!=1.25.4",
    "alpha-pkg>=1.2.0",
    "torch==2.7.0+cpu",
    "pillow==13.0.0; sys_platform == 'win32'", // 环境标记保守交由 uv 解析
  ];
  expect(find_missing_python_specs(root, unmatched, "win32")).toEqual(unmatched);
});
