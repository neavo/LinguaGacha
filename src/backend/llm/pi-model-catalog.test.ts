import { link, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { PiModelIndex } from "./pi-model-index";
import { afterEach, describe, expect, it, vi } from "vitest";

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

vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  getBuiltinProviders: () => ["openai", "anthropic", "google", "unlisted"],
  getBuiltinModels: (provider: string) =>
    [...Object.values(builtin), { ...builtin.openai, provider: "unlisted" }].filter(
      (model) => model.provider === provider,
    ),
  getBuiltinModelDataGeneratedAt: () => Date.parse("2026-01-01T00:00:00Z"),
}));

import { PiModelCatalog } from "./pi-model-catalog";

const modified = "Mon, 01 Jun 2026 00:00:00 GMT";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** 用临时文件验证真实缓存读写，网络由各用例提供。 */
async function create_catalog() {
  const root = await mkdtemp(path.join(tmpdir(), "lg-pi-catalog-"));
  roots.push(root);
  const file_path = path.join(root, "userdata", "pi-model-catalog.json");
  const warning = vi.fn();
  const paths = {
    get_user_data_path: (...parts: string[]) => path.join(root, "userdata", ...parts),
  };
  return {
    catalog: new PiModelCatalog(paths, { warning }),
    paths,
    file_path,
    warning,
  };
}

/** 构造供应商响应，日期与 ETag 用于检查条件请求和新旧判断。 */
function response(
  provider: "openai" | "anthropic",
  changes: Record<string, unknown> = {},
): Response {
  const model = { ...builtin[provider], ...changes };
  return new Response(JSON.stringify({ [model.id]: model }), {
    status: 200,
    headers: { "Last-Modified": modified, ETag: '"new"', "Content-Type": "application/json" },
  });
}

