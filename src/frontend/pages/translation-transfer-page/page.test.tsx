import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast, push_toast } from "@frontend/app/feedback/desktop-toast";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TranslationTransferPage } from "@frontend/pages/translation-transfer-page/page";
import type { RuntimeActivityOwner } from "@shared/runtime-activity";
import { create_text_resolver } from "@shared/i18n";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

const runtime = vi.hoisted(() => ({ owner: null as RuntimeActivityOwner | null }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_toast: vi.fn(),
  push_error_toast: vi.fn(),
  run_modal_progress_toast: (args: { task: () => Promise<unknown> }) => args.task(),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (import_original) => ({
  ...(await import_original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: vi.fn(),
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ revision: 0, owner: runtime.owner }),
}));

const SOURCE = "E:/projects/source.lg";
const BASE = "E:/projects/base.lg";
const OUTPUT = "E:/projects/output.lg";
const t = create_text_resolver("zh-CN");

describe("TranslationTransferPage", () => {
  let container: HTMLDivElement;
  let root: Root;
  const pick_project = vi.fn();
  const pick_save = vi.fn();

  const start_button = () =>
    [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(t("translation_transfer_page.action.start")),
    )!;

  async function select_projects(source: string, base: string): Promise<void> {
    for (const path of [source, base]) {
      pick_project.mockResolvedValueOnce({ canceled: false, paths: [path] });
      await act(async () =>
        [...container.querySelectorAll("button")]
          .find((b) => b.textContent?.includes(t("project.open.drop_title")))!
          .click(),
      );
    }
  }

  async function render(): Promise<void> {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <TranslationTransferPage />
        </LocaleProvider>,
      ),
    );
  }

  beforeEach(async () => {
    runtime.owner = null;
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock({
        methods: { pickProjectFilePath: pick_project, pickProjectSavePath: pick_save },
      }),
    });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await render();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.mocked(api_fetch).mockReset();
    vi.mocked(push_toast).mockReset();
    vi.mocked(push_error_toast).mockReset();
    pick_project.mockReset();
    pick_save.mockReset();
  });

  it("缺路径、同路径或运行占用禁用生成；另存为防重入且取消后恢复入口", async () => {
    expect(start_button().disabled).toBe(true);
    await select_projects(SOURCE, SOURCE);
    expect(start_button().disabled).toBe(true);

    const clear_base = container.querySelectorAll<HTMLButtonElement>(
      `button[aria-label="${t("app.action.reset")}"]`,
    )[1]!;
    await act(async () => clear_base.click());
    pick_project.mockResolvedValueOnce({ canceled: false, paths: [BASE] });
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent?.includes(t("project.open.drop_title")))!
        .click(),
    );
    expect(start_button().disabled).toBe(false);

    runtime.owner = "batch_translation";
    await render();
    expect(start_button().disabled).toBe(true);
    runtime.owner = null;
    await render();

    const picker = Promise.withResolvers<{ canceled: boolean; paths: string[] }>();
    pick_save.mockReturnValueOnce(picker.promise);
    await act(async () => {
      start_button().click();
      start_button().click();
    });
    expect(pick_save).toHaveBeenCalledOnce();
    expect(start_button().disabled).toBe(true);
    await act(async () => picker.resolve({ canceled: true, paths: [] }));
    expect(api_fetch).not.toHaveBeenCalled();
    expect(start_button().disabled).toBe(false);
  });

  it("按所选模式提交并通知结果，失败时通知原因并保留选择", async () => {
    await select_projects(SOURCE, BASE);
    await act(async () =>
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent === t("translation_transfer_page.fields.mode.overwrite"))!
        .click(),
    );
    pick_save.mockResolvedValue({ canceled: false, paths: [OUTPUT] });
    vi.mocked(api_fetch).mockResolvedValueOnce({ filled: 3, replaced: 1, unmatched: 2 });

    await act(async () => start_button().click());
    expect(api_fetch).toHaveBeenCalledWith("/api/toolbox/translation-transfer/apply", {
      source_path: SOURCE,
      base_path: BASE,
      output_path: OUTPUT,
      mode: "overwrite",
    });
    expect(push_toast).toHaveBeenCalledWith("success", t("app.feedback.operation_success"), {
      description: t("translation_transfer_page.feedback.result", {
        FILLED: "3",
        REPLACED: "1",
        UNMATCHED: "2",
      }),
    });

    const error = new Error("broken project");
    vi.mocked(api_fetch).mockRejectedValueOnce(error);
    await act(async () => start_button().click());
    expect(push_error_toast).toHaveBeenCalledWith(t("app.feedback.operation_failed"), error);
    expect(start_button().disabled).toBe(false);
  });
});
