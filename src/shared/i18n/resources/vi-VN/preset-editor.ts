import { zh_cn_preset_editor } from "../zh-CN/preset-editor";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_preset_editor = {
  action: {
    apply: "Nhập",
    cancel_default: "Bỏ mẫu mặc định",
    delete: "Xóa mẫu",
    rename: "Đổi tên",
    save: "Lưu mẫu",
    set_default: "Đặt làm mẫu mặc định",
  },
  confirm: {
    delete: {
      description: "Xác nhận xóa mẫu …?",
    },
    overwrite: {
      description: "Xác nhận ghi đè mẫu …?",
    },
  },
  dialog: {
    name_placeholder: "Nhập tên mẫu …",
  },
  feedback: {
    exists: "Tệp đã tồn tại",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_preset_editor>;
