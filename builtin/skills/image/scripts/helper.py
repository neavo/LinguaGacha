"""常驻 Python 图像命令入口：负责进程控制管道、推理运行时生命周期与命令分发。"""

import json
import os
import sys
import traceback
from pathlib import Path

import cv2

# 隔离模式不含脚本目录，从技能目录导入同包阶段模块。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import compose
import edit
import prepare
import scan

cv2.setNumThreads(1)  # 页间由线程池并发，关闭 OpenCV 内部多线程避免线程超订。

# 供 Node `inference.mjs` 经 stdin 分发的图像命令表。
COMMANDS = {
    "scan": scan.scan,
    "inspect_page": edit.inspect_page,
    "prepare": prepare.prepare,
    "edit_regions": edit.edit_regions,
    "text_layout": compose.text_layout,
    "text_output": compose.text_output,
}


def send(**message):
    """标准输出每行一个事件。命令结果在所有推理任务结束后发送。"""
    print(
        json.dumps(message, ensure_ascii=False, allow_nan=False),
        file=control,
        flush=True,
    )


def main():
    """同一进程逐条处理命令，只有推理命令需要按需导入 ORT。"""
    runtime = None  # 跨命令复用的视觉推理运行时，首个推理命令到达时懒初始化。
    try:
        for line in sys.stdin:
            job = json.loads(line)
            if "runtime" in job and runtime is None:
                from ort_runtime import VisionRuntime

                runtime = VisionRuntime(**job["runtime"], send=send)
            result = COMMANDS[job["command"]](job["args"], runtime)
            if "runtime" in job and (summary := runtime.take_summary()):
                result["runtime"] = summary
            send(result=result)
    finally:
        if runtime is not None:
            runtime.close()


if __name__ == "__main__":
    # Agility SDK 会直接向文件描述符 1 写诊断。保留原管道发 JSON，再把原生日志转到 stderr。
    control = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8")
    os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
    try:
        main()
    except Exception as error:
        traceback.print_exc()
        try:
            send(error=str(error))
        except OSError:  # 宿主已关闭管道时不再以 BrokenPipeError 覆盖原始异常。
            pass
        raise SystemExit(1) from error
