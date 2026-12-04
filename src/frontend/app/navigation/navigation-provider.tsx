import { type JSX, useMemo, useState, type ReactNode } from "react";
import type {
  AgentInputRequest,
  ProofreadingLookupIntent,
  SkillLookupIntent,
  FilesLookupIntent,
  RouteId,
} from "@frontend/app/navigation/types";
import { type AppNavigationContextValue, AppNavigationContext } from "./navigation-context";

type AppNavigationProviderProps = {
  project_id?: string | undefined;
  selected_route: RouteId;
  navigate_to_route: (route_id: RouteId, request?: AgentInputRequest) => void;
  agent_input_request: AgentInputRequest | null;
  clear_agent_input_request: () => void;
  children: ReactNode;
};

/** 壳层共同提交路由与 Agent 输入请求，Provider 按工程隔离文件与校对查找意图。 */
export function AppNavigationProvider(props: AppNavigationProviderProps): JSX.Element {
  const [skill_lookup_intent, set_skill_lookup] = useState<SkillLookupIntent | null>(null); // 技能全局共享，不绑定工程
  const [scoped_file, set_scoped_file] = useState<{
    project_id: string | undefined;
    intent: FilesLookupIntent;
  } | null>(null); // 绑定发起时的工程身份，切换工程后自动失效
  const files_lookup_intent =
    scoped_file !== null && scoped_file.project_id === props.project_id ? scoped_file.intent : null;
  const [scoped_lookup, set_scoped_lookup] = useState<{
    project_id: string | undefined;
    intent: ProofreadingLookupIntent;
  } | null>(null); // 校对查找意图同样按工程隔离
  const proofreading_lookup_intent =
    scoped_lookup !== null && scoped_lookup.project_id === props.project_id
      ? scoped_lookup.intent
      : null;

  const value = useMemo<AppNavigationContextValue>(() => {
    return {
      selected_route: props.selected_route,
      agent_input_request: props.agent_input_request,
      clear_agent_input_request: props.clear_agent_input_request,
      navigate_to_agent: (request) => props.navigate_to_route("agent", request),
      navigate_to_route: props.navigate_to_route,
      skill_lookup_intent,
      navigate_to_skill: (name) => {
        set_skill_lookup({ name });
        props.navigate_to_route("skills");
      },
      clear_skill_lookup_intent: () => set_skill_lookup(null),
      files_lookup_intent,
      navigate_to_file: (file_path) => {
        set_scoped_file({ project_id: props.project_id, intent: { file_path } });
        props.navigate_to_route("files");
      },
      clear_files_lookup_intent: () => set_scoped_file(null),
      proofreading_lookup_intent,
      push_proofreading_lookup_intent: (intent) => {
        set_scoped_lookup({ project_id: props.project_id, intent });
      },
      clear_proofreading_lookup_intent: () => {
        set_scoped_lookup(null);
      },
    };
  }, [
    proofreading_lookup_intent,
    files_lookup_intent,
    skill_lookup_intent,
    props.project_id,
    props.navigate_to_route,
    props.selected_route,
    props.agent_input_request,
    props.clear_agent_input_request,
  ]);

  return (
    <AppNavigationContext.Provider value={value}>{props.children}</AppNavigationContext.Provider>
  );
}
