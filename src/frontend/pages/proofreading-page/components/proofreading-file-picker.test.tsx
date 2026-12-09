import { TooltipProvider } from "@frontend/widgets/tooltip";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProofreadingFilePicker } from "./proofreading-file-picker";
import type {
  ProofreadingFile,
  ProofreadingFileSelection,
} from "@shared/proofreading/proofreading-types";

vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe("ProofreadingFilePicker", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(320);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(440);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function mount_picker(
    initial_files: ProofreadingFile[],
    initial_selection: ProofreadingFileSelection,
  ) {
    let files = initial_files;
    let selected = initial_selection;
    const on_change = vi.fn();

    function Probe() {
      const [choice, set_choice] = useState<ProofreadingFileSelection>(selected);
      selected = choice;
      return (
        <TooltipProvider>
          <ProofreadingFilePicker
            files={files}
            selection={choice}
            disabled={false}
            on_change={(next) => {
              on_change(next);
              set_choice(next);
            }}
          />
        </TooltipProvider>
      );
    }

    const rerender = async (next_files = files) => {
      files = next_files;
      await act(async () => root.render(<Probe />));
    };
    await rerender();
    return {
      rerender,
      get_selected: () => selected,
      on_change,
      open: () => act(async () => container.querySelector("button")!.click()),
      toggle: (name: string) =>
        document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!,
    };
  }

  it("全选跟随新增文件，取消单项进入显式选择并呈现半选，空列表禁用全选", async () => {
    const initial: ProofreadingFile[] = [
      { file_path: "chapter.txt", internal_file_path: null, count: 3 },
      { file_path: "appendix.pdf", internal_file_path: null, count: 2 },
    ];
    const picker = await mount_picker(initial, { mode: "default" });
    const trigger = container.querySelector("button")!;
    expect(trigger.getAttribute("data-active")).toBe("true");

    await picker.open();
    const all = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    await act(async () => all.click());
    expect(picker.get_selected()).toEqual({ mode: "selected", values: [] });
    expect(trigger.hasAttribute("data-active")).toBe(false);

    await act(async () => all.click());
    expect(picker.get_selected()).toEqual({ mode: "default" });
    await picker.rerender([
      ...initial,
      { file_path: "new.txt", internal_file_path: null, count: 1 },
    ]);
    expect(all.checked).toBe(true);

    const pdf = document.querySelector<HTMLInputElement>('input[aria-label="appendix.pdf"]')!;
    await act(async () => pdf.click());
    expect(all.indeterminate).toBe(true);
    expect(picker.get_selected()).toEqual({
      mode: "selected",
      values: [
        { file_path: "chapter.txt", internal_file_path: null },
        { file_path: "new.txt", internal_file_path: null },
      ],
    });

    await picker.rerender([]);
    expect(all.disabled).toBe(true);
    expect(document.querySelector('[role="status"]')).not.toBeNull();
  });

  it("目录与容器折叠状态独立记忆，行点击与复选框解耦，折叠状态下仍勾选全部后代", async () => {
    const files: ProofreadingFile[] = [
      { file_path: "game/intro.rpy", internal_file_path: null, count: 3 },
      { file_path: "game/tl/zh/options.rpy", internal_file_path: null, count: 1 },
      { file_path: "a.epub", internal_file_path: "data/Actors.json", count: 2 },
      { file_path: "a.epub", internal_file_path: "data/Map.json", count: 3 },
      { file_path: "b.epub", internal_file_path: "data/Actors.json", count: 1 },
    ];
    const picker = await mount_picker(files, {
      mode: "selected",
      values: [{ file_path: "game/tl/zh/options.rpy", internal_file_path: null }],
    });
    const checkbox = (name: string) =>
      [...document.querySelectorAll(".proofreading-page__file-row")]
        .find((row) => row.querySelector(".proofreading-page__file-name")?.textContent === name)!
        .querySelector<HTMLInputElement>('input[type="checkbox"]')!;

    await picker.open();
    expect(picker.toggle("game").getAttribute("aria-expanded")).toBe("true");
    expect(picker.toggle("a.epub").getAttribute("aria-expanded")).toBe("false");
    expect(checkbox("game").indeterminate).toBe(true);

    // 点击目录行徽章折叠而不触发选择变更；折叠状态下点复选框仍全选后代
    await act(async () =>
      (picker.toggle("game").querySelector('[data-slot="badge"]') as HTMLElement).click(),
    );
    expect(picker.on_change).not.toHaveBeenCalled();
    expect(picker.toggle("game").getAttribute("aria-expanded")).toBe("false");

    await act(async () => checkbox("game").click());
    expect(picker.get_selected()).toEqual({
      mode: "selected",
      values: [
        { file_path: "game/tl/zh/options.rpy", internal_file_path: null },
        { file_path: "game/intro.rpy", internal_file_path: null },
      ],
    });

    // 关闭再重开保留折叠态
    await act(async () => {
      document
        .querySelector("input")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await picker.open();
    expect(picker.toggle("game").getAttribute("aria-expanded")).toBe("false");

    // 同名内部目录在两个容器间独立展开，勾选容器一次选中全部内部文件
    await act(async () => picker.toggle("a.epub").click());
    await act(async () => picker.toggle("data").click());
    await act(async () => picker.toggle("b.epub").click());
    expect(
      document
        .querySelectorAll<HTMLButtonElement>('button[aria-label="data"]')[1]!
        .getAttribute("aria-expanded"),
    ).toBe("false");
    await act(async () =>
      document.querySelector<HTMLInputElement>('input[aria-label="a.epub"]')!.click(),
    );
    const selected = picker.get_selected();
    expect(selected.mode === "selected" ? selected.values : null).toEqual(
      expect.arrayContaining([
        { file_path: "a.epub", internal_file_path: "data/Actors.json" },
        { file_path: "a.epub", internal_file_path: "data/Map.json" },
      ]),
    );
  });

  it("大目录按视口虚拟挂载，滚动取消末尾叶子仍保留未挂载项选择", async () => {
    const files = Array.from({ length: 200 }, (_, i) => ({
      file_path: "game.epub",
      internal_file_path: `Map${i}.json`,
      count: 1,
    }));
    const picker = await mount_picker(files, { mode: "default" });
    await picker.open();
    await act(async () => picker.toggle("game.epub").click());
    expect(document.querySelectorAll(".proofreading-page__file-row").length).toBeLessThan(
      files.length,
    );
    expect(document.querySelector('input[aria-label="Map199.json"]')).toBeNull();

    const viewport = document.querySelector<HTMLDivElement>(".proofreading-page__file-options")!;
    await act(async () => {
      const content = viewport.querySelector<HTMLUListElement>("ul")!;
      viewport.scrollTop = Number.parseFloat(content.style.height) - viewport.offsetHeight;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await act(async () =>
      document.querySelector<HTMLInputElement>('input[aria-label="Map199.json"]')!.click(),
    );

    const sel = picker.get_selected();
    expect(sel.mode).toBe("selected");
    if (sel.mode === "selected") {
      expect(sel.values).toHaveLength(199);
      expect(sel.values).toContainEqual({
        file_path: "game.epub",
        internal_file_path: "Map0.json",
      });
      expect(sel.values).not.toContainEqual({
        file_path: "game.epub",
        internal_file_path: "Map199.json",
      });
    }
  });
});
