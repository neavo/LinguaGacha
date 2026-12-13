import path from "node:path";
import {
  is_cjk_language_code,
  normalize_target_language_code,
  type TargetLanguageCode,
} from "../../../domain/language";
import { default_native_fs } from "../../../native/native-fs";
import type { FileFormatServiceConfig } from "../file-format-types";
import {
  quote_renpy_python_string,
  RENPY_APP_FONT_BOLD,
  RENPY_APP_FONT_REGULAR,
  RENPY_FONT_FILE,
  RENPY_GENERATED_MARKER,
  RENPY_PACKAGE_FONT_SCRIPT,
} from "./generated";

export const RENPY_DEFAULT_FONT = "game/DejaVuSans.ttf"; // 遮蔽引擎默认正文字体的目标路径
export const RENPY_DEFAULT_BOLD_FONT = "game/DejaVuSans-Bold.ttf"; // 遮蔽引擎默认粗体字体的目标路径
// 除 CJK 外，游戏原字体或引擎默认字库高概率缺字的目标语言，导出时一并默认附带应用内置万用字体。
const EXTRA_AUTO_FONT_LANGUAGES: ReadonlySet<TargetLanguageCode> = new Set([
  "RU",
  "AR",
  "TH",
  "VI",
]);
const BOLD_FILE = /(?:^|[-_\s])bold(?:[-_\s.]|$)/iu; // 按文件名段识别粗体字体，避免误判非粗体变体
const FONT_PATH = /^game\/(?!cache\/|saves\/).*\.(?:ttf|otf)$/iu; // 匹配 game/ 下有效字体，排除缓存与存档目录
const TRANSLATION_PATH = /^game\/tl\//iu; // 识别已安装语言包目录，供自动导出排除
// 遍历全部样式并将 western 断行切为 unicode，供覆盖式与独立 tl 模式复用。
const UNICODE_LINEBREAK = [
  "for lg_style in list(renpy.style.styles.values()):",
  "    if lg_style.language == 'western':",
  "        lg_style.language = 'unicode'",
]
  .map((line) => "    " + line)
  .join("\n");

type RenpyFont = Readonly<{ bytes: Uint8Array; bold_bytes?: Uint8Array }>;
type ExportFont = Required<RenpyFont> & { unicode_linebreak: boolean };

/** 两种译文导出共用自动字体策略。仅中日韩语同时将 western 样式改为 unicode 断行。 */
export async function read_export_font(
  config: FileFormatServiceConfig | undefined,
  signal: AbortSignal,
): Promise<ExportFont | undefined> {
  const directory = config?.fonts_directory;
  if (!directory || config.renpy?.font === "none") return undefined;
  const language = normalize_target_language_code(config.target_language);
  if (language === null) return undefined;
  const unicode_linebreak = is_cjk_language_code(language);
  if (!unicode_linebreak && !EXTRA_AUTO_FONT_LANGUAGES.has(language)) return undefined;
  signal.throwIfAborted();
  await using regular = await default_native_fs.open_file(
    path.join(directory, RENPY_APP_FONT_REGULAR),
    "r",
  );
  await using bold = await default_native_fs.open_file(
    path.join(directory, RENPY_APP_FONT_BOLD),
    "r",
  );
  const bytes = await regular.readFile({ signal });
  const bold_bytes = await bold.readFile({ signal });
  return { bytes, bold_bytes, unicode_linebreak };
}

/** 手动替换也处理已安装语言的字体。自动导出只映射原游戏字体。 */
export function is_renpy_font(file: string): boolean {
  return FONT_PATH.test(file);
}

/** 自动导出的字体来源是固化的文件清单，无需读取原字体字节。 */
export function renpy_game_fonts(files: readonly string[]): string[] {
  return files.filter((file) => is_renpy_font(file) && !TRANSLATION_PATH.test(file));
}

/** 保留游戏字体路径，默认正文字体通过 game 遮蔽，引擎 emoji 资源仍由引擎提供。 */
export function renpy_font_outputs(
  fonts: Iterable<string>,
  font: RenpyFont,
  unicode_linebreak = true,
): ReadonlyMap<string, Uint8Array> {
  const outputs = new Map<string, Uint8Array>();
  const bold = font.bold_bytes ?? font.bytes;
  const paths = new Map(
    [RENPY_DEFAULT_FONT, RENPY_DEFAULT_BOLD_FONT].map((name) => [name.toLowerCase(), name]),
  );
  for (const name of fonts) paths.set(name.toLowerCase(), name);
  // 已验证引擎把默认粗体映射到独立文件。保留既有文件的路径拼写，避免同一逻辑路径重复。
  for (const name of paths.values())
    outputs.set(name, BOLD_FILE.test(path.posix.basename(name)) ? bold : font.bytes);
  // 引擎公共样式可晚于 init 999。要让语言切换恢复的样式基准也包含断行，必须在公共样式之后、语言初始化之前应用。
  if (unicode_linebreak)
    outputs.set(
      RENPY_FONT_FILE,
      Buffer.from(`${RENPY_GENERATED_MARKER}\ninit 1999 python:\n${UNICODE_LINEBREAK}\n`),
    );
  return outputs;
}

/** 字体映射保留原始加载名，翻译样式随引擎的语言切换恢复。 */
export function renpy_tl_font_outputs(
  language: string,
  files: readonly string[],
  font: ExportFont,
): ReadonlyMap<string, Uint8Array> {
  const directory = `tl/${language}`;
  const regular_path = `${directory}/fonts/${RENPY_APP_FONT_REGULAR}`;
  const bold_path = `${directory}/fonts/${RENPY_APP_FONT_BOLD}`;
  const names = new Set([regular_path, bold_path]); // default 样式可直接引用内置字体，也需要粗体映射。
  // 同时登记相对 game/ 的完整路径与纯文件名，覆盖游戏脚本的两种字体引用写法。
  for (const file of [...files, RENPY_DEFAULT_FONT, RENPY_DEFAULT_BOLD_FONT]) {
    names.add(file.slice("game/".length));
    names.add(path.posix.basename(file));
  }
  const entries = [...names]
    .sort()
    .map(
      (name) =>
        `    (${quote_renpy_python_string(name)}, ${BOLD_FILE.test(path.posix.basename(name)) ? "True" : "False"}),`,
    )
    .join("\n");
  const script = `${RENPY_GENERATED_MARKER}
init 999 python hide:
    lg_fonts = (
${entries}
    )
    for lg_font, lg_bold_file in lg_fonts:
        for lg_bold in (False, True):
            for lg_italic in (False, True):
                lg_target = "${bold_path}" if lg_bold or lg_bold_file else "${regular_path}"
                config.font_replacement_map[(lg_font, lg_bold, lg_italic)] = (lg_target, False, lg_italic)

translate ${language} style default:
    font "${regular_path}"
`;
  const linebreak = font.unicode_linebreak
    ? `    language "unicode"\n\ntranslate ${language} python:\n${UNICODE_LINEBREAK}\n`
    : "";
  return new Map([
    [`game/${regular_path}`, font.bytes],
    [`game/${bold_path}`, font.bold_bytes],
    [`game/${directory}/${RENPY_PACKAGE_FONT_SCRIPT}`, Buffer.from(script + linebreak)],
  ]);
}
