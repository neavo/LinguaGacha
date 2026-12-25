import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import {
  BadgeCheck,
  BetweenVerticalEnd,
  BetweenVerticalStart,
  BookA,
  BookOpenCheck,
  ChevronDown,
  FilePenLine,
  LayoutDashboard,
  LayoutGrid,
  NotebookText,
  ShieldCheck,
  Users,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  AGENT_SUBAGENT_PERSONA_IDS,
  type AgentSubagentIdentity,
  type AgentSubagentPersonaId,
  type AgentSubagentSummary,
} from "@shared/agent-subagent";
import {
  DEFAULT_PROJECT_SETTINGS,
  type ProjectPrefilterSettingKey,
  type ProjectSettings,
} from "@domain/project-settings";
import { useI18n, type LocaleKey } from "@frontend/app/locale/locale-context";
import { useAppNavigation } from "@frontend/app/navigation/navigation-context";
import { SCREEN_REGISTRY } from "@frontend/app/navigation/screen-registry";
import type { RouteId } from "@frontend/app/navigation/types";
import {
  AgentChatStoreContext,
  useAgentChatId,
  useAgentSubagents,
} from "@frontend/app/session/agent/agent-chat-context";
import { useProjectTranslationStats } from "@frontend/app/session/project-translation-stats-context";
import type { OpenProjectSnapshot, ProjectStore } from "@frontend/app/state/project-store-registry";
import { is_project_busy } from "@frontend/app/state/runtime-activity-store";
import { useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import {
  AGENT_STATUS_LABEL_KEYS,
  AGENT_STATUS_TONES,
} from "@frontend/features/agent/agent-round-preview";
import { AgentSubagentAvatar } from "@frontend/features/agent/subagent-persona";
import { TranslationProgressBadge } from "@frontend/features/translation-progress/translation-progress-badge";
import { useAgentElapsed } from "@frontend/features/agent/agent-elapsed";
import { AgentPage } from "@frontend/pages/agent-page/page";
import { Badge } from "@frontend/widgets/badge/badge";
import { StatusMark } from "@frontend/widgets/status-mark";
import { Tooltip, TooltipContent, TooltipTarget, TooltipTrigger } from "@frontend/widgets/tooltip";
import { useWindowDeactivation } from "@frontend/widgets/interactions/use-window-deactivation";
import { ProjectPrefilterSettingDialog } from "./project-prefilter-setting-dialog";
import "@frontend/widgets/inline-action-button.css";
import "./project-workspace.css";

const TOOLS_DOCK_MIN_WIDTH = 1280; // 工作区达到该宽度才为常驻卡片预留空间，保证主内容的宽度基线

type WorkspaceToolGroupId = "workbench" | "quality" | "subagents"; // 右侧与顶栏三组入口的固定排布顺序
type WorkspaceGroupControls = Readonly<{
  group_id: WorkspaceToolGroupId;
  docked: boolean;
  open: boolean;
  register_trigger: (node: HTMLButtonElement | null) => void;
  on_toggle: () => void;
  on_close: () => void;
}>;

type WorkspaceToolRouteItem = Readonly<{
  id: RouteId;
  icon: LucideIcon;
  badge?: ReactNode;
}>;

type WorkspaceToolSettingItem = Readonly<{
  field: ProjectPrefilterSettingKey;
  icon: LucideIcon;
}>;

type WorkspaceToolGroupDefinition = Readonly<{
  id: Exclude<WorkspaceToolGroupId, "subagents">;
  title_key: LocaleKey;
  icon: LucideIcon;
  routeItems: readonly WorkspaceToolRouteItem[];
  settingItems: readonly WorkspaceToolSettingItem[];
}>;

/** 在组装菜单时填入快照计数，让两种布局只负责展示。 */
function get_workspace_tool_groups({
  file_count,
  quality_rule_counts,
}: OpenProjectSnapshot): readonly WorkspaceToolGroupDefinition[] {
  return [
    {
      id: "workbench",
      title_key: "app.workspace.workbench",
      icon: LayoutGrid,
      routeItems: [
        { id: "proofreading", icon: BookOpenCheck, badge: <ProofreadingProgressBadge /> },
        { id: "files", icon: LayoutDashboard, badge: <Badge>{file_count}</Badge> },
      ],
      settingItems: [],
    },
    {
      id: "quality",
      title_key: "app.workspace.quality",
      icon: BadgeCheck,
      routeItems: [
        { id: "glossary", icon: BookA, badge: <Badge>{quality_rule_counts.glossary}</Badge> },
        {
          id: "text-preserve",
          icon: ShieldCheck,
          badge: <Badge>{quality_rule_counts.text_preserve}</Badge>,
        },
        {
          id: "pre-translation-replacement",
          icon: BetweenVerticalStart,
          badge: <Badge>{quality_rule_counts.pre_replacement}</Badge>,
        },
        {
          id: "post-translation-replacement",
          icon: BetweenVerticalEnd,
          badge: <Badge>{quality_rule_counts.post_replacement}</Badge>,
        },
        { id: "project-knowledge", icon: NotebookText },
        { id: "custom-prompt", icon: FilePenLine },
      ],
      settingItems: [{ field: "mtool_optimizer_enable", icon: Zap }],
    },
  ];
}

/** 按工作区自身宽度决定功能块是否常驻展开；首帧同步定态，避免切换工程时重放过渡动画。 */
function useToolsDocked(workspace_ref: RefObject<HTMLDivElement | null>): {
  docked: boolean;
  animated: boolean;
} {
  const [docked, set_docked] = useState(false);
  const [animated, set_animated] = useState(false);

  useLayoutEffect(() => {
    const node = workspace_ref.current;
    if (!node) return;

    const apply_width = (width: number): void => {
      if (width <= 0) return;
      set_docked(width >= TOOLS_DOCK_MIN_WIDTH);
    };

    apply_width(node.getBoundingClientRect().width);
    const frame_id = requestAnimationFrame(() => set_animated(true));
    const observer = new ResizeObserver(([entry]) => {
      if (entry) apply_width(entry.contentRect.width);
    });
    observer.observe(node);

    return () => {
      cancelAnimationFrame(frame_id);
      observer.disconnect();
    };
  }, [workspace_ref]);

  return { docked, animated };
}

/** 按工程打开周期挂载，保留对话实例供功能页与子代理视图切回。 */
export function ProjectWorkspace({
  project,
  selected,
}: {
  project: ProjectStore;
  selected: RouteId;
}): JSX.Element {
  return (
    <AgentChatStoreContext value={project.agentChat}>
      <ProjectWorkspaceBody project={project} selected={selected} />
    </AgentChatStoreContext>
  );
}

/** 内部主体在 `AgentChatStoreContext` 内挂载，使右侧常驻「子代理」分组独立订阅会话切片。 */
function ProjectWorkspaceBody({
  project,
  selected,
}: {
  project: ProjectStore;
  selected: RouteId;
}): JSX.Element {
  const { navigate_to_route } = useAppNavigation();
  const chat_id = useAgentChatId();
  const workspace_ref = useRef<HTMLDivElement>(null);
  const tools_anchor_ref = useRef<HTMLDivElement>(null);
  const trigger_refs = useRef<Record<WorkspaceToolGroupId, HTMLButtonElement | null>>({
    workbench: null,
    quality: null,
    subagents: null,
  });
  const [tab_host, set_tab_host] = useState<HTMLDivElement | null>(null); // 顶栏标签宿主就绪后再挂载，避免首帧渲染在对话面板内
  const [open_group, set_open_group] = useState<WorkspaceToolGroupId | null>(null); // 窄态当前展开的下拉分组
  const [prefilter_field, set_prefilter_field] = useState<ProjectPrefilterSettingKey | null>(null); // 当前待确认的预过滤设置项
  const [subagent_selection, set_subagent_selection] = useState<{
    chat_id: string | null;
    target: AgentSubagentIdentity;
  } | null>(null); // 当前查看的子代理身份及其所属对话，换对话后自然失效
  const { docked, animated } = useToolsDocked(workspace_ref);
  const FeaturePage = selected === "agent" ? null : SCREEN_REGISTRY[selected].component;
  const { projects } = useRuntimeSnapshot();
  // 确认框打开期间也会收到工程占用变化，入口和提交动作共用同一判断。
  const prefilter_locked = is_project_busy(projects?.[project.snapshot.projectId]);
  const project_settings: ProjectSettings = project.snapshot.settings ?? DEFAULT_PROJECT_SETTINGS;

  // 阅读目标绑定子会话 ID，同角色的新任务只更新入口。切离或重置对话时退出详情。
  const active_subagent =
    selected === "agent" && subagent_selection?.chat_id === chat_id
      ? subagent_selection.target
      : null;
  const select_subagent = useCallback(
    (target: AgentSubagentIdentity | null): void => {
      set_subagent_selection(target === null ? null : { chat_id, target });
      if (target !== null && selected !== "agent") navigate_to_route("agent");
    },
    [chat_id, selected, navigate_to_route],
  );

  /** 各组共享窄态菜单的开关和焦点管理，关闭已选项统一回到对话。 */
  function group_controls(group_id: WorkspaceToolGroupId): WorkspaceGroupControls {
    return {
      group_id,
      docked,
      open: !docked && open_group === group_id,
      register_trigger: (node) => {
        trigger_refs.current[group_id] = node;
      },
      on_toggle: () => set_open_group((current) => (current === group_id ? null : group_id)),
      on_close: () => {
        set_open_group(null);
        select_subagent(null);
        if (selected !== "agent") navigate_to_route("agent");
      },
    };
  }

  // 跨入宽态后清空临时浮层开关，使后续缩窄回临界值以下时菜单一并收起。
  if (docked && open_group !== null) {
    set_open_group(null);
  }

  // 窄态浮层展开期间响应外部点击与 Esc 收起，不干扰宽态常驻卡片。
  useEffect(() => {
    if (docked || open_group === null) return;

    const handle_pointer_down = (event: PointerEvent): void => {
      if (!tools_anchor_ref.current?.contains(event.target as Node)) {
        set_open_group(null);
      }
    };
    const handle_key_down = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      const trigger = trigger_refs.current[open_group];
      set_open_group(null);
      trigger?.focus({ preventScroll: true });
    };

    document.addEventListener("pointerdown", handle_pointer_down);
    document.addEventListener("keydown", handle_key_down);
    return () => {
      document.removeEventListener("pointerdown", handle_pointer_down);
      document.removeEventListener("keydown", handle_key_down);
    };
  }, [docked, open_group]);

  useWindowDeactivation(() => {
    if (!docked) set_open_group(null);
  });

  return (
    <div
      ref={workspace_ref}
      className="project-workspace"
      data-tools-docked={docked}
      data-tools-animated={animated || undefined}
    >
      <div className="project-workspace__toolbar">
        <div className="project-workspace__chat-tabs" ref={set_tab_host} />
        <div ref={tools_anchor_ref} className="project-workspace__tools-anchor">
          {get_workspace_tool_groups(project.snapshot).map((group) => (
            <WorkspaceToolGroup
              key={group.id}
              group={group}
              settings={project_settings}
              prefilter_locked={prefilter_locked}
              selected={selected}
              controls={group_controls(group.id)}
              on_select_route={(route_id) => {
                select_subagent(null);
                set_open_group(null);
                // 宽态再点已选项退回对话，窄态选择后只收起菜单。
                navigate_to_route(docked && selected === route_id ? "agent" : route_id);
              }}
              on_select_prefilter={(field) => {
                if (!docked) set_open_group(null);
                set_prefilter_field(field);
              }}
            />
          ))}
          <WorkspaceSubagentGroup
            controls={group_controls("subagents")}
            active_subagent={active_subagent}
            on_select_subagent={(target) => {
              set_open_group(null);
              select_subagent(docked && active_subagent?.id === target.id ? null : target);
            }}
          />
        </div>
      </div>
      <div className="project-workspace__content">
        <div className="project-workspace__panel" hidden={selected !== "agent"}>
          {tab_host && (
            <AgentPage
              tabHost={tab_host}
              active={selected === "agent"}
              active_subagent_id={active_subagent?.id ?? null}
              on_select_subagent={select_subagent}
            />
          )}
        </div>
        {FeaturePage !== null && (
          <div key={selected} className="project-workspace__panel project-workspace__panel--inset">
            <FeaturePage />
          </div>
        )}
      </div>
      {prefilter_field !== null ? (
        <ProjectPrefilterSettingDialog
          key={prefilter_field}
          field={prefilter_field}
          enabled={project_settings[prefilter_field]}
          runtimeLocked={prefilter_locked}
          onClose={() => set_prefilter_field(null)}
        />
      ) : null}
    </div>
  );
}

