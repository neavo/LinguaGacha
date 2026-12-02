import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";
export const ko_kr_model_page = {
  antigravity: {
    missing: "Antigravity CLI를 설치하고 agy를 PATH에 추가하세요.",
    configure: "클릭하여 설정",
    checking: "확인 중 …",
    connected: "Antigravity CLI에 연결되었습니다",
    setup_instruction:
      "앱은 ACP를 통해 로컬 Antigravity CLI를 직접 호출합니다 …\nAntigravity CLI를 설치하고 로그인한 후 앱을 다시 시작하세요 …",
    login: "터미널에서 agy 또는 agy acp --login을 실행하여 로그인한 후 다시 확인하세요.",
    account_version: "Antigravity CLI v{VERSION}",
  },
  auth: {
    open_login_page: "로그인 페이지 열기",
    copy_link: "링크 복사",
    copied: "복사됨",
    success: "클릭하여 로그인 …",
    login: "클릭하여 로그인",
    logout: "로그아웃",
  },
  title: "모델 관리",
  category: {
    preset: { description: "앱에 내장된 프리셋 모델" },
    custom: { description: "API 키 또는 로컬 주소로 연결하는 모델" },
  },
  copy_name: "{NAME}_사본",
  action: {
    recheck: "다시 확인",
    open_download_page: "다운로드 페이지 열기",
    view_usage: "사용량 보기",
    reset: "모델 초기화",
    delete: "모델 삭제",
    copy: "복제",
    basic_settings: "기본 설정",
    advanced_settings: "고급 설정",
    input: "입력",
    fetch: "가져오기",
    test: "테스트",
  },
  dialog: {
    selector: {
      search_placeholder: "필터링 …",
      empty: "유효한 데이터가 없습니다 …",
    },
  },
  confirm: {
    logout: { description: "로그아웃하시겠습니까 …?" },
    delete: {
      description: "모델을 삭제할까요 …?",
    },
    reset: {
      description: "모델을 초기화할까요 …?",
    },
  },
  feedback: {
    copy_success: "{NAME} 복제 완료",
    delete_last_one: "내 모델에 모델을 하나 이상 남겨 두세요",
    agent_limits_adjusted: "설정값이 잘못되어 사용 가능한 값으로 자동 조정했습니다 …",
    json_format_error: "JSON 형식이 잘못되었습니다. 유효한 JSON 객체를 입력해 주세요 …",
    test_failed: "모델 테스트에 실패했습니다. 잠시 후 다시 시도해 주세요 …",
  },
  fields: {
    account: {
      title: "계정 정보",
      description: "현재 계정은 {ACCOUNT}입니다",
      disconnected: "로그인하지 않음",
    },
    protocol: { title: "API 프로토콜", description: "이 모델 설정에 사용할 요청 프로토콜" },
    speed: {
      ultrafast: "UltraFast",
      default_description: "속도 수준을 지정하지 않고 플랫폼 기본 설정을 따릅니다.",
      title: "속도 수준",
      description:
        "모델의 속도 수준을 설정합니다. 실제 적용 여부는 제공업체가 결정하며, 적용 시 추가 요금이 발생합니다.",
      standard: "표준",
      fast: "빠름",
      default: "기본값 유지",
    },
    context_window: {
      title: "컨텍스트 창",
      description: "AGENT 작업에만 적용, 0 = 자동",
    },
    max_output_tokens: {
      title: "최대 출력 길이",
      description: "AGENT 작업에만 적용, 0 = 자동",
    },
    name: {
      title: "표시 이름",
      description: "앱에서 이 모델 설정을 구분하는 데 사용합니다",
      placeholder: "표시 이름 입력 …",
    },
    api_url: {
      title: "API 주소",
      description:
        "아래 URL에 /v1이 빠지거나 불필요하게 추가되는 등 오류가 없는지 꼼꼼히 확인해 주세요",
      placeholder: "API 주소 입력 …",
    },
    api_key: {
      title: "API 키",
      description: "공급자의 API 키를 입력하세요",
      placeholder: "API 키 입력 …",
    },
    model_id: {
      title: "모델 ID",
      description: "현재 모델 ID는 {MODEL}입니다",
      placeholder: "모델 ID 입력 …",
    },
    thinking: {
      title: "생각 수준",
      description: "모델의 생각 동작을 설정합니다. 생각 시간과 사용량에 영향을 줍니다",
    },
    input_token_limit: {
      title: "입력 Token 제한",
      description: "작업별 입력 텍스트의 최대 Token 수",
    },
    output_token_limit: {
      title: "출력 Token 제한",
      description: "작업별 출력 텍스트의 최대 Token 수, 0 = 자동",
    },
    rpm_limit: {
      title: "분당 요청 수 제한(RPM)",
      description: "이 모델의 분당 요청 수를 제한합니다. 0 = 자동",
    },
    concurrency_limit: {
      fixed_default: "0으로 설정하면 동시에 {COUNT}개까지 실행합니다.",
      title: "동시 작업 수 제한",
      description: "이 모델에서 동시에 실행할 작업 수를 제한합니다. 0 = 자동",
    },
    top_p: {
      title: "top_p",
      description:
        "신중하게 설정하세요. 잘못된 값은 비정상적인 결과나 요청 오류를 일으킬 수 있습니다",
    },
    temperature: {
      title: "temperature",
      description:
        "신중하게 설정하세요. 잘못된 값은 비정상적인 결과나 요청 오류를 일으킬 수 있습니다",
    },
    extra_headers: {
      title: "사용자 지정 요청 헤더",
      description:
        "요청 헤더 매개변수를 설정합니다. 잘못된 값은 비정상적인 결과나 요청 오류를 일으킬 수 있습니다",
      placeholder: '예: {"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "사용자 지정 요청 본문",
      description:
        "요청 본문 매개변수를 설정합니다. 잘못된 값은 비정상적인 결과나 요청 오류를 일으킬 수 있습니다",
      placeholder: '예: {"seed": 42}',
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_model_page>;
