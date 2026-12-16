import { useAntigravityAuthSnapshot } from "@frontend/app/state/model-auth-store";
import type { JSX } from "react";
import {
  BrushCleaning,
  Copy,
  ExternalLink,
  SlidersHorizontal,
  Terminal,
  Trash2,
} from "lucide-react";

import { useI18n } from "@frontend/app/locale/locale-context";
import {
  resolve_dedicated_translation_provider,
  type DedicatedTranslationProvider,
} from "@domain/model";
import type { ProviderEntrySnapshot } from "@shared/model-page";
import { ChatGPTAccountMenu } from "./chatgpt-account-menu";
import {
  AppDropdownMenuContent,
  AppDropdownMenuGroup,
  AppDropdownMenuItem,
  AppDropdownMenuSeparator,
} from "@frontend/widgets/app-dropdown-menu";

const DEDICATED_TRANSLATION_DOCS_URLS: Readonly<Record<DedicatedTranslationProvider, string>> = {
  sakura: "https://github.com/SakuraLLM/SakuraLLM",
  "hy-mt3": "https://github.com/Tencent-Hunyuan/Hy-MT3",
  "index-translate": "https://index-translate.bilibili.com",
};

type ItemMenuProps = {
  readonly: boolean;
  on_open_settings: () => void;
  on_open_docs: (url: string) => Promise<void>;
  on_reset: () => void;
};

type ProviderItemMenuProps = ItemMenuProps & {
  provider: ProviderEntrySnapshot;
  auth_disabled: boolean;
  on_copy: () => void;
  on_delete: () => void;
  on_logout: () => void;
  on_configure: () => void;
  on_login: () => void;
};

type SearchItemMenuProps = ItemMenuProps & { docs_url: string };

/** 搜索目录直接提供链接，模型供应商按类型匹配，复制实例也沿用原链接。 */
function get_docs_url(props: ProviderItemMenuProps | SearchItemMenuProps): string | null {
  if ("docs_url" in props) return props.docs_url;
  const dedicated = resolve_dedicated_translation_provider(props.provider);
  return dedicated ? DEDICATED_TRANSLATION_DOCS_URLS[dedicated] : null;
}

/** 只读时仍可查看设置和文档，只有用户添加的供应商允许复制和删除。 */
function ItemActions(props: ProviderItemMenuProps | SearchItemMenuProps): JSX.Element {
  const { t } = useI18n();
  const docs_url = get_docs_url(props);
  const user_provider = "provider" in props && props.provider.group === "llm_user";
  return (
    <>
      <AppDropdownMenuGroup>
        <AppDropdownMenuItem onClick={props.on_open_settings}>
          <SlidersHorizontal />
          {t("model_page.action.settings")}
        </AppDropdownMenuItem>
        {user_provider && (
          <AppDropdownMenuItem disabled={props.readonly} onClick={props.on_copy}>
            <Copy />
            {t("model_page.action.copy")}
          </AppDropdownMenuItem>
        )}
      </AppDropdownMenuGroup>
      {docs_url && (
        <>
          <AppDropdownMenuSeparator />
          <AppDropdownMenuGroup>
            <AppDropdownMenuItem onClick={() => void props.on_open_docs(docs_url)}>
              <ExternalLink />
              {t("model_page.action.docs")}
            </AppDropdownMenuItem>
          </AppDropdownMenuGroup>
        </>
      )}
      <AppDropdownMenuSeparator />
      <AppDropdownMenuGroup>
        <AppDropdownMenuItem
          variant="destructive"
          disabled={props.readonly}
          onClick={user_provider ? props.on_delete : props.on_reset}
        >
          {user_provider ? <Trash2 /> : <BrushCleaning />}
          {t(user_provider ? "model_page.action.delete" : "model_page.action.reset")}
        </AppDropdownMenuItem>
      </AppDropdownMenuGroup>
    </>
  );
}

/** 需要登录或配置的供应商在连接后才显示常规操作。 */
export function ProviderItemMenu(props: ProviderItemMenuProps): JSX.Element {
  const { t } = useI18n();
  const { auth } = props.provider;
  const acp_status = useAntigravityAuthSnapshot(auth === "agyacp")?.status ?? "checking"; // 未收到探测结果前视为检测中
  const provider_actions = <ItemActions {...props} />;

  return (
    <AppDropdownMenuContent align="center">
      {auth === "siwc" ? (
        <ChatGPTAccountMenu
          readonly={props.auth_disabled}
          on_logout={props.on_logout}
          on_login={props.on_login}
        >
          {provider_actions}
        </ChatGPTAccountMenu>
      ) : auth === "agyacp" && acp_status !== "connected" ? (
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

/** 搜索供应商由固定目录提供文档链接，只能重置。 */
export function SearchItemMenu(props: SearchItemMenuProps): JSX.Element {
  return (
    <AppDropdownMenuContent align="center">
      <ItemActions {...props} />
    </AppDropdownMenuContent>
  );
}
