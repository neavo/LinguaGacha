import { zh_cn_game_font_page } from "../zh-CN/game-font-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_game_font_page = {
  title: "Đổi phông chữ game",
  fields: {
    game: { title: "Game", description: "Bấm hoặc kéo tệp chạy game hay thư mục game vào" },
    font_file: {
      title: "Tệp phông chữ",
      description: "Bấm hoặc kéo tệp phông chữ vào",
      hint: "Hỗ trợ TTF",
    },
  },
  action: {
    pick_executable: "Chọn tệp chạy game",
    pick_directory: "Chọn thư mục game",
    start: "Đổi",
  },
  feedback: {
    inspect_failed: "Nhận diện thất bại …",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_game_font_page>;
