/**
 * ANIM / CROWD 底层确定性原语（完全自包含、零外部依赖，既可直接导入调查，也可随 `.generic` 分发）。
 *
 * 覆盖能力：
 * 1. `0x00000001`（大端）+ 16 字节滚动 XOR 容器加解密（`*_sce.dat` / `*_define.dat` / `cg/*.gax`）；
 * 2. `*_sce.dat` 跨代脚本读写与独立只读校验（0-based 字符串池，条目同时提供 `bytes` 与解码后的 `text`）；
 * 3. `*_define.dat` 跨代定义流扫描、精确字节区间补丁与独立只读校验；
 * 4. 32 位 PE 识别与主窗标题提取（外置脚本版 `.rdata` 完整标题 + 虚拟封装版 `.rsrc` 产品名兜底）；
 * 5. 32 位 `winmm.dll` 正式运行时 `hooks.c`（含 `lfWidth=0`、`EnumFontFamiliesA` 防崩溃、主窗标题汉化与可选 `lg_patch/` 重定向）
 *    及单文件虚拟封装双通道隔离导出 `hooks.c` 确定性生成；
 * 6. 轻量外围识别与贴图辅助（`readAnimPck` 只读头索引、`isAnimEog` 只读魔数、`unpackGax` / `packGax`）。
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";

const DECODER_CP932_FATAL = new TextDecoder("shift_jis", { fatal: true }); // 严格 CP932 解码器（非法字节抛错）
const DECODER_CP932_LOOSE = new TextDecoder("shift_jis"); // 宽松 CP932 解码器（含不可解码字节时回退）

const ANIM_ENC = Object.freeze({
  magic: Buffer.from([0x00, 0x00, 0x00, 0x01]), // 4B 大端 0x00000001 加密容器头
  headerSize: 20, // 4B 魔数 + 16B 初始滚动 XOR 密钥
  keyOffset: 4, // 初始密钥在容器头中的起始偏移
  keySize: 16, // 滚动 XOR 密钥周期长度
  defaultKey: Buffer.from([
    0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, 0xde, 0xf0, 0x0f, 0xed, 0xcb, 0xa9, 0x87, 0x65, 0x43, 0x21,
  ]), // `packGax` 未传原图 20B 头时的默认密钥
});

const SCE = Object.freeze({
  headerSize: 8, // body[0..4] labelOff + body[4..8] textOff
  defaultMaxStringBytes: 960, // 早代加载栈缓冲约 1,004 B（0x3ec），保守留足余量
  defaultMaxStringCount: 70000, // 早代数组上限 0x11170（后期扩至 0x13880）
});

const DEFINE = Object.freeze({
  tagDict: 4, // 词典/角色档案：u32 id + title\0 + body\0
  tagRecall: 8, // 回想说明：u32 id [+ u32 subId] + desc\0
  tagFlowchart: 18, // 0x12 流程图说明：u32 id + desc\0
  tagDefaultNameTags: new Set([0x20, 0x21]), // 后期版本主角/称呼默认名：u32 tag + name\0
  excludedFontNames: new Set([
    "ＭＳ ゴシック",
    "ＭＳ Ｐゴシック",
    "ＭＳ 明朝",
    "ＭＳ Ｐ明朝",
    "メイリオ",
    "游ゴシック",
    "游明朝",
  ]), // 默认系统字体族名，写回由代理映射，严禁提取翻译
  maxRecordId: 0x10000, // 合理记录编号上界，过滤结构体二进制巧合
  minAsciiTitleLen: 2, // 词典纯 ASCII 标题最小长度（防误抓单字节噪音）
  maxAsciiTitleLen: 64, // 词典纯 ASCII 标题最大长度
});

const PCK = Object.freeze({
  countSize: 4, // PCK 头部 u32 条目计数字节数
  entrySize: 12, // u32 reserved0(0) + u32 offset + u32 size
  maxCount: 500000, // 单包条目数合理上界
});

const EOG = Object.freeze({
  magic: Buffer.from("CRM\0", "ascii"), // ANIM 音频包装 4B 魔数
  oggMagic: Buffer.from("OggS", "ascii"), // 载荷起始 Ogg 容器魔数
  headerSize: 8, // 4B "CRM\0" + 4B uint32 LE 声明长度
  probeBytes: 12, // 判定 EOG 所需读取的最小前缀字节数
});

const PNG = Object.freeze({
  magic: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // 标准 8B PNG 文件签名
});

const PE32 = Object.freeze({
  dosMagic: 0x5a4d, // "MZ"
  ntMagic: 0x00004550, // "PE\0\0"
  optMagic32: 0x010b, // PE32 OptionalHeader 魔数
  sectionHeaderSize: 40, // IMAGE_SECTION_HEADER 结构体字节数
  importDirOffsetInOpt: 96 + 8, // DataDirectory[1] Import Table 在 PE32 OptionalHeader 中的偏移
  maxImportDlls: 128, // 防止损坏 PE 导致导入表无限遍历的保护上限
  entropySampleBytes: 256 * 1024, // 节熵计算最大采样字节数（兼顾速度与精度）
  enigmaEntropyThreshold: 7.8, // Enigma 压缩/加密区段实测熵 7.91~8.00
  // 外置版 `.rdata` 中主窗口标题前的稳定锚点（CP932 "メモリ確保に失敗しました"）
  titleAnchorBytes: Buffer.from([
    0x83, 0x81, 0x83, 0x82, 0x83, 0x8a, 0x8a, 0x6d, 0x95, 0xdb, 0x82, 0xc9, 0x8e, 0xb8, 0x94, 0x73,
    0x82, 0xb5, 0x82, 0xdc, 0x82, 0xb5, 0x82, 0xbd,
  ]),
  productNameKeyUtf16: Buffer.from("ProductName\0", "utf16le"), // PE `.rsrc` 版本资源中的产品名键
  ignoredWavePrefixes: new Set(["g4"]), // 引擎内部调试遗留字符串 `g4_wave.pck`
});

const HOOK_DEFAULTS = Object.freeze({
  fontFile: "LGBaseFont-AN.ttf", // 主程序同级私有校准字体默认文件名
  fontFamily: "LGBaseFontAN", // 校准字体默认独立族名（须与 calibrateTtfFont 一致）
});

// 正式代理与虚拟封装导出代理共用的 C 路径后缀/基名辅助函数片段（各自编进独立 DLL）。
const C_PATH_HELPERS = [
  "static int lg_anim_ends_with_ci(const char *s, const char *suf) {",
  "  size_t ls = strlen(s), lf = strlen(suf);",
  "  return ls >= lf && lg_stricmp_ascii(s + ls - lf, suf) == 0;",
  "}",
  "",
  "static const char *lg_anim_basename_a(const char *p) {",
  "  const char *s1 = strrchr(p, '\\\\');",
  "  const char *s2 = strrchr(p, '/');",
  "  const char *b = s1 > s2 ? s1 : s2;",
  "  return b ? b + 1 : p;",
  "}",
];

// ---------------- 内部通用辅助 ----------------

/** 将 Buffer 或 Uint8Array 归一化为 Buffer，拦截非法输入类型。 */
function toBuffer(input, label = "输入") {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} 必须为 Buffer 或 Uint8Array`);
}

/** 统一支持文件路径字符串与 Buffer/Uint8Array 输入。 */
function readBufferInput(input, label = "输入") {
  if (typeof input === "string") return readFileSync(input);
  return toBuffer(input, label);
}

/** 检测字节缓冲区是否包含任意非 ASCII 字节（`>= 0x80`）。 */
function hasNonAsciiByte(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) return true;
  }
  return false;
}

/** 将 `*_sce.dat` 原始字节解码为字符串（纯 ASCII 直出，非 ASCII 优先严格 CP932 回退宽松解码）。 */
function decodeSceText(bytes, hasNonAscii) {
  if (!hasNonAscii) return bytes.toString("ascii");
  try {
    return DECODER_CP932_FATAL.decode(bytes);
  } catch {
    return DECODER_CP932_LOOSE.decode(bytes);
  }
}

/** 严格 CP932 文本校验：只放行可打印 ASCII 与标准全角双字节（拒绝半角片假名 0xA0..0xDF 与私用区 0xF0..0xFF 结构体噪音）。 */
function tryDecodeCleanCp932(bytes) {
  if (bytes.length === 0) return null;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b < 0x20 || b === 0x7f) return null;
    if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xef)) {
      if (i + 1 >= bytes.length) return null;
      const lo = bytes[i + 1];
      if (lo < 0x40 || lo === 0x7f || lo > 0xfc) return null;
      i++;
    } else if (b >= 0x80) {
      return null; // 排除 0x80、0xA0..0xDF 半角片假名与 0xF0..0xFF 非标准区噪音
    }
  }
  try {
    const text = DECODER_CP932_FATAL.decode(bytes);
    if (text.includes("\uFFFD")) return null;
    return text;
  } catch {
    return null;
  }
}

/** 判断解码后文本是否包含日文假名、汉字或常见全角括弧标点。 */
function isLikelyJapaneseText(text) {
  return /[\u3040-\u30ff\u4e00-\u9fff【】「」『』（）…]/.test(text);
}

/** 无结构化 tag 头兜底扫描时的二次噪声过滤：要求至少 2 个全角假名/常用标点或 ≥3 个全角中日字符。 */
function isStrongGenericJapaneseText(text) {
  const kanaOrPunct = text.match(/[\u3040-\u30ff【】「」『』、。！？…]/g);
  if (kanaOrPunct && kanaOrPunct.length >= 2) return true;
  const cjk = text.match(/[\u3040-\u30ff\u4e00-\u9fff]/g);
  return Boolean(cjk && cjk.length >= 3);
}

/** 校验字节切片长度在 `[minLen, maxLen]` 且全部为可见 ASCII（`0x20..0x7E`）。 */
function isPrintableAscii(bytes, minLen = 1, maxLen = Infinity) {
  if (bytes.length < minLen || bytes.length > maxLen) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] < 0x20 || bytes[i] > 0x7e) return false;
  }
  return true;
}

/** 将 JS 字符串编码为 C `wchar_t` UTF-16 码元数组字面量，彻底免疫编码页与转义歧义。 */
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

// ---------------- 1. 0x00000001 + 16B 滚动 XOR 加密容器 ----------------

/** 每处理 16 字节后按明文前一字节推进 16 字节滚动密钥（与引擎加解密共轭）。 */
function switchRollingKey(key, plainPrevByte) {
  const t = plainPrevByte & 0xff;
  switch (t & 7) {
    case 0:
      key[0] = (key[0] + t) & 0xff;
      key[3] = (key[3] + t + 2) & 0xff;
      key[4] = (key[2] + t + 11) & 0xff;
      key[8] = (key[6] + 7) & 0xff;
      break;
    case 1:
      key[2] = (key[9] + key[10]) & 0xff;
      key[6] = (key[7] + key[15]) & 0xff;
      key[8] = (key[8] + key[1]) & 0xff;
      key[15] = (key[5] + key[3]) & 0xff;
      break;
    case 2:
      key[1] = (key[1] + key[2]) & 0xff;
      key[5] = (key[5] + key[6]) & 0xff;
      key[7] = (key[7] + key[8]) & 0xff;
      key[10] = (key[10] + key[11]) & 0xff;
      break;
    case 3:
      key[9] = (key[2] + key[1]) & 0xff;
      key[11] = (key[6] + key[5]) & 0xff;
      key[12] = (key[8] + key[7]) & 0xff;
      key[13] = (key[11] + key[10]) & 0xff;
      break;
    case 4:
      key[0] = (key[1] + 111) & 0xff;
      key[3] = (key[4] + 71) & 0xff;
      key[4] = (key[5] + 17) & 0xff;
      key[14] = (key[15] + 64) & 0xff;
      break;
    case 5:
      key[2] = (key[2] + key[10]) & 0xff;
      key[4] = (key[5] + key[12]) & 0xff;
      key[6] = (key[8] + key[14]) & 0xff;
      key[8] = (key[11] + key[0]) & 0xff;
      break;
    case 6:
      key[9] = (key[11] + key[1]) & 0xff;
      key[11] = (key[13] + key[3]) & 0xff;
      key[13] = (key[15] + key[5]) & 0xff;
      key[15] = (key[9] + key[7]) & 0xff;
      key[1] = (key[9] + key[5]) & 0xff;
      key[2] = (key[10] + key[6]) & 0xff;
      key[3] = (key[11] + key[7]) & 0xff;
      key[4] = (key[12] + key[8]) & 0xff;
      break;
    case 7:
      key[1] = (key[9] + key[5]) & 0xff;
      key[2] = (key[10] + key[6]) & 0xff;
      key[3] = (key[11] + key[7]) & 0xff;
      key[4] = (key[12] + key[8]) & 0xff;
      break;
  }
}

/** 检测缓冲区是否带有 ANIM `0x00000001`（大端）+ 16B 密钥加密头。 */
export function isAnimEncrypted(input) {
  if (!(input instanceof Uint8Array) || input.length < ANIM_ENC.headerSize) return false;
  return input[0] === 0x00 && input[1] === 0x00 && input[2] === 0x00 && input[3] === 0x01;
}

/** 解密 ANIM 加密容器（返回保留前 20B 头部的新 Buffer，不修改输入）。 */
export function decryptAnim(input) {
  const src = toBuffer(input, "ANIM 密文");
  if (!isAnimEncrypted(src)) {
    throw new Error("输入不是合法的 ANIM 加密容器（缺少 0x00000001 头或长度不足 20 字节）");
  }
  const out = Buffer.from(src);
  const key = Uint8Array.from(out.subarray(ANIM_ENC.keyOffset, ANIM_ENC.headerSize));
  let v = 0;
  for (let i = ANIM_ENC.headerSize; i < out.length; i++) {
    out[i] ^= key[v];
    v++;
    if (v === ANIM_ENC.keySize) {
      v = 0;
      switchRollingKey(key, out[i - 1]); // 以解密后的明文前一字节滚动密钥
    }
  }
  return out;
}

/** 加密带 20B 头部的 ANIM 明文容器（返回新 Buffer，与 `decryptAnim` 逐字节互逆）。 */
export function encryptAnim(plainInput) {
  const plain = toBuffer(plainInput, "ANIM 明文");
  if (!isAnimEncrypted(plain)) {
    throw new Error("明文缓冲区必须保留 20 字节 ANIM 头部（0x00000001 + 16B 密钥）");
  }
  const out = Buffer.from(plain);
  const key = Uint8Array.from(plain.subarray(ANIM_ENC.keyOffset, ANIM_ENC.headerSize));
  let v = 0;
  for (let i = ANIM_ENC.headerSize; i < plain.length; i++) {
    out[i] = plain[i] ^ key[v];
    v++;
    if (v === ANIM_ENC.keySize) {
      v = 0;
      switchRollingKey(key, plain[i - 1]); // 同样以原始明文前一字节滚动密钥
    }
  }
  return out;
}

// ---------------- 2. `*_sce.dat` 脚本读写与校验 ----------------

/**
 * 解析加密的 `*_sce.dat` 脚本（支持文件路径或 Buffer）。
 * 解密载荷布局：`u32 labelOff` + `u32 textOff` + 字节码区 + 标签区 + `\0` 分隔顺序字符串池 + `\0` 终止哨兵。
 * 每条 `strings[i]` 返回 `{ index, start, end, bytes, text, hasNonAscii }`。
 */
export function readSce(input) {
  const plain = decryptAnim(readBufferInput(input, "*_sce.dat"));
  const header20 = Buffer.from(plain.subarray(0, ANIM_ENC.headerSize));
  const body = plain.subarray(ANIM_ENC.headerSize);
  if (body.length < SCE.headerSize + 1) {
    throw new Error(`*_sce.dat 解密体过短: ${body.length} B`);
  }
  const labelOff = body.readUInt32LE(0);
  const textOff = body.readUInt32LE(4);
  if (labelOff < SCE.headerSize || textOff < labelOff || textOff >= body.length) {
    throw new Error(
      `*_sce.dat 头部偏移非法: labelOff=0x${labelOff.toString(16)}, textOff=0x${textOff.toString(16)}, bodyLen=0x${body.length.toString(16)}`,
    );
  }
  const headBytes = Buffer.from(body.subarray(0, textOff));
  const textSec = body.subarray(textOff);
  const strings = [];
  let pos = 0;
  let hasEmptySentinel = false;
  while (pos < textSec.length) {
    const z = textSec.indexOf(0, pos);
    if (z === -1) {
      throw new Error(
        `*_sce.dat 字符串池末尾缺少 NUL 终止符 (offset=0x${(textOff + pos).toString(16)})`,
      );
    }
    if (z === pos) {
      hasEmptySentinel = true; // 引擎加载循环遇首个空串即终止
      break;
    }
    const bytes = Buffer.from(textSec.subarray(pos, z));
    const nonAscii = hasNonAsciiByte(bytes);
    strings.push({
      index: strings.length,
      start: pos,
      end: z,
      bytes,
      text: decodeSceText(bytes, nonAscii),
      hasNonAscii: nonAscii,
    });
    pos = z + 1;
  }
  const trailingBytes = Buffer.from(textSec.subarray(pos));
  return { header20, labelOff, textOff, headBytes, strings, hasEmptySentinel, trailingBytes };
}

/** 归一化 `writeSce` 的替换集合为 `Map<index, Buffer>`，拦截重复索引、空串、内嵌 NUL 与超长字节。 */
function normalizeSceReplacements(replacements, stringCount, maxStringBytes) {
  const map = new Map();
  const entries =
    replacements instanceof Map
      ? [...replacements.entries()]
      : Array.isArray(replacements)
        ? replacements.map((item) => [item.index, item.bytes])
        : [];
  for (const [index, rawBytes] of entries) {
    if (!Number.isInteger(index) || index < 0 || index >= stringCount) {
      throw new RangeError(`*_sce.dat 字符串索引越界: ${index} (总条数 ${stringCount})`);
    }
    if (map.has(index)) throw new Error(`*_sce.dat 存在重复替换索引: ${index}`);
    const bytes = toBuffer(rawBytes, `sce[${index}] 替换字节`);
    if (bytes.length === 0) {
      throw new Error(`*_sce.dat 严禁将非空条目写为空串（引擎会截断后续全部文本）: index=${index}`);
    }
    if (bytes.includes(0x00)) {
      throw new Error(`*_sce.dat 条目严禁包含 0x00 字节: index=${index}`);
    }
    if (bytes.length > maxStringBytes) {
      throw new Error(
        `*_sce.dat 单串超出安全缓冲上限 (${maxStringBytes} B): index=${index}, len=${bytes.length}`,
      );
    }
    map.set(index, bytes);
  }
  return map;
}

/**
 * 按 0-based 字符串索引重建 `*_sce.dat` 并重新加密。
 * 保持 20B 加密头、`labelOff`、`textOff`、字节码/标签区与末尾 `\0` 哨兵逐字节不变。
 */
export function writeSce(origInput, replacements = [], options = {}) {
  const maxStringBytes = options.maxStringBytes ?? SCE.defaultMaxStringBytes;
  const maxStringCount = options.maxStringCount ?? SCE.defaultMaxStringCount;
  const parsed = readSce(origInput);
  if (parsed.strings.length > maxStringCount) {
    throw new Error(`*_sce.dat 字符串数 ${parsed.strings.length} 超出上限 ${maxStringCount}`);
  }
  const repMap = normalizeSceReplacements(replacements, parsed.strings.length, maxStringBytes);
  const parts = [parsed.header20, parsed.headBytes];
  const nul = Buffer.of(0x00);
  for (const st of parsed.strings) {
    parts.push(repMap.get(st.index) ?? st.bytes, nul);
  }
  parts.push(parsed.trailingBytes);
  return encryptAnim(Buffer.concat(parts));
}

/** 独立只读校验落盘 `*_sce.dat`：断言头/字节码/标签/哨兵/条数与未声明索引逐字节零污染。 */
export function verifySce(outInput, origInput, options = {}) {
  const maxStringBytes = options.maxStringBytes ?? SCE.defaultMaxStringBytes;
  const expectedSet = options.expectedChangedIndices
    ? new Set(options.expectedChangedIndices)
    : null;
  const orig = readSce(origInput);
  const out = readSce(outInput);
  if (!out.header20.equals(orig.header20)) throw new Error("*_sce.dat 20B 加密头发生变化");
  if (out.labelOff !== orig.labelOff || out.textOff !== orig.textOff) {
    throw new Error("*_sce.dat labelOff/textOff 与原稿不一致");
  }
  if (!out.headBytes.equals(orig.headBytes)) {
    throw new Error("*_sce.dat 字节码或标签区出现非预期改动");
  }
  if (!out.trailingBytes.equals(orig.trailingBytes)) {
    throw new Error("*_sce.dat 尾部哨兵与原稿不一致");
  }
  if (out.strings.length !== orig.strings.length) {
    throw new Error(
      `*_sce.dat 字符串总条数不匹配: 期望 ${orig.strings.length}，实际 ${out.strings.length}`,
    );
  }
  const changedIndices = [];
  let maxBytes = 0;
  for (let i = 0; i < out.strings.length; i++) {
    const a = orig.strings[i].bytes;
    const b = out.strings[i].bytes;
    if (b.length === 0 || b.length > maxStringBytes) {
      throw new Error(`*_sce.dat 落盘条目标长违规: index=${i}, len=${b.length}`);
    }
    if (b.length > maxBytes) maxBytes = b.length;
    if (!a.equals(b)) {
      if (expectedSet && !expectedSet.has(i)) {
        throw new Error(`*_sce.dat 未声明条目被改动: index=${i}`);
      }
      changedIndices.push(i);
    }
  }
  return { stringCount: out.strings.length, changedIndices, maxBytes };
}

// ---------------- 3. `*_define.dat` 跨代定义流扫描、补丁与校验 ----------------

/** 向上回溯前一个 `\0` 分隔片段，用于补抓 `tag 4` 词典中的纯 ASCII 标题（如 `Yes Set` / `NLP`）。 */
function findPrevNullSegment(body, start) {
  if (start < 2 || body[start - 1] !== 0x00) return null;
  let prevStart = start - 1;
  while (prevStart > 0 && body[prevStart - 1] !== 0x00) prevStart--;
  if (prevStart === start - 1) return null;
  return { start: prevStart, end: start - 1, bytes: body.subarray(prevStart, start - 1) };
}

/** 读取紧邻字符串前的 `[u32 tag, u32 id]`、扩展回想 `[u32 8, u32 id, u32 subId]` 或后期默认名 `[u32 0x20|0x21]` 头。 */
function detectDefineRecordHeader(body, start) {
  if (start >= 8) {
    const tag = body.readUInt32LE(start - 8);
    const id = body.readUInt32LE(start - 4);
    if (id < DEFINE.maxRecordId) {
      if (tag === DEFINE.tagDict) return { kind: "dict_title", tag, recordId: id };
      if (tag === DEFINE.tagRecall) return { kind: "recall", tag, recordId: id };
      if (tag === DEFINE.tagFlowchart) return { kind: "flowchart", tag, recordId: id };
    }
  }
  if (start >= 12) {
    const tag = body.readUInt32LE(start - 12);
    const id = body.readUInt32LE(start - 8);
    const subId = body.readUInt32LE(start - 4);
    if (tag === DEFINE.tagRecall && id < DEFINE.maxRecordId && subId < DEFINE.maxRecordId) {
      return { kind: "recall", tag, recordId: id, subId };
    }
  }
  if (start >= 4) {
    const tag = body.readUInt32LE(start - 4);
    if (DEFINE.tagDefaultNameTags.has(tag)) {
      return { kind: "default_name", tag };
    }
  }
  return null;
}

/**
 * 扫描加密 `*_define.dat` 中的可读文本串（支持文件路径或 Buffer）。
 * 抗跨代 `tag` 偏移：严格按 CP932 过滤定长二进制噪音，标注 `dict_title`/`dict_body`/`recall`/`flowchart`/`default_name`/`generic`，
 * 并补抓 `tag 4` 词典的纯 ASCII 标题（如 `Yes Set`/`NLP`），自动排除默认系统字体族名。
 */
export function scanDefineStrings(input) {
  const plain = decryptAnim(readBufferInput(input, "*_define.dat"));
  const header20 = Buffer.from(plain.subarray(0, ANIM_ENC.headerSize));
  const body = plain.subarray(ANIM_ENC.headerSize);
  const results = [];
  const addedStarts = new Set();

  let pos = 0;
  while (pos < body.length) {
    const z = body.indexOf(0, pos);
    if (z === -1) break;
    const len = z - pos;
    if (len >= 2) {
      const seg = body.subarray(pos, z);
      const text = hasNonAsciiByte(seg) ? tryDecodeCleanCp932(seg) : null;
      if (text && !DEFINE.excludedFontNames.has(text) && isLikelyJapaneseText(text)) {
        const hdr = detectDefineRecordHeader(body, pos);
        if (hdr) {
          if (!addedStarts.has(pos)) {
            addedStarts.add(pos);
            results.push({ start: pos, end: z, bytes: Buffer.from(seg), text, ...hdr });
          }
        } else {
          // 检查是否为 `tag 4` 词典的第二串（紧跟在词条标题之后）
          const prev = findPrevNullSegment(body, pos);
          const prevHdr = prev ? detectDefineRecordHeader(body, prev.start) : null;
          if (prev && prevHdr?.kind === "dict_title") {
            if (
              !addedStarts.has(prev.start) &&
              isPrintableAscii(prev.bytes, DEFINE.minAsciiTitleLen, DEFINE.maxAsciiTitleLen)
            ) {
              addedStarts.add(prev.start);
              results.push({
                start: prev.start,
                end: prev.end,
                bytes: Buffer.from(prev.bytes),
                text: prev.bytes.toString("ascii"),
                ...prevHdr,
              });
            }
            if (!addedStarts.has(pos)) {
              addedStarts.add(pos);
              results.push({
                start: pos,
                end: z,
                bytes: Buffer.from(seg),
                text,
                kind: "dict_body",
                tag: DEFINE.tagDict,
                recordId: prevHdr.recordId,
              });
            }
          } else if (!addedStarts.has(pos) && len >= 4 && isStrongGenericJapaneseText(text)) {
            addedStarts.add(pos);
            results.push({ start: pos, end: z, bytes: Buffer.from(seg), text, kind: "generic" });
          }
        }
      }
    }
    pos = z + 1;
  }

  results.sort((a, b) => a.start - b.start);
  return { header20, bodyLength: body.length, strings: results };
}

/** 规范化并校验 `*_define.dat` 补丁区间（按 `start` 升序返回，强检无重叠、NUL 边界与非空）。 */
function normalizeDefineEdits(edits, body) {
  if (!Array.isArray(edits)) throw new TypeError("edits 必须为数组");
  const normalized = edits.map((e, i) => {
    const start = e.start;
    const end = e.end;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end >= body.length
    ) {
      throw new RangeError(
        `*_define.dat 补丁区间越界 [${i}]: [${start}, ${end}) / bodyLen=${body.length}`,
      );
    }
    if (body[end] !== 0x00) {
      throw new Error(`*_define.dat 补丁终点不是 NUL 字节 [${i}]: offset=0x${end.toString(16)}`);
    }
    const bytes = toBuffer(e.bytes, `define edit[${i}].bytes`);
    if (bytes.length === 0 || bytes.includes(0x00)) {
      throw new Error(`*_define.dat 补丁字节严禁为空或包含 0x00 [${i}]`);
    }
    return { start, end, bytes };
  });
  normalized.sort((a, b) => a.start - b.start);
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i].start <= normalized[i - 1].end) {
      throw new Error(
        `*_define.dat 补丁区间重叠: [${normalized[i - 1].start}, ${normalized[i - 1].end}) 与 [${normalized[i].start}, ${normalized[i].end})`,
      );
    }
  }
  return normalized;
}

/** 按解密体精确字节区间 `[start, end)` 原地替换 `*_define.dat` 中的 `\0` 串并重新加密。 */
export function patchDefine(origInput, edits = []) {
  const plain = decryptAnim(readBufferInput(origInput, "*_define.dat"));
  const header20 = plain.subarray(0, ANIM_ENC.headerSize);
  const body = plain.subarray(ANIM_ENC.headerSize);
  const sorted = normalizeDefineEdits(edits, body);
  const chunks = [header20];
  let cursor = 0;
  for (const edit of sorted) {
    chunks.push(body.subarray(cursor, edit.start), edit.bytes);
    cursor = edit.end; // 保留原 body[edit.end] 的 0x00 终止符在下一未改段开头
  }
  chunks.push(body.subarray(cursor));
  return encryptAnim(Buffer.concat(chunks));
}

/** 独立只读校验落盘 `*_define.dat`：断言 20B 头、全部未改字节区间逐字节一致且目标区间精确落盘。 */
export function verifyDefine(outInput, origInput, { expectedEdits = [] } = {}) {
  const origPlain = decryptAnim(readBufferInput(origInput, "原 *_define.dat"));
  const outPlain = decryptAnim(readBufferInput(outInput, "输出 *_define.dat"));
  if (
    !outPlain.subarray(0, ANIM_ENC.headerSize).equals(origPlain.subarray(0, ANIM_ENC.headerSize))
  ) {
    throw new Error("*_define.dat 20B 加密头发生变化");
  }
  const origBody = origPlain.subarray(ANIM_ENC.headerSize);
  const outBody = outPlain.subarray(ANIM_ENC.headerSize);
  const sorted = normalizeDefineEdits(expectedEdits, origBody);

  let origCur = 0;
  let outCur = 0;
  for (const edit of sorted) {
    const unchangedLen = edit.start - origCur;
    const origSlice = origBody.subarray(origCur, edit.start);
    const outSlice = outBody.subarray(outCur, outCur + unchangedLen);
    if (!origSlice.equals(outSlice)) {
      throw new Error(
        `*_define.dat 未改动区间在 0x${origCur.toString(16)}..0x${edit.start.toString(16)} 出现意外变动`,
      );
    }
    outCur += unchangedLen;
    const actualBytes = outBody.subarray(outCur, outCur + edit.bytes.length);
    if (!actualBytes.equals(edit.bytes)) {
      throw new Error(`*_define.dat 目标区间 0x${edit.start.toString(16)} 落盘字节与预期不符`);
    }
    outCur += edit.bytes.length;
    if (outCur >= outBody.length || outBody[outCur] !== 0x00) {
      throw new Error(`*_define.dat 目标区间 0x${edit.start.toString(16)} 缺少 NUL 终止符`);
    }
    origCur = edit.end;
  }
  if (!origBody.subarray(origCur).equals(outBody.subarray(outCur))) {
    throw new Error("*_define.dat 末尾未改动区间与原稿不一致");
  }
  return {
    editCount: sorted.length,
    origBodyLength: origBody.length,
    outBodyLength: outBody.length,
  };
}

// ---------------- 4. 轻量外围识别与贴图辅助（PCK / EOG / GAX） ----------------

/** 读取文件区间或 Buffer 切片，用于 `readAnimPck` / `isAnimEog` 避免百兆媒体整包入内存。 */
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

/**
 * 严格只读解析 ANIM `PCK` 索引（`*_wave.pck` / `cg/psbpack.dat`）。
 * 直接支持文件路径或 Buffer；传入路径时仅读取索引表与文件名表，不将百兆载荷读入内存。
 */
export function readAnimPck(source) {
  return withSliceReader(source, "ANIM PCK", ({ size, read }) => {
    if (size < PCK.countSize + PCK.entrySize) {
      throw new Error(`ANIM PCK 文件过小: ${size} B`);
    }
    const count = read(0, 4).readUInt32LE(0);
    if (count === 0 || count > PCK.maxCount) {
      throw new Error(`ANIM PCK 条目数非法: ${count}`);
    }
    const tableBytes = count * PCK.entrySize;
    const namesStart = PCK.countSize + tableBytes;
    if (namesStart >= size) {
      throw new Error(`ANIM PCK 索引表越界: count=${count}, size=${size}`);
    }
    const table = read(PCK.countSize, tableBytes);
    const rawEntries = [];
    for (let i = 0; i < count; i++) {
      const base = i * PCK.entrySize;
      const reserved = table.readUInt32LE(base);
      const offset = table.readUInt32LE(base + 4);
      const entrySize = table.readUInt32LE(base + 8);
      if (reserved !== 0) {
        throw new Error(`ANIM PCK 第 ${i} 项保留字段非零: 0x${reserved.toString(16)}`);
      }
      rawEntries.push({ offset, size: entrySize });
    }
    const firstOffset = rawEntries[0].offset;
    if (firstOffset <= namesStart || firstOffset > size) {
      throw new Error(
        `ANIM PCK 名表边界非法: namesStart=0x${namesStart.toString(16)}, firstOffset=0x${firstOffset.toString(16)}`,
      );
    }
    const namesBuf = read(namesStart, firstOffset - namesStart);
    if (namesBuf[namesBuf.length - 1] !== 0x00) {
      throw new Error("ANIM PCK 文件名表未以 NUL 结束");
    }
    const entries = [];
    let namePos = 0;
    let expectedOffset = firstOffset;
    for (let i = 0; i < count; i++) {
      const z = namesBuf.indexOf(0, namePos);
      if (z === -1 || z === namePos) {
        throw new Error(`ANIM PCK 第 ${i} 项文件名为空或缺失终止符`);
      }
      const nameSlice = namesBuf.subarray(namePos, z);
      if (!isPrintableAscii(nameSlice)) {
        throw new Error(`ANIM PCK 第 ${i} 项文件名含非 ASCII 字节`);
      }
      const name = nameSlice.toString("ascii");
      namePos = z + 1;
      const { offset, size: entrySize } = rawEntries[i];
      if (offset !== expectedOffset || offset + entrySize > size) {
        throw new Error(
          `ANIM PCK 第 ${i} 项 (${name}) 偏移不连续或越界: expected=0x${expectedOffset.toString(16)}, actual=0x${offset.toString(16)}, size=${entrySize}`,
        );
      }
      expectedOffset = offset + entrySize;
      entries.push({ index: i, name, offset, size: entrySize });
    }
    if (namePos !== namesBuf.length) {
      throw new Error(`ANIM PCK 文件名表存在未消费尾字节: ${namesBuf.length - namePos} B`);
    }
    if (expectedOffset !== size) {
      throw new Error(
        `ANIM PCK 末尾载荷未对齐文件长度: expected=0x${expectedOffset.toString(16)}, size=0x${size.toString(16)}`,
      );
    }
    return { count, namesStart, dataStart: firstOffset, totalSize: size, entries };
  });
}

/** 检测文件或缓冲区是否为 ANIM `CRM\0` + `OggS` 音频（`.eog`），路径模式仅读前 12 字节。 */
export function isAnimEog(source) {
  try {
    return withSliceReader(source, "EOG", ({ size, read }) => {
      if (size < EOG.probeBytes) return false;
      const head = read(0, EOG.probeBytes);
      return (
        head.subarray(0, 4).equals(EOG.magic) &&
        head.subarray(EOG.headerSize, EOG.probeBytes).equals(EOG.oggMagic)
      );
    });
  } catch {
    return false;
  }
}

/** 解包 `cg/*.gax` 加密图片，校验解密后为标准 PNG 并返回 `{ header20, pngBytes }`。 */
export function unpackGax(input) {
  const plain = decryptAnim(readBufferInput(input, "*.gax"));
  const header20 = Buffer.from(plain.subarray(0, ANIM_ENC.headerSize));
  const pngBytes = Buffer.from(plain.subarray(ANIM_ENC.headerSize));
  if (
    pngBytes.length < PNG.magic.length ||
    !pngBytes.subarray(0, PNG.magic.length).equals(PNG.magic)
  ) {
    throw new Error("*.gax 解密后不是合法 PNG 图像");
  }
  return { header20, pngBytes };
}

