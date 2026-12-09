import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@frontend/widgets/tooltip";

const { api_blob_mock, push_error_toast_mock } = vi.hoisted(() => ({
  api_blob_mock: vi.fn(),
  push_error_toast_mock: vi.fn(),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_blob: api_blob_mock }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: push_error_toast_mock,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

import { AgentToolImage } from "./agent-tool-image";

describe("AgentToolImage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let blob_seq = 0;

  beforeEach(() => {
    blob_seq = 0;
    api_blob_mock.mockReset();
    push_error_toast_mock.mockReset();
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:tool-${++blob_seq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(800);
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  async function render_image(index: number): Promise<void> {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <AgentToolImage
            key={index}
            chat_id="chat:1"
            entry_id="tool:1"
            index={index}
            label="图片"
          />
        </TooltipProvider>,
      ),
    );
  }

  it("按序号读取并释放旧 Blob URL，切换时中止旧请求且忽略迟到失败", async () => {
    const first = Promise.withResolvers<Blob>();
    const second = Promise.withResolvers<Blob>();
    api_blob_mock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(new Blob(["third"], { type: "image/png" }));

    await render_image(0);
    expect(api_blob_mock.mock.calls[0]?.[0]).toBe(
      "/api/agent/tool-image?chatId=chat%3A1&entryId=tool%3A1&index=0",
    );
    const signal = api_blob_mock.mock.calls[0]?.[1] as AbortSignal;
    await render_image(1);
    expect(signal.aborted).toBe(true);

    await act(async () => second.resolve(new Blob(["second"], { type: "image/png" })));
    await act(async () => first.reject(new Error("late")));
    expect(push_error_toast_mock).not.toHaveBeenCalled();
    expect(container.querySelector('img[src="blob:tool-1"]')).not.toBeNull();

    await render_image(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:tool-1");
  });

  it("HTTP 与解码失败均展示错误回退，切换其他图片可恢复", async () => {
    const net_err = new Error("fetch failed");
    api_blob_mock
      .mockRejectedValueOnce(net_err)
      .mockResolvedValueOnce(new Blob(["ok"], { type: "image/png" }));

    await render_image(0);
    expect(push_error_toast_mock).toHaveBeenCalledWith("app.feedback.read_failed", net_err);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "app.feedback.content_unavailable",
    );

    await render_image(1);
    const img = container.querySelector<HTMLImageElement>("img")!;
    expect(img).not.toBeNull();
    await act(async () => img.dispatchEvent(new Event("error")));
    expect(push_error_toast_mock).toHaveBeenLastCalledWith(
      "app.feedback.read_failed",
      "app.feedback.content_unavailable",
    );
    expect(container.querySelector("img")).toBeNull();
  });
});
