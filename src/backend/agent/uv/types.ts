/** 宿主经 IPC 交给根脚本的 Python 数据根与随附 uv 路径。 */
export type UvConfiguration = Readonly<{ pythonRoot: string; uvExecutable: string }>;

/** `uv.python(..., { capture: true })` 返回的标准输出与错误文本。 */
export type UvPythonCaptureResult = Readonly<{ stdout: string; stderr: string }>;

/** 应用随附 uv 与共享 `.venv` Python 的工作区入口。 */
export interface UvApi {
  readonly directory: string; // 所有工程共用的 uv 工程绝对路径。
  missing(specs: readonly string[]): string[]; // 返回缺失或已安装版本不满足要求的依赖 spec。
  run(args: readonly string[]): Promise<void>; // 执行 uv 命令；管理依赖与同步自动排队，常规只读 run 免写锁。
  python(input: string | readonly string[], options?: Readonly<{ capture?: false }>): Promise<void>; // 直调 `.venv` Python（传字符串按 `-c` 执行），输出写入工具日志。
  python(
    input: string | readonly string[],
    options: Readonly<{ capture: true }>,
  ): Promise<UvPythonCaptureResult>; // 直调 `.venv` Python 并捕获 UTF-8 标准输出与错误。
}