/** 将标准 PNG 封装为 `cg/*.gax`（优先复用原图 20B 加密头）。 */
export function packGax(pngInput, header20 = null) {
  const png = toBuffer(pngInput, "PNG 数据");
  if (png.length < PNG.magic.length || !png.subarray(0, PNG.magic.length).equals(PNG.magic)) {
    throw new Error("packGax 输入缺少标准 PNG 文件头");
  }
  const hdr = header20
    ? toBuffer(header20, "header20")
    : Buffer.concat([ANIM_ENC.magic, ANIM_ENC.defaultKey]);
  if (hdr.length !== ANIM_ENC.headerSize || !isAnimEncrypted(hdr)) {
    throw new Error("header20 必须为 20 字节且以 0x00000001 开头");
  }
  return encryptAnim(Buffer.concat([hdr, png]));
}

// ---------------- 5. PE 识别、主窗标题提取与代理 C 源码生成 ----------------

/** 计算字节切片前 `entropySampleBytes` 的香农熵（保留两位小数，用于识别加密/压缩节）。 */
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

/** 从指定偏移读取最长 `maxLen` 字节的 `\0` 结尾拉丁字符串（用于 PE 导入 DLL 名）。 */
function readCStringBounded(buf, offset, maxLen = 256) {
  if (offset < 0 || offset >= buf.length) return "";
  const limit = Math.min(buf.length, offset + maxLen);
  let end = offset;
  while (end < limit && buf[end] !== 0) end++;
  return buf.subarray(offset, end).toString("latin1");
}

