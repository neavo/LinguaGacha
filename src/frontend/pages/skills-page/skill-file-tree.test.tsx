import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create_text_resolver } from "@shared/i18n";
import { LocaleProvider } from "@frontend/app/locale/locale-provider";
import { TooltipProvider } from "@frontend/widgets/tooltip";
import { SkillFileTree } from "./skill-file-tree";

describe("技能文件树", () => {
  const t = create_text_resolver("zh-CN");
  let host: HTMLDivElement;
  let root: Root;
  const change = vi.fn();
  const open = vi.fn();

  beforeEach(() => {
    change.mockReset().mockResolvedValue(true);
    open.mockReset().mockResolvedValue(true);
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  async function render(readonly = false) {
    await act(async () =>
      root.render(
        <LocaleProvider locale="zh-CN">
          <TooltipProvider>
            <SkillFileTree
              entries={[
                { path: "SKILL.md", kind: "file" },
                { path: "note.md", kind: "file" },
                { path: "references", kind: "directory" },
                { path: "references/nested", kind: "directory" },
                { path: "references/guide.md", kind: "file" },
              ]}
              path="SKILL.md"
              readonly={readonly}
              busy={false}
              on_change={change}
              on_open={open}
            />
          </TooltipProvider>
        </LocaleProvider>,
      ),
    );
  }

  const entry_button = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>(".skill-tree__select")].find(
      (b) => b.textContent === name,
    )!;

  async function submit_name(value: string) {
    const input = document.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      ),
    );
  }

  async function row_action(label: string) {
    const row = entry_button("note.md").parentElement!;
    await act(async () =>
      row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
    );
  }

  it("目录展开、选中目录新增、改名与倒计时确认删除，只读树禁用写入口但保留打开", async () => {
    await render();
    const dir = entry_button("references");
    expect(dir.getAttribute("aria-expanded")).toBe("false");
    await act(async () =>
      dir
        .querySelector(".skill-tree__chevron")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(dir.getAttribute("aria-expanded")).toBe("true");
    expect(entry_button("guide.md")).toBeDefined();

    await act(async () => dir.click());
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          `button[aria-label="${t("knowledge_page.editor.create_file")}"]`,
        )!
        .click(),
    );
    await submit_name("guide.md");
    expect(change).toHaveBeenLastCalledWith({
      operation: "create_file",
      path: "references/guide.md",
    });

    await row_action(t("knowledge_page.editor.rename"));
    await submit_name("renamed.md");
    expect(change).toHaveBeenLastCalledWith({
      operation: "move",
      path: "note.md",
      destination: "renamed.md",
    });

    change.mockClear();
    vi.useFakeTimers();
    await row_action(t("knowledge_page.editor.delete"));
    const confirm = document.querySelector<HTMLButtonElement>(
      '[role="alertdialog"] [data-slot="alert-dialog-primary-action"]',
    )!;
    await act(async () => confirm.click());
    expect(change).not.toHaveBeenCalled();
    await act(async () =>
      vi.advanceTimersByTimeAsync(Number.parseInt(confirm.textContent!) * 1_000),
    );
    await act(async () => confirm.click());
    expect(change).toHaveBeenCalledExactlyOnceWith({ operation: "delete", path: "note.md" });

    await render(true);
    for (const op of ["create_file", "create_directory", "rename", "delete"] as const) {
      expect(
        host.querySelector<HTMLButtonElement>(
          `button[aria-label="${t(`knowledge_page.editor.${op}`)}"]`,
        )?.disabled,
      ).toBe(true);
    }
    await act(async () => entry_button("note.md").click());
    expect(open).toHaveBeenCalledExactlyOnceWith("note.md");
  });

  it("拖拽移入目录、移回根目录、失败重试与拦截非法落点", async () => {
    await render();
    async function drag(source: string, target: string) {
      const from = entry_button(source.split("/").at(-1)!);
      const to = target
        ? entry_button(target.split("/").at(-1)!).parentElement!
        : entry_button("/").parentElement!;
      const transfer = { effectAllowed: "", dropEffect: "", setData: vi.fn() };
      for (const [node, type] of [
        [from, "dragstart"],
        [to, "dragover"],
        [to, "drop"],
        [from, "dragend"],
      ] as const) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: transfer });
        await act(async () => node.dispatchEvent(event));
      }
    }

    change.mockResolvedValueOnce(false);
    await drag("note.md", "references");
    await drag("note.md", "references");
    expect(change).toHaveBeenCalledTimes(2);
    expect(change).toHaveBeenLastCalledWith({
      operation: "move",
      path: "note.md",
      destination: "references/note.md",
    });

    change.mockClear();
    await drag("references/guide.md", "");
    expect(change).toHaveBeenCalledExactlyOnceWith({
      operation: "move",
      path: "references/guide.md",
      destination: "guide.md",
    });

    change.mockClear();
    for (const [src, dst] of [
      ["references", "references/nested"],
      ["note.md", ""],
      ["references", "references"],
      ["SKILL.md", "references"],
    ] as const) {
      await drag(src, dst);
    }
    expect(change).not.toHaveBeenCalled();
  });

  it("剪切粘贴移动与根目录行新增遵守同一目标规则", async () => {
    await render();
    async function cut_paste(from_name: string, to_name: string) {
      const src = entry_button(from_name);
      const dst = entry_button(to_name);
      await act(async () => src.focus());
      await act(async () =>
        src.dispatchEvent(new KeyboardEvent("keydown", { key: "x", ctrlKey: true, bubbles: true })),
      );
      expect(src.parentElement?.dataset.cut).toBe("true");
      await act(async () => dst.focus());
      await act(async () =>
        dst.dispatchEvent(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true })),
      );
      expect(src.parentElement?.dataset.cut).toBeUndefined();
    }

    await cut_paste("note.md", "references");
    expect(change).toHaveBeenLastCalledWith({
      operation: "move",
      path: "note.md",
      destination: "references/note.md",
    });

    if (!entry_button("guide.md")) {
      await act(async () => entry_button("references").click());
    }
    await cut_paste("guide.md", "/");
    expect(change).toHaveBeenLastCalledWith({
      operation: "move",
      path: "references/guide.md",
      destination: "guide.md",
    });

    const root_entry = entry_button("/");
    await act(async () => root_entry.click());
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>(
          `[aria-label="${t("knowledge_page.editor.create_file")}"]`,
        )!
        .click(),
    );
    await submit_name("root-note");
    expect(change).toHaveBeenLastCalledWith({ operation: "create_file", path: "root-note.md" });
    expect(
      root_entry.parentElement?.querySelector(
        `[aria-label="${t("knowledge_page.editor.delete")}"]`,
      ),
    ).toBeNull();
  });
});
