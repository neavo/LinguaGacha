import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentMessageInput } from "../../shared/agent";
import { AGENT_IMAGE_MAX_COUNT } from "../../shared/agent-image";
import { read_agent_image_paths } from "../../shared/agent-reference";
import { AppError } from "../../shared/error";
import type { AgentImageService } from "./agent-image-service";
import type { AgentUploadStore } from "./workspace/uploads";

/** 发送给模型的已准备消息：正文原值加按序编码的图片列表。 */
export type PreparedAgentMessage = { text: string; images: ImageContent[] };

/** 模型按正文中图片引用首次出现的顺序接收图片。 */
export async function prepare_agent_message(
  message: AgentMessageInput,
  uploads: Pick<AgentUploadStore, "find_by_path" | "read_image">,
  image_service: Pick<AgentImageService, "prepare">,
  signal?: AbortSignal,
): Promise<PreparedAgentMessage> {
  const paths = read_agent_image_paths(message.text); // 去重并保留首次出现顺序
  if (paths.size > AGENT_IMAGE_MAX_COUNT)
    throw new AppError("request.validation_failed", {
      public_details: { reason: "too_many_images" },
    });
  // 读取字节前先确认全部引用均指向当前会话的有效图片。
  const files = Array.from(paths, (path) => {
    const file = uploads.find_by_path(path);
    if (file === undefined || file.imageMimeType === null) throw new AppError("file.not_found");
    return file;
  });
  const images: ImageContent[] = [];
  for (const file of files) {
    const image = await image_service.prepare(uploads.read_image(file.uploadId), signal);
    images.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return { text: message.text, images };
}
