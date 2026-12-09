import { useAgentApi } from "@frontend/app/session/agent/agent-chat-context";
import { push_error_toast } from "@frontend/app/feedback/desktop-toast";
import { AppContentState } from "@frontend/widgets/app-content-state";
import type { AgentDocument } from "@shared/agent-workspace-file";
import { AppEditor } from "@frontend/widgets/app-editor/app-editor";
import type { AppViewerRange } from "@frontend/widgets/app-editor/app-editor-code-mirror";
import { MediaViewport } from "@frontend/features/media-preview/media-viewport";
import { useI18n } from "@frontend/app/locale/locale-context";
import { AgentFileContext } from "./agent-file-context";
import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from "react";
import { AgentMarkdown } from "./lazy-agent-markdown";
import { format_agent_json_preview } from "./agent-json-preview";
import type { OpenAgentPreview } from "./use-agent-previews";

type AgentPreviewContent = { activation: number } & (
  | { kind: "markdown"; text: string }
  | { kind: "image"; url: string; mime: string }
  | { kind: "code"; text: string; ranges: readonly AppViewerRange[] }
);

/** 按会话和打开意图读取文件，内容视图负责各自的阅读交互。 */
export function AgentPreviewPage({
  document,
  active,
  initial_scroll_top = 0,
  on_scroll_change,
}: {
  document: OpenAgentPreview;
  active: boolean;
  initial_scroll_top?: number;
  on_scroll_change?: (top: number) => void;
}): JSX.Element {
  const { post: api_fetch, blob: api_blob } = useAgentApi();
  const { t } = useI18n();
  const chat_id = useContext(AgentFileContext)?.chat_id;
  // 内容与读取意图一起发布，旧正文不能消费新锚点，图片 MIME 与 URL 保持同批次。
  const [content, set_content] = useState<AgentPreviewContent | null>(null);
  // 按请求身份绑定失败态，切换文档或重新激活时自动复位错误态。
  const request_key = `${chat_id ?? ""}\0${document.path}\0${document.preview}\0${String(document.activation)}`;
  const [failed_key, set_failed_key] = useState<string | null>(null);
  const failed = failed_key === request_key;
  // 在途请求的反馈使用当前界面语言，不因语言切换重启读取。
  const notify_read_failed = useEffectEvent((error: unknown) => {
    push_error_toast(t("app.feedback.read_failed"), error);
  });
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    void (async () => {
      if (document.preview === "image") {
        const query = new URLSearchParams({ path: document.path, chatId: chat_id ?? "" });
        const blob = await api_blob(`/api/agent/workspace/image?${query}`, controller.signal);
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        set_content({ kind: "image", url, mime: blob.type, activation: document.activation });
      } else {
        const result = await api_fetch<AgentDocument>(
          "/api/agent/workspace/document",
          { path: document.path, chatId: chat_id },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        // 读取和格式化共用失败入口，全部成功后再发布当前打开意图的内容。
        set_content({
          ...(document.preview === "json" || document.preview === "jsonl"
            ? {
                kind: "code" as const,
                ...format_agent_json_preview(result.content, document.preview),
              }
            : { kind: "markdown" as const, text: result.content }),
          activation: document.activation,
        });
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        set_content(null);
        set_failed_key(request_key);
        notify_read_failed(error);
      }
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [
    api_fetch,
    api_blob,
    document.path,
    document.preview,
    document.activation,
    chat_id,
    request_key,
  ]);
  if (failed) return <AppContentState status="error" />;
  if (content === null)
    return (
      <div data-content-loading className="agent-document" aria-busy="true">
        {document.name}
      </div>
    );
  if (content.kind === "image")
    return (
      <MediaViewport
        label={document.name}
        mode="image"
        image={{ url: content.url, mime: content.mime }}
      />
    );
  if (content.kind === "code")
    return (
      <div className="agent-code-document">
        <AppEditor
          variant="viewer"
          value={content.text}
          ranges={content.ranges}
          aria_label={document.name}
          active={active}
          initial_scroll_top={initial_scroll_top}
          on_scroll={(top) => {
            on_scroll_change?.(top);
          }}
        />
      </div>
    );
  return (
    <AgentMarkdownPreview
      document={document}
      active={active}
      initial_scroll_top={initial_scroll_top}
      on_scroll_change={on_scroll_change}
      text={content.text}
      activation={content.activation}
    />
  );
}

/** Markdown 独占锚点语义，已加载正文的版本决定何时可消费定位意图。 */
function AgentMarkdownPreview({
  document,
  active,
  initial_scroll_top,
  on_scroll_change,
  text,
  activation,
}: {
  document: OpenAgentPreview;
  active: boolean;
  initial_scroll_top: number;
  on_scroll_change?: ((top: number) => void) | undefined;
  text: string;
  activation: number;
}): JSX.Element {
  const viewport = useRef<HTMLDivElement>(null);
  const saved_scroll_top = useRef(initial_scroll_top); // 保活切换回前台时恢复本实例的阅读位置。
  const applied_activation = useRef(-1); // 普通切回保持阅读位置，同一打开意图只定位一次。
  useLayoutEffect(() => {
    if (!active || !viewport.current || activation !== document.activation) return;
    viewport.current.scrollTop = saved_scroll_top.current;
    if (document.anchor !== null && applied_activation.current !== document.activation) {
      applied_activation.current = document.activation;
      let anchor: string;
      try {
        anchor = decodeURIComponent(document.anchor);
      } catch {
        return; // 无法解码的标题片段没有可定位目标，正文仍可阅读。
      }
      const target = [...viewport.current.querySelectorAll<HTMLElement>("[id]")].find(
        (node) => node.id === anchor,
      );
      target?.scrollIntoView({ block: "start" });
    }
  }, [active, document.activation, document.anchor, activation, text]);
  return (
    <div
      ref={viewport}
      className="agent-document"
      onScroll={(event) => {
        if (!active) return;
        const top = event.currentTarget.scrollTop;
        saved_scroll_top.current = top;
        on_scroll_change?.(top);
      }}
    >
      <div className="agent-document__body">
        <AgentMarkdown text={text} streaming={false} document_path={document.path} />
      </div>
    </div>
  );
}
