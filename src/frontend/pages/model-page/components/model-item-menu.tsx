import { useAntigravityAuthSnapshot } from "@frontend/app/state/model-auth-store";
import type { JSX } from "react";
import { BrushCleaning, Copy, SlidersHorizontal, Terminal, Trash2 } from "lucide-react";

import { useI18n } from "@frontend/app/locale/locale-context";
import type { ProviderEntrySnapshot } from "@shared/model-page";
import { ChatGPTAccountMenu } from "./chatgpt-account-menu";
import {
  AppDropdownMenuContent,
  AppDropdownMenuGroup,
  AppDropdownMenuItem,
  AppDropdownMenuSeparator,
} from "@frontend/widgets/app-dropdown-menu";

type ProviderItemMenuProps = {
  provider: ProviderEntrySnapshot;
  readonly: boolean;
  auth_disabled: boolean;
  on_open_settings: () => void;
  on_copy: () => void;
  on_reset: () => void;
  on_delete: () => void;
  on_logout: () => void;
  on_configure: () => void;
  on_login: () => void;
};

/** 菜单拥有操作可见性；运行忙碌时仍允许查看只读设置。 */
export function ProviderItemMenu(props: ProviderItemMenuProps): JSX.Element {
  const { t } = useI18n();
  const { auth } = props.provider;
  const acp_status = useAntigravityAuthSnapshot(auth === "antigravity_acp")?.status ?? "checking";
  const preset = props.provider.group === "llm_preset";
  const provider_actions = (
    <AppDropdownMenuGroup>
      <AppDropdownMenuItem onClick={props.on_open_settings}>
        <SlidersHorizontal />
        {t("model_page.action.settings")}
      </AppDropdownMenuItem>
      {!preset ? (
        <AppDropdownMenuItem disabled={props.readonly} onClick={props.on_copy}>
          <Copy />
          {t("model_page.action.copy")}
        </AppDropdownMenuItem>
      ) : null}
      <AppDropdownMenuSeparator />
      {preset ? (
        <AppDropdownMenuItem
          variant="destructive"
          disabled={props.readonly}
          onClick={props.on_reset}
        >
          <BrushCleaning />
          {t("model_page.action.reset")}
        </AppDropdownMenuItem>
      ) : (
        <AppDropdownMenuItem
          variant="destructive"
          disabled={props.readonly}
          onClick={props.on_delete}
        >
          <Trash2 />
          {t("model_page.action.delete")}
        </AppDropdownMenuItem>
      )}
    </AppDropdownMenuGroup>
  );

  return (
    <AppDropdownMenuContent align="center">
      {auth === "chatgpt_oauth" ? (
        <ChatGPTAccountMenu
          readonly={props.auth_disabled}
          on_logout={props.on_logout}
          on_login={props.on_login}
        >
          {provider_actions}
        </ChatGPTAccountMenu>
      ) : auth === "antigravity_acp" && acp_status !== "connected" ? (
        <AppDropdownMenuGroup>
          <AppDropdownMenuItem
            disabled={props.readonly || acp_status === "checking"}
            onClick={props.on_configure}
          >
            <Terminal />
            {t(
              acp_status === "checking"
                ? "model_page.antigravity.checking"
                : "model_page.antigravity.configure",
            )}
          </AppDropdownMenuItem>
        </AppDropdownMenuGroup>
      ) : (
        provider_actions
      )}
    </AppDropdownMenuContent>
  );
}

/** 搜索供应商是固定目录项，菜单提供设置与重置入口。 */
export function SearchItemMenu(props: {
  readonly: boolean;
  on_open: () => void;
  on_reset: () => void;
}) {
  const { t } = useI18n();
  return (
    <AppDropdownMenuContent align="center">
      <AppDropdownMenuItem onClick={props.on_open}>
        <SlidersHorizontal />
        {t("model_page.action.settings")}
      </AppDropdownMenuItem>
      <AppDropdownMenuSeparator />
      <AppDropdownMenuItem disabled={props.readonly} variant="destructive" onClick={props.on_reset}>
        <BrushCleaning />
        {t("model_page.action.reset")}
      </AppDropdownMenuItem>
    </AppDropdownMenuContent>
  );
}
