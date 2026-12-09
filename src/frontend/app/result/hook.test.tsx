import { act, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useResultSnapshotState } from "./hook";
import { REBUILD_RESULT_REFRESH, create_result_snapshot, type ResultSnapshot } from "./snapshot";

type Query = { keyword: string };
type HookState = ReturnType<typeof useResultSnapshotState<Query, string>>;

const VALID_IDS = ["a", "b"] as const;

it("只在当前事实源到达目标 revision 后重建结果成员", async () => {
  let state!: HookState;
  function Probe(props: { revision: number; snapshot: ResultSnapshot<Query, string> }) {
    const build_snapshot = useCallback(() => props.snapshot, [props.snapshot]);
    state = useResultSnapshotState({
      loaded: true,
      project_path: "E:/demo/sample.lg",
      section: "quality",
      section_revision: props.revision,
      has_active_query: true,
      valid_ids: VALID_IDS,
      build_snapshot,
    });
    return null;
  }

  const root = createRoot(document.createElement("div"));
  const initial = create_result_snapshot({
    applied_query: { keyword: "角色" },
    ordered_ids: ["a"],
  });
  const rebuilt = create_result_snapshot({
    applied_query: { keyword: "角色" },
    ordered_ids: ["a", "b"],
  });
  try {
    await act(async () => root.render(<Probe revision={1} snapshot={initial} />));
    await act(async () => {
      state.set_pending_result_refresh({
        policy: REBUILD_RESULT_REFRESH,
        source: { projectPath: "E:/demo/sample.lg", section: "quality", revision: 2 },
      });
      root.render(<Probe revision={1} snapshot={rebuilt} />);
    });
    expect(state.result_snapshot?.ordered_ids).toEqual(["a"]);

    await act(async () => root.render(<Probe revision={2} snapshot={rebuilt} />));
    expect(state.result_snapshot?.ordered_ids).toEqual(["a", "b"]);
  } finally {
    await act(async () => root.unmount());
  }
});
