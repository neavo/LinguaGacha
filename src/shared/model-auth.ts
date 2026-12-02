import type { ModelPageSnapshot } from "./model-page";
import type { ApiErrorPayload } from "./error";

/** 最近一次授权的结果留在运行态，重连快照也能结束对应模态窗。 */
export type ChatGPTLoginSnapshot = Readonly<
  | { id: string; status: "pending" | "succeeded" | "cancelled" }
  | { id: string; status: "failed"; error: Readonly<ApiErrorPayload> }
>;

/** 模型管理的两态连接快照，修订用于裁决 HTTP 与 SSE 的顺序。 */
export type ChatGPTAuthSnapshot = Readonly<{
  instance_id: string;
  revision: number;
  connected: boolean;
  email: string | null;
  login: ChatGPTLoginSnapshot | null;
}>;

export type ChatGPTLoginResponse = Readonly<{
  id: string;
  url: string;
  snapshot: ChatGPTAuthSnapshot;
}>;

export const MODEL_AUTH_CHANGED_EVENT_TOPIC = "model.auth_changed";

export type ChatGPTLogoutResponse = Readonly<{
  snapshot: ChatGPTAuthSnapshot;
  models: ModelPageSnapshot;
}>;

export const ANTIGRAVITY_AUTH_CHANGED_EVENT_TOPIC = "model.antigravity_changed";
/** 后端检测和真实请求共享连接状态，revision 随可见状态变化递增。 */
export type AntigravityAuthSnapshot = Readonly<{
  instance_id: string;
  revision: number;
  status: "unknown" | "checking" | "missing" | "disconnected" | "connected";
  version: string | null;
  tier: string | null;
}>;
