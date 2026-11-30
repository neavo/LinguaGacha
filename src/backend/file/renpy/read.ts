import assert from "node:assert/strict";
import { create_checkpoint } from "./checkpoint";
import { create_item, type Item } from "../../../domain/item";
import { AppError } from "../../../shared/error";
import { resolve_output_item_name } from "../../../shared/item-name";
import { GAME_METADATA_MEMBER, type GameFiles, type GameReadResult } from "../shared/game/format";
import { read_compiled_values } from "./compiled";
import {
  extract_script,
  string_entry,
  type RenpyCandidate,
  type RenpyScript,
  type RenpyString,
} from "./extract";
import { member_digest, read_member, RENPY_SCRIPT_MEMBER, type RenpyMember } from "./member";
import { read_renpy_metadata } from "./item";
import { class_name } from "./pickle";
import type { RenpyFormatMetadata } from "./profile";
import { paragraph_text } from "./python";
import type { PythonSession } from "./python-syntax";
import { script_excluded } from "./script";

/** 跨成员保留的纯值摘要。完整编译图、代码上下文和写回坐标随成员释放。 */
export type RenpySummary = Readonly<
  Pick<RenpyScript, "strings" | "warnings" | "names"> & {
    digest: string; // 导入时记录原始字节摘要，供导出验证持久化条目。
    candidates: readonly Pick<RenpyCandidate, "key" | "text" | "usage">[];
  }
>;
/** 成员失败独立归集，可靠原稿继续参与资产固化。 */
export type RenpyScriptRead = Readonly<
  { name: string } & ({ ok: true; script: RenpySummary } | { ok: false; error: unknown })
>;

/** 字符串表按语言与引擎处理后的原文索引。 */
export const table_key = (language: string | null, original: string): string =>
  JSON.stringify([language, original]);
/** 按成员顺序合并字符串表片段。同键不同文本是冲突，返回首个冲突的原文。 */
export function merge_strings(
  table: Map<string, RenpyString>,
  strings: readonly RenpyString[],
): string | undefined {
  let conflict: string | undefined;
  for (const entry of strings) {
    const key = table_key(entry.language, entry.old),
      prior = table.get(key);
    if (prior && prior.text !== entry.text) conflict ??= entry.old;
    else table.set(key, entry);
  }
  return conflict;
}
/** 菜单百分号与段落标记使用引擎处理后的字符串表键。 */
export function lookup_text(text: string, usage: string, old_substitutions: boolean): string {
  if (usage === "paragraph") return paragraph_text(text);
  return usage === "menu" && old_substitutions ? text.replaceAll("%%", "%") : text;
}
/** 成员无法读取时保留原始原因，提示恢复受支持的编译原稿。 */
export const member_error = (name: string, cause: unknown): Error =>
  new Error("Cannot index Ren'Py member " + name + "; restore a supported original compiled file", {
    cause,
  });

/**
 * 新建导入和离线读取按成员顺序提取编译脚本。`inspect` 在释放成员图之前读取导入所需信息。
 */
export async function read_scripts(
  names: Iterable<string>,
  read_bytes: (name: string) => Promise<Uint8Array>,
  python2: boolean,
  session: PythonSession,
  signal?: AbortSignal,
  inspect?: (name: string, member: RenpyMember) => Promise<void>,
): Promise<RenpyScriptRead[]> {
  const result: RenpyScriptRead[] = [];
  for (const name of names) {
    signal?.throwIfAborted();
    if (!RENPY_SCRIPT_MEMBER.test(name)) continue;
    try {
      const member = await read_member(await read_bytes(name), python2, signal);
      const script = await extract_script(member, session, signal);
      await inspect?.(name, member);
      result.push({
        name,
        ok: true,
        script: {
          ...script,
          digest: member_digest(member.bytes),
          candidates: script.candidates.map(({ key, text, usage }) => ({ key, text, usage })),
        },
      });
    } catch (cause) {
      signal?.throwIfAborted();
      result.push({ name, ok: false, error: member_error(name, cause) });
    } finally {
      session.clear();
    }
  }
  return result;
}

