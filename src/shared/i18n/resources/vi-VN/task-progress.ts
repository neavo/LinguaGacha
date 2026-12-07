import { zh_cn_task_progress } from "../zh-CN/task-progress";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_task_progress = {
  total_lines: "Tổng",
  translation_completed: "Đã dịch xong",
  translation_pending: "Chờ dịch",
  translation_skipped: "Không cần dịch",
  line: "{status} - {count} dòng",
} satisfies LocaleMessageSchema<typeof zh_cn_task_progress>;
