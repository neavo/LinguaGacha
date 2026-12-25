import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { create_agent_skill_display_descriptions } from "@shared/agent";
import type { AgentSkillEntry, AgentSkillIdentity } from "@shared/agent-skills";
import { zh_cn_knowledge_page } from "@shared/i18n/resources/zh-CN/knowledge-page";
import { SkillsPage } from "./page";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  navigate_to_agent: vi.fn(),
  lookup: null as { name: string } | null,
  clear_lookup: vi.fn(),
  toast: vi.fn(),
  settings: {},
  owner: null as "agent" | null,
}));
vi.mock("@frontend/app/navigation/navigation-context", () => ({
  useAppNavigation: () => ({
    navigate_to_agent: mocks.navigate_to_agent,
    skill_lookup_intent: mocks.lookup,
    clear_skill_lookup_intent: mocks.clear_lookup,
  }),
}));
vi.mock("@frontend/app/desktop/desktop-api", () => ({ api_fetch: mocks.api }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ projects: { project: { agent: mocks.owner === "agent" } } }),
  useDesktopState: () => ({ settings_snapshot: mocks.settings }),
}));
vi.mock("./skill-editor", () => ({
  SkillEditor: ({ skill, on_back }: { skill: AgentSkillIdentity; on_back: () => void }) => (
    <button onClick={on_back}>
      {skill.source}/{skill.name}
    </button>
  ),
}));
vi.mock("./system-skill-editor", () => ({
  SystemSkillEditor: ({ id, on_back }: { id: string; on_back: () => void }) => (
    <button onClick={on_back}>返回系统设定/{id}</button>
  ),
}));

function skill(name: string, source: "builtin" | "user"): AgentSkillEntry {
  return {
    name,
    source,
    enabled: true,
    displayDescriptions: create_agent_skill_display_descriptions("描述", {
      "en-US": "Description",
    }),
  };
}

describe("知识页面的技能分组", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.api.mockReset();
    mocks.navigate_to_agent.mockReset();
    mocks.owner = null;
    mocks.lookup = null;
    mocks.clear_lookup.mockReset().mockImplementation(() => {
      mocks.lookup = null;
    });
    mocks.toast.mockReset();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render() {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <SkillsPage />
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );
  }

  it("加载中仍可打开系统设定，技能引用等待快照并优先打开同名用户技能", async () => {
    const pending = Promise.withResolvers<{ skills: AgentSkillEntry[] }>();
    mocks.api.mockImplementation(() => pending.promise);
    mocks.lookup = { name: "review" };
    await render();
    expect(container.querySelector('.knowledge-page[aria-busy="true"]')).not.toBeNull();
    expect(mocks.clear_lookup).not.toHaveBeenCalled();

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('.document-list__open[aria-label="personality"]')!
        .click(),
    );
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "返回系统设定/personality")!
        .click(),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('.document-list__open[aria-label="instruction"]')!
        .click(),
    );
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "返回系统设定/instruction")!
        .click(),
    );
    await act(async () =>
      pending.resolve({ skills: [skill("review", "builtin"), skill("review", "user")] }),
    );
    expect(mocks.clear_lookup).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("user/review");
  });

  it("分组展示系统设定与同名技能、内置禁拖拽，旧读取不覆盖保存且失败保留原态", async () => {
    let skills = [skill("custom", "builtin"), skill("custom", "user")];
    const finish_save = Promise.withResolvers<void>();
    const finish_read = Promise.withResolvers<void>();
    let hold_read = false;
    mocks.api.mockImplementation(
      async (path: string, body: { source: string; name: string; enabled: boolean }) => {
        if (path === "/api/skills/snapshot" && hold_read) {
          const previous = skills;
          await finish_read.promise;
          return { skills: previous };
        }
        if (path === "/api/skills/enabled") {
          await finish_save.promise;
          skills = skills.map((item) =>
            item.source === body.source && item.name === body.name
              ? { ...item, enabled: body.enabled }
              : item,
          );
        }
        return { skills };
      },
    );
    await render();

    const [user, builtin] = container.querySelectorAll<HTMLElement>("section.document-list");
    expect([...user!.querySelectorAll("h3")].map((h) => h.textContent)).toEqual([
      "personality",
      "instruction",
      "custom",
    ]);
    expect([...builtin!.querySelectorAll("h3")].map((h) => h.textContent)).toEqual(["custom"]);
    expect(builtin!.querySelector<HTMLButtonElement>(".document-list__handle")?.disabled).toBe(
      true,
    );

    // 打开详情隐藏列表，返回恢复列表。
    const list = container.querySelector<HTMLElement>(".knowledge-page__list")!;
    await act(async () =>
      user!.querySelector<HTMLButtonElement>('.document-list__open[aria-label="custom"]')!.click(),
    );
    expect(list.hidden).toBe(true);
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "user/custom")!
        .click(),
    );
    expect(list.hidden).toBe(false);

    const toggle = user!.querySelector<HTMLButtonElement>(
      '.document-list__actions button[aria-pressed="false"]',
    )!;
    hold_read = true;
    mocks.settings = {};
    await render();
    await act(async () => toggle.click());
    await act(async () => finish_save.resolve());
    await act(async () => finish_read.resolve());
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(mocks.toast).not.toHaveBeenCalled();

    mocks.api.mockRejectedValueOnce(new Error("disk full"));
    await act(async () =>
      user!
        .querySelector<HTMLButtonElement>('.document-list__actions button[aria-pressed="false"]')!
        .click(),
    );
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.any(Error));
  });

  it("Agent 占用时禁用开关和拖拽但保留详情，安装指南携带占位选区跳转", async () => {
    mocks.owner = "agent";
    mocks.api.mockResolvedValue({ skills: [skill("sample", "user")] });
    await render();
    const entry = container.querySelector<HTMLButtonElement>(
      '.document-list__open[aria-label="sample"]',
    )!;
    expect(
      entry
        .closest(".document-list__row")
        ?.querySelector<HTMLButtonElement>(".document-list__handle")?.disabled,
    ).toBe(true);
    expect(entry.disabled).toBe(false);
    for (const button of container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")) {
      expect(button.disabled).toBe(true);
    }

    const guide = zh_cn_knowledge_page.install;
    const help = container.querySelector<HTMLButtonElement>(`button[aria-label="${guide.title}"]`)!;
    const action = (text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) =>
        b.textContent?.startsWith(text),
      )!;
    await act(async () => help.click());
    await act(async () => action("取消").click());
    expect(mocks.navigate_to_agent).not.toHaveBeenCalled();
    await act(async () => help.click());
    await act(async () => action("由 AGENT 处理").click());
    const request = mocks.navigate_to_agent.mock.calls[0]![0];
    expect(request.text).toBe(guide.request.replace("{PLACEHOLDER}", guide.placeholder));
    expect(request.text.slice(request.selection.from, request.selection.to)).toBe(
      guide.placeholder,
    );
  });
});
