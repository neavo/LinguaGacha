/**
 * Bruns 引擎（`libscr.dll` / 独立 EXE，2007 VC80 ～ 2012 VC90）底层原语库。
 * 零第三方依赖（仅使用 Node 内置 `node:zlib` 与 `TextDecoder`），无文件 I/O，可整文件拷入 `.generic` 离线自包含运行。
 *
 * 覆盖能力：
 * 1. `EENZ` / `EENC` / 明文容器识别、解包、保真重封与独立校验；
 * 2. A3 脚本（`.bso`）与 `*.cfg` S-表达式字节级字符串扫描、原地替换及零依赖 `GBK` / `CP932` 编解码；
 * 3. `CP932 ∩ CP936` 双边安全点阵码位表与「全在用字符统一重绘」规划；
 * 4. 4bpp 线性灰度点阵字库 BMP（`ff_00..03` 及 `l` 64px 对）网格读写与独立校验。
 */

import { deflateSync, inflateSync } from "node:zlib";

// ---------------------------------------------------------------------------
// 常量定义
// ---------------------------------------------------------------------------

const BRUNS = Object.freeze({
  eenzMagic: Buffer.from("EENZ", "ascii"), // zlib 压缩 + 4B 循环异或（.cfg / .bso / .bmp / .dat / 索引 .txt）
  eencMagic: Buffer.from("EENC", "ascii"), // 仅 4B 循环异或，不压缩（.png 等图片资源）
  headerSize: 8, // 容器头固定字节数：4B magic + 4B uint32le origLen
  xorSeed: 0xdeadbeef, // 密钥推导种子：key = uint32le(origLen ^ 0xDEADBEEF)
  defaultZlibLevel: 6, // 2009+ 引擎默认 zlib 压缩级别（2007 为 9，标准 zlib 互通）

  bmpSignature: 0x4d42, // 'BM' 小端文件签名
  bmpHeaderSize: 118, // 14B BITMAPFILEHEADER + 40B BITMAPINFOHEADER + 16*4B 调色板
  bmpInfoSize: 40, // BITMAPINFOHEADER 固定字节数
  bmpPaletteOffset: 54, // 调色板起始字节偏移（14B + 40B）
  bmpBitCount: 4, // Bruns 点阵字库固定 4bpp 索引灰度
  bmpPaletteCount: 16, // 16 级线性灰度调色板：索引 i 对应 RGB(i * 17)
  bmpGrayStep: 17, // 4bpp 索引到 8bpp 灰度步长（255 / 15）
  bmpQuantRound: 8, // 四舍五入量化偏移：(v + 8) / 17
  bmpCols: 16, // 每行固定 16 个字形格
  bmpRowsPerLead: 12, // 每个高字节覆盖低字节 0x40..0xFF 共 192 格 = 12 行 × 16 列

  spaceFullwidth: 0x8140, // 全角空格：引擎查表位保持空白，不分配给其他字符
  trailMin: 0x40, // Shift_JIS / GBK 合法低字节下界（同时是全部 S-表达式分隔符的严格上界）
  trailMax: 0xff, // 点阵网格低字节上界
  trailBackslash: 0x5c, // 反斜杠尾字节：新分配槽位主动避开，降低外部工具误判风险
  trailDel: 0x7f, // CP932 / GBK 非法低字节 DEL

  maxStringChars: 2970, // 词法器单字符串字面量字符数硬上限（超限报「文字列が長すぎます」）
  legacy2007BadStringLen: 1000, // 2007 旧版词法器在恰好 1000 字符处存在报错奇点
});

// 点阵图集区段规格（与 libscr.dll / 独立 EXE 启动时的 4 段建表循环逐一对应）。
const FONT_BANKS = Object.freeze([
  Object.freeze({ bank: 0, baseLead: 0x81, endLead: 0x8f, rows: 180, halfwidth: false }), // ff_00[l]
  Object.freeze({ bank: 1, baseLead: 0x90, endLead: 0x9f, rows: 192, halfwidth: false }), // ff_01[l]
  Object.freeze({ bank: 2, baseLead: 0xe0, endLead: 0xef, rows: 192, halfwidth: false }), // ff_02[l]
  Object.freeze({ bank: 3, baseLead: 0x20, endLead: 0x7f, rows: 6, halfwidth: true }), // ff_03[l]
]);

// Win32 CP932 与 WHATWG shift_jis 在 ff_00..02 区间内完全一致的 10 个同 Unicode 副码位；
// 剔除副码位保证 CP932 与 CP936 下均为严格单射，不会在引擎 64K wchar_t 指针表内互相覆盖。
const COLLISION_EXCLUDED_CODES = new Set([
  0x8790, // ≒（与 0x81E0 碰撞）
  0x8791, // ≡（与 0x81DF 碰撞）
  0x8792, // ∫（与 0x81E7 碰撞）
  0x8795, // √（与 0x81E3 碰撞）
  0x8796, // ⊥（与 0x81DB 碰撞）
  0x8797, // ∠（与 0x81DA 碰撞）
  0x879a, // ∵（与 0x81E6 碰撞）
  0x879b, // ∩（与 0x81BF 碰撞）
  0x879c, // ∪（与 0x81BE 碰撞）
  0xeef9, // ￢（与 0x81CA 碰撞）
]);

const DECODER_CP932_FATAL = new TextDecoder("shift_jis", { fatal: true }); // 严格 CP932 解码器（解码与校验用）
const DECODER_GBK_FATAL = new TextDecoder("gbk", { fatal: true }); // 严格 GBK 解码器（解码与校验用）
const DECODER_CP932_LOOSE = new TextDecoder("shift_jis"); // 非抛错 CP932 解码器（建表过滤 U+FFFD 用）
const DECODER_GBK_LOOSE = new TextDecoder("gbk"); // 非抛错 GBK 解码器（建表过滤 U+FFFD 用）

let cachedBitmapTable = null; // 懒缓存：7,325 格 CP932 ∩ CP936 双边安全码位表
let cachedCp932EncodeMap = null; // 懒缓存：单字符 -> CP932 原始字节数组
let cachedGbkEncodeMap = null; // 懒缓存：单字符 -> GBK 原始字节数组

// ---------------------------------------------------------------------------
// 内部辅助函数
// ---------------------------------------------------------------------------