/** 导出只为全表依赖读取字符串表节点，不做候选提取、姓名分析或用途分类。 */
export async function read_strings(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<RenpyString[]> {
  const graph = await read_compiled_values(bytes, signal);
  const excluded = await script_excluded([{ graph }], signal);
  const checkpoint = create_checkpoint(signal);
  const strings: RenpyString[] = [];
  for (const node of graph.nodes) {
    const pause = checkpoint();
    if (pause) await pause;
    if (
      node.kind === "object" &&
      !excluded.has(node) &&
      class_name(node) === "renpy.ast.TranslateString"
    )
      strings.push(string_entry(node));
  }
  return strings;
}

/** 汇总全局字符串表并组装条目：已有基础语言条目拥有译文，避免同一显示文本产生两个写入口。 */
export function renpy_read_results(
  scripts: readonly RenpyScriptRead[],
  metadata: RenpyFormatMetadata,
  metadata_bytes: Uint8Array,
): GameReadResult[] {
  const table = new Map<string, RenpyString>();
  const conflicts = new Map<string, Error>();
  let table_complete = metadata.scripts_incomplete !== true;
  for (const entry of scripts) {
    if (!entry.ok) {
      table_complete = false;
      continue;
    }
    const conflict = merge_strings(table, entry.script.strings);
    if (conflict === undefined) continue;
    table_complete = false;
    conflicts.set(
      entry.name,
      new Error("Conflicting Ren'Py string table: " + entry.name + " / " + conflict),
    );
  }
  // 基础语言表接管显示原文的默认条目，导出身份不依赖此选择。
  const redirected = (text: string, usage: string): boolean =>
    usage !== "string" &&
    usage !== "code" &&
    table.has(table_key(null, lookup_text(text, usage, metadata.old_substitutions)));
  const results: GameReadResult[] = scripts.map((entry): GameReadResult => {
    if (!entry.ok) return entry;
    const conflict = conflicts.get(entry.name);
    if (conflict) return { name: entry.name, ok: false, error: conflict };
    const { name: file, script } = entry;
    const candidates = new Map(script.candidates.map((candidate) => [candidate.key, candidate]));
    /** 字符串表接管正文或姓名时，姓名继续使用独立条目的写入口。 */
    const dialogue_name = (key: string) => {
      const name_key = script.names.get(key);
      if (!name_key) return undefined;
      const dialogue = candidates.get(key)!,
        name = candidates.get(name_key)!;
      return redirected(dialogue.text, dialogue.usage) || redirected(name.text, name.usage)
        ? undefined
        : name;
    };
    const hidden = new Set(
      [...script.names.keys()].flatMap((key) => {
        const name = dialogue_name(key);
        return name ? [name.key] : [];
      }),
    );
    return {
      name: file,
      ok: true,
      read: {
        items: script.candidates
          .filter(
            (candidate) =>
              (table_complete || candidate.usage === "string" || candidate.usage === "code") &&
              !redirected(candidate.text, candidate.usage) &&
              !hidden.has(candidate.key),
          )
          .map((candidate, row) =>
            create_item({
              file_type: "RENPY",
              file_path: file,
              row,
              src: candidate.text,
              name_src: dialogue_name(candidate.key)?.text ?? null,
              status: candidate.usage === "code" ? "RULE_SKIPPED" : "NONE",
              extra_field: {
                renpy: {
                  internal_file_path: file,
                  digest: script.digest,
                  usage: candidate.usage,
                  key: candidate.key,
                },
              },
            }),
          ),
        warnings: script.warnings.map(({ code, ...diagnostic }) => ({
          code,
          file_path: file,
          diagnostics: [diagnostic],
        })),
      },
    };
  });
  let common_digest: string | undefined; // 仍写入已有的条目摘要字段，没有公共条目时无需计算。
  results.push({
    name: GAME_METADATA_MEMBER,
    ok: true,
    read: {
      warnings: [],
      items: (table_complete ? (metadata.common ?? []) : [])
        .filter((original) => !table.has(table_key(null, original)))
        .map((original, row) =>
          create_item({
            file_type: "RENPY",
            file_path: GAME_METADATA_MEMBER,
            row,
            src: original,
            extra_field: {
              renpy: {
                internal_file_path: GAME_METADATA_MEMBER,
                digest: (common_digest ??= member_digest(metadata_bytes)),
                usage: "common",
                key: original,
              },
            },
          }),
        ),
    },
  });
  return results;
}

type LocatedItem = { item: Item; digest: string };

/** 用同一次元数据读取确认条目归属，并按固化成员组织已完成的译文。 */
export function group_export_items(
  input: GameFiles,
  file_path: string,
  items: readonly Item[],
  common: RenpyFormatMetadata["common"],
) {
  const groups = new Map<string, Map<string, LocatedItem>>();
  const commons: Item[] = [];
  const common_keys = new Set(common);
  const seen_common = new Set<string>();
  for (const item of items) {
    const location = read_renpy_metadata(item.extra_field);
    const { internal_file_path: file, key } = location;
    if (!input.has(file))
      throw new AppError("file.invalid_structure", { public_details: { file: file_path } });
    if (item.status !== "PROCESSED") continue;
    if (file === GAME_METADATA_MEMBER) {
      // 公共条目用原文直接查表，整份元数据的字节变化不影响已确认的查询键。
      assert(key === item.src && common_keys.has(key), "Ren'Py common original changed");
      assert(!seen_common.has(key), "Duplicate Ren'Py translation coordinate");
      seen_common.add(key);
      if (item.dst !== item.src) commons.push(item);
    } else {
      const group = groups.get(file) ?? new Map<string, LocatedItem>();
      assert(!group.has(key), "Duplicate Ren'Py translation coordinate");
      group.set(key, { item, digest: location.digest });
      groups.set(file, group);
    }
  }
  return { groups, commons };
}

/** 字节摘要绑定编译语句身份。正文与姓名复用同一轮原稿提取。 */
export async function read_export_member(
  file: string,
  bytes: Uint8Array,
  group: ReadonlyMap<string, LocatedItem>,
  python2: boolean,
  session: PythonSession,
  signal: AbortSignal,
) {
  const digest = member_digest(bytes);
  for (const entry of group.values())
    assert(entry.digest === digest, "Ren'Py original digest changed: " + file);
  const member = await read_member(bytes, python2, signal);
  const script = await extract_script(member, session, signal);
  const candidates = new Map(script.candidates.map((candidate) => [candidate.key, candidate]));
  const translations = Array.from(group, ([key, { item }]) => {
    const candidate = candidates.get(key);
    assert(
      candidate && candidate.text === item.src,
      "Ren'Py candidate changed; reparse the original asset",
    );
    if (!item.name_src) return { item, candidate };
    // 历史工程可能没有姓名字段，只有已记录的姓名随正文写回。
    const speaker = candidates.get(script.names.get(candidate.key) ?? "");
    assert(speaker && speaker.text === item.name_src, "Ren'Py speaker original changed");
    return {
      item,
      candidate,
      speaker: { candidate: speaker, text: resolve_output_item_name(item)! },
    };
  });
  return { member, script, translations };
}
