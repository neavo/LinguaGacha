import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@shared/error";
import {
  normalize_project_write_result,
  useProjectWriteCommitter,
  type ProjectWriteCommitter,
  type ProjectWriteResult,
} from "./desktop-project-write";

describe("desktop-project-write", () => {
  let root: Root | null = null;

  afterEach(async () => {
    if (root !== null) await act(async () => root?.unmount());
    root = null;
  });

  async function mount_committer(args: {
    apply: (result: ProjectWriteResult) => Promise<void>;
    report?: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
    refresh?: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;
  }) {
    const report = args.report ?? vi.fn<(...args: unknown[]) => void>();
    const refresh =
      args.refresh ?? vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
    let committer!: ProjectWriteCommitter;
    function Probe() {
      committer = useProjectWriteCommitter({
        applyProjectWriteChanges: args.apply,
        recovery: { report_state_error: report, refresh_project_state_after_error: refresh },
      });
      return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => root?.render(<Probe />));
    return { committer, report, refresh };
  }

  it("按 prepare -> apply 顺序提交并返回规范化结果", async () => {
    const order: string[] = [];
    const apply = vi.fn(async () => {
      order.push("apply");
    });
    const { committer } = await mount_committer({ apply });
    const payload = { accepted: true, changes: [] };

    const result = await committer({
      operation: "glossary.entries_save",
      run: async () => payload,
      prepare: () => {
        order.push("prepare");
      },
    });
    expect(order).toEqual(["prepare", "apply"]);
    expect(apply).toHaveBeenCalledWith(payload);
    expect(result).toEqual({ payload, write_result: payload });
  });

  it("prepare 或 apply 失败时上报错误、等待恢复完成后再抛出原异常", async () => {
    const prepare_error = new Error("prepare failed");
    const apply_ok = vi.fn(async () => undefined);
    const first = await mount_committer({ apply: apply_ok });

    await expect(
      first.committer({
        operation: "glossary.entries_save",
        run: async () => ({ accepted: true, changes: [] }),
        prepare: () => {
          throw prepare_error;
        },
      }),
    ).rejects.toBe(prepare_error);
    expect(apply_ok).not.toHaveBeenCalled();
    expect(first.report).toHaveBeenCalledWith(
      prepare_error,
      expect.objectContaining({ source: "project-write" }),
    );
    expect(first.refresh).toHaveBeenCalledWith(
      "project_write_failed",
      expect.objectContaining({ operation: "glossary.entries_save" }),
      expect.objectContaining({ phase: "prepare" }),
    );
    await act(async () => root?.unmount());
    root = null;

    const apply_error = new Error("apply failed");
    const recovery = Promise.withResolvers<void>();
    const refresh = vi.fn(() => recovery.promise);
    const second = await mount_committer({
      apply: async () => {
        throw apply_error;
      },
      refresh,
    });
    let settled = false;
    const pending = second
      .committer({
        operation: "glossary.entries_save",
        run: async () => ({ accepted: true, changes: [] }),
      })
      .catch((error: unknown) => {
        settled = true;
        return error;
      });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(refresh).toHaveBeenCalledWith(
      "project_write_failed",
      expect.objectContaining({ operation: "glossary.entries_save" }),
      expect.objectContaining({ phase: "apply" }),
    );
    recovery.resolve();
    await expect(pending).resolves.toBe(apply_error);
  });

  it("normalize_project_write_result 校验载荷结构并拒绝非法变更", () => {
    const valid = normalize_project_write_result({
      accepted: true,
      changes: [
        {
          eventId: "write-quality-1",
          source: "quality_rule_update",
          projectId: "project",
          projectPath: "E:/demo/demo.lg",
          projectRevision: 2,
          updatedSections: ["quality"],
          sectionRevisions: { quality: 2 },
          qualityStatisticsScope: "all",
        },
      ],
    });
    expect(valid.changes[0]).toMatchObject({
      eventId: "write-quality-1",
      updatedSections: ["quality"],
    });

    for (const [payload, reason] of [
      [{ changes: [] }, "invalid_project_write_result_payload"],
      [{ accepted: true, changes: {} }, "invalid_project_write_result_payload"],
      [
        {
          accepted: true,
          changes: [
            {
              eventId: "bad",
              source: "invalid",
              projectId: "project",
              projectPath: "E:/demo/demo.lg",
              projectRevision: 2,
              updatedSections: [],
              qualityStatisticsScope: "all",
              sectionRevisions: {},
            },
          ],
        },
        "invalid_project_write_change_payload",
      ],
    ] as const) {
      let caught: unknown;
      try {
        normalize_project_write_result(payload);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).diagnostic_context).toMatchObject({ reason });
    }
  });
});