/** 在 `.rdata` 中从指定偏移向前逆读前一个非空 `\0` 分隔串（跳过 MSVC 字符串池对齐填充零字节）。 */
function readPrevCStringSlice(buf, beforePos) {
  let end = beforePos - 1;
  while (end >= 0 && buf[end] === 0) end--;
  if (end < 0) return null;
  let start = end;
  while (start > 0 && buf[start - 1] !== 0) start--;
  return { start, end: end + 1, bytes: buf.subarray(start, end + 1) };
}

/** 在 `.rdata` 中从指定偏移向后顺读下一个非空 `\0` 分隔串（跳过 MSVC 字符串池对齐填充零字节）。 */
function readNextCStringSlice(buf, afterPos) {
  let start = afterPos;
  while (start < buf.length && buf[start] === 0) start++;
  if (start >= buf.length) return null;
  let end = start;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end <= start) return null;
  return { start, end, bytes: buf.subarray(start, end) };
}

/**
 * 从外置版 `.rdata` 稳定锚点提取完整原生主窗标题。
 * 优先按 `["メモリ確保に失敗しました", <主窗标题 CP932>, <窗口类名 ASCII>, "<prefix>_wave.pck"]` 精准定位；
 * 若遇到不含 `_wave.pck` 引用的早代/无语音版，兜底从最后一个 `titleAnchorBytes` 向后顺读 `[title, asciiClass]`。
 */
