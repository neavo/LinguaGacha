import type { createBatchTaskSnapshotStore } from "./batch-task-snapshot-store";
import { createContext } from "react";
import type { createRuntimeActivityStore } from "@frontend/app/state/runtime-activity-store";
import type { ProjectWriteCommitter } from "@frontend/app/state/desktop-project-write";
import type { RecentProjectSetting, SettingSnapshot } from "@domain/setting";
import type { AppLanguage } from "@domain/app-language";
import type { ProjectSettings } from "@domain/project-settings";
import type { QualityRuleKind } from "@domain/quality";
import type { RuntimeActivitySnapshot } from "@shared/runtime-activity";
import type { ProjectChangeSignalSource } from "@frontend/app/state/project-change-signal-store";

type RecentProjectEntry = RecentProjectSetting;

export type SettingsSnapshot = SettingSnapshot;
export type QualityRuleCounts = Readonly<Record<QualityRuleKind, number>>;

export type ProjectSnapshot = {
  path: string;
  projectId?: string;
  temporary: boolean; // 未命名工程只在当前打开周期存在，转正后变为 false。
  loaded: boolean;
  file_count: number; // 统计工程资产，包含零条目资产。
  quality_rule_counts?: QualityRuleCounts; // 列表型质量规则条数，供工作区功能菜单直接展示。
  settings: ProjectSettings | null; // 已加载工程的语言与预过滤设置，未加载时为 null
};

export type ProjectSessionStatus = "idle" | "warming" | "ready";

/** 打开的工程使用周期身份，最近工程使用路径。 */
export type ProjectRenameTarget = { projectId: string } | { path: string };

export type DesktopStateContextValue = {
  default_project_failed: boolean;
  initial_state_status: "loading" | "ready" | "error";
  load_initial_state: () => Promise<void>;
  settings_snapshot: SettingsSnapshot;
  project_snapshot: ProjectSnapshot;
  project_session_status: ProjectSessionStatus;
  is_app_language_updating: boolean;
  apply_settings_snapshot: (payload: SettingsSnapshotPayload) => SettingsSnapshot;
  open_projects: readonly import("./project-store-registry").ProjectStore[];
  active_project: import("./project-store-registry").ProjectStore | undefined;
  select_project: (projectId: string) => void;
  apply_project_load: (
    payload: unknown,
  ) => import("./project-store-registry").ProjectStore | undefined;
  rename_project: (target: ProjectRenameTarget, new_name: string) => Promise<void>;
  save_temporary_project: (args: {
    projectId: string;
    path: string;
    allow_conflict_suffix: boolean; // 自动落盘允许递增序号，手动命名严格拒绝重名。
  }) => Promise<import("./project-store-registry").ProjectStore>;
  refresh_projects: () => Promise<readonly import("./project-store-registry").ProjectStore[]>;
  refresh_project_snapshot: () => Promise<ProjectSnapshot>;
  refresh_project_state: () => Promise<void>;
  commit_project_write: ProjectWriteCommitter;
  update_app_language: (language: AppLanguage) => Promise<SettingsSnapshot>;
  refresh_settings: () => Promise<SettingsSnapshot>;
  refresh_runtime: () => Promise<RuntimeActivitySnapshot>;
};

export type SettingsSnapshotPayload = {
  settings?: Partial<SettingsSnapshot> & {
    recent_projects?: Array<Partial<RecentProjectEntry>>;
  };
};

// Desktop Runtime Context 是模块级稳定契约，集中维护避免调用点散落魔术值。
export const DesktopStateContext = createContext<DesktopStateContextValue | null>(null);
export type DesktopStateStores = {
  batch_task: ReturnType<typeof createBatchTaskSnapshotStore>;
  runtime: ReturnType<typeof createRuntimeActivityStore>;
  projectChange: ProjectChangeSignalSource;
};
export const DesktopStateStoresContext = createContext<DesktopStateStores | null>(null);
