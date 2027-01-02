/**
 * AdvHD（WillPlus / ADV Player HD）跨代底层确定性原语（完全自包含、零外部依赖）。
 *
 * 覆盖能力：
 * 1. 双世代 PE / 目录调查：`legacy-wsc`（初代 `.WSC` + `ARC v1` + PE `RT_DIALOG` 启动框）与 `modern-ws2`（`1.5.x`～`1.9.x` `.ws2` + `ARC v2` + Lua `5.1`/`5.3`）；
 * 2. PE `.rsrc` `RT_RCDATA`/`RT_DIALOG` 提取、标准+延迟导入表解析与 `.ws2` 256 项官方指令签名表自动扫描；
 * 3. `ARC v1` 与 `ARC v2` 流式只读解析（不将百兆音画载荷读入内存）、规范重排打包与独立只读校验；
 * 4. 剧本 `ROR(2)`/`ROL(2)` + 8B 未旋转 `trailer8` 加解密；`.WSC` 与 `.ws2` 线性解析（过滤纯控制指令并标记 `newlineStyle`）、全跳转重定位补丁与独立校验；
 * 5. 预编译 Lua `5.1`/`5.3` 常量池读写与补丁、`Script.arc` 路由/可见 UI 扫描（含存档星期、废槽过滤与异作残留审计）；
 * 6. `.PTF` 字体编解码、WillPlus Unicode `.INI` 安全读写、32 位 `winmm.dll` 统一代理生成与高阶工程封包/写回编排。
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const DECODER_CP932_FATAL = new TextDecoder("shift_jis", { fatal: true }); // 严格 CP932 解码器（非法字节抛错）
const DECODER_CP932_LOOSE = new TextDecoder("shift_jis"); // 宽松 CP932 解码器（容错解码）
const DECODER_UTF8_FATAL = new TextDecoder("utf-8", { fatal: true }); // 严格 UTF-8 校验解码器
const DECODER_UTF8_LOOSE = new TextDecoder("utf-8"); // 宽松 UTF-8 解码器

// 从 AdvHD 1.9.9.15 实证提取的 256 项 `.ws2` 默认指令签名表（紧凑 `hex:args` 编码，未列槽位为 `null`，无主程序时回退）。
const WS2_DEFAULT_TABLE_SPEC = [
  "00:|01:0,1,5,4,4|02:4|04:10,8|05:|06:4|07:10,8|08:0|09:0,1,5|0a:1,5|0b:1,0|0c:1,0,7,1|0d:1,1,5|0e:1,1,0|0f:0",
  "11:6,8,0,5|12:6,8,0,10,8|13:|14:4,6,8,6,8,0|15:6,8,0|16:0,0|17:|18:0,6,8|19:|1a:6,8|1b:0|1c:6,8,6,8,1,0|1d:1",
  "1e:6,8,10,8,5,5,1,1,0,5|1f:6,8,5|20:6,8,5,1|21:6,8,1,1,1|22:6,8,0|28:6,8,10,8,5,5,1,1,0,1,1,0,5|29:6,8,5|2a:6,8,5,1",
  "2b:6,8|2c:6,8|2d:6,8,0|2e:|2f:6,8,1,5|32:10,8|33:6,8,10,8,0,0|34:6,8,10,8,0,0|35:6,8,10,8,0,0,0",
  "36:6,8,5,5,5,5,5,5,5,0,0|37:6,8|38:6,8,0|39:6,8,0,0,7,1|3a:6,8,0,0|3b:6,8,6,8,1,1,1,5,5,5,5,5,5,5,5|3c:6,8|3d:1|3e:",
  "3f:7,6|40:6,8,10,8,0|41:6,8,0|42:6,8,1|43:6,8|44:6,8,6,8,0|45:6,8,1,5,5,5,5|46:6,8,1,0,5,5,5,5",
  "47:6,8,6,8,1,0,0,5,5,5,5,5,1,5|48:6,8,6,8,1,0,0,10,8|49:6,8,6,8,10,8|4a:6,8,6,8|4b:6,8,1,1,5,5,5,5",
  "4c:6,8,1,1,0,5,5,5,5|4d:6,8,6,8,1,1,0,0,5,5,5,5,5,1,5|4e:6,8,6,8,1,1,0,0,10,8|4f:6,8,6,8,1,10,8|50:6,8,6,8,1",
  "51:6,8,6,8,1,5,0|52:6,8,6,8,5,1,5,0,10,8|53:6,8,6,8|54:6,8,6,8,10,8|55:6,8,6,8",
  "56:6,8,0,1,5,5,5,5,5,5,5,5,5,5,5,0,5,5,5,5,0,1,6,8,1,6,8,10,8,5|57:6,8,1|58:6,8,6,8|59:6,8,6,8,1|5a:6,8,7,1",
  "5b:6,8,1,0|5c:6,8|5d:6,8,6,8,0|5e:6,8,5,5|5f:10,8|60:1,1,1,1|61:0,5,5,5,5|62:6,8|63:6,8,0|64:0|65:1,0,5,5,0,10,8",
  "66:10,8|67:0,0,1,5,5,5,5,5,0|68:0|69:6,8,0,0,5,5,5,5,5,1,5|6a:6,8,1,0,0,10,8|6b:6,8,6,8|6c:6,8,5,5",
  "6d:6,8,5,5,0,0,0|6e:9,8,6,8|6f:9,8|70:9,8,1|71:|72:9,8,1,1,9,8|73:9,8,9,8,1|74:9,8,9,8|75:9,8,6,8",
  "78:6,8,10,8,0,0,0|79:6,8,6,8,5|7a:6,8,10,8,5,0,0,10,8|7b:6,8,10,8|7c:6,8,6,8,5|7d:6,8,5|7e:6,8|7f:6,8,5,5,5,5,5",
  "80:6,8|81:6,8,0,10,8,5,5,0|82:6,8,10,8,5|83:6,8,6,8,5,5|84:6,8,6,8,6,8,5,1,5|85:6,8,6,8,0,5|86:6,8,5,5,5",
  "87:6,8,5|88:6,8,6,8,6,8,5,1,5|89:6,8,5,5|8a:6,8,6,8,0,0,0|8c:6,8,10,8,6,8,0,0|8d:4,6,8,6,8,0,0,10,8",
  "8e:4,6,8,6,8,0,0,10,8|8f:6,8,10,8|90:6,8|91:|96:1,5,5,5,5|97:1,0,5,5,5,5|98:6,8,1,0,0,5,5,5,5,5,1,5",
  "99:6,8,1,0,0,10,8|9a:|9b:6,8|9c:6,8,10,8|9d:6,8|9e:6,8,0|9f:6,8,0|a0:5,5,5,5|a1:|aa:1,0,0,5,5,5,5,5,1,5|ab:1,0,0",
  "ac:|b4:6,8,10,8,0,0|b5:6,8,6,8,0,0,5,5,5,0,0,10,8|b6:6,8,5|b7:6,8,5|c8:|c9:6,8,6,8,1,1,1,1|ca:6,8,6,8|cb:6,8,0,0",
  "cc:|cd:6,8,6,8,6,8,6,8,6,8,5,0|ce:0|cf:6,8,6,8,5|d0:6,8,1|d1:6,8,1|d2:6,8|d3:6,8|d4:10,8,1,1|e6:4,4|e7:|e8:|f0:0",
  "f8:|f9:0,10,8|fa:|fb:0|fc:1|fd:|fe:6,8",
].join("|");

/** 256 项深冻结 `.ws2` 默认指令签名表（基于 AdvHD `1.9.9.15` 实证提取）。 */
export const DEFAULT_WS2_OPCODE_TABLE = (() => {
  const table = Array.from({ length: 256 }, () => null);
  for (const token of WS2_DEFAULT_TABLE_SPEC.split("|")) {
    const colon = token.indexOf(":");
    const op = Number.parseInt(token.slice(0, colon), 16);
    const body = token.slice(colon + 1);
    table[op] = Object.freeze(body ? body.split(",").map(Number) : []);
  }
  return Object.freeze(table);
})();

const PE32 = Object.freeze({
  dosMagic: 0x5a4d, // `"MZ"`
  ntMagic: 0x00004550, // `"PE\0\0"`
  optMagic32: 0x010b, // PE32 `OptionalHeader` 魔数
  sectionHeaderSize: 40, // `IMAGE_SECTION_HEADER` 字节数
  importDirOffsetInOpt: 104, // `DataDirectory[1]` Import Table 偏移
  resourceDirOffsetInOpt: 112, // `DataDirectory[2]` Resource Table 偏移
  delayImportDirOffsetInOpt: 200, // `DataDirectory[13]` Delay Import Table 偏移（96 + 13 * 8）
  rtDialogTypeId: 5, // Win32 `RT_DIALOG` 资源类型 ID
  rtRcdataTypeId: 10, // Win32 `RT_RCDATA` 资源类型 ID
  maxImportDlls: 160, // 导入表遍历保护上限
  maxImportFuncsPerDll: 2048, // 单 DLL 导入函数名遍历保护上限
  entropySampleBytes: 256 * 1024, // 节熵计算采样上限
  pushCp932Op: Buffer.from([0x68, 0xa4, 0x03, 0x00, 0x00]), // x86 `push 932` (`0x3A4`)
  pushUtf8Op: Buffer.from([0x68, 0xe9, 0xfd, 0x00, 0x00]), // x86 `push 65001` (`0xFDE9`)
  legacyChapterAnchor: Buffer.from([
    0x8f, 0xcd, 0x83, 0x5e, 0x83, 0x43, 0x83, 0x67, 0x83, 0x8b, 0x82, 0xaa, 0x92, 0xb7, 0x82, 0xb7,
    0x82, 0xac, 0x82, 0xdc, 0x82, 0xb7,
  ]), // CP932 `"章タイトルが長すぎます"`
  excludedExeRegex: /^(?:unins|setup|launcher|dxwebsetup|vcredist|dotNetFx|config)/i, // 扫描目录时排除的非引擎辅助程序
  dlgProcLookbackBytes: 48, // `DialogBoxParamA` 调用点向前搜索 `lpDialogFunc` 立即数的窗口字节数
  dlgProcScanBeforeBytes: 1024, // `dlgProc` 同编译单元前置局部辅助函数扫描跨度
  dlgProcScanAfterBytes: 6144, // `dlgProc` 本体及同编译单元后置局部辅助函数扫描跨度
});

const ARC = Object.freeze({
  v1MaxExtCount: 64, // `ARC v1` 扩展名组数合理上限
  v1ExtRecordSize: 12, // `4B ext + u32 count + u32 indexOffset`
  v1EntryRecordSize: 21, // `13B stem + u32 size + u32 offset`
  v1StemSlotSize: 13, // 最多 12B CP932 文件主名 + 保底 1B NUL
  v1MaxStemBytes: 12, // `ARC v1` 文件主名最大可用字节数
  v2MaxEntryCount: 200000, // `ARC v2` 成员数合理上限
  v2MinEntrySize: 10, // `u32 size + u32 relOffset + >=2B NUL`
  v2HeaderSize: 8, // `u32 entryCount + u32 indexByteSize`
  scriptTrailerSize: 8, // `.WSC`/`.ws2` 末尾 8 字节未旋转 `trailer8`
  scriptEndOpcode: 0xff, // `.WSC`/`.ws2` 字节码终止操作码
});

// 初代 `.WSC` 语法表（经初代调度跳表与实机脚本验证）。
const WSC = Object.freeze({
  chapterMaxBytes: 120, // `0xE0` 章节名定长缓冲安全上限
  floatMaxBytes: 240, // `0xBA` 浮动文字定长缓冲安全上限
  translatableSingleOps: Object.freeze({ 0x41: "wsc_msg", 0xe0: "wsc_chapter", 0xba: "wsc_float" }),
  // 单字符串指令前缀字节数（含 1B opcode）；仅 `0x41`/`0xE0`/`0xBA` 可译，其余 19 项为只读资源/跨脚本名。
  singleStringPrefix: (() => {
    const spec =
      "41:5|e0:1|ba:12|07:1|09:1|21:11|23:10|25:12|27:10|43:7|46:10|48:12|50:1|53:6|54:1|59:1|61:2|71:1|73:10|b2:3|b6:3|b7:6";
    const table = {};
    for (const pair of spec.split("|")) {
      const [hex, len] = pair.split(":");
      table[Number.parseInt(hex, 16)] = Number(len);
    }
    return Object.freeze(table);
  })(),
  // 定长非文本指令字节数映射（含 1B opcode，涵盖实机主表及早期变体补槽）。
  fixedLengths: (() => {
    const spec = [
      "1:04",
      "2:0a,24,55,56,60,62,72,79,83,84,89,8a,8b,8d,8e,a6,a7,a9,ab,ac,ae,bb,e2,e3,e5",
      "3:05,08,0b,26,2d,31,32,47,52,69,74,81,85,86,90,a5,b3,bd,e4,e6",
      "4:0c,49,5a,63,82,87,88,8c,aa,b8,b9,be,e1,e7",
      "5:22,29,2a,2e,30,44,45,4e,4f,7a,bc|6:28,51,5b,5d,5e,65,b1|7:0e,4a,a0,a2,a3,a4",
      "8:03,0d,2c,a1,b5|9:4c,58,64,67,70,78,bf|10:57,68,75,77|11:2b,5c,ad",
      "13:b4|14:4d|15:5f|17:4b,a8|18:76|19:66",
    ].join("|");
    const table = {};
    for (const group of spec.split("|")) {
      const [lenStr, opsStr] = group.split(":");
      const len = Number(lenStr);
      for (const hex of opsStr.split(",")) table[Number.parseInt(hex, 16)] = len;
    }
    return Object.freeze(table);
  })(),
});

const WS2 = Object.freeze({
  maxSigLen: 48, // 签名表单个操作码最大参数定义长度
  maxArgType: 10, // `.ws2` 合法参数类型编号上界（`0..10`）
  speakerPrefixRegex: /^(%L[A-Za-z])(.*)$/s, // 说话人对齐控制前缀（`%LC`/`%LF`/`%LR`）
  // 各操作码内作为 `u32` 绝对字节码跳转偏移的参数下标集合
  jumpArgIndices: Object.freeze({
    0x01: Object.freeze([3, 4]),
    0x02: Object.freeze([0]),
    0x06: Object.freeze([0]),
    0xe6: Object.freeze([0, 1]),
  }),
});

const LUA = Object.freeze({
  ver51: 0x51, // Lua 5.1 字节码版本字节
  ver53: 0x53, // Lua 5.3 字节码版本字节
  lua53ShortStrMaxBytes: 40, // Lua 5.3 `LUAI_MAXSHORTLEN`：`<=40 B` 用 `0x04`，`>40 B` 用 `0x14`
  lua53TagShortStr: 0x04,
  lua53TagLongStr: 0x14,
  mediaArcNameRegex:
    /^(?:p?(?:sysgraphic|graphic|chip\d*|chip_[a-z]|lchip\d*|voice\d*|sysvoice|bgm|se|model|effect|fonts|script))\.arc$/i, // 非剧情固定媒体/系统包名模式
  resourceExtRegex: /\.(?:ogg|wav|png|bmp|jpg|jpeg|ptf|ttf|otf|arc|dat|ico|txt|ini|lua|ws2|wsc)$/i, // Lua 常量资源文件名后缀
  ignoredLua51Strings: new Set(["ファイルが無かった", "ＡＵＴＯ．", "ＱＵＩＣＫ．", "ＤＡＴＡ．"]), // 内置调试日志与存档槽固定前缀
  placeholderGalleryRegex: /^(?:サンプルタイトル\d+|[０-９]{10,})$/, // 回想画廊开发占位废槽与纯全角数字字宽测试串
  urlRegex: /^https?:\/\/\S+$/i, // 用于异作残留审计的 URL 常量模式
});

const SCRIPT_TEXT = Object.freeze({
  controlStripRegex: /(?:%[KPNO]|%L[A-Za-z]|\\n|\s)+/g, // 判定纯控制符指令时剥离的控制标记与空白
  danglingQuoteBeforeCtrlRegex: /(["“”])(?=%[KP])/g, // 句尾或句中 `%K`/`%P` 前残余的直引号/西式弯引号
  multilineScriptKinds: new Set(["wsc_talk", "wsc_msg", "wsc_float", "ws2_line"]), // 允许承载多行字面量 `\n` 的剧本对白类目
});

const WILLPLUS_INI = Object.freeze({
  whitelistKeyRegex: /^(?:DLGTITLE|DISPGAMETITLE|INSTTITLE\d+|ShortcutName\d+)$/i, // 允许本地化的展示键白名单
  lockedKeyRegex:
    /^(?:GAMETITLE|SAVEDIR|INSTCMPDIR|BRANDDIR|INSTALLKEY|ShortcutFile\d+|Arguments\d+|GAMEEXE|UNINSTALLER|INSTALLER|MAINIMAGE|BUTTONIMAGE|INSTIMAGE\d+|BANNERIMAGE|BANNERIMAGEON|BANNERCALL\d+|RUNTIMEDIR|DXINSTALLER|RUNTIME\d+|DIRECTXSETUP|RUNTIMETEMP|INSTFILES\d+)$/i, // 硬锁只读的目录、注册表与可执行路径键
});

const PTF = Object.freeze({
  xorMask: 0x8b, // `.PTF` 单字节异或掩码
  ringSize: 4096, // LZSS 环形字典大小
  ringMask: 0xfff, // 环形字典取模掩码
  initRingPos: 1, // 环形字典初始写入位置（`0` 留作 EOF 哨兵）
  minMatchLen: 2, // LZSS 最小匹配长度
  maxMatchLen: 17, // LZSS 最大匹配长度（`4-bit len + 2`）
  sfntMagics: new Set([0x00010000, 0x4f54544f, 0x74727565]), // TrueType / OTTO / Apple `'true'`
});

const HOOK_DEFAULTS = Object.freeze({
  fontFile: "LGBaseFont-AH.ttf", // 私有校准字体默认文件名
  fontFamily: "LGBaseFontAH", // 私有校准字体默认独立族名
});

let cachedCp932EncodeMap = null; // 懒缓存：单字符 -> CP932 字节（用于 `ARC v1` 主名编码与外置 CP932 文本写回）

// ---------------- 内部基础工具 ----------------

/** 将 `Buffer` 或 `Uint8Array` 归一化为 `Buffer`，拦截非法类型。 */
function toBuffer(input, label = "输入") {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} 必须为 Buffer 或 Uint8Array`);
}

/** 统一支持文件路径或 `Buffer`/`Uint8Array` 输入并返回 `Buffer`。 */
function readBufferInput(input, label = "输入") {
  return typeof input === "string" ? readFileSync(input) : toBuffer(input, label);
}

/** 判断字节序列是否包含任意非 ASCII 字节（`>= 0x80`）。 */
function hasNonAsciiByte(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) return true;
  }
  return false;
}

/** 判断字符串是否包含任意非 ASCII 字符。 */
function hasNonAsciiChar(str) {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) >= 0x80) return true;
  }
  return false;
}

/** 判断字符串是否为洁净日文 UI 文本（含假名/汉字，排除半角片假名、私用区及控制字符）。 */
function isCleanJapaneseText(text) {
  return (
    typeof text === "string" &&
    /[\u3040-\u30ff\u4e00-\u9fff]/.test(text) &&
    !/[\uff61-\uff9f\ue000-\uf8ff]/.test(text) &&
    ![...text].some((ch) => ch.charCodeAt(0) < 0x20)
  );
}

/** 剥离纯控制符（`%K`/`%P`/`%N`/`%O`/`%L[A-Za-z]`/`\\n`）与空白后判断是否含可见可译文本。 */
function hasTranslatableContent(str) {
  if (typeof str !== "string" || str.length === 0) return false;
  return str.replace(SCRIPT_TEXT.controlStripRegex, "").length > 0;
}

/** 识别字符串换行风格：字面量 `\\n` 为 `"escaped_n"`，真 LF 为 `"lf"`，其余为 `"none"`。 */
function detectNewlineStyle(str) {
  if (typeof str !== "string" || str.length === 0) return "none";
  if (str.includes("\\n")) return "escaped_n";
  if (str.includes("\n")) return "lf";
  return "none";
}

/** 按 Lua 字符串常量原始字节识别换行风格（`0x5C 0x6E` 为 `"escaped_n"`，`0x0A` 为 `"lf"`）。 */
function detectLuaBytesNewlineStyle(bytes) {
  let hasLf = false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x5c && i + 1 < bytes.length && bytes[i + 1] === 0x6e) return "escaped_n";
    if (bytes[i] === 0x0a) hasLf = true;
  }
  return hasLf ? "lf" : "none";
}

/** 默认 CP932 解码（优先严格解码，遇异常字节回退宽松解码）。 */
function defaultDecodeCp932(bytes) {
  if (!hasNonAsciiByte(bytes)) return bytes.toString("ascii");
  try {
    return DECODER_CP932_FATAL.decode(bytes);
  } catch {
    return DECODER_CP932_LOOSE.decode(bytes);
  }
}

/** 严格 CP932 编码（仅用于 `ARC v1` 文件主名与外置 CP932 文本，遇表外字符立即抛错）。 */
function encodeCp932Strict(text) {
  if (!cachedCp932EncodeMap) {
    const map = new Map();
    for (let b = 0x00; b <= 0x7f; b++) map.set(String.fromCharCode(b), Uint8Array.of(b));
    const single = new Uint8Array(1);
    for (let b = 0xa1; b <= 0xdf; b++) {
      single[0] = b;
      const ch = DECODER_CP932_LOOSE.decode(single);
      if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, Uint8Array.of(b));
    }
    const pair = new Uint8Array(2);
    for (const [loLead, hiLead] of [
      [0x81, 0x9f],
      [0xe0, 0xea],
      [0xed, 0xee],
      [0xfa, 0xfc],
    ]) {
      for (let hi = loLead; hi <= hiLead; hi++) {
        pair[0] = hi;
        for (let lo = 0x40; lo <= 0xfc; lo++) {
          if (lo === 0x7f) continue;
          pair[1] = lo;
          const ch = DECODER_CP932_LOOSE.decode(pair);
          if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch))
            map.set(ch, Uint8Array.of(hi, lo));
        }
      }
    }
    cachedCp932EncodeMap = map;
  }
  const out = [];
  for (const ch of text) {
    const bytes = cachedCp932EncodeMap.get(ch);
    if (!bytes) {
      const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      throw new Error(`字符无法编码为 CP932: ${JSON.stringify(ch)} (U+${cp})`);
    }
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  }
  return Buffer.from(out);
}

/** 按 UTF-16 码元升序比较两个字符串（`ARC v2` 索引表二分查找要求严格码元序）。 */
function compareUtf16CodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 打开文件或缓冲区切片读取器，确保路径模式绝不将百兆音画载荷整体读入内存。 */
function withSliceReader(source, label, fn) {
  if (typeof source === "string") {
    const fd = openSync(source, "r");
    try {
      const size = fstatSync(fd).size;
      const read = (offset, length) => {
        if (offset < 0 || length < 0 || offset + length > size) {
          throw new RangeError(
            `${label} 读取越界: offset=${offset}, length=${length}, size=${size}`,
          );
        }
        if (length === 0) return Buffer.alloc(0);
        const out = Buffer.allocUnsafe(length);
        let got = 0;
        while (got < length) {
          const n = readSync(fd, out, got, length - got, offset + got);
          if (n <= 0) throw new Error(`${label} 读取提前到达文件尾`);
          got += n;
        }
        return out;
      };
      return fn({ size, read });
    } finally {
      closeSync(fd);
    }
  }
  const buf = toBuffer(source, label);
  return fn({
    size: buf.length,
    read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > buf.length) {
        throw new RangeError(
          `${label} 读取越界: offset=${offset}, length=${length}, size=${buf.length}`,
        );
      }
      return buf.subarray(offset, offset + length);
    },
  });
}

/** 将 JS 字符串转为 C `wchar_t` UTF-16 码元数组字面量，规避源文件编码页问题。 */
function toCWideArrayInitializer(text) {
  const units = [];
  for (let i = 0; i < text.length; i++) {
    units.push(`0x${text.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0")}`);
  }
  units.push("0x0000");
  return `{ ${units.join(", ")} }`;
}

/** 转义 ASCII 字符串用于 C 字符串字面量。 */
function escapeCAscii(text) {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** 将字符串或字节编辑值归一化为不含 `0x00` 且在字节上限内的 `Buffer`。 */
function encodeEditValue(val, encode, label, maxBytes = Infinity) {
  let bytes;
  if (typeof val === "string") {
    if (typeof encode !== "function") {
      throw new TypeError(`${label} 传入字符串编辑值时必须提供 encode 函数`);
    }
    bytes = toBuffer(encode(val), `${label} 编码结果`);
  } else {
    bytes = toBuffer(val, label);
  }
  if (bytes.includes(0x00)) throw new Error(`${label} 严禁包含 0x00 字节`);
  if (bytes.length > maxBytes) {
    throw new Error(`${label} 超出最大字节上限 (${maxBytes} B): 实际 ${bytes.length} B`);
  }
  return bytes;
}

// ---------------- 1. PE32 解析、内嵌资源与 `.ws2` 签名表提取 ----------------

/** 计算节数据前 `entropySampleBytes` 字节的香农熵（保留两位小数）。 */
function calcShannonEntropy(buf) {
  if (buf.length === 0) return 0;
  const n = Math.min(buf.length, PE32.entropySampleBytes);
  const counts = new Uint32Array(256);
  for (let i = 0; i < n; i++) counts[buf[i]]++;
  let entropy = 0;
  for (let i = 0; i < 256; i++) {
    if (counts[i] > 0) {
      const p = counts[i] / n;
      entropy -= p * Math.log2(p);
    }
  }
  return Number(entropy.toFixed(2));
}

/** 从缓冲偏移读取有界 ASCII/Latin1 NUL 终止串。 */
function readCStringBounded(buf, offset, maxLen = 256) {
  if (offset < 0 || offset >= buf.length) return "";
  const limit = Math.min(buf.length, offset + maxLen);
  let end = offset;
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString("latin1");
}

/** 解析 32 位 PE 基础结构（节表、RVA/VA 映射、导入表与资源目录定位）。 */
function parsePe32Structure(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== PE32.dosMagic) {
    throw new Error("输入不是合法 PE 文件（缺少 MZ 签名）");
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== PE32.ntMagic) {
    throw new Error("输入缺少 PE\\0\\0 签名");
  }
  const numSections = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const optOff = peOff + 24;
  if (optOff + optSize > buf.length) throw new Error("PE OptionalHeader 越界");
  const isPe32 = buf.readUInt16LE(optOff) === PE32.optMagic32;
  const imageBase = isPe32 && optSize >= 32 ? buf.readUInt32LE(optOff + 28) : 0;
  const importRva =
    isPe32 && optSize >= PE32.importDirOffsetInOpt + 8
      ? buf.readUInt32LE(optOff + PE32.importDirOffsetInOpt)
      : 0;
  const resourceRva =
    isPe32 && optSize >= PE32.resourceDirOffsetInOpt + 8
      ? buf.readUInt32LE(optOff + PE32.resourceDirOffsetInOpt)
      : 0;
  const delayImportRva =
    isPe32 && optSize >= PE32.delayImportDirOffsetInOpt + 8
      ? buf.readUInt32LE(optOff + PE32.delayImportDirOffsetInOpt)
      : 0;

  const secOff = optOff + optSize;
  const sections = [];
  for (let i = 0; i < numSections && secOff + (i + 1) * PE32.sectionHeaderSize <= buf.length; i++) {
    const o = secOff + i * PE32.sectionHeaderSize;
    const name = buf
      .subarray(o, o + 8)
      .toString("latin1")
      .replace(/\0+$/, "");
    const virtualSize = buf.readUInt32LE(o + 8);
    const virtualAddress = buf.readUInt32LE(o + 12);
    const rawSize = buf.readUInt32LE(o + 16);
    const rawPointer = buf.readUInt32LE(o + 20);
    const rawEnd = Math.min(buf.length, rawPointer + rawSize);
    const entropy =
      rawSize > 0 && rawPointer < rawEnd ? calcShannonEntropy(buf.subarray(rawPointer, rawEnd)) : 0;
    sections.push({ name, virtualSize, virtualAddress, rawSize, rawPointer, entropy });
  }

  const rvaToOffset = (rva) => {
    for (const s of sections) {
      const span = s.virtualSize || s.rawSize; // 按虚拟跨度匹配，防止 `rawSize` 越过下节虚拟起点
      if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
        const delta = rva - s.virtualAddress;
        if (delta < s.rawSize && s.rawPointer + delta < buf.length) return s.rawPointer + delta;
      }
    }
    return -1;
  };
  const vaToOffset = (va) => (va >= imageBase ? rvaToOffset(va - imageBase) : -1);

  return {
    isPe32,
    imageBase,
    importRva,
    delayImportRva,
    resourceRva,
    sections,
    rvaToOffset,
    vaToOffset,
  };
}

/** 解析 PE32 标准导入表（`DataDirectory[1]`）与延迟导入表（`DataDirectory[13]`）的 DLL 与函数名。 */
function parsePe32Imports(buf, pe) {
  const importDlls = [];
  const seenDlls = new Set(); // 去重标准导入与延迟导入同名 DLL
  const importFuncs = new Map();
  if (!pe.isPe32) return { importDlls, importFuncs };

  const recordDllAndThunks = (dll, thunkOff, resolveAddr) => {
    const lowerDll = dll.toLowerCase();
    if (!seenDlls.has(lowerDll)) {
      seenDlls.add(lowerDll);
      importDlls.push(dll);
    }
    const fnSet = importFuncs.get(lowerDll) ?? new Set();
    let tOff = thunkOff;
    for (let i = 0; tOff >= 0 && tOff + 4 <= buf.length && i < PE32.maxImportFuncsPerDll; i++) {
      const val = buf.readUInt32LE(tOff);
      tOff += 4;
      if (val === 0) break;
      if ((val & 0x80000000) !== 0) continue; // 跳过按序号导入项
      const ibnOff = resolveAddr(val);
      if (ibnOff >= 0 && ibnOff + 2 < buf.length) {
        const fnName = readCStringBounded(buf, ibnOff + 2, 128);
        if (fnName) fnSet.add(fnName);
      }
    }
    importFuncs.set(lowerDll, fnSet);
  };

  // 1. 标准导入表（DataDirectory[1]）
  if (pe.importRva !== 0) {
    let off = pe.rvaToOffset(pe.importRva);
    while (off >= 0 && off + 20 <= buf.length && importDlls.length < PE32.maxImportDlls) {
      const origFirstThunk = buf.readUInt32LE(off);
      const nameRva = buf.readUInt32LE(off + 12);
      const firstThunk = buf.readUInt32LE(off + 16);
      if (nameRva === 0) break;
      const nameOff = pe.rvaToOffset(nameRva);
      if (nameOff < 0) break;
      const dll = readCStringBounded(buf, nameOff, 128);
      if (!dll || /[^\x20-\x7e]/.test(dll)) break;
      const thunkRva = origFirstThunk || firstThunk;
      recordDllAndThunks(dll, thunkRva !== 0 ? pe.rvaToOffset(thunkRva) : -1, pe.rvaToOffset);
      off += 20;
    }
  }

  // 2. 延迟导入表（DataDirectory[13]）：`grAttrs & 1` 表示 RVA，否则为旧版 VC++ 绝对 VA，双向回退兼容。
  if (pe.delayImportRva !== 0) {
    let off = pe.rvaToOffset(pe.delayImportRva);
    while (off >= 0 && off + 32 <= buf.length && importDlls.length < PE32.maxImportDlls) {
      const grAttrs = buf.readUInt32LE(off);
      const szName = buf.readUInt32LE(off + 4);
      const pInt = buf.readUInt32LE(off + 16);
      if (szName === 0) break;
      const primary = (grAttrs & 1) !== 0 ? pe.rvaToOffset : pe.vaToOffset;
      const fallback = (grAttrs & 1) !== 0 ? pe.vaToOffset : pe.rvaToOffset;
      const resolveAddr = (addr) => {
        const hit = primary(addr);
        return hit >= 0 ? hit : fallback(addr);
      };
      const nameOff = resolveAddr(szName);
      if (nameOff < 0) break;
      const dll = readCStringBounded(buf, nameOff, 128);
      if (!dll || /[^\x20-\x7e]/.test(dll)) break;
      recordDllAndThunks(dll, pInt !== 0 ? resolveAddr(pInt) : -1, resolveAddr);
      off += 32;
    }
  }

  return { importDlls, importFuncs };
}

