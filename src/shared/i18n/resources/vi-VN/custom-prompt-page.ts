import { zh_cn_custom_prompt_page } from "../zh-CN/custom-prompt-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_custom_prompt_page = {
  save: {
    discard: "Bỏ các thay đổi chưa lưu",
    waiting: "Hãy chờ tác vụ hiện tại xong rồi mới lưu …",
  },
  title: "Prompt tùy chỉnh",
  header: {
    description_html: "Thêm yêu cầu dịch như bối cảnh truyện, văn phong … bằng prompt tùy chỉnh",
  },
  section: {
    prefix_label: "Phần đầu cố định",
    suffix_label: "Phần cuối cố định",
  },
  confirm: {
    reset: {
      description: "Xác nhận đặt lại dữ liệu …?",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_custom_prompt_page>;
