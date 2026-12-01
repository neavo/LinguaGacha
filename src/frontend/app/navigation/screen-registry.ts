import { createElement, lazy } from "react";

import { AgentPage } from "@frontend/pages/agent-page/page";
import type { ScreenRegistry } from "@frontend/app/navigation/types";

const SkillsPage = lazy(() =>
  import("@frontend/pages/skills-page/page").then((page) => ({ default: page.SkillsPage })),
);
const ProjectKnowledgeEditor = lazy(() =>
  import("@frontend/pages/project-knowledge-page/page").then((page) => ({
    default: page.ProjectKnowledgeEditor,
  })),
);
const FunctionSettingsPage = lazy(() =>
  import("@frontend/pages/function-settings-page/page").then((page) => ({
    default: page.FunctionSettingsPage,
  })),
);
const CustomPromptPage = lazy(() =>
  import("@frontend/pages/custom-prompt-page/page").then((page) => ({
    default: page.CustomPromptPage,
  })),
);
const GameFontPage = lazy(() =>
  import("@frontend/pages/game-font-page/page").then((page) => ({ default: page.GameFontPage })),
);
const GlossaryPage = lazy(() =>
  import("@frontend/pages/glossary-page/page").then((page) => ({ default: page.GlossaryPage })),
);
const ModelPage = lazy(() =>
  import("@frontend/pages/model-page/page").then((page) => ({ default: page.ModelPage })),
);
const ProofreadingPage = lazy(() =>
  import("@frontend/pages/proofreading-page/page").then((page) => ({
    default: page.ProofreadingPage,
  })),
);
const TextPreservePage = lazy(() =>
  import("@frontend/pages/text-preserve-page/page").then((page) => ({
    default: page.TextPreservePage,
  })),
);
const TextReplacementPage = lazy(() =>
  import("@frontend/pages/text-replacement-page/page").then((page) => ({
    default: page.TextReplacementPage,
  })),
);
const ToolboxPage = lazy(() =>
  import("@frontend/pages/toolbox-page/page").then((page) => ({ default: page.ToolboxPage })),
);
const TranslationTransferPage = lazy(() =>
  import("@frontend/pages/translation-transfer-page/page").then((page) => ({
    default: page.TranslationTransferPage,
  })),
);
const FilesPage = lazy(() =>
  import("@frontend/pages/files-page/page").then((page) => ({ default: page.FilesPage })),
);

// 将通用替换页面固定为译前替换入口，供路由表直接消费。
function PreTranslationReplacementScreen(): ReturnType<typeof createElement> {
  return createElement(TextReplacementPage, { variant: "pre" });
}

// 将通用替换页面固定为译后替换入口，避免路由侧散落 variant。
function PostTranslationReplacementScreen(): ReturnType<typeof createElement> {
  return createElement(TextReplacementPage, { variant: "post" });
}

// 导航 route 到页面组件与标题 key 的唯一映射。
export const SCREEN_REGISTRY: ScreenRegistry = {
  skills: { component: SkillsPage, title_key: "app.workspace.skills" },
  "project-knowledge": { component: ProjectKnowledgeEditor, title_key: "knowledge_page.knowledge" },
  model: {
    component: ModelPage,
    title_key: "model_page.title",
  },
  agent: {
    component: AgentPage,
    title_key: "agent_page.title",
    workspace_layout: "edge-to-edge",
  },
  proofreading: {
    component: ProofreadingPage,
    title_key: "proofreading_page.title",
  },
  files: {
    component: FilesPage,
    title_key: "app.workspace.files",
  },
  "function-settings": {
    component: FunctionSettingsPage,
    title_key: "function_settings_page.title",
  },
  glossary: {
    component: GlossaryPage,
    title_key: "glossary_page.title",
  },
  "text-preserve": {
    component: TextPreservePage,
    title_key: "text_preserve_page.title",
  },
  "pre-translation-replacement": {
    component: PreTranslationReplacementScreen,
    title_key: "pre_translation_replacement_page.title",
  },
  "post-translation-replacement": {
    component: PostTranslationReplacementScreen,
    title_key: "post_translation_replacement_page.title",
  },
  "custom-prompt": {
    component: CustomPromptPage,
    title_key: "custom_prompt_page.title",
  },
  toolbox: {
    component: ToolboxPage,
    title_key: "toolbox_page.title",
  },
  "game-font": {
    component: GameFontPage,
    title_key: "game_font_page.title",
  },
  "translation-transfer": {
    component: TranslationTransferPage,
    title_key: "translation_transfer_page.title",
  },
};