/** 将 Buffer 或 Uint8Array 归一化为 Buffer，拦截非法输入类型。 */
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error(`${label} 必须是 Buffer 或 Uint8Array`);
}

/** 按 `key = uint32le(origLen ^ 0xDEADBEEF)` 执行 4 字节循环异或，返回新 Buffer。 */
function xorPayload(payload, origLen) {
  const key = Buffer.allocUnsafe(4); // 4 字节小端循环异或密钥
  key.writeUInt32LE((origLen ^ BRUNS.xorSeed) >>> 0, 0);
  const out = Buffer.allocUnsafe(payload.length); // 变换输出缓冲
  for (let i = 0; i < payload.length; i++) {
    out[i] = payload[i] ^ key[i & 3];
  }
  return out;
}

/**
 * 基于非抛错 TextDecoder 懒构建单/双字节反向编码表，避免初始化期触发上万次异常。
 * 多码位映射到同一字符时保留首次出现的低码位。
 */
function buildDbcsEncodeMap(decoder, leadRanges, trailMax, singleRange = null) {
  const map = new Map(); // 单字符 -> 1~2 字节数组
  if (singleRange) {
    const single = new Uint8Array(1);
    for (let b = singleRange[0]; b <= singleRange[1]; b++) {
      single[0] = b;
      const ch = decoder.decode(single);
      if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, [b]);
    }
  }
  const pair = new Uint8Array(2);
  for (const [hiStart, hiEnd] of leadRanges) {
    for (let hi = hiStart; hi <= hiEnd; hi++) {
      pair[0] = hi;
      for (let lo = BRUNS.trailMin; lo <= trailMax; lo++) {
        if (lo === BRUNS.trailDel) continue; // 跳过 DBCS 非法低字节 0x7F
        pair[1] = lo;
        const ch = decoder.decode(pair);
        if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, [hi, lo]);
      }
    }
  }
  return map;
}

/** 懒获取零依赖 GBK 单字编码表（覆盖全部 23,939 个双字节字符）。 */
function getGbkEncodeMap() {
  if (!cachedGbkEncodeMap) {
    cachedGbkEncodeMap = buildDbcsEncodeMap(DECODER_GBK_LOOSE, [[0x81, 0xfe]], 0xfe);
  }
  return cachedGbkEncodeMap;
}

/** 懒获取零依赖 CP932 单字编码表（覆盖单字节半角片假名与全部双字节区）。 */
function getCp932EncodeMap() {
  if (!cachedCp932EncodeMap) {
    cachedCp932EncodeMap = buildDbcsEncodeMap(
      DECODER_CP932_LOOSE,
      [
        [0x81, 0x9f],
        [0xe0, 0xfc],
      ],
      0xfc,
      [0xa1, 0xdf],
    );
  }
  return cachedCp932EncodeMap;
}

/** 将文本按指定反向映射表严格编码，遇非 BMP 或不可表示字符立即抛错。 */
function encodeWithMap(text, map, encodingLabel) {
  if (typeof text !== "string") {
    throw new Error(`待编码的 ${encodingLabel} 内容必须是字符串`);
  }
  const out = []; // 累积原始字节，最后一次性构造 Buffer
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i);
    if (cp > 0xffff) {
      throw new Error(
        `${encodingLabel} 不支持非 BMP 字符 U+${cp.toString(16).toUpperCase()}（位置 ${i}）`,
      );
    }
    if (cp < 0x80) {
      out.push(cp); // ASCII 单字节直出
      continue;
    }
    const ch = text[i];
    const bytes = map.get(ch);
    if (!bytes) {
      throw new Error(
        `${encodingLabel} 无法编码字符「${ch}」(U+${cp.toString(16).toUpperCase().padStart(4, "0")})（位置 ${i}）`,
      );
    }
    for (let j = 0; j < bytes.length; j++) out.push(bytes[j]);
  }
  return Buffer.from(out);
}

/** 判断字节在 S-表达式中是否为空白或结构分隔符（全部严格小于 0x40，永不与 DBCS 尾字节冲突）。 */
function isSexprDelimiter(b) {
  return (
    b === 0x20 || // 空格
    b === 0x09 || // \t
    b === 0x0d || // \r
    b === 0x0a || // \n
    b === 0x28 || // (
    b === 0x29 || // )
    b === 0x22 || // "
    b === 0x3b // ;
  );
}

/** 判断偏移处是否为合法 DBCS 双字节对（仅用于引号外 `#\x` 字符字面量步进）。 */
function isDbcsPairAt(buf, i) {
  if (i + 1 >= buf.length) return false;
  const hi = buf[i];
  const lo = buf[i + 1];
  return hi >= 0x81 && hi <= 0xfe && lo >= BRUNS.trailMin && lo <= 0xfe && lo !== BRUNS.trailDel;
}

/** 校验字形格 `(col, row)` 未超出点阵图集网格范围。 */
function assertCellInBounds(font, col, row) {
  if (
    !Number.isInteger(col) ||
    !Number.isInteger(row) ||
    col < 0 ||
    col >= font.cols ||
    row < 0 ||
    row >= font.rows
  ) {
    throw new Error(`字形格越界: (${col}, ${row}) 超出 ${font.cols}x${font.rows}`);
  }
}

// ---------------------------------------------------------------------------
// 1. EENZ / EENC / 明文容器原语
// ---------------------------------------------------------------------------

/**
 * 按魔数识别 Bruns 资源封装格式。
 * @returns {"eenz" | "eenc" | "plain"}
 */
export function detectContainer(input) {
  const buf = toBuffer(input, "资源数据");
  if (buf.length >= BRUNS.headerSize) {
    const magic = buf.subarray(0, 4); // 首 4 字节容器魔数
    if (magic.equals(BRUNS.eenzMagic)) return "eenz";
    if (magic.equals(BRUNS.eencMagic)) return "eenc";
  }
  return "plain";
}

/**
 * 解包 `EENZ` / `EENC` 或直通明文资源，强校验解压/解密后长度与头字段一致。
 * @returns {{ format: "eenz" | "eenc" | "plain", data: Buffer }}
 */
