import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Tooltip, TooltipProvider, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AgentFileContext } from "./agent-file-context";
import { AgentImageTooltipContent, AgentReferenceFloatingTooltip } from "./agent-reference-tooltip";

const mocks = vi.hoisted(() => ({
  api_blob: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_blob: mocks.api_blob,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: "zh-CN" }),
}));

describe("agent-reference-tooltip", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    mocks.api_blob.mockReset();
    mocks.toast.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    vi.restoreAllMocks();
  });

  it("按需加载缩略图并在关闭后释放 URL，失败或缺少会话时静默降级为纯文本", async () => {
    let url_seq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:tooltip-${++url_seq}`);
    const revoke_url = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    mocks.api_blob.mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));

    const hover = async (target: HTMLElement) => {
      await act(async () => {
        target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
        target.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        target.dispatchEvent(
          new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
        );
      });
    };
    const leave = async (target: HTMLElement) => {
      await act(async () => {
        target.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
        target.dispatchEvent(
          new PointerEvent("pointerleave", { bubbles: true, pointerType: "mouse" }),
        );
      });
    };

    await act(async () =>
      root?.render(
        <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat-1", active: true }}>
          <TooltipProvider delay={0}>
            <Tooltip disableHoverablePopup>
              <TooltipTrigger render={<button type="button">触发器</button>} />
              <AgentImageTooltipContent
                path="uploads/shot.png"
                caption="uploads/shot.png"
                description="上传文件 · 1 KB"
              />
            </Tooltip>
          </TooltipProvider>
        </AgentFileContext>,
      ),
    );

    const trigger = container!.querySelector("button")!;
    expect(mocks.api_blob).not.toHaveBeenCalled();

    await hover(trigger);
    expect(mocks.api_blob).toHaveBeenCalledTimes(1);
    expect(mocks.api_blob.mock.calls[0]?.[0]).toBe(
      "/api/agent/workspace/image?path=uploads%2Fshot.png&chatId=chat-1",
    );
    expect(
      document.body.querySelector<HTMLImageElement>('[role="tooltip"] img')?.getAttribute("src"),
    ).toBe("blob:tooltip-1");
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain(
      "上传文件 · 1 KB",
    );
    expect(revoke_url).not.toHaveBeenCalled();

    await leave(trigger);
    expect(revoke_url).toHaveBeenCalledWith("blob:tooltip-1");

    // 读取失败静默降级为纯文本，不弹错误通知。
    mocks.api_blob.mockRejectedValueOnce(new Error("ENOENT"));
    await hover(trigger);
    expect(document.body.querySelector('[role="tooltip"] img')).toBeNull();
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain(
      "uploads/shot.png",
    );
    expect(mocks.toast).not.toHaveBeenCalled();
    await leave(trigger);

    // 缺少会话上下文时直接显示纯文本，不发起图片请求。
    mocks.api_blob.mockClear();
    await act(async () =>
      root?.render(
        <TooltipProvider delay={0}>
          <Tooltip disableHoverablePopup>
            <TooltipTrigger render={<button type="button">触发器</button>} />
            <AgentImageTooltipContent path="uploads/shot.png" caption="uploads/shot.png" />
          </Tooltip>
        </TooltipProvider>,
      ),
    );
    await hover(container!.querySelector("button")!);
    expect(mocks.api_blob).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe("uploads/shot.png");
  });

  it("单实例受控浮层按引用类型分别展示缩略图与纯文本", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:floating-1");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    mocks.api_blob.mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }));
    const anchor = document.createElement("span");
    container!.append(anchor);

    await act(async () =>
      root?.render(
        <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat-2", active: true }}>
          <AgentReferenceFloatingTooltip
            hovered={{ node: anchor, reference: { kind: "image", path: "uploads/cover.png" } }}
            skills={[]}
          />
        </AgentFileContext>,
      ),
    );
    expect(
      document.body.querySelector<HTMLImageElement>('[role="tooltip"] img')?.getAttribute("src"),
    ).toBe("blob:floating-1");

    await act(async () =>
      root?.render(
        <AgentFileContext value={{ open_file: vi.fn(), chat_id: "chat-2", active: true }}>
          <AgentReferenceFloatingTooltip
            hovered={{ node: anchor, reference: { kind: "workspace", path: "章节/a.txt" } }}
            skills={[]}
          />
        </AgentFileContext>,
      ),
    );
    expect(document.body.querySelector('[role="tooltip"] img')).toBeNull();
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe("章节/a.txt");
  });
});
