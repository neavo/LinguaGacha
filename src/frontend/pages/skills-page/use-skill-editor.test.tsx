import { DOCUMENT_AUTOSAVE_DELAY_MS } from "@frontend/features/document-editor/use-autosave-document";
const runtime_state = vi.hoisted(() => ({ owner: null as "agent" | null }));
vi.mock("@frontend/app/state/use-desktop-state", () => ({
  useRuntimeSnapshot: () => ({ projects: { project: { agent: runtime_state.owner === "agent" } } }),
}));
import { DesktopApiError } from "@frontend/app/desktop/desktop-api";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSkillFile, AgentSkillIdentity } from "@shared/agent-skills";
import { format_skill_editor_document, read_skill_editor_document } from "./skill-editor-document";
import { useSkillEditor } from "./use-skill-editor";

const mocks = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn(), t: (key: string) => key }));
vi.mock("@frontend/app/desktop/desktop-api", async (original) => ({
  ...(await original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: mocks.api,
}));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_error_toast: mocks.toast,
  push_toast: mocks.toast,
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: mocks.t }),
}));

describe("技能自动保存", () => {
  let root: Root;
  let container: HTMLDivElement;
  let editor: ReturnType<typeof useSkillEditor>;
  const identity: AgentSkillIdentity = { source: "user", name: "sample" };
  let disk: AgentSkillFile;
  let save: ((body: Record<string, unknown>) => Promise<void>) | undefined;

  function Harness() {
    editor = useSkillEditor(identity);
    return null;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    runtime_state.owner = null;
    mocks.api.mockReset();
    mocks.toast.mockReset();
    save = undefined;
    disk = {
      skill: identity,
      path: "SKILL.md",
      text: "original",
      size: 8,
      revision: "1",
      document: { name: "sample", description: "description", body: "original" },
    };
    mocks.api.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      if (url.endsWith("/tree"))
        return { skill: identity, entries: [{ path: "SKILL.md", kind: "file" }] };
      if (url.endsWith("/read"))
        return body.path === "SKILL.md"
          ? structuredClone(disk)
          : { skill: disk.skill, path: body.path, text: "reference", size: 9, revision: "1" };
      if (url.endsWith("/save")) {
        await save?.(body);
        disk = {
          ...disk,
          document: body.document as NonNullable<AgentSkillFile["document"]>,
          text: String(body.text),
          revision: String(Number(disk.revision) + 1),
        };
        return structuredClone(disk);
      }
      if (url.endsWith("/change"))
        return { skill: identity, entries: [{ path: "SKILL.md", kind: "file" }] };
      throw new Error("Unexpected API route");
    });
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  const edit = (body: string) =>
    act(async () =>
      editor.edit(
        format_skill_editor_document({ ...read_skill_editor_document(editor.draft), body }),
      ),
    );
  const saves = () => mocks.api.mock.calls.filter(([url]) => url.endsWith("/save"));

  it("整包删除等待在途保存并丢弃后续草稿，无效元数据不阻止删除", async () => {
    const hold = Promise.withResolvers<void>();
    save = () => hold.promise;
    const base = mocks.api.getMockImplementation()!;
    mocks.api.mockImplementation(async (url, body, signal) =>
      url === "/api/skills/delete" ? { skills: [] } : base(url, body, signal),
    );
    await edit("first");
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS));
    await edit("discarded");
    let deleting!: Promise<boolean>;
    await act(async () => {
      deleting = editor.delete_skill();
    });
    expect(mocks.api.mock.calls.some(([url]) => url === "/api/skills/delete")).toBe(false);
    await act(async () => {
      hold.resolve();
      expect(await deleting).toBe(true);
    });
    expect(saves()).toHaveLength(1);
    expect(editor.file).toBeNull();
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(saves()).toHaveLength(1);
  });

  it("整包删除报错后按树查询真值决定结束或保留草稿", async () => {
    const invalid = format_skill_editor_document({ name: "", description: "", body: "unsaved" });
    await act(async () => editor.edit(invalid));
    const io_error = new DesktopApiError({ code: "file.io_failed" });
    mocks.api.mockRejectedValue(io_error);
    await act(async () => expect(await editor.delete_skill()).toBe(false));
    expect(editor.file).not.toBeNull();
    expect(editor.draft).toBe(invalid);
    expect(saves()).toHaveLength(0);

    mocks.toast.mockReset();
    mocks.api.mockImplementation(async (url) => {
      if (url === "/api/skills/delete") throw io_error;
      if (url === "/api/skills/tree") throw new DesktopApiError({ code: "file.not_found" });
      throw new Error(url);
    });
    await act(async () => expect(await editor.delete_skill()).toBe(true));
    expect(editor.file).toBeNull();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(expect.any(String), io_error);
  });

  it("自动保存串行排队并阻塞切文件，无效元数据不保存，运行占用暂停写入后恢复", async () => {
    // 1) 运行占用暂停已排队自动保存，解除后恢复。
    await edit("paused");
    runtime_state.owner = "agent";
    await act(async () => root.render(<Harness />));
    await act(async () => vi.advanceTimersByTime(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(saves()).toHaveLength(0);
    expect(editor.locked).toBe(true);
    await act(async () => expect(await editor.flush()).toBe(false));
    await act(async () =>
      expect(await editor.change_file({ operation: "create_file", path: "new.md" })).toBe(false),
    );
    runtime_state.owner = null;
    await act(async () => root.render(<Harness />));
    await act(async () => vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(disk.document?.body).toBe("paused");

    // 2) 元数据无效阻止保存，修正后串行保存并阻塞切换文件。
    await act(async () =>
      editor.edit(format_skill_editor_document({ name: "", description: "new", body: "changed" })),
    );
    await act(async () => vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS));
    expect(editor.invalid).toBe("name");

    const hold = Promise.withResolvers<void>();
    save = async () => {
      save = undefined;
      await hold.promise;
    };
    await act(async () =>
      editor.edit(
        format_skill_editor_document({ name: "sample", description: "new", body: "first" }),
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS));
    await edit("second");
    let switched!: Promise<boolean>;
    await act(async () => {
      switched = editor.open_file("reference.md");
    });
    expect(
      mocks.api.mock.calls.some(([u, b]) => u.endsWith("/read") && b.path === "reference.md"),
    ).toBe(false);
    await act(async () => {
      hold.resolve();
      await switched;
    });
    expect(
      saves()
        .slice(-2)
        .map(([, body]) => body.document.body),
    ).toEqual(["first", "second"]);
    expect(editor.file?.path).toBe("reference.md");
  });

  it("保存失败阻止切换与文件命令并保留草稿，冲突经 recover 恢复并清错", async () => {
    save = async () => {
      throw new Error("disk full");
    };
    await edit("keep me");
    await act(async () => expect(await editor.open_file("reference.md")).toBe(false));
    await act(async () =>
      expect(await editor.change_file({ operation: "create_file", path: "note.md" })).toBe(false),
    );
    expect(mocks.api.mock.calls.some(([u]) => u.endsWith("/change"))).toBe(false);
    expect(read_skill_editor_document(editor.draft).body).toBe("keep me");

    save = async () => {
      throw new DesktopApiError({ code: "data.revision_conflict" });
    };
    await act(async () => expect(await editor.flush()).toBe(false));
    expect(editor.save_failure).toBe("conflict");
    await act(async () => expect(await editor.recover()).toBe(true));
    expect(editor.save_failure).toBeNull();
    expect(editor.dirty).toBe(false);
    expect(read_skill_editor_document(editor.draft).body).toBe("original");
  });

  it("文件删除失败按存在性回退或恢复自动保存；重名与离页在途文件操作失败均不污染保存态", async () => {
    await act(async () => {
      await editor.open_file("note.md");
    });
    await act(async () => editor.edit("unsaved"));
    const base = mocks.api.getMockImplementation()!;
    let tree_has_note = true;
    mocks.api.mockImplementation(async (url, body) => {
      if (url.endsWith("/change")) throw new DesktopApiError({ code: "file.already_exists" });
      if (url.endsWith("/tree"))
        return {
          skill: identity,
          entries: tree_has_note
            ? [
                { path: "SKILL.md", kind: "file" },
                { path: "note.md", kind: "file" },
              ]
            : [{ path: "SKILL.md", kind: "file" }],
        };
      return base(url, body);
    });
    await act(async () =>
      expect(await editor.change_file({ operation: "delete", path: "note.md" })).toBe(false),
    );
    expect(editor.draft).toBe("unsaved");
    await act(async () => vi.advanceTimersByTimeAsync(DOCUMENT_AUTOSAVE_DELAY_MS * 2));
    expect(saves()).toHaveLength(1);
    expect(editor.save_failure).toBeNull();

    tree_has_note = false;
    await act(async () =>
      expect(await editor.change_file({ operation: "delete", path: "note.md" })).toBe(false),
    );
    expect(editor.file?.path).toBe("SKILL.md");

    const pending = Promise.withResolvers<void>();
    mocks.api.mockImplementation(async (url, body) => {
      if (url.endsWith("/change")) await pending.promise;
      return base(url, body);
    });
    let changed!: Promise<boolean>;
    let leaving!: Promise<boolean>;
    let done = false;
    await act(async () => {
      changed = editor.change_file({ operation: "create_file", path: "new.md" });
      leaving = editor.flush().then((ok) => {
        done = true;
        return ok;
      });
    });
    expect(done).toBe(false);
    await act(async () => {
      pending.reject(new Error("disk full"));
      expect(await changed).toBe(false);
      expect(await leaving).toBe(false);
    });
    expect(editor.save_failure).toBeNull();
  });

  it("目录移动同步当前文件路径不重读，创建后读取失败保留新文件树", async () => {
    await act(async () => {
      await editor.open_file("references/note.md");
    });
    const prev = editor.file!;
    mocks.api.mockClear();
    await act(async () =>
      expect(
        await editor.change_file({
          operation: "move",
          path: "references",
          destination: "archive/references",
        }),
      ).toBe(true),
    );
    expect(editor.file).toEqual({ ...prev, path: "archive/references/note.md" });
    expect(mocks.api.mock.calls.some(([u]) => u.endsWith("/read"))).toBe(false);

    const base = mocks.api.getMockImplementation()!;
    const entries = [
      { path: "SKILL.md", kind: "file" },
      { path: "new.md", kind: "file" },
    ];
    mocks.api.mockImplementation(async (url, body) => {
      if (url.endsWith("/change")) return { skill: identity, entries };
      if (url.endsWith("/read")) throw new Error("read failed");
      return base(url, body);
    });
    await act(async () =>
      expect(await editor.change_file({ operation: "create_file", path: "new.md" })).toBe(true),
    );
    expect(editor.tree?.entries).toEqual(entries);
    expect(editor.file).toBeNull();
    expect(mocks.toast).toHaveBeenCalledWith(
      "app.feedback.load_failed",
      expect.objectContaining({ message: "read failed" }),
    );
  });
});
