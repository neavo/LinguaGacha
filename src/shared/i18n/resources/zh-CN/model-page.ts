export const zh_cn_model_page = {
  antigravity: {
    missing: "请安装 Antigravity CLI，并将 agy 加入 PATH。",
    configure: "点击配置",
    checking: "正在检查 …",
    connected: "已连接到 Antigravity CLI",
    setup_instruction:
      "应用通过 ACP 协议直接调用本机 Antigravity CLI …\n请首先安装 Antigravity CLI 并完成登录，然后重启应用 …",
    login: "请在终端运行 agy 或 agy acp --login 完成登录，然后重新检测。",
    account_version: "Antigravity CLI v{VERSION}",
  },
  auth: {
    open_login_page: "打开登录页",
    copy_link: "复制链接",
    copied: "已复制",
    success: "点击登录 …",
    login: "点击登录",
    logout: "退出登录",
  },
  title: "模型管理",
  category: {
    preset: { description: "应用内置的预设模型" },
    custom: { description: "通过接口密钥或本地地址连接的模型" },
  },
  copy_name: "{NAME}_副本",
  action: {
    recheck: "重新检测",
    open_download_page: "打开下载页",
    view_usage: "查看额度",
    reset: "重置模型",
    delete: "删除模型",
    copy: "生成副本",
    basic_settings: "基础设置",
    advanced_settings: "高级设置",
    input: "输入",
    fetch: "获取",
    test: "测试",
  },
  dialog: {
    selector: {
      search_placeholder: "筛选 …",
      empty: "没有有效数据 …",
    },
  },
  confirm: {
    logout: { description: "是否确认退出登录 …?" },
    delete: {
      description: "是否确认删除模型 …?",
    },
    reset: {
      description: "是否确认重置模型 …?",
    },
  },
  feedback: {
    copy_success: "已生成副本：{NAME}",
    delete_last_one: "「我的模型」中至少需要保留一个模型",
    agent_limits_adjusted: "设置值非法，已为您自动调整为可用配置 …",
    json_format_error: "JSON 格式错误，请输入有效的 JSON 对象 …",
    test_failed: "模型测试失败 …",
  },
  fields: {
    account: { title: "账户信息", description: "当前账户为 {ACCOUNT}", disconnected: "当前未登录" },
    protocol: { title: "接口协议", description: "此模型配置使用的请求协议" },
    speed: {
      ultrafast: "UltraFast",
      default_description: "不指定速度等级，遵循平台的默认设置",
      title: "速度等级",
      description: "设置模型的速度等级，实际是否生效由供应商决定，生效时会产生额外费用",
      standard: "标准",
      fast: "快速",
      default: "保持默认",
    },
    context_window: {
      title: "上下文窗口",
      description: "仅对 AGENT 任务生效，0 = 自动",
    },
    max_output_tokens: {
      title: "最大输出长度",
      description: "仅对 AGENT 任务生效，0 = 自动",
    },
    name: {
      title: "显示名称",
      description: "用于在应用内识别此模型配置",
      placeholder: "请输入显示名称 …",
    },
    api_url: {
      title: "接口地址",
      description: "请认真辨别下方 URL 是否正确，例如是否缺少或多出 /v1",
      placeholder: "请输入接口地址 …",
    },
    api_key: {
      title: "接口密钥",
      description: "输入此供应商的接口密钥",
      placeholder: "请输入接口密钥 …",
    },
    model_id: {
      title: "模型标识",
      description: "当前使用的模型标识为 {MODEL}",
      placeholder: "请输入模型标识 …",
    },
    thinking: {
      title: "思考等级",
      description: "设置模型的思考行为，会影响思考的时间和消耗",
    },
    input_token_limit: {
      title: "输入 Token 限制",
      description: "每个任务输入文本的最大 Token 数量",
    },
    output_token_limit: {
      title: "输出 Token 限制",
      description: "每个任务输出文本的最大 Token 数量，0 = 自动",
    },
    rpm_limit: {
      title: "每分钟请求数限制 (RPM)",
      description: "限制该模型每分钟允许发起的请求数量，0 = 自动",
    },
    concurrency_limit: {
      fixed_default: "设为 0 时固定使用 {COUNT} 个并发任务。",
      title: "并发任务数限制",
      description: "限制该模型同时执行的任务数，0 = 自动",
    },
    top_p: {
      title: "top_p",
      description: "请谨慎设置，错误的值可能导致结果异常或者请求报错",
    },
    temperature: {
      title: "temperature",
      description: "请谨慎设置，错误的值可能导致结果异常或者请求报错",
    },
    extra_headers: {
      title: "自定义请求头",
      description: "自定义请求头参数，请谨慎设置，错误的值可能导致结果异常或者请求报错",
      placeholder: '例如：{"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "自定义请求体",
      description: "自定义请求体参数，请谨慎设置，错误的值可能导致结果异常或者请求报错",
      placeholder: '例如：{"seed": 42}',
    },
  },
} as const;