function extractRdataWindowTitle(rdataBuf) {
  if (!rdataBuf || rdataBuf.length === 0) return null;
  const waveSuffix = Buffer.from("_wave.pck\0", "ascii");
  let pos = 0;
  while (pos < rdataBuf.length) {
    const hit = rdataBuf.indexOf(waveSuffix, pos);
    if (hit === -1) break;
    pos = hit + waveSuffix.length;
    let start = hit;
    while (start > 0 && rdataBuf[start - 1] !== 0) start--;
    const waveName = rdataBuf.subarray(start, hit + 9).toString("latin1");
    const prefix = waveName.slice(0, -"_wave.pck".length).toLowerCase();
    if (PE32.ignoredWavePrefixes.has(prefix)) continue;

    const clsSeg = readPrevCStringSlice(rdataBuf, start);
    const titleSeg = clsSeg ? readPrevCStringSlice(rdataBuf, clsSeg.start) : null;
    const anchorSeg = titleSeg ? readPrevCStringSlice(rdataBuf, titleSeg.start) : null;
    if (
      anchorSeg &&
      anchorSeg.bytes.equals(PE32.titleAnchorBytes) &&
      isPrintableAscii(clsSeg.bytes, 1, 64) &&
      titleSeg.bytes.length >= 2
    ) {
      const title = decodeSceText(titleSeg.bytes, hasNonAsciiByte(titleSeg.bytes)).trim();
      if (title.length > 0) return title;
    }
  }
  // 兜底：无 `_wave.pck` 引用时，从最后一个内存分配失败锚点向后顺读 `[主窗标题, ASCII 窗口类名]`。
  const anchorPos = rdataBuf.lastIndexOf(PE32.titleAnchorBytes);
  if (anchorPos !== -1) {
    const titleSeg = readNextCStringSlice(rdataBuf, anchorPos + PE32.titleAnchorBytes.length);
    const clsSeg = titleSeg ? readNextCStringSlice(rdataBuf, titleSeg.end) : null;
    if (
      titleSeg &&
      clsSeg &&
      titleSeg.bytes.length >= 2 &&
      titleSeg.bytes.length <= 256 &&
      isPrintableAscii(clsSeg.bytes, 1, 64)
    ) {
      const title = decodeSceText(titleSeg.bytes, hasNonAsciiByte(titleSeg.bytes)).trim();
      if (title.length > 0) return title;
    }
  }
  return null;
}

/** 从 PE 资源段 `.rsrc` `VS_VERSION_INFO` 读取 UTF-16LE `ProductName`（含单文件虚拟封装版）。 */
function extractRsrcProductName(buf) {
  const idx = buf.indexOf(PE32.productNameKeyUtf16);
  if (idx === -1) return null;
  let pos = idx + PE32.productNameKeyUtf16.length;
  // VS_VERSION_INFO 字符串值按 32 位对齐，跳过少量对齐零字节
  const limit = Math.min(buf.length, pos + 8);
  while (pos + 2 <= limit && buf[pos] === 0 && buf[pos + 1] === 0) pos += 2;
  let end = pos;
  const maxEnd = Math.min(buf.length, pos + 256);
  while (end + 2 <= maxEnd && !(buf[end] === 0 && buf[end + 1] === 0)) end += 2;
  if (end <= pos) return null;
  const val = buf.subarray(pos, end).toString("utf16le").trim();
  if (val.length === 0) return null;
  for (let i = 0; i < val.length; i++) {
    if (val.charCodeAt(i) < 0x20) return null;
  }
  return val;
}

/** 从 `.rdata` 提取的引擎资源引用推导脚本前缀（如 `sai`、`nana`、`kabe2`）。 */
function deriveScriptPrefix(animRefs) {
  for (const ref of animRefs) {
    const m = /^([A-Za-z0-9_-]+)_(?:sce|define)(?:\.dat)?$/i.exec(ref);
    if (m) return m[1];
  }
  for (const ref of animRefs) {
    const m = /^([A-Za-z0-9_-]+)_wave\.pck$/i.exec(ref);
    if (m && !PE32.ignoredWavePrefixes.has(m[1].toLowerCase())) return m[1];
  }
  return null;
}

/**
 * 检查候选 `.exe` 的 32 位 PE 结构、导入表、区段熵、单文件虚拟封装特征、脚本前缀与主窗标题。
 * 支持直接传入文件路径或 `Buffer`；用于排除 `dxwebsetup.exe` 等非引擎程序并区分外置版与虚拟封装版。
 */
