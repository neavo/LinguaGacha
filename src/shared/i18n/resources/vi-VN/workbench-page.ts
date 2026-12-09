import { zh_cn_workbench_page } from "../zh-CN/workbench-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_workbench_page = {
  unit: {
    item: "Mục",
  },
  table: {
    file_name: "Tên tệp",
    progress: "Tiến độ",
  },
  feedback: {
    no_valid_file: "Không có tệp hợp lệ nào để thêm",
  },
  action: {
    add_file: "Thêm",
    rename: "Đổi tên",
    reset: "Đặt lại dữ liệu tệp",
    translation_task: "Dịch",
    start_translation: "Bắt đầu dịch",
    reset_all_tooltip: "Đặt lại dữ liệu dịch về trạng thái ban đầu",
  },
  dialog: {
    start_translation: {
      agent_recommended: "Nên dùng AGENT để có bản dịch chất lượng cao hơn …!",
      agent_required:
        "Dự án này có dữ liệu phức tạp, bắt buộc phải do AGENT xử lý. Nên dùng AGENT để có bản dịch chất lượng cao hơn …!",
      translate_directly: "Dịch trực tiếp",
    },
    import_conflict: {
      description: "Phát hiện {COUNT} tệp trùng tên. Hãy chọn cách xử lý …",
    },
    inherit_import: {
      description: "Dùng bản dịch đã hoàn thành để điền vào các tệp vừa nhập …?",
      fill: "Điền",
      do_not_fill: "Không điền",
    },
    rename: {
      exists: "Đã có tệp hoặc thư mục cùng tên",
    },
    reset: {
      description: "Xác nhận đặt lại tệp đã chọn và toàn bộ mục dịch của nó …?",
    },
    delete: {
      description: "Xác nhận xóa tệp đã chọn và toàn bộ mục dịch của nó …?",
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_workbench_page>;
