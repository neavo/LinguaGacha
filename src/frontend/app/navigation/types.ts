import type { LocaleKey } from "@frontend/app/locale/locale-context";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";

export type RouteId =
  | "model"
  | "agent"
  | "proofreading"
  | "files"
  | "function-settings"
  | "glossary"
  | "text-preserve"
  | "pre-translation-replacement"
  | "post-translation-replacement"
  | "skills"
  | "project-knowledge"
  | "custom-prompt"
  | "toolbox"
  | "game-font"
  | "translation-transfer";

/** 规则页跳转到校对页时只传一次性搜索条件，不携带页面筛选缓存。 */
export type ProofreadingLookupIntent = {
  keyword: string;
  is_regex: boolean;
  scope: "src" | "dst" | "all";
};

/** 点击技能引用跳转到技能页时的一次性定位意图，不按工程隔离。 */
export type SkillLookupIntent = { name: string };
/** 点击工作区文件引用跳转到文件页时的一次性定位意图，按工程隔离。 */
export type FilesLookupIntent = { file_path: string };

/** 预置指令追加到 Agent 草稿末尾。选区相对请求正文，由编辑器顺移。 */
export type AgentInputRequest = Readonly<{
  text: string;
  selection?: Readonly<{ from: number; to: number }>;
}>;

type NavigationItem = {
  id: RouteId;
  icon: LucideIcon;
  title_key: LocaleKey;
};

export type NavigationGroup = {
  id: string;
  items: NavigationItem[];
};

type ScreenModule = {
  component: ComponentType;
  title_key: LocaleKey;
  /** 缺省页面使用 Shell 标准边距。沉浸式工作面显式占满 `WorkspaceFrame`。 */
  workspace_layout?: "edge-to-edge";
};

// 每个路由必须注册真实页面，壳层直接按路由渲染。
export type ScreenRegistry = Record<RouteId, ScreenModule>;
