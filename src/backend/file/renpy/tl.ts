import assert from "node:assert/strict";
import { normalize_target_language_code, type TargetLanguageCode } from "../../../domain/language";
import type { FileFormatServiceConfig } from "../file-format-types";
import {
  GAME_METADATA_MEMBER,
  type GameExportContext,
  type GameFiles,
  type GameOutput,
} from "../shared/game/format";
import { create_checkpoint } from "./checkpoint";
import { read_export_font, renpy_game_fonts, renpy_tl_font_outputs } from "./font";
import {
  quote_renpy_say,
  renpy_language_script,
  renpy_string_entry,
  RENPY_GENERATED_MARKER,
  RENPY_LANGUAGE_FILE,
  RENPY_PACKAGE_STRINGS_SCRIPT,
} from "./generated";
import type { RenpyMember } from "./member";
import { attributes, class_name, resolve_node, type PickleNode } from "./pickle";
import type { RenpyFormatMetadata } from "./profile";
import { encode_python, escape_renpy_percent } from "./python";
import { PythonSession } from "./python-syntax";
import { lookup_text, read_export_member, type group_export_items } from "./read";
import { code_edge, node_children, node_text, node_value, renpy_arguments } from "./script";

const TL_LANGUAGES: Record<TargetLanguageCode, string> = {
  ZH: "schinese",
  "ZH-HANT": "tchinese",
  EN: "english",
  JA: "japanese",
  KO: "korean",
  RU: "russian",
  AR: "arabic",
  DE: "german",
  FR: "french",
  PL: "polish",
  ES: "spanish",
  IT: "italian",
  PT: "portuguese",
  HU: "hungarian",
  TR: "turkish",
  TH: "thai",
  ID: "indonesian",
  VI: "vietnamese",
};
const TL_REPORT = "renpy_tl_report.json";
type Location = { file: string; line: number | null };
type Gap = Location & { src: string; dst: string };
type Conflict = {
  kind: "string" | "say_id";
  key: string;
  candidates: { dst: string; count: number; locations: Location[] }[];
};
type SkippedSay = Gap & { reason: "missing_identifier" | "unrenderable_block" };
type Unmapped = Gap & { usage: "code"; write_mode: "text" | "source" };
type Candidate = { dst: string; locations: Location[]; originals?: readonly Gap[] };
type Candidates = Map<string, Map<string, Candidate>>;
type Dialogue = { identifier: string; statements: readonly PickleNode[] };
type SayTranslation = { text: string; speaker: string | undefined };

/** 同一运行时键和相同译文只输出一次，保留所有原稿位置供冲突报告使用。 */
function collect(candidates: Candidates, key: string, candidate: Candidate) {
  const group = candidates.get(key) ?? new Map<string, Candidate>();
  const match = group.get(candidate.dst);
  if (match) match.locations.push(...candidate.locations);
  else group.set(candidate.dst, candidate);
  candidates.set(key, group);
}

/** 引擎不允许同键多译，出现冲突时只记录候选。 */
function select(
  group: Map<string, Candidate>,
  key: string,
  kind: Conflict["kind"],
  conflicts: Conflict[],
) {
  if (group.size === 1) return group.values().next().value;
  conflicts.push({
    kind,
    key,
    candidates: [...group.values()].map(({ dst, locations }) => ({
      dst,
      count: locations.length,
      locations: locations.map(({ file, line }) => ({ file, line })),
    })),
  });
  return undefined;
}

/** 取出表达式源码，兼容直接文本和编译对象。 */
function expression(edge: PickleNode | undefined): string {
  return node_text(edge && code_edge(edge));
}

/** 同一条活动对白保留说话人表达式、属性、参数和尾缀。 */
function render_say(node: PickleNode, text: string, speaker?: string): string | undefined {
  const fields = attributes(node);
  const who = speaker === undefined ? expression(fields.get("who")) : encode_python(speaker);
  if (!who && node_value(fields.get("who")) !== null) return undefined;
  const permanent = node_children(fields.get("attributes")).map(node_text);
  const temporary = node_children(fields.get("temporary_attributes")).map(node_text);
  const args = renpy_arguments(fields.get("arguments"))?.map(
    ([prefix, edge]) => [prefix, expression(edge)] as const,
  );
  if (args?.some(([, source]) => !source)) return undefined;
  const with_ = expression(fields.get("with_"));
  const say = [
    who,
    ...permanent,
    ...(temporary.length ? ["@", ...temporary] : []),
    quote_renpy_say(text) +
      (args ? "(" + args.map(([prefix, source]) => prefix + source).join(", ") + ")" : ""),
    node_value(fields.get("interact")) === false ? "nointeract" : "",
    with_ && with_ !== "None" ? "with " + with_ : "",
  ]
    .filter(Boolean)
    .join(" ");
  return /[\r\n]/u.test(say) ? undefined : say;
}