/** 角色入口指向最新任务，组头始终显示用户正在阅读的子会话。 */
function WorkspaceSubagentGroup({
  controls,
  active_subagent,
  on_select_subagent,
}: {
  controls: WorkspaceGroupControls;
  active_subagent: AgentSubagentIdentity | null;
  on_select_subagent: (target: AgentSubagentIdentity) => void;
}): JSX.Element {
  const { t } = useI18n();
  const subagents = useAgentSubagents();
  const { docked } = controls;
  return (
    <WorkspaceToolGroupPanel
      {...controls}
      group_label={t("app.workspace.subagents")}
      active_label={active_subagent && t(`agent_page.subagent.personas.${active_subagent.persona}`)}
      icon={
        active_subagent === null ? (
          <Users className="project-workspace__tools-icon" aria-hidden="true" />
        ) : (
          <span className="project-workspace__tools-avatar" aria-hidden="true">
            <AgentSubagentAvatar persona={active_subagent.persona} size="sm" />
          </span>
        )
      }
      indicator={
        !docked && subagents.some((item) => item.status === "running") ? (
          <span className="project-workspace__tools-status">
            <StatusMark tone="running" label={t(AGENT_STATUS_LABEL_KEYS.running)} />
          </span>
        ) : null
      }
    >
      {AGENT_SUBAGENT_PERSONA_IDS.map((persona) => {
        const item = subagents.find((candidate) => candidate.persona === persona);
        return (
          <WorkspaceSubagentItem
            key={persona}
            persona={persona}
            item={item}
            docked={docked}
            active={item !== undefined && active_subagent?.id === item.id}
            on_click={
              item === undefined
                ? undefined
                : () => on_select_subagent({ id: item.id, persona: item.persona })
            }
          />
        );
      })}
    </WorkspaceToolGroupPanel>
  );
}

