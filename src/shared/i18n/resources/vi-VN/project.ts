import { en_us_project } from "../en-US/project";
import type { zh_cn_project } from "../zh-CN/project";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_project = {
  temporary: { name: "Chưa đặt tên" },
  language: {
    short: en_us_project.language.short,
    title: "Ngôn ngữ dự án",
    source_description: "Đặt ngôn ngữ của văn bản đầu vào",
    target_description: "Đặt ngôn ngữ của văn bản đầu ra",
  },
  create: {
    title: "Tạo dự án",
    loading_toast: "Đang tạo dự án …",
    success: "Đã tạo dự án …",
    default_preset_loaded: "Đã tải mẫu mặc định: {NAMES} …",
    default_presets: {
      glossary: "Thuật ngữ",
      text_preserve: "Bảo vệ văn bản",
      pre_translation_replacement: "Thay thế trước khi dịch",
      post_translation_replacement: "Thay thế sau khi dịch",
      translation_prompt: "Prompt dịch",
    },
  },
  open: {
    title: "Mở dự án",
    drop_title: "Bấm hoặc kéo tệp .lg vào",
    loading_toast: "Đang tải dự án …",
    remove_unavailable: "Hiện chưa thể xóa dự án này khỏi danh sách gần đây. Hãy thử lại sau …",
    newer_app_version_description:
      "Tệp này dành cho ứng dụng phiên bản <emphasis>v{VERSION}</emphasis>. Mở bằng phiên bản cũ hơn có thể làm hỏng dữ liệu. Xác nhận tiếp tục …?",
    missing_file_description: "Tệp dự án không hợp lệ. Xác nhận xóa khỏi danh sách …?",
  },
  rename: "Đổi tên dự án",
  close: {
    action: "Đóng",
    confirm: "Xác nhận đóng dự án hiện tại …?",
    failed: "Đóng dự án thất bại. Hãy thử lại sau …",
  },
  preview: {
    file_count: "Số tệp",
    files: "{COUNT} tệp",
    created_at: "Ngày tạo",
    updated_at: "Cập nhật lần cuối",
    progress: "Tiến độ",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_project>;
