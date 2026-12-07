import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { useContext, useEffect, useState, type JSX, type ReactNode } from "react";
import type { AgentSkillSnapshot } from "@shared/agent";
import type { AgentReference } from "@shared/agent-reference";
import { useI18n } from "@frontend/app/locale/locale-context";
import { useAgentApi } from "@frontend/app/session/agent/agent-chat-context";
import { Spinner } from "@frontend/widgets/spinner";
import { TooltipContent } from "@frontend/widgets/tooltip";
import { AgentFileContext } from "./agent-file-context";
import { describe_agent_reference_tooltip } from "./agent-reference-display";
import { resolve_agent_reference_image_path } from "./use-agent-file-action";

const REFERENCE_TOOLTIP_SIDE_OFFSET = 8; // 与通用 TooltipContent 保持相同的锚点间距。
const REFERENCE_TOOLTIP_POSITIONER_CLASS =
  "isolate max-w-(--available-width) z-(--ui-layer-tooltip) pointer-events-none [-webkit-app-region:no-drag]";

type ImagePreviewState =
  | { status: "loading" }
  | { status: "ready"; url: string }
  | { status: "error" };

/** 供时间线图片引用与候选菜单图片项共用的悬停内容；无活跃会话时退回纯文本提示。 */
export function AgentImageTooltipContent({
  path,
  caption,
  description = "",
}: {
  path: string;
  caption: string;
  description?: string | undefined;
}): JSX.Element {
  const file_context = useContext(AgentFileContext);
  if (!file_context?.chat_id) {
    return (
      <TooltipContent className={description === "" ? "agent-mention-token__tooltip" : undefined}>
        {render_text_fallback(caption, description)}
      </TooltipContent>
    );
  }
  return (
    <AgentReferenceTooltipLayer>
      <AgentImageTooltipPopup
        key={`${file_context.chat_id}:${path}`}
        image_path={path}
        chat_id={file_context.chat_id}
        caption={caption}
        description={description}
      />
    </AgentReferenceTooltipLayer>
  );
}

/** 编辑器内所有引用块共用的单实例受控悬停浮层，按命中节点定位。 */
export function AgentReferenceFloatingTooltip({
  hovered,
  skills,
}: {
  hovered: { node: HTMLElement; reference: AgentReference } | null;
  skills: readonly AgentSkillSnapshot[];
}): JSX.Element {
  const { locale } = useI18n();
  const file_context = useContext(AgentFileContext);
  const text =
    hovered === null ? "" : describe_agent_reference_tooltip(hovered.reference, skills, locale);
  const image_path =
    hovered === null ? null : resolve_agent_reference_image_path(hovered.reference);

  return (
    <TooltipPrimitive.Root open={hovered !== null} disableHoverablePopup>
      {hovered === null ? null : (
        <AgentReferenceTooltipLayer anchor={hovered.node}>
          {image_path !== null && file_context?.chat_id ? (
            <AgentImageTooltipPopup
              key={`${file_context.chat_id}:${image_path}`}
              image_path={image_path}
              chat_id={file_context.chat_id}
              caption={text}
            />
          ) : (
            <TooltipPrimitive.Popup role="tooltip" className="agent-reference-tooltip--text">
              {text}
            </TooltipPrimitive.Popup>
          )}
        </AgentReferenceTooltipLayer>
      )}
    </TooltipPrimitive.Root>
  );
}

/** 统一承载引用悬停浮层的 Portal 与定位配置，避免各入口重复声明层级与偏移。 */
function AgentReferenceTooltipLayer({
  anchor,
  children,
}: {
  anchor?: HTMLElement | undefined;
  children: ReactNode;
}): JSX.Element {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        anchor={anchor}
        side="top"
        sideOffset={REFERENCE_TOOLTIP_SIDE_OFFSET}
        align="center"
        collisionPadding={8}
        className={REFERENCE_TOOLTIP_POSITIONER_CLASS}
      >
        {children}
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

/** 图片缩略图浮层本体：仅在浮层挂载时按需读取，关闭即释放 ObjectURL，失败静默降级为纯文本。 */
function AgentImageTooltipPopup({
  image_path,
  chat_id,
  caption,
  description = "",
}: {
  image_path: string;
  chat_id: string;
  caption: string;
  description?: string | undefined;
}): JSX.Element {
  const { blob: api_blob } = useAgentApi();
  const [state, set_state] = useState<ImagePreviewState>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    let object_url: string | null = null; // 随浮层关闭立即释放，避免原图长期常驻内存。
    const query = new URLSearchParams({ path: image_path, chatId: chat_id });
    void api_blob(`/api/agent/workspace/image?${query}`, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        object_url = URL.createObjectURL(blob);
        set_state({ status: "ready", url: object_url });
      })
      .catch(() => {
        if (!controller.signal.aborted) set_state({ status: "error" });
      });
    return () => {
      controller.abort();
      if (object_url !== null) URL.revokeObjectURL(object_url);
    };
  }, [api_blob, chat_id, image_path]);

  if (state.status === "error") {
    return (
      <TooltipPrimitive.Popup role="tooltip" className="agent-reference-tooltip--text">
        {render_text_fallback(caption, description)}
      </TooltipPrimitive.Popup>
    );
  }

  return (
    <TooltipPrimitive.Popup
      role="tooltip"
      className="agent-reference-tooltip--image"
      aria-busy={state.status === "loading" || undefined}
    >
      <div className="agent-reference-tooltip__frame">
        {state.status === "loading" ? (
          <Spinner />
        ) : (
          <img
            className="agent-reference-tooltip__image"
            src={state.url}
            alt={caption}
            decoding="async"
            onError={() => set_state({ status: "error" })}
          />
        )}
      </div>
      <p className="agent-reference-tooltip__caption">{caption}</p>
      {description !== "" && <p className="agent-reference-tooltip__meta">{description}</p>}
    </TooltipPrimitive.Popup>
  );
}

/** 图片不可用时保留原有纯文本提示结构，候选菜单额外保留文件摘要。 */
function render_text_fallback(caption: string, description: string): ReactNode {
  if (description === "") return caption;
  return (
    <div className="agent-mention-menu__tooltip">
      <strong>{caption}</strong>
      <p>{description}</p>
    </div>
  );
}
