import type { zh_cn_agent_page } from "../zh-CN/agent-page";
import type { LocaleMessageSchema } from "../../types";
export const ko_kr_agent_page = {
  document: {
    conversation: "대화",
    open: "열기",
    save_as: "다른 이름으로 저장",
  },
  link: {
    copy: "링크 복사",
    copy_selection: "선택한 텍스트 복사",
    jump_to_anchor: "앵커로 이동",
  },
  function_models: {
    title: "하위 모델",
  },
  title: "AGENT",
  thinking: "생각 과정",
  thinking_active: "생각 중",
  diagram: {
    render_failed: "다이어그램을 표시하지 못했습니다. Mermaid 소스를 표시합니다 …",
  },
  markdown: {
    copy_code: "코드 복사",
    download_code: "코드 다운로드",
    copy_table: "표 복사",
    download_table: "표 다운로드",
    download_diagram: "다이어그램 다운로드",
    copy_format: "{format} 형식으로 복사",
    download_format: "{format} 형식으로 다운로드",
  },
  image: { title: "이미지" },
  loading: "세션 복원 중 …",
  empty: {
    message: "「Aibō」, 다음엔 뭘 할까  ( •̀ ᗜ •́ )つ▱",
    suggestions: {
      capabilities: "어떤 일을 할 수 있는지 알려 줘",
      roleplay: "역할극을 시작해 줘",
      extract_terminology: "용어를 추출해 줘",
      translate_full_text: "전체 내용을 번역해 줘",
      review_translation: "번역문을 교정해 줘",
    },
  },
  input: {
    placeholder: "작업을 설명하거나 @를 입력해 스킬 또는 명령을 선택하세요 …",
    empty_project_placeholder: "번역할 파일이나 폴더를 여기로 끌어다 놓으세요 …",
    edit_assistant_placeholder: "모델 응답 수정 …",
    newline: "줄 바꿈",
  },
  mention: {
    files: {
      workspace: "작업 공간 파일",
      upload: "업로드",
      items: "{COUNT}개 항목",
      loading: "파일 목록을 불러오는 중 …",
      error: "파일 목록을 불러오지 못했습니다 …",
    },
    groups: { files: "파일", skills: "스킬", instructions: "명령" },
    instructions: {
      export_translation: {
        description:
          "프로젝트에 저장된 기존 번역문으로 문서, 자막, 게임 파일 등의 번역 결과물 내보내기",
      },
      update_file: {
        title: "파일 업데이트",
        description:
          "번역을 유지하면서 파일을 업데이트합니다. 소설, 게임 콘텐츠 업데이트 등에 적합합니다",
        request: "다음 파일로 프로젝트의 해당 파일을 업데이트하고 기존 번역을 유지해 주세요:",
      },
      change_game_font: {
        description: "글꼴을 변경해 더 많은 언어를 지원하거나 표시 품질을 높입니다",
        font_file: "글꼴 파일:",
        game_path: "게임 경로:",
        request:
          "다음 규칙에 따라 게임 글꼴을 대상 글꼴로 변경해 주세요:\n1. 글꼴 파일을 지정하지 않으면 앱 글꼴을 사용합니다\n2. 게임 경로를 지정하지 않으면 현재 프로젝트에 해당하는 게임을 변경합니다\n3. 작업 요구 사항을 스스로 판단할 수 없을 때만 사용자에게 질문합니다",
      },
      compact_context: {
        title: "컨텍스트 압축",
        description: "대화 기록을 압축해 사용 가능한 컨텍스트 공간을 확보합니다",
        unnecessary: "아직 압축할 대화 기록이 없습니다",
      },
    },
    no_matches: "일치하는 항목이 없습니다 …",
  },
  annotation: {
    add: "주석 추가",
    selected_text: "텍스트",
    user_comment: "주석",
    comment_placeholder: "선택한 텍스트에 대한 의견을 입력하세요 …",
  },
  context_usage_warning: "곧 컨텍스트가 자동으로 압축됩니다",
  usage: {
    input: "입력",
    output: "출력",
    cache_hit_rate: "캐시 적중률",
    context_window: "컨텍스트 창",
  },
  approval: {
    manual: "수동 승인",
    auto: "자동 승인",
    manual_short: "수동 승인",
    auto_short: "자동 승인",
    tooltip: "쓰기 권한 승인 모드",
    title: "프로젝트 데이터 쓰는 중",
    summary: {
      files: "파일 {count}개",
      items: "항목 데이터 {count}개",
      glossary: "용어 규칙 {count}개",
      text_preserve: "텍스트 보호 규칙 {count}개",
      pre_replacement: "번역 전 치환 규칙 {count}개",
      post_replacement: "번역 후 치환 규칙 {count}개",
      knowledge: "프로젝트 지식 {count}개",
      prompts: "사용자 지정 프롬프트 {count}개",
    },
    reject: "거부",
    allow_once: "이번 쓰기 허용",
  },
  decision: {
    remaining: "남은 시간 {time}",
    custom: "사용자 지정",
    custom_placeholder: "답변을 직접 입력하세요 …",
  },
  compaction: {
    running: "컨텍스트 압축 중",
    success: "컨텍스트를 압축했습니다",
    error: "컨텍스트 압축에 실패했습니다",
    stopped: "컨텍스트 압축이 중지되었습니다",
    retry: "컨텍스트 압축에 실패했습니다 · 클릭하여 다시 시도",
  },
  action: {
    help: "도움말",
    fork: "분기",
    send: "전송",
    stop: "중지",
    applying: "프로젝트 변경 사항을 적용 중입니다. 완료될 때까지 중지할 수 없습니다",
    new_task: "새 작업",
    add_file: "파일 추가",
    common_instructions: "명령",
    continue: "계속",
    edit: "수정",
    copy: "복사",
    copied: "복사됨",
    follow_latest: "최신 내용 따라가기",
  },
  editing: {
    user: "내 메시지 수정 중",
    assistant: "모델 응답 수정 중",
    queue: "대기 중인 메시지 수정 중",
  },
  queue: {
    send_now: "지금 전송",
    sending: "전송 중",
    delete: "메시지 삭제",
    full: "메시지 대기열이 가득 찼습니다 · {count}/{limit}",
  },
  confirm: {
    fork: "이 응답에서 분기하여 새 대화를 만드시겠습니까?",
    new_task: "새 대화 작업을 시작하고 현재 대화 내용을 지울까요 …?",
    thinking_off: "모델의 생각 기능을 끄면 AGENT의 작업 수행 능력이 크게 저하됩니다. 계속할까요 …?",
  },
  status: {
    question: "질문",
    running: "처리 중",
    success: "완료",
    error: "실패",
    stopped: "중지됨",
  },
  doing: { current: "처리 중" },
  tool: {
    input: "입력",
    output: "출력",
  },
  round: {
    no_message_text: "메시지 본문 없음",
    running: "처리 중 {duration}",
    success: "완료 · {duration}",
    error: "실패 · {duration}",
    stopped: "중지됨 · {duration}",
  },
  upload: {
    failed: "업로드 실패",
    image_limit: "메시지당 이미지는 최대 {count}장까지 보낼 수 있습니다",
  },
  file_saved: "파일을 저장했습니다",
  error: {
    invalid_file_path: "유효하지 않은 파일 경로 …",
    decision: "결정을 제출하지 못했습니다. 다시 시도해 주세요 …",
    restore: "세션을 복원하지 못했습니다. 다시 시도해 주세요 …",
    connection: "연결이 끊어졌습니다. 재연결을 기다리고 있습니다 …",
    send: "전송하지 못했습니다. 초안은 보관되어 있습니다 …",
    continue: "계속하지 못했습니다. 다시 시도해 주세요 …",
    queue_send: "메시지를 즉시 전송하지 못했습니다. 대기열에 보관되어 있습니다 …",
    stop: "중지하지 못했습니다. 다시 시도해 주세요 …",
    approval_mode: "쓰기 승인 모드를 변경하지 못했습니다. 다시 시도해 주세요 …",
    compact: "컨텍스트를 압축하지 못했습니다. 다시 시도해 주세요 …",
  },
  unavailable: {
    restoring: "세션 복원 중",
    runtime_busy: "다른 작업이 실행 중입니다",
    settling: "현재 작업 종료 중",
  },
  star_prompt: {
    action: "✨ 별 눌러줘요 ( •̀ ᗜ •́ )つ✮",
    description:
      "여러분의 작은 별 ✨ 은 LinguaGacha 에게 아주 소중해요 …!\n쓸만하다고 느끼셨다면 GitHub 프로젝트 페이지에서 Star 를 눌러주세요 …!",
    never_remind: "다시 보지 않기",
    open_github: "GitHub로 이동",
  },
  mascot: {
    celebrate: {
      a: "대성공이야!",
      b: "끝났어, Aibō~",
      c: "흥, 식은 죽 먹기지!",
      d: "나한테 맡기길 잘했지!",
    },
    happy: {
      a: "으음… 한 번만 더 쓰다듬어도 돼",
      b: "왜 그래, Aibō~",
      c: "헤헤~",
    },
    pout: {
      a: "그만 좀 찔러!",
      b: "따, 딱히 부끄러운 거 아니거든!",
      c: "또 찌르면 진짜 삐질 거야!",
    },
    bump: {
      a: "아야~",
      b: "으악, 머리 부딪힐 뻔했잖아!",
      c: "살살 던져 줘, Aibō~",
    },
    dizzy: {
      a: "으으… 어지러워…",
      b: "Aibō, 너무 높은 데서 놨잖아!",
    },
    working: {
      a: "음… 어떻게 처리할지 고민 중이야~",
      b: "열심히 진행하고 있어, 잠깐만 기다려 줘~",
      c: "서두르지 마, Aibō, 나한테 맡겨~",
    },
    batch_working: {
      a: "풀파워로 번역 중이야!",
      b: "하나씩 차근차근 진행 중~",
      c: "흥, 이 정도 일괄 번역쯤이야 식은 죽 먹기지!",
    },
    tips: {
      search_model: {
        a: "💡 검색 모델을 설정하면 웹 검색으로 더 똑똑하게 도울 수 있어~",
        b: "💡 검색 모델만 붙여 주면 고유명사랑 배경 설정도 훨씬 정확하게 찾아줄게!",
      },
      media_model: {
        a: "💡 Gemini 등을 미디어 모델로 설정하면 영상·음성 번역이 훨씬 더 좋아져~",
        b: "💡 미디어 모델을 Gemini로 설정해 주면 영상·음성 인식도 훨씬 정확하게 해줄게!",
      },
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_agent_page>;
