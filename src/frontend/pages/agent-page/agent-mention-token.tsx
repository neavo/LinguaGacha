import { Fragment, useRef, useState, type JSX } from "react";
import { Icon } from "lucide-react";
import type { AgentSkillSnapshot } from "@shared/agent";
import type { AgentReference } from "@shared/agent-reference";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/widgets/tooltip";
import { AppContextMenuItem } from "@frontend/widgets/app-context-menu";
import {
  agent_reference_icons,
  describe_agent_reference_tooltip,
  format_agent_reference_parts,
} from "./agent-reference-display";
import { resolve_agent_reference_image_path } from "./use-agent-file-action";
import { useAgentReferenceAction } from "./use-agent-reference-action";
import { AgentLinkMenu } from "./agent-link-menu";
import { AgentReferenceAnnotationPopover } from "./agent-response-annotation";
import { AgentImageTooltipContent } from "./agent-reference-tooltip";

/** 渲染引用块的图标与语法壳内容，供时间线消息与空态建议徽章共用。 */
export function AgentReferenceLabel({
  reference,
  label,
}: {
  reference: AgentReference;
  label: string;
}): JSX.Element {
  return (
    <>
      <Icon iconNode={agent_reference_icons[reference.kind]} aria-hidden="true" />
      {format_agent_reference_parts(reference, label).map((part, index) =>
        part.value ? (
          <span key={index} className="agent-mention-token__value">
            {part.text}
          </span>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

/** 已发送消息中的只读引用块，只提供查看、打开和复制操作。 */
export function AgentMentionToken({
  reference,
  label,
  skills,
}: {
  reference: AgentReference;
  label: string;
  skills: readonly AgentSkillSnapshot[];
}): JSX.Element {
  const { t, locale } = useI18n();
  const ref = useRef<HTMLElement | null>(null); // 作为批注只读浮层的定位锚点与关闭后焦点归宿
  const [annotation_open, set_annotation_open] = useState(false);
  const action = useAgentReferenceAction();
  const menu = action.build_menu(reference, () => set_annotation_open(true));
  const active = menu.run_primary !== undefined; // 缺少可用主操作时退化为不可点击的只读胶囊
  const tooltip_text = describe_agent_reference_tooltip(reference, skills, locale);
  const image_path = resolve_agent_reference_image_path(reference);
  return (
    <>
      <Tooltip disabled={annotation_open} disableHoverablePopup>
        <AgentLinkMenu
          trigger={{
            ref: (node) => {
              ref.current = node;
            },
            render: active ? (
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="agent-mention-token agent-mention-token--interactive"
                  />
                }
              />
            ) : (
              <TooltipTrigger render={<span className="agent-mention-token" />} />
            ),
            onClick: menu.run_primary,
            children: <AgentReferenceLabel reference={reference} label={label} />,
          }}
        >
          {menu.items.map(({ label, run }) => (
            <AppContextMenuItem key={label} onClick={run}>
              {t(label)}
            </AppContextMenuItem>
          ))}
        </AgentLinkMenu>
        {image_path !== null ? (
          <AgentImageTooltipContent path={image_path} caption={tooltip_text} />
        ) : (
          <TooltipContent className="agent-mention-token__tooltip">{tooltip_text}</TooltipContent>
        )}
      </Tooltip>
      {annotation_open && reference.kind === "annotation" && ref.current !== null && (
        <AgentReferenceAnnotationPopover
          anchor={ref.current}
          annotation={reference}
          on_close={() => set_annotation_open(false)}
        />
      )}
    </>
  );
}
