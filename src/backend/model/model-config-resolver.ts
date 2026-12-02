import type { ModelProviderCatalogReader } from "./model-provider-catalog";
import { is_json_record, type JsonRecord } from "../../domain/json";
import { Model, normalize_model_selection, type ModelUsage } from "../../domain/model";

/** 只读访问设置中的模型记录，过滤非对象项。 */
export function read_config_model_records(config: JsonRecord): readonly Readonly<JsonRecord>[] {
  const raw_models = config["models"];
  if (!Array.isArray(raw_models)) {
    return [];
  }
  return raw_models.filter(is_json_record);
}

/**
 * 按执行用途解析模型；失效选择统一回退当前排序后的首项
 */
export function resolve_model_for_usage(
  config: JsonRecord,
  usage: ModelUsage,
  providers?: ModelProviderCatalogReader,
): Model | null {
  const models = read_config_model_records(config);
  const selected_config_id = normalize_model_selection(config["model_selection"])[usage];
  const selected_model = models.find(
    (model) => selected_config_id !== "" && String(model["id"] ?? "") === selected_config_id,
  );
  const model = selected_model ?? models[0];
  return model === undefined
    ? null
    : Model.from_json(model, "", providers?.resolve(model["provider"]));
}
