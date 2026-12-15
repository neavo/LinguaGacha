import { useEffect } from "react";
import { dismiss_toast, push_progress_toast } from "./desktop-toast";

/** 将模态加载提示绑定到声明式读取生命周期，结束或卸载时释放原任务。 */
export function useModalProgressToast(active: boolean, message: string): void {
  useEffect(() => {
    if (!active) return;
    const id = push_progress_toast({ message, presentation: "modal" });
    return () => dismiss_toast(id);
  }, [active, message]);
}
