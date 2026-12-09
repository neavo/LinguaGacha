import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentFile } from "@shared/agent-workspace-file";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";
import { AgentFileContext } from "./agent-file-context";
import {
  resolve_agent_reference_file,
  resolve_agent_reference_image_path,
  useAgentFileAction,
  type AgentFileTarget,
} from "./use-agent-file-action";

const mocks = vi.hoisted(() => ({ api: vi.fn(), open: vi.fn(), toast: vi.fn() }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.api }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

const file: AgentFile = { path: "work/report.md", name: "报告", kind: "file", preview: "markdown" };
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  mocks.api.mockReset().mockResolvedValue(file);
  mocks.open.mockClear();
  mocks.toast.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function Probe({ target }: { target: AgentFileTarget }) {
  const { run } = useAgentFileAction(target.path);
  return (
    <button type="button" onClick={() => void run(target)}>
      open
    </button>
  );
}

async function render(target: AgentFileTarget = { path: file.path }, active = true) {
  await act(async () =>
    root.render(
      <AgentFileContext value={{ open_file: mocks.open, chat_id: "session", active }}>
        <Probe target={target} />
      </AgentFileContext>,
    ),
  );
  return container.querySelector("button")!;
}

it("查询与另存串行互斥、离开标签取消迟到预览，缺失文件报告原始错误", async () => {
  const desc = Promise.withResolvers<AgentFile>();
  const save = Promise.withResolvers<{ status: string }>();
  mocks.api.mockReturnValueOnce(desc.promise).mockReturnValueOnce(save.promise);
  const btn = await render();

  await act(async () => {
    btn.click();
    btn.click();
  });
  expect(mocks.api).toHaveBeenCalledOnce();
  await act(async () => desc.resolve({ ...file, preview: null }));
  await act(async () => btn.click());
  expect(mocks.api.mock.calls.map(([r]) => r)).toEqual([
    "/api/agent/workspace/file",
    "/api/agent/workspace/activate-path",
  ]);
  await act(async () => save.resolve({ status: "cancelled" }));
  await act(async () => btn.click());
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith(file.path, file);

  // 离开标签取消在途查询
  mocks.open.mockClear();
  const late = Promise.withResolvers<AgentFile>();
  mocks.api.mockReturnValueOnce(late.promise);
  await act(async () => btn.click());
  await render(undefined, false);
  await act(async () => late.resolve(file));
  expect(mocks.open).not.toHaveBeenCalled();

  // 缺失文件报错
  const err = new Error("ENOENT");
  mocks.api.mockRejectedValueOnce(err);
  await render(undefined, true);
  await act(async () => btn.click());
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("app.feedback.activate_link", err);
});

it("本机引用按编码地址查询并原地定位，图片预览路径判定按来源分流", async () => {
  const local_path = "E:/work/notes #1.txt";
  const reveal = vi.fn();
  vi.stubGlobal("desktopApp", create_desktop_bridge_api_mock({ methods: { revealPath: reveal } }));
  mocks.api.mockResolvedValueOnce({ ...file, path: "work/notes%20%231.txt", preview: null });

  const btn = await render(resolve_agent_reference_file({ kind: "file", path: local_path })!);
  await act(async () => btn.click());
  expect(mocks.api).toHaveBeenCalledExactlyOnceWith(
    "/api/agent/workspace/file",
    { path: "file:///E:/work/notes%20%231.txt", chatId: "session" },
    expect.any(AbortSignal),
  );
  expect(reveal).toHaveBeenCalledExactlyOnceWith(local_path);

  expect(resolve_agent_reference_image_path({ kind: "image", path: "uploads/shot #1.png" })).toBe(
    "uploads/shot%20%231.png",
  );
  expect(resolve_agent_reference_image_path({ kind: "upload", path: "uploads/icon.svg" })).toBe(
    "uploads/icon.svg",
  );
  expect(
    resolve_agent_reference_image_path({ kind: "upload", path: "uploads/notes.txt" }),
  ).toBeNull();
  expect(resolve_agent_reference_image_path({ kind: "file", path: "E:/原稿/page #1.png" })).toBe(
    "file:///E:/%E5%8E%9F%E7%A8%BF/page%20%231.png",
  );
  expect(resolve_agent_reference_image_path({ kind: "workspace", path: "imgs/a.png" })).toBeNull();
});
