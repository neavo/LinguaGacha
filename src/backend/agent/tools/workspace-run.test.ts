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
  it("模型可见的来源识别声明与真实契约双向兼容", () => {
    const tool = create_agent_workspace_run_tool({
      run: async () => ({ images: [], execution: workspace_execution() }),
      refresh_skills: async () => {},
    });
    const project = [...tool.description.matchAll(/```ts\n([\s\S]*?)\n```/gu)].find((m) =>
      m[1]!.includes("ProjectSourceInspection"),
    )![1]!;
    check_typescript([
      `import type { SourceInspection } from ${JSON.stringify(path.resolve("src/shared/project-file-changes.ts").replaceAll("\\", "/"))};
      import type { queryItemContexts } from ${JSON.stringify(path.resolve("src/backend/agent/project/item-contexts.ts").replaceAll("\\", "/"))};
      ${project.replace("declare module '@lg/project'", "declare namespace Project")}
      const inspections: SourceInspection[] = await Project.inspectSources(['input']);
      const described: Project.SourceInspection[] = inspections;
      const realQuery: typeof queryItemContexts = Project.queryItemContexts;
      const describedQuery: typeof Project.queryItemContexts = realQuery;`,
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
      // @ts-expect-error 受限模式不暴露暂存生成接口。
      RestrictedProject.generateFiles;
      // @ts-expect-error 受限模式不暴露工程变更写入接口。
      ws.writeChanges;
      // @ts-expect-error 受限模式不暴露主会话阶段汇报接口。
      ws.setDoing;`,
    ]);
  });

  it("输出图片作为 image content 返回且不入 details，校验超时并保留取消前成功结果", async () => {
    const released = Promise.withResolvers<void>();
    const run = vi.fn<Parameters<typeof create_agent_workspace_run_tool>[0]["run"]>(async (req) => {
      if (req.callId === "abort-win") await released.promise;
      return {
        execution: workspace_execution(),
        images:
          req.callId === "image"
            ? [
                {
                  path: "work/image.webp",
                  image: {
                    mimeType: "image/webp" as const,
                    data: "aW1hZ2U=",
                    width: 100,
                    height: 50,
                  },
                },
              ]
            : [],
      };
    });
    const tool = create_agent_workspace_run_tool({ run, refresh_skills: async () => {} });

    const img_res = await tool.execute({ script: "1;" }, ...agent_tool_call("image"));
    expect(img_res.output).toContainEqual({
      type: "image",
      mimeType: "image/webp",
      data: "aW1hZ2U=",
    });
    expect(img_res.details).toMatchObject({
      images: [{ path: "work/image.webp", mime_type: "image/webp", width: 100, height: 50 }],
    });
    expect(JSON.stringify(img_res.details)).not.toContain("aW1hZ2U=");

    await tool.execute({ script: "2;", timeout_seconds: 900 }, ...agent_tool_call("explicit"));
    expect(run.mock.calls.map(([r]) => r)).toEqual([
      {
        script: "1;",
        timeoutMs: AGENT_WORKSPACE_RUNTIME_POLICY.defaultTimeoutSeconds * 1000,
        callId: "image",
      },
      { script: "2;", timeoutMs: 900_000, callId: "explicit" },
    ]);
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
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
    controller.abort(new Error("stop"));
    released.resolve();
    await expect(pending).resolves.toHaveProperty("details", workspace_execution());
  });

  it("脚本成功或失败均刷新技能，单边与双边失败保留主回执与原始原因", async () => {
    const script_err = new AgentToolError({ code: "script_failed", scriptPath: "work/run.mjs" });
    const refresh_err = new Error("刷新失败");
    const refresh_skills = vi.fn(async () => {});

    const failed = create_agent_workspace_run_tool({
      run: async () => {
        throw script_err;
      },
      refresh_skills,
    });
    await expect(failed.execute({ script: "throw 1;" }, ...agent_tool_call("a"))).rejects.toBe(
      script_err,
    );
    expect(refresh_skills).toHaveBeenCalledOnce();

    const refresh_only = create_agent_workspace_run_tool({
      run: async () => ({ images: [], execution: workspace_execution() }),
      refresh_skills: async () => {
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
      refresh_skills: async () => {
        throw refresh_err;
      },
    });
    await expect(
      both.execute({ script: "throw 1;" }, ...agent_tool_call("c")),
    ).rejects.toMatchObject({
      cause: script_err,
      errors: [script_err, refresh_err],
    });

    // 受限子代理模式不传 `refresh_skills`，脚本可正常返回而不触发技能刷新。
    const restricted = create_agent_workspace_run_tool({
      run: async () => ({ images: [], execution: workspace_execution() }),
      restricted: true,
    });
    await expect(
      restricted.execute({ script: "1;" }, ...agent_tool_call("sub")),
    ).resolves.toHaveProperty("details", workspace_execution());
  });
});
