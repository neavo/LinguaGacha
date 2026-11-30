import type { ModelType } from "@domain/model";
import type { ModelEntrySnapshot } from "@shared/model-page";

export type { ModelEntrySnapshot } from "@shared/model-page";

export type ModelDialogState =
  | { kind: null; model_id: null }
  | { kind: "basic"; model_id: string }
  | { kind: "task"; model_id: string }
  | { kind: "advanced"; model_id: string };

export type ModelConfirmState =
  | { kind: null; model_id: null }
  | { kind: "logout"; model_id: null }
  | { kind: "delete"; model_id: string }
  | { kind: "reset"; model_id: string };

export type ModelCategorySnapshot = {
  type: ModelType;
  title: string;
  description: string;
  accent_color: string;
  can_add: boolean;
  models: ModelEntrySnapshot[];
};
