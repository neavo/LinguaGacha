import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { WorkspaceRequest } from "../workspace/runtime/protocol";
import { venv_python_path } from "./dependencies";
import { UV_INDEXES } from "./runtime";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

const UV_OFFICIAL_PROBE = `${UV_INDEXES.official}/pip/`;
const UV_MIRROR_PROBE = `${UV_INDEXES.mirror}/pip/`;

let root = "";
let probe_winner: "mirror" | "official" = "mirror"; // 控制就地探活哪一路返回 200。
const call = vi.fn(async (request: WorkspaceRequest) => {
  if (request.kind === "acquire_resource") return 1;
  if (request.kind === "release_resource") return null;
  throw new Error(`Unexpected workspace request: ${request.kind}`);
});
const fetch_mock = vi.fn(async (url: string) => {
  const ok = probe_winner === "mirror" ? url === UV_MIRROR_PROBE : url === UV_OFFICIAL_PROBE;
  return new Response(null, { status: ok ? 200 : 403 });
});

async function load_uv() {
  const { uv } = await import("./index");
  const { bind_uv } = await import("./runtime");
  const { bind_workspace_requests } = await import("../workspace/runtime/request-channel");
  bind_uv({ pythonRoot: root, uvExecutable: "application-uv" });
  bind_workspace_requests({ call });
  return uv;
}

