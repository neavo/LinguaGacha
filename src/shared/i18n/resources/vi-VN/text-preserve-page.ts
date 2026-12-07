import { zh_cn_text_preserve_page } from "../zh-CN/text-preserve-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_text_preserve_page = {
  title: "Bảo vệ văn bản",
  mode: {
    label: "Chế độ bảo vệ văn bản",
    content_html:
      "Giữ nguyên các đoạn không nên dịch như mã, ký tự điều khiển, ký tự định dạng, tránh bị dịch sai" +
      "<br>" +
      "• Tắt - Không dùng quy tắc bảo vệ nào, để AI tự phán đoán và xử lý" +
      "<br>" +
      "• Thông minh - Tự nhận diện định dạng văn bản và engine game để chọn quy tắc bảo vệ phù hợp" +
      "<br>" +
      "• Tùy chỉnh - Bảo vệ phần văn bản khớp với <font color='darkgoldenrod'><b>Quy tắc regex</b></font> được cấu hình ở trang này",
    options: {
      off: "Tắt",
      smart: "Thông minh",
      custom: "Tùy chỉnh",
    },
  },
  fields: {
    note: "Ghi chú (chỉ để tham khảo, không có tác dụng)",
  },
  filter: {
    scope: {
      rule: "Quy tắc",
      note: "Ghi chú",
    },
  },
  feedback: {
    unknown_error: "Thao tác thất bại. Hãy thử lại sau …",
    mode_refresh_pending:
      "Đã cập nhật chế độ bảo vệ văn bản, bộ nhớ đệm hiệu đính vẫn đang làm mới. Hãy kiểm tra lại sau ít phút …",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_text_preserve_page>;
