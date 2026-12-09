import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateDialog } from "./update-dialog";

const mocks = vi.hoisted(() => ({ open: vi.fn(async (_url: string) => {}) }));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ open_external_url: mocks.open }));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("UpdateDialog", () => {
  let container: HTMLDivElement;
  let root: Root;
  const release = {
    latest_version: "1.2.4",
    release_url: "https://github.com/neavo/LinguaGacha/releases/tag/v1.2.4",
    windows_zip_urls: {},
  };

  beforeEach(() => {
    mocks.open.mockClear();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render_dialog(release_notes: string, onConfirm = vi.fn()) {
    await act(async () =>
      root.render(
        <UpdateDialog
          state={{ phase: "confirming", release: { ...release, release_notes } }}
          onConfirm={onConfirm}
          onClose={() => {}}
        />,
      ),
    );
    await act(() => vi.dynamicImportSettled());
  }

  it("安全渲染发行日志与相对链接，拦截危险协议与脚本，链接回车不误触发更新", async () => {
    const onConfirm = vi.fn();
    await render_dialog(
      [
        "# 更新",
        "- [问题](../../issues/1036) [危险](javascript:alert(1))",
        "[![徽章](../../assets/badge.png)](../../issues/1037) ![独立图片](../../assets/image.png)",
        "<script>alert(1)</script>",
        "| 名称 | 值 |\n| --- | --- |\n| 状态 | 完成 |",
        "```js\nconst value = 1;\n```",
      ].join("\n\n"),
      onConfirm,
    );
    const dialog = document.querySelector('[role="alertdialog"]')!;
    const links = [...dialog.querySelectorAll("a")];
    const issue = links.find((a) => a.textContent === "问题")!;
    expect(issue.getAttribute("href")).toBe("https://github.com/neavo/LinguaGacha/issues/1036");
    expect(links.some((a) => a.textContent === "危险")).toBe(false);
    expect(dialog.querySelector("script, img, a a")).toBeNull();
    expect(dialog.querySelector("table")?.textContent).toContain("完成");
    expect(dialog.querySelector("pre")?.textContent).toContain("const value = 1;");

    issue.focus();
    await act(async () =>
      issue.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(onConfirm).not.toHaveBeenCalled();

    await act(async () => issue.click());
    await act(async () =>
      links
        .filter((a) => a.textContent === "徽章")
        .at(-1)!
        .click(),
    );
    await act(async () => links.find((a) => a.textContent === "独立图片")!.click());
    expect(mocks.open.mock.calls).toEqual([
      ["https://github.com/neavo/LinguaGacha/issues/1036"],
      ["https://github.com/neavo/LinguaGacha/issues/1037"],
      ["https://github.com/neavo/LinguaGacha/assets/image.png"],
    ]);

    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-slot="alert-dialog-primary-action"]')!
        .click(),
    );
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});
