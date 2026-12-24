import { pipeline } from "node:stream/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { createZipArchive, ZipEntry } from "node:zlib";

import { read_zip_members } from "../../file/shared/zip-members";
import { ProjectAssetPathIndex } from "../../../shared/project/project-asset-paths";
import { is_portable_relative_path } from "../../../shared/utils/file-name";
import { default_native_fs as fs } from "../../../native/native-fs";
import { rename } from "../../../native/workspace-fs";

/** 只回收本次已取得的暂存路径，清理失败时保留原始错误。 */
async function discard_package(
  temporary: string,
  recursive: boolean,
  cause: unknown,
): Promise<never> {
  try {
    await fs.remove_async(temporary, { recursive, force: true });
  } catch (cleanup) {
    throw new AggregateError([cause, cleanup], "Package operation and cleanup failed.", { cause });
  }
  throw cause;
}

/** 旧包只经过容器校验并原子展开，领域 skill 决定如何解释成员。 */
export async function unpack(source: string, directory: string): Promise<{ members: string[] }> {
  source = path.resolve(source);
  directory = path.resolve(directory);
  if (await fs.entry_exists_async(directory))
    throw Object.assign(new Error("Package output directory already exists"), { code: "EEXIST" });
  await fs.make_dir_async(path.dirname(directory));
  const temporary = `${directory}.${randomUUID()}.tmp`;
  await fs.make_dir_exclusive(temporary);
  try {
    const members = read_zip_members(fs.read_file(source), source);
    for (const [name, member] of members) {
      const output = path.join(temporary, name);
      await pipeline(Readable.from(member.contentIterator()), fs.create_write_stream(output));
    }
    await rename(temporary, directory, { overwrite: false });
    return { members: [...members.keys()] };
  } catch (error) {
    return discard_package(temporary, true, error);
  }
}

/** 当前领域材料已经由调用方校验；这里只按稳定路径流式封装。 */
export async function pack(
  directory: string,
  output: string,
): Promise<{ output_path: string; members: number }> {
  directory = path.resolve(directory);
  output = path.resolve(output);
  if (await fs.entry_exists_async(output))
    throw Object.assign(new Error("Package output already exists"), { code: "EEXIST" });
  const files = collect_files(directory);
  const paths = new ProjectAssetPathIndex();
  for (const file of files) paths.add(file.member);
  const temporary = `${output}.${randomUUID()}.tmp`;
  await fs.make_dir_async(path.dirname(output));
  const handle = await fs.open_file(temporary, "wx");
  try {
    // 压缩不占用目标锁，所有写入和句柄关闭完成后才竞争正式路径。
    {
      await using file = handle;
      await pipeline(createZipArchive(stream_entries(files)), file.createWriteStream());
    }
    await rename(temporary, output, { overwrite: false });
    return { output_path: output, members: files.length };
  } catch (error) {
    return discard_package(temporary, false, error);
  }
}

/** 条目轮到序列化时才打开源文件，避免大包同时占用全部文件句柄。 */
function* stream_entries(files: readonly { member: string; path: string }[]): Generator<ZipEntry> {
  for (const file of files)
    yield ZipEntry.createStream(file.member, fs.create_read_stream(file.path), {
      method: "store",
    });
}

/** 只收录真实普通文件；链接和设备文件不能把包目录扩到外部。 */
function collect_files(root: string, directory = root): Array<{ member: string; path: string }> {
  const entries = fs.read_dirents(directory).sort((a, b) => a.name.localeCompare(b.name));
  const files: Array<{ member: string; path: string }> = [];
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collect_files(root, file));
    else if (entry.isFile()) {
      const member = path.relative(root, file).split(path.sep).join("/");
      if (!is_portable_relative_path(member)) throw new Error("Invalid package path: " + member);
      files.push({ member, path: file });
    } else throw new Error(`Unsupported package member: ${entry.name}`);
  }
  return files;
}