export function unpackResource(input) {
  const buf = toBuffer(input, "资源数据");
  const format = detectContainer(buf); // 识别结果决定后续解包分支
  if (format === "plain") {
    return { format: "plain", data: Buffer.from(buf) };
  }
  const origLen = buf.readUInt32LE(4); // 容器头声明的明文字节长度
  const payload = buf.subarray(BRUNS.headerSize); // 8B 头之后的加密载荷
  if (format === "eenc") {
    if (payload.length !== origLen) {
      throw new Error(`EENC 载荷长度不匹配: 头声明 ${origLen} 字节，实际 ${payload.length} 字节`);
    }
    return { format: "eenc", data: xorPayload(payload, origLen) };
  }
  const zdata = xorPayload(payload, origLen); // 异或还原后的 zlib 压缩流
  let plain; // 解压后的明文缓冲
  try {
    plain = inflateSync(zdata);
  } catch (err) {
    throw new Error(`EENZ zlib 解压失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (plain.length !== origLen) {
    throw new Error(`EENZ 解压长度不匹配: 头声明 ${origLen} 字节，实际 ${plain.length} 字节`);
  }
  return { format: "eenz", data: plain };
}

/** 按指定封装格式（`"eenz"` / `"eenc"` / `"plain"`）保真打包资源。 */
export function packResource(plainInput, format, options = {}) {
  const plain = toBuffer(plainInput, "明文数据");
  if (format === "plain") return Buffer.from(plain);
  if (format !== "eenz" && format !== "eenc") {
    throw new Error(`未知的 Bruns 资源封装格式: ${String(format)}`);
  }
  const header = Buffer.allocUnsafe(BRUNS.headerSize); // 4B magic + 4B uint32le origLen
  (format === "eenz" ? BRUNS.eenzMagic : BRUNS.eencMagic).copy(header, 0);
  header.writeUInt32LE(plain.length >>> 0, 4);
  const body =
    format === "eenz"
      ? deflateSync(plain, { level: options.level ?? BRUNS.defaultZlibLevel })
      : plain; // EENZ 先压缩再异或，EENC 直接异或明文
  return Buffer.concat([header, xorPayload(body, plain.length)]);
}

// ---------------------------------------------------------------------------
// 2. 零依赖编码与 S-表达式字节级扫描 / 原地替换
// ---------------------------------------------------------------------------

/** 将文本严格编码为 `GBK`（`CP936`），遇不可表示字符立即抛错。 */
export function encodeGbk(text) {
  return encodeWithMap(text, getGbkEncodeMap(), "GBK");
}

/** 将文本严格编码为 `CP932`，遇不可表示字符立即抛错。 */
export function encodeCp932(text) {
  return encodeWithMap(text, getCp932EncodeMap(), "CP932");
}

/** 将 `CP932` 字节严格解码为字符串，遇非法字节序列抛错。 */
export function decodeCp932(input) {
  return DECODER_CP932_FATAL.decode(toBuffer(input, "CP932 字节"));
}

/** 将 `GBK` 字节严格解码为字符串，遇非法字节序列抛错。 */
export function decodeGbk(input) {
  return DECODER_GBK_FATAL.decode(toBuffer(input, "GBK 字节"));
}

/**
 * 字节级扫描 A3 脚本（`.bso`）或 `*.cfg` 的 S-表达式双引号字符串字面量。
 * 准确跳过 `;` 行注释与引号外 `#\x` 字符字面量；兼容 `CP932`、`GBK` 及点阵替身混编文件。
 *
 * @returns {Array<{
 *   start: number,
 *   end: number,
 *   contentStart: number,
 *   contentEnd: number,
 *   rawBytes: Buffer,
 *   line: number,
 *   head: string | null,
 *   funcId: number | null,
 *   argIndex: number, // 列表内去点号 `.` 后的 0-based 项序号（0 为 head；如 call-user-func 7002 标题为 2、文件名为 3）
 *   dotted: boolean,
 *   parentHeads: string[],
 * }>}
 */
export function scanSexprStrings(input) {
  const buf = toBuffer(input, "S-表达式字节");
  const strings = []; // 扫描出的全部双引号字符串记录
  const stack = []; // 嵌套 S-表达式列表帧栈，用于还原上下文路径与参数序号
  let line = 1; // 当前 1-based 行号
  let i = 0; // 当前字节扫描游标

  /** 将扫描到的普通原子登记到当前列表帧的 head / firstArg 与项计数。 */
  const recordAtom = (atom) => {
    const frame = stack.length > 0 ? stack[stack.length - 1] : null;
    if (!frame) return;
    if (frame.itemCount === 0) frame.head = atom;
    else if (frame.itemCount === 1 && !frame.dotted) frame.firstArg = atom;
    frame.itemCount++;
  };

  while (i < buf.length) {
    const b = buf[i];

    // 引号外行注释：; 直到换行符前
    if (b === 0x3b) {
      while (i < buf.length && buf[i] !== 0x0a) i++;
      continue;
    }

    // 空白与换行
    if (b === 0x20 || b === 0x09 || b === 0x0d) {
      i++;
      continue;
    }
    if (b === 0x0a) {
      line++;
      i++;
      continue;
    }

    // 左括号：推进父列表项计数并压入新列表帧
    if (b === 0x28) {
      if (stack.length > 0) stack[stack.length - 1].itemCount++;
      stack.push({ head: null, firstArg: null, itemCount: 0, dotted: false, openLine: line });
      i++;
      continue;
    }

    // 右括号：闭合当前列表帧
    if (b === 0x29) {
      if (stack.length === 0) {
        throw new Error(`S-表达式第 ${line} 行出现多余的闭合括号 ')'`);
      }
      stack.pop();
      i++;
      continue;
    }

    // 双引号字符串字面量：引擎词法器在引号内不处理反斜杠转义，且 `"`(0x22) 与 `\n`(0x0A) 均 < 0x40，
    // 绝不与 CP932/GBK 尾字节（>= 0x40）冲突，逐字节扫描即可精确闭合。
    if (b === 0x22) {
      const start = i; // 左引号偏移
      const startLine = line; // 字符串起始行号
      const contentStart = i + 1; // 内容起始偏移
      i++;
      let closed = false; // 是否匹配到闭合右引号
      while (i < buf.length) {
        const cb = buf[i];
        if (cb === 0x0a) line++;
        if (cb === 0x22) {
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error(`S-表达式第 ${startLine} 行的双引号字符串未闭合`);
      }
      const contentEnd = i; // 内容结束偏移（不含右引号）
      const end = i + 1; // 右引号后的偏移
      i = end;

      const frame = stack.length > 0 ? stack[stack.length - 1] : null; // 所在最内层列表帧
      let argIndex = 0; // 所在列表去点号 `.` 后的 0-based 项序号（0 为 head）
      if (frame) {
        argIndex = frame.itemCount;
        frame.itemCount++;
      }
      const head = frame ? frame.head : null; // 所在列表首原子名
      const funcId =
        head === "a3:call-user-func" && frame?.firstArg !== null && /^\d+$/.test(frame.firstArg)
          ? Number.parseInt(frame.firstArg, 10)
          : null; // `a3:call-user-func` 的纯数字函数编号
      const parentHeads = stack.map((f) => f.head).filter((h) => h !== null); // 由外向内的父级列表头链

      strings.push({
        start,
        end,
        contentStart,
        contentEnd,
        rawBytes: buf.subarray(contentStart, contentEnd),
        line: startLine,
        head,
        funcId,
        argIndex,
        dotted: Boolean(frame?.dotted),
        parentHeads,
      });
      continue;
    }

    // 引号外 `#\x` 字符字面量（如 `#\"`、`#\(`）：整体当作单个原子跳过，防止误触发引号/括号
    if (b === 0x23 && i + 2 < buf.length && buf[i + 1] === 0x5c) {
      const atomStart = i;
      i += isDbcsPairAt(buf, i + 2) ? 4 : 3;
      recordAtom(buf.subarray(atomStart, i).toString("latin1"));
      continue;
    }

    // 普通原子（符号 / 数字 / 点号 `.`）：分隔符全部 < 0x40，逐字节扫描到分隔符即止
    const atomStart = i;
    while (i < buf.length && !isSexprDelimiter(buf[i])) i++;
    const atom = buf.subarray(atomStart, i).toString("latin1"); // 原始单字节保真符号文本
    if (atom === ".") {
      if (stack.length > 0) stack[stack.length - 1].dotted = true; // 点对列表不递增 itemCount，使值保持在 argIndex === 1
    } else {
      recordAtom(atom);
    }
  }

  if (stack.length > 0) {
    throw new Error(
      `S-表达式存在 ${stack.length} 个未闭合的左括号（首个位于第 ${stack[0].openLine} 行）`,
    );
  }
  return strings;
}

/**
 * 按精确字节区间原地替换缓冲区片段，校验无越界、无重叠，确保未改动区域逐字节零变化。
 * @param {Buffer|Uint8Array} origInput
 * @param {Array<{ start: number, end: number, replacement: Buffer|Uint8Array }>} patches
 */
export function applyBytePatches(origInput, patches) {
  const orig = toBuffer(origInput, "原始字节缓冲");
  if (!Array.isArray(patches) || patches.length === 0) {
    return Buffer.from(orig);
  }
  // 校验区间边界并归一化替换字节，再按起始偏移升序检查重叠并顺序拼接。
  const normalized = patches.map((p, idx) => {
    const { start, end } = p;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > orig.length
    ) {
      throw new Error(`补丁 #${idx} 区间 [${start}, ${end}) 超出文件边界 [0, ${orig.length}]`);
    }
    return { start, end, replacement: toBuffer(p.replacement, `补丁 #${idx} 替换字节`) };
  });
  normalized.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i].start < normalized[i - 1].end) {
      throw new Error(
        `补丁区间重叠: [${normalized[i - 1].start}, ${normalized[i - 1].end}) 与 [${normalized[i].start}, ${normalized[i].end})`,
      );
    }
  }
  const parts = []; // 原样切片与替换字节交错数组
  let cursor = 0; // 已消费的原缓冲偏移
  for (const p of normalized) {
    if (p.start > cursor) parts.push(orig.subarray(cursor, p.start));
    parts.push(p.replacement);
    cursor = p.end;
  }
  if (cursor < orig.length) parts.push(orig.subarray(cursor));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// 3. CP932 ∩ CP936 双边安全点阵码位与全在用统一重绘规划
// ---------------------------------------------------------------------------

/**
 * 按单个码位计算其在 4 套互斥点阵图集中的 `{ bank, col, row }` 网格坐标。
 * 支持半角 `0x20..0x7F`（`bank = 3`）及全角 `0x8140..0x8FFF`（`bank = 0`）、
 * `0x9040..0x9FFF`（`bank = 1`）、`0xE040..0xEFFF`（`bank = 2`）。
 */
export function getGlyphGridPos(code) {
  if (!Number.isInteger(code) || code < 0) {
    throw new Error(`非法点阵码位: ${String(code)}`);
  }
  if (code <= 0xff) {
    const half = FONT_BANKS[3]; // ff_03 半角区段（0x20..0x7F）
    if (code < half.baseLead || code > half.endLead) {
      throw new Error(`半角码位 0x${code.toString(16)} 超出 ff_03 范围 [0x20, 0x7F]`);
    }
    const idx = code - half.baseLead; // 0-based 半角格序号
    return { bank: 3, col: idx & 0x0f, row: idx >> 4 };
  }
  const lead = (code >> 8) & 0xff; // 双字节高字节
  const trail = code & 0xff; // 双字节低字节
  const spec = FONT_BANKS.find((b) => !b.halfwidth && lead >= b.baseLead && lead <= b.endLead);
  if (!spec || code > 0xffff) {
    throw new Error(`全角码位 0x${code.toString(16)} 不在点阵图集 ff_00..02 区间内`);
  }
  if (trail < BRUNS.trailMin || trail > BRUNS.trailMax) {
    throw new Error(`全角码位尾字节 0x${trail.toString(16)} 超出网格范围 [0x40, 0xFF]`);
  }
  const lowOff = trail - BRUNS.trailMin; // 低字节相对 0x40 偏移（0..191）
  return {
    bank: spec.bank,
    col: lowOff & 0x0f,
    row: (lead - spec.baseLead) * BRUNS.bmpRowsPerLead + (lowOff >> 4),
  };
}

/**
 * 返回 Bruns 点阵字库（`ff_00` / `ff_01` / `ff_02`）全部双边安全双字节码位表（共 7,325 格）。
 * 已剔除全角空格 `0x8140` 与 10 个 CP932 同码点碰撞副槽；经实证 100% 为 `CP936` 严格子集。
 */
export function getBitmapCodeTable() {
  if (cachedBitmapTable) return cachedBitmapTable;
  const entries = []; // 全部 7,325 条安全码位规格
  const charToNative = new Map(); // 原生 CP932 字符 -> 码位项
  const codeToEntry = new Map(); // 16-bit 码位 -> 码位项
  const pair = new Uint8Array(2);

  for (const spec of FONT_BANKS) {
    if (spec.halfwidth) continue;
    for (let lead = spec.baseLead; lead <= spec.endLead; lead++) {
      pair[0] = lead;
      for (let trail = BRUNS.trailMin; trail <= BRUNS.trailMax; trail++) {
        const code = (lead << 8) | trail;
        if (code === BRUNS.spaceFullwidth || COLLISION_EXCLUDED_CODES.has(code)) continue;
        pair[1] = trail;
        const ch = DECODER_CP932_LOOSE.decode(pair);
        if (ch.length !== 1 || ch === "\uFFFD") continue; // 跳过非合法双字节 CP932 组合
        const pos = getGlyphGridPos(code);
        const entry = Object.freeze({
          bank: spec.bank,
          lead,
          trail,
          code,
          col: pos.col,
          row: pos.row,
          nativeChar: ch,
          bytes: Buffer.from([lead, trail]),
        });
        entries.push(entry);
        charToNative.set(ch, entry);
        codeToEntry.set(code, entry);
      }
    }
  }

  cachedBitmapTable = Object.freeze({ entries: Object.freeze(entries), charToNative, codeToEntry });
  return cachedBitmapTable;
}

/**
 * 为点阵通道文本规划码位映射与「全在用字符统一重绘」清单。
 *
 * 固定编码策略（彻底消除同句字体大小与风格割裂）：
 * - ASCII `0x00..0x7F` 直通 `ff_03`；全角空格 `\u3000` 直出 `0x81 0x40` 且不进入 `redrawList`；
 * - 原生位于双边安全区的在用字保留原码位，且默认全部进入 `redrawList` 原地统一重绘；
 * - 缺失字符按 `ff_02 (E1..EF -> E0) -> ff_01 -> ff_00` 从空闲安全槽分配，主动避开 `0x5C` 尾字节与 `reservedCodes`。
 *
 * @param {string | Iterable<string>} usedCharsInput 点阵通道待写回文本或去重字符集
 * @param {{ redrawNative?: boolean, reservedCodes?: Iterable<number> }} [options]
 */
export function allocateBitmapCharset(usedCharsInput, options = {}) {
  const { redrawNative = true, reservedCodes = [] } = options;
  const table = getBitmapCodeTable();

  // 收集并按 Unicode 码点排序去重，确保多次构建的码位分配完全确定。
  const uniqueChars = new Set(); // 点阵通道去重字符集
  if (typeof usedCharsInput === "string") {
    for (const ch of usedCharsInput) uniqueChars.add(ch);
  } else if (usedCharsInput && typeof usedCharsInput[Symbol.iterator] === "function") {
    for (const item of usedCharsInput) {
      if (typeof item !== "string") throw new Error("usedCharsInput 元素必须是字符串");
      for (const ch of item) uniqueChars.add(ch);
    }
  } else {
    throw new Error("usedCharsInput 必须是字符串或字符可迭代集合");
  }

  const charToSlot = new Map(); // 字符 -> 分配槽位规格
  const codeToChar = new Map(); // 16-bit 码位 -> 映射字符
  const occupiedCodes = new Set(reservedCodes); // 已占用与调用方保留保护的码位集
  const needAlloc = []; // 不在原生安全表内、需新分配空闲槽的字符列表

  /** 登记一个已定格的点阵字符映射，并同步标记码位占用。 */
  const registerSlot = (ch, entry, reusedOriginal) => {
    const slot = Object.freeze({
      char: ch,
      bank: entry.bank,
      lead: entry.lead,
      trail: entry.trail,
      code: entry.code,
      col: entry.col,
      row: entry.row,
      bytes: entry.bytes,
      reusedOriginal,
    });
    charToSlot.set(ch, slot);
    codeToChar.set(slot.code, ch);
    occupiedCodes.add(slot.code);
  };

  for (const ch of [...uniqueChars].sort((a, b) => a.codePointAt(0) - b.codePointAt(0))) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff) {
      throw new Error(
        `点阵字库不支持非 BMP 字符 U+${cp.toString(16).toUpperCase()}（请改写为 BMP 字符）`,
      );
    }
    if (cp < 0x80 || ch === "\u3000") continue; // ASCII 走 ff_03，全角空格直出 0x8140

    const native = table.charToNative.get(ch);
    if (native) registerSlot(ch, native, true);
    else needAlloc.push(ch);
  }

  // 构建空闲安全槽池：优先占用生僻区 ff_02 (E1..EF -> E0)，其次 ff_01、ff_00，避开 0x5C 尾字节。
  const bank2 = table.entries.filter((e) => e.bank === 2);
  const candidateEntries = [
    ...bank2.filter((e) => e.lead >= 0xe1),
    ...bank2.filter((e) => e.lead === 0xe0),
    ...table.entries.filter((e) => e.bank === 1),
    ...table.entries.filter((e) => e.bank === 0),
  ];
  const freePool = candidateEntries.filter(
    (e) => !occupiedCodes.has(e.code) && e.trail !== BRUNS.trailBackslash,
  );
  if (needAlloc.length > freePool.length) {
    throw new Error(
      `点阵安全槽位不足: 需要分配 ${needAlloc.length} 个新字形，但剩余可用安全槽仅 ${freePool.length} 个`,
    );
  }

  for (let i = 0; i < needAlloc.length; i++) {
    registerSlot(needAlloc[i], freePool[i], false);
  }

  const redrawList = [...charToSlot.values()]
    .filter((s) => redrawNative || !s.reusedOriginal)
    .sort((a, b) => a.bank - b.bank || a.row - b.row || a.col - b.col); // 按图集与行列有序输出待重绘清单
  const banksTouched = [...new Set(redrawList.map((s) => s.bank))].sort((a, b) => a - b); // 本次需写回的图集编号
  const reusedCount = charToSlot.size - needAlloc.length; // 沿用原生码位的在用字符数
  const allocatedCount = needAlloc.length; // 新分配安全槽的缺失字符数

  /** 将点阵显示文本编码为目标字节，遇非 BMP 或未映射字符立即抛错。 */
  function encode(text) {
    if (typeof text !== "string") throw new Error("待编码的点阵文本必须是字符串");
    const out = [];
    for (let i = 0; i < text.length; i++) {
      const cp = text.codePointAt(i);
      if (cp > 0xffff) {
        throw new Error(`点阵文本含非 BMP 字符 U+${cp.toString(16).toUpperCase()}（位置 ${i}）`);
      }
      if (cp < 0x80) {
        out.push(cp);
        continue;
      }
      const ch = text[i];
      if (ch === "\u3000") {
        out.push(0x81, 0x40);
        continue;
      }
      const slot = charToSlot.get(ch);
      if (!slot) {
        throw new Error(
          `点阵映射表缺少字符「${ch}」(U+${cp.toString(16).toUpperCase().padStart(4, "0")})（位置 ${i}）`,
        );
      }
      out.push(slot.lead, slot.trail);
    }
    return Buffer.from(out);
  }

  /** 将点阵字节流逆向解码为逻辑文本；`strict: false` 时对未重映射码位回退原 CP932 表。 */
  function decode(input, decodeOptions = {}) {
    const strict = decodeOptions.strict ?? true; // 严格模式禁止出现未登记到本次映射的码位
    const buf = toBuffer(input, "点阵字节流");
    let out = "";
    let i = 0;
    while (i < buf.length) {
      const b0 = buf[i];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        i++;
        continue;
      }
      if (i + 1 >= buf.length) {
        throw new Error(`点阵字节流尾部存在截断的孤立前导字节 0x${b0.toString(16)}`);
      }
      const code = (b0 << 8) | buf[i + 1];
      i += 2;
      if (code === BRUNS.spaceFullwidth) {
        out += "\u3000";
        continue;
      }
      const mapped = codeToChar.get(code);
      if (mapped !== undefined) {
        out += mapped;
        continue;
      }
      if (!strict) {
        const native = table.codeToEntry.get(code);
        if (native) {
          out += native.nativeChar;
          continue;
        }
      }
      throw new Error(
        `点阵字节流包含未映射码位 0x${code.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
    return out;
  }

  return Object.freeze({
    charToSlot,
    codeToChar,
    redrawList: Object.freeze(redrawList),
    banksTouched: Object.freeze(banksTouched),
    reusedCount,
    allocatedCount,
    totalSlots: charToSlot.size,
    encode,
    decode,
  });
}

// ---------------------------------------------------------------------------
// 4. 4bpp 线性灰度点阵字库 BMP 原语
// ---------------------------------------------------------------------------

/** 解析已解包的 Bruns 4bpp 线性灰度点阵 BMP（若传入未解包容器会明确抛错）。 */
export function parseFontBmp(input) {
  const buf = toBuffer(input, "点阵 BMP 数据");
  if (detectContainer(buf) !== "plain") {
    throw new Error("传入了未解包的 EENZ/EENC 数据，请先调用 unpackResource() 解包后再解析 BMP");
  }
  if (buf.length < BRUNS.bmpHeaderSize) {
    throw new Error(`BMP 文件过短: 仅 ${buf.length} 字节（至少需要 ${BRUNS.bmpHeaderSize} 字节）`);
  }
  if (buf.readUInt16LE(0) !== BRUNS.bmpSignature) {
    throw new Error("无效的 BMP 签名（缺少 'BM'）");
  }

  // 解析 BITMAPFILEHEADER + BITMAPINFOHEADER 关键字段并校验 Bruns 固定 4bpp 规格。
  const pixelOffset = buf.readUInt32LE(10); // bfOffBits（固定 118）
  const infoSize = buf.readUInt32LE(14); // biSize（固定 40）
  const width = buf.readInt32LE(18); // biWidth（像素宽）
  const height = buf.readInt32LE(22); // biHeight（正数表示 bottom-up 扫描）
  const planes = buf.readUInt16LE(26); // biPlanes（固定 1）
  const bitCount = buf.readUInt16LE(28); // biBitCount（固定 4bpp）
  const compression = buf.readUInt32LE(30); // biCompression（固定 0 = BI_RGB）

  if (pixelOffset !== BRUNS.bmpHeaderSize || infoSize !== BRUNS.bmpInfoSize) {
    throw new Error(
      `不支持的 Bruns BMP 头结构: pixelOffset=${pixelOffset}, infoSize=${infoSize}（期望 118 / 40）`,
    );
  }
  if (planes !== 1 || bitCount !== BRUNS.bmpBitCount || compression !== 0) {
    throw new Error(
      `不支持的 Bruns BMP 像素格式: planes=${planes}, bpp=${bitCount}, comp=${compression}（期望 1 / 4 / 0）`,
    );
  }
  if (width <= 0 || height <= 0) {
    throw new Error(`Bruns BMP 必须为正尺寸 bottom-up 图: ${width}x${height}`);
  }

  // 校验 16 级线性灰度调色板：每个 BGR0 项须严格等于 i * 17（0..255）。
  for (let i = 0; i < BRUNS.bmpPaletteCount; i++) {
    const off = BRUNS.bmpPaletteOffset + i * 4;
    const expected = i * BRUNS.bmpGrayStep;
    if (buf[off] !== expected || buf[off + 1] !== expected || buf[off + 2] !== expected) {
      throw new Error(
        `BMP 调色板索引 #${i} 偏离线性灰度 (${buf[off]},${buf[off + 1]},${buf[off + 2]} != ${expected})`,
      );
    }
  }

  // 按 16 列网格与 4 段图集行数规律推断单格宽高（通吃 12/16/24/32/48/64px 等全部偶数格宽）。
  if (width % BRUNS.bmpCols !== 0) {
    throw new Error(`Bruns 点阵字库宽度必须是 16 的倍数: ${width}x${height}`);
  }
  const cellW = width / BRUNS.bmpCols; // 单字形格像素宽度（4bpp 要求为 >= 2 的偶数）
  if (cellW < 2 || cellW % 2 !== 0) {
    throw new Error(`Bruns 4bpp 点阵单格宽度必须为 >=2 的偶数像素: cellW=${cellW}`);
  }
  const fullRows0 = FONT_BANKS[0].rows; // ff_00 固定 180 行
  const fullRows12 = FONT_BANKS[1].rows; // ff_01 / ff_02 固定 192 行
  const halfRows = FONT_BANKS[3].rows; // ff_03 半角图集固定 6 行（单格高宽比 2:1）
  let cellH; // 单字形格像素高度
  let rows; // 图集总网格行数
  if (height === cellW * fullRows0 || height === cellW * fullRows12) {
    cellH = cellW;
    rows = height / cellH;
  } else if (height === cellW * 2 * halfRows) {
    cellH = cellW * 2;
    rows = halfRows;
  } else {
    throw new Error(`未识别的 Bruns 点阵字库尺寸: ${width}x${height}`);
  }

  const stride = Math.ceil((width * BRUNS.bmpBitCount) / 32) * 4; // BMP 标准 4 字节对齐行步长
  const expectedPixelBytes = stride * height; // 像素区总字节数
  if (buf.length < BRUNS.bmpHeaderSize + expectedPixelBytes) {
    throw new Error(
      `BMP 像素区截断: 实际 ${buf.length - BRUNS.bmpHeaderSize} 字节，期望至少 ${expectedPixelBytes} 字节`,
    );
  }

  return {
    width,
    height,
    stride,
    cellW,
    cellH,
    cols: BRUNS.bmpCols,
    rows,
    headerBuf: Buffer.from(buf.subarray(0, BRUNS.bmpHeaderSize)), // 保留原 118B 头实现零改动逐字节往返
    pixelData: Buffer.from(
      buf.subarray(BRUNS.bmpHeaderSize, BRUNS.bmpHeaderSize + expectedPixelBytes),
    ),
    tailBytes: Buffer.from(buf.subarray(BRUNS.bmpHeaderSize + expectedPixelBytes)), // 保留尾部补齐字节
  };
}