/** 未分派的角色保留禁用入口，分派后按子会话身份标记选中态。 */
function WorkspaceSubagentItem({
  persona,
  item,
  docked,
  active,
  on_click,
}: {
  persona: AgentSubagentPersonaId;
  item: AgentSubagentSummary | undefined;
  docked: boolean;
  active: boolean;
  on_click: (() => void) | undefined;
}): JSX.Element {
  const { t } = useI18n();
  const label = t(`agent_page.subagent.personas.${persona}`);
  const running = item?.status === "running";
  return (
    <button
      type="button"
      role={docked ? undefined : "menuitem"}
      className="project-workspace__tool-item project-workspace__subagent-item"
      data-active={active || undefined}
      aria-current={docked && active ? "page" : undefined}
      disabled={item === undefined}
      onClick={on_click}
    >
      <AgentSubagentAvatar persona={persona} size="md" />
      <span className="project-workspace__subagent-main">
        <span className="project-workspace__subagent-name">{label}</span>
        {item === undefined ? (
          <span className="project-workspace__subagent-meta">
            {" · "}
            {t("agent_page.subagent.dormant")}
          </span>
        ) : running || item.endedAt !== null ? (
          <WorkspaceSubagentElapsed item={item} />
        ) : null}
      </span>
      <span className="project-workspace__subagent-status">
        {item === undefined ? (
          <StatusMark tone="dashed" />
        ) : (
          <StatusMark
            tone={AGENT_STATUS_TONES[item.status]}
            label={t(AGENT_STATUS_LABEL_KEYS[item.status])}
          />
        )}
      </span>
    </button>
  );
}

