import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { create_model_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import {
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import { ModelItemChip } from "./model-item-chip";

afterEach(reset_model_auth_for_tests);

describe("ModelItemChip", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    container = null;
    root = null;
  });

  it("禁用拖拽时保留可用的配置入口", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <ModelItemChip
              icon={null}
              index={0}
              model={create_model_snapshot({ name: "翻译模型" })}
              drag_disabled={true}
              menu={<button type="button">配置动作</button>}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });

    const drag_label = "禁止拖拽";
    const drag_button = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${drag_label}"]`,
    );
    const model_button = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "翻译模型",
    );

    expect(drag_button?.disabled).toBe(true);
    expect(model_button?.disabled).toBe(false);
  });

  it("ChatGPT 固定入口随账户快照切换图标与拖拽手柄", async () => {
    container = document.createElement("div");
    root = createRoot(container);
    const snapshot = {
      instance_id: "chip",
      revision: 1,
      email: null,
      connected: false,
      login: null,
    };
    await act(async () => {
      apply_model_auth_snapshot(snapshot);
      root?.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <ModelItemChip
              icon={null}
              index={0}
              model={create_model_snapshot({
                group: "preset",
                provider: "chatgpt",
                protocol: "siwc",
              })}
              drag_disabled={false}
              menu={null}
            />
          </TooltipProvider>
        </LocaleProvider>,
      );
    });
    const chip = container.querySelector("[data-auth-state]");
    expect(chip?.getAttribute("data-auth-state")).toBe("disconnected");
    expect(container.querySelector(".model-page__drag-handle")).toBeNull();
    await act(async () => {
      apply_model_auth_snapshot({
        ...snapshot,
        revision: 2,
        email: "account@example.test",
        connected: true,
      });
    });
    expect(chip?.getAttribute("data-auth-state")).toBe("connected");
    expect(container.querySelector(".model-page__drag-handle")).not.toBeNull();
  });
});