/** 从已解析的 4bpp BMP 读取指定格子的顶向下 8bpp 灰度像素（`Uint8Array(cellW * cellH)`）。 */
export function readGlyphPixels(font, col, row) {
  assertCellInBounds(font, col, row);
  const out = new Uint8Array(font.cellW * font.cellH); // 顶向下 8bpp 线性灰度缓冲
  const byteX = (col * font.cellW) >> 1; // 4bpp 每字节存 2 像素，起始列字节偏移
  const yBase = row * font.cellH; // 逻辑顶向下起始行像素

  for (let dy = 0; dy < font.cellH; dy++) {
    const bmpRow = font.height - 1 - (yBase + dy); // BMP 为 bottom-up 存储，翻转行号
    const rowOff = bmpRow * font.stride + byteX;
    const dstOff = dy * font.cellW;
    for (let dx = 0; dx < font.cellW; dx += 2) {
      const packed = font.pixelData[rowOff + (dx >> 1)]; // 高 4 位为左像素 dx，低 4 位为右像素 dx+1
      out[dstOff + dx] = ((packed >> 4) & 0x0f) * BRUNS.bmpGrayStep;
      out[dstOff + dx + 1] = (packed & 0x0f) * BRUNS.bmpGrayStep;
    }
  }
  return out;
}

