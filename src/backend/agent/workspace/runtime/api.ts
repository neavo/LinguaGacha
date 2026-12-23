import { default_native_fs as native_fs } from "../../../../native/native-fs";
import { iterate_utf8_lf_lines } from "../../../../shared/utils/text-tool";
import { JsonTool } from "../../../../shared/utils/json-tool";
import type { PublicWorkspaceResource } from "./protocol";
import { AGENT_WORKSPACE_CONTRACT } from "../contract";
import type { bind_emit_image } from "../../tools/emit-image";
import type { bind_doing } from "../../tools/doing";
import { resolve_skill_subpath } from "./module-resolution";

const LF = 10;

/** 启动时由宿主注入的能力，技能目录映射只供解析使用。 */
type WorkspaceBindings = Readonly<{
  skillDirectories: Readonly<Record<string, string>>;
  userSkillDirectory: string; // 应用级可写技能根，独立于工程快照
  fontsDirectory: string; // 应用随附字体，只读
  modelsDirectory: string; // 多个工程复用的持久模型目录。
  // 手动归还仅用于已完成收尾的资源，其余由宿主随进程树回收。
  acquireResource: (resource: PublicWorkspaceResource) => Promise<() => Promise<void>>;
  emitImage: ReturnType<typeof bind_emit_image>;
  setDoing?: ReturnType<typeof bind_doing>; // 子代理受限模式下不注入
  restricted?: boolean; // 子代理受限模式：移除 `writeChanges` 与 `setDoing`
  workDirectory?: string; // 子代理专属可写目录的绝对路径
}>;

/** 按契约解析数据集入口路径，避免工作区脚本手工拼接和重复校验。 */
function resolve_dataset_path(name: string): string {
  const entry = Object.hasOwn(AGENT_WORKSPACE_CONTRACT.datasets, name)
    ? AGENT_WORKSPACE_CONTRACT.datasets[name]
    : undefined;
  if (entry === undefined) throw new TypeError(`Unknown workspace dataset: '${name}'.`);
  return entry.path;
}

/** 按契约解析变更清单入口路径。 */
function resolve_change_path(scope: string, operation: string): string {
  const group = Object.hasOwn(AGENT_WORKSPACE_CONTRACT.changes, scope)
    ? AGENT_WORKSPACE_CONTRACT.changes[scope]
    : undefined;
  const entry =
    group !== undefined && Object.hasOwn(group, operation) ? group[operation] : undefined;
  if (entry === undefined)
    throw new TypeError(`Unknown workspace change target: '${scope}.${operation}'.`);
  return entry.path;
}

/** 读取工程数据集：JSON 文件返回解析对象，JSONL 文件返回记录数组。 */
async function read_dataset(name: string): Promise<unknown> {
  const file = resolve_dataset_path(name);
  const text = await native_fs.read_text_file_async(file, "utf8");
  if (file.endsWith(".json")) return JSON.parse(text) as unknown;
  const rows: unknown[] = [];
  for (const line of text.split("\n")) {
    if (line.trim()) rows.push(JSON.parse(line) as unknown);
  }
  return rows;
}

/** 按 LF 流式逐行读取 JSONL 数据集，保留字段内 Unicode 分隔符，提前退出时释放流。 */
async function* iter_dataset(name: string): AsyncGenerator<unknown> {
  const file = resolve_dataset_path(name);
  if (file.endsWith(".json"))
    throw new TypeError(`Dataset '${name}' is JSON, not JSONL; use ws.readDataset('${name}').`);
  for await (const line of iterate_utf8_lf_lines(native_fs.create_read_stream(file))) {
    if (line.trim()) yield JSON.parse(line) as unknown;
  }
}

/** 将变更记录序列化为 JSONL 写入对应 `changes/` 清单，自动补建父目录。 */
async function write_changes(
  scope: string,
  operation: string,
  records: Iterable<unknown>,
  options?: Readonly<{ append?: boolean }>,
): Promise<number> {
  const file = resolve_change_path(scope, operation);
  // 先完成序列化，避免非法记录截断原清单或被当成空行丢弃。
  const lines: string[] = [];
  for (const record of records) lines.push(JsonTool.stringifyStrict(record) + "\n");
  if (options?.append) {
    if (!lines.length) return 0;
    // 脚本也可自行写入 JSONL，最后一行不一定带换行符。
    const last = native_fs.exists(file) ? native_fs.read_last_byte(file) : null;
    if (last !== null && last !== LF) lines[0] = "\n" + lines[0];
    native_fs.append_text_file(file, lines.join(""));
  } else await native_fs.write_file(file, lines.join(""));
  return lines.length;
}

/** 装配已初始化的公开能力，冻结 `ws` 外壳以保护绑定关系。 */
export function create_agent_workspace_runtime_api(
  bindings: WorkspaceBindings & { restricted: true },
): Readonly<{
  userSkillDirectory: string;
  fontsDirectory: string;
  modelsDirectory: string;
  acquireResource: WorkspaceBindings["acquireResource"];
  emitImage: WorkspaceBindings["emitImage"];
  workDirectory?: string;
  contract: typeof AGENT_WORKSPACE_CONTRACT;
  readDataset: typeof read_dataset;
  iterDataset: typeof iter_dataset;
  skillPath: (name: string, subpath?: string) => string;
}>;
export function create_agent_workspace_runtime_api(
  bindings: WorkspaceBindings & { restricted?: false | undefined },
): Readonly<{
  userSkillDirectory: string;
  fontsDirectory: string;
  modelsDirectory: string;
  acquireResource: WorkspaceBindings["acquireResource"];
  emitImage: WorkspaceBindings["emitImage"];
  setDoing?: ReturnType<typeof bind_doing>;
  contract: typeof AGENT_WORKSPACE_CONTRACT;
  readDataset: typeof read_dataset;
  iterDataset: typeof iter_dataset;
  writeChanges: typeof write_changes;
  skillPath: (name: string, subpath?: string) => string;
}>;
export function create_agent_workspace_runtime_api({
  skillDirectories,
  restricted,
  workDirectory,
  setDoing,
  ...rest
}: WorkspaceBindings) {
  const base = {
    ...rest,
    contract: AGENT_WORKSPACE_CONTRACT,
    readDataset: read_dataset,
    iterDataset: iter_dataset,
    skillPath: (name: string, subpath?: string) =>
      resolve_skill_subpath(skillDirectories, name, subpath),
  };
  if (restricted) {
    return Object.freeze({
      ...base,
      ...(workDirectory === undefined ? {} : { workDirectory }),
    });
  }
  return Object.freeze({
    ...base,
    writeChanges: write_changes,
    ...(setDoing === undefined ? {} : { setDoing }),
  });
}
