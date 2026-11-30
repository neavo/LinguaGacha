import { PythonSession } from "./python-syntax";
import assert from "node:assert/strict";
import type { FileFormatServiceConfig } from "../file-format-types";
import {
  GAME_METADATA_MEMBER,
  type GameFiles,
  type GameAssetAdapter,
  type GameOutput,
} from "../shared/game/format";
import type { RenpyCandidate, RenpyString } from "./extract";
import { RENPY_SCRIPT_MEMBER } from "./member";
import { patch_script, type RenpyChange } from "./patch";
import { read_renpy_format_metadata } from "./profile";
import {
  group_export_items,
  lookup_text,
  member_error,
  merge_strings,
  read_export_member,
  read_scripts,
  read_strings,
  renpy_read_results,
  table_key,
} from "./read";
import {
  renpy_language_script,
  renpy_string_entry,
  RENPY_LANGUAGE_FILE,
  RENPY_STRINGS_FILE,
  RENPY_GENERATED_MARKER,
} from "./generated";
import { escape_renpy_percent } from "./python";
import { read_export_font, renpy_font_outputs, renpy_game_fonts } from "./font";
import { export_renpy_tl } from "./tl";

/** 统一检查离线资产的格式元数据。读取时保留其原字节供公共条目记录身份。 */
function read_metadata(input: GameFiles) {
  const member = input.get(GAME_METADATA_MEMBER);
  assert(member, "Missing Ren'Py format metadata; import the game again");
  const bytes = member.contentSync();
  return { bytes, metadata: read_renpy_format_metadata(bytes) };
}

/** 一个适配器服务全部 Ren’Py 资产，每次读写操作独享自己的语义状态。 */
export function create_renpy_adapter(config?: FileFormatServiceConfig): GameAssetAdapter {
  return {
    scope: "asset",
    file_type: "RENPY",
    has_metadata: true,
    /** 离线读取复用导入的成员分析与条目组装。 */
    async read_asset(input, signal) {
      const { bytes, metadata } = read_metadata(input);
      using session = await PythonSession.create();
      const scripts = await read_scripts(
        input.keys(),
        (name) => input.get(name)!.content(),
        metadata.python_major === 2,
        session,
        signal,
      );
      return renpy_read_results(scripts, metadata, bytes);
    },
    /** 先确认条目归属，两种导出再各自应用引擎的写回规则。 */
    export_files(input, items, signal, context) {
      const { metadata } = read_metadata(input);
      const grouped = group_export_items(input, context.file_path, items, metadata.common);
      if (config?.renpy?.mode === "tl")
        return export_renpy_tl(input, grouped, metadata, config, context, signal);
      return {
        kind: "overwrite",
        outputs: export_overwrite(input, grouped, metadata, signal, context.game_files, config),
      };
    },
  };
}

/**
 * 先验证身份并确定实际改动，只有改动需要时才读取全局字符串表。
 * 只有含已完成条目的成员完整分析，其余成员按原字节输出。
 */
