import type { ProviderIconSnapshot } from "@domain/model";
import { Bot } from "lucide-react";
import type { JSX } from "react";
import "./model-provider-icon.css";

/** 服务商图标缺失时使用通用模型标识，单色图标跟随当前文字颜色。 */
export function ModelProviderIcon(props: { icon: ProviderIconSnapshot | null }): JSX.Element {
  return (
    <span className="model-provider-icon" aria-hidden="true">
      {props.icon === null ? (
        <Bot />
      ) : props.icon.monochrome ? (
        <span
          className="model-provider-icon__mask"
          style={{ maskImage: `url("${props.icon.data_url}")` }}
        />
      ) : (
        <img src={props.icon.data_url} alt="" />
      )}
    </span>
  );
}
