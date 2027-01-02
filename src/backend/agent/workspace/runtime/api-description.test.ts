import { describe, it } from "vitest";

import { check_typescript } from "../../../../test/typescript-fixture";
import { format_agent_workspace_typescript_api } from "./api-description";

describe("Agent Workspace 工具说明投影", () => {
  it("生成声明可用于读取契约和调用宿主，缺少必填参数时报错", () => {
    check_typescript([
      `${format_agent_workspace_typescript_api()}
ws.emitImage("work/page.png");
const doing: Promise<void> = ws.setDoing("检查章节");
ws.setDoing(null);
// @ts-expect-error 阶段只接受文本或 null。
ws.setDoing(1);
// @ts-expect-error 清空必须显式传入 null。
ws.setDoing();
const personality: Promise<string> = ws.readPersonality();
const writePersonality: Promise<void> = ws.writePersonality("角色设定");
ws.writePersonality(null);
const instruction: Promise<string> = ws.readInstruction();
const writeInstruction: Promise<void> = ws.writeInstruction("- 规则");
ws.writeInstruction(null);
// @ts-expect-error 写入角色设定只接受 string 或 null。
ws.writePersonality(123);
// @ts-expect-error 写入自定义指令不可省略参数。
ws.writeInstruction();
// @ts-expect-error emitImage 不接受额外选项参数。
ws.emitImage("work/detail.png", { maxEdge: 1600 });
      const itemsPath: string = ws.contract.datasets.items.path;
      // @ts-expect-error 工作区契约不再公开磁盘参考文档。
      ws.contract.datasets.items.reference;
const skillDirectory: string = ws.userSkillDirectory;
const fontsDirectory: string = ws.fontsDirectory;
const modelsDirectory: string = ws.modelsDirectory;
const meta: unknown = await ws.readDataset("project_meta");
for await (const _item of ws.iterDataset("items")) break;
const written: number = await ws.writeChanges("items", "updates", [], { append: true });
const skillRoot: string = ws.skillPath("demo");
const skillFile: string = ws.skillPath("demo", "scripts/tool.py");
const releaseGpu: () => Promise<void> = await ws.acquireResource("gpu");
const releaseModels: () => Promise<void> = await ws.acquireResource("models");
await releaseGpu();
await releaseModels();
// @ts-expect-error npm 租约由 @lg/npm 内部管理。
ws.acquireResource("npm");
// @ts-expect-error uv 租约由 @lg/uv 内部管理。
ws.acquireResource("uv");
// @ts-expect-error 旧阶段写入方法已移除。
ws.doing("检查章节");
// @ts-expect-error 领域能力不属于 ws。
ws.host({ kind: "print_pdf" });
`,
    ]);
  });
});