export function inspectAnimExe(input) {
  const buf = readBufferInput(input, "PE 可执行文件");
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== PE32.dosMagic) {
    throw new Error("输入不是合法 PE 文件（缺少 MZ 签名）");
  }
  const peOff = buf.readUInt32LE(0x3c); // e_lfanew：PE 头偏移
  if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== PE32.ntMagic) {
    throw new Error("输入缺少 PE\\0\\0 签名");
  }
  const numSections = buf.readUInt16LE(peOff + 6); // PE 节数量
  const optSize = buf.readUInt16LE(peOff + 20); // OptionalHeader 字节数
  const optOff = peOff + 24;
  if (optOff + optSize > buf.length) throw new Error("PE OptionalHeader 越界");
  const isPe32 = buf.readUInt16LE(optOff) === PE32.optMagic32;
  const importRva =
    isPe32 && optSize >= PE32.importDirOffsetInOpt + 8
      ? buf.readUInt32LE(optOff + PE32.importDirOffsetInOpt)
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
      const span = s.virtualSize || s.rawSize; // Windows PE 按虚拟跨度映射节，防止 rsize > vsize 遮蔽后续节
      if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
        const delta = rva - s.virtualAddress;
        if (delta < s.rawSize && s.rawPointer + delta < buf.length) return s.rawPointer + delta;
      }
    }
    return -1;
  };
  const importDlls = [];
  if (importRva > 0) {
    let off = rvaToOffset(importRva);
    while (off >= 0 && off + 20 <= buf.length && importDlls.length < PE32.maxImportDlls) {
      const nameRva = buf.readUInt32LE(off + 12);
      if (nameRva === 0) break;
      const nameOff = rvaToOffset(nameRva);
      if (nameOff < 0) break;
      const dll = readCStringBounded(buf, nameOff, 128);
      if (!dll || /[^\x20-\x7e]/.test(dll)) break;
      importDlls.push(dll);
      off += 20;
    }
  }
  const maxEntropy = sections.reduce((m, s) => Math.max(m, s.entropy), 0);
  const hasHighEntropyAnonSection = sections.some(
    (s) => s.name === "" && s.rawSize >= 64 * 1024 && s.entropy >= PE32.enigmaEntropyThreshold,
  );
  const hasEnigmaSignature = buf.includes("Enigma") || buf.includes("ENIGMA");

  const rdata = sections.find((s) => s.name === ".rdata");
  const rdataBuf =
    rdata && rdata.rawPointer + rdata.rawSize <= buf.length
      ? buf.subarray(rdata.rawPointer, rdata.rawPointer + rdata.rawSize)
      : null;
  const rdataText = rdataBuf ? rdataBuf.toString("latin1") : "";
  const animRefs = [];
  for (const m of rdataText.matchAll(
    /[A-Za-z0-9_\\-]+(?:_define|_sce|_system|_wave\.pck|psbpack\.dat)(?:\.dat)?\0/g,
  )) {
    const token = m[0].slice(0, -1);
    if (!animRefs.includes(token)) animRefs.push(token);
  }

  const importsWinmm = importDlls.some((d) => d.toLowerCase() === "winmm.dll");
  const importsEmote = importDlls.some((d) => d.toLowerCase() === "emotedriver.dll");
  const isVirtualBundle =
    hasEnigmaSignature || (hasHighEntropyAnonSection && animRefs.length === 0);

  let classification = "non-anim";
  if (isVirtualBundle) {
    classification = "anim-virtual-bundle";
  } else if (isPe32 && animRefs.length > 0) {
    classification = "anim-standard";
  }

  const rdataTitle = extractRdataWindowTitle(rdataBuf);
  const productName = extractRsrcProductName(buf);
  const scriptPrefix = deriveScriptPrefix(animRefs);

  return {
    size: buf.length,
    isPe32,
    classification,
    isVirtualBundle,
    importsWinmm,
    importsEmote,
    windowTitle: rdataTitle ?? productName,
    scriptPrefix,
    productName,
    importDlls,
    maxEntropy,
    animRefs,
    sections,
  };
}

/**
 * 生成 ANIM / CROWD 正式运行时 32 位 `winmm.dll` 代理 `hooks.c` 源码。
 * 配合 `generic-package/scripts/proxy-dll.mjs` 的 `buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: true })`
 * 与 `encoding.mjs` 导出的 `lg_tunnel_table.h` 直接编译，统一内置：
 * - `lg_hook_api()`（先 `/hotpatch`，未命中自动回退主模块 IAT）；
 * - `CreateFontIndirectA`（私有加载 `fontFile`、日文默认族名映射 `fontFamily` 并清 `lfWidth = 0` 防压扁）；
 * - `EnumFontFamiliesA`（补报 CP932 `ＭＳ ゴシック` + `fontFamily`，防 Config `MOSysConfig` 崩溃）；
 * - `GetGlyphOutlineA`（透传 `GGO_GLYPH_INDEX`）与 `TextOutA`（512 栈缓冲 + 动态堆扩展）；
 * - `CreateWindowExA` / `DefWindowProcA` / `SetWindowTextA` / `MessageBoxA`（防乱码 + 可选默认汉化主窗标题）；
 * - 可选 `CreateFileA` → `lg_patch\` 只读重定向（单文件虚拟封装版启用）与非 ASCII 目录路径桥接。
 */