/** 遍历 PE32 `.rsrc` 指定资源类型 ID（如 `RT_DIALOG(5)` 或 `RT_RCDATA(10)`）的全部叶子资源项。 */
function listPeResourcesByType(buf, pe, targetTypeId) {
  if (!pe.isPe32 || pe.resourceRva === 0) return [];
  const rsrcBase = pe.rvaToOffset(pe.resourceRva);
  if (rsrcBase < 0) return [];

  const readDir = (dirOff) => {
    if (dirOff < 0 || dirOff + 16 > buf.length) return [];
    const total = buf.readUInt16LE(dirOff + 12) + buf.readUInt16LE(dirOff + 14);
    const items = [];
    for (let i = 0; i < total; i++) {
      const eo = dirOff + 16 + i * 8;
      if (eo + 8 > buf.length) break;
      const nameOrId = buf.readUInt32LE(eo);
      const dataOrSub = buf.readUInt32LE(eo + 4);
      let name = null;
      if ((nameOrId & 0x80000000) !== 0) {
        const strOff = rsrcBase + (nameOrId & 0x7fffffff);
        if (strOff + 2 <= buf.length) {
          const charLen = buf.readUInt16LE(strOff);
          if (strOff + 2 + charLen * 2 <= buf.length) {
            name = buf.subarray(strOff + 2, strOff + 2 + charLen * 2).toString("utf16le");
          }
        }
      }
      items.push({
        id: name === null ? nameOrId : null,
        name,
        isDir: (dataOrSub & 0x80000000) !== 0,
        offset: rsrcBase + (dataOrSub & 0x7fffffff),
      });
    }
    return items;
  };

  const results = [];
  for (const typeEntry of readDir(rsrcBase)) {
    if (typeEntry.id !== targetTypeId || !typeEntry.isDir) continue;
    for (const nameEntry of readDir(typeEntry.offset)) {
      if (!nameEntry.isDir) continue;
      for (const leaf of readDir(nameEntry.offset)) {
        if (leaf.isDir || leaf.offset + 8 > buf.length) continue;
        const fileOff = pe.rvaToOffset(buf.readUInt32LE(leaf.offset));
        const dataSize = buf.readUInt32LE(leaf.offset + 4);
        if (fileOff >= 0 && fileOff + dataSize <= buf.length) {
          results.push({
            id: nameEntry.id,
            name: nameEntry.name ?? String(nameEntry.id),
            langId: leaf.id,
            offset: fileOff,
            size: dataSize,
          });
        }
      }
    }
  }
  return results;
}

/** 读取 `DLGTEMPLATE` / `DLGTEMPLATEEX` 中的 `sz_Or_Ord` 字段（`0x0000` 空、`0xFFFF+u16` 序号或 UTF-16LE 串）。 */
function readDialogSzOrOrd(buf, pos) {
  if (pos + 2 > buf.length) return { text: "", ord: null, next: buf.length };
  const word = buf.readUInt16LE(pos);
  if (word === 0x0000) return { text: "", ord: null, next: pos + 2 };
  if (word === 0xffff) {
    const ord = pos + 4 <= buf.length ? buf.readUInt16LE(pos + 2) : null;
    return { text: "", ord, next: Math.min(buf.length, pos + 4) };
  }
  let end = pos;
  while (end + 2 <= buf.length && buf.readUInt16LE(end) !== 0) end += 2;
  const text = buf.subarray(pos, end).toString("utf16le");
  return { text, ord: null, next: Math.min(buf.length, end + 2) };
}

/** 解析单个 PE `RT_DIALOG`（同时兼容标准 `DLGTEMPLATE` 与扩展 `DLGTEMPLATEEX`），提取标题与子控件文案。 */
function parseDialogTemplate(buf) {
  if (buf.length < 18) return null;
  const isEx = buf.length >= 26 && buf.readUInt16LE(0) === 1 && buf.readUInt16LE(2) === 0xffff;
  const style = isEx ? buf.readUInt32LE(12) : buf.readUInt32LE(0);
  const itemCount = isEx ? buf.readUInt16LE(16) : buf.readUInt16LE(8);
  let p = isEx ? 26 : 18;

  p = readDialogSzOrOrd(buf, p).next; // 跳过菜单字段
  p = readDialogSzOrOrd(buf, p).next; // 跳过窗口类字段
  const titleField = readDialogSzOrOrd(buf, p);
  p = titleField.next;

  if ((style & 0x40) !== 0) {
    // 含 `DS_SETFONT` 时跳过字号（及 `DLGTEMPLATEEX` 的字重/斜体/字符集）与字体名
    p += isEx ? 6 : 2;
    p = readDialogSzOrOrd(buf, p).next;
  }

  const controls = [];
  for (let i = 0; i < itemCount; i++) {
    p = (p + 3) & ~3; // 每个 `DLGITEMTEMPLATE` 必须 4 字节对齐
    if (p + (isEx ? 24 : 18) > buf.length) break;
    const id = isEx ? buf.readUInt32LE(p + 20) : buf.readUInt16LE(p + 16);
    p += isEx ? 24 : 18;
    p = readDialogSzOrOrd(buf, p).next; // 跳过控件类
    const textField = readDialogSzOrOrd(buf, p);
    p = textField.next;
    if (p + 2 > buf.length) break;
    const extraCount = buf.readUInt16LE(p);
    p += 2 + extraCount;
    if (textField.text) controls.push({ id, text: textField.text });
  }
  return { title: titleField.text, controls };
}

/**
 * 在 PE32 标准导入表与延迟导入表中查找指定 DLL 目标函数集合对应的 IAT 槽虚拟地址（VA）。
 * 用于顺着 `USER32.dll!DialogBoxParamA` / `CreateDialogParamA` 精确定位启动设置对话框过程 `dlgProc`。
 */
function findPe32ImportIatVas(buf, pe, targetDllLower, targetFuncNames) {
  const iatVas = new Set();
  if (!pe.isPe32) return iatVas;

  // 1. 标准导入表（DataDirectory[1]）
  if (pe.importRva !== 0) {
    let off = pe.rvaToOffset(pe.importRva);
    for (let d = 0; off >= 0 && off + 20 <= buf.length && d < PE32.maxImportDlls; d++, off += 20) {
      const origFirstThunk = buf.readUInt32LE(off);
      const nameRva = buf.readUInt32LE(off + 12);
      const firstThunk = buf.readUInt32LE(off + 16);
      if (nameRva === 0) break;
      const nameOff = pe.rvaToOffset(nameRva);
      if (nameOff < 0) break;
      const dll = readCStringBounded(buf, nameOff, 128);
      if (!dll || /[^\x20-\x7e]/.test(dll)) break;
      if (dll.toLowerCase() !== targetDllLower || firstThunk === 0) continue;
      let tOff = pe.rvaToOffset(origFirstThunk || firstThunk);
      for (
        let i = 0;
        tOff >= 0 && tOff + 4 <= buf.length && i < PE32.maxImportFuncsPerDll;
        i++, tOff += 4
      ) {
        const val = buf.readUInt32LE(tOff);
        if (val === 0) break;
        if ((val & 0x80000000) !== 0) continue;
        const ibnOff = pe.rvaToOffset(val);
        if (ibnOff >= 0 && ibnOff + 2 < buf.length) {
          const fnName = readCStringBounded(buf, ibnOff + 2, 128);
          if (targetFuncNames.has(fnName)) iatVas.add(pe.imageBase + firstThunk + i * 4);
        }
      }
    }
  }

  // 2. 延迟导入表（DataDirectory[13]）
  if (pe.delayImportRva !== 0) {
    let off = pe.rvaToOffset(pe.delayImportRva);
    for (let d = 0; off >= 0 && off + 32 <= buf.length && d < PE32.maxImportDlls; d++, off += 32) {
      const grAttrs = buf.readUInt32LE(off);
      const szName = buf.readUInt32LE(off + 4);
      const pIat = buf.readUInt32LE(off + 12);
      const pInt = buf.readUInt32LE(off + 16);
      if (szName === 0) break;
      const isRva = (grAttrs & 1) !== 0;
      const resolveAddr = (addr) => {
        const hit = isRva ? pe.rvaToOffset(addr) : pe.vaToOffset(addr);
        return hit >= 0 ? hit : isRva ? pe.vaToOffset(addr) : pe.rvaToOffset(addr);
      };
      const nameOff = resolveAddr(szName);
      if (nameOff < 0) break;
      const dll = readCStringBounded(buf, nameOff, 128);
      if (!dll || /[^\x20-\x7e]/.test(dll)) break;
      if (dll.toLowerCase() !== targetDllLower || pIat === 0 || pInt === 0) continue;
      const iatBaseVa = isRva ? pe.imageBase + pIat : pIat;
      let tOff = resolveAddr(pInt);
      for (
        let i = 0;
        tOff >= 0 && tOff + 4 <= buf.length && i < PE32.maxImportFuncsPerDll;
        i++, tOff += 4
      ) {
        const val = buf.readUInt32LE(tOff);
        if (val === 0) break;
        if ((val & 0x80000000) !== 0) continue;
        const ibnOff = resolveAddr(val);
        if (ibnOff >= 0 && ibnOff + 2 < buf.length) {
          const fnName = readCStringBounded(buf, ibnOff + 2, 128);
          if (targetFuncNames.has(fnName)) iatVas.add(iatBaseVa + i * 4);
        }
      }
    }
  }

  return iatVas;
}

/**
 * 沿 PE32 `USER32.dll!DialogBoxParamA` / `CreateDialogParamA` 调用点定位启动设置 `dlgProc` 代码偏移，
 * 扫描 `dlgProc` 及其同编译单元局部辅助函数直接引用的 `.rdata`/`.data` CP932 字符串字面量（零硬编码日文锚点）。
 */
function scanLegacyStartupRdataStrings(buf, pe, dialogId = null) {
  const codeSec =
    pe.sections.find((s) => s.name === ".text" && s.rawSize > 0) ??
    pe.sections.find(
      (s) => s.rawSize > 0 && s.name !== ".rdata" && s.name !== ".data" && s.name !== ".rsrc",
    );
  const dataSecs = pe.sections.filter(
    (s) =>
      (s.name === ".rdata" || s.name === ".data") &&
      s.rawSize > 0 &&
      s.rawPointer + s.rawSize <= buf.length,
  );
  if (!codeSec || codeSec.rawPointer + codeSec.rawSize > buf.length || dataSecs.length === 0) {
    return { exact: [], fragments: [] };
  }

  const dlgApiVas = findPe32ImportIatVas(
    buf,
    pe,
    "user32.dll",
    new Set(["DialogBoxParamA", "CreateDialogParamA"]),
  );
  if (dlgApiVas.size === 0) return { exact: [], fragments: [] };

  const codeStart = codeSec.rawPointer;
  const codeEnd = codeStart + codeSec.rawSize;
  const codeVaMin = pe.imageBase + codeSec.virtualAddress;
  const codeVaMax = codeVaMin + (codeSec.virtualSize || codeSec.rawSize);
  const codeSlice = buf.subarray(codeStart, codeEnd);

  // 定位所有调用 `DialogBoxParamA`/`CreateDialogParamA` 的指令偏移（含 `FF 15 [iat]` 直调与 `FF 25 [iat]` 跳板）
  const callSites = [];
  const thunkTargetOffs = [];
  for (const iatVa of dlgApiVas) {
    const callPat = Buffer.allocUnsafe(6);
    callPat[0] = 0xff;
    callPat[1] = 0x15;
    callPat.writeUInt32LE(iatVa, 2);
    for (let pos = 0; (pos = codeSlice.indexOf(callPat, pos)) !== -1; pos += 6) {
      callSites.push(codeStart + pos);
    }
    const jmpPat = Buffer.allocUnsafe(6);
    jmpPat[0] = 0xff;
    jmpPat[1] = 0x25;
    jmpPat.writeUInt32LE(iatVa, 2);
    for (let pos = 0; (pos = codeSlice.indexOf(jmpPat, pos)) !== -1; pos += 6) {
      thunkTargetOffs.push(codeStart + pos);
    }
  }
  if (thunkTargetOffs.length > 0) {
    const thunkSet = new Set(thunkTargetOffs);
    for (let p = codeStart; p + 5 <= codeEnd; p++) {
      if (buf[p] === 0xe8 && thunkSet.has(p + 5 + buf.readInt32LE(p + 1))) callSites.push(p);
    }
  }
  if (callSites.length === 0) return { exact: [], fragments: [] };

  // 在调用点前参数压栈序列中读取指向代码节的 `lpDialogFunc` (`dlgProc`) 入口偏移
  const matchedProcs = new Set();
  const allProcs = new Set();
  const hasNumericDlgId = Number.isInteger(dialogId) && dialogId > 0 && dialogId <= 0xffff;
  for (const siteOff of callSites) {
    const lookStart = Math.max(codeStart, siteOff - PE32.dlgProcLookbackBytes);
    let matchesId = false;
    if (hasNumericDlgId) {
      for (let q = lookStart; q < siteOff; q++) {
        if (dialogId <= 0x7f && buf[q] === 0x6a && buf[q + 1] === dialogId) matchesId = true;
        else if (q + 5 <= siteOff && buf[q] === 0x68 && buf.readUInt32LE(q + 1) === dialogId) {
          matchesId = true;
        }
      }
    }
    for (let q = lookStart; q + 5 <= siteOff; q++) {
      const op = buf[q];
      const isPushOrMovImm = op === 0x68 || (op >= 0xb8 && op <= 0xbf);
      const immOff = isPushOrMovImm ? q + 1 : op === 0xc7 && q + 7 <= siteOff ? q + 3 : -1;
      if (immOff < 0 || immOff + 4 > siteOff) continue;
      const candVa = buf.readUInt32LE(immOff);
      if (candVa < codeVaMin || candVa >= codeVaMax) continue;
      const procOff = pe.vaToOffset(candVa);
      if (procOff >= codeStart && procOff < codeEnd) {
        allProcs.add(procOff);
        if (matchesId) matchedProcs.add(procOff);
      }
    }
  }

  const targetProcs = matchedProcs.size > 0 ? [...matchedProcs] : [...allProcs];
  if (targetProcs.length === 0) return { exact: [], fragments: [] };

  const resolveDataStringAtVa = (va) => {
    if (va < pe.imageBase) return null;
    const rva = va - pe.imageBase;
    for (const s of dataSecs) {
      const span = s.virtualSize || s.rawSize;
      if (rva < s.virtualAddress || rva >= s.virtualAddress + span) continue;
      const delta = rva - s.virtualAddress;
      if (delta >= s.rawSize) return null;
      const strOff = s.rawPointer + delta;
      // 仅接受节首或紧跟 NUL 终止符后的完整 C 字符串起点，杜绝命中字符串尾半截或表项内部
      if (strOff > s.rawPointer && buf[strOff - 1] !== 0) return null;
      const secEnd = s.rawPointer + s.rawSize;
      const nulOff = buf.indexOf(0, strOff);
      if (nulOff <= strOff || nulOff >= secEnd || nulOff - strOff > 160) return null;
      const seg = buf.subarray(strOff, nulOff);
      if (!hasNonAsciiByte(seg)) return null;
      try {
        const text = DECODER_CP932_FATAL.decode(seg);
        return !text.includes("%") && isCleanJapaneseText(text) ? text : null;
      } catch {
        return null;
      }
    }
    return null;
  };

  const exactSet = new Set();
  const fragmentSet = new Set();
  for (const procOff of targetProcs) {
    const scanStart = Math.max(codeStart, procOff - PE32.dlgProcScanBeforeBytes);
    const scanEnd = Math.min(codeEnd, procOff + PE32.dlgProcScanAfterBytes);
    for (let p = scanStart; p + 4 <= scanEnd; p++) {
      // 跳过 `FF 15`/`FF 25` 间接调用/跳转的 IAT 槽地址操作数
      if (p >= 2 && buf[p - 2] === 0xff && (buf[p - 1] === 0x15 || buf[p - 1] === 0x25)) continue;
      const text = resolveDataStringAtVa(buf.readUInt32LE(p));
      if (!text) continue;
      // 前导空格（如 `" ピクセル"`）或尾随冒号（如 `"画面解像度 : "`）归为动态拼接片段，其余归为下拉框整串
      if (/^\s|\s*[:：]\s*$/.test(text)) fragmentSet.add(text);
      else exactSet.add(text);
    }
  }
  return { exact: [...exactSet], fragments: [...fragmentSet] };
}

/**
 * 提取初代 `legacy-wsc` 主程序的启动设置对话框（PE `.rsrc` `RT_DIALOG`）及 `.rdata` 下拉框/动态分辨率文案。
 * 返回 `{ dialogId, dialogTitle, exactStrings, fragmentStrings }`；未检出启动设置对话框时返回 `null`。
 */
export function extractLegacyStartupUi(exePathOrBuf) {
  const buf = readBufferInput(exePathOrBuf, "PE 主程序");
  const pe = parsePe32Structure(buf);
  if (!pe.isPe32) return null;

  const dialogs = [];
  for (const res of listPeResourcesByType(buf, pe, PE32.rtDialogTypeId)) {
    const parsed = parseDialogTemplate(buf.subarray(res.offset, res.offset + res.size));
    if (!parsed) continue;
    const jpControls = parsed.controls.filter((c) => hasNonAsciiChar(c.text));
    if (!hasNonAsciiChar(parsed.title) && jpControls.length === 0) continue;
    dialogs.push({ dialogId: res.id ?? res.name, langId: res.langId, ...parsed, jpControls });
  }
  if (dialogs.length === 0) return null;

  // 优先选含日文标题且非空日文控件最多的启动设置对话框
  dialogs.sort(
    (a, b) =>
      Number(hasNonAsciiChar(b.title)) - Number(hasNonAsciiChar(a.title)) ||
      b.jpControls.length - a.jpControls.length,
  );
  const mainDlg = dialogs[0];
  const rdataStrings = scanLegacyStartupRdataStrings(buf, pe, mainDlg.dialogId);

  const fragmentStrings = [...new Set(rdataStrings.fragments)];
  const exactSet = new Set();
  if (hasNonAsciiChar(mainDlg.title)) exactSet.add(mainDlg.title);
  for (const ctrl of mainDlg.jpControls) {
    // 若静态控件文案仅由 ASCII 数字/符号 + 已知动态片段组成（如 `"800 x 600 ピクセル"`），交给片段规则统一替换，不重复造词条
    const coveredByFragment = fragmentStrings.some(
      (frag) => ctrl.text.includes(frag) && !hasNonAsciiChar(ctrl.text.replaceAll(frag, "")),
    );
    if (!coveredByFragment) exactSet.add(ctrl.text);
  }
  for (const s of rdataStrings.exact) exactSet.add(s);

  return {
    dialogId: mainDlg.dialogId,
    dialogTitle: mainDlg.title,
    exactStrings: [...exactSet],
    fragmentStrings,
  };
}

/** 从 PE `.rsrc` `VS_VERSION_INFO` 读取指定 UTF-16LE 版本键（如 `ProductName` / `FileVersion` / `FileDescription`）。 */
function extractPeVersionString(buf, key) {
  const keyBuf = Buffer.from(`${key}\0`, "utf16le");
  const idx = buf.indexOf(keyBuf);
  if (idx === -1) return null;
  let pos = idx + keyBuf.length;
  const alignLimit = Math.min(buf.length, pos + 8);
  while (pos + 2 <= alignLimit && buf[pos] === 0 && buf[pos + 1] === 0) pos += 2;
  let end = pos;
  const maxEnd = Math.min(buf.length, pos + 256);
  while (end + 2 <= maxEnd && !(buf[end] === 0 && buf[end + 1] === 0)) end += 2;
  if (end <= pos) return null;
  const val = buf.subarray(pos, end).toString("utf16le").trim();
  if (!val) return null;
  for (let i = 0; i < val.length; i++) {
    if (val.charCodeAt(i) < 0x20) return null;
  }
  return val;
}

/** 统计 5B 机器码模式在 PE 中的出现次数（用于检测 `AdvHD 1.5.x` 的 `CP_THREAD_ACP` 陷阱）。 */
function countPatternOccurrences(buf, pattern) {
  let count = 0;
  let pos = 0;
  while ((pos = buf.indexOf(pattern, pos)) !== -1) {
    count++;
    pos += pattern.length;
  }
  return count;
}

/** 从初代 `.WSC` 主程序提取窗口标题（优先 `.rsrc` `FileDescription`，否则扫 `.data` 洁净 CP932 串）。 */
function extractLegacyWindowTitle(buf, pe, fileDescription, productName) {
  if (fileDescription && hasNonAsciiChar(fileDescription)) return fileDescription;
  const dataSec = pe.sections.find((s) => s.name === ".data");
  if (dataSec && dataSec.rawPointer + dataSec.rawSize <= buf.length) {
    const slice = buf.subarray(dataSec.rawPointer, dataSec.rawPointer + dataSec.rawSize);
    for (let p = 0; p < slice.length;) {
      while (p < slice.length && slice[p] === 0) p++;
      let e = p;
      while (e < slice.length && slice[e] !== 0) e++;
      const len = e - p;
      if (len >= 6 && len <= 128) {
        const seg = slice.subarray(p, e);
        if (hasNonAsciiByte(seg)) {
          try {
            const s = DECODER_CP932_FATAL.decode(seg).trim();
            if (s.length >= 3 && isCleanJapaneseText(s)) {
              return s;
            }
          } catch {
            // 非合法 CP932 静态数据跳过，属正常二进制扫描现象
          }
        }
      }
      p = e + 1;
    }
  }
  return productName ?? fileDescription ?? null;
}

/**
 * 从 PE32 `.rsrc` `RT_RCDATA`（类型 `10`）中按不区分大小写的资源名提取内嵌 `ARC v2`（如 `10/SCRIPT`）。
 * 校验切片为合法 `ARC v2` 后返回独立 `Buffer`；未命中或非 `ARC v2` 返回 `null`。
 */
export function extractEmbeddedArc(exePathOrBuf, resourceName = "SCRIPT") {
  const buf = readBufferInput(exePathOrBuf, "PE 主程序");
  const pe = parsePe32Structure(buf);
  const targetUpper = String(resourceName).toUpperCase();
  for (const res of listPeResourcesByType(buf, pe, PE32.rtRcdataTypeId)) {
    if (res.name.toUpperCase() !== targetUpper) continue;
    const slice = buf.subarray(res.offset, res.offset + res.size);
    if (detectArcVersion(slice) === 2) return Buffer.from(slice);
  }
  return null;
}

/**
 * 在现代 `AdvHD.exe` 的 `.rdata`/`.data` 节中自动扫描 256 项 `.ws2` 指令参数签名表。
 * 命中后返回长度为 256 的深冻结数组（未定义槽位为 `null`）；未命中返回 `null`。
 */
export function extractWs2OpcodeTable(exePathOrBuf) {
  const buf = readBufferInput(exePathOrBuf, "AdvHD.exe");
  const pe = parsePe32Structure(buf);
  if (!pe.isPe32) return null;

  const readSigAt = (off) => {
    const sig = [];
    for (let k = 0; k < WS2.maxSigLen; k++) {
      if (off + k >= buf.length) return null;
      const b = buf[off + k];
      if (b === 0xff) return sig;
      if (b > WS2.maxArgType) return null;
      sig.push(b);
    }
    return null;
  };

  for (const sec of pe.sections) {
    if (sec.name !== ".rdata" && sec.name !== ".data") continue;
    const secEnd = Math.min(buf.length, sec.rawPointer + sec.rawSize) - 256 * 4;
    for (let p = sec.rawPointer; p <= secEnd; p += 4) {
      if (buf.readUInt32LE(p) === 0 || buf.readUInt32LE(p + 0xff * 4) !== 0) continue;
      // 以跨代恒定的 `0x01`/`0x14`/`0x15` 签名作三点锚定
      const off01 = pe.vaToOffset(buf.readUInt32LE(p + 0x01 * 4));
      const off14 = pe.vaToOffset(buf.readUInt32LE(p + 0x14 * 4));
      const off15 = pe.vaToOffset(buf.readUInt32LE(p + 0x15 * 4));
      if (off01 < 0 || off14 < 0 || off15 < 0) continue;
      if (
        readSigAt(off01)?.join(",") !== "0,1,5,4,4" ||
        readSigAt(off14)?.join(",") !== "4,6,8,6,8,0" ||
        readSigAt(off15)?.join(",") !== "6,8,0"
      ) {
        continue;
      }

      const table = Array.from({ length: 256 }, () => null);
      let valid = true;
      for (let op = 0; op < 256; op++) {
        const ptr = buf.readUInt32LE(p + op * 4);
        if (ptr === 0) continue;
        const off = pe.vaToOffset(ptr);
        const sig = off >= 0 ? readSigAt(off) : null;
        if (!sig) {
          valid = false;
          break;
        }
        table[op] = Object.freeze(sig);
      }
      if (valid) return Object.freeze(table);
    }
  }
  return null;
}

/**
 * 检查候选 32 位 `.exe`：识别代际（`modern-ws2` / `legacy-wsc` / `non-advhd`）、导入库、Unicode/ANSI GDI、
 * 版本元数据、PE `.rsrc` 内嵌 `ARC v2`、`.ws2` 签名表及 `AdvHD 1.5.x` `CP_THREAD_ACP` 陷阱。
 */
export function inspectAdvhdExe(exePathOrBuf) {
  const buf = readBufferInput(exePathOrBuf, "PE 主程序");
  const pe = parsePe32Structure(buf);
  const { importDlls, importFuncs } = parsePe32Imports(buf, pe);
  const lowerDlls = new Set(importDlls.map((d) => d.toLowerCase()));
  const gdiFuncs = importFuncs.get("gdi32.dll") ?? new Set();

  const importsWinmm = lowerDlls.has("winmm.dll");
  const importsEmote = lowerDlls.has("emotedriver.dll");
  const importsLua51 = lowerDlls.has("lua5.1.dll");
  const importsLua53 = lowerDlls.has("lua5.3.dll");
  const importsAdvhdLang = lowerDlls.has("advhdlang.dll");
  const isUnicodeGdi = gdiFuncs.has("CreateFontIndirectW");

  const productName = extractPeVersionString(buf, "ProductName");
  const fileVersion = extractPeVersionString(buf, "FileVersion");
  const fileDescription = extractPeVersionString(buf, "FileDescription");

  const embeddedArcs = [];
  for (const res of listPeResourcesByType(buf, pe, PE32.rtRcdataTypeId)) {
    if (detectArcVersion(buf.subarray(res.offset, res.offset + res.size)) === 2) {
      embeddedArcs.push({ name: res.name, offset: res.offset, size: res.size });
    }
  }

  const ws2Table = extractWs2OpcodeTable(buf);
  const hasWs2OpcodeTable = ws2Table !== null;
  const ws2OpcodeCount = ws2Table ? ws2Table.filter(Boolean).length : 0;

  const pushCp932Count = countPatternOccurrences(buf, PE32.pushCp932Op);
  const pushUtf8Count = countPatternOccurrences(buf, PE32.pushUtf8Op);
  const hasThreadAcpTrap = hasWs2OpcodeTable && pushCp932Count === 0; // `1.5.x` 未显式传 `932` 给 `MultiByteToWideChar`

  const hasLegacyHints =
    buf.includes(PE32.legacyChapterAnchor) ||
    (buf.includes(Buffer.from("Rio.arc\0", "ascii")) &&
      buf.includes(Buffer.from("Chip.arc\0", "ascii")));

  let classification = "non-advhd";
  if (hasWs2OpcodeTable) classification = "modern-ws2";
  else if (pe.isPe32 && importsWinmm && gdiFuncs.has("CreateFontIndirectA") && hasLegacyHints) {
    classification = "legacy-wsc";
  }

  const windowTitle =
    classification === "legacy-wsc"
      ? extractLegacyWindowTitle(buf, pe, fileDescription, productName)
      : (productName ?? fileDescription ?? null);
  const legacyStartupUi = classification === "legacy-wsc" ? extractLegacyStartupUi(buf) : null;

  return {
    size: buf.length,
    isPe32: pe.isPe32,
    classification,
    isUnicodeGdi,
    importsWinmm,
    importsEmote,
    importsLua51,
    importsLua53,
    importsAdvhdLang,
    productName,
    fileVersion,
    fileDescription,
    windowTitle,
    legacyStartupUi,
    embeddedArcs,
    hasWs2OpcodeTable,
    ws2OpcodeCount,
    pushCp932Count,
    pushUtf8Count,
    hasThreadAcpTrap,
    importDlls,
    maxEntropy: pe.sections.reduce((m, s) => Math.max(m, s.entropy), 0),
    sections: pe.sections,
  };
}

// ---------------- 2. `ARC v1` / `ARC v2` 封包容器读写与校验 ----------------

/** 内部统一探测 `ARC v1` (`1`) / `ARC v2` (`2`) / 非 ARC (`null`)，供 `detectArcVersion` 与流式 `readArc` 共用。 */
function probeArcVersion(probe, totalSize, readSlice) {
  if (totalSize < 16 || probe.length < 16) return null;

  // 优先核验 `ARC v1`：扩展名组连续且均为 1..4 个大写 ASCII 字母数字 + 尾部 `\0`
  const extCount = probe.readUInt32LE(0);
  if (
    extCount >= 1 &&
    extCount <= ARC.v1MaxExtCount &&
    4 + extCount * ARC.v1ExtRecordSize <= probe.length
  ) {
    let expectedIdx = 4 + extCount * ARC.v1ExtRecordSize;
    let okV1 = true;
    for (let i = 0; i < extCount && okV1; i++) {
      const o = 4 + i * ARC.v1ExtRecordSize;
      const fc = probe.readUInt32LE(o + 4);
      const ioff = probe.readUInt32LE(o + 8);
      if (fc === 0 || ioff !== expectedIdx) {
        okV1 = false;
        break;
      }
      let sawZero = false;
      let extLen = 0;
      for (let k = 0; k < 4; k++) {
        const c = probe[o + k];
        if (c === 0) sawZero = true;
        else if (sawZero || !((c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39))) {
          okV1 = false;
          break;
        } else extLen++;
      }
      if (extLen === 0) okV1 = false;
      expectedIdx += fc * ARC.v1EntryRecordSize;
    }
    if (okV1 && expectedIdx <= totalSize) return 1;
  }

  // 核验 `ARC v2`：`u32 entryCount + u32 indexByteSize`，且首条在偏移 `16` 处为合法非空 UTF-16LE 文件名
  const entryCount = probe.readUInt32LE(0);
  const indexByteSize = probe.readUInt32LE(4);
  if (
    entryCount >= 1 &&
    entryCount <= ARC.v2MaxEntryCount &&
    indexByteSize >= entryCount * ARC.v2MinEntrySize &&
    ARC.v2HeaderSize + indexByteSize <= totalSize
  ) {
    const needLen = Math.min(totalSize, ARC.v2HeaderSize + Math.min(indexByteSize, 528));
    const head = probe.length >= needLen ? probe : readSlice(0, needLen);
    const limit = Math.min(head.length, ARC.v2HeaderSize + indexByteSize);
    let p = ARC.v2HeaderSize + 8;
    let chars = 0;
    while (p + 2 <= limit && chars < 260) {
      const cu = head.readUInt16LE(p);
      if (cu === 0) return chars >= 1 ? 2 : null;
      if (cu < 0x20) return null;
      chars++;
      p += 2;
    }
  }
  return null;
}

/** 精确判定缓冲区属于 `ARC v1` (`1`)、`ARC v2` (`2`) 还是非 ARC (`null`)。 */
export function detectArcVersion(bufOrHeader) {
  const buf = toBuffer(bufOrHeader, "ARC 数据");
  return probeArcVersion(buf, buf.length, (off, len) => buf.subarray(off, off + len));
}

/**
 * 读取 `ARC v1` 或 `ARC v2` 封包（支持文件路径与 `Buffer`）。
 * 路径模式且 `withData: false` 时仅读取头部与索引区，绝不将数百 MB 媒体载荷读入内存。
 */
