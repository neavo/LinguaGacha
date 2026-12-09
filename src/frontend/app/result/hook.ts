import { useCallback, useState, type Dispatch, type SetStateAction } from "react";

import {
  PRESERVE_RESULT_REFRESH,
  REBUILD_RESULT_REFRESH,
  is_result_refresh_ready,
  reconcile_result_snapshot,
  type PendingResultRefresh,
  type ResultSnapshot,
} from "./snapshot";
import type { ProjectDataSection } from "@shared/project-event";

type ResultSnapshotStateOptions<Query, Id extends string> = {
  loaded: boolean;
  project_path: string;
  section: ProjectDataSection;
  section_revision: number;
  has_active_query: boolean;
  valid_ids: readonly Id[];
  build_snapshot: () => ResultSnapshot<Query, Id>;
};

type ResultSnapshotState<Query, Id extends string> = {
  result_snapshot: ResultSnapshot<Query, Id> | null;
  set_result_snapshot: Dispatch<SetStateAction<ResultSnapshot<Query, Id> | null>>;
  set_pending_result_refresh: Dispatch<SetStateAction<PendingResultRefresh | null>>;
  reset_result_snapshot: () => void;
};

// 结果型页面共用同一套 revision 门闩，避免每个页面重复猜 HTTP 写入与 SSE 的先后关系。
export function useResultSnapshotState<Query, Id extends string>(
  options: ResultSnapshotStateOptions<Query, Id>,
): ResultSnapshotState<Query, Id> {
  const {
    loaded,
    project_path,
    section,
    section_revision,
    has_active_query,
    valid_ids,
    build_snapshot,
  } = options;
  const [result_snapshot, set_result_snapshot] = useState<ResultSnapshot<Query, Id> | null>(() =>
    loaded ? build_snapshot() : null,
  );
  const [pending_result_refresh, set_pending_result_refresh] =
    useState<PendingResultRefresh | null>(null);
  const [checkpoint, set_checkpoint] = useState(() => ({
    loaded,
    project_path: loaded ? project_path : "",
    revision: loaded ? section_revision : 0,
    valid_ids,
  }));

  let effective_snapshot = loaded ? result_snapshot : null;
  if (!loaded) {
    if (checkpoint.loaded || result_snapshot !== null || pending_result_refresh !== null) {
      // 首次事实未到达时，空数据不能成为保留筛选成员的正式快照。
      set_result_snapshot(null);
      set_pending_result_refresh(null);
      set_checkpoint({
        loaded: false,
        project_path: "",
        revision: 0,
        valid_ids,
      });
    }
  } else {
    const current_source_checkpoint = {
      projectPath: project_path,
      sections: {
        [section]: section_revision,
      },
    };
    const should_rebuild_from_source = is_result_refresh_ready({
      request: pending_result_refresh,
      current_source_checkpoint,
    });
    const source_checkpoint_changed =
      !checkpoint.loaded ||
      checkpoint.project_path !== project_path ||
      checkpoint.revision !== section_revision;
    if (
      source_checkpoint_changed ||
      checkpoint.valid_ids !== valid_ids ||
      should_rebuild_from_source
    ) {
      const should_rebuild_for_source_change =
        source_checkpoint_changed &&
        (checkpoint.project_path !== project_path || !has_active_query);
      const next_snapshot = reconcile_result_snapshot({
        previous_snapshot: result_snapshot,
        current_snapshot: build_snapshot(),
        valid_id_set: new Set(valid_ids),
        refresh_policy: should_rebuild_from_source
          ? pending_result_refresh?.policy
          : should_rebuild_for_source_change
            ? REBUILD_RESULT_REFRESH
            : PRESERVE_RESULT_REFRESH,
      });
      effective_snapshot = next_snapshot;
      set_result_snapshot(next_snapshot);
      if (should_rebuild_from_source) {
        set_pending_result_refresh(null);
      }
      set_checkpoint({
        loaded: true,
        project_path,
        revision: section_revision,
        valid_ids,
      });
    }
  }

  const reset_result_snapshot = useCallback((): void => {
    set_result_snapshot(null);
    set_pending_result_refresh(null);
  }, []);

  return {
    result_snapshot: effective_snapshot,
    set_result_snapshot,
    set_pending_result_refresh,
    reset_result_snapshot,
  };
}
