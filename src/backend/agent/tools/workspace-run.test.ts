import path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { agent_tool_call } from "../../../test/agent-tool-fixture";
import { workspace_execution } from "../../../test/agent-workspace-fixture";
import { check_typescript } from "../../../test/typescript-fixture";
import { AgentToolError } from "../tool-definition";
import { AGENT_WORKSPACE_RUNTIME_POLICY } from "../workspace/runtime/policy";
import { create_agent_workspace_run_tool } from "./workspace-run";

describe("workspace_run", () => {
  it("模型可见的工程接口与真实契约双向兼容", () => {
    const tool = create_agent_workspace_run_tool({
      run: async () => ({ images: [], execution: workspace_execution() }),
      refresh_context: async () => [],
    });
    const project = [...tool.description.matchAll(/```ts\n([\s\S]*?)\n```/gu)].find((m) =>
      m[1]!.includes("ProjectSourceInspection"),
    )![1]!;
    check_typescript([
      `import type { SourceInspection } from ${JSON.stringify(path.resolve("src/shared/project-file-changes.ts").replaceAll("\\", "/"))};
      import type { queryItemContexts } from ${JSON.stringify(path.resolve("src/backend/agent/project/item-contexts.ts").replaceAll("\\", "/"))};
      import type { inspectItemLayout } from ${JSON.stringify(path.resolve("src/backend/agent/project/item-layout.ts").replaceAll("\\", "/"))};
      ${project.replace("declare module '@lg/project'", "declare namespace Project")}
      const inspections: SourceInspection[] = await Project.inspectSources(['input']);
      const described: Project.SourceInspection[] = inspections;
      const realQuery: typeof queryItemContexts = Project.queryItemContexts;
      const describedQuery: typeof Project.queryItemContexts = realQuery;
      const realLayout: typeof inspectItemLayout = Project.inspectItemLayout;
      const describedLayout: typeof Project.inspectItemLayout = realLayout;`,
    ]);

    // 受限子代理模式：验证嵌入的 `@lg/project` 与 `ws` 声明可编译且已移除写回与状态接口。
    const restricted_tool = create_agent_workspace_run_tool({
      run: async () => ({ images: [], execution: workspace_execution() }),
      restricted: true,
    });
    const ts_blocks = [...restricted_tool.description.matchAll(/```ts\n([\s\S]*?)\n```/gu)].map(
      (m) => m[1]!,
    );
    const restricted_project = ts_blocks.find((b) => b.includes("ProjectSourceInspection"))!;
    const restricted_ws = ts_blocks.find((b) => b.includes("declare const ws:"))!;
    check_typescript([
      `${restricted_project.replace("declare module '@lg/project'", "declare namespace RestrictedProject")}
      ${restricted_ws}
      const workDir: string = ws.workDirectory;
      void workDir;
      await RestrictedProject.inspectItemLayout([]);
      // @ts-expect-error 受限模式不暴露暂存生成接口。
      RestrictedProject.generateFiles;
      // @ts-expect-error 受限模式不暴露工程变更写入接口。
      ws.writeChanges;
      // @ts-expect-error 受限模式不暴露主会话阶段汇报接口。
      ws.setDoing;
      // @ts-expect-error 受限模式不暴露全局角色设定读写接口。
      ws.readPersonality;
      // @ts-expect-error 受限模式不暴露全局角色设定写入接口。
      ws.writePersonality;
      // @ts-expect-error 受限模式不暴露全局自定义指令读取接口。
      ws.readInstruction;
      // @ts-expect-error 受限模式不暴露全局自定义指令写入接口。
      ws.writeInstruction;`,
    ]);
  });

  it("输出图片作为 image content 返回且不入 details，校验超时并保留取消前成功结果", async () => {
    const released = Promise.withResolvers<void>();
    const image = (path: string, data: string) => ({
      path,
      image: { mimeType: "image/webp" as const, data, width: 100, height: 50 },
    });
    const run = vi.fn<Parameters<typeof create_agent_workspace_run_tool>[0]["run"]>(async (req) => {
      if (req.callId === "abort-win") await released.promise;
      const images = [];
      if (req.callId === "image") images.push(image("work/image.webp", "aW1hZ2U="));
      if (req.callId === "multi-image")
        images.push(image("work/a.webp", "YWJj"), image("work/b.webp", "ZGVm"));
      return { execution: workspace_execution(), images };
    });
    const refresh_context = vi.fn(async (): Promise<readonly string[]> => []);
    const tool = create_agent_workspace_run_tool({ run, refresh_context });

    const img_res = await tool.execute({ script: "1;" }, ...agent_tool_call("image"));
    expect(img_res.output).toContainEqual({
      type: "image",
      mimeType: "image/webp",
      data: "aW1hZ2U=",
    });
    expect(img_res.output?.filter((part) => part.type === "text")).toHaveLength(1);
    expect(img_res.details).toMatchObject({
      images: [{ path: "work/image.webp", mime_type: "image/webp", width: 100, height: 50 }],
    });
    expect(JSON.stringify(img_res.details)).not.toContain("aW1hZ2U=");

    refresh_context.mockResolvedValueOnce([
      "目录",
      "<custom_personality>\n新\n</custom_personality>",
    ]);
    const multi_res = await tool.execute({ script: "1;" }, ...agent_tool_call("multi-image"));
    expect(multi_res.output?.slice(1)).toEqual([
      { type: "text", text: "[Image 1/2: work/a.webp]" },
      { type: "image", mimeType: "image/webp", data: "YWJj" },
      { type: "text", text: "[Image 2/2: work/b.webp]" },
      { type: "image", mimeType: "image/webp", data: "ZGVm" },
      { type: "text", text: "目录" },
      { type: "text", text: "<custom_personality>\n新\n</custom_personality>" },
    ]);
    await tool.execute({ script: "2;", timeout_seconds: 900 }, ...agent_tool_call("explicit"));
    expect(run.mock.calls[0]![0]).toMatchObject({
      script: "1;",
      timeoutMs: AGENT_WORKSPACE_RUNTIME_POLICY.defaultTimeoutSeconds * 1000,
      callId: "image",
    });
    expect(run.mock.lastCall![0]).toMatchObject({
      script: "2;",
      timeoutMs: 900_000,
      callId: "explicit",
    });
    const { minTimeoutSeconds, maxTimeoutSeconds } = AGENT_WORKSPACE_RUNTIME_POLICY;
    for (const timeout_seconds of [minTimeoutSeconds - 1, maxTimeoutSeconds + 1]) {
      expect(() =>
        validateToolArguments(tool, {
          type: "toolCall",
          id: "bad",
          name: tool.name,
          arguments: { script: "1;", timeout_seconds },
        }),
      ).toThrow();
    }

    // 调用期间收到 abort 仍保留实际成功的执行结果。
    const controller = new AbortController();
    const pending = tool.execute(
      { script: "3;" },
      ...agent_tool_call("abort-win", controller.signal),
    );
    await vi.waitFor(() => expect(run.mock.lastCall?.[0].callId).toBe("abort-win"));
    controller.abort(new Error("stop"));
    released.resolve();
    await expect(pending).resolves.toHaveProperty("details", workspace_execution());
  });

  it("脚本成功或失败均触发上下文刷新，单边与双边失败保留主回执与原始原因", async () => {
    const script_err = new AgentToolError({ code: "script_failed", scriptPath: "work/run.mjs" });
    const refresh_err = new Error("刷新失败");
    const refresh_context = vi.fn(async () => []);

    const failed = create_agent_workspace_run_tool({
      run: async () => {
        throw script_err;
      },
      refresh_context,
    });
    await expect(failed.execute({ script: "throw 1;" }, ...agent_tool_call("a"))).rejects.toBe(
      script_err,
    );
    expect(refresh_context).toHaveBeenCalledExactlyOnceWith(false);

    const refresh_only = create_agent_workspace_run_tool({
      run: async () => ({ images: [], execution: workspace_execution() }),
      refresh_context: async () => {
        throw refresh_err;
      },
    });
    await expect(
      refresh_only.execute({ script: "1;" }, ...agent_tool_call("b")),
    ).rejects.toMatchObject({
      cause: refresh_err,
    });

    const both = create_agent_workspace_run_tool({
      run: async () => {
        throw script_err;
      },
      refresh_context: async () => {
        throw refresh_err;
      },
    });
    await expect(
      both.execute({ script: "throw 1;" }, ...agent_tool_call("c")),
    ).rejects.toMatchObject({
      cause: script_err,
      errors: [script_err, refresh_err],
    });
  });
});
