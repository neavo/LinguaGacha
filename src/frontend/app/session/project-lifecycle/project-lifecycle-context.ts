import { createContext, useContext } from "react";
import type { ProjectStore } from "@frontend/app/state/project-store-registry";
import type { ProjectRenameTarget } from "@frontend/app/state/desktop-state-context";

export type ProjectLifecycle = Readonly<{
  busy: boolean;
  previewing_project: boolean; // 预览期间暂停草稿输入，仍允许确认打开。
  request_create: () => void;
  save_temporary_project: (options: {
    projectId: string;
    anchor_paths?: readonly string[];
    custom_name?: string;
  }) => Promise<ProjectStore | null>;
  /** 传入路径时先预览。无参时由系统选择器确认打开。 */
  request_open: (path?: string, options?: { from_recent?: boolean }) => void;
  remove_recent_project: (path: string) => void;
  request_close: (projectId: string, remove_path?: string) => void;
  request_rename: (target: ProjectRenameTarget, name: string) => void;
}>;

export const ProjectLifecycleContext = createContext<ProjectLifecycle | null>(null);

/** 工程入口与工作台共用常驻流程。 */
export function useProjectLifecycle(): ProjectLifecycle {
  const lifecycle = useContext(ProjectLifecycleContext);
  if (lifecycle === null)
    throw new Error("useProjectLifecycle must be used inside ProjectLifecycleProvider");
  return lifecycle;
}
