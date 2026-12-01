import type { ModelProviderId } from "@domain/model";
import { Bot } from "lucide-react";
import type { JSX } from "react";

type ProviderIcon = { file: string; monochrome?: true };
const icons: Record<ModelProviderId, ProviderIcon | null> = {
  chatgpt: { file: "codex.svg" },
  antigravity: { file: "antigravity.svg" },
  openai: { file: "openai.svg", monochrome: true },
  google: { file: "google.svg" },
  "google-vertex": { file: "vertexai.svg" },
  anthropic: { file: "anthropic.svg", monochrome: true },
  xai: { file: "xai.svg", monochrome: true },
  xiaomi: { file: "xiaomimimo.svg", monochrome: true },
  mistral: { file: "mistral.svg" },
  "minimax-cn": { file: "minimax.svg" },
  deepseek: { file: "deepseek.svg" },
  openrouter: { file: "openrouter.svg", monochrome: true },
  opencode: { file: "opencode.svg", monochrome: true },
  "opencode-go": { file: "opencode.svg", monochrome: true },
  zhipu: { file: "zhipu.svg" },
  aliyun: { file: "alibabacloud.svg" },
  "moonshotai-cn": { file: "moonshot.svg", monochrome: true },
  volcengine: { file: "volcengine.svg" },
  stepfun: { file: "stepfun.svg" },
  sakura: null,
  custom: null,
};

/** 单色标识跟随主题前景色，彩色标识保留品牌配色。 */
export function ModelProviderIcon({ provider }: { provider: ModelProviderId }): JSX.Element {
  const icon = icons[provider];
  const src = icon ? `./provider-icons/${icon.file}` : undefined;
  return (
    <span className="model-page__provider-icon" aria-hidden="true">
      {icon === null ? (
        <Bot className="size-3.5" />
      ) : icon.monochrome ? (
        <span className="model-page__provider-mask" style={{ maskImage: `url("${src}")` }} />
      ) : (
        <img src={src} alt="" />
      )}
    </span>
  );
}
