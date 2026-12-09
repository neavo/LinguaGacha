import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { create_text_resolver } from "@shared/i18n";
import { WorkbenchRenameDialog } from "./workbench-rename-dialog";

const t = create_text_resolver("zh-CN");

describe("WorkbenchRenameDialog", () => {
  let root: Root;
  let host: HTMLDivElement;
  const submit = vi.fn();
  const close = vi.fn();

  beforeEach(() => {
    submit.mockReset();
    close.mockReset();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render(file_path: string) {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <WorkbenchRenameDialog
            file_path={file_path}
            submitting={false}
            on_submit={submit}
            on_close={close}
          />
        </LocaleProvider>,
      ),
    );
  }

  async function confirm_name(value: string) {
    const input = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const confirm = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.startsWith(t("app.action.confirm")),
    )!;
    await act(async () => confirm.click());
  }

  it("保留目录与扩展名并裁剪空白，名称未变直接关闭，非法主干拒绝提交", async () => {
    await render(" book\\chapter.txt");
    expect(document.querySelector("input")?.value).toBe("chapter");
    await confirm_name("　 第一 章  ");
    expect(submit).toHaveBeenCalledExactlyOnceWith(" book/第一 章.txt");

    submit.mockReset();
    await render("chapter.txt");
    await confirm_name(" chapter ");
    expect(close).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();

    close.mockReset();
    for (const [file, stem] of [
      [".env", "x.env"],
      ["game.renpy", "name."],
    ]) {
      await render(file!);
      await confirm_name(stem!);
      expect(document.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
      expect(submit).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
    }
  });
});
