import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const ja_jp_model_page = {
  antigravity: {
    configure: "クリックして設定",
    checking: "確認中 …",
    setup_instruction:
      "まず Antigravity CLI をインストールしてログインしてください …\nその後 LinguaGacha を再起動して Antigravity プロバイダーを有効化してください …",
  },
  auth: {
    open_login_page: "ログインページを開く",
    copy_link: "リンクをコピー",
    copied: "コピーしました",
    success: "ログインしました",
    login: "クリックしてログイン",
    logout: "ログアウト",
  },
  title: "モデル管理",
  category: {
    search: {
      description:
        "内蔵のウェブ検索プロバイダーで、設定すると AGENT がタスクに必要な情報を自動で調べられます",
    },
    llm_preset: {
      description: "アプリに組み込まれた専用モデルプロバイダーで、{USAGES} として使用できます",
    },
    llm_user: {
      description: "自分で管理する汎用モデルプロバイダーで、{USAGES} として使用できます",
    },
  },
  action: {
    open_download_page: "ダウンロードページを開く",
    settings: "設定",
    reset: "リセット",
    delete: "削除",
    delete_model: "モデルを削除",
    copy: "複製",
    edit: "編集",
    add_manual: "手動入力",
    add_from_list: "一覧から選択",
    concurrency_limit: "並列制限",
    advanced_settings: "詳細設定",
    test: "テスト",
    test_model: "モデルをテスト",
  },
  dialog: {
    selector: {
      search_placeholder: "絞り込み …",
      empty: "有効なデータがありません …",
      added: "追加済み",
    },
  },
  confirm: {
    logout: { description: "ログアウトしますか …?" },
    delete: {
      description: "プロバイダーを削除しますか …?",
    },
    delete_model: {
      description: "モデルを削除しますか …?",
    },
    reset: {
      description: "プロバイダーをリセットしますか …?",
    },
  },
  feedback: {
    search_api_key_not_configured: "先にこの検索プロバイダーの API キーを設定してください。",
    protocol_changed_check_api_url:
      "プロトコルを切り替えました。API URL の変更が必要か確認してください …",
    delete_last_provider: "少なくとも 1 つのプロバイダーが必要です …",
    delete_last_model: "少なくとも 1 つのモデルが必要です …",
    agent_limits_adjusted: "設定値が無効なため、利用できる値に自動調整しました …",
    api_url_required: "API アドレスを入力してください",
    api_key_invalid: "API キーを 1 行で入力してください",
    model_id_required: "モデル ID を入力してください",
    model_id_duplicated: "モデル ID が重複しています",
    integer_range_invalid: "{MIN} から {MAX} までの整数を入力してください",
    decimal_range_invalid: "{MIN} から {MAX} までの数値を入力してください",
    json_format_error: "JSON の形式が無効です。有効な JSON オブジェクトを入力してください …",
    test_failed: "モデルのテストに失敗しました。しばらくしてから再試行してください …",
  },
  fields: {
    docs: { title: "公式ドキュメント" },
    protocol: {
      title: "API プロトコル",
      description: "このプロバイダーで使用するリクエストプロトコル",
    },
    models: {
      title: "モデル一覧",
      auto: "自動",
    },
    speed: {
      ultrafast: "UltraFast",
      default_description: "速度レベルを指定せず、プラットフォームの既定設定を使用します。",
      title: "速度レベル",
      description:
        "モデルの速度レベルを設定します。実際に適用されるかどうかはプロバイダーが決定し、適用時には追加料金が発生します。",
      standard: "標準",
      fast: "高速",
      default: "既定のまま",
    },
    context_window: {
      title: "モデルのコンテキストウィンドウ",
      description:
        "モデル固有の属性です。誤設定はエラーになるため慎重に設定してください（単位：Token、0 = 自動）",
    },
    max_output_tokens: {
      title: "モデルの最大出力長",
      description:
        "モデル固有の属性です。誤設定はエラーになるため慎重に設定してください（単位：Token、0 = 自動）",
    },
    name: {
      title: "表示名",
      description: "アプリ内での識別に使用します",
      placeholder: "表示名を入力 …",
    },
    api_url: {
      title: "API アドレス",
      description: "実際のリクエスト {URL}",
      placeholder: "API アドレスを入力 …",
    },
    api_key: {
      title: "API キー",
      description: "この接続先の API キーを入力します",
      placeholder: "API キーを入力 …",
    },
    model_id: {
      title: "モデル ID",
      description: "プロバイダーへ送信するリモートモデル ID",
      placeholder: "モデル ID を入力 …",
    },
    thinking: {
      title: "思考レベル",
      description: "モデルの思考動作を設定します。思考時間と消費量に影響します",
    },
    input_token_limit: {
      title: "一括翻訳タスクのチャンクサイズ",
      description: "各タスクで送信する原文の長さを制御します（単位：Token）",
    },
    output_token_limit: {
      title: "一括リクエストタスクの出力上限",
      description:
        "モデル劣化による無限出力での一括リクエスト・翻訳キュー詰まりを防ぎます（単位：Token、0 = 自動）",
    },
    rpm_limit: {
      title: "1 分あたりのリクエスト上限（RPM）",
      description: "1 分あたりのリクエスト数を制限します。0 = 自動",
    },
    concurrency_limit: {
      title: "同時タスク数の上限",
      description: "同時実行するタスク数を制限します。0 = 自動",
    },
    top_p: {
      title: "top_p",
      description:
        "慎重に設定してください。値が不適切だと結果の異常やリクエストエラーにつながります",
    },
    temperature: {
      title: "temperature",
      description:
        "慎重に設定してください。値が不適切だと結果の異常やリクエストエラーにつながります",
    },
    extra_headers: {
      title: "カスタムリクエストヘッダー",
      description:
        "リクエストヘッダーのパラメーターを設定します。値が不適切だと結果の異常やリクエストエラーにつながります",
      placeholder: '例：{"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "カスタムリクエストボディ",
      description:
        "リクエストボディのパラメーターを設定します。値が不適切だと結果の異常やリクエストエラーにつながります",
      placeholder: '例：{"seed": 42}',
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_model_page>;