/** 只让耗时文本逐秒更新。 */
function WorkspaceSubagentElapsed({ item }: { item: AgentSubagentSummary }): JSX.Element {
  const duration = useAgentElapsed(
    item.createdAt,
    item.status === "running",
    item.endedAt ?? undefined,
  );
  return <span className="project-workspace__subagent-meta"> · {duration}</span>;
}

/** 功能组在打开页面时展示对应路由的图标和标题。 */
function WorkspaceToolGroup({
  group,
  settings,
  prefilter_locked,
  selected,
  controls,
  on_select_route,
  on_select_prefilter,
}: {
  group: WorkspaceToolGroupDefinition;
  settings: ProjectSettings;
  prefilter_locked: boolean;
  selected: RouteId;
  controls: WorkspaceGroupControls;
  on_select_route: (route_id: RouteId) => void;
  on_select_prefilter: (field: ProjectPrefilterSettingKey) => void;
}): JSX.Element {
  const { t } = useI18n();
  const { docked } = controls;
  const active_route_item = group.routeItems.find((item) => item.id === selected);
  const HeaderIcon = active_route_item?.icon ?? group.icon;
  return (
    <WorkspaceToolGroupPanel
      {...controls}
      group_label={t(group.title_key)}
      active_label={active_route_item ? t(SCREEN_REGISTRY[active_route_item.id].title_key) : null}
      icon={<HeaderIcon className="project-workspace__tools-icon" aria-hidden="true" />}
    >
      {group.routeItems.map((item) => (
        <WorkspaceToolItem
          key={item.id}
          icon={item.icon}
          label={t(SCREEN_REGISTRY[item.id].title_key)}
          docked={docked}
          active={selected === item.id}
          on_click={() => on_select_route(item.id)}
        >
          {item.badge}
        </WorkspaceToolItem>
      ))}
      {group.settingItems.length > 0 ? (
        <>
          <div className="project-workspace__tools-divider" role="separator" />
          {group.settingItems.map((item) => {
            const enabled = settings[item.field];
            return (
              <WorkspaceToolItem
                key={item.field}
                icon={item.icon}
                label={t(`app.project_prefilter.${item.field}.title`)}
                docked={docked}
                disabled={prefilter_locked}
                on_click={() => on_select_prefilter(item.field)}
              >
                <Badge tone={enabled ? "brand" : "neutral"}>
                  {t(enabled ? "app.state.enabled" : "app.state.disabled")}
                </Badge>
              </WorkspaceToolItem>
            );
          })}
        </>
      ) : null}
    </WorkspaceToolGroupPanel>
  );
}