beforeEach(() => {
  vi.resetModules();
  call.mockClear();
  fetch_mock.mockClear();
  probe_winner = "mirror";
  vi.stubGlobal("fetch", fetch_mock);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-uv-"));
  spawn.mockReset().mockImplementation(() => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

it("固定工程、隔离宿主 Python 配置、保留应用代理并清理中断残留与保护用户声明", async () => {
  const uv = await load_uv();
  fs.mkdirSync(`${uv.directory}.prepare`);
  fs.writeFileSync(path.join(`${uv.directory}.prepare`, "partial"), "interrupted");
  for (const [k, v] of Object.entries({
    UV_PYTHON: "host-python",
    PYTHONPATH: "host-modules",
    PIP_INDEX_URL: "host-index",
    VIRTUAL_ENV: "host-venv",
    HTTPS_PROXY: "http://app-proxy",
  })) {
    vi.stubEnv(k, v);
  }
  await uv.run(["run", "python", "work/a.py"]);
  expect(uv.directory).toBe(path.join(root, "project"));
  expect(spawn).toHaveBeenCalledWith(
    "application-uv",
    ["--no-config", "run", "python", "work/a.py"],
    expect.objectContaining({
      shell: false,
      env: expect.objectContaining({
        UV_PROJECT: path.join(root, "project"),
        UV_PYTHON_INSTALL_DIR: path.join(root, "interpreters"),
        UV_MANAGED_PYTHON: "1",
        HTTPS_PROXY: "http://app-proxy",
        UV_DEFAULT_INDEX: UV_INDEXES.mirror,
      }),
    }),
  );
  const env = spawn.mock.calls.at(-1)![2].env;
  for (const k of ["UV_PYTHON", "PYTHONPATH", "PIP_INDEX_URL", "VIRTUAL_ENV"]) {
    expect(env[k]).toBeUndefined();
  }
  const declaration = path.join(uv.directory, "pyproject.toml");
  expect(fs.existsSync(declaration)).toBe(true);
  expect(fs.existsSync(path.join(uv.directory, "partial"))).toBe(false);
  fs.writeFileSync(declaration, "user edited");
  await uv.run(["sync"]);
  expect(fs.readFileSync(declaration, "utf8")).toBe("user edited");
  fs.rmSync(declaration);
  await uv.run(["--version"]);
  expect(fs.existsSync(declaration)).toBe(false);
});

it("旧 lg-runtime 声明只摘除一次、失败可重试，干净工程只读命令不抢锁", async () => {
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(
    path.join(project, "pyproject.toml"),
    '[project]\ndependencies = ["lg-runtime"]\n[tool.uv.sources]\nlg-runtime = { path = "missing", editable = true }\n',
  );
  let removal_attempts = 0;
  spawn.mockImplementation((_file, args: string[]) => {
    const child = new EventEmitter();
    queueMicrotask(() => {
      const removal = args.includes("remove") && args.includes("lg-runtime");
      if (removal) removal_attempts += 1;
      child.emit("close", removal && removal_attempts === 1 ? 1 : 0, null);
    });
    return child;
  });
  const uv = await load_uv();
  await expect(uv.run(["--version"])).rejects.toThrow();
  await uv.run(["--version"]);
  await uv.run(["--version"]);
  expect(removal_attempts).toBe(2);

  vi.resetModules();
  call.mockClear();
  fetch_mock.mockClear();
  spawn.mockClear();
  fs.writeFileSync(
    path.join(project, "pyproject.toml"),
    '# legacy lg-runtime\n[project]\ndependencies = []\n[tool.uv.sources]\nlg-runtime = { path = "missing", editable = true }\n',
  );
  const fresh = await load_uv();
  await fresh.run(["--version"]);
  expect(call).not.toHaveBeenCalled();
  expect(fetch_mock).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("只给取包命令补默认索引，显式来源、本地操作与程序参数不触发探活", async () => {
  const uv = await load_uv();
  const index = async (args: string[]) => {
    spawn.mockClear();
    await uv.run(args);
    return spawn.mock.calls.at(-1)![2].env.UV_DEFAULT_INDEX as string | undefined;
  };
  for (const args of [
    ["add", "numpy"],
    ["remove", "numpy"],
    ["lock"],
    ["pip", "install", "x"],
    ["tool", "run", "ruff", "--index", "program-arg"],
    ["run", "python", "-i", "x.py"],
    ["--directory", "project", "run", "-p", "3.14", "python"],
    ["run", "--with=numpy", "python", "--offline"],
    ["run", "--", "python", "--index", "x"],
  ]) {
    expect(await index(args), args.join(" ")).toBe(UV_INDEXES.mirror);
  }
  fetch_mock.mockClear();
  for (const args of [
    ["--version"],
    ["-V", "run"],
    ["python", "install"],
    ["pip", "list"],
    ["add", "x", "--default-index", "https://example/simple"],
    ["add", "x", "--index=https://example/simple"],
    ["sync", "--no-index"],
    ["run", "-ihttps://example/simple", "python"],
    ["sync", "--offline"],
    ["add", "--help"],
    ["run", "--no-sync", "python", "x.py"],
    ["run", "--with", "numpy", "--index", "https://example/simple", "python"],
    ["tool", "run", "--from", "ruff", "--offline", "ruff"],
  ]) {
    expect(await index(args), args.join(" ")).toBeUndefined();
  }
  expect(fetch_mock).not.toHaveBeenCalled();

  probe_winner = "official";
  expect(await index(["sync"])).toBe(UV_INDEXES.official);
  expect(fetch_mock).toHaveBeenCalledWith(
    UV_OFFICIAL_PROBE,
    expect.objectContaining({ method: "HEAD" }),
  );
  expect(fetch_mock).toHaveBeenCalledWith(
    UV_MIRROR_PROBE,
    expect.objectContaining({ method: "HEAD" }),
  );
});

it("uv.missing 纯只读检查依赖，不创建工程目录、不抢锁且不启动进程", async () => {
  const uv = await load_uv();
  expect(uv.missing(["numpy==2.5.5"])).toEqual(["numpy==2.5.5"]);
  expect(fs.existsSync(uv.directory)).toBe(false);
  expect(call).not.toHaveBeenCalled();
  expect(fetch_mock).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

/** 模拟 uv 已生成解释器并将基础解释器定位到仍有效的目录。 */
function prepare_venv(python: string): void {
  fs.mkdirSync(path.dirname(python), { recursive: true });
  fs.writeFileSync(python, "");
  fs.writeFileSync(path.join(root, "project", ".venv", "pyvenv.cfg"), `home = ${root}\n`);
}

it(".venv 已就绪时普通 uv run 自动补 --no-sync 免写锁，变更选项仍持锁并触发探活", async () => {
  const uv = await load_uv();
  const python = venv_python_path(uv.directory);
  prepare_venv(python);

  await uv.run(["run", "python", "work/a.py"]);
  expect(call).not.toHaveBeenCalled();
  expect(fetch_mock).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenLastCalledWith(
    "application-uv",
    ["--no-config", "run", "--no-sync", "python", "work/a.py"],
    expect.objectContaining({
      env: expect.not.objectContaining({ UV_DEFAULT_INDEX: expect.anything() }),
    }),
  );

  for (const flags of [["--exact"], ["--with", "numpy"], ["--no-sync", "-wnumpy"]]) {
    call.mockClear();
    fetch_mock.mockClear();
    await uv.run(["run", ...flags, "python"]);
    expect(call).toHaveBeenCalledWith({ kind: "acquire_resource", resource: "uv" });
    expect(fetch_mock).toHaveBeenCalledTimes(2);
  }
});

it("uv.python 直调 .venv 解释器支持内联代码、capture 与冷启动初始化", async () => {
  const uv = await load_uv();
  const python = venv_python_path(uv.directory);
  // 冷启动：.venv 不存在时先自动 sync 建环境，再直调 .venv Python。
  await uv.python(["work/a.py", "--flag"]);
  expect(spawn.mock.calls[0]?.[0]).toBe("application-uv");
  expect(spawn.mock.calls[0]?.[1]).toEqual(["--no-config", "sync", "--no-install-project"]);
  expect(spawn.mock.calls[1]?.[0]).toBe(python);
  expect(spawn.mock.calls[1]?.[1]).toEqual(["work/a.py", "--flag"]);

  prepare_venv(python);
  call.mockClear();
  fetch_mock.mockClear();
  await uv.python("print('ok')", { capture: true });
  expect(call).not.toHaveBeenCalled();
  expect(fetch_mock).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenLastCalledWith(
    python,
    ["-c", "print('ok')"],
    expect.objectContaining({
      env: expect.objectContaining({ VIRTUAL_ENV: path.join(uv.directory, ".venv") }),
    }),
  );
});
