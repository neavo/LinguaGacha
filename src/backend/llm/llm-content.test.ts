import { describe, expect, it } from "vitest";
import { apply_message_content } from "./llm-content";
import type { LLMMessage } from "./llm-types";

describe("媒体消息编码", () => {
  it("四协议保留混合媒体顺序与系统指令，OpenAI 系列将 MP4 音频编码为 m4a", () => {
    const messages: LLMMessage[] = [
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "text", text: "before" },
          { type: "audio", mime_type: "audio/mpeg", data: "YWJj" },
          { type: "video", mime_type: "video/mp4", data: "ZGVm" },
          { type: "image", mime_type: "image/png", data: "Z2hp" },
          { type: "text", text: "after" },
        ],
      },
      { role: "user", content: "last" },
    ];

    const expected_parts = {
      "anthropic-messages": [
        { type: "text", text: "before" },
        { type: "audio", source: { type: "base64", media_type: "audio/mpeg", data: "YWJj" } },
        { type: "video", source: { type: "base64", media_type: "video/mp4", data: "ZGVm" } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "Z2hp" } },
        { type: "text", text: "after" },
      ],
      "openai-responses": [
        { type: "input_text", text: "before" },
        { type: "input_audio", input_audio: { data: "YWJj", format: "mp3" } },
        { type: "input_video", video_url: "data:video/mp4;base64,ZGVm" },
        { type: "input_image", image_url: "data:image/png;base64,Z2hp" },
        { type: "input_text", text: "after" },
      ],
      "openai-completions": [
        { type: "text", text: "before" },
        { type: "input_audio", input_audio: { data: "YWJj", format: "mp3" } },
        { type: "video_url", video_url: { url: "data:video/mp4;base64,ZGVm" } },
        { type: "image_url", image_url: { url: "data:image/png;base64,Z2hp" } },
        { type: "text", text: "after" },
      ],
    } as const;

    const google = apply_message_content({}, "google-generative-ai", messages) as Record<
      string,
      unknown
    >;
    expect(google["contents"]).toEqual([
      { role: "user", parts: [{ text: "sys" }] },
      {
        role: "user",
        parts: [
          { text: "before" },
          { inlineData: { mimeType: "audio/mpeg", data: "YWJj" } },
          { inlineData: { mimeType: "video/mp4", data: "ZGVm" } },
          { inlineData: { mimeType: "image/png", data: "Z2hp" } },
          { text: "after" },
        ],
      },
      { role: "user", parts: [{ text: "last" }] },
    ]);

    for (const protocol of [
      "openai-completions",
      "openai-responses",
      "anthropic-messages",
    ] as const) {
      const system = {
        role: protocol === "openai-responses" ? "developer" : "system",
        content: "sys",
      };
      const out = apply_message_content(
        { input: [system], messages: [system], system: [{ type: "text", text: "sys" }] },
        protocol,
        messages,
      ) as Record<string, unknown>;
      const list = out[protocol === "openai-responses" ? "input" : "messages"] as Array<{
        role: string;
        content: unknown;
      }>;
      expect(list.filter((m) => m.role === "user")[0]?.content).toEqual(expected_parts[protocol]);
      if (protocol === "anthropic-messages")
        expect(out["system"]).toEqual([{ type: "text", text: "sys" }]);
      else expect(list[0]).toEqual(system);
    }

    for (const protocol of ["openai-completions", "openai-responses"] as const) {
      const field = protocol === "openai-responses" ? "input" : "messages";
      expect(
        apply_message_content({ [field]: [] }, protocol, [
          { role: "user", content: [{ type: "audio", mime_type: "audio/mp4", data: "YWJj" }] },
        ]),
      ).toEqual({
        [field]: [
          {
            role: "user",
            content: [{ type: "input_audio", input_audio: { data: "YWJj", format: "m4a" } }],
          },
        ],
      });
    }
  });
});
