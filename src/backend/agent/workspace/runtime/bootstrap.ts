import { bind_emit_image } from "../../tools/emit-image";
import { bind_doing } from "../../tools/doing";
import { bind_uv } from "../../uv/runtime";
import { bind_npm } from "../../npm/runtime";
import { install_workspace_module_resolution } from "./module-resolution";

import { create_agent_workspace_runtime_api } from "./api";
import {
  AGENT_WORKSPACE_ENTRY_ENV,
  type AgentWorkspaceRuntimeParentMessage,
  type AgentWorkspaceRuntimeChildMessage,
} from "./protocol";
import {
  acquire_workspace_resource,
  AgentWorkspaceRequestChannel,
  bind_workspace_requests,
} from "./request-channel";

// 脚本 fork 的子进程和 worker 会继承 --import。标记只属于 runner 启动的根进程，读取后立即移除，后代据此作为标准 Node 运行。
const entry = process.env[AGENT_WORKSPACE_ENTRY_ENV] === "1";
delete process.env[AGENT_WORKSPACE_ENTRY_ENV];
// --import 的顶层 await 保证宿主初始化完成后，Node 才开始执行真实程序入口。
if (entry) await start_workspace_runtime();

/** 等待宿主 start，再安装模块解析、宿主通道与 `ws`。 */
async function start_workspace_runtime(): Promise<void> {
  const start = await new Promise<Extract<AgentWorkspaceRuntimeParentMessage, { type: "start" }>>(
    (resolve, reject) => {
      process.once("message", (message: AgentWorkspaceRuntimeParentMessage) => {
        if (message.type === "start") resolve(message);
        else reject(new Error("Workspace runtime did not receive a start message."));
      });
      // 父进程消失时立即回收程序，防止孤立进程继续修改工作材料。
      process.once("disconnect", () => process.exit(1));
    },
  );
  install_workspace_module_resolution(
    start.agentRuntimeDirectory,
    start.nodeRoot,
    start.moduleRoots,
    start.skillDirectories,
  );
  bind_uv(start.uv);
  bind_npm({ agentNpmCliDirectory: start.agentNpmCliDirectory, nodeRoot: start.nodeRoot });
  const request_channel = new AgentWorkspaceRequestChannel(send_message, (pending) => {
    // IPC 只在真正等待宿主响应时保活，空闲通道不得改变 Node 的自然退出语义。
    if (pending) process.channel?.ref();
    else process.channel?.unref();
  });
  bind_workspace_requests(request_channel);
  process.on("message", (message: AgentWorkspaceRuntimeParentMessage) => {
    if (message.type === "response") request_channel.accept(message);
  });
  const base_bindings = {
    skillDirectories: start.skillDirectories,
    userSkillDirectory: start.userSkillDirectory,
    modelsDirectory: start.modelsDirectory,
    acquireResource: async (resource: "gpu" | "models") => {
      if (resource !== "models" && resource !== "gpu")
        throw new Error("Unknown public workspace resource");
      return acquire_workspace_resource(resource);
    },
    fontsDirectory: start.fontsDirectory,
    emitImage: bind_emit_image(request_channel),
  };
  Object.defineProperty(globalThis, "ws", {
    value: start.restricted
      ? create_agent_workspace_runtime_api({
          ...base_bindings,
          restricted: true,
          ...(start.workDirectory === undefined ? {} : { workDirectory: start.workDirectory }),
        })
      : create_agent_workspace_runtime_api({
          ...base_bindings,
          setDoing: bind_doing(request_channel),
        }),
  });
  process.channel?.unref();
}

/** 原生 IPC 交换图片输出与宿主请求，程序文本走标准流。 */
function send_message(message: AgentWorkspaceRuntimeChildMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.send === undefined || !process.connected) {
      reject(new Error("Workspace runtime parent channel is closed."));
      return;
    }
    process.send(message, (error) => (error === null ? resolve() : reject(error)));
  });
}
