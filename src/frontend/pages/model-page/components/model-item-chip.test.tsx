import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import {
  apply_model_auth_snapshot,
  reset_model_auth_for_tests,
} from "@frontend/app/state/model-auth-store";
import { create_provider_snapshot } from "@frontend/pages/model-page/model-test-fixture";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/shadcn/tooltip";
import { LlmProviderChip } from "./model-item-chip";

describe("LlmProviderChip", () => {
  const container = document.createElement("div");
  let root: Root;

  afterEach(async () => {
    await act(async () => root.unmount());
    reset_model_auth_for_tests();
  });

  it("登录状态控制图标，页面只读状态控制手柄", async () => {
    root = createRoot(container);
    const provider = create_provider_snapshot({
      id: "chatgpt",
      group: "llm_preset",
      provider: "chatgpt",
      auth: "siwc",
      protocol: "openai-responses",
      api_url: "",
      api_key: "",
    });
    const render_chip = (readonly: boolean) =>
      act(async () =>
        root.render(
          <LocaleProvider locale="zh-CN">
            <TooltipProvider>
              <LlmProviderChip
                provider={provider}
                icon={null}
                index={0}
                drag_disabled={readonly}
                menu={null}
              />
            </TooltipProvider>
          </LocaleProvider>,
        ),
      );
    await render_chip(false);
    const chip = container.querySelector(".model-page__item-chip")!;
    const handle = () => chip.querySelector<HTMLButtonElement>(".model-page__drag-handle")!;
    expect(chip.hasAttribute("data-disconnected")).toBe(true);
    expect(handle().disabled).toBe(false);
    await act(async () =>
      apply_model_auth_snapshot({
        instance_id: "chip",
        revision: 1,
        connected: true,
        email: null,
        login: null,
      }),
    );
    expect(chip.hasAttribute("data-disconnected")).toBe(false);
    expect(handle().disabled).toBe(false);
    await render_chip(true);
    expect(handle().disabled).toBe(true);
  });

  it("暂下架的 Antigravity 芯片保留拖拽排序，禁用名称按钮、隐藏下拉箭头并承接悬停提示", async () => {
    root = createRoot(container);
    const antigravity = create_provider_snapshot({
      id: "antigravity",
      group: "llm_preset",
      provider: "antigravity",
      auth: "agyacp",
      protocol: "antigravity-acp",
      name: "Antigravity",
      api_url: "",
      api_key: "",
    });
    const render_chip = (readonly: boolean) =>
      act(async () =>
        root.render(
          <LocaleProvider locale="zh-CN">
            <TooltipProvider>
              <LlmProviderChip
                provider={antigravity}
                icon={null}
                index={0}
                drag_disabled={readonly}
                menu={null}
              />
            </TooltipProvider>
          </LocaleProvider>,
        ),
      );
    await render_chip(false);
    const chip = container.querySelector<HTMLElement>(".model-page__item-chip")!;
    const handle = () => chip.querySelector<HTMLButtonElement>(".model-page__drag-handle")!;
    const trigger = chip.querySelector<HTMLButtonElement>(".model-page__name-trigger")!;
    expect(chip.hasAttribute("data-disconnected")).toBe(true);
    expect(handle().disabled).toBe(false);
    expect(trigger.disabled).toBe(true);
    expect(trigger.querySelector("svg")).toBeNull();
    expect(trigger.parentElement?.hasAttribute("data-tooltip-trigger")).toBe(true);
    await render_chip(true);
    expect(handle().disabled).toBe(true);
  });
});
