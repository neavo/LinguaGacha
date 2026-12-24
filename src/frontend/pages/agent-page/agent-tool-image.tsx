import { useAgentApi } from "@frontend/app/session/agent/agent-chat-context";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { useI18n } from "@frontend/app/locale/locale-context";
import { MediaViewport } from "@frontend/features/media-preview/media-viewport";
import type { MediaImage } from "@frontend/features/media-preview/media-geometry";
import { AppContentState } from "@frontend/widgets/app-content-state";
import { type JSX, useEffect, useEffectEvent, useState } from "react";

/** 每次挂载只读取一张图片；身份切换由详情弹窗的 key 和图片标签负责。 */
export function AgentToolImage(props: {
  chat_id: string;
  entry_id: string;
  index: number;
  label: string;
  subagent_id?: string | undefined;
}): JSX.Element {
  const { blob: api_blob } = useAgentApi();
  const { t } = useI18n();
  const [image, set_image] = useState<MediaImage | "loading" | "error">("loading");
  // 在途请求反馈使用当前界面语言，不因语言切换重启图片读取。
  const notify_read_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.read_failed"), error);
  });

  useEffect(() => {
    const controller = new AbortController();
    let object_url: string | null = null; // 当前挂载独占 URL，退出时释放。
    const query = new URLSearchParams({
      chatId: props.chat_id,
      entryId: props.entry_id,
      index: String(props.index),
      ...(props.subagent_id === undefined ? {} : { subagentId: props.subagent_id }),
    });
    void api_blob(`/api/agent/tool-image?${query}`, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        object_url = URL.createObjectURL(blob);
        set_image({ url: object_url, mime: blob.type });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        set_image("error");
        notify_read_failed(error);
      });
    return () => {
      controller.abort();
      if (object_url !== null) URL.revokeObjectURL(object_url);
    };
  }, [api_blob, props.chat_id, props.entry_id, props.index, props.subagent_id]);

  /** HTTP 成功仍可能解码失败，内容区与读取失败使用同一恢复路径。 */
  const handle_image_error = (): void => {
    set_image("error");
    push_error_toast(t("app.feedback.read_failed"), t("app.feedback.content_unavailable"));
  };

  return (
    <div className="agent-tool-image" aria-busy={image === "loading"}>
      {typeof image === "string" ? (
        <AppContentState status={image} />
      ) : (
        <MediaViewport
          label={props.label}
          mode="image"
          image={image}
          on_error={handle_image_error}
        />
      )}
    </div>
  );
}
