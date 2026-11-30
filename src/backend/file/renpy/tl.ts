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
import type { RenpyCandidate } from "./extract";
import { read_export_font, renpy_game_fonts, renpy_tl_font_outputs } from "./font";
import {
  quote_renpy_python_string,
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
import { escape_renpy_percent } from "./python";
import { PythonSession, PythonSyntaxError, type PythonConstant } from "./python-syntax";
import { lookup_text, read_export_member, type group_export_items } from "./read";
import {
  analyze_code,
  code_edge,
  node_children,
  node_text,
  node_value,
  renpy_arguments,
} from "./script";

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
const MAX_GROUP_SAMPLES = 3;
const MAX_GROUP_FILES = 10;

type Location = { file: string; line: number | null };
type Gap = Location & { src: string; dst: string };
type Conflict = {
  kind: "string" | "say_id";
  key: string;
  selected: string;
  candidates: { dst: string; count: number; locations: Location[] }[];
};
type SkippedSay = Gap & { reason: "missing_identifier" | "unrenderable_block" };
type WiringKind = "code_in_strings" | "display_bypassed" | "source";
type WiringGroup = {
  pattern: string;
  kind: WiringKind;
  count: number;
  in_strings: boolean;
  file_count: number;
  files: string[];
  samples: Gap[];
};
type WiringAccumulator = {
  pattern: string;
  kind: WiringKind;
  count: number;
  in_strings: boolean;
  files: Set<string>;
  samples: Gap[];
  sample_keys: Set<string>;
};
type CodeHint = {
  pattern: string;
  bypassed_display: boolean;
};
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

/** 引擎不允许同键多译。主来源按最高频保底写入，存在异译时（含次来源）完整记入冲突报告供复核。 */
function select(
  primary: Map<string, Candidate>,
  key: string,
  kind: Conflict["kind"],
  conflicts: Conflict[],
  secondary?: Map<string, Candidate>,
): Candidate {
  const selected = [...primary.values()].sort(
    (a, b) => b.locations.length - a.locations.length,
  )[0]!;
  const merged = new Map<string, Location[]>();
  for (const group of secondary ? [primary, secondary] : [primary])
    for (const { dst, locations } of group.values()) {
      const list = merged.get(dst) ?? [];
      list.push(...locations);
      merged.set(dst, list);
    }
  if (merged.size > 1) {
    const candidates = [...merged.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([dst, locations]) => ({
        dst,
        count: locations.length,
        locations: locations.map(({ file, line }) => ({ file, line })),
      }));
    conflicts.push({ kind, key, selected: selected.dst, candidates });
  }
  return selected;
}

/** 取出表达式源码，兼容直接文本和编译对象。 */
function expression(edge: PickleNode | undefined): string {
  return node_text(edge && code_edge(edge));
}

/** 同一条活动对白保留说话人表达式、属性、参数和尾缀。 */
function render_say(node: PickleNode, text: string, speaker?: string): string | undefined {
  const fields = attributes(node);
  const who =
    speaker === undefined ? expression(fields.get("who")) : quote_renpy_python_string(speaker);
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

/** 由已缓存的 Python 语法事实提取调用/赋值模式与原生不命中标记，不重复解析源码。 */
function constant_hint(constant: PythonConstant, target: string, field: string): CodeHint {
  let base: string;
  if (constant.call) {
    base =
      constant.argument?.kind === "keyword"
        ? `call:${constant.call}(${constant.argument.name}=)`
        : `call:${constant.call}`;
  } else if (constant.assignment) {
    base = `assign:${constant.assignment}`;
  } else if (target) {
    base = `define:${target}`;
  } else if (field === "positional.0" || field.startsWith("keyword.")) {
    base = `screen:${field.split(".")[0]}`;
  } else {
    base = `expr:${field || "code"}`;
  }
  // 参与 `%` 格式化或 `+` 等二元运算的片段会在进入显示端前被加工，显式标注后缀避免误判为原样直通。
  const modifiers = [...(constant.percent_format ? ["%"] : []), ...(constant.dynamic ? ["+"] : [])];
  const pattern = modifiers.length ? `${base}(${modifiers.join(", ")})` : base;
  const bypassed_display =
    constant.percent_format ||
    constant.call === "add_history" ||
    constant.call.endsWith(".add_history");
  return { pattern, bypassed_display };
}

/** 复用当前成员的语法分析缓存，为代码与显示候选生成接线模式线索。 */
async function index_code_hints(
  member: RenpyMember,
  session: PythonSession,
  python2: boolean,
  signal: AbortSignal,
): Promise<Map<string, CodeHint>> {
  const hints = new Map<string, CodeHint>();
  const last_slot = member.slots.at(-1)?.slot;
  for (const record of member.codes) {
    if (record.slot !== last_slot || record.translated || record.source === null) continue;
    let facts;
    try {
      facts = await analyze_code(record, session, python2, signal);
    } catch (error) {
      if (error instanceof PythonSyntaxError) continue;
      throw error;
    }
    for (const constant of facts.constants) {
      const key = `${record.slot}:${record.edge.start}:${constant.start}`;
      if (!hints.has(key)) hints.set(key, constant_hint(constant, record.target, record.field));
    }
  }
  return hints;
}

/** 为候选查找代码上下文线索，早期 AST 或无源码节点回退到字段名。 */
function resolve_code_hint(
  candidate: RenpyCandidate,
  hints: ReadonlyMap<string, CodeHint>,
): CodeHint {
  for (let index = candidate.coordinates.length - 1; index >= 0; index--) {
    const { slot, edge, start } = candidate.coordinates[index]!;
    if (start === undefined) continue;
    const hit = hints.get(`${slot}:${edge}:${start}`);
    if (hit) return hit;
  }
  const field = candidate.coordinates[0]?.field ?? "code";
  return {
    pattern: field.startsWith("screen.") ? "screen:legacy" : `expr:${field.split(".")[0]}`,
    bypassed_display: false,
  };
}

/** 按模式聚合接线缺口，控制样本与文件列表规模，便于 Agent 首轮决策。 */
function record_wiring(
  groups: Map<string, WiringAccumulator>,
  kind: WiringKind,
  pattern: string,
  in_strings: boolean,
  gap: Gap,
) {
  const key = `${kind}\0${pattern}`;
  const group = groups.get(key) ?? {
    pattern,
    kind,
    count: 0,
    in_strings,
    files: new Set<string>(),
    samples: [],
    sample_keys: new Set<string>(),
  };
  group.count++;
  group.files.add(gap.file);
  if (group.samples.length < MAX_GROUP_SAMPLES && !group.sample_keys.has(gap.src)) {
    group.sample_keys.add(gap.src);
    group.samples.push(gap);
  }
  groups.set(key, group);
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

/** 从同一份固化原稿生成可直接加载的语言包，以及按模式聚合的接线情报清单。 */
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
    skipped_say: SkippedSay[] = [],
    source_items: Gap[] = [];
  const wiring_accumulators = new Map<string, WiringAccumulator>();
  const blocks: Candidates = new Map(),
    strings: Candidates = new Map(),
    code_strings: Candidates = new Map();
  const old_substitutions = metadata.old_substitutions;
  const python2 = metadata.python_major === 2;
  using session = await PythonSession.create();
  for (const [file, group] of items.groups) {
    signal.throwIfAborted();
    try {
      const { member, translations } = await read_export_member(
        file,
        input.get(file)!.contentSync(),
        group,
        python2,
        session,
        signal,
      );
      const { dialogues, string_keys } = await index_script(member, language, signal);
      const code_hints = await index_code_hints(member, session, python2, signal);
      const changed = new Map<number, SayTranslation>(); // 槽位 2 的正文边定位同块的实际改动。
      const changed_blocks = new Map<Dialogue, Set<Gap>>();
      for (const { item, candidate, speaker } of translations) {
        const name = speaker?.text !== item.name_src ? speaker?.text : undefined;
        if (item.dst === item.src && name === undefined) continue;
        const gap = { file, line: candidate.line, src: item.src, dst: item.dst };
        // 只有 AST Say/TranslateSay 对应翻译块；Python `renpy.say` 运行时走字符串表。
        const is_say_statement =
          candidate.usage === "say" &&
          candidate.coordinates.some((coordinate) => coordinate.field === "what");
        if (is_say_statement) {
          let matched = false;
          for (const coordinate of candidate.coordinates) {
            if (coordinate.slot !== 2) continue;
            const block = dialogues.get(coordinate.edge);
            if (!block) continue;
            matched = true;
            changed.set(coordinate.edge, { text: item.dst, speaker: name });
            const entries = changed_blocks.get(block) ?? new Set<Gap>();
            entries.add(gap);
            changed_blocks.set(block, entries);
          }
          if (!matched) skipped_say.push({ ...gap, reason: "missing_identifier" });
        } else if (candidate.write_mode === "source") {
          source_items.push(gap);
          record_wiring(wiring_accumulators, "source", "f-string", false, gap);
        } else if (candidate.usage === "code") {
          // 静态 code 译文预置进标准字符串表，既可让直通文本生效，也让接线脚本直接复用 `renpy.translate_string`。
          const hint = resolve_code_hint(candidate, code_hints);
          collect(code_strings, item.src, { dst: item.dst, locations: [gap] });
          record_wiring(wiring_accumulators, "code_in_strings", hint.pattern, true, gap);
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
          // `%` 格式化左操作数与 `add_history` 虽然写入字符串表供接线复用，但原生不命中，须诚实上报。
          if (candidate.usage === "display" || candidate.usage === "say") {
            const hint = resolve_code_hint(candidate, code_hints);
            if (hint.bypassed_display)
              record_wiring(wiring_accumulators, "display_bypassed", hint.pattern, true, gap);
          }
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
  let code_string_entries = 0;
  // 标准来源（menu / display / paragraph / string / common / renpy.say）同键优先于静态 code；跨来源异译仍记入冲突报告。
  const all_string_keys = [...new Set([...strings.keys(), ...code_strings.keys()])].sort();
  for (const old of all_string_keys) {
    const standard = strings.get(old);
    const code = code_strings.get(old);
    const selected = select(
      standard ?? code!,
      old,
      "string",
      conflicts,
      standard ? code : undefined,
    );
    if (!standard) code_string_entries++;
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

  const wiring_groups: WiringGroup[] = [...wiring_accumulators.values()]
    .sort((a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern))
    .map(({ pattern, kind, count, in_strings, files, samples }) => ({
      pattern,
      kind,
      count,
      in_strings,
      file_count: files.size,
      files: [...files].slice(0, MAX_GROUP_FILES),
      samples,
    }));
  const wiring_items = wiring_groups
    .filter((group) => group.kind !== "source")
    .reduce((sum, group) => sum + group.count, 0);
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
      code_string_entries,
      conflicts: conflicts.length,
      wiring_items,
      source_items: source_items.length,
      missing_say_identifiers: skipped_say.filter(({ reason }) => reason === "missing_identifier")
        .length,
      unrenderable_say_blocks: skipped_say.filter(({ reason }) => reason === "unrenderable_block")
        .length,
    },
    wiring_groups,
    conflicts,
    skipped_say,
    source_items,
  };
  return {
    kind: "generated" as const,
    outputs,
    report: { name: TL_REPORT, bytes: Buffer.from(JSON.stringify(report)) },
  };
}
