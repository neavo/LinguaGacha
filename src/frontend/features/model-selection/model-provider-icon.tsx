import type { ModelSelectionTarget, ProviderIconSnapshot } from "@domain/model";
import { Bot, Minus, Network } from "lucide-react";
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

/** 与服务商徽章同规格（20px 圆框 + 14px 内图）的用途空态图标：搜索显示未设置，其余显示跟随主控。 */
export function ModelUsageEmptyIcon(props: { usage: ModelSelectionTarget }): JSX.Element {
  return (
    <span className="model-provider-icon model-provider-icon--empty" aria-hidden="true">
      {props.usage === "agent_search" ? <Minus /> : <Network />}
    </span>
  );
}
