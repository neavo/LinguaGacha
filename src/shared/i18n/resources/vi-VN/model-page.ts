import type { zh_cn_model_page } from "../zh-CN/model-page";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_model_page = {
  antigravity: {
    configure: "Bấm để cấu hình",
    checking: "Đang kiểm tra …",
    setup_instruction:
      "Hãy cài Antigravity CLI và đăng nhập trước …\nSau đó khởi động lại LinguaGacha để kích hoạt nhà cung cấp Antigravity …",
  },
  auth: {
    open_login_page: "Mở trang đăng nhập",
    copy_link: "Sao chép liên kết",
    copied: "Đã sao chép",
    success: "Đã đăng nhập",
    login: "Bấm để đăng nhập",
    logout: "Đăng xuất",
  },
  title: "Quản lý mô hình",
  category: {
    search: {
      description:
        "Nhà cung cấp tìm kiếm web có sẵn; sau khi thiết lập, AGENT có thể tự tra cứu thông tin cần thiết cho tác vụ",
    },
    llm_preset: {
      description:
        "Nhà cung cấp mô hình chuyên dụng có sẵn trong ứng dụng, có thể dùng làm {USAGES}",
    },
    llm_user: {
      description: "Nhà cung cấp mô hình đa dụng do bạn quản lý, có thể dùng làm {USAGES}",
    },
  },
  action: {
    open_download_page: "Mở trang tải xuống",
    settings: "Cài đặt",
    reset: "Đặt lại",
    delete: "Xóa",
    delete_model: "Xóa mô hình",
    copy: "Nhân bản",
    edit: "Sửa",
    add_manual: "Nhập thủ công",
    add_from_list: "Chọn từ danh sách",
    concurrency_limit: "Giới hạn chạy đồng thời",
    advanced_settings: "Cài đặt nâng cao",
    test: "Kiểm tra",
    test_model: "Kiểm tra mô hình",
  },
  dialog: {
    selector: {
      search_placeholder: "Lọc …",
      empty: "Không có dữ liệu hợp lệ …",
      added: "Đã thêm",
    },
  },
  confirm: {
    logout: { description: "Xác nhận đăng xuất …?" },
    delete: {
      description: "Xác nhận xóa nhà cung cấp …?",
    },
    delete_model: {
      description: "Xác nhận xóa mô hình …?",
    },
    reset: {
      description: "Xác nhận đặt lại nhà cung cấp …?",
    },
  },
  feedback: {
    search_api_key_not_configured: "Hãy đặt khóa API cho nhà cung cấp tìm kiếm này trước.",
    protocol_changed_check_api_url:
      "Đã đổi giao thức. Hãy kiểm tra xem địa chỉ API có cần sửa không …",
    delete_last_provider: "Cần giữ lại ít nhất một nhà cung cấp …",
    delete_last_model: "Cần giữ lại ít nhất một mô hình …",
    agent_limits_adjusted: "Các thiết lập không hợp lệ đã được điều chỉnh về giá trị hợp lệ …",
    api_url_required: "Hãy nhập địa chỉ API",
    api_key_invalid: "Hãy nhập khóa API trên một dòng",
    model_id_required: "Hãy nhập ID mô hình",
    model_id_duplicated: "ID mô hình bị trùng",
    integer_range_invalid: "Hãy nhập số nguyên từ {MIN} đến {MAX}",
    decimal_range_invalid: "Hãy nhập số từ {MIN} đến {MAX}",
    json_format_error: "Sai định dạng JSON. Hãy nhập một đối tượng JSON hợp lệ …",
    test_failed: "Kiểm tra mô hình thất bại. Hãy thử lại sau …",
  },
  fields: {
    docs: { title: "Tài liệu chính thức" },
    protocol: {
      title: "Giao thức API",
      description: "Giao thức gửi yêu cầu mà nhà cung cấp này dùng",
    },
    models: {
      title: "Mô hình",
      auto: "Tự động",
    },
    speed: {
      ultrafast: "UltraFast",
      default_description: "Không chỉ định mức tốc độ, dùng mặc định của nền tảng.",
      title: "Mức tốc độ",
      description:
        "Đặt mức tốc độ của mô hình. Có hiệu lực hay không do nhà cung cấp quyết định, và sẽ tính thêm phí nếu có hiệu lực.",
      standard: "Chuẩn",
      fast: "Nhanh",
      default: "Giữ mặc định",
    },
    context_window: {
      title: "Cửa sổ ngữ cảnh của mô hình",
      description:
        "Thuộc tính vốn có của mô hình. Hãy đặt cẩn thận, giá trị sai có thể gây lỗi, đơn vị token, 0 = Tự động",
    },
    max_output_tokens: {
      title: "Độ dài đầu ra tối đa của mô hình",
      description:
        "Thuộc tính vốn có của mô hình. Hãy đặt cẩn thận, giá trị sai có thể gây lỗi, đơn vị token, 0 = Tự động",
    },
    name: {
      title: "Tên hiển thị",
      description: "Dùng để nhận diện trong ứng dụng",
      placeholder: "Nhập tên hiển thị …",
    },
    api_url: {
      title: "Địa chỉ API",
      description: "Địa chỉ yêu cầu {URL}",
      placeholder: "Nhập địa chỉ API …",
    },
    api_key: {
      title: "Khóa API",
      description: "Nhập khóa API của nhà cung cấp này",
      placeholder: "Nhập khóa API …",
    },
    model_id: {
      title: "ID mô hình",
      description: "ID mô hình từ xa gửi tới nhà cung cấp",
      placeholder: "Nhập ID mô hình …",
    },
    thinking: {
      title: "Mức suy nghĩ",
      description: "Cấu hình cách mô hình suy nghĩ, ảnh hưởng tới thời gian và lượng dùng",
    },
    input_token_limit: {
      title: "Kích thước mỗi phần khi dịch hàng loạt",
      description: "Độ dài văn bản gốc gửi đi trong mỗi tác vụ, đơn vị token",
    },
    output_token_limit: {
      title: "Giới hạn đầu ra khi gửi hàng loạt",
      description:
        "Ngăn đầu ra mất kiểm soát làm tắc hàng chờ gửi và dịch hàng loạt, đơn vị token, 0 = Tự động",
    },
    rpm_limit: {
      title: "Giới hạn yêu cầu mỗi phút (RPM)",
      description: "Giới hạn số yêu cầu mỗi phút của mô hình này, 0 = Tự động",
    },
    concurrency_limit: {
      title: "Giới hạn tác vụ đồng thời",
      description: "Giới hạn số tác vụ chạy đồng thời của mô hình này, 0 = Tự động",
    },
    top_p: {
      title: "top_p",
      description: "Hãy cẩn thận, giá trị sai có thể gây lỗi",
    },
    temperature: {
      title: "temperature",
      description: "Hãy cẩn thận, giá trị sai có thể gây lỗi",
    },
    extra_headers: {
      title: "Header yêu cầu tùy chỉnh",
      description:
        "Hãy đặt cẩn thận, giá trị sai có thể khiến kết quả bất thường hoặc yêu cầu bị lỗi",
      placeholder: 'Ví dụ: {"Authorization": "Bearer xxx"}',
    },
    extra_body: {
      title: "Body yêu cầu tùy chỉnh",
      description:
        "Hãy đặt cẩn thận, giá trị sai có thể khiến kết quả bất thường hoặc yêu cầu bị lỗi",
      placeholder: 'Ví dụ: {"seed": 42}',
    },
  },
} satisfies LocaleMessageSchema<typeof zh_cn_model_page>;
