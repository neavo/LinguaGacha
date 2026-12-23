export const vi_vn_agent_page = {
  document: {
    conversation: "Cuộc trò chuyện",
    open: "Mở",
    save_as: "Lưu thành",
  },
  link: {
    copy: "Sao chép liên kết",
    copy_selection: "Sao chép đoạn đã chọn",
    jump_to_anchor: "Nhảy tới vị trí",
  },
  function_models: {
    title: "Mô hình phụ",
  },
  title: "AGENT",
  thinking: "Suy nghĩ",
  thinking_active: "Đang suy nghĩ",
  diagram: {
    render_failed: "Không vẽ được sơ đồ. Đang hiển thị mã Mermaid …",
  },
  markdown: {
    copy_code: "Sao chép mã",
    download_code: "Tải mã xuống",
    copy_table: "Sao chép bảng",
    download_table: "Tải bảng xuống",
    download_diagram: "Tải sơ đồ xuống",
    copy_format: "Sao chép dạng {format}",
    download_format: "Tải xuống dạng {format}",
  },
  image: { title: "Hình ảnh" },
  loading: "Đang khôi phục phiên …",
  empty: {
    message: "「Aibō」, tiếp theo mình làm gì nào  ( •̀ ᗜ •́ )つ▱",
    suggestions: {
      capabilities: "Giới thiệu khả năng của bạn",
      roleplay: "Bắt đầu nhập vai",
      extract_terminology: "Giúp tôi trích xuất thuật ngữ",
      translate_full_text: "Giúp tôi dịch toàn bộ văn bản",
      review_translation: "Giúp tôi rà soát và sửa bản dịch",
    },
  },
  input: {
    placeholder: "Mô tả tác vụ, hoặc gõ @ để chọn kỹ năng hay lệnh …",
    empty_project_placeholder: "Thả tệp hoặc thư mục cần dịch vào đây …",
    edit_assistant_placeholder: "Sửa phản hồi của mô hình …",
    newline: "Xuống dòng",
  },
  mention: {
    files: {
      workspace: "Tệp trong không gian làm việc",
      upload: "Tải lên",
      items: "{COUNT} mục",
      loading: "Đang tải danh sách tệp …",
      error: "Tải danh sách tệp thất bại …",
    },
    groups: { files: "Tệp", skills: "Kỹ năng", instructions: "Lệnh" },
    instructions: {
      export_translation: {
        description:
          "Dùng bản dịch có sẵn trong dự án để xuất tài liệu, phụ đề, tệp game và các kết quả khác",
      },
      update_file: {
        title: "Cập nhật tệp",
        description: "Cập nhật tệp mà vẫn giữ bản dịch, dùng khi truyện hoặc game có nội dung mới",
        request:
          "Dùng các tệp sau để cập nhật tệp tương ứng trong dự án và giữ nguyên bản dịch đã có:",
      },
      change_game_font: {
        description: "Đổi phông chữ để hỗ trợ thêm ngôn ngữ hoặc hiển thị chữ đẹp hơn",
        font_file: "Tệp phông chữ:",
        game_path: "Đường dẫn game:",
        request:
          "Đổi phông chữ của game sang phông đích theo các quy tắc sau:\n1. Nếu không chỉ định tệp phông chữ, dùng phông của ứng dụng\n2. Nếu không chỉ định đường dẫn game, đổi game của dự án hiện tại\n3. Chỉ hỏi người dùng khi thật sự không xác định được tác vụ cần gì",
      },
      compact_context: {
        title: "Nén ngữ cảnh",
        description: "Nén lịch sử tin nhắn để giải phóng dung lượng ngữ cảnh",
        unnecessary: "Chưa có lịch sử tin nhắn nào cần nén",
      },
    },
    no_matches: "Không có mục phù hợp …",
  },
  annotation: {
    add: "Thêm ghi chú",
    selected_text: "Văn bản",
    user_comment: "Ghi chú",
    comment_placeholder: "Ghi chú cho đoạn đã chọn …",
  },
  context_usage_warning: "Ngữ cảnh sắp được nén",
  usage: {
    input: "Đầu vào",
    output: "Đầu ra",
    cache_hit_rate: "Tỷ lệ trúng cache",
    context_window: "Cửa sổ ngữ cảnh",
  },
  question: {
    remaining: "Còn {time}",
    custom: "Tùy chỉnh",
    custom_placeholder: "Nhập câu trả lời của bạn …",
  },
  compaction: {
    running: "Đang nén ngữ cảnh",
    success: "Nén ngữ cảnh thành công",
    error: "Nén ngữ cảnh thất bại",
    stopped: "Đã dừng nén ngữ cảnh",
    retry: "Nén ngữ cảnh thất bại · Bấm để thử lại",
  },
  action: {
    help: "Trợ giúp",
    fork: "Tách nhánh",
    send: "Gửi",
    stop: "Dừng",
    applying: "Đang áp dụng thay đổi dự án, không thể dừng cho tới khi xong",
    new_task: "Tác vụ mới",
    add_file: "Tệp",
    common_instructions: "Lệnh",
    continue: "Tiếp tục",
    edit: "Sửa",
    copy: "Sao chép",
    copied: "Đã sao chép",
    follow_latest: "Theo dõi mới nhất",
  },
  editing: {
    user: "Đang sửa tin nhắn của bạn",
    assistant: "Đang sửa phản hồi của mô hình",
    queue: "Đang sửa tin nhắn trong hàng chờ",
  },
  queue: {
    send_now: "Gửi ngay",
    sending: "Đang gửi",
    delete: "Xóa tin nhắn",
    full: "Hàng chờ tin nhắn đã đầy · {count}/{limit}",
  },
  confirm: {
    fork: "Xác nhận tạo cuộc trò chuyện mới bằng cách tách nhánh từ phản hồi này?",
    new_task: "Xác nhận bắt đầu tác vụ trò chuyện mới và xóa nội dung cuộc trò chuyện hiện tại …?",
    thinking_off:
      "Khi tắt chế độ suy nghĩ của mô hình, AGENT sẽ kém thông minh đi rất nhiều. Xác nhận tiếp tục …?",
  },
  status: {
    question: "Câu hỏi",
    running: "Đang xử lý",
    success: "Hoàn thành",
    error: "Thất bại",
    stopped: "Đã dừng",
  },
  doing: { current: "Đang làm" },
  tool: {
    input: "Đầu vào",
    output: "Đầu ra",
  },
  subagent: {
    empty: "Chưa có tác tử phụ",
    back_to_conversation: "Quay lại cuộc trò chuyện",
    work_dir: "Thư mục làm việc",
    personas: {
      yuzu: "Yuzu",
      serena: "Serena",
      rin: "Rin",
      ruri: "Ruri",
    },
  },
  round: {
    no_message_text: "Không có nội dung tin nhắn",
    running: "Đang xử lý · {duration}",
    success: "Hoàn thành · {duration}",
    error: "Thất bại · {duration}",
    stopped: "Đã dừng · {duration}",
  },
  upload: { failed: "Tải lên thất bại", image_limit: "Mỗi tin nhắn chứa tối đa {count} ảnh" },
  file_saved: "Đã lưu tệp",
  error: {
    invalid_file_path: "Đường dẫn tệp không hợp lệ …",
    question: "Không gửi được lựa chọn của bạn. Hãy thử lại …",
    restore: "Không khôi phục được phiên. Hãy thử lại …",
    connection: "Mất kết nối. Đang chờ kết nối lại …",
    send: "Không gửi được tin nhắn. Bản nháp vẫn được giữ lại …",
    continue: "Không tiếp tục được tác vụ. Hãy thử lại …",
    queue_send: "Chưa gửi được tin nhắn lúc này. Tin nhắn vẫn nằm trong hàng chờ …",
    stop: "Không dừng được tác vụ. Hãy thử lại …",
    compact: "Không nén được ngữ cảnh. Hãy thử lại …",
  },
  unavailable: {
    restoring: "Đang khôi phục phiên",
    runtime_busy: "Đang có tác vụ khác chạy",
    settling: "Đang hoàn tất tác vụ hiện tại",
  },
  star_prompt: {
    action: "✨ Tặng sao nhé! ( •̀ ᗜ •́ )つ✮",
    description:
      "Ngôi sao nhỏ ✨ của bạn có ý nghĩa rất lớn với LinguaGacha …!\nNếu thấy hữu ích, hãy bấm Star trên trang dự án GitHub nhé …!",
    never_remind: "Không nhắc lại",
    open_github: "Tới GitHub",
  },
  mascot: {
    celebrate: {
      a: "Hoàn thành nhiệm vụ!",
      b: "Xong hết rồi, Aibō~",
      c: "Hừm, dễ như trở bàn tay!",
      d: "Giao cho mình là chuẩn rồi!",
    },
    happy: {
      a: "Ưm… xoa đầu thêm một cái nữa cũng được",
      b: "Sao thế, Aibō~",
      c: "Hehe~",
    },
    pout: {
      a: "Này, đừng chọc mình nữa!",
      b: "M-mình đâu có đỏ mặt!",
      c: "Chọc nữa là mình dỗi thật đấy, hừ!",
    },
    bump: {
      a: "Ái chà~",
      b: "Ui, suýt thì cụng đầu rồi!",
      c: "Ném mình nhẹ tay thôi chứ, Aibō~",
    },
    dizzy: {
      a: "Ư… quay mòng mòng hết cả rồi…",
      b: "Aibō, thả cao quá đi mất!",
    },
    working: {
      a: "Ưm… để mình nghĩ cách làm tốt nhất nhé~",
      b: "Đang làm cẩn thận đây, chờ chút nhé~",
      c: "Đừng vội, Aibō, cứ giao cho mình~",
    },
    batch_working: {
      a: "Đang dịch hết công suất!",
      b: "Từng mục một, tiến triển rất ổn nhé~",
      c: "Hừm, từng này dịch hàng loạt có là gì đâu!",
    },
    tips: {
      search_model: {
        a: "💡 Cài mô hình tìm kiếm để mình tra cứu trên mạng và làm được nhiều việc hơn nhé~",
        b: "💡 Có mô hình tìm kiếm, mình sẽ dịch tên nhân vật và thiết lập thế giới chuẩn hơn nhiều!",
      },
      media_model: {
        a: "💡 Đặt Gemini hoặc mô hình tương tự làm mô hình nghe nhìn để xử lý âm thanh & video tốt hơn nhé~",
        b: "💡 Đặt mô hình nghe nhìn là Gemini, mình sẽ nhận diện âm thanh & video chính xác hơn nhiều!",
      },
    },
  },
} as const;
