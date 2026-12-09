import { expect, it, vi } from "vitest";
import {
  canSortQualityRuleStatistics,
  createEmptyQualityRuleStatisticsCacheSnapshot,
  createQualityRuleStatisticsStore,
  isQualityRuleStatisticsCacheReady,
  isQualityRuleStatisticsCacheRunning,
  resolveQualityRuleStatisticsInvalidationScope,
  shouldRequestQualityRuleStatisticsForeground,
  type QualityStatisticsQueryResponse,
} from "./quality-rule-statistics-store";

const response = (id = "new", projectPath = "project.lg"): QualityStatisticsQueryResponse => ({
  projectPath,
  statistics: { entry_ids: [id], hits_by_entry_id: { [id]: 1 }, subset_parents_by_entry_id: {} },
});

const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

it("空缓存补算、失败保留有效结果、局部失效隔离与全量失效清空", async () => {
  const query = vi.fn().mockResolvedValue(response());
  const store = createQualityRuleStatisticsStore(query);
  expect(shouldRequestQualityRuleStatisticsForeground(store.getSnapshot().caches.glossary)).toBe(
    true,
  );
  expect(canSortQualityRuleStatistics(store.getSnapshot().caches.glossary)).toBe(false);

  store.reset("project.lg");
  store.refreshRule("glossary");
  store.refreshRule("post_replacement");
  expect(isQualityRuleStatisticsCacheRunning(store.getSnapshot().caches.glossary)).toBe(true);
  await settle();
  expect(isQualityRuleStatisticsCacheReady(store.getSnapshot().caches.glossary)).toBe(true);

  // 刷新失败保留可排序的有效结果。
  query.mockRejectedValueOnce(new Error("failed"));
  store.refreshRule("glossary");
  await settle();
  const failed = store.getSnapshot().caches.glossary;
  expect(failed.phase).toBe("failed");
  expect(canSortQualityRuleStatistics(failed)).toBe(true);
  expect(shouldRequestQualityRuleStatisticsForeground(failed)).toBe(false);

  // none 不通知；post_replacement 仅失效译后规则；all 全量清空。
  const listener = vi.fn();
  store.subscribe(listener);
  store.applyInvalidation("none");
  expect(listener).not.toHaveBeenCalled();
  store.applyInvalidation("post_replacement");
  expect(store.getSnapshot().caches.post_replacement.phase).toBe("empty");
  expect(store.getSnapshot().caches.glossary.phase).toBe("failed");
  store.applyInvalidation("all");
  expect(store.getSnapshot().caches.glossary).toEqual(
    createEmptyQualityRuleStatisticsCacheSnapshot(),
  );
});

it("重载、并发刷新、失效、切工程与异工程回包均隔离旧请求", async () => {
  const old = Promise.withResolvers<QualityStatisticsQueryResponse>();
  const next = Promise.withResolvers<QualityStatisticsQueryResponse>();
  const invalid = Promise.withResolvers<QualityStatisticsQueryResponse>();
  const foreign = Promise.withResolvers<QualityStatisticsQueryResponse>();
  const store = createQualityRuleStatisticsStore(
    vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(next.promise)
      .mockReturnValueOnce(invalid.promise)
      .mockReturnValueOnce(foreign.promise),
  );

  // 同路径重载与并发刷新：旧请求完成或失败不能覆盖新请求。
  store.reset("project.lg");
  store.refreshRule("glossary");
  store.reset("");
  store.reset("project.lg");
  store.refreshRule("glossary");
  old.reject(new Error("old failed"));
  await settle();
  expect(store.getSnapshot().caches.glossary).toMatchObject({ phase: "running", last_error: null });
  next.resolve(response("new"));
  await settle();
  expect(store.getSnapshot().caches.glossary.entry_ids).toEqual(["new"]);

  // 失效后旧在途请求结果丢弃。
  store.refreshRule("post_replacement");
  store.applyInvalidation("post_replacement");
  invalid.resolve(response("stale"));
  await settle();
  expect(store.getSnapshot().caches.post_replacement.phase).toBe("empty");

  // 异工程回包不发布。
  store.refreshRule("post_replacement");
  foreign.resolve(response("other", "other.lg"));
  await settle();
  expect(store.getSnapshot().caches.post_replacement.phase).toBe("running");
});

it("合并事务统计失效范围按严重度取最高级", () => {
  expect(resolveQualityRuleStatisticsInvalidationScope([])).toBe("none");
  expect(
    resolveQualityRuleStatisticsInvalidationScope([
      { qualityStatisticsScope: "none" },
      { qualityStatisticsScope: "post_replacement" },
    ]),
  ).toBe("post_replacement");
  expect(
    resolveQualityRuleStatisticsInvalidationScope([
      { qualityStatisticsScope: "post_replacement" },
      { qualityStatisticsScope: "all" },
    ]),
  ).toBe("all");
});
