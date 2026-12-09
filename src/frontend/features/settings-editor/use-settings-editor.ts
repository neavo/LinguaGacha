import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import type {
  SettingsSnapshot,
  SettingsSnapshotPayload,
} from "@frontend/app/state/desktop-state-context";
import { useDesktopState } from "@frontend/app/state/use-desktop-state";

type SettingsEditorOptions<
  Snapshot extends object,
  PendingField extends Extract<keyof Snapshot, string>,
> = {
  select_snapshot: (settings_snapshot: SettingsSnapshot) => Snapshot;
  pending_fields: readonly PendingField[];
};

/**
 * 从页面声明的字段集合生成完整 pending 形状，避免各设置页重复维护默认对象。
 */
function create_pending_state<PendingField extends string>(
  fields: readonly PendingField[],
): Record<PendingField, boolean> {
  return Object.fromEntries(fields.map((field) => [field, false])) as Record<PendingField, boolean>;
}

/**
 * 统一拥有应用设置页的刷新、乐观更新、字段级 pending 与失败回滚。
 */
export function useSettingsEditor<
  Snapshot extends object,
  PendingField extends Extract<keyof Snapshot, string>,
>(
  options: SettingsEditorOptions<Snapshot, PendingField>,
): {
  snapshot: Snapshot;
  pending_state: Record<PendingField, boolean>;
  commit_update: (
    field: PendingField,
    patch: Partial<Snapshot>,
  ) => Promise<SettingsSnapshot | null>;
} {
  const { settings_snapshot, apply_settings_snapshot, refresh_settings } = useDesktopState();

  const { t } = useI18n();
  const { select_snapshot, pending_fields } = options;
  const [optimistic, set_optimistic] = useState<{
    base: SettingsSnapshot;
    snapshot: Snapshot;
  } | null>(null);
  const [pending_state, set_pending_state] = useState(() => create_pending_state(pending_fields));

  const snapshot =
    optimistic?.base === settings_snapshot
      ? optimistic.snapshot
      : select_snapshot(settings_snapshot);

  const settings_ref = useRef(settings_snapshot);
  const snapshot_ref = useRef(snapshot);
  useLayoutEffect(() => {
    settings_ref.current = settings_snapshot;
    snapshot_ref.current = snapshot;
  }, [settings_snapshot, snapshot]);

  useEffect(() => {
    void (async (): Promise<void> => {
      try {
        await refresh_settings();
        set_optimistic(null);
      } catch (error) {
        push_error_toast(t("app.feedback.refresh_failed"), error);
      }
    })();
  }, [refresh_settings, t]);

  const commit_update = useCallback(
    async (field: PendingField, patch: Partial<Snapshot>): Promise<SettingsSnapshot | null> => {
      const base = settings_ref.current;
      const previous_snapshot = snapshot_ref.current;
      const optimistic_snapshot = {
        ...previous_snapshot,
        ...patch,
      };
      // ref 始终指向最新乐观快照，失败请求只回滚自己的字段，不抹掉其它并发字段。
      snapshot_ref.current = optimistic_snapshot;
      set_optimistic({ base, snapshot: optimistic_snapshot });
      set_pending_state((previous_state) => ({
        ...previous_state,
        [field]: true,
      }));

      try {
        const payload = await api_fetch<SettingsSnapshotPayload>(
          "/api/settings/update",
          patch as Record<string, unknown>,
        );
        const next_settings_snapshot = apply_settings_snapshot(payload);
        snapshot_ref.current = select_snapshot(next_settings_snapshot);
        set_optimistic(null);
        return next_settings_snapshot;
      } catch (error) {
        const restored_patch = Object.fromEntries(
          Object.keys(patch).map((key) => [key, previous_snapshot[key as keyof Snapshot]]),
        );
        const restored_snapshot = { ...snapshot_ref.current, ...restored_patch };
        snapshot_ref.current = restored_snapshot;
        set_optimistic({ base: settings_ref.current, snapshot: restored_snapshot });
        push_error_toast(t("app.feedback.save_failed"), error);
        return null;
      } finally {
        set_pending_state((previous_state) => ({
          ...previous_state,
          [field]: false,
        }));
      }
    },
    [apply_settings_snapshot, select_snapshot, t],
  );

  return {
    snapshot,
    pending_state,
    commit_update,
  };
}