/** 将顶向下 8bpp 灰度像素（0..255）按 `(v + 8) / 17` 统一量化写入指定 4bpp 网格。 */
export function writeGlyphPixels(font, col, row, gray8) {
  assertCellInBounds(font, col, row);
  const expectedLen = font.cellW * font.cellH;
  if (!gray8 || gray8.length !== expectedLen) {
    throw new Error(`字形像素数组长度错误: 收到 ${gray8?.length ?? 0}，期望 ${expectedLen}`);
  }
  const byteX = (col * font.cellW) >> 1; // 起始列字节偏移
  const yBase = row * font.cellH; // 逻辑顶向下起始行像素

  for (let dy = 0; dy < font.cellH; dy++) {
    const bmpRow = font.height - 1 - (yBase + dy); // bottom-up 存储行翻转
    const rowOff = bmpRow * font.stride + byteX;
    const srcOff = dy * font.cellW;
    for (let dx = 0; dx < font.cellW; dx += 2) {
      const n0 = Math.min(
        15,
        Math.max(0, Math.floor((gray8[srcOff + dx] + BRUNS.bmpQuantRound) / BRUNS.bmpGrayStep)),
      ); // 左像素 4bpp 索引（写入高 4 位）
      const n1 = Math.min(
        15,
        Math.max(0, Math.floor((gray8[srcOff + dx + 1] + BRUNS.bmpQuantRound) / BRUNS.bmpGrayStep)),
      ); // 右像素 4bpp 索引（写入低 4 位）
      font.pixelData[rowOff + (dx >> 1)] = (n0 << 4) | n1;
    }
  }
}