/** 引擎保存的槽位 2 包装确定真实翻译 ID。槽位 1 的对白消费边仍服务旧工程。 */
async function index_script(member: RenpyMember, language: string, signal: AbortSignal) {
  const dialogues = new Map<number, Dialogue>();
  const string_keys = new Map<string, string>();
  const checkpoint = create_checkpoint(signal);
  for (const slot of member.slots)
    for (const node of slot.graph.nodes) {
      const pause = checkpoint();
      if (pause) await pause;
      if (node.kind !== "object" || member.excluded.has(node)) continue;
      const cls = class_name(node);
      if (
        cls !== "renpy.ast.TranslateString" &&
        cls !== "renpy.ast.Translate" &&
        cls !== "renpy.ast.TranslateSay"
      )
        continue;
      const fields = attributes(node);
      const script_language = fields.get("language");
      assert(
        node_value(script_language) === null || node_text(script_language) !== language,
        "Ren'Py language already exists in the original script: " + language,
      );
      if (cls === "renpy.ast.TranslateString") {
        const target = fields.get("new");
        if (target) string_keys.set(`${slot.slot}:${target.start}`, node_text(fields.get("old")));
      } else if (slot.slot === 2 && node_value(script_language) === null) {
        const identifier = node_text(fields.get("identifier"));
        if (!/^[\p{L}\p{N}_]+$/u.test(identifier)) continue;
        const statements =
          cls === "renpy.ast.TranslateSay"
            ? [node]
            : node_children(fields.get("block")).map(resolve_node);
        const dialogue = { identifier, statements };
        for (const statement of statements) {
          const kind = class_name(statement);
          if (kind !== "renpy.ast.Say" && kind !== "renpy.ast.TranslateSay") continue;
          const what = attributes(statement).get("what");
          if (what) dialogues.set(what.start, dialogue);
        }
      }
    }
  return { dialogues, string_keys };
}

/** 活动对白按块替换，未译对白及同块语句仍要按原顺序执行。 */
function render_dialogue(
  dialogue: Dialogue,
  changed: ReadonlyMap<number, SayTranslation>,
  old_substitutions: boolean,
): string | undefined {
  const lines: string[] = [];
  for (const node of dialogue.statements) {
    const fields = attributes(node);
    switch (class_name(node)) {
      case "renpy.ast.Say":
      case "renpy.ast.TranslateSay": {
        const what = fields.get("what");
        if (!what) return undefined;
        const translation = changed.get(what.start);
        const source = node_text(what);
        let text = translation?.text ?? source;
        if (old_substitutions && text !== source) text = escape_renpy_percent(text);
        const say = render_say(node, text, translation?.speaker);
        if (say === undefined) return undefined;
        lines.push(say);
        break;
      }
      case "renpy.ast.UserStatement": {
        // 带子块的自定义语句需要其解析器和缩进结构，不能只回放首行。
        const line = node_text(fields.get("line"));
        if (!line.trim() || /[\r\n]/u.test(line) || node_children(fields.get("block")).length)
          return undefined;
        lines.push(line);
        break;
      }
      default:
        return undefined;
    }
  }
  return lines.join("\n");
}

