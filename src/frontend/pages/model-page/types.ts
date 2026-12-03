export type { ModelEntrySnapshot } from "@shared/model-page";

export type ModelDialogState = null | {
  kind: "basic" | "advanced" | "search_basic";
  config_id: string;
};

export type ModelConfirmState =
  | null
  | { kind: "logout" }
  | { kind: "delete"; config_id: string }
  | { kind: "reset" | "reset_search"; config_id: string };
