import { describe, expect, it } from "vitest";
import { JsonTool } from "../../../shared/utils/json-tool";
import type { AgentWorkspaceRejectedChange } from "../../project/agent-workspace-write";
import { build_inline_apply_receipt, type AgentWorkspaceApplyReceipt } from "./apply-receipt";
import { AGENT_WORKSPACE_RUNTIME_POLICY } from "./runtime/policy";

const REVISIONS = {
  files: 1,
  items: 2,
  proofreading: 2,
  quality: 1,
  prompts: 1,
  knowledge: 1,
};

function byte_length(value: unknown): number {
  return Buffer.byteLength(JsonTool.stringifyStrict(value));
}

describe("build_inline_apply_receipt", () => {
  it("未超限时原样返回且不附加截断字段", () => {
    const receipt: AgentWorkspaceApplyReceipt = {
      status: "partial",
      applied: { items: { updated: 2 } },
      rejected: [{ scope: "items", op: "update", id: 3, reason: "fp_mismatch" }],
      cleared: true,
      revisions: REVISIONS,
    };
    const result = build_inline_apply_receipt(receipt, {
      receiptFile: "work/runs/unused.apply.json",
    });
    expect(result).toEqual(receipt);
    expect(result).not.toHaveProperty("truncated");
    expect(result).not.toHaveProperty("receipt_file");
    expect(result).not.toHaveProperty("rejected_total");
  });

  it("大批量同类与混合拒绝按错误模式聚合、按频次降序并保留核心骨架", () => {
    const rejected: AgentWorkspaceRejectedChange[] = [
      ...Array.from({ length: 200 }, (_, i) => ({
        scope: "items" as const,
        op: "update" as const,
        reason: "invalid_change" as const,
        line: i + 1,
        id: i + 1,
        path: "/status",
        message: 'Expected union value ({"anyOf":["NONE","PROCESSED","EXCLUDED"]})',
      })),
      ...Array.from({ length: 500 }, (_, i) => ({
        scope: "items" as const,
        op: "update" as const,
        reason: "fp_mismatch" as const,
        id: 10_000 + i,
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        scope: "quality" as const,
        kind: "glossary",
        op: "create" as const,
        reason: "invalid_change" as const,
        line: i + 1,
        path: "/dst",
        message: "Expected string",
      })),
    ];
    const receipt: AgentWorkspaceApplyReceipt = {
      status: "partial",
      applied: { items: { updated: 5 } },
      rejected,
      cleared: true,
      revisions: REVISIONS,
    };

    const inline = build_inline_apply_receipt(receipt, {
      receiptFile: "work/runs/r1.apply.json",
    });
    expect(byte_length(inline)).toBeLessThanOrEqual(
      AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes,
    );
    expect(inline).toMatchObject({
      status: "partial",
      applied: { items: { updated: 5 } },
      cleared: true,
      revisions: REVISIONS,
      rejected_total: 750,
      truncated: true,
      receipt_file: "work/runs/r1.apply.json",
    });
    expect(inline["rejected"]).toEqual([
      {
        scope: "items",
        op: "update",
        reason: "fp_mismatch",
        id: 10_000,
        count: 500,
      },
      {
        scope: "items",
        op: "update",
        reason: "invalid_change",
        line: 1,
        id: 1,
        path: "/status",
        message: 'Expected union value ({"anyOf":["NONE","PROCESSED","EXCLUDED"]})',
        count: 200,
      },
      {
        scope: "quality",
        kind: "glossary",
        op: "create",
        reason: "invalid_change",
        line: 1,
        path: "/dst",
        message: "Expected string",
        count: 50,
      },
    ]);
  });

  it("超长代表字段与海量唯一错误严格遵守 16 KiB 上限", () => {
    const huge_sample: AgentWorkspaceApplyReceipt = {
      status: "rejected",
      applied: {},
      rejected: [
        {
          scope: "files",
          op: "create",
          reason: "invalid_change",
          line: 1,
          source_path: `work/${"路径".repeat(300)}.txt`,
          message: "冲突详情：".repeat(2000),
          conflicts: Array.from({ length: 50 }, (_, i) => ({
            conflict: `dir/sub_${i}/${"x".repeat(400)}`,
            files: Array.from({ length: 20 }, (_, j) => `file_${j}_${"y".repeat(200)}`),
          })),
        },
        ...Array.from({ length: 600 }, (_, i) => ({
          scope: "items" as const,
          op: "update" as const,
          reason: "invalid_change" as const,
          line: i + 2,
          id: i + 2,
          path: `/field_${i}`,
          message: `unique error ${i} ${"详细信息".repeat(12)}`,
        })),
      ],
      cleared: false,
      revisions: REVISIONS,
    };

    const inline = build_inline_apply_receipt(huge_sample, {
      receiptFile: "work/runs/r2.apply.json",
    });
    expect(byte_length(inline)).toBeLessThanOrEqual(
      AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes,
    );
    expect(inline["rejected_total"]).toBe(601);
    expect(inline["truncated"]).toBe(true);
    const rows = inline["rejected"] as Record<string, unknown>[];
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.length).toBeLessThan(601);
    expect((rows[0]!["conflicts"] as unknown[]).length).toBeLessThanOrEqual(5);
  });

  it("大文件批次海量 contested 与 parse_failed 按剩余预算裁剪且不新增冷门字段", () => {
    const receipt: AgentWorkspaceApplyReceipt = {
      status: "applied",
      applied: {
        files: {
          created: [
            {
              source_path: "work/pack",
              files: 120,
              items: 5000,
              inherited: 800,
              parse_failed: ["work/pack/bad_1.txt", "work/pack/bad_2.txt"],
              contested: Array.from({ length: 3000 }, (_, i) => [i * 2 + 1, i * 2 + 2]),
            },
          ],
          replaced: [
            {
              file_path: "script.txt",
              source_path: "work/v2.txt",
              preserved: 40,
              inherited: 10,
              contested: [[9001, 9002]],
            },
          ],
          updated: 0,
          deleted: 0,
        },
        knowledge: { updated: 1 },
      },
      rejected: [],
      cleared: true,
      revisions: REVISIONS,
      directory_changes: ["D:/Games/Demo"],
    };

    const inline = build_inline_apply_receipt(receipt, {
      receiptFile: "work/runs/files.apply.json",
    });
    expect(byte_length(inline)).toBeLessThanOrEqual(
      AGENT_WORKSPACE_RUNTIME_POLICY.inlineApplyReceiptBytes,
    );
    expect(inline).toMatchObject({
      status: "applied",
      cleared: true,
      truncated: true,
      receipt_file: "work/runs/files.apply.json",
      directory_changes: ["D:/Games/Demo"],
      applied: {
        knowledge: { updated: 1 },
        files: {
          updated: 0,
          deleted: 0,
        },
      },
    });
    expect(inline).not.toHaveProperty("rejected_total");
    const files = (inline["applied"] as Record<string, unknown>)["files"] as {
      created: Array<{ parse_failed: string[]; contested: number[][] }>;
      replaced: Array<{ contested: number[][] }>;
    };
    // 解析失败优先于争议组完整保留，争议组按剩余预算裁剪，且不新增额外字段。
    expect(files.created[0]).toEqual({
      source_path: "work/pack",
      files: 120,
      items: 5000,
      inherited: 800,
      parse_failed: ["work/pack/bad_1.txt", "work/pack/bad_2.txt"],
      contested: expect.any(Array),
    });
    expect(files.created[0]!.contested.length).toBeGreaterThan(0);
    expect(files.created[0]!.contested.length).toBeLessThan(3000);
    expect(files.replaced[0]).toEqual({
      file_path: "script.txt",
      source_path: "work/v2.txt",
      preserved: 40,
      inherited: 10,
      contested: [],
    });
  });
});
