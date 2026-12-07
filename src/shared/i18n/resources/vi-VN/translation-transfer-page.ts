import { zh_cn_translation_transfer_page } from "../zh-CN/translation-transfer-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_translation_transfer_page = {
  title: "Chuyển bản dịch",
  fields: {
    source: { title: "Dự án nguồn" },
    base: { title: "Dự án gốc" },
    mode: {
      title: "Chế độ chuyển",
      fill: "Điền",
      overwrite: "Ghi đè",
      fill_description: "Khi xung đột, giữ bản dịch trong dự án gốc",
      overwrite_description: "Khi xung đột, dùng bản dịch từ dự án nguồn",
    },
  },
  action: { start: "Tạo dự án mới" },
  feedback: {
    result: "Đã điền {FILLED} · Đã thay {REPLACED} · Không khớp {UNMATCHED}",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_translation_transfer_page>;