/** 窄态在顶栏切换下拉菜单，宽态常驻侧栏。选中时用关闭按钮替代展开提示。 */
function WorkspaceToolGroupPanel({
  group_id,
  group_label,
  active_label,
  icon,
  indicator,
  docked,
  open,
  register_trigger,
  on_toggle,
  on_close,
  children,
}: WorkspaceGroupControls & {
  group_label: string;
  active_label: string | null;
  icon: ReactNode;
  indicator?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  const { t } = useI18n();
  const expanded = docked || open;
  const active = active_label !== null;
  const header_label = active_label ?? group_label;
  const header_content = (
    <>
      {icon}
      <span className="project-workspace__tool-label">{header_label}</span>
      {!active &&
        (indicator ?? (
          <ChevronDown className="project-workspace__tools-chevron" aria-hidden="true" />
        ))}
    </>
  );
  return (
    <nav
      className="project-workspace__tools-panel"
      aria-label={group_label}
      data-group={group_id}
      data-docked={docked}
      data-expanded={expanded}
    >
      <div
        className="project-workspace__tools-header"
        data-active={active}
        data-open={open || undefined}
      >
        <WorkspaceLabelTooltip
          label={header_label}
          side="bottom"
          disabled={open}
          trigger={
            docked ? (
              <div
                className="project-workspace__tools-trigger project-workspace__tools-trigger--static"
                data-active={active}
              >
                {header_content}
              </div>
            ) : (
              <button
                ref={register_trigger}
                type="button"
                className="project-workspace__tools-trigger"
                data-active={active}
                data-open={open || undefined}
                aria-expanded={open}
                aria-haspopup="menu"
                onClick={on_toggle}
              >
                {header_content}
              </button>
            )
          }
        />
        {active && (
          <button
            type="button"
            className="inline-action-button project-workspace__tools-close"
            aria-label={t("app.action.close")}
            onClick={on_close}
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>

      <div
        className="project-workspace__tools-drawer"
        aria-hidden={!expanded || undefined}
        inert={!expanded}
      >
        <div className="project-workspace__tools-drawer-inner">
          <div className="project-workspace__tools-card-frame">
            <div className="project-workspace__tools-card">
              <div
                className="project-workspace__tools-list"
                role={docked ? undefined : "menu"}
                aria-label={group_label}
              >
                {children}
              </div>
            </div>
          </div>
        </div>
      </div>
    </nav>
  );
}

/** 将高频工程统计的订阅收在胶囊内，避免带动工作区和当前页面重渲染。 */
function ProofreadingProgressBadge(): JSX.Element | null {
  const stats = useProjectTranslationStats();
  if (stats === null) return null;
  return <TranslationProgressBadge progress={stats} />;
}

/** 路由和预过滤共用行布局，保留窄态菜单语义与宽态当前页标记。 */
function WorkspaceToolItem({
  icon: Icon,
  label,
  docked,
  active = false,
  disabled,
  children,
  on_click,
}: {
  icon: LucideIcon;
  label: string;
  docked: boolean;
  active?: boolean;
  disabled?: boolean;
  children?: ReactNode;
  on_click: () => void;
}): JSX.Element {
  const button = (
    <button
      type="button"
      role={docked ? undefined : "menuitem"}
      className="project-workspace__tool-item"
      data-active={active || undefined}
      aria-current={docked && active ? "page" : undefined}
      disabled={disabled}
      onClick={on_click}
    >
      <Icon className="project-workspace__tool-icon" aria-hidden="true" />
      <span className="project-workspace__tool-label">{label}</span>
      {children}
    </button>
  );
  // 可禁用的设置项始终保留外层触发器，工程忙闲切换时复用同一悬停锚点。
  return (
    <WorkspaceLabelTooltip
      label={label}
      trigger={disabled === undefined ? button : <TooltipTarget>{button}</TooltipTarget>}
    />
  );
}

/** 打开提示时读取标签的实际宽度，涵盖窗口、语言与徽标宽度变化。 */
function WorkspaceLabelTooltip({
  label,
  side = "left",
  disabled,
  trigger,
}: {
  label: string;
  side?: "bottom" | "left";
  disabled?: boolean;
  trigger: ReactElement;
}): JSX.Element {
  return (
    <Tooltip
      disabled={disabled}
      onOpenChange={(open, event) => {
        if (!open) return;
        const text = event.trigger?.querySelector<HTMLElement>(".project-workspace__tool-label");
        if (!text || text.scrollWidth <= text.clientWidth) event.cancel();
      }}
    >
      <TooltipTrigger render={trigger} />
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}
