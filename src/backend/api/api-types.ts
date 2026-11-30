import type { ApiErrorEnvelope, ApiSuccessEnvelope } from "../../shared/error";

export interface ApiGatewayStartResult {
  baseUrl: string;
}

export function ok<Data>(data: Data): ApiSuccessEnvelope<Data> {
  return { ok: true, data };
}

export function api_error(args: ApiErrorEnvelope["error"]): ApiErrorEnvelope {
  return { ok: false, error: args };
}
