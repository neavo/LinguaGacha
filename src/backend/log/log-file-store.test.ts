import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { NativeFs } from "../../native/native-fs";
import type { LogFileRecord } from "../../shared/log";
import { LogFileStore } from "./log-file-store";

const DATE = "20260913";

function rec(text: string, window = true): LogFileRecord {
  return {
    created_at: "2026-09-13T08:00:00.000Z",
    level: "info",
    source: "test",
    content: text,
    ...(window ? {} : { window: false as const }),
  };
}

describe("LogFileStore", () => {
  it("跨重启保留多行大正文与隐藏进度、支持多块/历史/增量分页并严格隔离日期游标", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-paging-"));
    const store = new LogFileStore(dir.path, new NativeFs());
    const huge = "中文\n🙂".repeat(20_000);
    store.append(DATE, rec(huge));
    store.append(DATE, rec("隐藏正文", false));
    for (let i = 0; i < 6; i++) store.append(DATE, rec(`row-${i}`));
    store.append("20260914", rec("下一日期"));
    await store.close();

    const reopened = new LogFileStore(dir.path, new NativeFs());
    const latest = await reopened.read_page({ date: DATE, direction: "latest", limit: 3 });
    expect(latest.entries.map((e) => e.message_preview)).toEqual(["row-3", "row-4", "row-5"]);
    const older = await reopened.read_page({
      date: DATE,
      direction: "before",
      cursor: latest.before!,
      limit: 3,
    });
    expect(older.entries.map((e) => e.message_preview)).toEqual(["row-0", "row-1", "row-2"]);
    const oldest = await reopened.read_page({
      date: DATE,
      direction: "before",
      cursor: older.before!,
      limit: 3,
    });
    expect(oldest.entries).toHaveLength(1);
    expect(oldest.has_more).toBe(false);
    expect(oldest.entries[0]!.message_preview.length).toBeLessThan(
      oldest.entries[0]!.message_length,
    );
    expect(
      await reopened.read_detail(oldest.entries[0]!.id, oldest.entries[0]!.revision),
    ).toMatchObject({
      content: huge,
    });
    expect(await reopened.read_detail(`${DATE}:2`, oldest.entries[0]!.revision)).toBeNull();

    // 另一日期编辑不影响当前游标，跨日期游标被拒，增量 after 只读当前日期
    fs.writeFileSync(
      path.join(dir.path, "app.20260914.jsonl"),
      JSON.stringify(rec("外部编辑")) + "\n",
    );
    expect(
      await reopened.read_page({ date: DATE, direction: "after", cursor: latest.after! }),
    ).toMatchObject({ status: "ready", entries: [], after: latest.after });
    await expect(
      reopened.read_page({ date: "20260914", direction: "after", cursor: latest.after! }),
    ).rejects.toThrow();

    reopened.append(DATE, rec("row-6"));
    expect(
      (
        await reopened.read_page({ date: DATE, direction: "after", cursor: latest.after! })
      ).entries.map((e) => e.message_preview),
    ).toEqual(["row-6"]);
    await reopened.close();

    // 跨多个索引读取块分页无遗漏无重复
    using chunk_dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-chunks-"));
    const chunk_store = new LogFileStore(chunk_dir.path, new NativeFs());
    for (let i = 0; i < 240; i++) chunk_store.append(DATE, rec(`${i}:${"内容".repeat(600)}`));
    let page = await chunk_store.read_page({ date: DATE, direction: "latest" });
    const all = [...page.entries];
    while (page.has_more) {
      page = await chunk_store.read_page({ date: DATE, direction: "before", cursor: page.before! });
      all.unshift(...page.entries);
    }
    expect(all).toHaveLength(240);
    expect(new Set(all.map((e) => e.id)).size).toBe(240);
    await chunk_store.close();
  });

  it("外部不等长/等长编辑、插删行与扫描期并发编辑均失效旧游标并重建一致摘要", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-edit-"));
    const body = path.join(dir.path, `app.${DATE}.jsonl`);
    const store = new LogFileStore(dir.path, new NativeFs());
    store.append(DATE, rec("alpha"));
    store.append(DATE, rec("第二行"));
    const before = await store.read_page({ date: DATE, direction: "latest" });

    // 不等长编辑 + 立即追加
    fs.writeFileSync(body, fs.readFileSync(body, "utf8").replace("alpha", "更长的内容🙂"));
    store.append(DATE, rec("新增"));
    expect(
      (await store.read_page({ date: DATE, direction: "after", cursor: before.after! })).status,
    ).toBe("cursor_invalid");
    expect(await store.read_detail(before.entries[1]!.id, before.entries[1]!.revision)).toBeNull();
    const after = await store.read_page({ date: DATE, direction: "latest" });
    expect(after.entries.map((e) => e.message_preview)).toEqual(["更长的内容🙂", "第二行", "新增"]);

    // 等长编辑 + 跨重启重建
    fs.writeFileSync(body, fs.readFileSync(body, "utf8").replace("第二行", "第三行"));
    store.append(DATE, rec("尾部"));
    const same_len = await store.read_page({ date: DATE, direction: "latest" });
    expect(same_len.entries[1]?.message_preview).toBe("第三行");
    expect(same_len.after?.revision).not.toBe(after.after?.revision);
    await store.close();

    // 隐藏行/损坏行均计行号，插删物理行失效旧详情和游标
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      fs.writeFileSync(
        body,
        [JSON.stringify(rec("隐藏", false)), "broken", JSON.stringify(rec("可见")), ""].join("\n"),
      );
      const s2 = new LogFileStore(dir.path, new NativeFs());
      const p1 = await s2.read_page({ date: DATE, direction: "latest" });
      expect(p1.entries[0]?.line).toBe(3);
      fs.writeFileSync(body, JSON.stringify(rec("插入")) + "\n" + fs.readFileSync(body, "utf8"));
      const p2 = await s2.read_page({ date: DATE, direction: "latest" });
      expect(p2.entries.map((e) => e.line)).toEqual([1, 4]);
      expect(await s2.read_detail(p1.entries[0]!.id, p1.entries[0]!.revision)).toBeNull();
      fs.writeFileSync(body, JSON.stringify(rec("删后")) + "\n");
      expect(
        (await s2.read_page({ date: DATE, direction: "check", cursor: p2.after! })).status,
      ).toBe("cursor_invalid");
      await s2.close();
    } finally {
      stderr.mockRestore();
    }

    // 重建读取期间被编辑时重扫
    using race_dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-race-"));
    const race_body = path.join(race_dir.path, `app.${DATE}.jsonl`);
    fs.writeFileSync(race_body, JSON.stringify(rec("alpha")) + "\n");
    const native = new NativeFs();
    const orig_read = native.read_range.bind(native);
    let edited = false;
    vi.spyOn(native, "read_range").mockImplementation(async (file, start, len) => {
      const bytes = await orig_read(file, start, len);
      if (file === race_body && !edited) {
        edited = true;
        fs.writeFileSync(race_body, fs.readFileSync(race_body, "utf8").replace("alpha", "bravo"));
      }
      return bytes;
    });
    const race_store = new LogFileStore(race_dir.path, native);
    expect(
      (await race_store.read_page({ date: DATE, direction: "latest" })).entries[0]?.message_preview,
    ).toBe("bravo");
    await race_store.close();
  });

  it("截断/缺失/损坏索引与索引写失败均可从正文恢复，恢复期并发追加与查询不重复", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-repair-"));
    const native = new NativeFs();
    const orig_append = native.append_text_file.bind(native);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const append_spy = vi.spyOn(native, "append_text_file").mockImplementation((file, text) => {
      if (file.endsWith(".idx.jsonl")) throw new Error("index unavailable");
      orig_append(file, text);
    });
    try {
      const store = new LogFileStore(dir.path, native);
      store.append(DATE, rec("一"));
      append_spy.mockRestore();
      const first = await store.read_page({ date: DATE, direction: "latest" });
      expect(first.entries.map((e) => e.message_preview)).toEqual(["一"]);

      const idx = path.join(dir.path, `app.${DATE}.idx.jsonl`);
      fs.appendFileSync(idx, '{"end":');
      fs.appendFileSync(path.join(dir.path, `app.${DATE}.jsonl`), JSON.stringify(rec("二")) + "\n");
      const recovered = await store.read_page({ date: DATE, direction: "latest" });
      expect(recovered.entries.map((e) => e.message_preview)).toEqual(["一", "二"]);
      expect(recovered.entries[0]?.id).toBe(first.entries[0]?.id);

      // 损坏/删除索引并触发恢复期并发追加与并发读
      fs.writeFileSync(idx, "broken\n");
      expect((await store.read_page({ date: DATE, direction: "latest" })).entries).toHaveLength(2);
      fs.unlinkSync(idx);
      const pending = store.read_page({ date: DATE, direction: "latest" });
      store.append(DATE, rec("三"));
      const [one, two] = await Promise.all([
        pending,
        store.read_page({ date: DATE, direction: "latest" }),
      ]);
      expect(one.entries.map((e) => e.message_preview)).toEqual(["一", "二", "三"]);
      expect(two.entries).toEqual(one.entries);
      await store.close();
    } finally {
      append_spy.mockRestore();
      stderr.mockRestore();
    }
  });

  it("崩溃半行保持游标有效，三日期清理、过期日期与非法参数按约定处理", async () => {
    using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "log-tail-cleanup-"));
    const body = path.join(dir.path, `app.${DATE}.jsonl`);
    fs.writeFileSync(body, JSON.stringify(rec("有效")) + '\n{"content":');
    for (const old_date of ["20260909", "20260910", "20260911", "20260912"]) {
      fs.writeFileSync(path.join(dir.path, `app.${old_date}.log`), "旧日志");
      fs.writeFileSync(path.join(dir.path, `app.${old_date}.idx.jsonl`), "");
    }
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      const store = new LogFileStore(dir.path, new NativeFs());
      const inc = await store.read_page({ date: DATE, direction: "latest" });
      expect(inc.entries).toHaveLength(1);
      expect(
        (await store.read_page({ date: DATE, direction: "check", cursor: inc.after! })).status,
      ).toBe("ready");

      store.append(DATE, rec("重启后"));
      expect(
        (await store.read_page({ date: DATE, direction: "latest" })).entries.map(
          (e) => e.message_preview,
        ),
      ).toEqual(["有效", "重启后"]);
      expect(fs.readdirSync(dir.path).some((name) => name.includes("20260910"))).toBe(false);
      expect(store.list_dates()).toEqual([DATE]);
      expect((await store.read_page({ direction: "latest", date: "20260909" })).status).toBe(
        "expired",
      );
      await expect(store.read_detail("../secret:0", "rev")).rejects.toThrow();
      await expect(
        store.read_page({ date: DATE, direction: "latest", limit: -1 }),
      ).rejects.toThrow();
      expect(
        (
          await store.read_page({
            date: DATE,
            direction: "after",
            cursor: { date: DATE, line: 1, revision: "old" },
          })
        ).status,
      ).toBe("cursor_invalid");
      await store.close();
    } finally {
      stderr.mockRestore();
    }
  });
});
