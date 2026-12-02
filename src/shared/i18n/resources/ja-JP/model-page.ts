import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";
export const ja_jp_model_page = {
  antigravity: {
    missing: "Antigravity CLI をインストールし、agy を PATH に追加してください。",
    configure: "クリックして設定",
    checking: "確認中 …",
    connected: "Antigravity CLI に接続しました",
    setup_instruction:
      "アプリは ACP 経由でローカルの Antigravity CLI を直接呼び出します …\nAntigravity CLI をインストールしてログインし、アプリを再起動してください …",
    login: "ターミナルで agy または agy acp --login を実行してログインし、再確認してください。",
    account_version: "Antigravity CLI v{VERSION}",
  },
  auth: {
    open_login_page: "ログインページを開く",
    copy_link: "リンクをコピー",
    copied: "コピーしました",
    success: "クリックしてログイン …",
    login: "クリックしてログイン",
    logout: "ログアウト",
  },
  title: "モデル管理",
  category: {
    preset: { description: "アプリ内蔵のプリセットモデル" },
    custom: { description: "API キーまたはローカルアドレスで接続するモデル" },
  },
  copy_name: "{NAME}_コピー",
  action: {
    recheck: "再確認",
    open_download_page: "ダウンロードページを開く",
    view_usage: "利用状況を確認",
    reset: "モデルをリセット",
    delete: "モデルを削除",
    copy: "複製",
    basic_settings: "基本設定",
    advanced_settings: "詳細設定",
    input: "入力",
    fetch: "取得",
    test: "テスト",
  },
  dialog: {
    selector: {
      search_placeholder: "絞り込み …",
      empty: "有効なデータがありません …",
    },
  },
  confirm: {
    logout: { description: "ログアウトしますか …?" },
    delete: {
      description: "モデルを削除しますか …?",
    },
    reset: {
      description: "モデルをリセットしますか …?",
    },
  },
  feedback: {
    copy_success: "{NAME} を複製しました",
    delete_last_one: "マイモデルには少なくとも 1 つのモデルが必要です",
    agent_limits_adjusted: "設定値が無効なため、利用できる値に自動調整しました …",
    json_format_error: "JSON の形式が無効です。有効な JSON オブジェクトを入力してください …",
    test_failed: "モデルのテストに失敗しました。しばらくしてから再試行してください …",
  },
  fields: {
    account: {
      title: "アカウント情報",
      description: "現在のアカウントは {ACCOUNT} です",
      disconnected: "ログインしていません",
    },
    protocol: {
      title: "API プロトコル",
      description: "このモデル設定で使用するリクエストプロトコル",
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
      title: "コンテキストウィンドウ",
      description: "AGENT タスクにのみ適用。0 = 自動",
    },
    max_output_tokens: {
      title: "最大出力長",
      description: "AGENT タスクにのみ適用。0 = 自動",
    },
    name: {
      title: "表示名",
      description: "アプリ内でこのモデル設定を見分けるための名前です",
      placeholder: "表示名を入力 …",
    },
    api_url: {
      title: "API アドレス",
      description: "下の URL が正しいか、/v1 の不足や余分な追加などがないか、よく確認してください",
      placeholder: "API アドレスを入力 …",
    },
    api_key: {
      title: "API キー",
      description: "この接続先の API キーを入力します",
      placeholder: "API キーを入力 …",
    },
    model_id: {
      title: "モデル ID",
      description: "現在のモデル ID は {MODEL} です",
      placeholder: "モデル ID を入力 …",
    },
    thinking: {
      title: "思考レベル",
      description: "モデルの思考動作を設定します。思考時間と消費量に影響します",
    },
    input_token_limit: {
      title: "入力 Token 上限",
      description: "各タスクの入力テキストの最大 Token 数",
    },
    output_token_limit: {
      title: "出力 Token 上限",
      description: "各タスクの出力テキストの最大 Token 数。0 = 自動",
    },
    rpm_limit: {
      title: "1 分あたりのリクエスト上限（RPM）",
      description: "このモデルに対する 1 分あたりのリクエスト数を制限します。0 = 自動",
    },
    concurrency_limit: {
      fixed_default: "0 にすると同時実行数は {COUNT} に固定されます。",
      title: "同時タスク数の上限",
      description: "このモデルで同時に実行するタスク数を制限します。0 = 自動",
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