describe("PiModelCatalog", () => {
  it("Vertex 目录保留显示名，输入类型变化会触发更新", async () => {
    const { catalog, paths, warning } = await create_catalog();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? response("openai", {
              api: "google-vertex",
              name: "Vertex fixture",
              input: ["text", "image", "audio"],
            })
          : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn();
    await catalog.check(async (_models, commit) => {
      apply();
      commit();
    });
    expect(apply).toHaveBeenCalledOnce();
    expect(
      new PiModelCatalog(paths, { warning })
        .read()
        .models.find((model) => model.provider === "openai"),
    ).toMatchObject({ name: "Vertex fixture", input: ["text", "image"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!url.endsWith("/openai")) return new Response(null, { status: 304 });
        const updated = response("openai", {
          api: "google-vertex",
          name: "Vertex fixture",
          input: ["image"],
        });
        updated.headers.set("Last-Modified", "Tue, 02 Jun 2026 00:00:00 GMT");
        return updated;
      }),
    );
    await catalog.check(async (_models, commit) => {
      apply();
      commit();
    });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(catalog.read().models.find((model) => model.provider === "openai")).toMatchObject({
      name: "Vertex fixture",
      input: ["image"],
    });
  });
  it("公开 Schema 校验保留缺省语义和未知字段，缓存重开仍保留原值", async () => {
    const { catalog, paths, warning } = await create_catalog();
    const compat = {
      supportsStore: false,
      futureOption: { mode: "new" },
      supportsFuture: "future",
    };
    const thinkingLevelMap = { off: null, high: "vendor-high" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? response("openai", { compat, thinkingLevelMap })
          : new Response(null, { status: 304 }),
      ),
    );
    await catalog.check(async (_models, commit) => commit());
    const model = catalog.read().models.find((model) => model.provider === "openai")!;
    expect(model.compat).toEqual(compat);
    expect(model.thinkingLevelMap).toEqual(thinkingLevelMap);
    expect(warning).not.toHaveBeenCalled();
    expect(new PiModelCatalog(paths, { warning }).read().models).toEqual(catalog.read().models);
  });

  it("远端思考档位无效时保留离线目录并记录原因", async () => {
    const changes = { thinkingLevelMap: { high: 3 } };
    const { catalog, warning } = await create_catalog();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai") ? response("openai", changes) : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn();
    await catalog.check(apply);
    expect(apply).not.toHaveBeenCalled();
    expect(catalog.read().models).toContainEqual(builtin.openai);
    expect(warning).toHaveBeenCalledOnce();
  });

  it("未知协议保留 compat 供后续 SDK 消费", async () => {
    const { catalog } = await create_catalog();
    const changes = { api: "future-api", compat: { supportsStrictMode: "provider-defined" } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai") ? response("openai", changes) : new Response(null, { status: 304 }),
      ),
    );
    await catalog.check(async (_models, commit) => commit());
    expect(catalog.read().models.find((model) => model.provider === "openai")).toMatchObject(
      changes,
    );
  });
  it("已知供应商的空目录正常缓存，后续较新目录纳入新增聊天模型", async () => {
    const { catalog, paths, file_path, warning } = await create_catalog();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/google")
          ? new Response("{}", {
              status: 200,
              headers: { "Last-Modified": modified, ETag: '"empty"' },
            })
          : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn(async (_index: PiModelIndex, commit: () => void) => commit());
    await catalog.check(apply);
    expect(warning).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file_path, "utf8")).providers.google).toEqual({
      modified: Date.parse(modified),
      etag: '"empty"',
      models: [],
    });

    const restarted = new PiModelCatalog(paths, { warning });
    const added = { ...builtin.openai, provider: "google", id: "future" };
    const newer = "Tue, 02 Jun 2026 00:00:00 GMT";
    const fetch_mock = vi.fn(async (url: string, _options: RequestInit) =>
      url.endsWith("/google")
        ? new Response(JSON.stringify({ future: added }), {
            status: 200,
            headers: { "Last-Modified": newer, ETag: '"added"' },
          })
        : new Response(null, { status: 304 }),
    );
    vi.stubGlobal("fetch", fetch_mock);
    await restarted.check(apply);
    expect(fetch_mock.mock.calls).toContainEqual([
      expect.stringContaining("/google"),
      expect.objectContaining({ headers: { "If-None-Match": '"empty"' } }),
    ]);
    expect(restarted.read().models).toEqual([builtin.openai, builtin.anthropic, added]);
    expect(apply).toHaveBeenCalledOnce();
    expect(warning).not.toHaveBeenCalled();
  });

  it("较新空目录清除旧覆盖并恢复基线，重启和 304 保留空缓存与其它供应商", async () => {
    const { paths, file_path, warning } = await create_catalog();
    const overridden = { ...builtin.openai, reasoning: true, contextWindow: 300 };
    const added = { ...overridden, id: "remote-only" };
    const other = { ...builtin.anthropic, contextWindow: 400 };
    const previous = {
      version: 2,
      providers: {
        openai: { modified: Date.parse(modified), etag: '"old"', models: [overridden, added] },
        anthropic: { modified: Date.parse(modified), etag: '"other"', models: [other] },
      },
    };
    await mkdir(path.dirname(file_path), { recursive: true });
    await writeFile(file_path, JSON.stringify(previous));
    const catalog = new PiModelCatalog(paths, { warning });
    expect(catalog.read().models).toEqual([overridden, other, added]);

    const newer = "Tue, 02 Jun 2026 00:00:00 GMT";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? new Response("{}", { status: 200, headers: { "Last-Modified": newer } })
          : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn(async (_index: PiModelIndex, commit: () => void) => commit());
    await catalog.check(apply);
    expect(catalog.read().models).toEqual([builtin.openai, other]);
    expect(apply).toHaveBeenCalledOnce();
    const cached = JSON.parse(await readFile(file_path, "utf8"));
    expect(cached.providers.openai).toEqual({ modified: Date.parse(newer), models: [] });
    expect(cached.providers.anthropic).toEqual(previous.providers.anthropic);

    const restarted = new PiModelCatalog(paths, { warning });
    expect(restarted.read().models).toEqual([builtin.openai, other]);
    const fetch_unchanged = vi.fn(
      async (_url: string, _options: RequestInit) => new Response(null, { status: 304 }),
    );
    vi.stubGlobal("fetch", fetch_unchanged);
    apply.mockClear();
    await restarted.check(apply);
    expect(fetch_unchanged.mock.calls).toContainEqual([
      expect.stringContaining("/openai"),
      expect.objectContaining({ headers: { "If-Modified-Since": newer } }),
    ]);
    expect(restarted.read().models).toEqual([builtin.openai, other]);
    expect(apply).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(file_path, "utf8"))).toEqual(cached);
    expect(warning).not.toHaveBeenCalled();
  });

  it("合并较新供应商目录并经链接持久化，离线重启继续使用缓存", async () => {
    const { catalog, paths, file_path, warning } = await create_catalog();
    const target_path = `${file_path}.target`;
    await mkdir(path.dirname(file_path), { recursive: true });
    await writeFile(target_path, "{}");
    // Windows 文件软连接需要额外权限，硬链接同样能检验写入是否替换了原路径。
    if (process.platform === "win32") await link(target_path, file_path);
    else await symlink(target_path, file_path, "file");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? response("openai", { reasoning: true, contextWindow: 300 })
          : url.endsWith("/anthropic")
            ? new Response("", { status: 404 })
            : new Response("{bad json", { status: 200, headers: { "Last-Modified": modified } }),
      ),
    );
    let before_commit: number | undefined;
    let candidate_window: number | undefined;
    await catalog.check(async (index, commit) => {
      before_commit = catalog.read().match_models(builtin.openai.id)[0]?.contextWindow;
      candidate_window = index.match_models(builtin.openai.id)[0]?.contextWindow;
      commit();
    });
    expect(before_commit).toBe(builtin.openai.contextWindow);
    expect(candidate_window).toBe(300);
    expect(catalog.read().match_models(builtin.openai.id)).toMatchObject([
      { reasoning: true, contextWindow: 300 },
    ]);
    expect(catalog.read().match_models(builtin.anthropic.id)).toEqual([builtin.anthropic]);
    expect(catalog.get_snapshot().revision).toBe(1);
    for (const provider of ["anthropic", "google"])
      expect(warning).toHaveBeenCalledWith(expect.any(String), {
        error: expect.any(Error),
        context: { provider },
        targets: { console: false, window: false },
      });
    expect(JSON.parse(await readFile(file_path, "utf8")).providers.openai.etag).toBe('"new"');
    expect(await readFile(target_path, "utf8")).toBe(await readFile(file_path, "utf8"));

    const offline = new PiModelCatalog(paths, { warning: vi.fn() });
    expect(offline.read().models.find((model) => model.provider === "openai")?.contextWindow).toBe(
      300,
    );
    const fetch = vi.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith("/openai"))
        expect((options.headers as Record<string, string>)["If-None-Match"]).toBe('"new"');
      return new Response(null, { status: 304 });
    });
    vi.stubGlobal("fetch", fetch);
    const apply = vi.fn();
    await offline.check(async () => {
      apply();
    });
    expect(apply).not.toHaveBeenCalled();
  });

  it("坏缓存和早于内置的缓存回退，旧远端结果保留已有有效缓存", async () => {
    const { paths, file_path } = await create_catalog();
    await mkdir(path.dirname(file_path), { recursive: true });
    await writeFile(file_path, "{bad json");
    const warning = vi.fn();
    expect(new PiModelCatalog(paths, { warning }).read().models[0]?.contextWindow).toBe(100);
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      error: expect.any(Error),
      targets: { console: false, window: false },
    });

    await writeFile(
      file_path,
      JSON.stringify({
        version: 2,
        providers: {
          openai: {
            modified: Date.parse("2025-12-31T00:00:00Z"),
            models: [{ ...builtin.openai, contextWindow: 999 }],
          },
        },
      }),
    );
    expect(new PiModelCatalog(paths, { warning: vi.fn() }).read().models[0]?.contextWindow).toBe(
      100,
    );

    await writeFile(
      file_path,
      JSON.stringify({
        version: 2,
        providers: {
          openai: {
            modified: Date.parse(modified),
            etag: '"cached"',
            models: [{ ...builtin.openai, contextWindow: 300 }],
          },
        },
      }),
    );
    const cached = new PiModelCatalog(paths, { warning: vi.fn() });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? new Response(JSON.stringify({ shared: { ...builtin.openai, contextWindow: 150 } }), {
              status: 200,
              headers: { "Last-Modified": "Sun, 31 May 2026 00:00:00 GMT" },
            })
          : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn();
    await cached.check(async () => {
      apply();
    });
    expect(cached.read().models.find((model) => model.provider === "openai")?.contextWindow).toBe(
      300,
    );
    expect(apply).not.toHaveBeenCalled();
  });

  it("字段顺序和元数据变化不提示，非法兼容字段保留旧供应商", async () => {
    const { paths, file_path } = await create_catalog();
    await mkdir(path.dirname(file_path), { recursive: true });
    await writeFile(
      file_path,
      JSON.stringify({
        version: 2,
        providers: {
          openai: {
            modified: Date.parse(modified),
            etag: '"old"',
            models: [
              {
                ...builtin.openai,
                compat: { supportsStore: true, supportsReasoningEffort: false },
              },
            ],
          },
        },
      }),
    );
    const catalog = new PiModelCatalog(paths, { warning: vi.fn() });
    const newer = "Tue, 02 Jun 2026 00:00:00 GMT";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? new Response(
              JSON.stringify({
                shared: {
                  compat: { supportsReasoningEffort: false, supportsStore: true },
                  ...builtin.openai,
                  name: "Changed label",
                  baseUrl: "https://new.example/v1",
                },
              }),
              { status: 200, headers: { "Last-Modified": newer } },
            )
          : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn();
    await catalog.check(async () => {
      apply();
    });
    expect(apply).not.toHaveBeenCalled();
    expect(catalog.get_snapshot().revision).toBe(0);

    const warning = vi.fn();
    const invalid = new PiModelCatalog(paths, { warning });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? new Response(
              JSON.stringify({
                shared: { ...builtin.openai, compat: { supportsStore: "yes" }, contextWindow: 999 },
              }),
              {
                status: 200,
                headers: { "Last-Modified": "Wed, 03 Jun 2026 00:00:00 GMT" },
              },
            )
          : new Response(null, { status: 304 }),
      ),
    );
    await invalid.check(async () => {
      apply();
    });
    expect(invalid.read().models.find((model) => model.provider === "openai")?.contextWindow).toBe(
      100,
    );
    expect(warning).toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("退出取消在途下载，不应用半成品", async () => {
    const { catalog, warning } = await create_catalog();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, options: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            options.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    const apply = vi.fn();
    const checking = catalog.check(async () => {
      apply();
    });
    catalog.dispose();
    await checking;
    expect(apply).not.toHaveBeenCalled();
    expect(catalog.get_snapshot().revision).toBe(0);
    expect(warning).not.toHaveBeenCalled();
  });

  it("总超时保留已完成供应商并应用部分有效更新", async () => {
    vi.useFakeTimers();
    try {
      const { catalog, warning } = await create_catalog();
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, options: RequestInit) =>
          url.endsWith("/openai")
            ? Promise.resolve(response("openai", { contextWindow: 300 }))
            : new Promise<Response>((_resolve, reject) => {
                options.signal?.addEventListener("abort", () =>
                  reject(new DOMException("aborted", "AbortError")),
                );
              }),
        ),
      );
      const apply = vi.fn(async (_index: PiModelIndex, commit: () => void) => {
        commit();
      });
      const checking = catalog.check(apply);
      await vi.runAllTimersAsync();
      await checking;
      expect(
        catalog.read().models.find((model) => model.provider === "openai")?.contextWindow,
      ).toBe(300);
      expect(apply).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith(expect.any(String), {
        targets: { console: false, window: false },
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("旧版缓存回退到内置目录，首次请求重新获取数据", async () => {
    const { paths, file_path } = await create_catalog();
    await mkdir(path.dirname(file_path), { recursive: true });
    await writeFile(
      file_path,
      JSON.stringify({
        version: 1,
        providers: {
          openai: {
            modified: Date.parse(modified),
            etag: '"old"',
            models: [{ ...builtin.openai, contextWindow: 999 }],
          },
        },
      }),
    );
    const catalog = new PiModelCatalog(paths, { warning: vi.fn() });
    const fetch_mock = vi.fn(async (_url: string) => new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetch_mock);
    await catalog.check(async (_models, commit) => commit());
    expect(catalog.read().models.find((model) => model.provider === "openai")?.contextWindow).toBe(
      builtin.openai.contextWindow,
    );
    expect(fetch_mock.mock.calls).toEqual(
      expect.arrayContaining([
        [expect.stringContaining("/openai"), expect.objectContaining({ headers: {} })],
      ]),
    );
  });

  it("缓存供应商条目损坏时仅保留文件诊断，其他有效缓存继续可用", async () => {
    const { paths, file_path, warning } = await create_catalog();
    await mkdir(path.dirname(file_path), { recursive: true });
    await writeFile(
      file_path,
      JSON.stringify({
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
        },
      }),
    );
    const catalog = new PiModelCatalog(paths, { warning });
    expect(catalog.read().models).toEqual([
      builtin.openai,
      { ...builtin.anthropic, contextWindow: 300 },
    ]);
    for (const provider of ["openai", "google"])
      expect(warning).toHaveBeenCalledWith(expect.any(String), {
        error: expect.any(Error),
        context: { provider },
        targets: { console: false, window: false },
      });
  });

  it("缓存写入失败时保留可见警告且不切换当前目录", async () => {
    const { catalog, file_path, warning } = await create_catalog();
    await mkdir(file_path, { recursive: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/openai")
          ? response("openai", { contextWindow: 300 })
          : new Response(null, { status: 304 }),
      ),
    );
    const apply = vi.fn();
    await catalog.check(apply);
    expect(catalog.read().models).toEqual([builtin.openai, builtin.anthropic]);
    expect(catalog.get_snapshot().revision).toBe(0);
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      error: expect.any(Error),
    });
    expect(apply).not.toHaveBeenCalled();
  });

  it("未收录的供应商同时排除在离线目录和联网更新之外", async () => {
    const { catalog } = await create_catalog();
    expect(catalog.read().models.some((model) => model.provider === "unlisted")).toBe(false);
    const fetch_mock = vi.fn(async (_url: string) => new Response(null, { status: 304 }));
    vi.stubGlobal("fetch", fetch_mock);
    await catalog.check(async () => {});
    expect(fetch_mock.mock.calls.some(([url]) => url.endsWith("/unlisted"))).toBe(false);
  });
});