export function readArc(pathOrBuf, { withData = false } = {}) {
  return withSliceReader(pathOrBuf, "ARC 封包", ({ size, read }) => {
    if (size < 16) throw new Error(`ARC 文件过小: ${size} B`);
    const probe = read(0, Math.min(size, 4 + ARC.v1MaxExtCount * ARC.v1ExtRecordSize + 512));
    const version = probeArcVersion(probe, size, read);
    if (version === null) throw new Error("输入不是合法的 AdvHD ARC v1 或 ARC v2 封包");

    if (version === 1) {
      const extCount = probe.readUInt32LE(0);
      const extTableSize = 4 + extCount * ARC.v1ExtRecordSize;
      const extTable = read(0, extTableSize);
      const groups = [];
      let totalFiles = 0;
      for (let i = 0; i < extCount; i++) {
        const o = 4 + i * ARC.v1ExtRecordSize;
        const ext = extTable
          .subarray(o, o + 4)
          .toString("ascii")
          .replace(/\0+$/, "");
        const count = extTable.readUInt32LE(o + 4);
        groups.push({ ext, count, indexOffset: extTable.readUInt32LE(o + 8) });
        totalFiles += count;
      }
      const indexBytes = totalFiles * ARC.v1EntryRecordSize;
      const indexBuf = read(extTableSize, indexBytes);
      const entries = [];
      for (const g of groups) {
        const relBase = g.indexOffset - extTableSize;
        for (let j = 0; j < g.count; j++) {
          const eo = relBase + j * ARC.v1EntryRecordSize;
          const stemSlot = indexBuf.subarray(eo, eo + ARC.v1StemSlotSize);
          const z = stemSlot.indexOf(0);
          const stem = defaultDecodeCp932(z >= 0 ? stemSlot.subarray(0, z) : stemSlot);
          const entrySize = indexBuf.readUInt32LE(eo + 13);
          const offset = indexBuf.readUInt32LE(eo + 17);
          if (offset + entrySize > size) {
            throw new Error(
              `ARC v1 成员 ${stem}.${g.ext} 偏移越界: ${offset}+${entrySize}>${size}`,
            );
          }
          const item = { name: `${stem}.${g.ext}`, size: entrySize, offset };
          if (withData) item.data = Buffer.from(read(offset, entrySize));
          entries.push(item);
        }
      }
      return { version: 1, indexByteSize: extTableSize + indexBytes, totalSize: size, entries };
    }

    const entryCount = probe.readUInt32LE(0);
    const indexByteSize = probe.readUInt32LE(4);
    const dataBase = ARC.v2HeaderSize + indexByteSize;
    const indexBuf = read(ARC.v2HeaderSize, indexByteSize);
    const entries = [];
    for (let i = 0, p = 0; i < entryCount; i++) {
      if (p + 10 > indexBuf.length) throw new Error(`ARC v2 索引第 ${i} 项截断`);
      const entrySize = indexBuf.readUInt32LE(p);
      const relOffset = indexBuf.readUInt32LE(p + 4);
      p += 8;
      let end = p;
      while (end + 2 <= indexBuf.length && !(indexBuf[end] === 0 && indexBuf[end + 1] === 0)) {
        end += 2;
      }
      if (end + 2 > indexBuf.length) {
        throw new Error(`ARC v2 索引第 ${i} 项文件名缺少 UTF-16LE 终止符`);
      }
      const name = indexBuf.subarray(p, end).toString("utf16le");
      p = end + 2;
      const offset = dataBase + relOffset;
      if (offset + entrySize > size) {
        throw new Error(`ARC v2 成员 ${name} 偏移越界: ${offset}+${entrySize}>${size}`);
      }
      const item = { name, size: entrySize, offset };
      if (withData) item.data = Buffer.from(read(offset, entrySize));
      entries.push(item);
    }
    return { version: 2, indexByteSize, totalSize: size, entries };
  });
}

/** 按文件名（大小写不敏感）从 `ARC v1`/`ARC v2` 单点读取指定成员 `Buffer`。 */
export function readArcEntry(pathOrBuf, entryName) {
  const target = String(entryName).toLowerCase();
  const hit = readArc(pathOrBuf, { withData: false }).entries.find(
    (e) => e.name.toLowerCase() === target,
  );
  if (!hit) return null;
  return withSliceReader(pathOrBuf, `ARC 成员 ${hit.name}`, ({ read }) =>
    Buffer.from(read(hit.offset, hit.size)),
  );
}

/** `ARC v1` / `ARC v2` 公共只读校验内核：验证版本、成员数、布局排序及未声明成员逐字节恒等。 */
function verifyArcCommon(outInput, origInput, expectedVersion, expectedChangedFiles, checkLayout) {
  const outArc = readArc(outInput, { withData: true });
  const origArc = readArc(origInput, { withData: true });
  const tag = `ARC v${expectedVersion}`;
  if (outArc.version !== expectedVersion || origArc.version !== expectedVersion) {
    throw new Error(`${tag} 版本不符: out=${outArc.version}, orig=${origArc.version}`);
  }
  if (outArc.entries.length !== origArc.entries.length) {
    throw new Error(
      `${tag} 成员数不匹配: 期望 ${origArc.entries.length}，实际 ${outArc.entries.length}`,
    );
  }
  checkLayout(outArc);

  const expectedSet = new Set(expectedChangedFiles.map((n) => n.toLowerCase()));
  const origMap = new Map(origArc.entries.map((e) => [e.name.toLowerCase(), e]));
  const changedFiles = [];
  for (const e of outArc.entries) {
    const key = e.name.toLowerCase();
    const orig = origMap.get(key);
    if (!orig) throw new Error(`${tag} 出现原包不存在的成员: ${e.name}`);
    if (Buffer.compare(e.data, orig.data) !== 0) {
      if (!expectedSet.has(key)) throw new Error(`${tag} 未声明成员发生非预期改动: ${e.name}`);
      changedFiles.push(e.name);
    }
  }
  return { entryCount: outArc.entries.length, changedFiles, totalSize: outArc.totalSize };
}

/**
 * 打包初代 `ARC v1`（`entries: [{ name, data }]`）。
 * 扩展名按 4B 无符号字节升序，组内按 13B `stem` 槽无符号字节升序；强检 `CP932(stem)` 1..12 B（第 13 字节保底 `\0`）。
 */
export function writeArcV1(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("writeArcV1 需要至少 1 个成员");
  }
  const byExt = new Map();
  for (const item of entries) {
    const dot = item.name.lastIndexOf(".");
    if (dot <= 0 || dot === item.name.length - 1) {
      throw new Error(`ARC v1 成员名必须包含合法扩展名: ${JSON.stringify(item.name)}`);
    }
    const stem = item.name.slice(0, dot);
    const ext = item.name.slice(dot + 1).toUpperCase();
    if (!/^[A-Z0-9]{1,4}$/.test(ext)) {
      throw new Error(`ARC v1 扩展名须为 1..4 个 ASCII 字母数字: ${JSON.stringify(ext)}`);
    }
    const stemBytes = encodeCp932Strict(stem);
    if (stemBytes.length === 0 || stemBytes.length > ARC.v1MaxStemBytes) {
      throw new Error(
        `ARC v1 文件主名超限（允许 1..12 B CP932）: ${JSON.stringify(stem)} (${stemBytes.length} B)`,
      );
    }
    const stemSlot = Buffer.alloc(ARC.v1StemSlotSize, 0);
    stemBytes.copy(stemSlot, 0);
    const extSlot = Buffer.alloc(4, 0);
    extSlot.write(ext, 0, ext.length, "ascii");
    const data = toBuffer(item.data, `ARC v1 成员 ${item.name}`);
    let group = byExt.get(ext);
    if (!group) {
      group = { ext, extSlot, items: [] };
      byExt.set(ext, group);
    }
    group.items.push({ name: `${stem}.${ext}`, stemSlot, data });
  }

  const groups = [...byExt.values()].sort((a, b) => Buffer.compare(a.extSlot, b.extSlot));
  for (const g of groups) {
    g.items.sort((a, b) => Buffer.compare(a.stemSlot, b.stemSlot));
    for (let i = 1; i < g.items.length; i++) {
      if (Buffer.compare(g.items[i - 1].stemSlot, g.items[i].stemSlot) === 0) {
        throw new Error(`ARC v1 存在重复成员名: ${g.items[i].name}`);
      }
    }
  }

  const extTableSize = 4 + groups.length * ARC.v1ExtRecordSize;
  const totalFiles = groups.reduce((s, g) => s + g.items.length, 0);
  const indexSize = totalFiles * ARC.v1EntryRecordSize;
  const headerBuf = Buffer.alloc(extTableSize + indexSize, 0);
  headerBuf.writeUInt32LE(groups.length, 0);

  let curIndexOff = extTableSize;
  let curDataOff = extTableSize + indexSize;
  const dataParts = [headerBuf];
  groups.forEach((g, gi) => {
    const go = 4 + gi * ARC.v1ExtRecordSize;
    g.extSlot.copy(headerBuf, go);
    headerBuf.writeUInt32LE(g.items.length, go + 4);
    headerBuf.writeUInt32LE(curIndexOff, go + 8);
    for (const item of g.items) {
      item.stemSlot.copy(headerBuf, curIndexOff);
      headerBuf.writeUInt32LE(item.data.length, curIndexOff + 13);
      headerBuf.writeUInt32LE(curDataOff, curIndexOff + 17);
      curIndexOff += ARC.v1EntryRecordSize;
      curDataOff += item.data.length;
      dataParts.push(item.data);
    }
  });
  return Buffer.concat(dataParts);
}

/** 独立只读校验 `ARC v1` 落盘产物：断言排序、偏移连续及未声明成员逐字节恒等。 */
export function verifyArcV1(outInput, origInput, { expectedChangedFiles = [] } = {}) {
  return verifyArcCommon(outInput, origInput, 1, expectedChangedFiles, (outArc) => {
    let cursor = outArc.indexByteSize;
    let prevExt = null;
    let prevStemSlot = null;
    for (const e of outArc.entries) {
      if (e.offset !== cursor) {
        throw new Error(`ARC v1 成员 ${e.name} 偏移不连续: 期望 ${cursor}，实际 ${e.offset}`);
      }
      cursor += e.size;
      const dot = e.name.lastIndexOf(".");
      const ext = e.name.slice(dot + 1).toUpperCase();
      const stemSlot = Buffer.alloc(ARC.v1StemSlotSize, 0);
      encodeCp932Strict(e.name.slice(0, dot)).copy(stemSlot, 0);
      if (prevExt !== null) {
        if (ext < prevExt) throw new Error(`ARC v1 扩展名未按升序排列: ${prevExt} -> ${ext}`);
        if (ext === prevExt && Buffer.compare(prevStemSlot, stemSlot) >= 0) {
          throw new Error(`ARC v1 组内成员未按严格升序排列: ${e.name}`);
        }
      }
      prevExt = ext;
      prevStemSlot = stemSlot;
    }
    if (cursor !== outArc.totalSize) {
      throw new Error(`ARC v1 末尾载荷未对齐文件长度: ${cursor} !== ${outArc.totalSize}`);
    }
  });
}

/**
 * 打包现代 `ARC v2`（`entries: [{ name, data }]`）。
 * 强制按文件名 UTF-16 码元升序排列（满足引擎二分查找不变量）并重算相对载荷偏移。
 */
export function writeArcV2(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("writeArcV2 需要至少 1 个成员");
  }
  const sorted = entries
    .map((e) => ({ name: String(e.name), data: toBuffer(e.data, `ARC v2 成员 ${e.name}`) }))
    .sort((a, b) => compareUtf16CodeUnits(a.name, b.name));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].name === sorted[i].name) {
      throw new Error(`ARC v2 存在重复成员名: ${sorted[i].name}`);
    }
  }

  const indexParts = [];
  let relOff = 0;
  for (const item of sorted) {
    const nameUtf16 = Buffer.from(`${item.name}\0`, "utf16le");
    const rec = Buffer.allocUnsafe(8 + nameUtf16.length);
    rec.writeUInt32LE(item.data.length, 0);
    rec.writeUInt32LE(relOff, 4);
    nameUtf16.copy(rec, 8);
    indexParts.push(rec);
    relOff += item.data.length;
  }
  const indexBuf = Buffer.concat(indexParts);
  const header = Buffer.allocUnsafe(ARC.v2HeaderSize);
  header.writeUInt32LE(sorted.length, 0);
  header.writeUInt32LE(indexBuf.length, 4);
  return Buffer.concat([header, indexBuf, ...sorted.map((item) => item.data)]);
}

/** 独立只读校验 `ARC v2` 落盘产物：断言 UTF-16 码元严格升序、偏移连续及未声明成员逐字节恒等。 */
export function verifyArcV2(outInput, origInput, { expectedChangedFiles = [] } = {}) {
  return verifyArcCommon(outInput, origInput, 2, expectedChangedFiles, (outArc) => {
    let cursor = ARC.v2HeaderSize + outArc.indexByteSize;
    for (let i = 0; i < outArc.entries.length; i++) {
      const e = outArc.entries[i];
      if (i > 0 && compareUtf16CodeUnits(outArc.entries[i - 1].name, e.name) >= 0) {
        throw new Error(
          `ARC v2 成员未按 UTF-16 码元严格升序排列: ${outArc.entries[i - 1].name} -> ${e.name}`,
        );
      }
      if (e.offset !== cursor) {
        throw new Error(`ARC v2 成员 ${e.name} 偏移不连续: 期望 ${cursor}，实际 ${e.offset}`);
      }
      cursor += e.size;
    }
    if (cursor !== outArc.totalSize) {
      throw new Error(`ARC v2 末尾载荷未对齐文件长度: ${cursor} !== ${outArc.totalSize}`);
    }
  });
}

// ---------------- 3. 剧本物理旋转层（ROR(2)/ROL(2) + 8B 未旋转尾部） ----------------

/**
 * 解密 `.WSC`/`.ws2` 剧本物理层：主体逐字节右旋 2 位（`ROR(2)`），
 * 末尾 8 字节 `trailer8` 属于未参与旋转的固定尾元数据，原样截取保留；断言主体末字节为 `0xFF`。
 */
export function decryptScriptPayload(rawInput) {
  const buf = toBuffer(rawInput, "剧本密文");
  if (buf.length < ARC.scriptTrailerSize + 1) {
    throw new Error(`剧本密文过短（至少 9 B）: ${buf.length} B`);
  }
  const codeLen = buf.length - ARC.scriptTrailerSize;
  const code = Buffer.allocUnsafe(codeLen);
  for (let i = 0; i < codeLen; i++) {
    const b = buf[i];
    code[i] = ((b >> 2) | (b << 6)) & 0xff;
  }
  if (code[codeLen - 1] !== ARC.scriptEndOpcode) {
    throw new Error(
      `剧本主体解密后末字节不是 0xFF 终止符: 0x${code[codeLen - 1].toString(16).padStart(2, "0")}`,
    );
  }
  return { code, trailer8: Buffer.from(buf.subarray(codeLen)) };
}

/** 加密 `.WSC`/`.ws2` 剧本物理层：主体逐字节左旋 2 位（`ROL(2)`），末尾原样拼回未旋转 8 字节 `trailer8`。 */
export function encryptScriptPayload(codeInput, trailer8Input) {
  const code = toBuffer(codeInput, "剧本明文主体");
  const trailer8 = toBuffer(trailer8Input, "剧本 8B 尾部");
  if (code.length < 1 || code[code.length - 1] !== ARC.scriptEndOpcode) {
    throw new Error("剧本明文主体必须非空且以 0xFF 结尾");
  }
  if (trailer8.length !== ARC.scriptTrailerSize) {
    throw new Error(`剧本尾部必须恰好为 8 字节，实际 ${trailer8.length} 字节`);
  }
  const out = Buffer.allocUnsafe(code.length + ARC.scriptTrailerSize);
  for (let i = 0; i < code.length; i++) {
    const b = code[i];
    out[i] = ((b << 2) | (b >> 6)) & 0xff;
  }
  trailer8.copy(out, code.length);
  return out;
}

/** 校验两份已解析剧本的 `trailer8` 与指令总数一致，并返回旧/新指令偏移到序号的映射表。 */
function assertScriptBaseMatch(orig, out, label) {
  if (!out.trailer8.equals(orig.trailer8)) {
    throw new Error(`${label} 末尾 8 字节 trailer8 发生变化`);
  }
  if (out.instructions.length !== orig.instructions.length) {
    throw new Error(
      `${label} 指令总数变化: 原=${orig.instructions.length}, 新=${out.instructions.length}`,
    );
  }
  return {
    origIdxByOff: new Map(orig.instructions.map((ins, idx) => [ins.opOffset, idx])),
    outIdxByOff: new Map(out.instructions.map((ins, idx) => [ins.opOffset, idx])),
  };
}

// ---------------- 4. 初代 `.WSC` 线性解析、重定位补丁与独立校验 ----------------

/**
 * 内部解析已解密 `.WSC` 字节码主体（供 `readWsc`、`patchWsc`、`verifyWsc` 共用单一解析内核）。
 * 跳转约定：`0x01` 为 11B 相对偏移（基准为 `opOffset + 11`），`0x06` 为 6B 绝对偏移（`op + u32 target + u8`），
 * `0x02` 选项中 `subOp === 0x06` 同样为 5B 绝对偏移（`u32 target + u8`）。
 */
function parseWscCode(code, decode) {
  const instructions = [];
  const jumps = [];
  const items = [];
  const opOffsetSet = new Set();

  for (let p = 0; p < code.length;) {
    const opOffset = p;
    opOffsetSet.add(opOffset);
    const op = code[p];

    if (op === ARC.scriptEndOpcode) {
      if (p !== code.length - 1) {
        throw new Error(`.WSC 在文件尾前遇到 0xFF: offset=${p}/${code.length}`);
      }
      instructions.push({ opOffset, op, length: 1, raw: code.subarray(p, p + 1) });
      break;
    }

    if (op === 0x01) {
      if (p + 11 > code.length) throw new Error(`.WSC 0x01 截断 at ${p}`);
      const relDelta = code.readInt32LE(p + 6);
      const target = p + 11 + relDelta;
      jumps.push({ opOffset, kind: "wsc_rel_01", relDelta, target });
      instructions.push({ opOffset, op, length: 11, raw: code.subarray(p, p + 11), target });
      p += 11;
      continue;
    }

    if (op === 0x06) {
      if (p + 6 > code.length) throw new Error(`.WSC 0x06 截断 at ${p}`);
      const absTarget = code.readUInt32LE(p + 1);
      if (absTarget !== 0) jumps.push({ opOffset, kind: "wsc_abs_06", target: absTarget });
      instructions.push({
        opOffset,
        op,
        length: 6,
        raw: code.subarray(p, p + 6),
        target: absTarget,
      });
      p += 6;
      continue;
    }

    if (op === 0x02) {
      if (p + 3 > code.length) throw new Error(`.WSC 0x02 头部截断 at ${p}`);
      const header3 = code.subarray(p, p + 3);
      const count = code[p + 1];
      p += 3;
      const choices = [];
      for (let ci = 0; ci < count; ci++) {
        if (p + 2 > code.length) throw new Error(`.WSC 0x02 选项截断 at ${p}`);
        const choiceId = code.readUInt16LE(p);
        p += 2;
        const z = code.indexOf(0, p);
        if (z < 0) throw new Error(`.WSC 0x02 选项文本缺少 NUL at ${p}`);
        const textBytes = code.subarray(p, z);
        p = z + 1;
        if (p + 4 > code.length) throw new Error(`.WSC 0x02 选项条件截断 at ${p}`);
        const cond3 = code.subarray(p, p + 3);
        p += 3;
        const subOp = code[p++];
        let subTail;
        let subAbsTarget = 0;
        if (subOp === 0x03) {
          if (p + 7 > code.length) throw new Error(`.WSC 0x02 subOp=0x03 截断 at ${p}`);
          subTail = code.subarray(p, p + 7);
          p += 7;
        } else if (subOp === 0x06) {
          if (p + 5 > code.length) throw new Error(`.WSC 0x02 subOp=0x06 截断 at ${p}`);
          subAbsTarget = code.readUInt32LE(p);
          subTail = code.subarray(p, p + 5);
          if (subAbsTarget !== 0) {
            jumps.push({ opOffset, choiceIndex: ci, kind: "wsc_choice_06", target: subAbsTarget });
          }
          p += 5;
        } else if (subOp === 0x07) {
          const z2 = code.indexOf(0, p);
          if (z2 < 0) throw new Error(`.WSC 0x02 subOp=0x07 缺少 NUL at ${p}`);
          subTail = code.subarray(p, z2 + 1);
          p = z2 + 1;
        } else {
          throw new Error(`.WSC 0x02 未知子操作码 0x${subOp.toString(16)} at ${p - 1}`);
        }
        choices.push({ choiceId, textBytes, cond3, subOp, subTail, subAbsTarget });
        if (textBytes.length > 0) {
          const msg = decode(textBytes);
          if (hasTranslatableContent(msg)) {
            items.push({
              kind: "wsc_choice",
              opOffset,
              choiceIndex: ci,
              choiceId,
              newlineStyle: detectNewlineStyle(msg),
              message: msg,
            });
          }
        }
      }
      instructions.push({
        opOffset,
        op,
        length: p - opOffset,
        raw: code.subarray(opOffset, p),
        header3,
        choices,
      });
      continue;
    }

    if (op === 0x42) {
      if (p + 6 > code.length) throw new Error(`.WSC 0x42 前缀截断 at ${p}`);
      const prefix6 = code.subarray(p, p + 6);
      p += 6;
      const z1 = code.indexOf(0, p);
      if (z1 < 0) throw new Error(`.WSC 0x42 说话人缺少 NUL at ${p}`);
      const speakerBytes = code.subarray(p, z1);
      p = z1 + 1;
      const z2 = code.indexOf(0, p);
      if (z2 < 0) throw new Error(`.WSC 0x42 对白缺少 NUL at ${p}`);
      const msgBytes = code.subarray(p, z2);
      p = z2 + 1;
      instructions.push({
        opOffset,
        op,
        length: p - opOffset,
        raw: code.subarray(opOffset, p),
        prefix6,
        speakerBytes,
        msgBytes,
      });
      if (msgBytes.length > 0 || speakerBytes.length > 0) {
        const msg = decode(msgBytes);
        const spk = speakerBytes.length > 0 ? decode(speakerBytes) : "";
        if (hasTranslatableContent(msg) || hasTranslatableContent(spk)) {
          const entry = {
            kind: "wsc_talk",
            opOffset,
            newlineStyle: detectNewlineStyle(msg),
            message: msg,
          };
          if (speakerBytes.length > 0) entry.name = spk;
          items.push(entry);
        }
      }
      continue;
    }

    const singlePrefix = WSC.singleStringPrefix[op];
    if (singlePrefix !== undefined) {
      if (p + singlePrefix > code.length)
        throw new Error(`.WSC 0x${op.toString(16)} 前缀截断 at ${p}`);
      const prefix = code.subarray(p, p + singlePrefix);
      p += singlePrefix;
      const z = code.indexOf(0, p);
      if (z < 0) throw new Error(`.WSC 0x${op.toString(16)} 字符串缺少 NUL at ${p}`);
      const strBytes = code.subarray(p, z);
      p = z + 1;
      instructions.push({
        opOffset,
        op,
        length: p - opOffset,
        raw: code.subarray(opOffset, p),
        prefix,
        strBytes,
      });
      const translatableKind = WSC.translatableSingleOps[op];
      if (translatableKind && strBytes.length > 0) {
        const msg = decode(strBytes);
        if (hasTranslatableContent(msg)) {
          items.push({
            kind: translatableKind,
            opOffset,
            newlineStyle: detectNewlineStyle(msg),
            message: msg,
          });
        }
      }
      continue;
    }

    const fixedLen = WSC.fixedLengths[op];
    if (fixedLen !== undefined) {
      if (p + fixedLen > code.length) {
        throw new Error(`.WSC 定长指令 0x${op.toString(16)} (${fixedLen}B) 截断 at ${p}`);
      }
      instructions.push({ opOffset, op, length: fixedLen, raw: code.subarray(p, p + fixedLen) });
      p += fixedLen;
      continue;
    }

    throw new Error(`.WSC 未知操作码 0x${op.toString(16).padStart(2, "0")} at offset ${p}`);
  }

  for (const j of jumps) {
    if (!opOffsetSet.has(j.target)) {
      throw new Error(`.WSC 跳转目标未命中指令边界: from=${j.opOffset} -> target=${j.target}`);
    }
  }
  return { instructions, jumps, items };
}

/** 解析初代 `.WSC` 加密剧本，返回全部指令结构、跳转表、可译条目与 8B `trailer8`。 */
export function readWsc(rawInput, { decode = defaultDecodeCp932 } = {}) {
  const { code, trailer8 } = decryptScriptPayload(rawInput);
  const parsed = parseWscCode(code, decode);
  return { ...parsed, trailer8, codeLength: code.length };
}

/**
 * 对初代 `.WSC` 应用译文补丁并重定位全部 `0x01` 相对跳转与 `0x06`/`0x02[0x06]` 绝对跳转。
 * 强检全部传入编辑项均命中可译指令，防止偏移拼写错误静默丢译文。
 */
export function patchWsc(origRawInput, edits = [], { encode } = {}) {
  const { code, trailer8 } = decryptScriptPayload(origRawInput);
  const parsed = parseWscCode(code, defaultDecodeCp932);
  const editByOffset = new Map();
  const choiceEditByKey = new Map();

  for (const e of edits) {
    if (!Number.isInteger(e.opOffset)) throw new TypeError("WSC 编辑项缺少整数 opOffset");
    if (Number.isInteger(e.choiceIndex)) {
      const key = `${e.opOffset}:${e.choiceIndex}`;
      if (choiceEditByKey.has(key)) throw new Error(`WSC 选项编辑项重复: ${key}`);
      choiceEditByKey.set(key, e);
    } else {
      if (editByOffset.has(e.opOffset)) throw new Error(`WSC 指令编辑项重复: ${e.opOffset}`);
      editByOffset.set(e.opOffset, e);
    }
  }

  // 第一遍：重建各指令字节并建立 `oldOffset -> newOffset` 映射表。
  const rebuilt = [];
  const offsetMap = new Map();
  let newPos = 0;

  for (const ins of parsed.instructions) {
    offsetMap.set(ins.opOffset, newPos);
    let chunk;
    let choiceJumpRelPos = null;

    if (ins.op === 0x42 && editByOffset.has(ins.opOffset)) {
      const e = editByOffset.get(ins.opOffset);
      editByOffset.delete(ins.opOffset);
      const spkBytes =
        e.name !== undefined
          ? encodeEditValue(e.name, encode, `WSC 0x42@${ins.opOffset}.name`)
          : ins.speakerBytes;
      const msgBytes =
        e.message !== undefined
          ? encodeEditValue(e.message, encode, `WSC 0x42@${ins.opOffset}.message`)
          : ins.msgBytes;
      if (ins.msgBytes.length > 0 && msgBytes.length === 0) {
        throw new Error(`WSC 0x42@${ins.opOffset} 严禁将非空对白改为空串`);
      }
      chunk = Buffer.concat([ins.prefix6, spkBytes, Buffer.of(0x00), msgBytes, Buffer.of(0x00)]);
    } else if (WSC.translatableSingleOps[ins.op] && editByOffset.has(ins.opOffset)) {
      const e = editByOffset.get(ins.opOffset);
      editByOffset.delete(ins.opOffset);
      const maxLen =
        ins.op === 0xe0 ? WSC.chapterMaxBytes : ins.op === 0xba ? WSC.floatMaxBytes : Infinity;
      const strBytes = encodeEditValue(
        e.message,
        encode,
        `WSC 0x${ins.op.toString(16)}@${ins.opOffset}`,
        maxLen,
      );
      if (strBytes.length === 0) {
        throw new Error(`WSC 0x${ins.op.toString(16)}@${ins.opOffset} 严禁写为空串`);
      }
      chunk = Buffer.concat([ins.prefix, strBytes, Buffer.of(0x00)]);
    } else if (ins.op === 0x02) {
      const parts = [ins.header3];
      choiceJumpRelPos = [];
      let rel = 3;
      ins.choices.forEach((ch, ci) => {
        const key = `${ins.opOffset}:${ci}`;
        const ce = choiceEditByKey.get(key);
        if (ce) choiceEditByKey.delete(key);
        const textBytes = ce
          ? encodeEditValue(ce.message, encode, `WSC 0x02@${ins.opOffset}[${ci}]`)
          : ch.textBytes;
        if (ce && textBytes.length === 0) {
          throw new Error(`WSC 0x02@${ins.opOffset}[${ci}] 选项严禁写为空串`);
        }
        const idBuf = Buffer.allocUnsafe(2);
        idBuf.writeUInt16LE(ch.choiceId, 0);
        parts.push(idBuf, textBytes, Buffer.of(0x00), ch.cond3, Buffer.of(ch.subOp));
        rel += 2 + textBytes.length + 1 + 3 + 1;
        if (ch.subOp === 0x06 && ch.subAbsTarget !== 0) {
          choiceJumpRelPos.push({ relPos: rel, oldTarget: ch.subAbsTarget });
        }
        parts.push(Buffer.from(ch.subTail));
        rel += ch.subTail.length;
      });
      chunk = Buffer.concat(parts);
    } else {
      chunk = Buffer.from(ins.raw);
    }

    rebuilt.push({ ins, newOffset: newPos, chunk, choiceJumpRelPos });
    newPos += chunk.length;
  }

  if (editByOffset.size > 0 || choiceEditByKey.size > 0) {
    throw new Error(
      `WSC 存在未命中可译指令的编辑项: ops=[${[...editByOffset.keys()].join(",")}], choices=[${[...choiceEditByKey.keys()].join(",")}]`,
    );
  }

  // 第二遍：回填全部 `0x01` 相对跳转、`0x06` 绝对跳转与 `0x02[0x06]` 选项绝对跳转。
  for (const { ins, newOffset, chunk, choiceJumpRelPos } of rebuilt) {
    if (ins.op === 0x01) {
      const newTarget = offsetMap.get(ins.target);
      if (newTarget === undefined)
        throw new Error(`WSC 0x01@${ins.opOffset} 重定位目标缺失: ${ins.target}`);
      chunk.writeInt32LE(newTarget - (newOffset + 11), 6);
    } else if (ins.op === 0x06 && ins.target !== 0) {
      const newTarget = offsetMap.get(ins.target);
      if (newTarget === undefined)
        throw new Error(`WSC 0x06@${ins.opOffset} 重定位目标缺失: ${ins.target}`);
      chunk.writeUInt32LE(newTarget, 1);
    } else if (choiceJumpRelPos) {
      for (const cj of choiceJumpRelPos) {
        const newTarget = offsetMap.get(cj.oldTarget);
        if (newTarget === undefined) {
          throw new Error(`WSC 0x02[0x06]@${ins.opOffset} 重定位目标缺失: ${cj.oldTarget}`);
        }
        chunk.writeUInt32LE(newTarget, cj.relPos);
      }
    }
  }

  return encryptScriptPayload(Buffer.concat(rebuilt.map((r) => r.chunk)), trailer8);
}

