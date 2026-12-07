import { zh_cn_log_window_page } from "../zh-CN/log-window-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_log_window_page = {
  title: "Nhật ký",
  history: {
    date: "Ngày nhật ký",
    expired: "Nhật ký của ngày này đã bị xóa",
  },
  level: {
    all: "Tất cả",
    debug: "Gỡ lỗi",
    info: "Thông tin",
    warning: "Cảnh báo",
    error: "Lỗi",
    fatal: "Nghiêm trọng",
  },
  fields: {
    time: "Thời gian",
    message: "Nội dung",
  },
  action: {
    return_to_top: "Về đầu trang",
  },
  search: {
    placeholder: "Tìm trong nhật ký đã tải…",
    clear: "Xóa",
    regex: "Regex",
    regex_tooltip_label: "Chế độ regex",
    regex_invalid: "Biểu thức chính quy không hợp lệ",
    scope: {
      label: "Phạm vi",
      tooltip_label: "Phạm vi nhật ký",
    },
  },
  detail: {
    title: "Chi tiết",
    previous: "Mục trước",
    next: "Mục sau",
    maximize: "Phóng to",
    minimize: "Thu nhỏ",
    empty: "Chọn một mục nhật ký để xem chi tiết …",
    loading: "Đang tải chi tiết nhật ký …",
    unavailable:
      "Chi tiết nhật ký đã được giải phóng khỏi bộ nhớ của tiến trình hiện tại. Hãy xem tệp nhật ký …",
    content: {
      source_text: "Nguyên văn",
      translated_text: "Bản dịch",
      error: "Chi tiết lỗi",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_log_window_page>;
