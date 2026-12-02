import { is_json_record, type JsonRecord } from "../../domain/json";
import {
  normalize_model_config,
  type ModelConfig,
  normalize_model_selection,
  type ModelSelectionTarget,
} from "../../domain/model";
import type { ModelProviderCatalogReader } from "../llm/model-capability";

/** 只读访问设置中的模型记录，过滤非对象项。 */
export function read_config_model_records(config: JsonRecord): readonly Readonly<JsonRecord>[] {
  const raw_models = config["models"];
  if (!Array.isArray(raw_models)) {
    return [];
  }
  return raw_models.filter(is_json_record);
}

/**
 * 按模型用途解析配置；可跟随用途未指定或失效时跟随主控模型，主控失效时回退首项。
 */
export function resolve_model_for_usage(
  config: JsonRecord,
  usage: ModelSelectionTarget,
  providers: ModelProviderCatalogReader,
): ModelConfig | null {
  const models = read_config_model_records(config);
  const selection = normalize_model_selection(config["model_selection"]);
  const find_model = (id: string | null) =>
    id !== null && id !== "" ? models.find((model) => String(model["id"] ?? "") === id) : undefined;
  const selected_model =
    usage === "agent"
      ? find_model(selection.agent)
      : (find_model(selection[usage]) ?? find_model(selection.agent));
  const model = selected_model ?? models[0];
  return model === undefined
    ? null
    : normalize_model_config(model, "", providers.resolve(model["provider"]));
}