/** 从同一份固化原稿生成可直接加载的语言包，以及交付目录之外的缺口清单。 */
export async function export_renpy_tl(
  input: GameFiles,
  items: ReturnType<typeof group_export_items>,
  metadata: RenpyFormatMetadata,
  config: FileFormatServiceConfig,
  context: GameExportContext,
  signal: AbortSignal,
) {
  const target = normalize_target_language_code(config.target_language);
  assert(target !== null, "Invalid Ren'Py target language");
  const language = TL_LANGUAGES[target];
  const directory = `game/tl/${language}/`;
  assert(
    ![...input.keys(), ...context.game_files].some((file) =>
      file.toLowerCase().startsWith(directory),
    ),
    "Ren'Py language directory already exists in the original game: " + directory,
  );
  const conflicts: Conflict[] = [],
    unmapped: Unmapped[] = [],
    skipped_say: SkippedSay[] = [];
  const blocks: Candidates = new Map(),
    strings: Candidates = new Map();
  const old_substitutions = metadata.old_substitutions;
  using session = await PythonSession.create();
  for (const [file, group] of items.groups) {
    signal.throwIfAborted();
    try {
      const { member, translations } = await read_export_member(
        file,
        input.get(file)!.contentSync(),
        group,
        metadata.python_major === 2,
        session,
        signal,
      );
      const { dialogues, string_keys } = await index_script(member, language, signal);
      const changed = new Map<number, SayTranslation>(); // 槽位 2 的正文边定位同块的实际改动。
      const changed_blocks = new Map<Dialogue, Set<Gap>>();
      for (const { item, candidate, speaker } of translations) {
        const name = speaker?.text !== item.name_src ? speaker?.text : undefined;
        if (item.dst === item.src && name === undefined) continue;
        const gap = { file, line: candidate.line, src: item.src, dst: item.dst };
        if (candidate.usage === "say") {
          const active = candidate.coordinates.filter(({ slot }) => slot === 2);
          let missing = active.length === 0;
          for (const coordinate of active) {
            const block = dialogues.get(coordinate.edge);
            if (!block) {
              missing = true;
              continue;
            }
            changed.set(coordinate.edge, { text: item.dst, speaker: name });
            const entries = changed_blocks.get(block) ?? new Set<Gap>();
            entries.add(gap);
            changed_blocks.set(block, entries);
          }
          if (missing) skipped_say.push({ ...gap, reason: "missing_identifier" });
        } else if (candidate.usage === "code" || candidate.write_mode === "source") {
          unmapped.push({ ...gap, usage: "code", write_mode: candidate.write_mode });
        } else {
          // 显式的基础语言字符串表可能有不同的 old / new。原脚本用 old 查询，new 是导入条目的正文。
          const keys =
            candidate.usage === "string"
              ? new Set(
                  candidate.coordinates.map(
                    ({ slot, edge }) => string_keys.get(`${slot}:${edge}`) ?? item.src,
                  ),
                )
              : [lookup_text(item.src, candidate.usage, old_substitutions)];
          const dst =
            candidate.usage === "menu"
              ? lookup_text(item.dst, "menu", old_substitutions)
              : item.dst;
          for (const key of keys) collect(strings, key, { dst, locations: [gap] });
        }
      }
      for (const [block, gaps] of changed_blocks) {
        const dst = render_dialogue(block, changed, old_substitutions);
        if (dst === undefined) {
          for (const gap of gaps) skipped_say.push({ ...gap, reason: "unrenderable_block" });
        } else {
          const originals = [...gaps];
          collect(blocks, block.identifier, { dst, locations: [...originals], originals });
        }
      }
    } finally {
      session.clear();
    }
  }
  for (const item of items.commons)
    collect(strings, item.src, {
      dst: item.dst,
      locations: [{ file: GAME_METADATA_MEMBER, line: null }],
    });

  const scripts = new Map<string, string[]>();
  let say_blocks = 0;
  for (const [identifier, group] of blocks) {
    const selected = select(group, identifier, "say_id", conflicts);
    if (!selected) continue;
    // 模块的翻译也作为可自动加载的 .rpy 输出，保留 .rpym 后缀以免与主脚本同名。
    const first = selected.locations[0]!;
    const source = first.file.slice("game/".length, -1);
    const file = directory + (source.endsWith(".rpym") ? source + ".rpy" : source);
    const statements = scripts.get(file) ?? [RENPY_GENERATED_MARKER];
    statements.push(
      "",
      `# ${first.file}:${first.line ?? "?"}`,
      ...(selected.originals ?? []).map(({ src }) => "# " + quote_renpy_say(src)),
      `translate ${language} ${identifier}:`,
      ...selected.dst.split("\n").map((line) => "    " + line),
    );
    scripts.set(file, statements);
    say_blocks++;
  }
  const strings_script = [RENPY_GENERATED_MARKER];
  let string_entries = 0;
  for (const old of [...strings.keys()].sort()) {
    const selected = select(strings.get(old)!, old, "string", conflicts);
    if (!selected) continue;
    if (string_entries++ === 0) strings_script.push("", `translate ${language} strings:`);
    strings_script.push("", renpy_string_entry(old, selected.dst));
  }
  const outputs: GameOutput[] = [];
  const add = (name: string, bytes: Uint8Array | string) =>
    outputs.push({
      name,
      kind: "generated",
      bytes: typeof bytes === "string" ? Buffer.from(bytes) : bytes,
    });
  for (const [file, statements] of scripts) add(file, statements.join("\n") + "\n");
  add(directory + RENPY_PACKAGE_STRINGS_SCRIPT, strings_script.join("\n") + "\n");
  add(RENPY_LANGUAGE_FILE, renpy_language_script(language));
  const font = await read_export_font(config, signal);
  if (font)
    for (const [file, bytes] of renpy_tl_font_outputs(
      language,
      renpy_game_fonts(context.game_files),
      font,
    ))
      add(file, bytes);
  const report = {
    asset_path: context.file_path,
    output_dir: context.output_directory,
    language,
    engine_version: metadata.engine_version,
    python_major: metadata.python_major,
    font_applied: font !== undefined,
    stats: {
      say_blocks,
      string_entries,
      conflicts: conflicts.length,
      unmapped_code: unmapped.filter(({ write_mode }) => write_mode === "text").length,
      unmapped_source: unmapped.filter(({ write_mode }) => write_mode === "source").length,
      missing_say_identifiers: skipped_say.filter(({ reason }) => reason === "missing_identifier")
        .length,
      unrenderable_say_blocks: skipped_say.filter(({ reason }) => reason === "unrenderable_block")
        .length,
    },
    conflicts,
    unmapped,
    skipped_say,
  };
  return {
    kind: "generated" as const,
    outputs,
    report: { name: TL_REPORT, bytes: Buffer.from(JSON.stringify(report)) },
  };
}
