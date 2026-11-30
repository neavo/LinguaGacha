import { AppError } from "../../shared/error";
import {
  assert_no_source_file_path_conflicts,
  assert_source_file_paths,
  normalize_project_asset_path,
  validate_project_asset_target_path,
} from "../../shared/project/project-asset-paths";
import { insert_by_sort } from "./insert-by-sort";

/** 更新只调整资产身份与位置，内容变化通过独立替换操作完成。 */
export type ProjectFileUpdate = {
  file_path: string;
  new_file_path?: string;
  sort?: number;
  line: number; // 同一插入位置按原始记录行号排序。
};

/** 预演与事务共用布局，禁止依赖执行顺序的交换和链式改名。 */
export function resolve_project_file_layout(
  current: readonly { path: string; file_type: string }[],
  deletes: readonly string[],
  updates: readonly ProjectFileUpdate[],
): { path: string; previous_path: string; file_type: string }[] {
  const deleted = new Set(deletes);
  const targets = [...deletes, ...updates.map((update) => update.file_path)];
  const current_paths = new Set(current.map((file) => file.path));
  if (
    new Set(targets).size !== targets.length ||
    targets.some((target) => !current_paths.has(target))
  )
    throw new AppError("request.validation_failed");
  const remaining = current.filter((file) => !deleted.has(file.path));
  const updates_by_path = new Map(updates.map((update) => [update.file_path, update]));
  const layout = remaining.map((file) => {
    const update = updates_by_path.get(file.path);
    const target =
      update?.new_file_path === undefined
        ? file.path
        : validate_project_asset_target_path({
            current_path: file.path,
            target_path: update.new_file_path,
            allow_existing_directory: true,
          });
    if (update?.sort !== undefined && (!Number.isInteger(update.sort) || update.sort < -1))
      throw new AppError("request.validation_failed");
    return { path: target, previous_path: file.path, file_type: file.file_type };
  });
  assert_source_file_paths(layout);
  const renamed = layout.filter((file) => file.path !== file.previous_path);
  if (renamed.length) {
    // 即使最终集合能共存，交换和链式改名仍会依赖写入顺序。
    const occupied = Map.groupBy(remaining, (file) =>
      normalize_project_asset_path(file.path).toLowerCase(),
    );
    assert_no_source_file_path_conflicts(
      renamed.flatMap(({ path, previous_path }) => {
        const conflict = path.toLowerCase();
        const blockers = occupied.get(conflict)?.filter((file) => file.path !== previous_path);
        return blockers?.length
          ? [
              {
                conflict,
                entries: [
                  { file_path: previous_path },
                  ...blockers.map((file) => ({ file_path: file.path })),
                ],
              },
            ]
          : [];
      }),
    );
  }
  const sorted = updates.flatMap((update) =>
    update.sort === undefined
      ? []
      : [
          {
            value: layout.find((file) => file.previous_path === update.file_path)!,
            sort: update.sort,
            rank: 0,
            line: update.line,
          },
        ],
  );
  const positioned = new Set(sorted.map((entry) => entry.value));
  return insert_by_sort(
    layout.filter((file) => !positioned.has(file)),
    sorted,
  );
}