/** 独立只读校验 `.WSC` 落盘结果：断言指令序列、`trailer8`、全部跳转目标与未声明字节 100% 恒等。 */
export function verifyWsc(outRawInput, origRawInput, { expectedOpOffsets } = {}) {
  const orig = readWsc(origRawInput);
  const out = readWsc(outRawInput);
  const { origIdxByOff, outIdxByOff } = assertScriptBaseMatch(orig, out, "WSC");
  const expectedSet = expectedOpOffsets ? new Set(expectedOpOffsets) : null;
  const changedOpOffsets = [];

  for (let i = 0; i < orig.instructions.length; i++) {
    const a = orig.instructions[i];
    const b = out.instructions[i];
    if (a.op !== b.op) {
      throw new Error(
        `WSC 第 ${i} 条指令操作码不一致: 0x${a.op.toString(16)} vs 0x${b.op.toString(16)}`,
      );
    }
    if (a.op === 0x01) {
      if (!a.raw.subarray(0, 6).equals(b.raw.subarray(0, 6)) || a.raw[10] !== b.raw[10]) {
        throw new Error(`WSC 0x01@${a.opOffset} 非跳转字节被意外改动`);
      }
      if (origIdxByOff.get(a.target) !== outIdxByOff.get(b.target)) {
        throw new Error(`WSC 0x01@${a.opOffset} 重定位目标错位`);
      }
      continue;
    }
    if (a.op === 0x06) {
      if (a.raw[5] !== b.raw[5]) throw new Error(`WSC 0x06@${a.opOffset} 尾字节被意外改动`);
      if (
        (a.target !== 0 || b.target !== 0) &&
        origIdxByOff.get(a.target) !== outIdxByOff.get(b.target)
      ) {
        throw new Error(`WSC 0x06@${a.opOffset} 重定位目标错位`);
      }
      continue;
    }
    if (a.op === 0x02) {
      if (!a.header3.equals(b.header3) || a.choices.length !== b.choices.length) {
        throw new Error(`WSC 0x02@${a.opOffset} 头部或选项数不一致`);
      }
      for (let ci = 0; ci < a.choices.length; ci++) {
        const ca = a.choices[ci];
        const cb = b.choices[ci];
        if (ca.subOp !== cb.subOp || ca.choiceId !== cb.choiceId || !ca.cond3.equals(cb.cond3)) {
          throw new Error(`WSC 0x02@${a.opOffset}[${ci}] 元数据或条件字节被意外改动`);
        }
        if (ca.subOp === 0x06) {
          if (ca.subTail[4] !== cb.subTail[4]) {
            throw new Error(`WSC 0x02@${a.opOffset}[${ci}] 跳转尾字节被意外改动`);
          }
          if (
            (ca.subAbsTarget !== 0 || cb.subAbsTarget !== 0) &&
            origIdxByOff.get(ca.subAbsTarget) !== outIdxByOff.get(cb.subAbsTarget)
          ) {
            throw new Error(`WSC 0x02@${a.opOffset}[${ci}] 选项跳转重定位错位`);
          }
        } else if (!ca.subTail.equals(cb.subTail)) {
          throw new Error(`WSC 0x02@${a.opOffset}[${ci}] 非跳转子操作参数被意外改动`);
        }
        if (!ca.textBytes.equals(cb.textBytes)) {
          if (expectedSet && !expectedSet.has(a.opOffset)) {
            throw new Error(`WSC 未声明 0x02@${a.opOffset} 被改动`);
          }
          changedOpOffsets.push(a.opOffset);
        }
      }
      continue;
    }
    if (!a.raw.equals(b.raw)) {
      if (expectedSet && !expectedSet.has(a.opOffset)) {
        throw new Error(`WSC 未声明指令 0x${a.op.toString(16)}@${a.opOffset} 发生非预期改动`);
      }
      changedOpOffsets.push(a.opOffset);
    }
  }
  return {
    instructionCount: out.instructions.length,
    jumpCount: out.jumps.length,
    changedOpOffsets: [...new Set(changedOpOffsets)],
  };
}

// ---------------- 5. 现代 `.ws2` 线性解析、重定位补丁与独立校验 ----------------

/** 剥离 `.ws2` 说话人前的排版对齐控制前缀（如 `%LC`/`%LF`/`%LR`），避免模型破坏控制前缀。 */
export function splitSpeakerPrefix(rawSpeaker) {
  const s = String(rawSpeaker ?? "");
  const m = WS2.speakerPrefixRegex.exec(s);
  return m ? { namePrefix: m[1], name: m[2] } : { namePrefix: "", name: s };
}

/** 写回时将说话人控制前缀与译后姓名重新拼合（译文已自带相同前缀时不重复拼接）。 */
export function joinSpeakerPrefix(namePrefix, cleanName) {
  const prefix = String(namePrefix ?? "");
  const name = String(cleanName ?? "");
  return !prefix || name.startsWith(prefix) ? name : `${prefix}${name}`;
}

/** 按 `.ws2` 参数类型编号（`0..10`）从字节码流读取单个参数并返回 `{ raw, nextPos }`。 */
function readWs2TypedArg(code, pos, type, op) {
  if (type === 8) return { raw: Buffer.alloc(0), nextPos: pos }; // 零字节标记位
  if (type === 6 || type === 9 || type === 10) {
    const z = code.indexOf(0, pos);
    if (z < 0) throw new Error(`.ws2 op 0x${op.toString(16)} 字符串缺少 NUL at ${pos}`);
    return { raw: code.subarray(pos, z), nextPos: z + 1 };
  }
  const fixedSize = type === 0 ? 1 : type === 1 || type === 2 ? 2 : type >= 3 && type <= 5 ? 4 : 0;
  if (!fixedSize) throw new Error(`.ws2 未知参数类型 ${type} (op 0x${op.toString(16)} at ${pos})`);
  if (pos + fixedSize > code.length) {
    throw new Error(`.ws2 op 0x${op.toString(16)} 定长参数(${fixedSize}B)截断 at ${pos}`);
  }
  return { raw: code.subarray(pos, pos + fixedSize), nextPos: pos + fixedSize };
}

/** 解析遵循签名表定义的参数序列（含 `type 7` 计数数组）。 */
function readWs2ArgList(code, startPos, sig, op) {
  const args = [];
  let p = startPos;
  for (let ai = 0; ai < sig.length; ai++) {
    const type = sig[ai];
    if (type === 7) {
      if (ai + 1 >= sig.length || p >= code.length) {
        throw new Error(`.ws2 op 0x${op.toString(16)} type 7 数组定义截断 at ${p}`);
      }
      const elemType = sig[++ai];
      const count = code[p++];
      const elements = [];
      for (let k = 0; k < count; k++) {
        const res = readWs2TypedArg(code, p, elemType, op);
        elements.push(res.raw);
        p = res.nextPos;
      }
      args.push({ argIndex: ai - 1, type: 7, elemType, elements });
    } else {
      const res = readWs2TypedArg(code, p, type, op);
      args.push({ argIndex: ai, type, raw: res.raw });
      p = res.nextPos;
    }
  }
  return { args, nextPos: p };
}

/** 将 `.ws2` 参数对象数组重新序列化为 `Buffer`。 */
function serializeWs2ArgList(args) {
  const parts = [];
  for (const arg of args) {
    if (arg.type === 7) {
      parts.push(Buffer.of(arg.elements.length));
      for (const el of arg.elements) {
        parts.push(el);
        if (arg.elemType === 6 || arg.elemType === 9 || arg.elemType === 10)
          parts.push(Buffer.of(0x00));
      }
    } else if (arg.type === 6 || arg.type === 9 || arg.type === 10) {
      parts.push(arg.raw, Buffer.of(0x00));
    } else if (arg.type !== 8) {
      parts.push(arg.raw);
    }
  }
  return Buffer.concat(parts);
}

/** 内部解析已解密 `.ws2` 字节码主体（供 `readWs2`、`patchWs2`、`verifyWs2` 共用单一解析内核）。 */
function parseWs2Code(code, opcodeTable, decode) {
  if (!Array.isArray(opcodeTable) || opcodeTable.length !== 256) {
    throw new TypeError("opcodeTable 必须为长度为 256 的 `.ws2` 签名数组");
  }
  const instructions = [];
  const jumps = [];
  const opOffsetSet = new Set();
  const extraNonAsciiType6 = [];

  for (let p = 0; p < code.length;) {
    const opOffset = p;
    opOffsetSet.add(opOffset);
    const op = code[p++];

    if (op === ARC.scriptEndOpcode) {
      if (p !== code.length)
        throw new Error(`.ws2 在文件尾前遇到 0xFF: offset=${opOffset}/${code.length}`);
      instructions.push({ opOffset, op, length: 1, raw: code.subarray(opOffset, p) });
      break;
    }

    if (op === 0x0f) {
      if (p >= code.length) throw new Error(`.ws2 0x0F 计数截断 at ${opOffset}`);
      const count = code[p++];
      const choices = [];
      for (let ci = 0; ci < count; ci++) {
        if (p + 2 > code.length) throw new Error(`.ws2 0x0F 选项编号截断 at ${p}`);
        const choiceId = code.readUInt16LE(p);
        p += 2;
        const z = code.indexOf(0, p);
        if (z < 0) throw new Error(`.ws2 0x0F 选项文本缺少 NUL at ${p}`);
        const textBytes = code.subarray(p, z);
        p = z + 1;
        if (p + 4 > code.length) throw new Error(`.ws2 0x0F 选项尾巴截断 at ${p}`);
        const tail3 = code.subarray(p, p + 3);
        p += 3;
        const subOp = code[p++];
        const subSig = opcodeTable[subOp];
        if (!subSig) throw new Error(`.ws2 0x0F 未知子操作码 0x${subOp.toString(16)} at ${p - 1}`);
        const { args: subArgs, nextPos } = readWs2ArgList(code, p, subSig, subOp);
        p = nextPos;
        let subJumpTarget = 0;
        if (subOp === 0x06 && subArgs.length > 0 && subArgs[0].type === 4) {
          subJumpTarget = subArgs[0].raw.readUInt32LE(0);
          if (subJumpTarget !== 0) {
            jumps.push({ opOffset, choiceIndex: ci, kind: "ws2_choice_06", target: subJumpTarget });
          }
        }
        choices.push({ choiceId, textBytes, tail3, subOp, subArgs, subJumpTarget });
      }
      instructions.push({
        opOffset,
        op,
        length: p - opOffset,
        raw: code.subarray(opOffset, p),
        choices,
      });
      continue;
    }

    const sig = opcodeTable[op];
    if (!sig)
      throw new Error(
        `.ws2 未定义操作码 0x${op.toString(16).padStart(2, "0")} at offset ${opOffset}`,
      );
    const { args, nextPos } = readWs2ArgList(code, p, sig, op);
    p = nextPos;

    const jumpIdxList = WS2.jumpArgIndices[op];
    if (jumpIdxList) {
      for (const ai of jumpIdxList) {
        const arg = args.find((a) => a.argIndex === ai);
        if (arg && arg.type === 4) {
          const target = arg.raw.readUInt32LE(0);
          if (target !== 0)
            jumps.push({ opOffset, argIndex: ai, kind: `ws2_op_${op.toString(16)}`, target });
        }
      }
    }

    // 收集除 `0x14[3]` 与 `0x15[0]` 之外含非 ASCII 的 `type 6` 字符串，用于调查零遗漏诊断。
    for (const arg of args) {
      if (arg.type !== 6) continue;
      if ((op === 0x14 && arg.argIndex === 3) || (op === 0x15 && arg.argIndex === 0)) continue;
      if (hasNonAsciiByte(arg.raw)) {
        extraNonAsciiType6.push({ opOffset, op, argIndex: arg.argIndex, text: decode(arg.raw) });
      }
    }
    instructions.push({
      opOffset,
      op,
      length: p - opOffset,
      raw: code.subarray(opOffset, p),
      args,
    });
  }

  const jumpTargets = new Set();
  for (const j of jumps) {
    if (!opOffsetSet.has(j.target)) {
      throw new Error(`.ws2 跳转目标未命中指令边界: from=${j.opOffset} -> target=${j.target}`);
    }
    jumpTargets.add(j.target);
  }

  // 状态化关联 `0x15` 说话人与后续首条 `0x14` 对白；未绑定的孤立非 ASCII `0x15` 单独产出 `ws2_speaker`。
  const items = [];
  let pendingSpeaker = null;
  const flushPendingSpeaker = () => {
    if (pendingSpeaker && !pendingSpeaker.bound && pendingSpeaker.hasNonAscii) {
      items.push({
        kind: "ws2_speaker",
        speakerOpOffset: pendingSpeaker.opOffset,
        namePrefix: pendingSpeaker.namePrefix,
        newlineStyle: detectNewlineStyle(pendingSpeaker.cleanName),
        message: pendingSpeaker.cleanName,
      });
    }
    pendingSpeaker = null;
  };

  for (const ins of instructions) {
    if (jumpTargets.has(ins.opOffset)) flushPendingSpeaker(); // 控制流汇合点禁止跨分支误绑定说话人
    if (ins.op === 0x15) {
      flushPendingSpeaker();
      const rawBytes = ins.args[0].raw;
      if (rawBytes.length > 0) {
        const { namePrefix, name } = splitSpeakerPrefix(decode(rawBytes));
        if (name.length > 0) {
          pendingSpeaker = {
            opOffset: ins.opOffset,
            namePrefix,
            cleanName: name,
            hasNonAscii: hasNonAsciiChar(name),
            bound: false,
          };
        }
      }
    } else if (ins.op === 0x14) {
      const msgBytes = ins.args.find((a) => a.argIndex === 3)?.raw;
      if (msgBytes && msgBytes.length > 0) {
        const msg = decode(msgBytes);
        if (!hasTranslatableContent(msg)) continue; // 跳过纯 `%P`/`%K`/`%O` 无字控制指令，原字节在 patchWs2 中原样保留
        const item = {
          kind: "ws2_line",
          msgOpOffset: ins.opOffset,
          newlineStyle: detectNewlineStyle(msg),
          message: msg,
        };
        if (pendingSpeaker && !pendingSpeaker.bound) {
          item.speakerOpOffset = pendingSpeaker.opOffset;
          item.namePrefix = pendingSpeaker.namePrefix;
          item.name = pendingSpeaker.cleanName;
          pendingSpeaker.bound = true; // 仅首条 `0x14` 绑定写回该 `0x15`，避免连续对白写冲突
        }
        items.push(item);
      }
    } else if (ins.op === 0x0f) {
      flushPendingSpeaker();
      ins.choices.forEach((ch, ci) => {
        if (ch.textBytes.length > 0) {
          const msg = decode(ch.textBytes);
          if (hasTranslatableContent(msg)) {
            items.push({
              kind: "ws2_choice",
              opOffset: ins.opOffset,
              choiceIndex: ci,
              choiceId: ch.choiceId,
              newlineStyle: detectNewlineStyle(msg),
              message: msg,
            });
          }
        }
      });
    } else if (
      ins.op === 0x01 ||
      ins.op === 0x02 ||
      ins.op === 0x06 ||
      ins.op === 0x07 ||
      ins.op === 0xe6 ||
      ins.op === 0xff
    ) {
      flushPendingSpeaker();
    }
  }
  flushPendingSpeaker();

  return { instructions, jumps, items, extraNonAsciiType6 };
}

/** 解析现代 `.ws2` 加密剧本，返回指令、跳转表、可译条目（已剥离 `%LC`/`%LF`/`%LR`）与 `extraNonAsciiType6`。 */
export function readWs2(
  rawInput,
  { opcodeTable = DEFAULT_WS2_OPCODE_TABLE, decode = defaultDecodeCp932 } = {},
) {
  const { code, trailer8 } = decryptScriptPayload(rawInput);
  const parsed = parseWs2Code(code, opcodeTable, decode);
  return { ...parsed, trailer8, codeLength: code.length };
}

/**
 * 对现代 `.ws2` 应用译文补丁并重定位全部绝对跳转（`0x01[3,4]`、`0x02[0]`、顶层与 `0x0F` 内嵌 `0x06[0]`、`0xE6[0,1]`）。
 * 强检所有传入编辑项均命中可译 `type 6` / 选项槽位且严禁改写只读 `type 9`/`type 10` 资源名。
 */
export function patchWs2(
  origRawInput,
  edits = [],
  { opcodeTable = DEFAULT_WS2_OPCODE_TABLE, encode } = {},
) {
  const { code, trailer8 } = decryptScriptPayload(origRawInput);
  const parsed = parseWs2Code(code, opcodeTable, defaultDecodeCp932);
  const argEdits = new Map(); // `${opOffset}:${argIndex}` -> Buffer
  const choiceEdits = new Map(); // `${opOffset}:${choiceIndex}` -> Buffer

  const putArgEdit = (opOffset, argIndex, bytes, label) => {
    const key = `${opOffset}:${argIndex}`;
    if (argEdits.has(key)) throw new Error(`WS2 重复编辑目标 ${key} (${label})`);
    argEdits.set(key, bytes);
  };

  for (const e of edits) {
    if (Number.isInteger(e.choiceIndex) && Number.isInteger(e.opOffset)) {
      const key = `${e.opOffset}:${e.choiceIndex}`;
      if (choiceEdits.has(key)) throw new Error(`WS2 选项编辑重复: ${key}`);
      const bytes = encodeEditValue(e.message, encode, `WS2 0x0F@${e.opOffset}[${e.choiceIndex}]`);
      if (bytes.length === 0) throw new Error(`WS2 选项严禁写为空串: ${key}`);
      choiceEdits.set(key, bytes);
    } else if (Number.isInteger(e.msgOpOffset)) {
      if (e.message !== undefined) {
        const bytes = encodeEditValue(e.message, encode, `WS2 0x14@${e.msgOpOffset}`);
        if (bytes.length === 0) throw new Error(`WS2 对白严禁写为空串: ${e.msgOpOffset}`);
        putArgEdit(e.msgOpOffset, 3, bytes, "0x14");
      }
      if (Number.isInteger(e.speakerOpOffset) && e.name !== undefined) {
        const fullName =
          typeof e.name === "string" ? joinSpeakerPrefix(e.namePrefix ?? "", e.name) : e.name;
        putArgEdit(
          e.speakerOpOffset,
          0,
          encodeEditValue(fullName, encode, `WS2 0x15@${e.speakerOpOffset}`),
          "0x15",
        );
      }
    } else if (Number.isInteger(e.speakerOpOffset)) {
      const fullName =
        typeof e.message === "string"
          ? joinSpeakerPrefix(e.namePrefix ?? "", e.message)
          : e.message;
      putArgEdit(
        e.speakerOpOffset,
        0,
        encodeEditValue(fullName, encode, `WS2 0x15@${e.speakerOpOffset}`),
        "0x15",
      );
    } else if (Number.isInteger(e.opOffset) && Number.isInteger(e.argIndex)) {
      putArgEdit(
        e.opOffset,
        e.argIndex,
        encodeEditValue(e.message, encode, `WS2 @${e.opOffset}[${e.argIndex}]`),
        `arg[${e.argIndex}]`,
      );
    } else {
      throw new TypeError(`无法识别的 WS2 编辑项: ${JSON.stringify(e)}`);
    }
  }

  // 第一遍：重建指令字节并记录 `oldOffset -> newOffset` 映射及待回填的 `u32` 跳转槽。
  const rebuilt = [];
  const offsetMap = new Map();
  let newPos = 0;

  for (const ins of parsed.instructions) {
    offsetMap.set(ins.opOffset, newPos);
    if (ins.op === 0xff) {
      rebuilt.push({ chunk: Buffer.from([0xff]), patchJumps: [] });
      newPos += 1;
      continue;
    }
    if (ins.op === 0x0f) {
      const parts = [Buffer.of(0x0f, ins.choices.length)];
      const patchJumps = [];
      let rel = 2;
      ins.choices.forEach((ch, ci) => {
        const key = `${ins.opOffset}:${ci}`;
        const textBytes = choiceEdits.get(key) ?? ch.textBytes;
        if (choiceEdits.has(key)) choiceEdits.delete(key);
        const idBuf = Buffer.allocUnsafe(2);
        idBuf.writeUInt16LE(ch.choiceId, 0);
        parts.push(idBuf, textBytes, Buffer.of(0x00), ch.tail3, Buffer.of(ch.subOp));
        rel += 2 + textBytes.length + 1 + 3 + 1;
        const subArgsBuf = serializeWs2ArgList(ch.subArgs);
        if (ch.subOp === 0x06 && ch.subJumpTarget !== 0) {
          patchJumps.push({ relPos: rel, oldTarget: ch.subJumpTarget });
        }
        parts.push(subArgsBuf);
        rel += subArgsBuf.length;
      });
      const chunk = Buffer.concat(parts);
      rebuilt.push({ chunk, patchJumps });
      newPos += chunk.length;
      continue;
    }

    const parts = [Buffer.of(ins.op)];
    const patchJumps = [];
    const jumpIdxList = WS2.jumpArgIndices[ins.op];
    let rel = 1;
    for (const arg of ins.args) {
      if (arg.type === 7) {
        const arrBuf = serializeWs2ArgList([arg]);
        parts.push(arrBuf);
        rel += arrBuf.length;
      } else if (arg.type === 6 || arg.type === 9 || arg.type === 10) {
        const key = `${ins.opOffset}:${arg.argIndex}`;
        const edited = argEdits.get(key);
        if (edited !== undefined) {
          if (arg.type !== 6) {
            throw new Error(
              `WS2 禁止编辑只读资源参数 type ${arg.type} @${ins.opOffset}[${arg.argIndex}]`,
            );
          }
          argEdits.delete(key);
        }
        const raw = edited ?? arg.raw;
        parts.push(raw, Buffer.of(0x00));
        rel += raw.length + 1;
      } else if (arg.type !== 8) {
        const rawCopy = Buffer.from(arg.raw);
        if (jumpIdxList?.includes(arg.argIndex) && arg.type === 4) {
          const oldTarget = rawCopy.readUInt32LE(0);
          if (oldTarget !== 0) patchJumps.push({ relPos: rel, oldTarget });
        }
        parts.push(rawCopy);
        rel += rawCopy.length;
      }
    }
    const chunk = Buffer.concat(parts);
    rebuilt.push({ chunk, patchJumps });
    newPos += chunk.length;
  }

  if (argEdits.size > 0 || choiceEdits.size > 0) {
    throw new Error(
      `WS2 存在未命中可译指令的编辑项: args=[${[...argEdits.keys()].join(",")}], choices=[${[...choiceEdits.keys()].join(",")}]`,
    );
  }

  // 第二遍：回填全部绝对跳转目标新偏移。
  for (const r of rebuilt) {
    for (const pj of r.patchJumps) {
      const newTarget = offsetMap.get(pj.oldTarget);
      if (newTarget === undefined)
        throw new Error(`WS2 跳转重定位目标缺失: oldTarget=${pj.oldTarget}`);
      r.chunk.writeUInt32LE(newTarget, pj.relPos);
    }
  }
  return encryptScriptPayload(Buffer.concat(rebuilt.map((r) => r.chunk)), trailer8);
}

/** 独立只读校验 `.ws2` 落盘产物：断言指令序列、`trailer8`、全部跳转目标、`type 9/10` 资源名及非声明指令恒等。 */
export function verifyWs2(
  outRawInput,
  origRawInput,
  { opcodeTable = DEFAULT_WS2_OPCODE_TABLE, expectedOpOffsets } = {},
) {
  const orig = readWs2(origRawInput, { opcodeTable });
  const out = readWs2(outRawInput, { opcodeTable });
  const { origIdxByOff, outIdxByOff } = assertScriptBaseMatch(orig, out, "WS2");
  const expectedSet = expectedOpOffsets ? new Set(expectedOpOffsets) : null;
  const changedOpOffsets = [];

  for (let i = 0; i < orig.instructions.length; i++) {
    const a = orig.instructions[i];
    const b = out.instructions[i];
    if (a.op !== b.op) {
      throw new Error(
        `WS2 第 ${i} 条指令操作码不一致: 0x${a.op.toString(16)} vs 0x${b.op.toString(16)}`,
      );
    }
    if (a.op === 0x0f) {
      if (a.choices.length !== b.choices.length)
        throw new Error(`WS2 0x0F@${a.opOffset} 选项数不一致`);
      for (let ci = 0; ci < a.choices.length; ci++) {
        const ca = a.choices[ci];
        const cb = b.choices[ci];
        if (ca.choiceId !== cb.choiceId || ca.subOp !== cb.subOp || !ca.tail3.equals(cb.tail3)) {
          throw new Error(`WS2 0x0F@${a.opOffset}[${ci}] 元数据被意外改动`);
        }
        if (ca.subOp === 0x06) {
          if (
            (ca.subJumpTarget !== 0 || cb.subJumpTarget !== 0) &&
            origIdxByOff.get(ca.subJumpTarget) !== outIdxByOff.get(cb.subJumpTarget)
          ) {
            throw new Error(`WS2 0x0F@${a.opOffset}[${ci}] 选项跳转重定位错位`);
          }
        } else if (!serializeWs2ArgList(ca.subArgs).equals(serializeWs2ArgList(cb.subArgs))) {
          throw new Error(`WS2 0x0F@${a.opOffset}[${ci}] 子操作参数被意外改动`);
        }
        if (!ca.textBytes.equals(cb.textBytes)) {
          if (expectedSet && !expectedSet.has(a.opOffset)) {
            throw new Error(`WS2 未声明 0x0F@${a.opOffset} 被改动`);
          }
          changedOpOffsets.push(a.opOffset);
        }
      }
      continue;
    }

    const jumpIdxList = WS2.jumpArgIndices[a.op];
    if (a.args) {
      for (let k = 0; k < a.args.length; k++) {
        const aa = a.args[k];
        const ba = b.args[k];
        if (jumpIdxList?.includes(aa.argIndex) && aa.type === 4) {
          const tA = aa.raw.readUInt32LE(0);
          const tB = ba.raw.readUInt32LE(0);
          if (tA === 0 && tB === 0) continue;
          if (tA === 0 || tB === 0 || origIdxByOff.get(tA) !== outIdxByOff.get(tB)) {
            throw new Error(`WS2 跳转指令 0x${a.op.toString(16)}@${a.opOffset} 目标重定位错位`);
          }
        } else if (aa.type === 9 || aa.type === 10) {
          if (!aa.raw.equals(ba.raw)) {
            throw new Error(
              `WS2 只读资源名 0x${a.op.toString(16)}@${a.opOffset}[${aa.argIndex}] 被破坏`,
            );
          }
        } else if (aa.type === 6) {
          if (!aa.raw.equals(ba.raw)) {
            if (expectedSet && !expectedSet.has(a.opOffset)) {
              throw new Error(`WS2 未声明指令 0x${a.op.toString(16)}@${a.opOffset} 发生非预期改动`);
            }
            changedOpOffsets.push(a.opOffset);
          }
        } else if (aa.type === 7) {
          if (!serializeWs2ArgList([aa]).equals(serializeWs2ArgList([ba]))) {
            throw new Error(
              `WS2 数组参数 0x${a.op.toString(16)}@${a.opOffset}[${aa.argIndex}] 被意外改动`,
            );
          }
        } else if (aa.type !== 8 && !aa.raw.equals(ba.raw)) {
          throw new Error(`WS2 数值参数 0x${a.op.toString(16)}@${a.opOffset} 被意外改动`);
        }
      }
    }
  }
  return {
    instructionCount: out.instructions.length,
    jumpCount: out.jumps.length,
    changedOpOffsets: [...new Set(changedOpOffsets)],
  };
}

// ---------------- 6. 预编译 Lua 5.1 / 5.3 常量池解析、补丁与 `Script.arc` 调查 ----------------

/** 检测缓冲区是否为预编译 Lua `5.1` 或 `5.3` 字节码（`\x1bLua` + `0x51`/`0x53`）。 */
export function isLuaBytecode(bufInput) {
  if (!(bufInput instanceof Uint8Array) || bufInput.length < 12) return false;
  return (
    bufInput[0] === 0x1b &&
    bufInput[1] === 0x4c &&
    bufInput[2] === 0x75 &&
    bufInput[3] === 0x61 &&
    (bufInput[4] === LUA.ver51 || bufInput[4] === LUA.ver53)
  );
}

/**
 * 内部统一解析预编译 Lua `5.1`/`5.3` 原型树，记录所有字符串常量精确字节区间及非字符串区快照。
 * 同一解析内核同时服务 `readLuaStrings`、`patchLuaStrings` 与 `verifyLuaStrings`。
 */
function parseLuaBytecodeInternal(buf) {
  if (!isLuaBytecode(buf)) throw new Error("输入不是合法的预编译 Lua 5.1 / 5.3 字节码");
  const is53 = buf[4] === LUA.ver53;
  const luaVersion = is53 ? "5.3" : "5.1";
  const sizeInt = is53 ? buf[12] : buf[7];
  const sizeSizeT = is53 ? buf[13] : buf[8];
  const sizeInst = is53 ? buf[14] : buf[9];
  const sizeLuaInt = is53 ? buf[15] : 0;
  const sizeLuaNum = is53 ? buf[16] : buf[10];
  if (sizeInt !== 4 || (sizeSizeT !== 4 && sizeSizeT !== 8)) {
    throw new Error(`不支持的 Lua ${luaVersion} 字长布局: int=${sizeInt}, size_t=${sizeSizeT}`);
  }

  // Lua 5.3 头部末含 1B 顶层 `sizeupvalues`（常规 32 位构建为 34B）；Lua 5.1 固定 12B。
  const headerLen = is53 ? 17 + sizeLuaInt + sizeLuaNum + 1 : 12;
  let p = headerLen;
  const constants = [];
  const structureParts = [buf.subarray(0, headerLen)];

  const readInt = () => {
    const v = buf.readInt32LE(p);
    p += 4;
    return v;
  };
  const readSizeT = () => {
    if (sizeSizeT === 4) {
      const v = buf.readUInt32LE(p);
      p += 4;
      return v;
    }
    const v = Number(buf.readBigUInt64LE(p));
    p += 8;
    return v;
  };
  const readStr = () => {
    if (!is53) {
      const sz = readSizeT();
      const out = sz > 0 ? Buffer.from(buf.subarray(p, p + sz - 1)) : Buffer.alloc(0);
      p += sz;
      return out;
    }
    let sz = buf[p++];
    if (sz === 0xff) sz = readSizeT();
    if (sz === 0) return Buffer.alloc(0);
    const out = Buffer.from(buf.subarray(p, p + sz - 1));
    p += sz - 1;
    return out;
  };

  const readProto = (protoPath) => {
    const hdrStart = p;
    readStr(); // 跳过原型调试源文件名（原样保留）
    p += sizeInt * 2 + (is53 ? 3 : 4); // `linedefined`、`lastlinedefined` 及参数/栈字段
    const codeN = readInt();
    p += codeN * sizeInst; // 跳过字节码指令区
    const kN = readInt();
    structureParts.push(buf.subarray(hdrStart, p));

    for (let ki = 0; ki < kN; ki++) {
      const tagPos = p;
      const tag = buf[p++];
      if (tag === 0) {
        structureParts.push(buf.subarray(tagPos, p));
      } else if (tag === 1) {
        p += 1;
        structureParts.push(buf.subarray(tagPos, p));
      } else if (tag === 3) {
        p += sizeLuaNum;
        structureParts.push(buf.subarray(tagPos, p));
      } else if (is53 && tag === 0x13) {
        p += sizeLuaInt;
        structureParts.push(buf.subarray(tagPos, p));
      } else if (tag === LUA.lua53TagShortStr || (is53 && tag === LUA.lua53TagLongStr)) {
        const bytes = readStr();
        constants.push({
          constIndex: constants.length,
          protoPath,
          kIndex: ki,
          tag,
          startOffset: tagPos,
          endOffset: p,
          bytes,
        });
      } else {
        throw new Error(`Lua ${luaVersion} 未知常量类型 0x${tag.toString(16)} at ${tagPos}`);
      }
    }

    const midStart = p;
    if (is53) {
      const upN = readInt();
      p += upN * 2; // Lua 5.3 upvalues 描述表位于子原型之前
    }
    const pN = readInt();
    structureParts.push(buf.subarray(midStart, p));
    for (let i = 0; i < pN; i++) readProto(`${protoPath}.${i}`);

    const dbgStart = p;
    const lineN = readInt();
    p += lineN * sizeInt; // 行号表
    const locN = readInt();
    for (let i = 0; i < locN; i++) {
      readStr();
      p += sizeInt * 2;
    }
    const upNameN = readInt();
    for (let i = 0; i < upNameN; i++) readStr();
    structureParts.push(buf.subarray(dbgStart, p));
  };

  readProto("0");
  if (p !== buf.length)
    throw new Error(`Lua ${luaVersion} 解析未消费到文件尾: ${p} !== ${buf.length}`);
  return { luaVersion, sizeSizeT, constants, structureParts };
}

/**
 * 序列化单条 Lua `5.1`/`5.3` 字符串常量（含标签与长度前缀）。
 * Lua 5.3 严格遵守 `<= 40 B` 用短串标签 `0x04`、`> 40 B` 用长串标签 `0x14`，否则 VM 加载报长度不符。
 */
