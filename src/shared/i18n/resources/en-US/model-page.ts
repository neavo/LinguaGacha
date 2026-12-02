import { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const en_us_model_page = {
  antigravity: {
    missing: "Install Antigravity CLI and add agy to PATH.",
    configure: "Click to configure",
    checking: "Checking …",
    connected: "Connected to Antigravity CLI",
    setup_instruction:
      "The app calls the local Antigravity CLI directly through ACP …\nInstall Antigravity CLI and sign in first, then restart the app …",
    login: "Run agy or agy acp --login in your terminal to sign in, then recheck.",
    account_version: "Antigravity CLI v{VERSION}",
  },
  auth: {
    open_login_page: "Open sign-in page",
    copy_link: "Copy link",
    copied: "Copied",
    success: "Click to sign in …",
    login: "Click to sign in",
    logout: "Sign out",
  },
  title: "Model management",
  category: {
    preset: {
      description: "Built-in preset models of the application",
    },
    custom: { description: "Models connected with an API key or a local address" },
  },
  copy_name: "{NAME}_copy",
  action: {
    recheck: "Recheck",
    open_download_page: "Open download page",
    view_usage: "View usage",
    reset: "Reset model",
    delete: "Delete model",
    copy: "Duplicate",
    basic_settings: "Basic settings",
    advanced_settings: "Advanced settings",
    input: "Input",
    fetch: "Fetch",
    test: "Test",
  },
  dialog: {
    selector: {
      search_placeholder: "Filter …",
      empty: "No valid data …",
    },
  },
  confirm: {
    logout: { description: "Confirm signing out …?" },
    delete: {
      description: "Confirm deleting the model …?",
    },
    reset: {
      description: "Confirm resetting the model …?",
    },
  },
  feedback: {
    copy_success: "Duplicated {NAME}",
    delete_last_one: "Keep at least one model in My models",
    agent_limits_adjusted: "Invalid settings were adjusted to a valid configuration …",
    json_format_error: "JSON format error. Please enter a valid JSON object …",
    test_failed: "Failed to test the model. Please try again later …",
  },
  fields: {
    account: {
      title: "Account",
      description: "Signed in as {ACCOUNT}",
      disconnected: "Not signed in",
    },
    protocol: {
      title: "API protocol",
      description: "Request protocol used by this model configuration",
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
      title: "Context window",
      description: "Only applies to AGENT tasks; 0 = automatic",
    },
    max_output_tokens: {
      title: "Maximum output length",
      description: "Only applies to AGENT tasks; 0 = automatic",
    },
    name: {
      title: "Display name",
      description: "Identifies this model configuration in the app",
      placeholder: "Enter a display name …",
    },
    api_url: {
      title: "API URL",
      description: "Check the URL below carefully for errors, such as a missing or extra /v1",
      placeholder: "Please enter API URL …",
    },
    api_key: {
      title: "API key",
      description: "Enter the API key for this provider",
      placeholder: "Please enter API key …",
    },
    model_id: {
      title: "Model identifier",
      description: "Current model identifier: {MODEL}",
      placeholder: "Please enter model identifier …",
    },
    thinking: {
      title: "Thinking level",
      description: "Configure the model's thinking behavior, which affects time and usage",
    },
    input_token_limit: {
      title: "Input token limit",
      description: "Maximum number of tokens allowed for each task input",
    },
    output_token_limit: {
      title: "Output token limit",
      description: "Maximum number of tokens allowed for each task output, 0 = Automatic",
    },
    rpm_limit: {
      title: "Requests per minute limit (RPM)",
      description: "Limits how many requests this model can send per minute, 0 = Automatic",
    },
    concurrency_limit: {
      fixed_default: "Set to 0 to use a fixed limit of {COUNT} concurrent requests.",
      title: "Concurrent task limit",
      description: "Limits how many tasks this model can run concurrently, 0 = Automatic",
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
