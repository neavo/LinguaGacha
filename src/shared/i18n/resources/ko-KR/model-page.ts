import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const ko_kr_model_page = {
  antigravity: {
    configure: "클릭하여 설정",
    checking: "확인 중 …",
    setup_instruction:
      "먼저 Antigravity CLI를 설치하고 로그인하세요 …\n그런 다음 LinguaGacha를 다시 시작하여 Antigravity 공급자를 활성화하세요 …",
  },
  auth: {
    open_login_page: "로그인 페이지 열기",
    copy_link: "링크 복사",
    copied: "복사됨",
    success: "로그인되었습니다",
    login: "클릭하여 로그인",
    logout: "로그아웃",
  },
  title: "모델 관리",
  category: {
    search: {
      description:
        "기본 제공 웹 검색 공급자로, 설정하면 AGENT가 작업에 필요한 정보를 스스로 조회할 수 있습니다",
    },
    llm_preset: {
      description: "앱에 내장된 특수 모델 공급자로, {USAGES}로 사용할 수 있습니다",
    },
    llm_user: {
      description: "직접 관리하는 범용 모델 공급자로, {USAGES}로 사용할 수 있습니다",
    },
  },
  action: {
    open_download_page: "다운로드 페이지 열기",
    settings: "설정",
    reset: "초기화",
    delete: "삭제",
    delete_model: "모델 삭제",
    copy: "복제",
    edit: "편집",
    add_manual: "직접 입력",
    add_from_list: "목록에서 선택",
    concurrency_limit: "동시성 제한",
    advanced_settings: "고급 설정",
    test: "테스트",
    test_model: "모델 테스트",
  },
  dialog: {
    selector: {
      search_placeholder: "필터링 …",
      empty: "유효한 데이터가 없습니다 …",
      added: "추가됨",
    },
  },
  confirm: {
    logout: { description: "로그아웃하시겠습니까 …?" },
    delete: {
      description: "공급자를 삭제할까요 …?",
    },
    delete_model: {
      description: "모델을 삭제할까요 …?",
    },
    reset: {
      description: "공급자를 초기화할까요 …?",
    },
  },
  feedback: {
    search_api_key_not_configured: "먼저 검색 공급자의 API 키를 설정하세요.",
    protocol_changed_check_api_url:
      "프로토콜을 변경했습니다. API URL을 수정해야 하는지 확인해 주세요 …",
    delete_last_provider: "최소 하나의 공급자가 필요합니다 …",
    delete_last_model: "최소 하나의 모델이 필요합니다 …",
    agent_limits_adjusted: "설정값이 잘못되어 사용 가능한 값으로 자동 조정했습니다 …",
    api_url_required: "API 주소를 입력하세요",
    api_key_invalid: "API 키를 한 줄로 입력하세요",
    model_id_required: "모델 ID를 입력하세요",
    model_id_duplicated: "중복된 모델 ID입니다",
    integer_range_invalid: "{MIN} 이상 {MAX} 이하의 정수를 입력하세요",
    decimal_range_invalid: "{MIN} 이상 {MAX} 이하의 숫자를 입력하세요",
    json_format_error: "JSON 형식이 잘못되었습니다. 유효한 JSON 객체를 입력해 주세요 …",
    test_failed: "모델 테스트에 실패했습니다. 잠시 후 다시 시도해 주세요 …",
  },
  fields: {
    docs: { title: "공식 문서" },
    protocol: { title: "API 프로토콜", description: "이 공급자가 사용하는 요청 프로토콜" },
    models: {
      title: "모델 목록",
      auto: "자동",
    },
    speed: {
      ultrafast: "UltraFast",
      default_description: "속도 수준을 지정하지 않고 플랫폼 기본 설정을 따릅니다.",
      title: "속도 수준",
      description:
        "모델의 속도 수준을 설정합니다. 실제 적용 여부는 공급자가 결정하며, 적용 시 추가 요금이 발생합니다.",
      standard: "표준",
      fast: "빠름",
      default: "기본값 유지",
    },
    context_window: {
      title: "모델 컨텍스트 창",
      description:
        "모델 고유 속성입니다. 신중히 설정하세요. 잘못된 값은 요청 오류를 유발합니다(단위: Token, 0 = 자동)",
    },
    max_output_tokens: {
      title: "모델 최대 출력 길이",
      description:
        "모델 고유 속성입니다. 신중히 설정하세요. 잘못된 값은 요청 오류를 유발합니다(단위: Token, 0 = 자동)",
    },
    name: {
      title: "표시 이름",
      description: "앱 내 식별에 사용합니다",
      placeholder: "표시 이름 입력 …",
    },
    api_url: {
      title: "API 주소",
      description: "실제 요청 {URL}",
      placeholder: "API 주소 입력 …",
    },
    api_key: {
      title: "API 키",
      description: "공급자의 API 키를 입력하세요",
      placeholder: "API 키 입력 …",
    },
    model_id: {
      title: "모델 ID",
      description: "공급자로 전송할 원격 모델 ID",
      placeholder: "모델 ID 입력 …",
    },
    thinking: {
      title: "생각 수준",
      description: "모델의 생각 동작을 설정합니다. 생각 시간과 사용량에 영향을 줍니다",
    },
    input_token_limit: {
      title: "일괄 번역 작업 청크 크기",
      description: "각 작업에서 전송하는 원문 길이를 제어합니다(단위: Token)",
    },
    output_token_limit: {
      title: "일괄 요청 작업 출력 상한",
      description:
        "모델 저하로 인한 무한 출력이 일괄 요청·번역 대기열을 막는 것을 방지합니다(단위: Token, 0 = 자동)",
    },
    rpm_limit: {
      title: "분당 요청 수 제한(RPM)",
      description: "이 모델의 분당 요청 수를 제한합니다. 0 = 자동",
    },
    concurrency_limit: {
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
