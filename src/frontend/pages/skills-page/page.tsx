import { type JSX, useEffect, useRef, useState } from "react";
import { DragDropProvider } from "@dnd-kit/react";
import { useSortable } from "@dnd-kit/react/sortable";
import { BadgeHelp } from "lucide-react";
import {
  AGENT_SYSTEM_SKILL_IDS,
  type AgentSkillEntry,
  type AgentSkillIdentity,
  type AgentSkillSource,
  type AgentSkillsSnapshot,
  type AgentSystemSkillId,
} from "@shared/agent-skills";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useAppNavigation } from "@frontend/app/navigation/navigation-context";
import { useDesktopState, useRuntimeSnapshot } from "@frontend/app/state/use-desktop-state";
import { Card } from "@frontend/widgets/card/card";
import { Badge } from "@frontend/widgets/badge/badge";
import { AppActionDialog } from "@frontend/widgets/app-alert-dialog";
import { AppButton } from "@frontend/widgets/app-button";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { BooleanSegmentedToggle } from "@frontend/widgets/boolean-segmented-toggle";
import { useReorder } from "@frontend/widgets/interactions/use-reorder";
import {
  SORTABLE_OPTIONS,
  SORTABLE_PROVIDER_OPTIONS,
} from "@frontend/widgets/interactions/sortable";
import { DocumentListGroup, DocumentListRow, type DocumentListRowProps } from "./document-list";
import { SystemSkillEditor } from "./system-skill-editor";
import { SkillEditor } from "./skill-editor";
import "./skills-page.css";

// 设置页与技能编辑器都可改变列表，回切先展示最近快照，再读取当前事实。
let last_snapshot: AgentSkillsSnapshot | undefined;
const EMPTY_SKILLS = { skills: [] } satisfies AgentSkillsSnapshot;

type SkillsPageEntry =
  | { kind: "system"; id: AgentSystemSkillId }
  | { kind: "skill"; skill: AgentSkillIdentity };

/** 全局技能页托管系统设定与内置/用户技能列表及编辑器。 */
export function SkillsPage(): JSX.Element {
  const [selected, set_selected] = useState<SkillsPageEntry | null>(null);
  const back = () => set_selected(null);
  return (
    <>
      <div className="knowledge-page__list" hidden={selected !== null}>
        <SkillsList active={selected === null} on_open={set_selected} />
      </div>
      {selected?.kind === "system" && (
        <SystemSkillEditor key={selected.id} id={selected.id} on_back={back} />
      )}
      {selected?.kind === "skill" && <SkillEditor skill={selected.skill} on_back={back} />}
    </>
  );
}

/** 列表保留挂载状态以恢复滚动，详情关闭后重新读取事实。 */
function SkillsList({
  active,
  on_open,
}: {
  active: boolean;
  on_open: (entry: SkillsPageEntry) => void;
}): JSX.Element {
  const { t, locale } = useI18n();
  const state = useSkillsState(active);
  const { navigate_to_agent, skill_lookup_intent, clear_skill_lookup_intent } = useAppNavigation();
  const [guide_open, set_guide_open] = useState(false);
  const locked = Object.values(useRuntimeSnapshot().projects ?? {}).some(
    (project) => project.agent,
  ); // 技能存于应用目录，只与 AGENT 互斥。
  const builtin = state.snapshot.skills.filter((skill) => skill.source === "builtin");
  const user = state.snapshot.skills.filter((skill) => skill.source === "user");
  // 收到当前快照后消费技能跳转意图，优先命中已启用且为用户来源的同名技能。
  useEffect(() => {
    if (!skill_lookup_intent || !state.snapshot_loaded) return;
    const matches = state.snapshot.skills.filter(({ name }) => name === skill_lookup_intent.name);
    const skill =
      matches.find(({ source, enabled }) => source === "user" && enabled) ??
      matches.find(({ enabled }) => enabled) ??
      matches.find(({ source }) => source === "user") ??
      matches[0];
    clear_skill_lookup_intent();
    if (skill !== undefined)
      on_open({ kind: "skill", skill: { source: skill.source, name: skill.name } });
  }, [
    skill_lookup_intent,
    state.snapshot_loaded,
    state.snapshot.skills,
    clear_skill_lookup_intent,
    on_open,
  ]);

  const reorder = useReorder({
    ids: user.map((skill) => skill.name),
    disabled: state.pending || locked,
    on_reorder: state.reorder,
  });
  const by_name = new Map(user.map((skill) => [skill.name, skill]));
  const pending = state.pending || reorder.pending;

  /** 两个来源的技能共用打开与开关规则，用户分组另外绑定排序。 */
  function skill_row(skill: AgentSkillEntry): DocumentListRowProps {
    return {
      name: skill.name,
      description: skill.displayDescriptions[locale],
      open_disabled: pending,
      on_open: () => on_open({ kind: "skill", skill: { source: skill.source, name: skill.name } }),
      action: (
        <BooleanSegmentedToggle
          aria_label={skill.name}
          value={skill.enabled}
          disabled={pending || locked}
          on_value_change={(enabled) => void state.set_enabled(skill.source, skill.name, enabled)}
        />
      ),
    };
  }

  return (
    <div
      className="knowledge-page page-shell page-shell--full"
      aria-busy={state.status === "loading"}
    >
      <DocumentListGroup
        title={t("knowledge_page.user")}
        action={
          <AppButton
            variant="ghost"
            size="icon-xs"
            aria-label={t("knowledge_page.install.title")}
            onClick={() => set_guide_open(true)}
          >
            <BadgeHelp aria-hidden="true" />
          </AppButton>
        }
      >
        <DragDropProvider {...SORTABLE_PROVIDER_OPTIONS} {...reorder.events}>
          <Card render={<ul />} className="document-list__rows">
            {AGENT_SYSTEM_SKILL_IDS.map((id) => (
              <DocumentListRow
                key={id}
                name={id}
                description={t(`knowledge_page.${id}_description`)}
                on_open={() => on_open({ kind: "system", id })}
              />
            ))}
            {reorder.ordered_ids.map((name, index) => (
              <SortableSkillRow
                key={name}
                {...skill_row(by_name.get(name)!)}
                index={index}
                sort_disabled={pending || locked}
              />
            ))}
          </Card>
        </DragDropProvider>
      </DocumentListGroup>
      <DocumentListGroup
        title={t("knowledge_page.builtin")}
        action={<Badge>{t("knowledge_page.readonly")}</Badge>}
      >
        {builtin.length > 0 && (
          <Card render={<ul />} className="document-list__rows">
            {builtin.map((skill) => (
              <DocumentListRow key={skill.name} {...skill_row(skill)} />
            ))}
          </Card>
        )}
      </DocumentListGroup>
      <AppActionDialog
        open={guide_open}
        description={t("knowledge_page.install.description")}
        onClose={() => set_guide_open(false)}
        primaryAction={{
          label: t("app.action.handle_with_agent"),
          onSelect: () => {
            const placeholder = t("knowledge_page.install.placeholder");
            const text = t("knowledge_page.install.request", { PLACEHOLDER: placeholder });
            const from = text.indexOf(placeholder); // 从当前语言的完整正文定位选区。
            set_guide_open(false);
            navigate_to_agent({
              text,
              selection: { from, to: from + placeholder.length },
            });
          },
        }}
      />
      {state.status !== "ready" && <AppContentState status={state.status} on_retry={state.retry} />}
    </div>
  );
}

