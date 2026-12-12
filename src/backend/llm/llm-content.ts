import { is_json_record } from "../../domain/json";
import {
  is_google_protocol,
  type ModelProtocol,
  type ModelRequestPolicy,
} from "../../domain/model";
import type { LLMContent, LLMMessage } from "./llm-types";

/** 协议格式名与 MIME 子类型不同。其余扩展交给服务端校验。 */
const AUDIO_FORMATS: Readonly<Record<string, string>> = Object.freeze({
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a", // https://docs.volcengine.com/docs/ark/chat-api
});

/** Pi 的消息类型只支持文字和图片。`onPayload` 在 SDK 编码后补齐音视频。 */
export function apply_message_content(
  payload: unknown,
  format: ModelProtocol,
  messages: LLMMessage[],
  policy?: ModelRequestPolicy,
): unknown {
  if (!messages.some((message) => Array.isArray(message.content))) return payload;
  if (!is_json_record(payload)) throw new Error("Invalid model payload.");
  const users = messages
    .filter((message) => message.role === "user")
    .map((message) => ({
      role: "user",
      content: (typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content
      ).map((part) => encode_content(part, format, policy)),
    }));
  if (is_google_protocol(format)) {
    const system = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content.trim())
      .filter(Boolean)
      .join("\n\n");
    return {
      ...payload,
      contents: [
        ...(system ? [{ role: "user", parts: [{ text: system }] }] : []),
        ...users.map((message) => ({ role: message.role, parts: message.content })),
      ],
    };
  }
  const field = format === "openai-responses" ? "input" : "messages";
  const original = payload[field];
  if (!Array.isArray(original)) throw new Error(`Invalid model payload: ${field}.`);
  // 保留 SDK 生成的指令消息，只替换本次 OneShot 的用户消息。
  return {
    ...payload,
    [field]: [
      ...original.filter(
        (message) =>
          is_json_record(message) &&
          (message["role"] === "system" || message["role"] === "developer"),
      ),
      ...users,
    ],
  };
}

/** 媒体扩展按协议形状发送，是否支持交给服务端，不按模型目录预判。 */
function encode_content(
  part: LLMContent,
  format: ModelProtocol,
  policy?: ModelRequestPolicy,
): Record<string, unknown> {
  if (part.type === "text")
    return is_google_protocol(format)
      ? { text: part.text }
      : {
          type: format === "openai-responses" ? "input_text" : "text",
          text: part.text,
        };
  if (is_google_protocol(format))
    return { inlineData: { mimeType: part.mime_type, data: part.data } };
  // Messages 的媒体扩展沿用 `source` 结构。是否支持由服务端决定。
  if (format === "anthropic-messages")
    return {
      type: part.type,
      source: { type: "base64", media_type: part.mime_type, data: part.data },
    };
  if (part.type === "audio") {
    const audio_format = AUDIO_FORMATS[part.mime_type] ?? part.mime_type.slice("audio/".length);
    if (format !== "openai-responses")
      return { type: "input_audio", input_audio: { data: part.data, format: audio_format } };
    const url = `data:${part.mime_type};base64,${part.data}`;
    // OpenAI Responses 标准使用 `audio_url`，仅特例供应商覆写为 `data_uri`。
    return policy?.responses_audio_format === "data_uri"
      ? { type: "input_audio", data: url, format: audio_format }
      : { type: "input_audio", audio_url: url };
  }
  const url = `data:${part.mime_type};base64,${part.data}`;
  if (format === "openai-responses")
    return part.type === "image"
      ? { type: "input_image", image_url: url }
      : { type: "input_video", video_url: url };
  // video_url 为火山与 CPA 接受的 Chat Completions 扩展，不推断其他接入点的支持范围。
  const field = part.type === "image" ? "image_url" : "video_url";
  return { type: field, [field]: { url } };
}
