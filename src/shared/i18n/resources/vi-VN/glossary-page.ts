import { zh_cn_glossary_page } from "../zh-CN/glossary-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_glossary_page = {
  title: "Thuật ngữ",
  toggle: {
    tooltip:
      "Đưa bảng thuật ngữ vào prompt để định hướng bản dịch, giữ thuật ngữ thống nhất và sửa đúng thuộc tính nhân vật",
  },
  fields: {
    translation: "Bản dịch",
    info: "Ghi chú",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_glossary_page>;