function encodeLuaStringConstant(luaVersion, sizeSizeT, bytes) {
  if (luaVersion === "5.1") {
    const hdr = Buffer.allocUnsafe(1 + sizeSizeT);
    hdr[0] = 0x04;
    if (sizeSizeT === 4) hdr.writeUInt32LE(bytes.length + 1, 1);
    else hdr.writeBigUInt64LE(BigInt(bytes.length + 1), 1);
    return Buffer.concat([hdr, bytes, Buffer.of(0x00)]);
  }
  const tag =
    bytes.length <= LUA.lua53ShortStrMaxBytes ? LUA.lua53TagShortStr : LUA.lua53TagLongStr;
  const encLen = bytes.length + 1;
  if (encLen < 0xff) return Buffer.concat([Buffer.of(tag, encLen), bytes]);
  const hdr = Buffer.allocUnsafe(2 + sizeSizeT);
  hdr[0] = tag;
  hdr[1] = 0xff;
  if (sizeSizeT === 4) hdr.writeUInt32LE(encLen, 2);
  else hdr.writeBigUInt64LE(BigInt(encLen), 2);
  return Buffer.concat([hdr, bytes]);
}

/** 读取预编译 Lua `5.1`/`5.3` 全部字符串常量（跳过调试文件名、局部变量名与 upvalue 名）。 */
export function readLuaStrings(luaInput) {
  const parsed = parseLuaBytecodeInternal(toBuffer(luaInput, "Lua 字节码"));
  return {
    luaVersion: parsed.luaVersion,
    constants: parsed.constants.map((c) => {
      let isValidUtf8 = true;
      let textUtf8;
      try {
        textUtf8 = DECODER_UTF8_FATAL.decode(c.bytes);
      } catch {
        isValidUtf8 = false;
        textUtf8 = DECODER_UTF8_LOOSE.decode(c.bytes);
      }
      return {
        constIndex: c.constIndex,
        protoPath: c.protoPath,
        kIndex: c.kIndex,
        tag: c.tag,
        bytes: c.bytes,
        textUtf8,
        textCp932: defaultDecodeCp932(c.bytes),
        isValidUtf8,
        hasNonAscii: hasNonAsciiByte(c.bytes),
      };
    }),
  };
}

/**
 * 无损替换预编译 Lua `5.1`/`5.3` 中指定 `constIndex` 的字符串常量字节。
 * Lua 5.3 自动按 `bytes.length <= 40` 切换 `0x04`/`0x14` 标签，其余字节码与调试表 100% 恒等。
 */
export function patchLuaStrings(origLuaInput, replacements) {
  const buf = toBuffer(origLuaInput, "原 Lua 字节码");
  const parsed = parseLuaBytecodeInternal(buf);
  const repMap = new Map();
  const entries =
    replacements instanceof Map
      ? [...replacements.entries()]
      : replacements && typeof replacements === "object"
        ? Object.entries(replacements)
        : [];
  for (const [k, v] of entries) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0 || idx >= parsed.constants.length) {
      throw new RangeError(`Lua 字符串常量索引越界: ${k} (总数 ${parsed.constants.length})`);
    }
    repMap.set(idx, toBuffer(v, `Lua 常量[${idx}]`));
  }

  const chunks = [];
  let cursor = 0;
  for (const c of parsed.constants) {
    if (!repMap.has(c.constIndex)) continue;
    chunks.push(
      buf.subarray(cursor, c.startOffset),
      encodeLuaStringConstant(parsed.luaVersion, parsed.sizeSizeT, repMap.get(c.constIndex)),
    );
    cursor = c.endOffset;
  }
  chunks.push(buf.subarray(cursor));
  return Buffer.concat(chunks);
}

/** 独立只读校验预编译 Lua `5.1`/`5.3`：断言字节码、调试表、未声明常量与 Lua 5.3 `0x04`/`0x14` 标签全合规。 */
export function verifyLuaStrings(outLuaInput, origLuaInput, { expectedConstIndices } = {}) {
  const orig = parseLuaBytecodeInternal(toBuffer(origLuaInput, "原 Lua 字节码"));
  const out = parseLuaBytecodeInternal(toBuffer(outLuaInput, "输出 Lua 字节码"));
  if (orig.luaVersion !== out.luaVersion) {
    throw new Error(`Lua 字节码版本不符: ${orig.luaVersion} vs ${out.luaVersion}`);
  }
  if (orig.constants.length !== out.constants.length) {
    throw new Error(
      `Lua 字符串常量数变化: 原=${orig.constants.length}, 新=${out.constants.length}`,
    );
  }
  if (orig.structureParts.length !== out.structureParts.length) {
    throw new Error("Lua 原型树结构发生变化");
  }
  for (let i = 0; i < orig.structureParts.length; i++) {
    if (!orig.structureParts[i].equals(out.structureParts[i])) {
      throw new Error(`Lua 字节码/非字符串常量/调试区第 ${i} 段发生非预期改动`);
    }
  }
  const expectedSet = expectedConstIndices ? new Set(expectedConstIndices) : null;
  const changedIndices = [];
  for (let i = 0; i < orig.constants.length; i++) {
    const a = orig.constants[i];
    const b = out.constants[i];
    if (out.luaVersion === "5.3") {
      const expectedTag =
        b.bytes.length <= LUA.lua53ShortStrMaxBytes ? LUA.lua53TagShortStr : LUA.lua53TagLongStr;
      if (b.tag !== expectedTag) {
        throw new Error(
          `Lua 5.3 常量 #${i} (${b.bytes.length} B) 标签违规: 期望 0x${expectedTag.toString(16)}, 实际 0x${b.tag.toString(16)}`,
        );
      }
    }
    if (!a.bytes.equals(b.bytes)) {
      if (expectedSet && !expectedSet.has(i)) {
        throw new Error(`Lua 未声明字符串常量 #${i} 发生非预期改动`);
      }
      changedIndices.push(i);
    }
  }
  return { luaVersion: out.luaVersion, constantCount: out.constants.length, changedIndices };
}

/**
 * 调查 `Script.arc`（外置路径或 PE 内嵌 `Buffer`）：
 * 提取 Lua 版本、`ArcFileName.lua` 路由剧情包、`GameInfo.lua` 窗口标题、存档星期/上下午与可见 UI 文本候选，
 * 自动剥离 `lua_sample_name` 的 `%LC` 前缀、过滤开发占位废槽并输出 `galleryAudit` 异作残留审计线索。
 */
export function inspectScriptArc(scriptArcInput) {
  const arc = readArc(scriptArcInput, { withData: true });
  let luaVersion = null;
  const files = [];
  const referencedArcsSet = new Set();
  const urlSet = new Set();
  let windowTitle = null;
  const uiStrings = [];
  const skippedPlaceholders = [];

  for (const entry of arc.entries) {
    if (!isLuaBytecode(entry.data)) {
      files.push({ name: entry.name, size: entry.size, isLua: false, luaVersion: null });
      continue;
    }
    const parsed = readLuaStrings(entry.data);
    if (!luaVersion) luaVersion = parsed.luaVersion;
    files.push({
      name: entry.name,
      size: entry.size,
      isLua: true,
      luaVersion: parsed.luaVersion,
      constantCount: parsed.constants.length,
    });

    const lowerName = entry.name.toLowerCase();
    const isUtf8Lua =
      parsed.luaVersion === "5.3" &&
      (lowerName === "gameinfo.lua" || lowerName.endsWith("_utf8.lua"));
    const decodeConst = (c) => (isUtf8Lua && c.isValidUtf8 ? c.textUtf8 : c.textCp932);
    const encoding = isUtf8Lua ? "utf8" : "tunnel";

    // 采集所有 Lua 脚本中的 HTTP(S) 链接（如问卷/官网 URL），辅助核验 `g_nmsTitleList` 异作残留
    for (const c of parsed.constants) {
      if (LUA.urlRegex.test(c.textUtf8)) urlSet.add(c.textUtf8);
    }

    // 1. 提取 `ArcFileName.lua` / `LegacyGame.lua` 引用的 `.arc` 路由列表
    if (lowerName === "arcfilename.lua" || lowerName === "legacygame.lua") {
      for (const c of parsed.constants) {
        if (/^[A-Za-z0-9_]+\.arc$/i.test(c.textUtf8)) referencedArcsSet.add(c.textUtf8);
      }
    }

    // 2. 提取 `GameInfo.lua` 窗口标题
    if (lowerName === "gameinfo.lua") {
      const titleConst = parsed.constants.find((c) => c.hasNonAscii);
      if (titleConst) {
        const text = decodeConst(titleConst);
        const newlineStyle = detectLuaBytesNewlineStyle(titleConst.bytes);
        windowTitle = {
          luaFile: entry.name,
          constIndex: titleConst.constIndex,
          encoding,
          newlineStyle,
          text,
        };
        uiStrings.push({
          luaFile: entry.name,
          constIndex: titleConst.constIndex,
          kind: "lua_window_title",
          encoding,
          newlineStyle,
          text,
        });
      }
    }

    // 3. Lua 5.3 `LegacyGame_utf8.lua`：提当前日文默认槽、`SaveDataTimeTxt` 子原型日期时间词与 `g_nmsTitleList`
    if (lowerName === "legacygame_utf8.lua") {
      const ks = parsed.constants;
      // 结构化定位 `SaveDataTimeTxt` 子原型（顶层存在该函数名，且子原型同时含日期 `/` 与时间 `:` 分隔符）
      let saveTimeProtoPaths = null;
      if (ks.some((c) => c.protoPath === "0" && c.textUtf8 === "SaveDataTimeTxt")) {
        const protoFlags = new Map();
        for (const c of ks) {
          if (c.protoPath === "0") continue;
          let flags = protoFlags.get(c.protoPath);
          if (!flags) {
            flags = { hasSlash: false, hasColon: false, hasNonAscii: false };
            protoFlags.set(c.protoPath, flags);
          }
          if (c.textUtf8 === "/") flags.hasSlash = true;
          else if (c.textUtf8 === ":") flags.hasColon = true;
          else if (c.hasNonAscii) flags.hasNonAscii = true;
        }
        saveTimeProtoPaths = new Set(
          [...protoFlags.entries()]
            .filter(([, f]) => f.hasSlash && f.hasColon && f.hasNonAscii)
            .map(([pp]) => pp),
        );
      }

      for (let i = 0; i < ks.length; i++) {
        const cur = ks[i];
        const txt = cur.textUtf8;
        if (cur.protoPath === "0") {
          if (txt === "g_exampleName2" && i + 1 < ks.length && ks[i + 1].protoPath === "0") {
            const valConst = ks[i + 1];
            const { namePrefix, name } = splitSpeakerPrefix(valConst.textUtf8);
            uiStrings.push({
              luaFile: entry.name,
              constIndex: valConst.constIndex,
              kind: "lua_sample_name",
              encoding: "utf8",
              namePrefix,
              newlineStyle: detectLuaBytesNewlineStyle(valConst.bytes),
              text: name,
            });
          } else if (txt === "g_exampleText2" && i + 1 < ks.length && ks[i + 1].protoPath === "0") {
            const valConst = ks[i + 1];
            uiStrings.push({
              luaFile: entry.name,
              constIndex: valConst.constIndex,
              kind: "lua_sample_text",
              encoding: "utf8",
              newlineStyle: detectLuaBytesNewlineStyle(valConst.bytes),
              text: valConst.textUtf8,
            });
          } else if (txt === "g_nmsTitleList") {
            for (let j = i + 1; j < ks.length && ks[j].protoPath === "0"; j++) {
              const valConst = ks[j];
              const val = valConst.textUtf8;
              if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(val) || val.length === 0) break;
              if (!valConst.hasNonAscii || LUA.resourceExtRegex.test(val)) continue;
              if (LUA.placeholderGalleryRegex.test(val)) {
                skippedPlaceholders.push({
                  luaFile: entry.name,
                  constIndex: valConst.constIndex,
                  text: val,
                });
                continue;
              }
              uiStrings.push({
                luaFile: entry.name,
                constIndex: valConst.constIndex,
                kind: "lua_gallery_title",
                encoding: "utf8",
                newlineStyle: detectLuaBytesNewlineStyle(valConst.bytes),
                text: val,
              });
            }
          }
        } else if (saveTimeProtoPaths?.has(cur.protoPath) && cur.hasNonAscii && cur.isValidUtf8) {
          uiStrings.push({
            luaFile: entry.name,
            constIndex: cur.constIndex,
            kind: "lua_save_time",
            encoding: "utf8",
            newlineStyle: "none",
            text: txt,
          });
        }
      }
      continue;
    }

    // 4. Lua 5.1 界面脚本可见样句与回想标题（自动过滤开发占位废槽）
    if (
      parsed.luaVersion === "5.1" &&
      (lowerName === "legacygame.lua" ||
        lowerName === "menu_config.lua" ||
        lowerName === "menu_gallery.lua")
    ) {
      for (const c of parsed.constants) {
        if (!c.hasNonAscii) continue;
        const txt = decodeConst(c);
        if (LUA.resourceExtRegex.test(txt) || LUA.ignoredLua51Strings.has(txt)) continue;
        const kind =
          lowerName === "menu_gallery.lua"
            ? "lua_gallery_title"
            : txt.includes("\n") || txt.length >= 16
              ? "lua_sample_text"
              : "lua_sample_name";
        if (kind === "lua_gallery_title" && LUA.placeholderGalleryRegex.test(txt)) {
          skippedPlaceholders.push({
            luaFile: entry.name,
            constIndex: c.constIndex,
            text: txt,
          });
          continue;
        }
        const newlineStyle = detectLuaBytesNewlineStyle(c.bytes);
        if (kind === "lua_sample_name") {
          const { namePrefix, name } = splitSpeakerPrefix(txt);
          uiStrings.push({
            luaFile: entry.name,
            constIndex: c.constIndex,
            kind,
            encoding: "tunnel",
            namePrefix,
            newlineStyle,
            text: name,
          });
        } else {
          uiStrings.push({
            luaFile: entry.name,
            constIndex: c.constIndex,
            kind,
            encoding: "tunnel",
            newlineStyle,
            text: txt,
          });
        }
      }
    }
  }

  const galleryItems = uiStrings.filter((s) => s.kind === "lua_gallery_title");
  const prefixCounts = new Map();
  for (const g of galleryItems) {
    const m = /^([^・：:\s\u3000]{1,12})[・：:\s\u3000]/.exec(g.text);
    if (m) prefixCounts.set(m[1], (prefixCounts.get(m[1]) ?? 0) + 1);
  }
  const samplePrefixes = [...prefixCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([prefix, count]) => ({ prefix, count }));
  const galleryAudit = {
    count: galleryItems.length,
    skippedPlaceholderCount: skippedPlaceholders.length,
    samplePrefixes,
    samples: galleryItems.slice(0, 5).map((g) => g.text),
    urls: [...urlSet],
  };

  const referencedArcs = [...referencedArcsSet];
  const scenarioArcs = referencedArcs.filter((n) => !LUA.mediaArcNameRegex.test(n));
  if (scenarioArcs.length === 0) scenarioArcs.push("Rio.arc");
  return {
    luaVersion,
    files,
    referencedArcs,
    scenarioArcs,
    windowTitle,
    uiStrings,
    skippedPlaceholders,
    galleryAudit,
  };
}

/**
 * 一站式调查 AdvHD 游戏目录：选出主程序、流式盘点全部 `.arc`、自动识别外置或内嵌 `Script.arc`、
 * 路由真实剧情包（`Rio.arc`/`Rio1.arc`/`TRio.arc`）、检测 `Fonts.arc` `.PTF` 与外置文本编码。
 */
export function inspectAdvhdDir(dirPath) {
  const exeFiles = [];
  const arcFiles = [];
  const textFiles = [];
  for (const d of readdirSync(dirPath, { withFileTypes: true })) {
    if (!d.isFile()) continue;
    const lower = d.name.toLowerCase();
    if (lower.endsWith(".exe")) exeFiles.push(d.name);
    else if (lower.endsWith(".arc")) arcFiles.push(d.name);
    else if (lower.endsWith(".ini") || lower.endsWith(".txt")) textFiles.push(d.name);
  }

  const candidateExes = exeFiles
    .filter((n) => !PE32.excludedExeRegex.test(n))
    .sort(
      (a, b) =>
        (a.toLowerCase() === "advhd.exe" ? 0 : 1) - (b.toLowerCase() === "advhd.exe" ? 0 : 1) ||
        a.localeCompare(b),
    );

  let mainExeName = null;
  let exeInfo = null;
  for (const name of candidateExes) {
    try {
      const info = inspectAdvhdExe(path.join(dirPath, name));
      if (info.classification !== "non-advhd") {
        mainExeName = name;
        exeInfo = info;
        break;
      }
      if (!exeInfo) {
        mainExeName = name;
        exeInfo = info;
      }
    } catch {
      // 跳过非标准 PE 文件
    }
  }

  // 流式盘点全部 `.arc`（`withData: false`），并顺手收集 `Fonts.arc` 内 `.PTF` 名单避免二次读盘
  const arcs = [];
  const arcByLower = new Map();
  const fontsArcPtfFiles = [];
  for (const name of arcFiles.sort((a, b) => a.localeCompare(b))) {
    const full = path.join(dirPath, name);
    const size = statSync(full).size;
    try {
      const meta = readArc(full, { withData: false });
      const exts = new Set();
      const isFontsArc = name.toLowerCase() === "fonts.arc" && meta.version === 2;
      for (const e of meta.entries) {
        const ext = path.extname(e.name).toLowerCase();
        if (ext) exts.add(ext);
        if (isFontsArc && ext === ".ptf") fontsArcPtfFiles.push(e.name);
      }
      const summary = {
        name,
        version: meta.version,
        size,
        entryCount: meta.entries.length,
        extensions: [...exts].sort((a, b) => a.localeCompare(b)),
      };
      arcs.push(summary);
      arcByLower.set(name.toLowerCase(), summary);
    } catch {
      arcs.push({ name, version: null, size, entryCount: 0, extensions: [] });
    }
  }

  let scriptArcSource = "none";
  let scriptArcInfo = null;
  const extScriptSummary = arcByLower.get("script.arc");
  if (extScriptSummary?.version === 2) {
    scriptArcSource = "external";
    scriptArcInfo = inspectScriptArc(path.join(dirPath, extScriptSummary.name));
  } else if (mainExeName && exeInfo?.embeddedArcs?.some((a) => a.name.toUpperCase() === "SCRIPT")) {
    const embeddedBuf = extractEmbeddedArc(path.join(dirPath, mainExeName), "SCRIPT");
    if (embeddedBuf) {
      scriptArcSource = "embedded-rsrc";
      scriptArcInfo = inspectScriptArc(embeddedBuf);
    }
  }

  const scenarioArcSet = new Set();
  if (scriptArcInfo) {
    for (const r of scriptArcInfo.scenarioArcs) {
      const hit = arcByLower.get(r.toLowerCase());
      if (hit) scenarioArcSet.add(hit.name);
    }
  }
  for (const a of arcs) {
    if (a.extensions.includes(".ws2") || a.extensions.includes(".wsc")) scenarioArcSet.add(a.name);
  }

  let setupIniText = null;
  const externalTexts = textFiles
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const full = path.join(dirPath, name);
      const { encoding, text } = readTextAutoEncoding(full);
      if (name.toLowerCase() === "setup.ini") setupIniText = text;
      return { name, size: statSync(full).size, encoding };
    });

  let windowTitle = scriptArcInfo?.windowTitle?.text ?? exeInfo?.windowTitle ?? null;
  if (!windowTitle && setupIniText) {
    const m = /^\s*(?:Title|ProductName|AppName)\s*=\s*(.+)$/im.exec(setupIniText);
    if (m) windowTitle = m[1].trim();
  }

  let dirClassification =
    exeInfo && exeInfo.classification !== "non-advhd" ? exeInfo.classification : null;
  if (!dirClassification) {
    // 裸封包目录（无主程序 `.exe`）兜底：按 `ARC v1`/`.WSC` 或 `ARC v2`（含 `.ws2`/`.lua`）结构定型
    if (arcs.some((a) => a.version === 1 || a.extensions.includes(".wsc"))) {
      dirClassification = "legacy-wsc";
    } else if (
      scriptArcInfo ||
      arcs.some(
        (a) => a.version === 2 && (a.extensions.includes(".ws2") || a.extensions.includes(".lua")),
      )
    ) {
      dirClassification = "modern-ws2";
    } else {
      dirClassification = exeInfo?.classification ?? "unknown";
    }
  }

  return {
    dirPath,
    classification: dirClassification,
    mainExe: mainExeName,
    exeInfo,
    scriptArcSource,
    luaVersion: scriptArcInfo?.luaVersion ?? null,
    scenarioArcs: [...scenarioArcSet],
    windowTitle,
    legacyStartupUi: exeInfo?.legacyStartupUi ?? null,
    galleryAudit: scriptArcInfo?.galleryAudit ?? null,
    scriptArcInfo,
    fontsArcPtfFiles,
    arcs,
    externalTexts,
  };
}

// ---------------- 7. `.PTF` 字体编解码与 `.INI`/`.TXT` 编码辅助 ----------------

/** 解压 AdvHD `.PTF` 字体（`u32 rawSize` + 4096B LZSS 环形字典 `ringPos=1` + 字节 `^ 0x8B`）。 */
export function decodePtf(ptfInput) {
  const raw = readBufferInput(ptfInput, ".PTF 字体");
  if (raw.length < 7) throw new Error(`.PTF 文件过短: ${raw.length} B`);
  const rawSize = raw.readUInt32LE(0);
  if (rawSize < 12 || rawSize > 128 * 1024 * 1024) {
    throw new Error(`.PTF 声明解压长度非法: ${rawSize}`);
  }
  const ring = new Uint8Array(PTF.ringSize);
  let ringPos = PTF.initRingPos;
  const out = Buffer.allocUnsafe(rawSize);
  let outPos = 0;
  let p = 4;
  let flags = 0;
  let bits = 0;

  while (p < raw.length && outPos < rawSize) {
    if (bits === 0) {
      flags = raw[p++];
      bits = 8;
    }
    const bit = flags & 1;
    flags >>= 1;
    bits--;
    if (bit === 1) {
      if (p >= raw.length) throw new Error(".PTF 字面量字节截断");
      const b = raw[p++];
      ring[ringPos] = b;
      ringPos = (ringPos + 1) & PTF.ringMask;
      out[outPos++] = b ^ PTF.xorMask;
    } else {
      if (p + 2 > raw.length) throw new Error(".PTF 匹配对截断");
      const b0 = raw[p++];
      const b1 = raw[p++];
      const offset = (b0 << 4) | (b1 >> 4);
      if (offset === 0) break; // EOF 哨兵
      const len = (b1 & 0x0f) + PTF.minMatchLen;
      for (let k = 0; k < len; k++) {
        if (outPos >= rawSize) throw new Error(".PTF 解压长度超出 rawSize");
        const b = ring[(offset + k) & PTF.ringMask];
        ring[ringPos] = b;
        ringPos = (ringPos + 1) & PTF.ringMask;
        out[outPos++] = b ^ PTF.xorMask;
      }
    }
  }
  if (outPos !== rawSize) throw new Error(`.PTF 解压长度不匹配: 期望 ${rawSize}，实际 ${outPos}`);
  const sfntMagic = out.readUInt32BE(0);
  if (!PTF.sfntMagics.has(sfntMagic)) {
    throw new Error(`.PTF 解压结果不是合法 SFNT 字体: magic=0x${sfntMagic.toString(16)}`);
  }
  return out;
}

/** 将标准 TTF/OTF 字体压缩为 AdvHD `.PTF`（兼容 `ringPos=1`、`offset!=0` 与 `^ 0x8B`，与 `decodePtf` 互逆）。 */
export function encodePtf(ttfInput) {
  const ttf = readBufferInput(ttfInput, "TTF/OTF 字体");
  if (ttf.length < 12 || !PTF.sfntMagics.has(ttf.readUInt32BE(0))) {
    throw new Error("encodePtf 输入不是合法 SFNT TTF/OTF 字体");
  }
  const xored = Buffer.allocUnsafe(ttf.length);
  for (let i = 0; i < ttf.length; i++) xored[i] = ttf[i] ^ PTF.xorMask;

  const ring = new Uint8Array(PTF.ringSize);
  const head = new Int32Array(65536).fill(-1); // 2B 哈希桶 -> 最近线性索引
  const prev = new Int32Array(PTF.ringSize).fill(-1); // 环形槽位 -> 上一个同键线性索引
  const slotLinear = new Int32Array(PTF.ringSize).fill(-1); // 环形槽位当前存储的线性索引

  const outChunks = [Buffer.allocUnsafe(4)];
  outChunks[0].writeUInt32LE(ttf.length, 0);

  let ringPos = PTF.initRingPos;
  let linearPos = 0;
  let flagByte = 0;
  let flagBit = 0;
  let blockBytes = [];

  const flushBlock = () => {
    if (flagBit === 0) return;
    const buf = Buffer.allocUnsafe(1 + blockBytes.length);
    buf[0] = flagByte;
    for (let i = 0; i < blockBytes.length; i++) buf[1 + i] = blockBytes[i];
    outChunks.push(buf);
    flagByte = 0;
    flagBit = 0;
    blockBytes = [];
  };

  const pushByteToRing = (b) => {
    const curSlot = ringPos;
    ring[curSlot] = b;
    slotLinear[curSlot] = linearPos;
    if (linearPos >= 1) {
      const prevSlot = (curSlot - 1) & PTF.ringMask;
      // 跳过 `prevSlot === 0`（环槽 0 对应 `offset=0` EOF 哨兵，禁止作为匹配起点）
      if (prevSlot !== 0 && slotLinear[prevSlot] === linearPos - 1) {
        const key = (ring[prevSlot] << 8) | b;
        prev[prevSlot] = head[key];
        head[key] = linearPos - 1;
      }
    }
    ringPos = (ringPos + 1) & PTF.ringMask;
    linearPos++;
  };

  for (let i = 0; i < xored.length;) {
    let bestLen = 0;
    let bestOff = 0;
    const maxLen = Math.min(PTF.maxMatchLen, xored.length - i);
    if (maxLen >= PTF.minMatchLen && linearPos >= PTF.minMatchLen) {
      let candLinear = head[(xored[i] << 8) | xored[i + 1]];
      for (let steps = 0; candLinear >= 0 && steps < 32; steps++) {
        const dist = linearPos - candLinear;
        if (dist <= 0 || dist >= PTF.ringSize - PTF.maxMatchLen) break;
        const candSlot = (PTF.initRingPos + candLinear) & PTF.ringMask;
        if (candSlot !== 0 && slotLinear[candSlot] === candLinear) {
          let mLen = 0;
          while (
            mLen < maxLen &&
            mLen < dist &&
            ring[(candSlot + mLen) & PTF.ringMask] === xored[i + mLen]
          ) {
            mLen++;
          }
          if (mLen > bestLen) {
            bestLen = mLen;
            bestOff = candSlot;
            if (bestLen === maxLen) break;
          }
        }
        candLinear = prev[candSlot];
      }
    }

    if (bestLen >= PTF.minMatchLen && bestOff > 0) {
      blockBytes.push((bestOff >> 4) & 0xff, ((bestOff & 0x0f) << 4) | (bestLen - PTF.minMatchLen));
      for (let k = 0; k < bestLen; k++) pushByteToRing(xored[i + k]);
      i += bestLen;
    } else {
      flagByte |= 1 << flagBit;
      blockBytes.push(xored[i]);
      pushByteToRing(xored[i]);
      i += 1;
    }
    if (++flagBit === 8) flushBlock();
  }

  blockBytes.push(0x00, 0x00); // EOF 哨兵（`bit=0` + `offset=0`）
  flagBit++;
  flushBlock();
  return Buffer.concat(outChunks);
}

/** 自动识别并无损读取外置 `.ini`/`.txt` 的原始编码（`utf16le-bom` / `utf8-bom` / `utf8` / `cp932`）。 */
export function readTextAutoEncoding(pathOrBuf) {
  const buf = readBufferInput(pathOrBuf, "文本文件");
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { encoding: "utf16le-bom", text: buf.subarray(2).toString("utf16le") };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: "utf8-bom", text: buf.subarray(3).toString("utf8") };
  }
  if (!hasNonAsciiByte(buf)) return { encoding: "utf8", text: buf.toString("utf8") };
  try {
    return { encoding: "utf8", text: DECODER_UTF8_FATAL.decode(buf) };
  } catch {
    return { encoding: "cp932", text: defaultDecodeCp932(buf) };
  }
}

/** 按指定编码无损序列化文本（与 `readTextAutoEncoding` 配套）。 */
export function writeTextWithEncoding(text, encoding) {
  if (typeof text !== "string") throw new TypeError("writeTextWithEncoding 文本必须为字符串");
  switch (encoding) {
    case "utf16le-bom":
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    case "utf8-bom":
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
    case "utf8":
      return Buffer.from(text, "utf8");
    case "cp932":
      return encodeCp932Strict(text);
    default:
      throw new Error(`不支持的文本编码类型: ${JSON.stringify(encoding)}`);
  }
}

/** 内部按原换行符拆分 `.INI` 文本为保留行尾换行符的记录数组。 */
function splitIniLinesPreserveEol(text) {
  const lines = [];
  const regex = /[^\r\n]*(?:\r\n|\n|$)/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) break;
    const raw = match[0];
    const eol = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
    const content = raw.slice(0, raw.length - eol.length);
    lines.push({ content, eol });
  }
  return lines;
}

/**
 * 检查 WillPlus 外置 `.INI`（如 `SETUP.INI`、`launcher.INI`）：
 * 仅对 `utf16le-bom` 提取白名单展示键（`DLGTITLE`、`DISPGAMETITLE`、`INSTTITLE\d+`、`ShortcutName\d+`），
 * 硬锁 `GAMETITLE`/`SAVEDIR`/`INSTCMPDIR`/`BRANDDIR`/`INSTALLKEY`/`ShortcutFile*` 等路径与注册表键只读。
 */
export function inspectWillPlusIni(pathOrBuf, iniFileName = "") {
  const { encoding, text } = readTextAutoEncoding(pathOrBuf);
  const fileName = iniFileName || (typeof pathOrBuf === "string" ? path.basename(pathOrBuf) : "");
  if (encoding !== "utf16le-bom") {
    return { fileName, encoding, supported: false, entries: [], skippedNonAsciiKeys: [] };
  }
  const lines = splitIniLinesPreserveEol(text);
  const entries = [];
  const skippedNonAsciiKeys = [];
  let currentSection = "";
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].content.trim();
    if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    const eq = lines[i].content.indexOf("=");
    if (eq <= 0) continue;
    const key = lines[i].content.slice(0, eq).trim();
    const value = lines[i].content.slice(eq + 1);
    if (value.trim().length === 0 || !hasNonAsciiChar(value)) continue;
    const isLocked = WILLPLUS_INI.lockedKeyRegex.test(key);
    if (isLocked || !WILLPLUS_INI.whitelistKeyRegex.test(key)) {
      skippedNonAsciiKeys.push({
        lineIndex: i,
        section: currentSection,
        key,
        value,
        locked: isLocked,
      });
      continue;
    }
    entries.push({
      file: fileName,
      lineIndex: i,
      section: currentSection,
      key,
      value,
      newlineStyle: "none",
    });
  }
  return { fileName, encoding, supported: true, entries, skippedNonAsciiKeys };
}

/**
 * 安全修补 `utf16le-bom` WillPlus `.INI`：仅允许改写白名单展示键，
 * 硬锁 `GAMETITLE`/`SAVEDIR`/`INSTCMPDIR`/`BRANDDIR`/`INSTALLKEY`/`ShortcutFile*` 拒绝任何写入，
 * 完整保留原行序、CRLF 换行与 `UTF-16LE BOM`。
 */