export function buildAnimHooksC(options = {}) {
  const fontFile = options.fontFile ?? HOOK_DEFAULTS.fontFile;
  const fontFamily = options.fontFamily ?? HOOK_DEFAULTS.fontFamily;
  const windowTitle = typeof options.windowTitle === "string" ? options.windowTitle.trim() : "";
  const enablePatchRedirect = Boolean(options.enablePatchRedirect);
  const enablePathBridge = Boolean(options.enablePathBridge);

  if (!/^[A-Za-z0-9._-]+$/.test(fontFile)) {
    throw new Error(`fontFile 须为纯 ASCII 文件名: ${JSON.stringify(fontFile)}`);
  }
  if (!/^[A-Za-z0-9 _-]+$/.test(fontFamily) || fontFamily.length >= 32) {
    throw new Error(`fontFamily 须为 1..31 字符 ASCII 字体族名: ${JSON.stringify(fontFamily)}`);
  }

  const lines = [
    "/* Auto-generated by anim/scripts/anim.mjs (buildAnimHooksC) */",
    '#include "lg_tunnel_table.h"',
    '#include "lg_proxy_core.h"',
    "",
    `static const wchar_t kAnimFontFile[] = ${toCWideArrayInitializer(fontFile)};`,
    `static const wchar_t kAnimFontFamilyW[] = ${toCWideArrayInitializer(fontFamily)};`,
    `static const char kAnimFontFamilyA[] = "${escapeCAscii(fontFamily)}";`,
    `static const wchar_t kAnimWindowTitle[] = ${toCWideArrayInitializer(windowTitle)};`,
    "",
    "typedef HFONT (WINAPI *PFN_CreateFontIndirectA)(const LOGFONTA *);",
    "typedef DWORD (WINAPI *PFN_GetGlyphOutlineA)(HDC, UINT, UINT, LPGLYPHMETRICS, DWORD, LPVOID, const MAT2 *);",
    "typedef BOOL (WINAPI *PFN_TextOutA)(HDC, int, int, LPCSTR, int);",
    "typedef int (WINAPI *PFN_EnumFontFamiliesA)(HDC, LPCSTR, FONTENUMPROCA, LPARAM);",
    "typedef HWND (WINAPI *PFN_CreateWindowExA)(DWORD, LPCSTR, LPCSTR, DWORD, int, int, int, int, HWND, HMENU, HINSTANCE, LPVOID);",
    "typedef LRESULT (WINAPI *PFN_DefWindowProcA)(HWND, UINT, WPARAM, LPARAM);",
    "typedef BOOL (WINAPI *PFN_SetWindowTextA)(HWND, LPCSTR);",
    "typedef int (WINAPI *PFN_MessageBoxA)(HWND, LPCSTR, LPCSTR, UINT);",
    "",
    "static PFN_CreateFontIndirectA g_orig_CreateFontIndirectA = NULL;",
    "static PFN_GetGlyphOutlineA    g_orig_GetGlyphOutlineA    = NULL;",
    "static PFN_TextOutA            g_orig_TextOutA            = NULL;",
    "static PFN_EnumFontFamiliesA   g_orig_EnumFontFamiliesA   = NULL;",
    "static PFN_CreateWindowExA     g_orig_CreateWindowExA     = NULL;",
    "static PFN_DefWindowProcA      g_orig_DefWindowProcA      = NULL;",
    "static PFN_SetWindowTextA      g_orig_SetWindowTextA      = NULL;",
    "static PFN_MessageBoxA         g_orig_MessageBoxA         = NULL;",
    "",
    "static HWND g_main_hwnd = NULL;",
    "static wchar_t g_orig_main_title[512] = {0};",
    "",
    "static int lg_anim_is_jp_default_face(const wchar_t *face) {",
    "  if (!face || face[0] == 0) return 1;",
    '  if (wcsstr(face, kAnimFontFamilyW) || wcsstr(face, L"LGBaseFont")) return 1;',
    '  if (wcsstr(face, L"\\u30B4\\u30B7\\u30C3\\u30AF")) return 1; /* ゴシック */',
    '  if (wcsstr(face, L"Gothic") || wcsstr(face, L"gothic")) return 1;',
    '  if (wcsstr(face, L"\\u660E\\u671D")) return 1; /* 明朝 */',
    '  if (wcsstr(face, L"Mincho") || wcsstr(face, L"mincho")) return 1;',
    '  if (wcsstr(face, L"Meiryo") || wcsstr(face, L"\\u30E1\\u30A4\\u30EA\\u30AA")) return 1;',
    '  if (wcsstr(face, L"Yu ") || wcsstr(face, L"\\u6E38")) return 1; /* Yu / 游 */',
    "  return 0;",
    "}",
    "",
    "/* 解码窗口文本并按需覆写为主窗汉化标题。 */",
    "static void lg_anim_decode_title_w(HWND hwnd, LPCSTR src, wchar_t *wbuf, int cap) {",
    "  lg_tunnel_decode_to_wide(src, -1, wbuf, cap);",
    "  if (!kAnimWindowTitle[0] || cap <= 0) return;",
    "  int match = (hwnd && hwnd == g_main_hwnd);",
    "  if (!match && g_orig_main_title[0] && wcscmp(wbuf, g_orig_main_title) == 0) match = 1;",
    "  if (match) {",
    "    wcsncpy(wbuf, kAnimWindowTitle, (size_t)(cap - 1));",
    "    wbuf[cap - 1] = 0;",
    "  }",
    "}",
    "",
    "/* 判断是否为顶层应用主窗，避免被音视频/IME/DLL 创建的隐藏顶层窗或工具窗抢先锁死 g_main_hwnd。 */",
    "static int lg_anim_is_top_main_window(DWORD dwExStyle, DWORD dwStyle, HWND hWndParent) {",
    "  return !(dwStyle & WS_CHILD) && (dwStyle & WS_CAPTION) && !hWndParent && !(dwExStyle & WS_EX_TOOLWINDOW);",
    "}",
    "",
    "/* 无筛选枚举时补报 CP932 ＭＳ ゴシック 与校准字体（防 Config MOSysConfig 崩溃）；按名查询仅放行日文默认/校准字体，其余透传。 */",
    "static int WINAPI hook_EnumFontFamiliesA(HDC hdc, LPCSTR lpLogfont, FONTENUMPROCA lpProc, LPARAM lParam) {",
    "  if (!lpProc) return 0;",
    '  static const char kMsGothicCp932[] = "\\x82\\x6C\\x82\\x72 \\x83\\x53\\x83\\x56\\x83\\x62\\x83\\x4E";',
    "  const char *list[2] = { kMsGothicCp932, kAnimFontFamilyA };",
    "  size_t count = 2;",
    "  if (lpLogfont && lpLogfont[0] != 0) {",
    "    wchar_t wface[LF_FACESIZE] = {0};",
    "    lg_tunnel_decode_to_wide(lpLogfont, -1, wface, LF_FACESIZE);",
    "    if (!lg_anim_is_jp_default_face(wface)) {",
    "      return g_orig_EnumFontFamiliesA ? g_orig_EnumFontFamiliesA(hdc, lpLogfont, lpProc, lParam) : 1;",
    "    }",
    "    list[0] = lpLogfont;",
    "    count = 1;",
    "  }",
    "  int ret = 1;",
    "  for (size_t i = 0; i < count; i++) {",
    "    ENUMLOGFONTA elf;",
    "    NEWTEXTMETRICA ntm;",
    "    memset(&elf, 0, sizeof(elf));",
    "    memset(&ntm, 0, sizeof(ntm));",
    "    elf.elfLogFont.lfCharSet = SHIFTJIS_CHARSET;",
    "    elf.elfLogFont.lfPitchAndFamily = FIXED_PITCH | FF_MODERN;",
    "    strncpy(elf.elfLogFont.lfFaceName, list[i], LF_FACESIZE - 1);",
    "    strncpy((char *)elf.elfFullName, list[i], LF_FULLFACESIZE - 1);",
    '    strncpy((char *)elf.elfStyle, "Regular", LF_FACESIZE - 1);',
    "    ntm.tmCharSet = SHIFTJIS_CHARSET;",
    "    ntm.tmPitchAndFamily = TMPF_TRUETYPE | TMPF_VECTOR;",
    "    ret = lpProc((const LOGFONTA *)&elf, (const TEXTMETRICA *)&ntm, TRUETYPE_FONTTYPE, lParam);",
    "    if (ret == 0) break;",
    "  }",
    "  return ret;",
    "}",
    "",
    "static HFONT WINAPI hook_CreateFontIndirectA(const LOGFONTA *lplf) {",
    "  if (!lplf) return g_orig_CreateFontIndirectA ? g_orig_CreateFontIndirectA(lplf) : NULL;",
    "  int fontOk = lg_load_private_font(kAnimFontFile);",
    "  LOGFONTW lfw;",
    "  memset(&lfw, 0, sizeof(lfw));",
    "  lfw.lfHeight         = lplf->lfHeight;",
    "  lfw.lfWidth          = lplf->lfWidth;",
    "  lfw.lfEscapement     = lplf->lfEscapement;",
    "  lfw.lfOrientation    = lplf->lfOrientation;",
    "  lfw.lfWeight         = lplf->lfWeight;",
    "  lfw.lfItalic         = lplf->lfItalic;",
    "  lfw.lfUnderline      = lplf->lfUnderline;",
    "  lfw.lfStrikeOut      = lplf->lfStrikeOut;",
    "  lfw.lfCharSet        = DEFAULT_CHARSET;",
    "  lfw.lfOutPrecision   = lplf->lfOutPrecision;",
    "  lfw.lfClipPrecision  = lplf->lfClipPrecision;",
    "  lfw.lfQuality        = lplf->lfQuality;",
    "  lfw.lfPitchAndFamily = lplf->lfPitchAndFamily;",
    "  wchar_t decodedFace[LF_FACESIZE] = {0};",
    "  if (lplf->lfFaceName[0] != 0) {",
    "    lg_tunnel_decode_to_wide(lplf->lfFaceName, -1, decodedFace, LF_FACESIZE);",
    "  }",
    "  if (lg_anim_is_jp_default_face(decodedFace)) {",
    "    lfw.lfWidth = 0; /* 清除引擎传入的半角宽，避免中文全角字形被横向压扁 */",
    "    if (fontOk) {",
    "      wcsncpy(lfw.lfFaceName, kAnimFontFamilyW, LF_FACESIZE - 1);",
    "    } else {",
    "      lfw.lfCharSet = GB2312_CHARSET;",
    '      wcsncpy(lfw.lfFaceName, L"SimHei", LF_FACESIZE - 1);',
    "    }",
    "  } else {",
    "    wcsncpy(lfw.lfFaceName, decodedFace, LF_FACESIZE - 1);",
    "  }",
    "  lfw.lfFaceName[LF_FACESIZE - 1] = 0;",
    "  return CreateFontIndirectW(&lfw);",
    "}",
    "",
    "static DWORD WINAPI hook_GetGlyphOutlineA(HDC hdc, UINT uChar, UINT fuFormat, LPGLYPHMETRICS lpgm,",
    "                                          DWORD cjBuffer, LPVOID pvBuffer, const MAT2 *lpmat2) {",
    "  if (fuFormat & GGO_GLYPH_INDEX) {",
    "    return g_orig_GetGlyphOutlineA(hdc, uChar, fuFormat, lpgm, cjBuffer, pvBuffer, lpmat2);",
    "  }",
    "  wchar_t wch = lg_tunnel_decode_char(uChar);",
    "  return GetGlyphOutlineW(hdc, (UINT)wch, fuFormat, lpgm, cjBuffer, pvBuffer, lpmat2);",
    "}",
    "",
    "static BOOL WINAPI hook_TextOutA(HDC hdc, int x, int y, LPCSTR lpString, int c) {",
    "  if (!lpString || c == 0) return g_orig_TextOutA(hdc, x, y, lpString, c);",
    "  int len = (c < 0) ? (int)strlen(lpString) : c;",
    "  wchar_t stackBuf[512];",
    "  wchar_t *wbuf = stackBuf;",
    "  int cap = 512;",
    "  if (len + 4 > cap) {",
    "    cap = len + 4;",
    "    wbuf = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (size_t)cap * sizeof(wchar_t));",
    "    if (!wbuf) return g_orig_TextOutA(hdc, x, y, lpString, c);",
    "  }",
    "  int wlen = lg_tunnel_decode_to_wide(lpString, len, wbuf, cap);",
    "  BOOL ok = TextOutW(hdc, x, y, wbuf, wlen);",
    "  if (wbuf != stackBuf) HeapFree(GetProcessHeap(), 0, wbuf);",
    "  return ok;",
    "}",
    "",
    "static HWND WINAPI hook_CreateWindowExA(DWORD dwExStyle, LPCSTR lpClassName, LPCSTR lpWindowName, DWORD dwStyle,",
    "                                        int X, int Y, int nWidth, int nHeight, HWND hWndParent, HMENU hMenu,",
    "                                        HINSTANCE hInstance, LPVOID lpParam) {",
    "  HWND hwnd = g_orig_CreateWindowExA(dwExStyle, lpClassName, lpWindowName, dwStyle,",
    "                                     X, Y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam);",
    "  if (hwnd && !(dwStyle & WS_CHILD) && lpWindowName && lpWindowName[0] != 0) {",
    "    wchar_t wtitle[512] = {0};",
    "    if (!g_main_hwnd && lg_anim_is_top_main_window(dwExStyle, dwStyle, hWndParent)) {",
    "      g_main_hwnd = hwnd;",
    "      lg_tunnel_decode_to_wide(lpWindowName, -1, g_orig_main_title, 512);",
    "    }",
    "    lg_anim_decode_title_w(hwnd, lpWindowName, wtitle, 512);",
    "    lg_set_ansi_window_title_w(hwnd, wtitle);",
    "  }",
    "  return hwnd;",
    "}",
    "",
    "static LRESULT WINAPI hook_DefWindowProcA(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam) {",
    "  if (Msg == WM_SETTEXT && lParam != 0) {",
    "    wchar_t wbuf[512] = {0};",
    "    lg_anim_decode_title_w(hWnd, (LPCSTR)lParam, wbuf, 512);",
    "    if (!(GetWindowLongA(hWnd, GWL_STYLE) & WS_CHILD)) {",
    "      return lg_set_ansi_window_title_w(hWnd, wbuf);",
    "    }",
    "    return DefWindowProcW(hWnd, WM_SETTEXT, wParam, (LPARAM)wbuf);",
    "  }",
    "  return g_orig_DefWindowProcA(hWnd, Msg, wParam, lParam);",
    "}",
    "",
    "static BOOL WINAPI hook_SetWindowTextA(HWND hWnd, LPCSTR lpString) {",
    "  if (!lpString) return g_orig_SetWindowTextA(hWnd, lpString);",
    "  wchar_t wbuf[512] = {0};",
    "  lg_anim_decode_title_w(hWnd, lpString, wbuf, 512);",
    "  if (!(GetWindowLongA(hWnd, GWL_STYLE) & WS_CHILD)) {",
    "    lg_set_ansi_window_title_w(hWnd, wbuf);",
    "    return TRUE;",
    "  }",
    "  return SetWindowTextW(hWnd, wbuf);",
    "}",
    "",
    "static int WINAPI hook_MessageBoxA(HWND hWnd, LPCSTR lpText, LPCSTR lpCaption, UINT uType) {",
    "  wchar_t wtext[2048] = {0};",
    "  wchar_t wcap[512] = {0};",
    "  if (lpText) lg_tunnel_decode_to_wide(lpText, -1, wtext, 2048);",
    "  if (lpCaption) lg_anim_decode_title_w(NULL, lpCaption, wcap, 512);",
    "  return MessageBoxW(hWnd, lpText ? wtext : NULL, lpCaption ? wcap : NULL, uType);",
    "}",
  ];

  if (enablePatchRedirect || enablePathBridge) {
    lines.push(
      "",
      "typedef HANDLE (WINAPI *PFN_CreateFileA)(LPCSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE);",
      "static PFN_CreateFileA g_orig_CreateFileA = NULL;",
      ...(enablePathBridge ? ["static _Thread_local int g_in_cf = 0;"] : []),
    );
  }

  if (enablePatchRedirect) {
    lines.push(
      "static wchar_t g_exe_dir_w[MAX_PATH * 2] = {0};",
      "",
      "/* 以宽路径缓存主程序所在目录，确保含日文/非 GBK 路径下 lg_patch\\ 重定向依然生效。 */",
      "static void lg_anim_init_exe_dir_w(void) {",
      "  DWORD n = GetModuleFileNameW(NULL, g_exe_dir_w, MAX_PATH * 2 - 96);",
      "  if (n > 0 && n < MAX_PATH * 2 - 96) {",
      "    while (n > 0 && g_exe_dir_w[n - 1] != L'\\\\' && g_exe_dir_w[n - 1] != L'/') n--;",
      "    g_exe_dir_w[n] = 0;",
      "  }",
      "}",
      "",
      ...C_PATH_HELPERS,
    );
  }

  if (enablePathBridge) {
    lines.push(
      "",
      "typedef DWORD (WINAPI *PFN_GetModuleFileNameA)(HMODULE, LPSTR, DWORD);",
      "typedef DWORD (WINAPI *PFN_GetFileAttributesA)(LPCSTR);",
      "typedef HANDLE (WINAPI *PFN_FindFirstFileA)(LPCSTR, LPWIN32_FIND_DATAA);",
      "static PFN_GetModuleFileNameA g_orig_GetModuleFileNameA = NULL;",
      "static PFN_GetFileAttributesA g_orig_GetFileAttributesA = NULL;",
      "static PFN_FindFirstFileA     g_orig_FindFirstFileA     = NULL;",
      "",
      "static int lg_anim_has_non_ascii(const char *s) {",
      "  if (!s) return 0;",
      "  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {",
      "    if (*p >= 0x80) return 1;",
      "  }",
      "  return 0;",
      "}",
      "",
      "static DWORD WINAPI hook_GetModuleFileNameA(HMODULE hMod, LPSTR lpFileName, DWORD nSize) {",
      "  wchar_t wbuf[MAX_PATH * 2];",
      "  DWORD wn = GetModuleFileNameW(hMod, wbuf, MAX_PATH * 2);",
      "  if (wn > 0 && wn < MAX_PATH * 2 && lpFileName && nSize > 0) {",
      "    return (DWORD)lg_tunnel_encode_from_wide(wbuf, (int)wn, lpFileName, (int)nSize);",
      "  }",
      "  return g_orig_GetModuleFileNameA(hMod, lpFileName, nSize);",
      "}",
      "",
      "static DWORD WINAPI hook_GetFileAttributesA(LPCSTR lpFileName) {",
      "  if (lg_anim_has_non_ascii(lpFileName)) {",
      "    wchar_t wpath[MAX_PATH * 2] = {0};",
      "    lg_tunnel_decode_to_wide(lpFileName, -1, wpath, MAX_PATH * 2);",
      "    DWORD attr = GetFileAttributesW(wpath);",
      "    if (attr != INVALID_FILE_ATTRIBUTES) return attr;",
      "  }",
      "  return g_orig_GetFileAttributesA(lpFileName);",
      "}",
      "",
      "static HANDLE WINAPI hook_FindFirstFileA(LPCSTR lpFileName, LPWIN32_FIND_DATAA lpFindFileData) {",
      "  if (lg_anim_has_non_ascii(lpFileName) && lpFindFileData) {",
      "    wchar_t wpath[MAX_PATH * 2] = {0};",
      "    WIN32_FIND_DATAW wfd;",
      "    lg_tunnel_decode_to_wide(lpFileName, -1, wpath, MAX_PATH * 2);",
      "    HANDLE h = FindFirstFileW(wpath, &wfd);",
      "    if (h != INVALID_HANDLE_VALUE) {",
      "      memset(lpFindFileData, 0, sizeof(*lpFindFileData));",
      "      lpFindFileData->dwFileAttributes = wfd.dwFileAttributes;",
      "      lpFindFileData->ftCreationTime = wfd.ftCreationTime;",
      "      lpFindFileData->ftLastAccessTime = wfd.ftLastAccessTime;",
      "      lpFindFileData->ftLastWriteTime = wfd.ftLastWriteTime;",
      "      lpFindFileData->nFileSizeHigh = wfd.nFileSizeHigh;",
      "      lpFindFileData->nFileSizeLow = wfd.nFileSizeLow;",
      "      lg_tunnel_encode_from_wide(wfd.cFileName, -1, lpFindFileData->cFileName, MAX_PATH);",
      "      lg_tunnel_encode_from_wide(wfd.cAlternateFileName, -1, lpFindFileData->cAlternateFileName, 14);",
      "      return h;",
      "    }",
      "  }",
      "  return g_orig_FindFirstFileA(lpFileName, lpFindFileData);",
      "}",
    );
  }

  if (enablePatchRedirect || enablePathBridge) {
    lines.push(
      "",
      "static HANDLE WINAPI hook_CreateFileA(LPCSTR lpFileName, DWORD dwDesiredAccess, DWORD dwShareMode,",
      "                                      LPSECURITY_ATTRIBUTES lpSecurityAttributes, DWORD dwCreationDisposition,",
      "                                      DWORD dwFlagsAndAttributes, HANDLE hTemplateFile) {",
    );
    if (enablePatchRedirect) {
      lines.push(
        "  if (lpFileName && (dwDesiredAccess & (GENERIC_READ | FILE_READ_DATA)) && !(dwDesiredAccess & (GENERIC_WRITE | FILE_WRITE_DATA))) {",
        '    if (lg_anim_ends_with_ci(lpFileName, "_sce.dat") || lg_anim_ends_with_ci(lpFileName, "_define.dat") || lg_anim_ends_with_ci(lpFileName, ".gax")) {',
        "      const char *leaf = lg_anim_basename_a(lpFileName);",
        "      wchar_t patchPath[MAX_PATH * 2];",
        "      size_t dirLen = wcslen(g_exe_dir_w);",
        "      if (dirLen > 0 && dirLen + 9 + MAX_PATH < MAX_PATH * 2) {",
        "        memcpy(patchPath, g_exe_dir_w, dirLen * sizeof(wchar_t));",
        '        memcpy(patchPath + dirLen, L"lg_patch\\\\", 9 * sizeof(wchar_t));',
        "        int wn = lg_tunnel_decode_to_wide(leaf, -1, patchPath + dirLen + 9, (int)(MAX_PATH * 2 - dirLen - 9));",
        "        if (wn > 0) {",
        "          DWORD attr = GetFileAttributesW(patchPath);",
        "          if (attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY)) {",
        "            return CreateFileW(patchPath, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile);",
        "          }",
        "        }",
        "      }",
        "    }",
        "  }",
      );
    }
    if (enablePathBridge) {
      lines.push(
        "  if (!g_in_cf && lg_anim_has_non_ascii(lpFileName)) {",
        "    wchar_t wpath[MAX_PATH * 2] = {0};",
        "    lg_tunnel_decode_to_wide(lpFileName, -1, wpath, MAX_PATH * 2);",
        "    g_in_cf = 1;",
        "    HANDLE hw = CreateFileW(wpath, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile);",
        "    g_in_cf = 0;",
        "    if (hw != INVALID_HANDLE_VALUE) return hw;",
        "  }",
      );
    }
    lines.push(
      "  return g_orig_CreateFileA(lpFileName, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile);",
      "}",
    );
  }

  lines.push(
    "",
    "void lg_proxy_on_attach(void) {",
    "  lg_tunnel_init();",
    ...(enablePatchRedirect ? ["  lg_anim_init_exe_dir_w();"] : []),
    '  lg_hook_api("gdi32.dll",  "EnumFontFamiliesA",   (void *)hook_EnumFontFamiliesA,   (void **)&g_orig_EnumFontFamiliesA);',
    '  lg_hook_api("gdi32.dll",  "CreateFontIndirectA", (void *)hook_CreateFontIndirectA, (void **)&g_orig_CreateFontIndirectA);',
    '  lg_hook_api("gdi32.dll",  "GetGlyphOutlineA",    (void *)hook_GetGlyphOutlineA,    (void **)&g_orig_GetGlyphOutlineA);',
    '  lg_hook_api("gdi32.dll",  "TextOutA",            (void *)hook_TextOutA,            (void **)&g_orig_TextOutA);',
    '  lg_hook_api("user32.dll", "CreateWindowExA",     (void *)hook_CreateWindowExA,     (void **)&g_orig_CreateWindowExA);',
    '  lg_hook_api("user32.dll", "DefWindowProcA",      (void *)hook_DefWindowProcA,      (void **)&g_orig_DefWindowProcA);',
    '  lg_hook_api("user32.dll", "SetWindowTextA",      (void *)hook_SetWindowTextA,      (void **)&g_orig_SetWindowTextA);',
    '  lg_hook_api("user32.dll", "MessageBoxA",         (void *)hook_MessageBoxA,         (void **)&g_orig_MessageBoxA);',
    ...(enablePatchRedirect || enablePathBridge
      ? [
          '  lg_hook_api("kernel32.dll", "CreateFileA", (void *)hook_CreateFileA, (void **)&g_orig_CreateFileA);',
        ]
      : []),
    ...(enablePathBridge
      ? [
          '  lg_hook_api("kernel32.dll", "GetModuleFileNameA", (void *)hook_GetModuleFileNameA, (void **)&g_orig_GetModuleFileNameA);',
          '  lg_hook_api("kernel32.dll", "GetFileAttributesA", (void *)hook_GetFileAttributesA, (void **)&g_orig_GetFileAttributesA);',
          '  lg_hook_api("kernel32.dll", "FindFirstFileA",     (void *)hook_FindFirstFileA,     (void **)&g_orig_FindFirstFileA);',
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

/**
 * 生成用于单文件虚拟封装版隔离导出 `*_define.dat`、`*_sce.dat` 与可选主窗标题的辅助 `hooks.c` 源码。
 * 配合 `proxy-dll.mjs` 的 `buildProxyScaffold({ dllName: "winmm.dll", enableTunnel: false })` 编译为临时 `winmm.dll`：
 * - 通道 1（被动拦截）：引擎只读打开 `*_define.dat` / `*_sce.dat` 时原样导出，并在 `CreateWindowExA` 顺手记录 `window_title.txt`（UTF-8）；
 * - 通道 2（VFS 就绪后主动试探）：当 `CreateFileA` 首次命中游戏资源且传入 `prefixes`（如从 `voice/<prefix>_wave.pck` 推导）时，
 *   主动试探 `<prefix>_define.dat` / `<prefix>_sce.dat` 并抢在外部环境崩溃（如 MacType 冲突）前完成无损导出。
 */
export function buildVirtualExportHooksC(dumpDir, options = {}) {
  if (typeof dumpDir !== "string" || dumpDir.length === 0) {
    throw new TypeError("dumpDir 必须为非空绝对路径字符串");
  }
  const rawPrefixes = Array.isArray(options.prefixes) ? options.prefixes : [];
  const prefixes = [];
  for (const p of rawPrefixes) {
    if (typeof p === "string" && /^[A-Za-z0-9_-]+$/.test(p) && !prefixes.includes(p)) {
      prefixes.push(p);
    }
  }
  const cleanDumpDir = dumpDir.replace(/[\\/]+$/, "");
  const prefixDefs = prefixes.map((p) => `"${escapeCAscii(p)}_"`).concat(['""']);

  return [
    "/* Auto-generated by anim/scripts/anim.mjs (buildVirtualExportHooksC) */",
    '#include "lg_proxy_core.h"',
    "",
    "typedef HANDLE (WINAPI *PFN_CreateFileA)(LPCSTR, DWORD, DWORD, LPSECURITY_ATTRIBUTES, DWORD, DWORD, HANDLE);",
    "typedef HWND (WINAPI *PFN_CreateWindowExA)(DWORD, LPCSTR, LPCSTR, DWORD, int, int, int, int, HWND, HMENU, HINSTANCE, LPVOID);",
    "static PFN_CreateFileA g_orig_CreateFileA = NULL;",
    "static PFN_CreateWindowExA g_orig_CreateWindowExA = NULL;",
    "static _Thread_local int g_in_hook = 0;",
    "static int g_exported_def = 0;",
    "static int g_exported_sce = 0;",
    "static int g_probed = 0;",
    "static int g_saved_title = 0;",
    "static char g_exe_dir_a[MAX_PATH * 2] = {0};",
    "",
    `static const wchar_t kDumpDirW[] = ${toCWideArrayInitializer(cleanDumpDir)};`,
    `static const char *const kCandidatePrefixes[] = { ${prefixDefs.join(", ")} };`,
    `static const size_t kCandidatePrefixCount = ${prefixDefs.length};`,
    "",
    ...C_PATH_HELPERS,
    "",
    "/* 缓存主程序目录，确保子进程 cwd 非隔离目录时主动探测仍可拼接绝对路径命中虚拟文件。 */",
    "static void lg_init_exe_dir_a(void) {",
    "  DWORD n = GetModuleFileNameA(NULL, g_exe_dir_a, MAX_PATH * 2 - 128);",
    "  if (n > 0 && n < MAX_PATH * 2 - 128) {",
    "    char *p1 = strrchr(g_exe_dir_a, '\\\\');",
    "    char *p2 = strrchr(g_exe_dir_a, '/');",
    "    char *p = p1 > p2 ? p1 : p2;",
    "    if (p) *(p + 1) = 0;",
    "  }",
    "}",
    "",
    "/* 使用宽路径 CreateFileW 落盘，兼容中文/Unicode 导出目录且零重入。 */",
    "static int lg_write_dump_bytes(const char *leafName, const void *data, DWORD sz) {",
    "  wchar_t outPath[MAX_PATH * 2];",
    "  size_t baseLen = wcslen(kDumpDirW);",
    "  if (baseLen + 2 + MAX_PATH >= MAX_PATH * 2) return 0;",
    "  memcpy(outPath, kDumpDirW, baseLen * sizeof(wchar_t));",
    "  outPath[baseLen] = L'\\\\';",
    "  int wn = MultiByteToWideChar(932, 0, leafName, -1, outPath + baseLen + 1, (int)(MAX_PATH * 2 - baseLen - 1));",
    "  if (wn <= 1) return 0;",
    "  HANDLE ho = CreateFileW(outPath, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);",
    "  if (ho == INVALID_HANDLE_VALUE) return 0;",
    "  DWORD wr = 0;",
    "  BOOL ok = WriteFile(ho, data, sz, &wr, NULL) && wr == sz;",
    "  CloseHandle(ho);",
    "  return ok ? 1 : 0;",
    "}",
    "",
    "static int lg_copy_virtual_file(const char *srcPath, const char *leafName) {",
    "  HANDLE hi = g_orig_CreateFileA(srcPath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);",
    "  if (hi == INVALID_HANDLE_VALUE) return 0;",
    "  DWORD sz = GetFileSize(hi, NULL);",
    "  int ok = 0;",
    "  if (sz > 20 && sz != INVALID_FILE_SIZE && sz < 32 * 1024 * 1024) {",
    "    BYTE *buf = (BYTE *)HeapAlloc(GetProcessHeap(), 0, sz);",
    "    if (buf) {",
    "      DWORD rd = 0;",
    "      if (ReadFile(hi, buf, sz, &rd, NULL) && rd == sz) {",
    "        ok = lg_write_dump_bytes(leafName, buf, sz);",
    "      }",
    "      HeapFree(GetProcessHeap(), 0, buf);",
    "    }",
    "  }",
    "  CloseHandle(hi);",
    "  return ok;",
    "}",
    "",
    "/* 依次按相对路径与主程序目录绝对路径试探虚拟文件。 */",
    "static int lg_probe_single_file(const char *leafName) {",
    "  if (lg_copy_virtual_file(leafName, leafName)) return 1;",
    "  size_t dirLen = strlen(g_exe_dir_a);",
    "  size_t leafLen = strlen(leafName);",
    "  if (dirLen > 0 && dirLen + leafLen + 1 < MAX_PATH * 2) {",
    "    char absPath[MAX_PATH * 2];",
    "    memcpy(absPath, g_exe_dir_a, dirLen);",
    "    memcpy(absPath + dirLen, leafName, leafLen + 1);",
    "    return lg_copy_virtual_file(absPath, leafName);",
    "  }",
    "  return 0;",
    "}",
    "",
    "static void lg_probe_virtual_scripts(void) {",
    "  if (g_probed || (g_exported_def && g_exported_sce)) return;",
    "  g_probed = 1;",
    "  char name[128];",
    "  for (size_t i = 0; i < kCandidatePrefixCount; i++) {",
    "    const char *pfx = kCandidatePrefixes[i];",
    "    size_t pl = strlen(pfx);",
    "    if (!g_exported_def && pl + 11 < sizeof(name)) {",
    "      memcpy(name, pfx, pl);",
    '      memcpy(name + pl, "define.dat", 11);',
    "      if (lg_probe_single_file(name)) g_exported_def = 1;",
    "    }",
    "    if (!g_exported_sce && pl + 8 < sizeof(name)) {",
    "      memcpy(name, pfx, pl);",
    '      memcpy(name + pl, "sce.dat", 8);',
    "      if (lg_probe_single_file(name)) g_exported_sce = 1;",
    "    }",
    "    if (g_exported_def && g_exported_sce) break;",
    "  }",
    "}",
    "",
    "static HWND WINAPI hook_CreateWindowExA(DWORD dwExStyle, LPCSTR lpClassName, LPCSTR lpWindowName, DWORD dwStyle,",
    "                                        int X, int Y, int nWidth, int nHeight, HWND hWndParent, HMENU hMenu,",
    "                                        HINSTANCE hInstance, LPVOID lpParam) {",
    "  if (!g_saved_title && !g_in_hook && !(dwStyle & WS_CHILD) && (dwStyle & WS_CAPTION) && !hWndParent && !(dwExStyle & WS_EX_TOOLWINDOW) && lpWindowName && lpWindowName[0] != 0) {",
    "    g_in_hook = 1;",
    "    wchar_t wbuf[512] = {0};",
    "    char u8buf[1536] = {0};",
    "    int wn = MultiByteToWideChar(932, 0, lpWindowName, -1, wbuf, 512);",
    "    if (wn > 1) {",
    "      int un = WideCharToMultiByte(CP_UTF8, 0, wbuf, wn - 1, u8buf, sizeof(u8buf) - 1, NULL, NULL);",
    '      if (un > 0 && lg_write_dump_bytes("window_title.txt", u8buf, (DWORD)un)) g_saved_title = 1;',
    "    }",
    "    g_in_hook = 0;",
    "  }",
    "  return g_orig_CreateWindowExA(dwExStyle, lpClassName, lpWindowName, dwStyle,",
    "                                X, Y, nWidth, nHeight, hWndParent, hMenu, hInstance, lpParam);",
    "}",
    "",
    "static HANDLE WINAPI hook_CreateFileA(LPCSTR lpFileName, DWORD dwDesiredAccess, DWORD dwShareMode,",
    "                                      LPSECURITY_ATTRIBUTES lpSecurityAttributes, DWORD dwCreationDisposition,",
    "                                      DWORD dwFlagsAndAttributes, HANDLE hTemplateFile) {",
    "  if (!g_in_hook && lpFileName && (dwDesiredAccess & (GENERIC_READ | FILE_READ_DATA)) && !(dwDesiredAccess & (GENERIC_WRITE | FILE_WRITE_DATA))) {",
    '    if (!g_exported_def && lg_anim_ends_with_ci(lpFileName, "_define.dat")) {',
    "      g_in_hook = 1;",
    "      if (lg_copy_virtual_file(lpFileName, lg_anim_basename_a(lpFileName))) g_exported_def = 1;",
    "      g_in_hook = 0;",
    '    } else if (!g_exported_sce && lg_anim_ends_with_ci(lpFileName, "_sce.dat")) {',
    "      g_in_hook = 1;",
    "      if (lg_copy_virtual_file(lpFileName, lg_anim_basename_a(lpFileName))) g_exported_sce = 1;",
    "      g_in_hook = 0;",
    "      /* 引擎按序先加载 define 再加载 sce，命中 sce 后即可安全退出（兼容无 define 作品）。 */",
    "      if (g_exported_sce) ExitProcess(0);",
    '    } else if (!g_probed && (lg_anim_ends_with_ci(lpFileName, "psbpack.dat") || lg_anim_ends_with_ci(lpFileName, "_wave.pck") || lg_anim_ends_with_ci(lpFileName, ".gax") || lg_anim_ends_with_ci(lpFileName, ".eog"))) {',
    "      g_in_hook = 1;",
    "      lg_probe_virtual_scripts();",
    "      g_in_hook = 0;",
    "    }",
    "    if (g_exported_sce && (g_exported_def || g_probed)) ExitProcess(0);",
    "  }",
    "  return g_orig_CreateFileA(lpFileName, dwDesiredAccess, dwShareMode, lpSecurityAttributes, dwCreationDisposition, dwFlagsAndAttributes, hTemplateFile);",
    "}",
    "",
    "void lg_proxy_on_attach(void) {",
    "  lg_init_exe_dir_a();",
    '  lg_hook_api("user32.dll",   "CreateWindowExA", (void *)hook_CreateWindowExA, (void **)&g_orig_CreateWindowExA);',
    '  lg_hook_api("kernel32.dll", "CreateFileA",     (void *)hook_CreateFileA,     (void **)&g_orig_CreateFileA);',
    "}",
    "",
    "void lg_proxy_on_detach(void) {}",
    "",
  ].join("\n");
}
