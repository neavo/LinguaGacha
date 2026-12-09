import { vi_vn_knowledge_page } from "./knowledge-page";
import { vi_vn_project_knowledge } from "./project-knowledge";
import { vi_vn_game_font_page } from "./game-font-page";
import { vi_vn_translation_transfer_page } from "./translation-transfer-page";
import { vi_vn_toolbox_page } from "./toolbox-page";
import { vi_vn_batch_translation } from "./batch-translation";
import { vi_vn_agent_page } from "./agent-page";
import { vi_vn_agent_runtime } from "./agent-runtime";
import { vi_vn_app } from "./app";
import { vi_vn_function_settings_page } from "./function-settings-page";
import { vi_vn_custom_prompt_page } from "./custom-prompt-page";
import { vi_vn_glossary_page } from "./glossary-page";
import { vi_vn_log_window_page } from "./log-window-page";
import { vi_vn_model_page } from "./model-page";
import { vi_vn_post_translation_replacement_page } from "./post-translation-replacement-page";
import { vi_vn_pre_translation_replacement_page } from "./pre-translation-replacement-page";
import { vi_vn_preset_editor } from "./preset-editor";
import { vi_vn_proofreading_page } from "./proofreading-page";
import { vi_vn_project } from "./project";
import { vi_vn_quality_rule_editor } from "./quality-rule-editor";
import { vi_vn_task_progress } from "./task-progress";
import { vi_vn_text_preserve_page } from "./text-preserve-page";
import { vi_vn_text_replacement_page } from "./text-replacement-page";
import { vi_vn_workbench_page } from "./workbench-page";
import type { zh_cn_messages } from "../zh-CN";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_messages = {
  knowledge_page: vi_vn_knowledge_page,
  project_knowledge: vi_vn_project_knowledge,
  agent_page: vi_vn_agent_page,
  agent_runtime: vi_vn_agent_runtime,
  app: vi_vn_app,
  function_settings_page: vi_vn_function_settings_page,
  custom_prompt_page: vi_vn_custom_prompt_page,
  glossary_page: vi_vn_glossary_page,
  toolbox_page: vi_vn_toolbox_page,
  game_font_page: vi_vn_game_font_page,
  translation_transfer_page: vi_vn_translation_transfer_page,
  log_window_page: vi_vn_log_window_page,
  model_page: vi_vn_model_page,
  post_translation_replacement_page: vi_vn_post_translation_replacement_page,
  pre_translation_replacement_page: vi_vn_pre_translation_replacement_page,
  preset_editor: vi_vn_preset_editor,
  proofreading_page: vi_vn_proofreading_page,
  project: vi_vn_project,
  quality_rule_editor: vi_vn_quality_rule_editor,
  task_progress: vi_vn_task_progress,
  text_preserve_page: vi_vn_text_preserve_page,
  text_replacement_page: vi_vn_text_replacement_page,
  workbench_page: vi_vn_workbench_page,
  batch_translation: vi_vn_batch_translation,
} satisfies LocaleMessageSchema<typeof zh_cn_messages>;