/** 重建完整 4bpp BMP 字节流（保留原 118B 头与尾补齐字节，零改动往返逐字节一致）。 */
export function buildFontBmp(font) {
  return Buffer.concat([font.headerBuf, font.pixelData, font.tailBytes]);
}

// ---------------------------------------------------------------------------
// 5. 独立只读校验器
// ---------------------------------------------------------------------------

/**
 * 独立校验落盘资源容器（`EENZ` / `EENC` / 明文）完整性与封装一致性。
 * @returns {{ format: "eenz" | "eenc" | "plain", plainSize: number, plainBuf: Buffer }}
 */
export function verifyResource(outInput, origInput = null, options = {}) {
  const actual = unpackResource(toBuffer(outInput, "待校验资源"));
  const expectedFormat = options.expectedFormat ?? (origInput ? detectContainer(origInput) : null);
  if (expectedFormat && actual.format !== expectedFormat) {
    throw new Error(`资源封装格式漂移: 期望 ${expectedFormat}，实际 ${actual.format}`);
  }
  if (options.expectUnchanged) {
    if (!origInput) throw new Error("启用 expectUnchanged 校验时必须提供 origInput");
    const orig = unpackResource(origInput);
    if (!actual.data.equals(orig.data)) {
      throw new Error("未声明改动的资源内容与原件不一致");
    }
  }
  return { format: actual.format, plainSize: actual.data.length, plainBuf: actual.data };
}

