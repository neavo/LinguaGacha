import { zh_cn_text_replacement_page } from "../zh-CN/text-replacement-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_text_replacement_page = {
  fields: {
    replacement: "Thay bằng",
  },
  rule: {
    regex: "Biểu thức chính quy",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_text_replacement_page>;
