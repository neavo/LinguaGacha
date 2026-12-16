import type { zh_cn_agent_page } from "../zh-CN/agent-page";
import type { LocaleMessageSchema } from "../../types";
export const ja_jp_agent_page = {
  document: {
    conversation: "会話",
    open: "開く",
    save_as: "名前を付けて保存",
  },
  link: {
    copy: "リンクをコピー",
    copy_selection: "選択したテキストをコピー",
    jump_to_anchor: "アンカーに移動",
  },
  function_models: {
    title: "サブモデル",
  },
  title: "AGENT",
  thinking: "思考過程",
  thinking_active: "思考中",
  diagram: {
    render_failed: "図を表示できませんでした。Mermaid ソースを表示しています …",
  },
  markdown: {
    copy_code: "コードをコピー",
    download_code: "コードをダウンロード",
    copy_table: "表をコピー",
    download_table: "表をダウンロード",
    download_diagram: "図をダウンロード",
    copy_format: "{format} としてコピー",
    download_format: "{format} としてダウンロード",
  },
  image: { title: "画像" },
  loading: "セッションを復元中 …",
  empty: {
    message: "「あいぼう」、次は何をしようか  ( •̀ ᗜ •́ )つ▱",
    suggestions: {
      capabilities: "できることを紹介して",
      roleplay: "ロールプレイを始めて",
      extract_terminology: "用語を抽出して",
      translate_full_text: "全文を翻訳して",
      review_translation: "訳文を校正して",
    },
  },
  input: {
    placeholder: "タスクを入力するか、@ でスキルや指示を選択 …",
    empty_project_placeholder: "翻訳したいファイルやフォルダーをここにドロップ …",
    edit_assistant_placeholder: "モデルの返信を編集 …",
    newline: "改行",
  },
  mention: {
    files: {
      workspace: "ワークスペースファイル",
      upload: "アップロード",
      items: "{COUNT} 件",
      loading: "ファイル一覧を読み込み中 …",
      error: "ファイル一覧の読み込みに失敗しました …",
    },
    groups: { files: "ファイル", skills: "スキル", instructions: "指示" },
    instructions: {
      export_translation: {
        description:
          "プロジェクト内の既存の訳文を使って、文書、字幕、ゲームファイルなどの翻訳成果物をエクスポート",
      },
      update_file: {
        title: "ファイルを更新",
        description: "訳文を保ったままファイルを更新します。小説やゲームの内容更新などに",
        request:
          "以下のファイルでプロジェクト内の対応するファイルを更新し、既存の訳文を保持してください：",
      },
      change_game_font: {
        description: "フォントを変更して、より多くの言語に対応したり表示品質を高めたりします",
        font_file: "フォントファイル：",
        game_path: "ゲームのパス：",
        request:
          "以下のルールに従って、ゲームのフォントを目標のフォントに変更してください：\n1、フォントファイルが指定されていない場合はアプリのフォントを使用する\n2、ゲームのパスが指定されていない場合は現在のプロジェクトに対応するゲームを変更する\n3、タスクの要件をどうしても自分で判断できない場合はユーザーに質問する",
      },
      compact_context: {
        title: "コンテキストを圧縮",
        description: "履歴メッセージを圧縮し、使用可能なコンテキスト容量を空けます",
        unnecessary: "圧縮できる履歴メッセージはまだありません",
      },
    },
    no_matches: "一致する項目がありません …",
  },
  annotation: {
    add: "コメントを追加",
    selected_text: "テキスト",
    user_comment: "コメント",
    comment_placeholder: "選択したテキストへのコメントを入力 …",
  },
  context_usage_warning: "まもなくコンテキストを自動圧縮します",
  usage: {
    input: "入力",
    output: "出力",
    cache_hit_rate: "キャッシュヒット率",
    context_window: "コンテキストウィンドウ",
  },
  approval: {
    manual: "手動承認",
    auto: "自動承認",
    manual_short: "手動承認",
    auto_short: "自動承認",
    tooltip: "書き込み権限の承認モード",
    title: "プロジェクトデータを書き込み中",
    summary: {
      files: "ファイル {count} 件",
      items: "項目データ {count} 件",
      glossary: "用語ルール {count} 件",
      text_preserve: "テキスト保護ルール {count} 件",
      pre_replacement: "翻訳前置換ルール {count} 件",
      post_replacement: "翻訳後置換ルール {count} 件",
      knowledge: "プロジェクトナレッジ {count} 件",
      prompts: "カスタムプロンプト {count} 件",
    },
    reject: "拒否",
    allow_once: "今回の書き込みを許可",
  },
  decision: {
    remaining: "残り {time}",
    custom: "カスタム",
    custom_placeholder: "回答を入力 …",
  },
  compaction: {
    running: "コンテキストを圧縮中",
    success: "コンテキストを圧縮しました",
    error: "コンテキストを圧縮できませんでした",
    stopped: "コンテキスト圧縮を停止しました",
    retry: "コンテキストを圧縮できませんでした · クリックして再試行",
  },
  action: {
    help: "ヘルプ",
    fork: "分岐",
    send: "送信",
    stop: "停止",
    applying: "プロジェクトの変更を適用中です。完了するまで停止できません",
    new_task: "新しいタスク",
    add_file: "ファイルを追加",
    common_instructions: "指示",
    continue: "続ける",
    edit: "編集",
    copy: "コピー",
    copied: "コピーしました",
    follow_latest: "最新を追従",
  },
  editing: {
    user: "メッセージを編集中",
    assistant: "モデルの返信を編集中",
    queue: "待機中のメッセージを編集中",
  },
  queue: {
    send_now: "今すぐ送信",
    sending: "送信中",
    delete: "メッセージを削除",
    full: "メッセージキューが満杯です · {count}/{limit}",
  },
  confirm: {
    fork: "この返信から分岐して新しい会話を作成しますか？",
    new_task: "新しい会話タスクを開始し、現在の会話内容を消去しますか …?",
    thinking_off:
      "モデルの思考をオフにすると AGENT のタスク遂行能力が大きく低下します。続けますか …?",
  },
  status: {
    question: "質問",
    running: "処理中",
    success: "完了",
    error: "失敗",
    stopped: "停止済み",
  },
  doing: { current: "作業中" },
  tool: {
    input: "入力",
    output: "出力",
  },
  round: {
    no_message_text: "メッセージ本文なし",
    running: "処理中 {duration}",
    success: "完了 · {duration}",
    error: "失敗 · {duration}",
    stopped: "停止済み · {duration}",
  },
  upload: {
    failed: "アップロードに失敗",
    image_limit: "1 件のメッセージで送信できる画像は {count} 枚までです",
  },
  file_saved: "ファイルを保存しました",
  error: {
    invalid_file_path: "無効なファイルパス …",
    decision: "回答を送信できませんでした。再試行してください …",
    restore: "セッションを復元できませんでした。再試行してください …",
    connection: "接続が切れました。再接続を待っています …",
    send: "送信できませんでした。下書きは保持されています …",
    continue: "続行できませんでした。再試行してください …",
    queue_send: "メッセージを今すぐ送信できませんでした。キューに保持されています …",
    stop: "停止できませんでした。再試行してください …",
    approval_mode: "書き込みの承認モードを更新できませんでした。再試行してください …",
    compact: "コンテキストを圧縮できませんでした。再試行してください …",
  },
  unavailable: {
    restoring: "セッションを復元中",
    runtime_busy: "別のタスクが実行中です",
    settling: "現在のタスクを終了中",
  },
  star_prompt: {
    action: "✨ スターをちょうだい ( •̀ ᗜ •́ )つ✮",
    description:
      "あなたの小さなスター ✨ は LinguaGacha にとってとても大切です …!\n使いやすいと感じたら、GitHub プロジェクトページで Star を点けてね …!",
    never_remind: "今後表示しない",
    open_github: "GitHub へ移動",
  },
  mascot: {
    celebrate: {
      a: "大成功だよ！",
      b: "終わったよ、あいぼう～",
      c: "ふふん、朝飯前だよ！",
      d: "わたしに任せて正解だったでしょ！",
    },
    happy: {
      a: "むぅ…もう少し撫でてもいいよ",
      b: "なによ、あいぼう～",
      c: "えへへ～",
    },
    pout: {
      a: "もう、つつかないで！",
      b: "べ、別に照れてないし！",
      c: "またつついたら無視するんだから！",
    },
    bump: {
      a: "あわわ～",
      b: "うわっ、頭ぶつけるところだったよ！",
      c: "もっと優しく投げてよ、あいぼう～",
    },
    dizzy: {
      a: "うぅ…目が回るよぉ…",
      b: "あいぼう、高すぎるよぉ！",
    },
    working: {
      a: "うーん…どう進めるのがいいかな～",
      b: "ちゃんと進めてるよ、少し待っててね～",
      c: "焦らないで、あいぼう、わたしに任せて～",
    },
    batch_working: {
      a: "全力で翻訳中だよ！",
      b: "どんどん進めてるよ～",
      c: "ふふん、これくらいのバッチ処理は余裕だよ！",
    },
    tips: {
      search_model: {
        a: "💡 検索モデルを設定すると、ネット検索でもっと頼りになるよ～",
        b: "💡 検索モデルを持たせてくれたら、訳名や背景設定ももっと正確に調べられるよ！",
      },
      media_model: {
        a: "💡 音声・動画モデルに Gemini などを設定すると、もっとうまく仕上げられるよ～",
        b: "💡 音声・動画モデルを Gemini にしてくれたら、聞き取りがもっと正確になるよ！",
      },
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_agent_page>;
