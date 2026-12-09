import { useEffect, useState } from "react";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import type { ProjectPreview, ProjectPreviewResponse } from "@shared/project-preview";

type PreviewState =
  | { status: "idle" | "loading" }
  | { status: "failed"; error: unknown }
  | { status: "ready"; preview: ProjectPreview };

/** 路径变化与卸载都撤销旧请求，迟到结果不能覆盖当前路径。 */
export function useProjectPreview(path: string | null): PreviewState {
  const [result, set_result] = useState<{ path: string; state: PreviewState } | null>(null);

  if (result !== null && result.path !== path) set_result(null);

  useEffect(() => {
    if (path === null) return;
    const request = new AbortController();
    void api_fetch<ProjectPreviewResponse>("/api/session/project/preview", { path }, request.signal)
      .then(({ preview }) => {
        if (!request.signal.aborted) set_result({ path, state: { status: "ready", preview } });
      })
      .catch((error: unknown) => {
        // 消费方决定悬停静默降级或显式操作的失败反馈。
        if (!request.signal.aborted) set_result({ path, state: { status: "failed", error } });
      });
    return () => request.abort();
  }, [path]);
  if (path === null) return { status: "idle" };
  return result?.path === path ? result.state : { status: "loading" };
}