/**
 * 独立只读校验落盘点阵字库 BMP（支持直接传原始 BMP 或 EENZ 封装）。
 * 断言封装格式、头与调色板完整、全部期望改动格非全黑（`allowBlankCells` 除外），
 * 以及传入 `expectedCells`（含空数组 `[]`）时未声明格与原图逐字节一致。
 */
export function verifyFontBmp(outInput, origInput = null, options = {}) {
  const outRes = verifyResource(outInput, origInput, { expectedFormat: options.expectedFormat });
  const outFont = parseFontBmp(outRes.plainBuf);
  const hasExpectedCells = options.expectedCells != null; // 显式传入集合（含 []）时严格限制改动范围
  const expectedCells = options.expectedCells ?? [];
  const allowBlankKeys = new Set((options.allowBlankCells ?? []).map((c) => `${c.col},${c.row}`));
  const expectedKeys = new Set(); // 允许改动的格坐标集合

  for (const cell of expectedCells) {
    const key = `${cell.col},${cell.row}`;
    expectedKeys.add(key);
    const pixels = readGlyphPixels(outFont, cell.col, cell.row);
    let maxVal = 0; // 单格最高灰度值，全 0 表示全黑空白
    for (let i = 0; i < pixels.length; i++) {
      if (pixels[i] > maxVal) maxVal = pixels[i];
    }
    if (maxVal === 0 && !allowBlankKeys.has(key)) {
      throw new Error(`目标字形格 (${cell.col}, ${cell.row}) 全黑空白（疑似缺字或未写入）`);
    }
  }

  let changedCells = 0; // 实际发生像素变动的字形格总数
  if (origInput) {
    const origFont = parseFontBmp(unpackResource(origInput).data);
    if (
      outFont.width !== origFont.width ||
      outFont.height !== origFont.height ||
      !outFont.headerBuf.equals(origFont.headerBuf) ||
      !outFont.tailBytes.equals(origFont.tailBytes)
    ) {
      throw new Error("字库 BMP 头、尺寸或尾字节与原件不一致");
    }
    // 像素区完全一致时 O(1) 短路；否则按格切片直比，定位非目标格污染。
    if (!outFont.pixelData.equals(origFont.pixelData)) {
      const cellBytesX = outFont.cellW >> 1; // 单格单行 4bpp 字节数
      for (let row = 0; row < outFont.rows; row++) {
        const yBase = row * outFont.cellH;
        for (let col = 0; col < outFont.cols; col++) {
          const byteX = (col * outFont.cellW) >> 1;
          let diff = false;
          for (let dy = 0; dy < outFont.cellH; dy++) {
            const off = (outFont.height - 1 - (yBase + dy)) * outFont.stride + byteX;
            if (
              !outFont.pixelData
                .subarray(off, off + cellBytesX)
                .equals(origFont.pixelData.subarray(off, off + cellBytesX))
            ) {
              diff = true;
              break;
            }
          }
          if (diff) {
            changedCells++;
            if (hasExpectedCells && !expectedKeys.has(`${col},${row}`)) {
              throw new Error(`非目标字形格 (${col}, ${row}) 发生意外修改`);
            }
          }
        }
      }
    }
  }

  return {
    format: outRes.format,
    width: outFont.width,
    height: outFont.height,
    cellW: outFont.cellW,
    cellH: outFont.cellH,
    checkedCells: expectedCells.length,
    changedCells,
  };
}