async function* export_overwrite(
  input: GameFiles,
  { groups, commons }: ReturnType<typeof group_export_items>,
  metadata: ReturnType<typeof read_renpy_format_metadata>,
  signal: AbortSignal,
  game_files: readonly string[],
  config?: FileFormatServiceConfig,
): AsyncGenerator<GameOutput> {
  const { old_substitutions, scripts_incomplete } = metadata;
  const python2 = metadata.python_major === 2;
  const members = [...input].filter(([name]) => name !== GAME_METADATA_MEMBER);

  // 原稿表只读取一次：已分析成员贡献片段，其余成员只读取字符串表节点。
  const fragments = new Map<string, readonly RenpyString[]>();
  let table_read: Promise<ReadonlyMap<string, RenpyString>> | undefined;
  const read_table = async (): Promise<ReadonlyMap<string, RenpyString>> => {
    assert(scripts_incomplete !== true, "Incomplete Ren'Py string table prevents writeback");
    const table = new Map<string, RenpyString>();
    for (const [name, entry] of members) {
      if (!RENPY_SCRIPT_MEMBER.test(name)) continue;
      signal.throwIfAborted();
      let strings = fragments.get(name);
      if (!strings) {
        try {
          strings = await read_strings(entry.contentSync(), signal);
        } catch (cause) {
          signal.throwIfAborted();
          throw member_error(name, cause);
        }
      }
      const conflict = merge_strings(table, strings);
      if (conflict !== undefined)
        throw new Error("Conflicting Ren'Py string table: " + name + " / " + conflict);
    }
    fragments.clear(); // 完整表接管字符串，片段只服务首次读取。
    return table;
  };
  /** 本次导出共用一次全表读取及其失败结果。 */
  const table = () => (table_read ??= read_table());
  let languages: Map<string, RenpyString[]> | undefined; // 其他语言条目按原文索引，供改键后的映射。
  const additions = new Map<string, RenpyString>(); // 本轮新增映射与原稿表分别保存。
  /** 新映射同时与原稿和本轮映射核对，避免生成引擎无法加载的重复键。 */
  const add_string = async (entry: RenpyString, member: string) => {
    const key = table_key(entry.language, entry.old);
    const prior = additions.get(key) ?? (await table()).get(key);
    assert(
      !prior || prior.text === entry.text,
      `Conflicting generated Ren'Py string: ${entry.language ?? "None"} / ${entry.old}: ${prior?.text} / ${entry.text} (${member})`,
    );
    if (!prior) additions.set(key, entry);
  };

  using session = await PythonSession.create();
  /** 正文和姓名共用编码与其他语言映射。译文质量由翻译流程负责，这里只保证写回正确。 */
  const write_member = async (
    name: string,
    bytes: Uint8Array,
    group: Parameters<typeof read_export_member>[2],
  ): Promise<Uint8Array> => {
    const { member, script, translations } = await read_export_member(
      name,
      bytes,
      group,
      python2,
      session,
      signal,
    );
    if (!table_read) fragments.set(name, script.strings);
    const changes: RenpyChange[] = [];
    // 相等比较先于百分号处理与映射登记，原文未变时不会被二次转义。
    const plan = async (candidate: RenpyCandidate, dst: string) => {
      if (dst === candidate.text) return;
      // 旧式替换以整个 store 为映射，只有 `%%` 与命名记号成立，其余 `%` 须转义。
      const text =
        old_substitutions && (candidate.usage === "say" || candidate.usage === "menu")
          ? escape_renpy_percent(dst)
          : dst;
      if (text === candidate.text) return;
      changes.push({ candidate, text });
      if (candidate.usage === "string" || candidate.usage === "code") return;
      if (!languages) {
        const index = new Map<string, RenpyString[]>();
        for (const string of (await table()).values()) {
          if (string.language === null) continue;
          const entries = index.get(string.old) ?? [];
          entries.push(string);
          index.set(string.old, entries);
        }
        languages = index;
      }
      const original_key = lookup_text(candidate.text, candidate.usage, old_substitutions);
      const new_key = lookup_text(text, candidate.usage, old_substitutions);
      for (const string of languages.get(original_key) ?? [])
        await add_string({ language: string.language, old: new_key, text: string.text }, name);
    };
    for (const { item, candidate, speaker } of translations) {
      await plan(candidate, item.dst);
      if (speaker) await plan(speaker.candidate, speaker.text);
    }
    return patch_script(member, changes, [], session, signal);
  };

  for (const [name, entry] of members) {
    signal.throwIfAborted();
    const bytes = entry.contentSync();
    const group = groups.get(name);
    if (!group) {
      yield { name, bytes, kind: "original" };
      continue;
    }
    let output: Uint8Array;
    try {
      output = await write_member(name, bytes, group);
    } finally {
      session.clear();
    }
    yield { name, bytes: output, kind: "original" };
  }
  for (const item of commons)
    await add_string({ language: null, old: item.src, text: item.dst }, GAME_METADATA_MEMBER);

  let strings = RENPY_GENERATED_MARKER + "\n";
  for (const entry of additions.values()) {
    assert(
      entry.language === null || /^[A-Za-z_]\w*$/u.test(entry.language),
      "Invalid Ren'Py language identifier",
    );
    strings += `\ntranslate ${entry.language ?? "None"} strings:\n${renpy_string_entry(entry.old, entry.text)}\n`;
  }
  yield {
    name: RENPY_LANGUAGE_FILE,
    bytes: Buffer.from(renpy_language_script(null)),
    kind: "generated",
  };
  yield { name: RENPY_STRINGS_FILE, bytes: Buffer.from(strings), kind: "generated" };
  const font = await read_export_font(config, signal);
  if (font)
    for (const [name, bytes] of renpy_font_outputs(
      renpy_game_fonts(game_files),
      font,
      font.unicode_linebreak,
    ))
      yield { name, bytes, kind: "generated" };
}
