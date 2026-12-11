export const zh_cn_model_page = {
  antigravity: {
    configure: "点击配置",
    checking: "正在检查 …",
    setup_instruction:
      "请首先安装 Antigravity CLI 并完成登录 …\n然后重启 LinguaGacha 以激活 Antigravity 供应商 …",
  },
  auth: {
    open_login_page: "打开登录页",
    copy_link: "复制链接",
    copied: "已复制",
    success: "登录成功",
    login: "点击登录",
    logout: "退出登录",
  },
  title: "模型管理",
  category: {
    search: {
      description: "应用内置的网页搜索供应商，设置后 AGENT 可自行查询任务所需的必要信息",
    },
    llm_preset: { description: "应用内置的特殊模型供应商，可以用作 {USAGES}" },
    llm_user: { description: "由你自行管理的通用模型供应商，可以用作 {USAGES}" },
  },
  action: {
    open_download_page: "打开下载页",
    settings: "设置",
    reset: "重置",
    delete: "删除",
    delete_model: "删除模型",
    copy: "复制",
    edit: "编辑",
    add_manual: "手动输入",
    add_from_list: "列表选择",
    concurrency_limit: "并发限制",
    advanced_settings: "高级设置",
    test: "测试",
    test_model: "测试模型",
  },
  dialog: {
    selector: {
      search_placeholder: "筛选 …",
      empty: "没有有效数据 …",
      added: "已添加",
    },
  },
  confirm: {
    logout: { description: "是否确认退出登录 …?" },
    delete: {
      description: "是否确认删除供应商 …?",
    },
    delete_model: {
      description: "是否确认删除模型 …?",
    },
    reset: {
      description: "是否确认重置供应商 …?",
    },
  },
  feedback: {
    search_api_key_not_configured: "请先配置此搜索供应商的接口密钥。",
    protocol_changed_check_api_url: "协议已切换，请确认接口地址是否需要修改 …",
    delete_last_provider: "至少需要保留一个供应商 …",
    delete_last_model: "至少需要保留一个模型 …",
    agent_limits_adjusted: "设置值非法，已为您自动调整为可用配置 …",
    api_url_required: "接口地址不能为空",
    api_key_invalid: "请输入非空的单行接口密钥",
    model_id_required: "模型标识不能为空",
    model_id_duplicated: "重复的模型标识",
    integer_range_invalid: "请输入 {MIN} 到 {MAX} 之间的整数",
    decimal_range_invalid: "请输入 {MIN} 到 {MAX} 之间的数值",
    json_format_error: "JSON 格式错误，请输入有效的 JSON 对象 …",
    test_failed: "模型测试失败 …",
  },
  fields: {
    docs: { title: "官方文档" },
    protocol: { title: "接口协议", description: "此供应商使用的请求协议" },
    models: {
      title: "模型列表",
      auto: "自动",
    },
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
      title: "模型上下文窗口",
      description: "模型的固有属性，请谨慎设置，错误的值可能导致请求报错，单位是 Token，0 = 自动",
    },
    max_output_tokens: {
      title: "模型最大输出长度",
      description: "模型的固有属性，请谨慎设置，错误的值可能导致请求报错，单位是 Token，0 = 自动",
    },
    name: {
      title: "显示名称",
      description: "用于应用内识别",
      placeholder: "请输入显示名称 …",
    },
    api_url: {
      title: "接口地址",
      description: "实际请求 {URL}",
      placeholder: "请输入接口地址 …",
    },
    api_key: {
      title: "接口密钥",
      description: "输入此供应商的接口密钥",
      placeholder: "请输入接口密钥 …",
    },
    model_id: {
      title: "模型标识",
      description: "发送到供应商的远端模型标识",
      placeholder: "请输入模型标识 …",
    },
    thinking: {
      title: "思考等级",
      description: "设置模型的思考行为，会影响思考的时间和消耗",
    },
    input_token_limit: {
      title: "批量翻译任务切块",
      description: "控制每个任务发送原文的长度，单位是 Token",
    },
    output_token_limit: {
      title: "批量请求任务输出上限",
      description: "防止模型退化导致的无限输出阻塞批量请求和批量翻译队列，单位是 Token，0 = 自动",
    },
    rpm_limit: {
      title: "每分钟请求数限制 (RPM)",
      description: "限制该模型每分钟允许发起的请求数量，0 = 自动",
    },
    concurrency_limit: {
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