export function patchWillPlusIni(origPathOrBuf, edits = []) {
  const { encoding, text } = readTextAutoEncoding(origPathOrBuf);
  if (encoding !== "utf16le-bom") {
    throw new Error(`patchWillPlusIni 仅允许修补 utf16le-bom INI，当前编码为 ${encoding}`);
  }
  const lines = splitIniLinesPreserveEol(text);
  const pendingByLine = new Map();
  const pendingByKey = new Map();

  for (const edit of edits) {
    const key = String(edit.key ?? "").trim();
    if (!key) throw new TypeError("patchWillPlusIni 编辑项缺少 key");
    if (WILLPLUS_INI.lockedKeyRegex.test(key) || !WILLPLUS_INI.whitelistKeyRegex.test(key)) {
      throw new Error(`patchWillPlusIni 拒绝改写非白名单或只读锁定键: ${key}`);
    }
    const val = String(edit.value ?? edit.message ?? "");
    if (/[\r\n\0]/.test(val)) {
      throw new Error(`patchWillPlusIni 键 ${key} 的值严禁包含换行符或 NUL 字符`);
    }
    if (Number.isInteger(edit.lineIndex)) {
      if (pendingByLine.has(edit.lineIndex)) {
        throw new Error(`patchWillPlusIni 重复编辑行号 ${edit.lineIndex}`);
      }
      pendingByLine.set(edit.lineIndex, { key, val });
    } else {
      const lowerKey = key.toLowerCase();
      if (pendingByKey.has(lowerKey)) throw new Error(`patchWillPlusIni 重复编辑键 ${key}`);
      pendingByKey.set(lowerKey, { key, val });
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const eq = lines[i].content.indexOf("=");
    if (eq <= 0) continue;
    const rawKey = lines[i].content.slice(0, eq);
    const trimmedKey = rawKey.trim();
    const byLine = pendingByLine.get(i);
    if (byLine) {
      if (trimmedKey.toLowerCase() !== byLine.key.toLowerCase()) {
        throw new Error(
          `patchWillPlusIni 第 ${i} 行键名不匹配: 期望 ${byLine.key}，实际 ${trimmedKey}`,
        );
      }
      lines[i].content = `${rawKey}=${byLine.val}`;
      pendingByLine.delete(i);
      continue;
    }
    const byKey = pendingByKey.get(trimmedKey.toLowerCase());
    if (byKey) {
      lines[i].content = `${rawKey}=${byKey.val}`;
      pendingByKey.delete(trimmedKey.toLowerCase());
    }
  }

  if (pendingByLine.size > 0 || pendingByKey.size > 0) {
    const missed = [
      ...[...pendingByLine.entries()].map(([li, e]) => `line#${li}:${e.key}`),
      ...[...pendingByKey.values()].map((e) => e.key),
    ];
    throw new Error(`patchWillPlusIni 存在未命中的编辑项: ${missed.join(", ")}`);
  }

  return writeTextWithEncoding(lines.map((l) => `${l.content}${l.eol}`).join(""), "utf16le-bom");
}

/** 独立只读校验 WillPlus Unicode `.INI` 写回产物：断言编码、行数、换行及全部锁定/未声明键 100% 恒等。 */
export function verifyWillPlusIni(outPathOrBuf, origPathOrBuf, { expectedKeys } = {}) {
  const orig = readTextAutoEncoding(origPathOrBuf);
  const out = readTextAutoEncoding(outPathOrBuf);
  if (orig.encoding !== "utf16le-bom" || out.encoding !== "utf16le-bom") {
    throw new Error(`WillPlus INI 编码不合规: orig=${orig.encoding}, out=${out.encoding}`);
  }
  const origLines = splitIniLinesPreserveEol(orig.text);
  const outLines = splitIniLinesPreserveEol(out.text);
  if (origLines.length !== outLines.length) {
    throw new Error(`WillPlus INI 行数变化: 原=${origLines.length}, 新=${outLines.length}`);
  }
  const expectedSet = expectedKeys ? new Set(expectedKeys.map((k) => k.toLowerCase())) : null;
  const changedKeys = [];
  for (let i = 0; i < origLines.length; i++) {
    if (origLines[i].eol !== outLines[i].eol) {
      throw new Error(`WillPlus INI 第 ${i} 行换行风格被改动`);
    }
    if (origLines[i].content === outLines[i].content) continue;
    const eqOrig = origLines[i].content.indexOf("=");
    const eqOut = outLines[i].content.indexOf("=");
    const keyOrig = eqOrig > 0 ? origLines[i].content.slice(0, eqOrig).trim() : "";
    const keyOut = eqOut > 0 ? outLines[i].content.slice(0, eqOut).trim() : "";
    if (!keyOrig || keyOrig !== keyOut) {
      throw new Error(`WillPlus INI 第 ${i} 行键名或结构发生非法改动`);
    }
    if (
      WILLPLUS_INI.lockedKeyRegex.test(keyOrig) ||
      !WILLPLUS_INI.whitelistKeyRegex.test(keyOrig)
    ) {
      throw new Error(`WillPlus INI 锁定或非白名单键被非法修改: ${keyOrig}`);
    }
    if (expectedSet && !expectedSet.has(keyOrig.toLowerCase())) {
      throw new Error(`WillPlus INI 未声明键发生非预期修改: ${keyOrig}`);
    }
    changedKeys.push(keyOrig);
  }
  return { lineCount: outLines.length, changedKeys };
}

// ---------------- 8. 32 位 `winmm.dll` 统一代理 C 源码生成 ----------------

/** 归一化可选的原生对话框/弹窗文本映射表（去重、滤除无变化项，片段按长优先排序防止短串抢匹配）。 */
function normalizeUiTranslations(uiTranslations) {
  if (!uiTranslations || typeof uiTranslations !== "object") {
    return { exact: [], fragments: [], enabled: false };
  }
  const dedupePairs = (pairs) => {
    const map = new Map();
    for (const pair of pairs ?? []) {
      if (
        pair &&
        typeof pair.src === "string" &&
        pair.src.length > 0 &&
        typeof pair.dst === "string" &&
        pair.dst.length > 0 &&
        pair.src !== pair.dst
      ) {
        map.set(pair.src, pair.dst);
      }
    }
    return [...map.entries()].map(([src, dst]) => ({ src, dst }));
  };
  const exact = dedupePairs(uiTranslations.exact);
  const fragments = dedupePairs(uiTranslations.fragments).sort(
    (a, b) => b.src.length - a.src.length || a.src.localeCompare(b.src),
  );
  return { exact, fragments, enabled: exact.length > 0 || fragments.length > 0 };
}

/**
 * 生成 AdvHD 双世代统一 32 位 `winmm.dll` 代理 `hooks.c` 源码（配套 `lg_proxy_core.h` 与 `lg_tunnel_table.h`）。
 * 覆盖能力：
 * 1. `MultiByteToWideChar`/`WideCharToMultiByte`：仅拦截 `932`/`CP_ACP`/`CP_THREAD_ACP` 走隧道，`CP_UTF8(65001)` 100% 透传；
 * 2. `FindResourceW`：主模块查询 `RT_RCDATA(10)` 命名资源且同目录存在 `<Name>.arc` 时返回 `NULL` 触发外置覆盖；
 * 3. `CreateFontIndirectA/W` + `EnumFontFamiliesExA/W`：私有加载 `fontFile`，映射日文/内嵌/存档 `Tahoma` 字体并强制 `lfWidth=0`；
 * 4. 窗口与控件桥接：`CreateWindowExA/W` 排除 `#32770` 且销毁后重锁主窗，`SendDlgItemMessageA`/`SendMessageA` 字符串列表转 `W` 版；
 * 5. 初代 `isLegacyWsc`/`enableLegacyRuntimeFixes`：仅对主模块 IAT 挂载 `LCID`/`LangID`=`0x0411`、`ACP`/`OEMCP`=`932`、`LoadStringA` 宽串隧道桥接；
 * 6. `enablePathBridge`：`CreateFileA`/`GetFileAttributesA`/`CreateDirectoryA` 非 ASCII 路径桥接；可选 `uiTranslations` 实现 0 字节改 EXE 汉化对话框与弹窗。
 */
export function buildAdvhdHooksC(options = {}) {
  const fontFile = options.fontFile ?? HOOK_DEFAULTS.fontFile;
  const fontFamily = options.fontFamily ?? HOOK_DEFAULTS.fontFamily;
  const windowTitle = typeof options.windowTitle === "string" ? options.windowTitle.trim() : "";
  const isLegacyWsc = Boolean(options.isLegacyWsc);
  const enableExternalArcOverride = options.enableExternalArcOverride ?? true;
  const enableLegacyRuntimeFixes = options.enableLegacyRuntimeFixes ?? isLegacyWsc;
  const enablePathBridge = options.enablePathBridge ?? isLegacyWsc;
  const uiTrans = normalizeUiTranslations(options.uiTranslations);

  if (!/^[A-Za-z0-9._-]+$/.test(fontFile)) {
    throw new Error(`fontFile 须为纯 ASCII 文件名: ${JSON.stringify(fontFile)}`);
  }
  if (!/^[A-Za-z0-9 _-]+$/.test(fontFamily) || fontFamily.length >= 31) {
    throw new Error(`fontFamily 须为 1..30 字符 ASCII 字体族名: ${JSON.stringify(fontFamily)}`);
  }

  const lines = [
    "/* Auto-generated by advhd/scripts/advhd.mjs (buildAdvhdHooksC) */",
    '#include "lg_tunnel_table.h"',
    '#include "lg_proxy_core.h"',
    "#include <wchar.h>",
    "",
    `static const wchar_t kAdvhdFontFile[] = ${toCWideArrayInitializer(fontFile)};`,
    `static const wchar_t kAdvhdFontFamilyW[] = ${toCWideArrayInitializer(fontFamily)};`,
    `static const char kAdvhdFontFamilyA[] = "${escapeCAscii(fontFamily)}";`,
    `static const wchar_t kAdvhdWindowTitle[] = ${toCWideArrayInitializer(windowTitle)};`,
    "",
    "#define LG_DECL_HOOK(ret, name, args) typedef ret (WINAPI *PFN_##name)args; static PFN_##name g_orig_##name = NULL",
    "#define LG_HOOK(dll, fn) lg_hook_api(dll, #fn, (void *)hook_##fn, (void **)&g_orig_##fn)",
    "",
    "LG_DECL_HOOK(int, MultiByteToWideChar, (UINT, DWORD, LPCCH, int, LPWSTR, int));",
    "LG_DECL_HOOK(int, WideCharToMultiByte, (UINT, DWORD, LPCWCH, int, LPSTR, int, LPCCH, LPBOOL));",
    "LG_DECL_HOOK(HFONT, CreateFontIndirectA, (const LOGFONTA *));",
    "LG_DECL_HOOK(HFONT, CreateFontIndirectW, (const LOGFONTW *));",
    "LG_DECL_HOOK(int, EnumFontFamiliesExA, (HDC, LPLOGFONTA, FONTENUMPROCA, LPARAM, DWORD));",
    "LG_DECL_HOOK(int, EnumFontFamiliesExW, (HDC, LPLOGFONTW, FONTENUMPROCW, LPARAM, DWORD));",
    "LG_DECL_HOOK(DWORD, GetGlyphOutlineA, (HDC, UINT, UINT, LPGLYPHMETRICS, DWORD, LPVOID, const MAT2 *));",
    "LG_DECL_HOOK(BOOL, TextOutA, (HDC, int, int, LPCSTR, int));",
    "LG_DECL_HOOK(BOOL, ExtTextOutA, (HDC, int, int, UINT, const RECT *, LPCSTR, UINT, const INT *));",
    "LG_DECL_HOOK(HWND, CreateWindowExA, (DWORD, LPCSTR, LPCSTR, DWORD, int, int, int, int, HWND, HMENU, HINSTANCE, LPVOID));",
    "LG_DECL_HOOK(HWND, CreateWindowExW, (DWORD, LPCWSTR, LPCWSTR, DWORD, int, int, int, int, HWND, HMENU, HINSTANCE, LPVOID));",
    "LG_DECL_HOOK(BOOL, SetWindowTextA, (HWND, LPCSTR));",
    "LG_DECL_HOOK(BOOL, SetWindowTextW, (HWND, LPCWSTR));",
    "LG_DECL_HOOK(LRESULT, DefWindowProcA, (HWND, UINT, WPARAM, LPARAM));",
    "LG_DECL_HOOK(LRESULT, SendDlgItemMessageA, (HWND, int, UINT, WPARAM, LPARAM));",
    "LG_DECL_HOOK(LRESULT, SendMessageA, (HWND, UINT, WPARAM, LPARAM));",
    "LG_DECL_HOOK(int, MessageBoxA, (HWND, LPCSTR, LPCSTR, UINT));",
    "",
    "static HWND g_main_hwnd = NULL;",
    "static wchar_t g_orig_main_title[512] = {0};",
    "static _Thread_local int g_in_mb2wc = 0;",
    "static _Thread_local int g_in_wc2mb = 0;",
    "",
    "/* 仅放行 CP932/CP_ACP/CP_THREAD_ACP 走隧道，CP_UTF8(65001) 等其它代码页严禁拦截。 */",
    "static inline int lg_advhd_is_tunnel_cp(UINT cp) {",
    "  return cp == 932 || cp == CP_ACP || cp == CP_THREAD_ACP;",
    "}",
    "",
    "/* 有界字符串长度（用于定长 LOGFONTA.lfFaceName[32]，避免满槽无 NUL 越界读）。 */",
    "static int lg_advhd_strnlen(const char *s, int maxLen) {",
    "  int n = 0;",
    "  while (s && n < maxLen && s[n] != 0) n++;",
    "  return n;",
    "}",
    "",
    "/* 单字符隧道+CP932 原函数解码内核（全程直调 g_orig_MultiByteToWideChar 零重入）。 */",
    "static wchar_t lg_advhd_decode_one_mb(const char *src, int rem, int *consumed, wchar_t fallback) {",
    "  uint8_t b0 = (uint8_t)src[0];",
    "  if (lg_is_sjis_lead(b0) && rem >= 2) {",
    "    *consumed = 2;",
    "    uint16_t mapped = g_lg_tunnel[b0][(uint8_t)src[1]];",
    "    if (mapped) return (wchar_t)mapped;",
    "    wchar_t w = fallback;",
    "    if (g_orig_MultiByteToWideChar && g_orig_MultiByteToWideChar(932, 0, src, 2, &w, 1) == 1) return w;",
    "    return fallback;",
    "  }",
    "  *consumed = 1;",
    "  if (b0 < 0x80) return (wchar_t)b0;",
    "  wchar_t w = fallback;",
    "  if (g_orig_MultiByteToWideChar && g_orig_MultiByteToWideChar(932, 0, src, 1, &w, 1) == 1) return w;",
    "  return fallback;",
    "}",
    "",
    "/* 严格遵守 Win32 MultiByteToWideChar 契约：支持 cchWideChar==0 长度探测与 cbMultiByte<0 vs >0 语义。 */",
    "static int lg_advhd_mb_to_wide(LPCCH src, int cbMultiByte, LPWSTR dst, int cchWideChar) {",
    "  if (!src || cbMultiByte == 0 || cchWideChar < 0 || (cchWideChar > 0 && !dst)) {",
    "    SetLastError(ERROR_INVALID_PARAMETER);",
    "    return 0;",
    "  }",
    "  int includeNul = (cbMultiByte < 0) ? 1 : 0;",
    "  int n = includeNul ? (int)strlen(src) : cbMultiByte;",
    "  int count = 0;",
    "  for (int i = 0; i < n; ) {",
    "    int step = 1;",
    "    wchar_t w = lg_advhd_decode_one_mb(src + i, n - i, &step, L'?');",
    "    if (cchWideChar > 0) {",
    "      if (count >= cchWideChar) { SetLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }",
    "      dst[count] = w;",
    "    }",
    "    count++;",
    "    i += step;",
    "  }",
    "  if (includeNul) {",
    "    if (cchWideChar > 0) {",
    "      if (count >= cchWideChar) { SetLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }",
    "      dst[count] = 0;",
    "    }",
    "    count++;",
    "  }",
    "  return count;",
    "}",
    "",
    "/* 截断安全宽字符解码（始终补 NUL，返回写入的 wchar_t 数不含 NUL）。 */",
    "static int lg_advhd_decode_safe_w(LPCSTR src, int len, wchar_t *dst, int cap) {",
    "  if (!src || !dst || cap <= 0) return 0;",
    "  int n = (len < 0) ? (int)strlen(src) : len;",
    "  int out = 0;",
    "  for (int i = 0; i < n && out < cap - 1; ) {",
    "    int step = 1;",
    "    dst[out++] = lg_advhd_decode_one_mb(src + i, n - i, &step, L'?');",
    "    i += step;",
    "  }",
    "  dst[out] = 0;",
    "  return out;",
    "}",
    "",
    "/* 严格遵守 Win32 WideCharToMultiByte 契约：支持 cbMultiByte==0 探测、动态 0xF8..0xF9 槽与 lpUsedDefaultChar。 */",
    "static int lg_advhd_wide_to_mb(LPCWCH src, int cchWideChar, LPSTR dst, int cbMultiByte, LPCCH lpDefaultChar, LPBOOL lpUsedDefaultChar) {",
    "  if (!src || cchWideChar == 0 || cbMultiByte < 0 || (cbMultiByte > 0 && !dst)) {",
    "    SetLastError(ERROR_INVALID_PARAMETER);",
    "    return 0;",
    "  }",
    "  int includeNul = (cchWideChar < 0) ? 1 : 0;",
    "  int n = includeNul ? (int)wcslen(src) : cchWideChar;",
    "  char defCh = (lpDefaultChar && lpDefaultChar[0]) ? lpDefaultChar[0] : '?';",
    "  BOOL anyDefault = FALSE;",
    "  int count = 0;",
    "  for (int i = 0; i < n; i++) {",
    "    wchar_t w = src[i];",
    "    char outBytes[2];",
    "    int outLen = 0;",
    "    if (w < 0x80) {",
    "      outBytes[0] = (char)w; outLen = 1;",
    "    } else {",
    "      uint16_t rev = g_lg_rev_tunnel[(uint16_t)w];",
    "      if (rev) {",
    "        outBytes[0] = (char)(rev >> 8); outBytes[1] = (char)(rev & 0xFF); outLen = 2;",
    "      } else {",
    "        char mb[4];",
    "        BOOL usedDef = FALSE;",
    "        int mbLen = g_orig_WideCharToMultiByte ? g_orig_WideCharToMultiByte(932, WC_NO_BEST_FIT_CHARS, &w, 1, mb, sizeof(mb), NULL, &usedDef) : 0;",
    "        if (mbLen == 1 && !usedDef) {",
    "          outBytes[0] = mb[0]; outLen = 1;",
    "        } else if (mbLen == 2 && !usedDef && !g_lg_tunnel[(uint8_t)mb[0]][(uint8_t)mb[1]]) {",
    "          outBytes[0] = mb[0]; outBytes[1] = mb[1]; outLen = 2;",
    "        } else {",
    "          EnterCriticalSection(&g_lg_tunnel_cs);",
    "          uint16_t slot = g_lg_rev_tunnel[(uint16_t)w];",
    "          if (!slot) {",
    "            while (g_lg_dyn_lead <= 0xF9) {",
    "              uint8_t b0 = g_lg_dyn_lead, b1 = g_lg_dyn_trail++;",
    "              if (g_lg_dyn_trail > 0xFC) { g_lg_dyn_lead++; g_lg_dyn_trail = 0x40; }",
    "              if (b1 == 0x5C || b1 == 0x7F || g_lg_tunnel[b0][b1]) continue;",
    "              g_lg_tunnel[b0][b1] = (uint16_t)w;",
    "              slot = (uint16_t)((b0 << 8) | b1);",
    "              g_lg_rev_tunnel[(uint16_t)w] = slot;",
    "              break;",
    "            }",
    "          }",
    "          LeaveCriticalSection(&g_lg_tunnel_cs);",
    "          if (slot) {",
    "            outBytes[0] = (char)(slot >> 8); outBytes[1] = (char)(slot & 0xFF); outLen = 2;",
    "          } else {",
    "            outBytes[0] = defCh; outLen = 1; anyDefault = TRUE;",
    "          }",
    "        }",
    "      }",
    "    }",
    "    if (cbMultiByte > 0) {",
    "      if (count + outLen > cbMultiByte) { SetLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }",
    "      for (int k = 0; k < outLen; k++) dst[count + k] = outBytes[k];",
    "    }",
    "    count += outLen;",
    "  }",
    "  if (includeNul) {",
    "    if (cbMultiByte > 0) {",
    "      if (count + 1 > cbMultiByte) { SetLastError(ERROR_INSUFFICIENT_BUFFER); return 0; }",
    "      dst[count] = 0;",
    "    }",
    "    count++;",
    "  }",
    "  if (lpUsedDefaultChar) *lpUsedDefaultChar = anyDefault;",
    "  return count;",
    "}",
    "",
    "static int WINAPI hook_MultiByteToWideChar(UINT CodePage, DWORD dwFlags, LPCCH lpMultiByteStr, int cbMultiByte, LPWSTR lpWideCharStr, int cchWideChar) {",
    "  if (g_in_mb2wc || !g_lg_tunnel_ready || !lg_advhd_is_tunnel_cp(CodePage) || !lpMultiByteStr || cbMultiByte == 0) {",
    "    return g_orig_MultiByteToWideChar(CodePage, dwFlags, lpMultiByteStr, cbMultiByte, lpWideCharStr, cchWideChar);",
    "  }",
    "  g_in_mb2wc = 1;",
    "  int ret = lg_advhd_mb_to_wide(lpMultiByteStr, cbMultiByte, lpWideCharStr, cchWideChar);",
    "  g_in_mb2wc = 0;",
    "  return ret;",
    "}",
    "",
    "static int WINAPI hook_WideCharToMultiByte(UINT CodePage, DWORD dwFlags, LPCWCH lpWideCharStr, int cchWideChar, LPSTR lpMultiByteStr, int cbMultiByte, LPCCH lpDefaultChar, LPBOOL lpUsedDefaultChar) {",
    "  if (g_in_wc2mb || !g_lg_tunnel_ready || !lg_advhd_is_tunnel_cp(CodePage) || !lpWideCharStr || cchWideChar == 0) {",
    "    return g_orig_WideCharToMultiByte(CodePage, dwFlags, lpWideCharStr, cchWideChar, lpMultiByteStr, cbMultiByte, lpDefaultChar, lpUsedDefaultChar);",
    "  }",
    "  g_in_wc2mb = 1;",
    "  int ret = lg_advhd_wide_to_mb(lpWideCharStr, cchWideChar, lpMultiByteStr, cbMultiByte, lpDefaultChar, lpUsedDefaultChar);",
    "  g_in_wc2mb = 0;",
    "  return ret;",
    "}",
  ];

  if (uiTrans.enabled) {
    lines.push(
      "",
      "/* 静态宽字符 UI 翻译表（服务启动设置对话框、下拉框与系统弹窗，0 字节改主程序）。 */",
    );
    lines.push("typedef struct { const wchar_t *src; const wchar_t *dst; } LgAdvUiPair;");
    uiTrans.exact.forEach((p, idx) => {
      lines.push(`static const wchar_t kUiExactSrc_${idx}[] = ${toCWideArrayInitializer(p.src)};`);
      lines.push(`static const wchar_t kUiExactDst_${idx}[] = ${toCWideArrayInitializer(p.dst)};`);
    });
    lines.push("static const LgAdvUiPair kAdvhdUiExact[] = {");
    uiTrans.exact.forEach((_, idx) => {
      lines.push(`  { kUiExactSrc_${idx}, kUiExactDst_${idx} },`);
    });
    lines.push("  { NULL, NULL }", "};");

    uiTrans.fragments.forEach((p, idx) => {
      lines.push(`static const wchar_t kUiFragSrc_${idx}[] = ${toCWideArrayInitializer(p.src)};`);
      lines.push(`static const wchar_t kUiFragDst_${idx}[] = ${toCWideArrayInitializer(p.dst)};`);
    });
    lines.push("static const LgAdvUiPair kAdvhdUiFragments[] = {");
    uiTrans.fragments.forEach((_, idx) => {
      lines.push(`  { kUiFragSrc_${idx}, kUiFragDst_${idx} },`);
    });
    lines.push(
      "  { NULL, NULL }",
      "};",
      "",
      "/* 先精确匹配整串，未命中再按顺序替换全部动态片段；命中并改写时返回 1。 */",
      "static int lg_advhd_translate_ui_w(const wchar_t *src, wchar_t *out, int cap) {",
      "  if (!src || !src[0] || !out || cap <= 1) return 0;",
      "  for (size_t i = 0; kAdvhdUiExact[i].src != NULL; i++) {",
      "    if (wcscmp(src, kAdvhdUiExact[i].src) == 0) {",
      "      wcsncpy(out, kAdvhdUiExact[i].dst, (size_t)(cap - 1));",
      "      out[cap - 1] = 0;",
      "      return 1;",
      "    }",
      "  }",
      "  if (kAdvhdUiFragments[0].src == NULL) return 0;",
      "  wchar_t cur[1024], next[1024];",
      "  wcsncpy(cur, src, 1023); cur[1023] = 0;",
      "  int changed = 0;",
      "  for (size_t i = 0; kAdvhdUiFragments[i].src != NULL; i++) {",
      "    const wchar_t *needle = kAdvhdUiFragments[i].src;",
      "    const wchar_t *repl = kAdvhdUiFragments[i].dst;",
      "    size_t nlen = wcslen(needle), rlen = wcslen(repl);",
      "    const wchar_t *p = cur;",
      "    const wchar_t *hit = wcsstr(p, needle);",
      "    if (!hit) continue;",
      "    int wpos = 0;",
      "    while (hit) {",
      "      size_t pre = (size_t)(hit - p);",
      "      if (wpos + (int)pre >= 1023) pre = (size_t)(1023 - wpos);",
      "      if (pre > 0) { memcpy(next + wpos, p, pre * sizeof(wchar_t)); wpos += (int)pre; }",
      "      size_t copyR = rlen;",
      "      if (wpos + (int)copyR >= 1023) copyR = (size_t)(1023 - wpos);",
      "      if (copyR > 0) { memcpy(next + wpos, repl, copyR * sizeof(wchar_t)); wpos += (int)copyR; }",
      "      p = hit + nlen;",
      "      changed = 1;",
      "      hit = wcsstr(p, needle);",
      "    }",
      "    size_t rem = wcslen(p);",
      "    if (wpos + (int)rem >= 1023) rem = (size_t)(1023 - wpos);",
      "    if (rem > 0) { memcpy(next + wpos, p, rem * sizeof(wchar_t)); wpos += (int)rem; }",
      "    next[wpos] = 0;",
      "    memcpy(cur, next, (size_t)(wpos + 1) * sizeof(wchar_t));",
      "  }",
      "  if (!changed) return 0;",
      "  wcsncpy(out, cur, (size_t)(cap - 1));",
      "  out[cap - 1] = 0;",
      "  return 1;",
      "}",
    );
  }

  if (enableExternalArcOverride) {
    lines.push(
      "",
      "LG_DECL_HOOK(HRSRC, FindResourceW, (HMODULE, LPCWSTR, LPCWSTR));",
      "static HMODULE g_main_module = NULL;",
      "static wchar_t g_exe_dir_w[MAX_PATH * 2] = {0};",
      "",
      "static void lg_advhd_init_exe_dir_w(void) {",
      "  g_main_module = GetModuleHandleW(NULL);",
      "  DWORD n = GetModuleFileNameW(NULL, g_exe_dir_w, MAX_PATH * 2 - 96);",
      "  if (n > 0 && n < MAX_PATH * 2 - 96) {",
      "    while (n > 0 && g_exe_dir_w[n - 1] != L'\\\\' && g_exe_dir_w[n - 1] != L'/') n--;",
      "    g_exe_dir_w[n] = 0;",
      "  }",
      "}",
      "",
      "/* 拦截主程序 RT_RCDATA(10) 命名资源查找：同目录存在 <Name>.arc 时返回 NULL，令引擎加载外置包（0 字节改 EXE）。 */",
      "static HRSRC WINAPI hook_FindResourceW(HMODULE hModule, LPCWSTR lpName, LPCWSTR lpType) {",
      "  if ((hModule == NULL || hModule == g_main_module) && lpType == MAKEINTRESOURCEW(10) && lpName && !IS_INTRESOURCE(lpName)) {",
      "    size_t dirLen = wcslen(g_exe_dir_w), nameLen = wcslen(lpName);",
      "    if (dirLen > 0 && nameLen > 0 && dirLen + nameLen + 5 < MAX_PATH * 2) {",
      "      wchar_t extPath[MAX_PATH * 2];",
      "      memcpy(extPath, g_exe_dir_w, dirLen * sizeof(wchar_t));",
      "      memcpy(extPath + dirLen, lpName, nameLen * sizeof(wchar_t));",
      '      memcpy(extPath + dirLen + nameLen, L".arc", 5 * sizeof(wchar_t));',
      "      DWORD attr = GetFileAttributesW(extPath);",
      "      if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) {",
      "        SetLastError(ERROR_RESOURCE_NAME_NOT_FOUND);",
      "        return NULL;",
      "      }",
      "    }",
      "  }",
      "  return g_orig_FindResourceW(hModule, lpName, lpType);",
      "}",
    );
  }

  lines.push(
    "",
    "/* 识别空名、日文默认族名、Fonts.arc 内嵌日文字体及 1.9+ 存档/回想 Tahoma 字体，统一映射到私有校准字体。 */",
    "static int lg_advhd_should_remap_face(const wchar_t *face) {",
    "  if (!face || face[0] == 0) return 1;",
    "  const wchar_t *f = (face[0] == L'@') ? face + 1 : face;",
    '  if (wcsstr(f, kAdvhdFontFamilyW) || wcsstr(f, L"LGBaseFont")) return 1;',
    '  if (_wcsicmp(f, L"Tahoma") == 0) return 1;',
    '  if (wcsstr(f, L"\\u30B4\\u30B7\\u30C3\\u30AF") || wcsstr(f, L"Gothic") || wcsstr(f, L"gothic")) return 1;',
    '  if (wcsstr(f, L"\\u660E\\u671D") || wcsstr(f, L"Mincho") || wcsstr(f, L"mincho")) return 1;',
    '  if (wcsstr(f, L"Meiryo") || wcsstr(f, L"\\u30E1\\u30A4\\u30EA\\u30AA") || wcsstr(f, L"Yu ") || wcsstr(f, L"\\u6E38")) return 1;',
    '  if (wcsstr(f, L"Noto Sans JP") || wcsstr(f, L"Noto Serif JP") || wcsstr(f, L"Noto Sans CJK") || wcsstr(f, L"Noto Serif CJK") || wcsstr(f, L"Source Han")) return 1;',
    "  return 0;",
    "}",
    "",
    "static void lg_advhd_apply_font_remap(LOGFONTW *lfw) {",
    "  int fontOk = lg_load_private_font(kAdvhdFontFile);",
    "  if (!lg_advhd_should_remap_face(lfw->lfFaceName)) return;",
    "  int isVert = (lfw->lfFaceName[0] == L'@');",
    '  const wchar_t *target = fontOk ? kAdvhdFontFamilyW : L"Microsoft YaHei";',
    "  lfw->lfWidth = 0; /* 清除引擎传入的半角宽，避免全角中文被横向压扁 */",
    "  lfw->lfCharSet = fontOk ? DEFAULT_CHARSET : GB2312_CHARSET;",
    "  if (isVert) {",
    "    lfw->lfFaceName[0] = L'@';",
    "    wcsncpy(lfw->lfFaceName + 1, target, LF_FACESIZE - 2);",
    "  } else {",
    "    wcsncpy(lfw->lfFaceName, target, LF_FACESIZE - 1);",
    "  }",
    "  lfw->lfFaceName[LF_FACESIZE - 1] = 0;",
    "}",
    "",
    "static HFONT WINAPI hook_CreateFontIndirectW(const LOGFONTW *lplf) {",
    "  if (!lplf) return g_orig_CreateFontIndirectW(lplf);",
    "  LOGFONTW lfw = *lplf;",
    "  lg_advhd_apply_font_remap(&lfw);",
    "  return g_orig_CreateFontIndirectW(&lfw);",
    "}",
    "",
    "static HFONT WINAPI hook_CreateFontIndirectA(const LOGFONTA *lplf) {",
    "  if (!lplf) return g_orig_CreateFontIndirectA(lplf);",
    "  LOGFONTW lfw;",
    "  memset(&lfw, 0, sizeof(lfw));",
    "  lfw.lfHeight = lplf->lfHeight; lfw.lfWidth = lplf->lfWidth;",
    "  lfw.lfEscapement = lplf->lfEscapement; lfw.lfOrientation = lplf->lfOrientation;",
    "  lfw.lfWeight = lplf->lfWeight; lfw.lfItalic = lplf->lfItalic;",
    "  lfw.lfUnderline = lplf->lfUnderline; lfw.lfStrikeOut = lplf->lfStrikeOut;",
    "  lfw.lfCharSet = lplf->lfCharSet; lfw.lfOutPrecision = lplf->lfOutPrecision;",
    "  lfw.lfClipPrecision = lplf->lfClipPrecision; lfw.lfQuality = lplf->lfQuality;",
    "  lfw.lfPitchAndFamily = lplf->lfPitchAndFamily;",
    "  int faceLen = lg_advhd_strnlen(lplf->lfFaceName, LF_FACESIZE);",
    "  if (faceLen > 0) lg_advhd_decode_safe_w(lplf->lfFaceName, faceLen, lfw.lfFaceName, LF_FACESIZE);",
    "  lg_advhd_apply_font_remap(&lfw);",
    "  return g_orig_CreateFontIndirectW ? g_orig_CreateFontIndirectW(&lfw) : CreateFontIndirectW(&lfw);",
    "}",
    "",
    "static int WINAPI hook_EnumFontFamiliesExA(HDC hdc, LPLOGFONTA lpLogfont, FONTENUMPROCA lpProc, LPARAM lParam, DWORD dwFlags) {",
    "  if (!lpProc) return 0;",
    "  lg_load_private_font(kAdvhdFontFile);",
    "  wchar_t wface[LF_FACESIZE] = {0};",
    "  int faceLen = lpLogfont ? lg_advhd_strnlen(lpLogfont->lfFaceName, LF_FACESIZE) : 0;",
    "  if (faceLen > 0) lg_advhd_decode_safe_w(lpLogfont->lfFaceName, faceLen, wface, LF_FACESIZE);",
    "  if (faceLen == 0 || lg_advhd_should_remap_face(wface)) {",
    "    ENUMLOGFONTEXA elf; NEWTEXTMETRICEXA ntm;",
    "    memset(&elf, 0, sizeof(elf)); memset(&ntm, 0, sizeof(ntm));",
    "    const char *reportName = (faceLen > 0) ? lpLogfont->lfFaceName : kAdvhdFontFamilyA;",
    "    int copyLen = (faceLen > 0 && faceLen < LF_FACESIZE) ? faceLen : (int)strlen(kAdvhdFontFamilyA);",
    "    if (copyLen >= LF_FACESIZE) copyLen = LF_FACESIZE - 1;",
    "    elf.elfLogFont.lfCharSet = SHIFTJIS_CHARSET;",
    "    elf.elfLogFont.lfPitchAndFamily = FIXED_PITCH | FF_MODERN;",
    "    memcpy(elf.elfLogFont.lfFaceName, reportName, (size_t)copyLen);",
    "    memcpy(elf.elfFullName, reportName, (size_t)copyLen);",
    '    strncpy((char *)elf.elfStyle, "Regular", LF_FACESIZE - 1);',
    "    ntm.ntmTm.tmCharSet = SHIFTJIS_CHARSET;",
    "    ntm.ntmTm.tmPitchAndFamily = TMPF_TRUETYPE | TMPF_VECTOR;",
    "    int r = lpProc((const LOGFONTA *)&elf, (const TEXTMETRICA *)&ntm, TRUETYPE_FONTTYPE, lParam);",
    "    if (r == 0 || faceLen > 0) return r;",
    "  }",
    "  return g_orig_EnumFontFamiliesExA(hdc, lpLogfont, lpProc, lParam, dwFlags);",
    "}",
    "",
    "static int WINAPI hook_EnumFontFamiliesExW(HDC hdc, LPLOGFONTW lpLogfont, FONTENUMPROCW lpProc, LPARAM lParam, DWORD dwFlags) {",
    "  if (!lpProc) return 0;",
    "  lg_load_private_font(kAdvhdFontFile);",
    "  int hasName = (lpLogfont && lpLogfont->lfFaceName[0] != 0);",
    "  if (!hasName || lg_advhd_should_remap_face(lpLogfont->lfFaceName)) {",
    "    ENUMLOGFONTEXW elf; NEWTEXTMETRICEXW ntm;",
    "    memset(&elf, 0, sizeof(elf)); memset(&ntm, 0, sizeof(ntm));",
    "    const wchar_t *reportName = hasName ? lpLogfont->lfFaceName : kAdvhdFontFamilyW;",
    "    elf.elfLogFont.lfCharSet = SHIFTJIS_CHARSET;",
    "    elf.elfLogFont.lfPitchAndFamily = FIXED_PITCH | FF_MODERN;",
    "    wcsncpy(elf.elfLogFont.lfFaceName, reportName, LF_FACESIZE - 1);",
    "    wcsncpy(elf.elfFullName, reportName, LF_FULLFACESIZE - 1);",
    '    wcsncpy(elf.elfStyle, L"Regular", LF_FACESIZE - 1);',
    "    ntm.ntmTm.tmCharSet = SHIFTJIS_CHARSET;",
    "    ntm.ntmTm.tmPitchAndFamily = TMPF_TRUETYPE | TMPF_VECTOR;",
    "    int r = lpProc((const LOGFONTW *)&elf, (const TEXTMETRICW *)&ntm, TRUETYPE_FONTTYPE, lParam);",
    "    if (r == 0 || hasName) return r;",
    "  }",
    "  return g_orig_EnumFontFamiliesExW(hdc, lpLogfont, lpProc, lParam, dwFlags);",
    "}",
    "",
    "static DWORD WINAPI hook_GetGlyphOutlineA(HDC hdc, UINT uChar, UINT fuFormat, LPGLYPHMETRICS lpgm,",
    "                                          DWORD cjBuffer, LPVOID pvBuffer, const MAT2 *lpmat2) {",
    "  if (fuFormat & GGO_GLYPH_INDEX) {",
    "    return g_orig_GetGlyphOutlineA(hdc, uChar, fuFormat, lpgm, cjBuffer, pvBuffer, lpmat2);",
    "  }",
    "  char bytes[2];",
    "  int len = 1, step = 1;",
    "  if (uChar > 0xFF) {",
    "    bytes[0] = (char)((uChar >> 8) & 0xFF); bytes[1] = (char)(uChar & 0xFF); len = 2;",
    "  } else {",
    "    bytes[0] = (char)(uChar & 0xFF);",
    "  }",
    "  wchar_t wch = lg_advhd_decode_one_mb(bytes, len, &step, (wchar_t)uChar);",
    "  return GetGlyphOutlineW(hdc, (UINT)wch, fuFormat, lpgm, cjBuffer, pvBuffer, lpmat2);",
    "}",
    "",
    "/* 为 TextOutA/ExtTextOutA 准备宽字符缓冲（优先 512 wchar_t 栈缓冲，超长自动堆扩展）。 */",
    "static wchar_t *lg_advhd_alloc_wide_text(LPCSTR src, int len, wchar_t *stackBuf, int stackCap, int *outLen) {",
    "  wchar_t *wbuf = stackBuf;",
    "  int cap = stackCap;",
    "  if (len + 4 > cap) {",
    "    cap = len + 4;",
    "    wbuf = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (size_t)cap * sizeof(wchar_t));",
    "    if (!wbuf) return NULL;",
    "  }",
    "  *outLen = lg_advhd_decode_safe_w(src, len, wbuf, cap);",
    "  return wbuf;",
    "}",
    "",
    "static BOOL WINAPI hook_TextOutA(HDC hdc, int x, int y, LPCSTR lpString, int c) {",
    "  if (!lpString || c == 0) return g_orig_TextOutA(hdc, x, y, lpString, c);",
    "  int len = (c < 0) ? (int)strlen(lpString) : c, wlen = 0;",
    "  wchar_t stackBuf[512];",
    "  wchar_t *wbuf = lg_advhd_alloc_wide_text(lpString, len, stackBuf, 512, &wlen);",
    "  if (!wbuf) return g_orig_TextOutA(hdc, x, y, lpString, c);",
    "  BOOL ok = TextOutW(hdc, x, y, wbuf, wlen);",
    "  if (wbuf != stackBuf) HeapFree(GetProcessHeap(), 0, wbuf);",
    "  return ok;",
    "}",
    "",
    "static BOOL WINAPI hook_ExtTextOutA(HDC hdc, int x, int y, UINT options, const RECT *lprect,",
    "                                    LPCSTR lpString, UINT c, const INT *lpDx) {",
    "  if (!lpString || c == 0 || (options & ETO_GLYPH_INDEX)) {",
    "    return g_orig_ExtTextOutA(hdc, x, y, options, lprect, lpString, c, lpDx);",
    "  }",
    "  int wlen = 0;",
    "  wchar_t stackBuf[512];",
    "  wchar_t *wbuf = lg_advhd_alloc_wide_text(lpString, (int)c, stackBuf, 512, &wlen);",
    "  if (!wbuf) return g_orig_ExtTextOutA(hdc, x, y, options, lprect, lpString, c, lpDx);",
    "  BOOL ok = ExtTextOutW(hdc, x, y, options, lprect, wbuf, (UINT)wlen, lpDx);",
    "  if (wbuf != stackBuf) HeapFree(GetProcessHeap(), 0, wbuf);",
    "  return ok;",
    "}",
    "",
    "/* 判定是否为 #32770 模态对话框（排除 Settings/起動設定 框被错锁为主窗）。 */",
    "static int lg_advhd_is_dialog_hwnd(HWND hwnd) {",
    "  if (!hwnd) return 0;",
    "  wchar_t cls[32] = {0};",
    '  return GetClassNameW(hwnd, cls, 32) > 0 && _wcsicmp(cls, L"#32770") == 0;',
    "}",
    "",
    "/* 创建前凭 lpClassName 预判是否为 #32770 对话框类（兼容原子 32770 与字符串类名）。 */",
    "static int lg_advhd_is_dialog_class_w(LPCWSTR cls) {",
    "  if (!cls) return 0;",
    "  if (IS_INTRESOURCE(cls)) return (uintptr_t)cls == 32770u;",
    '  return _wcsicmp(cls, L"#32770") == 0;',
    "}",
    "",
    "/* 仅在尚未锁定或旧主窗已销毁时允许重新锁定真正的主窗 HWND。 */",
    "static int lg_advhd_can_lock_main_hwnd(void) {",
    "  return !g_main_hwnd || !IsWindow(g_main_hwnd);",
    "}",
    "",
    "static int lg_advhd_is_top_main_window(DWORD dwExStyle, DWORD dwStyle, HWND hWndParent) {",
    "  return !(dwStyle & WS_CHILD) && (dwStyle & WS_CAPTION) && !hWndParent && !(dwExStyle & WS_EX_TOOLWINDOW);",
    "}",
    "",
    "/* 先检查主窗标题覆写，未命中且启用 uiTranslations 时回退 UI 翻译映射。 */",
    "static const wchar_t *lg_advhd_map_window_text_w(HWND hwnd, const wchar_t *wsrc, wchar_t *outBuf, int cap) {",
    "  if (!wsrc) return NULL;",
    "  if (kAdvhdWindowTitle[0]) {",
    "    int match = (hwnd && hwnd == g_main_hwnd) || (g_orig_main_title[0] && wcscmp(wsrc, g_orig_main_title) == 0);",
    "    if (match) {",
    "      wcsncpy(outBuf, kAdvhdWindowTitle, (size_t)(cap - 1));",
    "      outBuf[cap - 1] = 0;",
    "      return outBuf;",
    "    }",
    "  }",
    ...(uiTrans.enabled
      ? ["  if (lg_advhd_translate_ui_w(wsrc, outBuf, cap)) return outBuf;"]
      : []),
    "  return wsrc;",
    "}",
    "",
    "static HWND WINAPI hook_CreateWindowExA(DWORD dwExStyle, LPCSTR lpClassName, LPCSTR lpWindowName, DWORD dwStyle,",
    "                                        int X, int Y, int nWidth, int nHeight, HWND hWndParent, HMENU hMenu,",
    "                                        HINSTANCE hInstance, LPVOID lpParam) {",
    "  HWND hwnd = g_orig_CreateWindowExA(dwExStyle, lpClassName, lpWindowName, dwStyle,",
    "                                     X, Y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam);",
    "  if (hwnd && !(dwStyle & WS_CHILD) && lpWindowName && lpWindowName[0] != 0) {",
    "    wchar_t decoded[512] = {0}, finalBuf[512] = {0};",
    "    lg_advhd_decode_safe_w(lpWindowName, -1, decoded, 512);",
    "    if (lg_advhd_can_lock_main_hwnd() && lg_advhd_is_top_main_window(dwExStyle, dwStyle, hWndParent) && !lg_advhd_is_dialog_hwnd(hwnd)) {",
    "      g_main_hwnd = hwnd;",
    "      wcsncpy(g_orig_main_title, decoded, 511);",
    "      g_orig_main_title[511] = 0;",
    "    }",
    "    lg_set_ansi_window_title_w(hwnd, lg_advhd_map_window_text_w(hwnd, decoded, finalBuf, 512));",
    "  }",
    "  return hwnd;",
    "}",
    "",
    "static HWND WINAPI hook_CreateWindowExW(DWORD dwExStyle, LPCWSTR lpClassName, LPCWSTR lpWindowName, DWORD dwStyle,",
    "                                        int X, int Y, int nWidth, int nHeight, HWND hWndParent, HMENU hMenu,",
    "                                        HINSTANCE hInstance, LPVOID lpParam) {",
    "  wchar_t finalBuf[512] = {0};",
    "  LPCWSTR actualName = lpWindowName;",
    "  int candMain = lg_advhd_can_lock_main_hwnd() && lg_advhd_is_top_main_window(dwExStyle, dwStyle, hWndParent) && !lg_advhd_is_dialog_class_w(lpClassName);",
    "  if (candMain && lpWindowName && lpWindowName[0] != 0) {",
    "    if (kAdvhdWindowTitle[0]) actualName = kAdvhdWindowTitle;",
    "  } else if (lpWindowName) {",
    "    actualName = lg_advhd_map_window_text_w(NULL, lpWindowName, finalBuf, 512);",
    "  }",
    "  HWND hwnd = g_orig_CreateWindowExW(dwExStyle, lpClassName, actualName, dwStyle,",
    "                                     X, Y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam);",
    "  if (hwnd && candMain && !lg_advhd_is_dialog_hwnd(hwnd)) {",
    "    g_main_hwnd = hwnd;",
    "    if (lpWindowName && lpWindowName[0] != 0) {",
    "      wcsncpy(g_orig_main_title, lpWindowName, 511);",
    "      g_orig_main_title[511] = 0;",
    "    }",
    "  }",
    "  return hwnd;",
    "}",
    "",
    "static BOOL WINAPI hook_SetWindowTextA(HWND hWnd, LPCSTR lpString) {",
    "  if (!lpString) return g_orig_SetWindowTextA(hWnd, lpString);",
    "  wchar_t decoded[512] = {0}, finalBuf[512] = {0};",
    "  lg_advhd_decode_safe_w(lpString, -1, decoded, 512);",
    "  const wchar_t *titleW = lg_advhd_map_window_text_w(hWnd, decoded, finalBuf, 512);",
    "  if (!(GetWindowLongA(hWnd, GWL_STYLE) & WS_CHILD)) {",
    "    lg_set_ansi_window_title_w(hWnd, titleW);",
    "    return TRUE;",
    "  }",
    "  return g_orig_SetWindowTextW ? g_orig_SetWindowTextW(hWnd, titleW) : SetWindowTextW(hWnd, titleW);",
    "}",
    "",
    "static BOOL WINAPI hook_SetWindowTextW(HWND hWnd, LPCWSTR lpString) {",
    "  if (!lpString) return g_orig_SetWindowTextW(hWnd, lpString);",
    "  wchar_t finalBuf[512] = {0};",
    "  return g_orig_SetWindowTextW(hWnd, lg_advhd_map_window_text_w(hWnd, lpString, finalBuf, 512));",
    "}",
    "",
    "static LRESULT WINAPI hook_DefWindowProcA(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam) {",
    "  if (Msg == WM_SETTEXT && lParam != 0) {",
    "    wchar_t decoded[512] = {0}, finalBuf[512] = {0};",
    "    lg_advhd_decode_safe_w((LPCSTR)lParam, -1, decoded, 512);",
    "    const wchar_t *titleW = lg_advhd_map_window_text_w(hWnd, decoded, finalBuf, 512);",
    "    if (!(GetWindowLongA(hWnd, GWL_STYLE) & WS_CHILD)) return lg_set_ansi_window_title_w(hWnd, titleW);",
    "    return DefWindowProcW(hWnd, WM_SETTEXT, wParam, (LPARAM)titleW);",
    "  }",
    "  return g_orig_DefWindowProcA(hWnd, Msg, wParam, lParam);",
    "}",
    "",
    "/* 识别携带 ANSI 字符串的窗口与控件消息：CB_* 与 LB_* 必须先核验目标 HWND 窗口类名，防止异类控件数值 lParam 碰撞引发 0xC0000005。 */",
    "static int lg_advhd_is_str_ctrl_msg_for_hwnd(HWND targetHwnd, UINT msg) {",
    "  if (msg == WM_SETTEXT) return 1;",
    "  int kind = 0;",
    "  switch (msg) {",
    "    case CB_ADDSTRING: case CB_INSERTSTRING: case CB_FINDSTRING: case CB_SELECTSTRING: case CB_FINDSTRINGEXACT:",
    "      kind = 1; break;",
    "    case LB_ADDSTRING: case LB_INSERTSTRING: case LB_FINDSTRING: case LB_SELECTSTRING: case LB_FINDSTRINGEXACT:",
    "      kind = 2; break;",
    "    default:",
    "      return 0;",
    "  }",
    "  if (!targetHwnd) return 0;",
    "  wchar_t cls[32] = {0};",
    "  if (GetClassNameW(targetHwnd, cls, 32) <= 0) return 0;",
    '  if (kind == 1) return _wcsicmp(cls, L"ComboBox") == 0 || _wcsicmp(cls, L"ComboBoxEx32") == 0;',
    '  return _wcsicmp(cls, L"ListBox") == 0 || _wcsicmp(cls, L"ComboLBox") == 0;',
    "}",
    "",
    "/* 将 ANSI 控件消息中的字符串载荷经隧道解码并应用 UI/标题映射。 */",
    "static const wchar_t *lg_advhd_map_ctrl_str_a(HWND targetHwnd, UINT msg, LPCSTR src, wchar_t *wbuf, wchar_t *outBuf, int cap) {",
    "  lg_advhd_decode_safe_w(src, -1, wbuf, cap);",
    "  if (msg == WM_SETTEXT) return lg_advhd_map_window_text_w(targetHwnd, wbuf, outBuf, cap);",
    ...(uiTrans.enabled
      ? ["  return lg_advhd_translate_ui_w(wbuf, outBuf, cap) ? outBuf : wbuf;"]
      : ["  (void)outBuf; return wbuf;"]),
    "}",
    "",
    "static LRESULT WINAPI hook_SendDlgItemMessageA(HWND hDlg, int nIDDlgItem, UINT Msg, WPARAM wParam, LPARAM lParam) {",
    "  if ((uintptr_t)lParam > 0xFFFFu) {",
    "    HWND itemHwnd = GetDlgItem(hDlg, nIDDlgItem);",
    "    if (lg_advhd_is_str_ctrl_msg_for_hwnd(itemHwnd, Msg)) {",
    "      wchar_t wbuf[1024] = {0}, outBuf[1024] = {0};",
    "      const wchar_t *finalW = lg_advhd_map_ctrl_str_a(itemHwnd, Msg, (LPCSTR)lParam, wbuf, outBuf, 1024);",
    "      return SendDlgItemMessageW(hDlg, nIDDlgItem, Msg, wParam, (LPARAM)finalW);",
    "    }",
    "  }",
    "  return g_orig_SendDlgItemMessageA(hDlg, nIDDlgItem, Msg, wParam, lParam);",
    "}",
    "",
    "static LRESULT WINAPI hook_SendMessageA(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam) {",
    "  if ((uintptr_t)lParam > 0xFFFFu && lg_advhd_is_str_ctrl_msg_for_hwnd(hWnd, Msg)) {",
    "    wchar_t wbuf[1024] = {0}, outBuf[1024] = {0};",
    "    const wchar_t *finalW = lg_advhd_map_ctrl_str_a(hWnd, Msg, (LPCSTR)lParam, wbuf, outBuf, 1024);",
    "    /* 顶层 ANSI 窗 WM_SETTEXT 走 DefWindowProcW，避免 user32 W->ACP->A 有损转码。 */",
    "    if (Msg == WM_SETTEXT && !(GetWindowLongW(hWnd, GWL_STYLE) & WS_CHILD) && !IsWindowUnicode(hWnd)) {",
    "      return lg_set_ansi_window_title_w(hWnd, finalW);",
    "    }",
    "    return SendMessageW(hWnd, Msg, wParam, (LPARAM)finalW);",
    "  }",
    "  return g_orig_SendMessageA(hWnd, Msg, wParam, lParam);",
    "}",
    "",
    "static int WINAPI hook_MessageBoxA(HWND hWnd, LPCSTR lpText, LPCSTR lpCaption, UINT uType) {",
    "  wchar_t wtext[2048] = {0}, wcap[512] = {0}, finalCap[512] = {0};",
    ...(uiTrans.enabled ? ["  wchar_t transText[2048] = {0};"] : []),
    "  if (lpText) lg_advhd_decode_safe_w(lpText, -1, wtext, 2048);",
    "  if (lpCaption) lg_advhd_decode_safe_w(lpCaption, -1, wcap, 512);",
    ...(uiTrans.enabled
      ? [
          "  const wchar_t *textW = lpText ? (lg_advhd_translate_ui_w(wtext, transText, 2048) ? transText : wtext) : NULL;",
        ]
      : ["  const wchar_t *textW = lpText ? wtext : NULL;"]),
    "  const wchar_t *capW = lpCaption ? lg_advhd_map_window_text_w(NULL, wcap, finalCap, 512) : NULL;",
    "  return MessageBoxW(hWnd, textW, capW, uType);",
    "}",
  );

  if (uiTrans.enabled) {
    lines.push(
      "",
      "/* 挂钩 DialogBoxParamA/W：在游戏 WM_INITDIALOG 完成后递归翻译对话框标题及所有静态子控件树。 */",
      "LG_DECL_HOOK(INT_PTR, DialogBoxParamA, (HINSTANCE, LPCSTR, HWND, DLGPROC, LPARAM));",
      "LG_DECL_HOOK(INT_PTR, DialogBoxParamW, (HINSTANCE, LPCWSTR, HWND, DLGPROC, LPARAM));",
      "typedef struct { DLGPROC origProc; LPARAM origParam; DLGPROC prevPending; } LgAdvDlgWrap;",
      "static _Thread_local DLGPROC g_lg_pending_dlg_proc = NULL;",
      'static const wchar_t kLgDlgPropName[] = L"LG_ADVHD_ORIG_DLGPROC";',
      "",
      "static void lg_advhd_translate_single_hwnd(HWND h) {",
      "  wchar_t cur[512] = {0}, out[512] = {0};",
      "  if (GetWindowTextW(h, cur, 512) <= 0) return;",
      "  if (lg_advhd_translate_ui_w(cur, out, 512) && wcscmp(cur, out) != 0) {",
      "    /* 顶层 ANSI 对话框标题必须经 DefWindowProcW(WM_SETTEXT) 写入，避免 SetWindowTextW 触发 W->ACP->A 有损转码。 */",
      "    if (!(GetWindowLongW(h, GWL_STYLE) & WS_CHILD) && !IsWindowUnicode(h)) {",
      "      lg_set_ansi_window_title_w(h, out);",
      "    } else if (g_orig_SetWindowTextW) {",
      "      g_orig_SetWindowTextW(h, out);",
      "    } else {",
      "      SetWindowTextW(h, out);",
      "    }",
      "  }",
      "}",
      "",
      "static BOOL CALLBACK lg_advhd_enum_child_translate(HWND child, LPARAM lp) {",
      "  (void)lp;",
      "  lg_advhd_translate_single_hwnd(child);",
      "  return TRUE;",
      "}",
      "",
      "static void lg_advhd_translate_dialog_tree(HWND hDlg) {",
      "  lg_advhd_translate_single_hwnd(hDlg);",
      "  EnumChildWindows(hDlg, lg_advhd_enum_child_translate, 0);",
      "}",
      "",
      "static INT_PTR CALLBACK lg_advhd_dlg_proc_wrap(HWND hDlg, UINT uMsg, WPARAM wParam, LPARAM lParam) {",
      "  if (uMsg == WM_INITDIALOG && lParam != 0) {",
      "    LgAdvDlgWrap *w = (LgAdvDlgWrap *)(uintptr_t)lParam;",
      "    g_lg_pending_dlg_proc = w->prevPending;",
      "    SetPropW(hDlg, kLgDlgPropName, (HANDLE)(uintptr_t)w->origProc);",
      "    INT_PTR ret = w->origProc ? w->origProc(hDlg, uMsg, wParam, w->origParam) : TRUE;",
      "    if (IsWindow(hDlg)) lg_advhd_translate_dialog_tree(hDlg);",
      "    return ret;",
      "  }",
      "  DLGPROC orig = (DLGPROC)(uintptr_t)GetPropW(hDlg, kLgDlgPropName);",
      "  if (!orig) orig = g_lg_pending_dlg_proc;",
      "  if (uMsg == WM_NCDESTROY) RemovePropW(hDlg, kLgDlgPropName);",
      "  return orig ? orig(hDlg, uMsg, wParam, lParam) : FALSE;",
      "}",
      "",
      "static INT_PTR WINAPI hook_DialogBoxParamA(HINSTANCE hInst, LPCSTR lpTpl, HWND hParent, DLGPROC lpProc, LPARAM dwInit) {",
      "  if (!lpProc) return g_orig_DialogBoxParamA(hInst, lpTpl, hParent, lpProc, dwInit);",
      "  LgAdvDlgWrap wrap = { lpProc, dwInit, g_lg_pending_dlg_proc };",
      "  g_lg_pending_dlg_proc = lpProc;",
      "  INT_PTR ret = g_orig_DialogBoxParamA(hInst, lpTpl, hParent, lg_advhd_dlg_proc_wrap, (LPARAM)(uintptr_t)&wrap);",
      "  g_lg_pending_dlg_proc = wrap.prevPending;",
      "  return ret;",
      "}",
      "",
      "static INT_PTR WINAPI hook_DialogBoxParamW(HINSTANCE hInst, LPCWSTR lpTpl, HWND hParent, DLGPROC lpProc, LPARAM dwInit) {",
      "  if (!lpProc) return g_orig_DialogBoxParamW(hInst, lpTpl, hParent, lpProc, dwInit);",
      "  LgAdvDlgWrap wrap = { lpProc, dwInit, g_lg_pending_dlg_proc };",
      "  g_lg_pending_dlg_proc = lpProc;",
      "  INT_PTR ret = g_orig_DialogBoxParamW(hInst, lpTpl, hParent, lg_advhd_dlg_proc_wrap, (LPARAM)(uintptr_t)&wrap);",
      "  g_lg_pending_dlg_proc = wrap.prevPending;",
      "  return ret;",
      "}",
    );
  }

  if (enableLegacyRuntimeFixes) {
    lines.push(
      "",
      "/* 初代 legacy-wsc 主模块 IAT 定向修复：解除日语 LCID 硬锁、对齐 ACP=932 并经 LoadStringW 根治 GBK 双重乱码。 */",
      "LG_DECL_HOOK(LCID, GetSystemDefaultLCID, (void));",
      "LG_DECL_HOOK(LCID, GetUserDefaultLCID, (void));",
      "LG_DECL_HOOK(LANGID, GetSystemDefaultLangID, (void));",
      "LG_DECL_HOOK(LANGID, GetUserDefaultLangID, (void));",
      "LG_DECL_HOOK(UINT, GetACP, (void));",
      "LG_DECL_HOOK(UINT, GetOEMCP, (void));",
      "LG_DECL_HOOK(int, LoadStringA, (HINSTANCE, UINT, LPSTR, int));",
      "",
      "static LCID WINAPI hook_GetSystemDefaultLCID(void) { return (LCID)0x0411; }",
      "static LCID WINAPI hook_GetUserDefaultLCID(void) { return (LCID)0x0411; }",
      "static LANGID WINAPI hook_GetSystemDefaultLangID(void) { return (LANGID)0x0411; }",
      "static LANGID WINAPI hook_GetUserDefaultLangID(void) { return (LANGID)0x0411; }",
      "static UINT WINAPI hook_GetACP(void) { return 932u; }",
      "static UINT WINAPI hook_GetOEMCP(void) { return 932u; }",
      "",
      "/* LoadStringA 仅做 LoadStringW -> 隧道无损编码与小缓冲逐字安全截断，严禁在读取层提前替换破坏内部默认字体名。 */",
      "static int WINAPI hook_LoadStringA(HINSTANCE hInstance, UINT uID, LPSTR lpBuffer, int cchBufferMax) {",
      "  if (!lpBuffer || cchBufferMax <= 0) {",
      "    return g_orig_LoadStringA ? g_orig_LoadStringA(hInstance, uID, lpBuffer, cchBufferMax) : 0;",
      "  }",
      "  wchar_t wbuf[1024] = {0};",
      "  int wlen = LoadStringW(hInstance, uID, wbuf, 1024);",
      "  if (wlen <= 0) {",
      "    return g_orig_LoadStringA ? g_orig_LoadStringA(hInstance, uID, lpBuffer, cchBufferMax) : 0;",
      "  }",
      "  int written = 0;",
      "  for (int i = 0; i < wlen && written < cchBufferMax - 1; i++) {",
      "    char mb[4];",
      "    int chLen = lg_advhd_wide_to_mb(&wbuf[i], 1, mb, (int)sizeof(mb), NULL, NULL);",
      "    if (chLen <= 0) continue;",
      "    if (written + chLen >= cchBufferMax) break;",
      "    for (int k = 0; k < chLen; k++) lpBuffer[written++] = mb[k];",
      "  }",
      "  lpBuffer[written] = 0;",
      "  return written;",
      "}",
    );
  }

  if (enablePathBridge) {
    lines.push(
      "",
      "LG_DECL_HOOK(HANDLE, CreateFileA, (LPCSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE));",
      "LG_DECL_HOOK(DWORD, GetFileAttributesA, (LPCSTR));",
      "LG_DECL_HOOK(BOOL, CreateDirectoryA, (LPCSTR, LPSECURITY_ATTRIBUTES));",
      "static _Thread_local int g_in_cf = 0;",
      "",
      "static int lg_advhd_has_non_ascii(const char *s) {",
      "  if (!s) return 0;",
      "  for (const unsigned char *p = (const unsigned char *)s; *p; p++) if (*p >= 0x80) return 1;",
      "  return 0;",
      "}",
      "",
      "static HANDLE WINAPI hook_CreateFileA(LPCSTR lpFileName, DWORD dwDesiredAccess, DWORD dwShareMode,",
      "                                      LPSECURITY_ATTRIBUTES lpSecurityAttributes, DWORD dwCreationDisposition,",
      "                                      DWORD dwFlagsAndAttributes, HANDLE hTemplateFile) {",
      "  if (!g_in_cf && lg_advhd_has_non_ascii(lpFileName)) {",
      "    wchar_t wpath[MAX_PATH * 2] = {0};",
      "    lg_advhd_decode_safe_w(lpFileName, -1, wpath, MAX_PATH * 2);",
      "    g_in_cf = 1;",
      "    HANDLE hw = CreateFileW(wpath, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile);",
      "    g_in_cf = 0;",
      "    if (hw != INVALID_HANDLE_VALUE) return hw;",
      "  }",
      "  return g_orig_CreateFileA(lpFileName, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile);",
      "}",
      "",
      "static DWORD WINAPI hook_GetFileAttributesA(LPCSTR lpFileName) {",
      "  if (lg_advhd_has_non_ascii(lpFileName)) {",
      "    wchar_t wpath[MAX_PATH * 2] = {0};",
      "    lg_advhd_decode_safe_w(lpFileName, -1, wpath, MAX_PATH * 2);",
      "    DWORD attr = GetFileAttributesW(wpath);",
      "    if (attr != INVALID_FILE_ATTRIBUTES) return attr;",
      "  }",
      "  return g_orig_GetFileAttributesA(lpFileName);",
      "}",
      "",
      "static BOOL WINAPI hook_CreateDirectoryA(LPCSTR lpPathName, LPSECURITY_ATTRIBUTES lpSecurityAttributes) {",
      "  if (lg_advhd_has_non_ascii(lpPathName)) {",
      "    wchar_t wpath[MAX_PATH * 2] = {0};",
      "    lg_advhd_decode_safe_w(lpPathName, -1, wpath, MAX_PATH * 2);",
      "    BOOL ok = CreateDirectoryW(wpath, lpSecurityAttributes);",
      "    if (ok || GetLastError() == ERROR_ALREADY_EXISTS) return ok;",
      "  }",
      "  return g_orig_CreateDirectoryA(lpPathName, lpSecurityAttributes);",
      "}",
    );
  }

  lines.push(
    "",
    "void lg_proxy_on_attach(void) {",
    "  /* 内部直调 g_orig_MultiByteToWideChar/WideCharToMultiByte 防重入，抑制头文件中未用辅助告警。 */",
    "  (void)lg_tunnel_decode_char; (void)lg_tunnel_decode_to_wide; (void)lg_tunnel_encode_from_wide;",
    "  lg_tunnel_init();",
    ...(enableExternalArcOverride ? ["  lg_advhd_init_exe_dir_w();"] : []),
    '  LG_HOOK("kernel32.dll", MultiByteToWideChar);',
    '  LG_HOOK("kernel32.dll", WideCharToMultiByte);',
    ...(enableExternalArcOverride ? ['  LG_HOOK("kernel32.dll", FindResourceW);'] : []),
    '  LG_HOOK("gdi32.dll",    CreateFontIndirectA);',
    '  LG_HOOK("gdi32.dll",    CreateFontIndirectW);',
    '  LG_HOOK("gdi32.dll",    EnumFontFamiliesExA);',
    '  LG_HOOK("gdi32.dll",    EnumFontFamiliesExW);',
    '  LG_HOOK("gdi32.dll",    GetGlyphOutlineA);',
    '  LG_HOOK("gdi32.dll",    TextOutA);',
    '  LG_HOOK("gdi32.dll",    ExtTextOutA);',
    '  LG_HOOK("user32.dll",   CreateWindowExA);',
    '  LG_HOOK("user32.dll",   CreateWindowExW);',
    '  LG_HOOK("user32.dll",   SetWindowTextA);',
    '  LG_HOOK("user32.dll",   SetWindowTextW);',
    '  LG_HOOK("user32.dll",   DefWindowProcA);',
    '  LG_HOOK("user32.dll",   SendDlgItemMessageA);',
    '  LG_HOOK("user32.dll",   SendMessageA);',
    '  LG_HOOK("user32.dll",   MessageBoxA);',
    ...(uiTrans.enabled
      ? [
          '  LG_HOOK("user32.dll",   DialogBoxParamA);',
          '  LG_HOOK("user32.dll",   DialogBoxParamW);',
        ]
      : []),
    ...(enableLegacyRuntimeFixes
      ? [
          "  /* 仅修补主模块 IAT，零污染系统 DLL（防影响 IME/DirectShow/GDI 内部区域判断）。 */",
          "  HMODULE mainMod = GetModuleHandleW(NULL);",
          '  lg_patch_iat(mainMod, "kernel32.dll", "GetSystemDefaultLCID", (void *)hook_GetSystemDefaultLCID, (void **)&g_orig_GetSystemDefaultLCID);',
          '  lg_patch_iat(mainMod, "kernel32.dll", "GetUserDefaultLCID",   (void *)hook_GetUserDefaultLCID,   (void **)&g_orig_GetUserDefaultLCID);',
          '  lg_patch_iat(mainMod, "kernel32.dll", "GetSystemDefaultLangID", (void *)hook_GetSystemDefaultLangID, (void **)&g_orig_GetSystemDefaultLangID);',
          '  lg_patch_iat(mainMod, "kernel32.dll", "GetUserDefaultLangID",   (void *)hook_GetUserDefaultLangID,   (void **)&g_orig_GetUserDefaultLangID);',
          '  lg_patch_iat(mainMod, "kernel32.dll", "GetACP",               (void *)hook_GetACP,               (void **)&g_orig_GetACP);',
          '  lg_patch_iat(mainMod, "kernel32.dll", "GetOEMCP",             (void *)hook_GetOEMCP,             (void **)&g_orig_GetOEMCP);',
          '  lg_patch_iat(mainMod, "user32.dll",   "LoadStringA",          (void *)hook_LoadStringA,          (void **)&g_orig_LoadStringA);',
        ]
      : []),
    ...(enablePathBridge
      ? [
          '  LG_HOOK("kernel32.dll", CreateFileA);',
          '  LG_HOOK("kernel32.dll", GetFileAttributesA);',
          '  LG_HOOK("kernel32.dll", CreateDirectoryA);',
        ]
      : []),
    "}",
    "",
    "void lg_proxy_on_detach(void) {",
    "  lg_unload_private_font();",
    "  lg_tunnel_destroy();",
    "}",
    "",
  );
  return lines.join("\n");
}

// ---------------- 9. 工程级封包提取、译后换行归一化与一键独立写回编排 ----------------

/**
 * 译后检查与写回前条目归一化（纯函数，不修改原对象）：
 * 1. 按 `newlineStyle` 自动将 `"escaped_n"` 中被大模型转成的真换行 `/\r?\n/g` 还原为字面量 `\\n`（保留 `"lf"` 真换行）；
 * 2. 剥离说话人 `name` / `message` 中被误重复写入的 `namePrefix`（如 `%LC`）；
 * 3. 检测并报告句尾或句中 `%K`/`%P` 前残余的半角直引号 `"` 或西式弯引号 `“”`（`autoFixQuotes: true` 且行首为 `「`/`『` 时自动收口）。
 */
export function normalizeAdvhdTranslationItem(item, { autoFixQuotes = false } = {}) {
  const next = { ...item };
  const changes = [];
  const warnings = [];
  const style = item.newlineStyle ?? "none";

  if (typeof next.message === "string") {
    if (style === "escaped_n" && /\r?\n/.test(next.message)) {
      next.message = next.message.replace(/\r?\n/g, "\\n");
      changes.push("restored_escaped_n");
    } else if (style === "lf") {
      if (next.message.includes("\r\n")) {
        next.message = next.message.replace(/\r\n/g, "\n");
        changes.push("normalized_crlf_to_lf");
      }
      if (!next.message.includes("\n") && next.message.includes("\\n")) {
        next.message = next.message.replace(/\\n/g, "\n");
        changes.push("restored_lf");
      }
    } else if (style === "none" && /\r?\n/.test(next.message)) {
      if (SCRIPT_TEXT.multilineScriptKinds.has(next.kind)) {
        next.message = next.message.replace(/\r?\n/g, "\\n");
        changes.push("escaped_unexpected_lf");
      } else {
        next.message = next.message.replace(/\s*\r?\n\s*/g, " ").trim();
        changes.push("stripped_unexpected_lf");
        warnings.push("unexpected_newline_in_single_line_item");
      }
    }

    // 剥离 `ws2_speaker`/`lua_sample_name` 中重复手写的控制前缀（如 `%LC`）
    if (
      next.namePrefix &&
      (next.kind === "ws2_speaker" || next.kind === "lua_sample_name") &&
      next.message.startsWith(next.namePrefix)
    ) {
      next.message = next.message.slice(next.namePrefix.length);
      changes.push("deduped_name_prefix");
    }

    // 检测句尾或句中 `%K`/`%P` 前残余直引号/西式弯引号（避免被默认规则漏换）
    if (next.message.search(SCRIPT_TEXT.danglingQuoteBeforeCtrlRegex) !== -1) {
      const openChar = next.message.startsWith("『")
        ? "『"
        : next.message.startsWith("「")
          ? "「"
          : "";
      const closeChar = openChar === "『" ? "』" : "」";
      const hasUnclosedBracket =
        openChar.length > 0 &&
        next.message.split(openChar).length > next.message.split(closeChar).length;
      if (autoFixQuotes && hasUnclosedBracket) {
        next.message = next.message.replace(SCRIPT_TEXT.danglingQuoteBeforeCtrlRegex, closeChar);
        changes.push("fixed_dangling_quote_before_control");
      } else {
        warnings.push("dangling_quote_before_control");
      }
    }
  }

  if (typeof next.name === "string") {
    if (/\r?\n/.test(next.name)) {
      next.name = next.name.replace(/\s*\r?\n\s*/g, " ").trim();
      changes.push("stripped_unexpected_name_lf");
      warnings.push("unexpected_newline_in_speaker_name");
    }
    if (next.namePrefix && next.name.startsWith(next.namePrefix)) {
      next.name = next.name.slice(next.namePrefix.length);
      changes.push("deduped_name_prefix");
    }
  }

  return { item: next, changes, warnings };
}

/**
 * 一站式提取 AdvHD 工程单包条目数组与需冻结至包内 `raw/` 的底稿清单：
 * - 初代 `legacy-wsc`：提取路由 `.WSC` 剧情、主窗标题与默认必提的 PE `RT_DIALOG`/`.rdata` 启动设置框 UI；
 * - 现代 `modern-ws2`：提取路由 `.ws2` 剧情（跳过 0 条目空壳宏包）、外置/内嵌 `Script.arc` 与可选 `utf16le-bom` `.INI`。
 */
export function buildAdvhdPackageItems(dirPath, options = {}) {
  const {
    includeLegacyStartupUi = true,
    includeUnicodeIni = false,
    excludeGalleryTitles = false,
  } = options;
  const info = inspectAdvhdDir(dirPath);
  if (info.classification !== "legacy-wsc" && info.classification !== "modern-ws2") {
    throw new Error(
      `目录 ${dirPath} 未识别为合法 AdvHD 工程: classification=${info.classification}`,
    );
  }

  const items = [];
  const rawFiles = [];
  const extraNonAsciiType6 = [];
  const countsByKind = {};
  const countsByArc = {};
  let ws2OpcodeTable = null;

  const pushItem = (rec) => {
    items.push(rec);
    countsByKind[rec.kind] = (countsByKind[rec.kind] ?? 0) + 1;
    if (rec.arc) countsByArc[rec.arc] = (countsByArc[rec.arc] ?? 0) + 1;
  };

  if (info.classification === "legacy-wsc") {
    for (const arcName of info.scenarioArcs) {
      const arcPath = path.join(dirPath, arcName);
      const arc = readArc(arcPath, { withData: true });
      let arcItemCount = 0;
      for (const entry of arc.entries) {
        if (!entry.name.toLowerCase().endsWith(".wsc")) continue;
        const parsed = readWsc(entry.data);
        for (const it of parsed.items) {
          pushItem({ ...it, arc: arcName, file: entry.name });
          arcItemCount++;
        }
      }
      if (arcItemCount > 0) {
        rawFiles.push({ kind: "arc_v1", rawName: arcName, sourcePath: arcPath });
      }
    }

    if (info.windowTitle) {
      pushItem({
        kind: "legacy_window_title",
        origTitle: info.windowTitle,
        newlineStyle: "none",
        message: info.windowTitle,
      });
    }

    if (includeLegacyStartupUi && info.legacyStartupUi) {
      for (const src of info.legacyStartupUi.exactStrings) {
        pushItem({
          kind: "legacy_ui_exact",
          dialogId: info.legacyStartupUi.dialogId,
          origText: src,
          newlineStyle: "none",
          message: src,
        });
      }
      for (const src of info.legacyStartupUi.fragmentStrings) {
        pushItem({
          kind: "legacy_ui_fragment",
          dialogId: info.legacyStartupUi.dialogId,
          origText: src,
          newlineStyle: "none",
          message: src,
        });
      }
    }
  } else {
    ws2OpcodeTable = info.mainExe
      ? (extractWs2OpcodeTable(path.join(dirPath, info.mainExe)) ?? DEFAULT_WS2_OPCODE_TABLE)
      : DEFAULT_WS2_OPCODE_TABLE;
    for (const arcName of info.scenarioArcs) {
      const arcPath = path.join(dirPath, arcName);
      const arc = readArc(arcPath, { withData: true });
      let arcItemCount = 0;
      for (const entry of arc.entries) {
        if (!entry.name.toLowerCase().endsWith(".ws2")) continue;
        const parsed = readWs2(entry.data, { opcodeTable: ws2OpcodeTable });
        for (const extra of parsed.extraNonAsciiType6) {
          extraNonAsciiType6.push({ arc: arcName, file: entry.name, ...extra });
        }
        for (const it of parsed.items) {
          pushItem({ ...it, arc: arcName, file: entry.name });
          arcItemCount++;
        }
      }
      if (arcItemCount > 0) {
        rawFiles.push({ kind: "arc_v2", rawName: arcName, sourcePath: arcPath });
      }
    }

    if (info.scriptArcInfo) {
      let luaItemCount = 0;
      for (const u of info.scriptArcInfo.uiStrings) {
        if (excludeGalleryTitles && u.kind === "lua_gallery_title") continue;
        const rec = {
          kind: u.kind,
          arc: "Script.arc",
          luaFile: u.luaFile,
          constIndex: u.constIndex,
          encoding: u.encoding,
          newlineStyle: u.newlineStyle ?? "none",
          message: u.text,
        };
        if (u.namePrefix) rec.namePrefix = u.namePrefix;
        pushItem(rec);
        luaItemCount++;
      }
      if (luaItemCount > 0) {
        if (info.scriptArcSource === "external") {
          rawFiles.push({
            kind: "script_arc",
            rawName: "Script.arc",
            sourcePath: path.join(dirPath, "Script.arc"),
          });
        } else if (info.scriptArcSource === "embedded-rsrc" && info.mainExe) {
          rawFiles.push({
            kind: "script_arc_embedded",
            rawName: "Script.arc",
            sourceExePath: path.join(dirPath, info.mainExe),
            resourceName: "SCRIPT",
          });
        }
      }
    }
  }

  if (includeUnicodeIni) {
    for (const ext of info.externalTexts) {
      if (!ext.name.toLowerCase().endsWith(".ini") || ext.encoding !== "utf16le-bom") continue;
      const iniPath = path.join(dirPath, ext.name);
      const parsedIni = inspectWillPlusIni(iniPath, ext.name);
      if (parsedIni.entries.length === 0) continue;
      for (const e of parsedIni.entries) {
        pushItem({
          kind: "ini_value",
          file: ext.name,
          lineIndex: e.lineIndex,
          section: e.section,
          key: e.key,
          origValue: e.value,
          newlineStyle: "none",
          message: e.value,
        });
      }
      rawFiles.push({ kind: "unicode_ini", rawName: ext.name, sourcePath: iniPath });
    }
  }

  return {
    info,
    classification: info.classification,
    ws2OpcodeTable,
    items,
    rawFiles,
    galleryAudit: info.scriptArcInfo?.galleryAudit ?? null,
    skippedPlaceholders: info.scriptArcInfo?.skippedPlaceholders ?? [],
    extraNonAsciiType6,
    stats: { totalItems: items.length, byKind: countsByKind, byArc: countsByArc },
  };
}

/**
 * 一站式脱离 `work/` 独立写回 AdvHD 工程并执行全部 5 项落盘只读门禁验证（零外部依赖，通过 `deps` 注入共享原语）：
 * 1. 自动执行 `normalizeAdvhdTranslationItem` 恢复 `escaped_n` 真换行并汇总残引号警告；
 * 2. 按代际重建有改动的剧情 `.arc`（`.WSC`/`.ws2`）、`Script.arc`（Lua `5.1`/`5.3`）与可选 Unicode `.INI`；
 * 3. 从只读 `baseFont`（支持文件路径或 `Buffer`）生成校准 `LGBaseFont-AH.ttf` 并编出 32 位 `winmm.dll`；
 * 4. 直接从磁盘只读复核 5 项门禁（剧本重定位、封包排序与未改成员、Lua 常量与标签、校准字体 0 缺字、DLL 全导出数与零 `.lib` 残留）。
 */
export async function writebackAdvhdPackage(options) {
  const {
    rawDir,
    items: itemsInput,
    outDir,
    baseFont,
    buildDir,
    deps,
    uvRunner,
    classification: explicitClassification,
    ws2OpcodeTable: explicitOpcodeTable,
    fontFile = HOOK_DEFAULTS.fontFile,
    fontFamily = HOOK_DEFAULTS.fontFamily,
    dllName = "winmm.dll",
    enableExternalArcOverride = true,
    enableLegacyRuntimeFixes,
    enablePathBridge,
    uiTranslations: explicitUiTranslations,
    windowTitle: explicitWindowTitle,
    extraCFlags = [],
    autoNormalize = true,
    autoFixQuotes = false,
    verify = true,
  } = options ?? {};

  if (!deps || typeof deps !== "object") {
    throw new TypeError("writebackAdvhdPackage 必须传入 generic-package 原语集合 deps");
  }
  for (const fnName of [
    "createSjisTunnel",
    "calibrateTtfFont",
    "verifyCalibratedTtf",
    "buildProxyScaffold",
    "parsePeExports",
  ]) {
    if (typeof deps[fnName] !== "function") {
      throw new TypeError(`writebackAdvhdPackage deps 缺少函数 ${fnName}`);
    }
  }
  if (!Array.isArray(deps.ZIG_CC_X86_BASE_ARGS)) {
    throw new TypeError("writebackAdvhdPackage deps 缺少 ZIG_CC_X86_BASE_ARGS");
  }
  if (typeof uvRunner !== "function") {
    throw new TypeError(
      "writebackAdvhdPackage 必须传入 uvRunner（例如 (args) => uv.run(args)）以编译 32 位代理 DLL",
    );
  }

  for (const [key, val] of [
    ["rawDir", rawDir],
    ["outDir", outDir],
    ["buildDir", buildDir],
  ]) {
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new TypeError(`writebackAdvhdPackage 必须传入非空目录路径 ${key}`);
    }
  }
  const rawItems =
    typeof itemsInput === "string" ? JSON.parse(readFileSync(itemsInput, "utf8")) : itemsInput;
  if (!Array.isArray(rawItems))
    throw new TypeError("writebackAdvhdPackage items 必须为数组或 JSON 路径");
  const baseFontBuf = readBufferInput(baseFont, "LGBaseFont 源字体");
  mkdirSync(outDir, { recursive: true });
  mkdirSync(buildDir, { recursive: true });

  // 1. 译后换行风格归一化与残引号审计
  let normalizedCount = 0;
  const warnings = [];
  const items = rawItems.map((it, idx) => {
    if (!autoNormalize) return it;
    const res = normalizeAdvhdTranslationItem(it, { autoFixQuotes });
    if (res.changes.length > 0) normalizedCount++;
    for (const w of res.warnings) warnings.push({ index: idx, kind: it.kind, warning: w });
    return res.item;
  });

  const isLegacyWsc =
    explicitClassification != null
      ? explicitClassification === "legacy-wsc"
      : items.some(
          (it) =>
            String(it.kind ?? "").startsWith("wsc_") || String(it.kind ?? "").startsWith("legacy_"),
        );

  let ws2OpcodeTable = explicitOpcodeTable ?? null;
  if (!isLegacyWsc && !ws2OpcodeTable) {
    const tablePath = path.join(rawDir, "ws2_opcode_table.json");
    ws2OpcodeTable = existsSync(tablePath)
      ? JSON.parse(readFileSync(tablePath, "utf8"))
      : DEFAULT_WS2_OPCODE_TABLE;
  }

  // 2. 分流聚合各写回目标，并同步汇总所需字形字符集
  const scenarioEditsByArc = new Map(); // arcName -> Map<fileName, edit[]>
  const luaEditsByFile = new Map(); // luaFile -> Map<constIndex, { encoding, text }>
  const iniEditsByFile = new Map(); // iniFile -> edit[]
  const requiredCharSet = new Set();
  const collectChars = (s) => {
    if (typeof s !== "string") return;
    for (const ch of s) requiredCharSet.add(ch);
  };

  let windowTitle = typeof explicitWindowTitle === "string" ? explicitWindowTitle : "";
  const uiExact = [...(explicitUiTranslations?.exact ?? [])];
  const uiFragments = [...(explicitUiTranslations?.fragments ?? [])];

  const pushScenarioEdit = (arcName, fileName, edit) => {
    let byFile = scenarioEditsByArc.get(arcName);
    if (!byFile) {
      byFile = new Map();
      scenarioEditsByArc.set(arcName, byFile);
    }
    let list = byFile.get(fileName);
    if (!list) {
      list = [];
      byFile.set(fileName, list);
    }
    list.push(edit);
  };

  for (const it of items) {
    collectChars(it.message);
    if (it.name) collectChars(it.name);

    if (String(it.kind ?? "").startsWith("wsc_") || String(it.kind ?? "").startsWith("ws2_")) {
      pushScenarioEdit(it.arc, it.file, it);
    } else if (String(it.kind ?? "").startsWith("lua_")) {
      let byConst = luaEditsByFile.get(it.luaFile);
      if (!byConst) {
        byConst = new Map();
        luaEditsByFile.set(it.luaFile, byConst);
      }
      const text =
        it.kind === "lua_sample_name"
          ? joinSpeakerPrefix(it.namePrefix ?? "", it.message)
          : it.message;
      byConst.set(it.constIndex, { encoding: it.encoding ?? "tunnel", text });
    } else if (it.kind === "legacy_window_title") {
      if (!explicitWindowTitle && isLegacyWsc) windowTitle = it.message;
    } else if (it.kind === "legacy_ui_exact") {
      uiExact.push({ src: it.origText, dst: it.message });
    } else if (it.kind === "legacy_ui_fragment") {
      uiFragments.push({ src: it.origText, dst: it.message });
    } else if (it.kind === "ini_value") {
      let list = iniEditsByFile.get(it.file);
      if (!list) {
        list = [];
        iniEditsByFile.set(it.file, list);
      }
      list.push({ lineIndex: it.lineIndex, key: it.key, value: it.message });
    }
  }

  // 补充收集显式覆盖的窗口标题与外部 UI 翻译目标字符，确保校准字体 `cmap` 0 缺字校验无遗漏
  collectChars(windowTitle);
  for (const pair of uiExact) collectChars(pair?.dst);
  for (const pair of uiFragments) collectChars(pair?.dst);

  // 3. 构建共享 SJIS 隧道并写回剧情 `.arc`、`Script.arc` 与 Unicode `.INI`
  const tunnel = deps.createSjisTunnel();
  const outputs = { scenarioArcs: [], scriptArc: null, iniFiles: [], font: null, dll: null };
  const scenarioPlan = []; // 保留校验计划 `{ arcName, origArcPath, outArcPath, expectedFiles, expectedOpOffsetsByFile }`

  for (const [arcName, byFile] of scenarioEditsByArc.entries()) {
    const origArcPath = path.join(rawDir, arcName);
    const origArc = readArc(origArcPath, { withData: true });
    const expectedOpOffsetsByFile = new Map();
    const outEntries = origArc.entries.map((e) => {
      const edits = byFile.get(e.name);
      if (!edits || edits.length === 0) return { name: e.name, data: e.data };
      const opOffsets = [];
      for (const ed of edits) {
        if (Number.isInteger(ed.opOffset)) opOffsets.push(ed.opOffset);
        if (Number.isInteger(ed.msgOpOffset)) opOffsets.push(ed.msgOpOffset);
        if (Number.isInteger(ed.speakerOpOffset)) opOffsets.push(ed.speakerOpOffset);
      }
      expectedOpOffsetsByFile.set(e.name, [...new Set(opOffsets)]);
      const patched = isLegacyWsc
        ? patchWsc(e.data, edits, { encode: tunnel.encode })
        : patchWs2(e.data, edits, { opcodeTable: ws2OpcodeTable, encode: tunnel.encode });
      return { name: e.name, data: patched };
    });
    const outArcBuf = isLegacyWsc ? writeArcV1(outEntries) : writeArcV2(outEntries);
    const outArcPath = path.join(outDir, arcName);
    writeFileSync(outArcPath, outArcBuf);
    outputs.scenarioArcs.push(outArcPath);
    scenarioPlan.push({
      arcName,
      origArcPath,
      outArcPath,
      expectedFiles: [...byFile.keys()],
      expectedOpOffsetsByFile,
    });
  }

  let scriptPlan = null;
  if (luaEditsByFile.size > 0) {
    const origScriptPath = path.join(rawDir, "Script.arc");
    const origScriptArc = readArc(origScriptPath, { withData: true });
    const expectedConstByFile = new Map();
    const outEntries = origScriptArc.entries.map((e) => {
      const byConst = luaEditsByFile.get(e.name);
      if (!byConst || byConst.size === 0) return { name: e.name, data: e.data };
      const repMap = new Map();
      for (const [constIndex, spec] of byConst.entries()) {
        const bytes =
          spec.encoding === "utf8" ? Buffer.from(spec.text, "utf8") : tunnel.encode(spec.text);
        repMap.set(constIndex, bytes);
      }
      expectedConstByFile.set(e.name, [...repMap.keys()]);
      return { name: e.name, data: patchLuaStrings(e.data, repMap) };
    });
    const outScriptPath = path.join(outDir, "Script.arc");
    writeFileSync(outScriptPath, writeArcV2(outEntries));
    outputs.scriptArc = outScriptPath;
    scriptPlan = {
      origScriptPath,
      outScriptPath,
      expectedFiles: [...luaEditsByFile.keys()],
      expectedConstByFile,
    };
  }

  const iniPlans = [];
  for (const [iniFile, edits] of iniEditsByFile.entries()) {
    const origIniPath = path.join(rawDir, iniFile);
    const outIniPath = path.join(outDir, iniFile);
    writeFileSync(outIniPath, patchWillPlusIni(origIniPath, edits));
    outputs.iniFiles.push(outIniPath);
    iniPlans.push({
      iniFile,
      origIniPath,
      outIniPath,
      expectedKeys: [...new Set(edits.map((e) => e.key))],
    });
  }

  // 4. 生成校准字体 `LGBaseFont-AH.ttf`
  const outFontPath = path.join(outDir, fontFile);
  const calibratedFontBuf = deps.calibrateTtfFont(baseFontBuf, { familyName: fontFamily });
  writeFileSync(outFontPath, calibratedFontBuf);
  outputs.font = outFontPath;

  // 5. 生成并编译 32 位代理 `winmm.dll`
  const scaffold = deps.buildProxyScaffold({ dllName, enableTunnel: true });
  const normUi = normalizeUiTranslations({ exact: uiExact, fragments: uiFragments });
  const uiTranslations = normUi.enabled
    ? { exact: normUi.exact, fragments: normUi.fragments }
    : null;
  const hooksC = buildAdvhdHooksC({
    fontFile,
    fontFamily,
    windowTitle,
    isLegacyWsc,
    enableExternalArcOverride,
    enableLegacyRuntimeFixes,
    enablePathBridge,
    uiTranslations,
  });
  const defPath = path.join(buildDir, "proxy.def");
  const fwdPath = path.join(buildDir, "forwarder.c");
  const hooksPath = path.join(buildDir, "hooks.c");
  writeFileSync(defPath, scaffold.def, "utf8");
  writeFileSync(fwdPath, scaffold.forwarderC, "utf8");
  writeFileSync(path.join(buildDir, "lg_proxy_core.h"), scaffold.coreH, "utf8");
  writeFileSync(path.join(buildDir, "lg_tunnel_table.h"), tunnel.exportTunnelCHeader(), "utf8");
  writeFileSync(hooksPath, hooksC, "utf8");

  const outDllPath = path.join(outDir, dllName);
  const zigArgs = [
    ...deps.ZIG_CC_X86_BASE_ARGS,
    ...extraCFlags,
    "-I",
    buildDir,
    fwdPath,
    hooksPath,
    defPath,
    "-o",
    outDllPath,
    "-lgdi32",
    "-luser32",
    "-lkernel32",
  ];
  await uvRunner(zigArgs);
  outputs.dll = outDllPath;

  // 6. 5 项落盘只读门禁验证（外加可选 Unicode `.INI` 校验）
  const verification = {
    scenarioArcs: [],
    scriptArc: null,
    iniFiles: [],
    font: null,
    dll: null,
  };

  if (verify) {
    for (const plan of scenarioPlan) {
      const arcVerify = isLegacyWsc
        ? verifyArcV1(plan.outArcPath, plan.origArcPath, {
            expectedChangedFiles: plan.expectedFiles,
          })
        : verifyArcV2(plan.outArcPath, plan.origArcPath, {
            expectedChangedFiles: plan.expectedFiles,
          });
      const origArc = readArc(plan.origArcPath, { withData: true });
      const outArc = readArc(plan.outArcPath, { withData: true });
      const origMap = new Map(origArc.entries.map((e) => [e.name, e.data]));
      const outMap = new Map(outArc.entries.map((e) => [e.name, e.data]));
      let verifiedScripts = 0;
      let totalJumps = 0;
      for (const [fileName, expectedOpOffsets] of plan.expectedOpOffsetsByFile.entries()) {
        const res = isLegacyWsc
          ? verifyWsc(outMap.get(fileName), origMap.get(fileName), { expectedOpOffsets })
          : verifyWs2(outMap.get(fileName), origMap.get(fileName), {
              opcodeTable: ws2OpcodeTable,
              expectedOpOffsets,
            });
        verifiedScripts++;
        totalJumps += res.jumpCount;
      }
      verification.scenarioArcs.push({
        arc: plan.arcName,
        ...arcVerify,
        verifiedScripts,
        totalJumps,
      });
    }

    if (scriptPlan) {
      const arcVerify = verifyArcV2(scriptPlan.outScriptPath, scriptPlan.origScriptPath, {
        expectedChangedFiles: scriptPlan.expectedFiles,
      });
      const origArc = readArc(scriptPlan.origScriptPath, { withData: true });
      const outArc = readArc(scriptPlan.outScriptPath, { withData: true });
      const origMap = new Map(origArc.entries.map((e) => [e.name, e.data]));
      const outMap = new Map(outArc.entries.map((e) => [e.name, e.data]));
      const verifiedLuas = [];
      for (const [luaFile, expectedConstIndices] of scriptPlan.expectedConstByFile.entries()) {
        const res = verifyLuaStrings(outMap.get(luaFile), origMap.get(luaFile), {
          expectedConstIndices,
        });
        verifiedLuas.push({ luaFile, ...res });
      }
      verification.scriptArc = { ...arcVerify, verifiedLuas };
    }

    for (const plan of iniPlans) {
      verification.iniFiles.push({
        file: plan.iniFile,
        ...verifyWillPlusIni(plan.outIniPath, plan.origIniPath, {
          expectedKeys: plan.expectedKeys,
        }),
      });
    }

    verification.font = deps.verifyCalibratedTtf(outFontPath, {
      familyName: fontFamily,
      requiredChars: [...requiredCharSet],
    });

    const dllExports = deps.parsePeExports(outDllPath);
    if (dllExports.entries.length !== scaffold.exportCount) {
      throw new Error(
        `代理 DLL 导出数不匹配: 期望 ${scaffold.exportCount}，实际 ${dllExports.entries.length}`,
      );
    }
    const strayLibs = readdirSync(outDir).filter((n) => n.toLowerCase().endsWith(".lib"));
    if (strayLibs.length > 0) {
      throw new Error(`输出目录存在多余导入库副产物: ${strayLibs.join(", ")}`);
    }
    verification.dll = {
      dllName,
      exportCount: dllExports.entries.length,
      tunnelEntryCount: tunnel.entries().length,
      hasUiTranslations: Boolean(uiTranslations),
    };
  }

  return {
    classification: isLegacyWsc ? "legacy-wsc" : "modern-ws2",
    outputs,
    tunnelEntryCount: tunnel.entries().length,
    normalizedCount,
    warnings,
    verification,
  };
}
