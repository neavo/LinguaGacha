import type { ProviderIconSnapshot } from "@domain/model";
import { Bot } from "lucide-react";
import type { JSX } from "react";

/** 单色标识跟随主题前景色，彩色标识保留品牌配色。 */
export function ModelProviderIcon({ icon }: { icon: ProviderIconSnapshot | null }): JSX.Element {
  return (
    <span className="model-page__provider-icon" aria-hidden="true">
      {icon === null ? (
        <Bot className="size-3.5" />
      ) : icon.monochrome ? (
        <span
          className="model-page__provider-mask"
          style={{ maskImage: `url("${icon.data_url}")` }}
        />
      ) : (
        <img src={icon.data_url} alt="" />
      )}
    </span>
  );
}
