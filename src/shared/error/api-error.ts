import {
  APP_ERROR_DEFINITIONS,
  type AppError,
  type AppErrorCode,
  type AppErrorDefinition,
  type AppErrorPublicDetails,
} from "./app-error";
import type { JsonSnapshot } from "../../domain/json";

export interface ApiErrorPayload {
  code: AppErrorCode;
  message: string;
  details?: AppErrorPublicDetails;
}

export type ApiErrorEnvelope = {
  ok: false;
  error: ApiErrorPayload;
};

export type ApiSuccessEnvelope<Data = JsonSnapshot> = {
  ok: true;
  data: Data;
};

/** 同版本后端和 renderer 共用的 JSON 响应壳。 */
export type ApiEnvelope<Data = JsonSnapshot> = ApiSuccessEnvelope<Data> | ApiErrorEnvelope;

/**
 * API 传递错误码与具体原因，诊断上下文和 cause 链进入日志。
 */
export function to_api_error_payload(error: AppError): ApiErrorPayload {
  return {
    code: error.code,
    message: error.message,
    ...(Object.keys(error.public_details).length > 0 ? { details: error.public_details } : {}),
  };
}

// Hono 响应层只消费这里返回的公开 HTTP 状态，业务层不直接判断 code。
export function resolve_app_error_http_status(error: AppError): AppErrorDefinition["status"] {
  return APP_ERROR_DEFINITIONS[error.code].status;
}
