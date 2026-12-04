import { useContext } from "react";
import { AppNavigationContext } from "@frontend/app/navigation/navigation-context";
import type { LocaleKey } from "@frontend/app/locale/locale-context";
import type { AgentReference } from "@shared/agent-reference";
import {
  resolve_agent_reference_file,
  useAgentCopyText,
  useAgentFileAction,
} from "./use-agent-file-action";

type ReferenceAction = { label: LocaleKey; run: () => void };

/** 统一分发六类引用块的左键主动作与右键菜单项，编辑器和时间线共用。 */
export function useAgentReferenceAction() {
  const navigation = useContext(AppNavigationContext);
  const file_action = useAgentFileAction();
  const copy = useAgentCopyText();

  /** 按引用类型生成专属主动作列表，首项即左键点击动作。 */
  function primary(reference: AgentReference, open_annotation: () => void): ReferenceAction[] {
    const open = "agent_page.document.open";
    switch (reference.kind) {
      case "skill":
        return navigation === null
          ? []
          : [{ label: open, run: () => navigation.navigate_to_skill(reference.name) }];
      case "workspace":
        return navigation === null
          ? []
          : [{ label: open, run: () => navigation.navigate_to_file(reference.path) }];
      case "annotation":
        return [{ label: open, run: open_annotation }];
      default: {
        const target = resolve_agent_reference_file(reference);
        return target === null || !file_action.can_open(target)
          ? []
          : file_action.menu_items(target);
      }
    }
  }

  /** 构建引用块的右键菜单项与默认主动作，统一使用打开与复制链接文案。 */
  function build_menu(reference: AgentReference, open_annotation: () => void) {
    const text =
      reference.kind === "skill"
        ? reference.name
        : reference.kind === "annotation"
          ? reference.selectedText
          : reference.path;
    const open_items = primary(reference, open_annotation);
    return {
      run_primary: open_items[0]?.run,
      items: [
        ...open_items,
        { label: "agent_page.link.copy" as const, run: () => void copy(text) },
      ],
    };
  }

  return {
    /** 触发引用块的左键默认动作，无可用动作时返回 false。 */
    run_primary: (reference: AgentReference, open_annotation: () => void): boolean => {
      const action = primary(reference, open_annotation)[0];
      if (action === undefined) return false;
      action.run();
      return true;
    },
    build_menu,
  };
}