/** 将共享排序行为绑定到用户技能行。 */
function SortableSkillRow({
  index,
  sort_disabled,
  ...props
}: DocumentListRowProps & { index: number; sort_disabled: boolean }): JSX.Element {
  const { ref, handleRef, isDragSource } = useSortable({
    ...SORTABLE_OPTIONS,
    id: props.name,
    index,
    disabled: sort_disabled,
  });
  return (
    <DocumentListRow
      {...props}
      sort={{
        row_ref: ref,
        handle_ref: handleRef,
        dragging: isDragSource,
        disabled: sort_disabled,
      }}
    />
  );
}

/** 页面持有技能管理快照，当前可用技能由后端同步到对话。 */
function useSkillsState(active: boolean) {
  const { settings_snapshot } = useDesktopState();
  const { t } = useI18n();
  const [snapshot, set_snapshot] = useState<AgentSkillsSnapshot>();
  const [status, set_status] = useState<"loading" | "ready" | "error">(
    last_snapshot ? "ready" : "loading",
  );
  const [pending, set_pending] = useState(false);
  const [retry_count, set_retry_count] = useState(0);
  const saving = useRef(false); // 同步拦截同一帧内的重复提交。
  const mounted = useRef(false); // 离开页面后停止发布命令反馈。
  const reading = useRef<AbortController | null>(null); // 保存开始时取消旧读取。

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    // 本页保存由命令回包更新快照；通知只为其它设置变更触发读取。
    if (saving.current || !active) return;
    const controller = new AbortController();
    set_status((previous) => (previous === "ready" ? previous : "loading"));
    reading.current = controller;
    void api_fetch<AgentSkillsSnapshot>("/api/skills/snapshot", {}, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        last_snapshot = next;
        set_snapshot(next);
        set_status("ready");
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        set_status((previous) => (previous === "ready" ? "ready" : "error"));
        push_error_toast(t("app.feedback.load_failed"), error);
      },
    );
    return () => {
      controller.abort();
    };
  }, [settings_snapshot, active, t, retry_count]);

  /** 以服务端回包更新页面，提交失败时保留上次成功快照。 */
  async function save(path: string, body: Record<string, unknown>): Promise<void> {
    if (saving.current || !active) return;
    saving.current = true;
    reading.current?.abort();
    set_pending(true);
    try {
      const next = await api_fetch<AgentSkillsSnapshot>(path, body);
      if (!mounted.current) return;
      last_snapshot = next;
      set_snapshot(next);
      set_status("ready");
    } catch (error) {
      if (mounted.current) push_error_toast(t("app.feedback.save_failed"), error);
    } finally {
      saving.current = false;
      if (mounted.current) set_pending(false);
    }
  }

  return {
    snapshot: snapshot ?? last_snapshot ?? EMPTY_SKILLS,
    snapshot_loaded: snapshot !== undefined,
    retry: () => set_retry_count((count) => count + 1),
    status,
    pending,
    set_enabled: (source: AgentSkillSource, name: string, enabled: boolean) =>
      save("/api/skills/enabled", { source, name, enabled }),
    reorder: (names: string[]) => save("/api/skills/reorder", { names }),
  };
}
