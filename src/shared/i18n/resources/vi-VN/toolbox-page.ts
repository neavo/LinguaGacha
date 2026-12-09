import { zh_cn_toolbox_page } from "../zh-CN/toolbox-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_toolbox_page = {
  title: "Hộp công cụ",
  entries: {
    game_font: {
      description: "Godot · RenPy · Tyrano · WOLFRPG · RPGMAKER MV/MZ",
    },
    translation_transfer: {
      description:
        "Chuyển bản dịch đã hoàn thành sang dự án khác, thường dùng khi truyện hoặc game cập nhật nội dung",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_toolbox_page>;
