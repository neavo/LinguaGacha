import { zh_cn_function_settings_page } from "../zh-CN/function-settings-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_function_settings_page = {
  title: "Cài đặt chức năng",
  fields: {
    preceding_lines_threshold: {
      title: "Số mục ngữ cảnh phía trước",
      description:
        "Đặt số mục văn bản phía trước được gửi kèm làm ngữ cảnh trong mỗi tác vụ. Sẽ tốn thêm token. Tắt theo mặc định.",
    },
    following_lines_threshold: {
      title: "Số mục ngữ cảnh phía sau",
      description:
        "Đặt số mục văn bản phía sau được gửi kèm làm ngữ cảnh trong mỗi tác vụ. Sẽ tốn thêm token. Tắt theo mặc định.",
    },
    request_timeout: {
      title: "Thời gian chờ yêu cầu",
      description:
        "Thời gian chờ tối đa để mô hình trả lời, đơn vị giây. Quá thời gian mà chưa có trả lời thì tác vụ thất bại.",
    },
    project_save_mode: {
      title: "Nơi lưu dự án",
      description: "Đặt nơi lưu tệp dự án khi tạo dự án mới",
      options: {
        manual: "Chọn mỗi lần",
        fixed: "Thư mục cố định",
        source: "Cạnh tệp nguồn",
      },
    },
    translation_save_mode: {
      title: "Nơi xuất bản dịch",
      description: "Chọn nơi lưu bản dịch khi xuất",
      options: {
        manual: "Chọn mỗi lần",
        fixed: "Thư mục cố định",
        project: "Cạnh tệp dự án",
      },
    },
    output_folder_open_on_finish: {
      title: "Mở thư mục đầu ra sau khi xuất",
      description: "Tự động mở thư mục đầu ra sau khi xuất bản dịch thành công",
    },
    prompt_enhancement_enable: {
      title: "Tăng cường prompt",
      description:
        "Mô phỏng chuỗi suy luận để AI làm theo chỉ dẫn tốt hơn." +
        "\n" +
        "Tắt đi sẽ tiết kiệm chút token nhưng AI kém thông minh đi rõ rệt. Bật theo mặc định.",
    },
  },
  feedback: {
    preceding_lines_threshold_invalid:
      "Số mục ngữ cảnh phía trước phải là số nguyên từ 0 đến 9999999 …",
    following_lines_threshold_invalid:
      "Số mục ngữ cảnh phía sau phải là số nguyên từ 0 đến 9999999 …",
    request_timeout_invalid: "Thời gian chờ yêu cầu phải là số trong khoảng hợp lệ …",
    pick_directory_failed: "Chọn thư mục thất bại. Hãy chọn lại thư mục lưu cố định …",
  },
} satisfies LocaleMessageSchema<typeof zh_cn_function_settings_page>;
