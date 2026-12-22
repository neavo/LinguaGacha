import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { PiModelIndex } from "./pi-model-index";

const builtin = vi.hoisted(() => ({
  openai: {
    id: "shared",
    provider: "openai",
    api: "openai-completions",
    reasoning: false,
    contextWindow: 100,
    maxTokens: 20,
  },
  anthropic: {
    id: "other",
    provider: "anthropic",
    api: "anthropic-messages",
    reasoning: false,
    contextWindow: 200,
    maxTokens: 40,
  },
}));

vi.mock("./pi-providers", () => ({
  PI_PROVIDER_IDS: ["openai", "anthropic", "google"],
  read_builtin_pi_models: () => Object.values(builtin),
  PI_MODEL_DATA_GENERATED_AT: Date.parse("2026-01-01T00:00:00Z"),
}));

import { PiModelCatalog } from "./pi-model-catalog";

const modified = "Mon, 01 Jun 2026 00:00:00 GMT";
const newer = "Tue, 02 Jun 2026 00:00:00 GMT";
const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 隔离缓存目录和诊断记录，允许同一用例从磁盘重开目录。 */
async function create_catalog() {
  const root = await mkdtemp(path.join(tmpdir(), "lg-pi-catalog-"));
  roots.push(root);
  const file_path = path.join(root, "userdata", "pi-model-catalog.json");
  const warning = vi.fn();
  const paths = {
    get_user_data_path: (...parts: string[]) => path.join(root, "userdata", ...parts),
  };
  return { catalog: new PiModelCatalog(paths, { warning }), paths, file_path, warning };
}

/** 混合目录保留各自的模型类型，响应头驱动条件请求。 */
function model_res(
  provider: "openai" | "anthropic",
  changes: Record<string, unknown> = {},
  lm = modified,
  others: Record<string, unknown> = {},
): Response {
  const model = { ...builtin[provider], ...changes };
  return new Response(JSON.stringify({ [model.id]: model, ...others }), {
    status: 200,
    headers: { "Last-Modified": lm, ETag: '"new"', "Content-Type": "application/json" },
  });
}

/** 字符串原样写入，允许模拟不完整的缓存文件。 */
async function write_cache(file_path: string, content: unknown) {
  await mkdir(path.dirname(file_path), { recursive: true });
  await writeFile(file_path, typeof content === "string" ? content : JSON.stringify(content));
}

/** 按请求地址模拟各供应商响应，并保留条件请求头供核对。 */
function stub_fetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn(handler);
  vi.stubGlobal("fetch", spy);
  return spy;
}

