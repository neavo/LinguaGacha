import { expect, it } from "vitest";
import { normalize_project_change_event } from "./desktop-project-change-normalizer";

const base = {
  eventId: "event",
  projectId: "project",
  source: "write",
  projectPath: "project.lg",
  projectRevision: 2,
  updatedSections: ["items"],
  sectionRevisions: { items: 2 },
  qualityStatisticsScope: "post_replacement",
};

it("接纳规范全量/增量条目并隔离数组，非条目通知允许省略 items", () => {
  const changedIds = [1, 1, 2];
  const event = normalize_project_change_event({ ...base, items: { mode: "delta", changedIds } });
  changedIds.push(3);
  expect(event?.items).toEqual({ mode: "delta", changedIds: [1, 2] });
  expect(normalize_project_change_event({ ...base, items: { mode: "full" } })?.items).toEqual({
    mode: "full",
  });
  expect(
    normalize_project_change_event({
      ...base,
      updatedSections: ["files"],
      qualityStatisticsScope: "none",
    })?.items,
  ).toBeUndefined();
});

it("拒绝损坏的 items 载荷、未知统计范围或缺失身份", () => {
  for (const items of [
    { mode: "delta", changedIds: [0] },
    { mode: "delta", changedIds: ["1"] },
    { mode: "delta" },
    { mode: "unknown" },
    undefined,
  ]) {
    expect(normalize_project_change_event({ ...base, items })).toBeNull();
  }
  expect(
    normalize_project_change_event({
      ...base,
      updatedSections: ["files"],
      qualityStatisticsScope: "unknown",
    }),
  ).toBeNull();
  expect(
    normalize_project_change_event({ ...base, eventId: "", updatedSections: ["files"] }),
  ).toBeNull();
});
