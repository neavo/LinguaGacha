import type { ModelGroup } from "@domain/model";
import type { ModelEntrySnapshot } from "@shared/model-page";

export type { ModelEntrySnapshot } from "@shared/model-page";

export type ModelDialogState =
  | { kind: null; config_id: null }
  | { kind: "basic"; config_id: string }
  | { kind: "task"; config_id: string }
  | { kind: "advanced"; config_id: string };

export type ModelConfirmState =
  | { kind: null; config_id: null }
  | { kind: "logout"; config_id: null }
  | { kind: "delete"; config_id: string }
  | { kind: "reset"; config_id: string };

export type ModelCategorySnapshot = {
  group: ModelGroup;
  title: string;
  description: string;
  accent_color: string;
  models: ModelEntrySnapshot[];
};