describe("PiModelCatalog", () => {
  it("合并远端更新（含未知协议/compat/Vertex 显示名与输入变化）、经链接持久化并离线复用", async () => {
    const { catalog, paths, file_path, warning } = await create_catalog();
    const target_path = `${file_path}.target`;
    await write_cache(target_path, "{}");
    if (process.platform === "win32") await link(target_path, file_path);
    else await symlink(target_path, file_path, "file");

    const compat = { supportsStore: false, futureOption: { mode: "new" } };
    const thinkingLevelMap = { off: null, high: "vendor-high" };
    const inputLimits = { maxRequestBytes: 20_971_520 };
    stub_fetch((url) =>
      url.endsWith("/openai")
        ? model_res(
            "openai",
            {
              type: "chat",
              api: "google-vertex",
              name: "Vertex fixture",
              input: ["text", "image", "audio"],
              reasoning: true,
              contextWindow: 300,
              compat,
              thinkingLevelMap,
              inputLimits,
            },
            modified,
            { image: { id: "image", type: "image" } },
          )
        : url.endsWith("/anthropic")
          ? new Response("", { status: 404 })
          : new Response("{bad json", { status: 200, headers: { "Last-Modified": modified } }),
    );

    let before_commit: number | undefined;
    let candidate_window: number | undefined;
    await catalog.check(async (index, commit) => {
      before_commit = catalog.read().match_models(builtin.openai.id)[0]?.contextWindow;
      candidate_window = index.match_models(builtin.openai.id)[0]?.contextWindow;
      commit();
    });
    expect([before_commit, candidate_window]).toEqual([100, 300]);
    expect(catalog.read().models.find((m) => m.provider === "openai")).toMatchObject({
      name: "Vertex fixture",
      input: ["text", "image"],
      contextWindow: 300,
      compat,
      thinkingLevelMap,
      inputLimits,
    });
    expect(warning).toHaveBeenCalledTimes(2);
    expect(await readFile(target_path, "utf8")).toBe(await readFile(file_path, "utf8"));

    const offline = new PiModelCatalog(paths, { warning: vi.fn() });
    expect(offline.read().models).toEqual(catalog.read().models);
    const apply = vi.fn(async (_index: PiModelIndex, commit: () => void) => commit());
    stub_fetch((url, init) => {
      if (url.endsWith("/openai"))
        expect((init.headers as Record<string, string>)["If-None-Match"]).toBe('"new"');
      return new Response(null, { status: 304 });
    });
    await offline.check(apply);
    expect(apply).not.toHaveBeenCalled();

    stub_fetch((url) =>
      url.endsWith("/openai")
        ? model_res(
            "openai",
            { api: "future-api", name: "Vertex fixture", input: ["image"], compat },
            newer,
          )
        : new Response(null, { status: 304 }),
    );
    await offline.check(apply);
    expect(apply).toHaveBeenCalledOnce();
    expect(offline.read().models.find((m) => m.provider === "openai")).toMatchObject({
      api: "future-api",
      input: ["image"],
    });
  });

  it("空目录正常缓存、新增模型与较新空目录清除旧覆盖均正确带条件请求头", async () => {
    const { catalog, paths, file_path, warning } = await create_catalog();
    const apply = vi.fn(async (_index: PiModelIndex, commit: () => void) => commit());

    stub_fetch((url) =>
      url.endsWith("/google")
        ? new Response("{}", {
            status: 200,
            headers: { "Last-Modified": modified, ETag: '"empty"' },
          })
        : new Response(null, { status: 304 }),
    );
    await catalog.check(apply);
    expect(apply).not.toHaveBeenCalled();

    const added = { ...builtin.openai, provider: "google", id: "future" };
    const f_add = stub_fetch((url) =>
      url.endsWith("/google")
        ? new Response(JSON.stringify({ future: added }), {
            status: 200,
            headers: { "Last-Modified": newer, ETag: '"added"' },
          })
        : new Response(null, { status: 304 }),
    );
    const r1 = new PiModelCatalog(paths, { warning });
    await r1.check(apply);
    expect(f_add.mock.calls).toContainEqual([
      expect.stringContaining("/google"),
      expect.objectContaining({ headers: { "If-None-Match": '"empty"' } }),
    ]);
    expect(r1.read().models).toEqual([builtin.openai, builtin.anthropic, added]);

    // 较新空目录清除旧覆盖恢复基线，重启 304 发送 If-Modified-Since
    const other = { ...builtin.anthropic, contextWindow: 400 };
    await write_cache(file_path, {
      version: 2,
      providers: {
        openai: {
          modified: Date.parse(modified),
          etag: '"old"',
          models: [{ ...builtin.openai, contextWindow: 300 }],
        },
        anthropic: { modified: Date.parse(modified), etag: '"other"', models: [other] },
      },
    });
    const r2 = new PiModelCatalog(paths, { warning });
    stub_fetch((url) =>
      url.endsWith("/openai")
        ? new Response("{}", { status: 200, headers: { "Last-Modified": newer } })
        : new Response(null, { status: 304 }),
    );
    await r2.check(apply);
    expect(r2.read().models).toEqual([builtin.openai, other]);

    const f_ims = stub_fetch(() => new Response(null, { status: 304 }));
    await new PiModelCatalog(paths, { warning }).check(apply);
    expect(f_ims.mock.calls).toContainEqual([
      expect.stringContaining("/openai"),
      expect.objectContaining({ headers: { "If-Modified-Since": newer } }),
    ]);
    expect(warning).not.toHaveBeenCalled();
  });

  it("坏缓存、v1 旧缓存、早于内置、部分损坏、旧远端与字段顺序变化均安全回退或忽略", async () => {
    const { paths, file_path } = await create_catalog();
    for (const bad of [
      "{bad json",
      {
        version: 1,
        providers: {
          openai: {
            modified: Date.parse(modified),
            models: [{ ...builtin.openai, contextWindow: 999 }],
          },
        },
      },
      {
        version: 2,
        providers: {
          openai: {
            modified: Date.parse("2025-12-31T00:00:00Z"),
            models: [{ ...builtin.openai, contextWindow: 999 }],
          },
        },
      },
    ]) {
      await write_cache(file_path, bad);
      expect(new PiModelCatalog(paths, { warning: vi.fn() }).read().models[0]?.contextWindow).toBe(
        100,
      );
    }

    const warn = vi.fn();
    await write_cache(file_path, {
      version: 2,
      providers: {
        openai: { modified: "invalid", models: [{ ...builtin.openai, contextWindow: 999 }] },
        anthropic: {
          modified: Date.parse(modified),
          models: [{ ...builtin.anthropic, contextWindow: 300 }],
        },
        google: {
          modified: Date.parse(modified),
          models: [{ ...builtin.openai, provider: "google", contextWindow: 0 }],
        },
        unlisted: {
          modified: Date.parse(modified),
          models: [{ ...builtin.openai, provider: "unlisted" }],
        },
      },
    });
    expect(new PiModelCatalog(paths, { warning: warn }).read().models).toEqual([
      builtin.openai,
      { ...builtin.anthropic, contextWindow: 300 },
    ]);
    expect(warn).toHaveBeenCalledTimes(2);

    await write_cache(file_path, {
      version: 2,
      providers: {
        openai: {
          modified: Date.parse(modified),
          models: [
            {
              ...builtin.openai,
              contextWindow: 300,
              compat: { supportsStore: true, supportsReasoningEffort: false },
            },
          ],
        },
      },
    });
    const cat = new PiModelCatalog(paths, { warning: vi.fn() });
    const apply = vi.fn();
    stub_fetch((url) =>
      url.endsWith("/openai")
        ? model_res("openai", { contextWindow: 150 }, "Sun, 31 May 2026 00:00:00 GMT")
        : new Response(null, { status: 304 }),
    );
    await cat.check(apply);
    expect(cat.read().models.find((m) => m.provider === "openai")?.contextWindow).toBe(300);

    stub_fetch((url) =>
      url.endsWith("/openai")
        ? model_res(
            "openai",
            {
              contextWindow: 300,
              compat: { supportsReasoningEffort: false, supportsStore: true },
              name: "Label",
            },
            newer,
          )
        : new Response(null, { status: 304 }),
    );
    await cat.check(apply);
    expect(apply).not.toHaveBeenCalled();
  });

  it("非法远端字段、持久化失败、退出取消与总超时均按边界处理", async () => {
    for (const invalid of [
      { thinkingLevelMap: { high: 3 } },
      { inputLimits: { maxRequestBytes: 0 } },
      { type: 42 },
      { compat: { supportsStore: "yes" }, contextWindow: 999 },
    ]) {
      const { catalog, warning } = await create_catalog();
      stub_fetch((url) =>
        url.endsWith("/openai")
          ? model_res("openai", invalid)
          : new Response(null, { status: 304 }),
      );
      const apply = vi.fn();
      await catalog.check(apply);
      expect(apply).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalled();
    }

    const write_fail = await create_catalog();
    await mkdir(write_fail.file_path, { recursive: true });
    stub_fetch((url) =>
      url.endsWith("/openai")
        ? model_res("openai", { contextWindow: 300 })
        : new Response(null, { status: 304 }),
    );
    await write_fail.catalog.check(vi.fn());
    expect(write_fail.catalog.read().models).toEqual([builtin.openai, builtin.anthropic]);
    expect(write_fail.warning).toHaveBeenCalledWith(expect.any(String), {
      error: expect.any(Error),
    });

    const abortable = (_url: string, init: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener("abort", () =>
          rej(new DOMException("aborted", "AbortError")),
        );
      });
    const cancelled = await create_catalog();
    stub_fetch(abortable);
    const c_apply = vi.fn();
    const checking = cancelled.catalog.check(c_apply);
    cancelled.catalog.dispose();
    await checking;
    expect(c_apply).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      const timed = await create_catalog();
      stub_fetch((url, init) =>
        url.endsWith("/openai")
          ? model_res("openai", { contextWindow: 300 })
          : abortable(url, init),
      );
      const t_apply = vi.fn(async (_index: PiModelIndex, commit: () => void) => commit());
      const p = timed.catalog.check(t_apply);
      await vi.runAllTimersAsync();
      await p;
      expect(timed.catalog.read().models.find((m) => m.provider === "openai")?.contextWindow).toBe(
        300,
      );
      expect(t_apply).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
