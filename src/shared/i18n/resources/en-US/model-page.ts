import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const en_us_model_page = {
  antigravity: {
    configure: "Click to configure",
    checking: "Checking …",
    setup_instruction:
      "Install Antigravity CLI and sign in first …\nThen restart LinguaGacha to activate the Antigravity provider …",
  },
  auth: {
    open_login_page: "Open sign-in page",
    copy_link: "Copy link",
    copied: "Copied",
    success: "Signed in",
    login: "Click to sign in",
    logout: "Sign out",
  },
  title: "Model management",
  category: {
    search: {
      description:
        "Built-in web search providers; once configured, AGENT can look up necessary information for tasks on its own",
    },
    llm_preset: {
      description: "Specialized model providers built into the app, usable as {USAGES}",
    },
    llm_user: { description: "General-purpose model providers you manage, usable as {USAGES}" },
  },
  action: {
    open_download_page: "Open download page",
    settings: "Settings",
    reset: "Reset",
    delete: "Delete",
    delete_model: "Delete model",
    copy: "Duplicate",
    edit: "Edit",
    add_manual: "Manual input",
    add_from_list: "Select from list",
    concurrency_limit: "Concurrency limits",
    advanced_settings: "Advanced settings",
    test: "Test",
    test_model: "Test model",
  },
  dialog: {
    selector: {
      search_placeholder: "Filter …",
      empty: "No valid data …",
      added: "Added",
    },
  },
  confirm: {
    logout: { description: "Confirm signing out …?" },
    delete: {
      description: "Confirm deleting the provider …?",
    },
    delete_model: {
      description: "Confirm deleting the model …?",
    },
    reset: {
      description: "Confirm resetting the provider …?",
    },
  },
  feedback: {
    search_api_key_not_configured: "Set an API key for this search provider first.",
    protocol_changed_check_api_url:
      "Protocol changed. Check whether the API URL needs to be updated …",
    delete_last_provider: "Keep at least one provider …",
    delete_last_model: "Keep at least one model …",
    agent_limits_adjusted: "Invalid settings were adjusted to a valid configuration …",
    api_url_required: "Enter an API URL",
    api_key_invalid: "Enter an API key on a single line",
    model_id_required: "Enter a model ID",
    model_id_duplicated: "Duplicate model ID",
    integer_range_invalid: "Enter an integer from {MIN} to {MAX}",
    decimal_range_invalid: "Enter a number from {MIN} to {MAX}",
    json_format_error: "JSON format error. Please enter a valid JSON object …",
    test_failed: "Failed to test the model. Please try again later …",
  },
  fields: {
    docs: { title: "Official documentation" },
    protocol: {
      title: "API protocol",
      description: "Request protocol used by this provider",
    },
    models: {
      title: "Models",
      auto: "Auto",
    },
    speed: {
      ultrafast: "UltraFast",
      default_description: "Leave the speed level unspecified and use the platform default.",
      title: "Speed level",
      description:
        "Set the model’s speed level. The provider determines whether it takes effect. Additional charges apply when it does.",
      standard: "Standard",
      fast: "Fast",
      default: "Keep default",
    },
    context_window: {
      title: "Model context window",
      description:
        "Intrinsic model property. Set carefully; invalid values may cause errors, in tokens, 0 = Automatic",
    },
    max_output_tokens: {
      title: "Model maximum output length",
      description:
        "Intrinsic model property. Set carefully; invalid values may cause errors, in tokens, 0 = Automatic",
    },
    name: {
      title: "Display name",
      description: "Used for in-app identification",
      placeholder: "Enter a display name …",
    },
    api_url: {
      title: "API URL",
      description: "Request URL {URL}",
      placeholder: "Please enter API URL …",
    },
    api_key: {
      title: "API key",
      description: "Enter the API key for this provider",
      placeholder: "Please enter API key …",
    },
    model_id: {
      title: "Model identifier",
      description: "Remote model identifier sent to the provider",
      placeholder: "Please enter model identifier …",
    },
    thinking: {
      title: "Thinking level",
      description: "Configure the model's thinking behavior, which affects time and usage",
    },
    input_token_limit: {
      title: "Batch translation chunk size",
      description: "Controls the source text length sent in each task, in tokens",
    },
    output_token_limit: {
      title: "Batch request output limit",
      description:
        "Prevents runaway output from blocking batch request and translation queues, in tokens, 0 = Automatic",
    },
    rpm_limit: {
      title: "Requests per minute limit (RPM)",
      description: "Limits requests per minute for this model, 0 = Automatic",
    },
    concurrency_limit: {
      title: "Concurrent task limit",
      description: "Limits concurrent tasks for this model, 0 = Automatic",
    },
    top_p: {
      title: "top_p",
      description: "Please be careful, invalid values may cause errors",
    },
    temperature: {
      title: "temperature",
      description: "Please be careful, invalid values may cause errors",
    },
    extra_headers: {
      title: "Custom request headers",
      description:
        "Please set with caution, incorrect values may cause abnormal results or request errors",
      placeholder: 'Example: {"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "Custom request body",
      description:
        "Please set with caution, incorrect values may cause abnormal results or request errors",
      placeholder: 'Example: {"seed": 42}',
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_model_page>;
