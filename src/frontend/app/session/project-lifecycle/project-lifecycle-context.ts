import { createContext, useContext } from "react";
import type { ProjectStore } from "@frontend/app/state/project-store-registry";
import type { ProjectRenameTarget } from "@frontend/app/state/desktop-state-context";

export type ProjectLifecycle = Readonly<{
  busy: boolean;
  request_create: (options?: { silent?: boolean }) => void;
  save_temporary_project: (options: {
    projectId: string;
    anchor_paths?: readonly string[];
    custom_name?: string;
  }) => Promise<ProjectStore | null>;
  request_open: (path?: string) => void;
  open_recent_project: (path: string) => void;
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