/**
 * 独立只读校验落盘 `.bso` / `*.cfg` 文件（支持自动解包 EENZ 并校验封装一致性）。
 * 断言括号与引号闭合、单串长度合规、双通道解码严格通过，以及非字符串结构字节零污染。
 */
export function verifySexprBytes(outInput, origInput = null, options = {}) {
  const {
    bitmapCodec = null,
    nativeEncoding = "gbk",
    isNativeString = null,
    legacy2007 = false,
    strictBitmap = null,
    expectedFormat = null,
  } = options;

  const outRes = verifyResource(outInput, origInput, { expectedFormat });
  const outStrings = scanSexprStrings(outRes.plainBuf);
  const origPlain = origInput ? unpackResource(origInput).data : null;
  const origStrings = origPlain ? scanSexprStrings(origPlain) : null;
  const useStrictBitmap = strictBitmap ?? Boolean(origStrings); // 有原件对比时已改串默认严格校验

  if (origStrings && outStrings.length !== origStrings.length) {
    throw new Error(
      `字符串字面量总数漂移: 原件 ${origStrings.length} 个，产物 ${outStrings.length} 个`,
    );
  }

  let changedStrings = 0; // 与原件字节不同的字符串总数
  for (let idx = 0; idx < outStrings.length; idx++) {
    const s = outStrings[idx];
    const unchanged = Boolean(origStrings && s.rawBytes.equals(origStrings[idx].rawBytes));
    if (origStrings && !unchanged) changedStrings++;

    const isNative = typeof isNativeString === "function" ? Boolean(isNativeString(s, idx)) : false;
    let decoded; // 解码后用于长度与合法性检查的逻辑文本
    if (unchanged) {
      decoded = decodeCp932(s.rawBytes); // 未改动原串按 CP932 校验，避免误伤保留日文或杂项字符
    } else if (isNative) {
      decoded = nativeEncoding === "cp932" ? decodeCp932(s.rawBytes) : decodeGbk(s.rawBytes);
    } else if (bitmapCodec) {
      decoded = bitmapCodec.decode(s.rawBytes, { strict: useStrictBitmap });
    } else {
      decoded = decodeCp932(s.rawBytes);
    }

    if (decoded.length > BRUNS.maxStringChars) {
      throw new Error(
        `第 ${s.line} 行字符串长度 ${decoded.length} 超过引擎上限 ${BRUNS.maxStringChars}`,
      );
    }
    if (legacy2007 && decoded.length === BRUNS.legacy2007BadStringLen) {
      throw new Error(`第 ${s.line} 行字符串长度恰好为 1000（2007 旧版词法器报错边界）`);
    }
  }

  // 有原件时，逐段比对所有双引号内容之外的结构字节，断言零污染。
  if (origPlain && origStrings) {
    let outCursor = 0;
    let origCursor = 0;
    for (let idx = 0; idx < outStrings.length; idx++) {
      const a = outStrings[idx];
      const b = origStrings[idx];
      if (
        !outRes.plainBuf
          .subarray(outCursor, a.contentStart)
          .equals(origPlain.subarray(origCursor, b.contentStart))
      ) {
        throw new Error(`第 ${a.line} 行字符串前方的非文本结构字节发生意外变动`);
      }
      outCursor = a.contentEnd;
      origCursor = b.contentEnd;
    }
    if (!outRes.plainBuf.subarray(outCursor).equals(origPlain.subarray(origCursor))) {
      throw new Error("文件末尾的非文本结构字节发生意外变动");
    }
  }

  return {
    format: outRes.format,
    stringCount: outStrings.length,
    changedStrings,
  };
}
