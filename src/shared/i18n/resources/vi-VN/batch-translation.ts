import { zh_cn_batch_translation } from "../zh-CN/batch-translation";
import type { LocaleMessageSchema } from "../../types";
export const vi_vn_batch_translation = {
  menu: {
    progress: "Tiến độ",
    tooltip: "Dịch văn bản nguồn sang ngôn ngữ đích",
  },
  summary: {
    translation: { running: "Đang dịch hàng loạt", stopping: "Đang dừng dịch hàng loạt" },
    request: { running: "Đang gửi yêu cầu hàng loạt", stopping: "Đang dừng gửi yêu cầu hàng loạt" },
    mixed: { running: "Đang chạy tác vụ hàng loạt", stopping: "Đang dừng tác vụ hàng loạt" },
    empty: "Không có tác vụ",
    stopping: "Đang dừng",
    detail_tooltip: "Bấm để xem chi tiết",
  },
  detail: {
    waveform_title: "Tốc độ thời gian thực",
    provider: "Nhà cung cấp",
    custom_thinking: "Tùy chỉnh",
    elapsed_time: "Đã chạy",
    remaining_time: "Còn lại",
    average_speed: "Tốc độ trung bình",
    input_tokens: "Token đầu vào",
    reasoning_tokens: "Token suy luận",
    output_tokens: "Token đầu ra",
    active_requests: "Tác vụ đang chạy",
  },
  feedback: {
    stats_refresh_failed: "Làm mới thống kê dịch của dự án thất bại …",
    done: "Đã dịch xong …",
    stopped: "Đã dừng dịch …",
    ended: "Đã kết thúc dịch …",
    retry_exhausted: "{count} mục vẫn thất bại sau nhiều lần thử lại nên đã bị bỏ qua …",
    keys_retry_wait: "Lỗi API. Tự động thử lại sau {seconds} giây. Đã thử lại {count} lần …",
    keys_retry_running: "Lỗi API. Đang thử lại …",
    start_failed: "Khởi động tác vụ dịch thất bại …",
    stop_failed: "Dừng tác vụ hàng loạt thất bại …",
    reset_all_failed: "Đặt lại toàn bộ tiến độ dịch thất bại …",
  },
  confirm: {
    reset_all_description: "Xác nhận đặt lại tiến độ dịch của toàn bộ dự án …?",
    stop_description: "Xác nhận dừng các tác vụ hàng loạt hiện tại …?",
  },
  action: { stop: "Dừng" },
} satisfies LocaleMessageSchema<typeof zh_cn_batch_translation>;
