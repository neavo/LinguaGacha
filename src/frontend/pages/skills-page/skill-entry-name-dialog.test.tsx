import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { SkillEntryNameDialog } from "./skill-entry-name-dialog";

describe("技能名称弹窗", () => {
  let root: Root;
  let host: HTMLDivElement;
  const submit = vi.fn();
  const close = vi.fn();

  beforeEach(() => {
    submit.mockReset().mockResolvedValue(true);
    close.mockReset();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render(operation: "create_file" | "create_directory" | "rename" = "create_file") {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <SkillEntryNameDialog
            operation={operation}
            initial_name=""
            busy={false}
            readonly={false}
            on_submit={submit}
            on_close={close}
          />
        </LocaleProvider>,
      ),
    );
  }

  async function enter(value: string, composing = false) {
    const input = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: composing,
        }),
      ),
    );
  }

  it("按操作类型规范化名称并提交关闭", async () => {
    for (const [operation, name, expected] of [
      ["create_file", " 说明 ", "说明.md"],
      ["create_file", "script.py", "script.py"],
      ["create_file", ".env", ".env"],
      ["create_directory", "references", "references"],
      ["rename", "README", "README"],
    ] as const) {
      submit.mockClear();
      close.mockClear();
      await render(operation);
      await enter(name);
      expect(submit).toHaveBeenCalledExactlyOnceWith(expected);
      expect(close).toHaveBeenCalledOnce();
    }
  });

  it("组词与非法名称不提交，失败保留输入，取消关闭", async () => {
    await render();
    await enter("说明", true);
    expect(submit).not.toHaveBeenCalled();
    await enter("CON");
    expect(submit).not.toHaveBeenCalled();
    expect(document.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
    submit.mockResolvedValueOnce(false);
    await enter("说明");
    expect(close).not.toHaveBeenCalled();
    expect(document.querySelector("input")?.value).toBe("说明");
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.startsWith("取消"))!
        .click(),
    );
    expect(close).toHaveBeenCalledOnce();
  });
});
