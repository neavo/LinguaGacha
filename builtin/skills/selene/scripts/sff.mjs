/**
 * Selene / Selene-Lue SFF（`SFF\0` / `FFS\0`）离线位图字库解析、码位分配、构建与独立校验原语。
 * 零外部依赖、不引用其他技能脚本，可整文件随 `.generic` 打包自包含。
 * 覆盖初代 `SFF\0`（12B 头 + 7,033 槽）与二代 `FFS\0`（8B 头 + 9,362 槽），免携带 Selene.dll。
 */

// ---------------------------------------------------------------------------
// 常量定义
// ---------------------------------------------------------------------------

const SFF = Object.freeze({
  magicV1: Buffer.from("SFF\0", "ascii"), // 初代位图字库魔数（12B 头 + 7,033 槽）
  magicV2: Buffer.from("FFS\0", "ascii"), // 二代位图字库魔数（8B 头 + 9,362 槽，Beta 1.0.5～1.0.8）
  headerSizeV1: 12, // magic(4) + fontHeight(1) + texCount(1) + texWidth(2) + texHeight(2) + glyphCount(2)
  headerSizeV2: 8, // magic(4) + fontSize(1) + texCount(1) + glyphCount(2)
  tableSizeV1: 7033, // 初代字符索引表槽数
  tableSizeV2: 9362, // 二代字符索引表槽数（对应 Selene.dll 128 KiB 静态 LUT）
  texNameSize: 32, // 每张贴图名固定 32B 零填充（严禁带扩展名）
  glyphRecordSize: 8, // 单字形 64-bit packed metrics 字节数
  emptySlot: 0xffff, // 索引表空槽标记
  systemSlotEnd: 365, // 0..364 为 ASCII、符号、全角数字与方框等系统槽，默认保护不覆写
  v1KanjiStart: 680, // 初代汉字区起槽（0x889F 亜）
  v1KanjiL1End: 3644, // 初代已实证的 JIS 一级汉字区止槽（0x9872 腕）
  v2KanjiStart: 754, // 二代汉字区起槽（0x889F 亜）
  spaceFullwidth: 0x8140, // 引擎硬编码特判的全角空格，不进入 LUT
  trailBackslash: 0x5c, // 伪双字节尾字节避开 ASCII '\'，防止脚本/路径转义误判
  trailDel: 0x7f, // CP932 非法尾字节 DEL
  pageMax: 255, // 8-bit 贴图页号/页数上限
  offsetMax: 63, // 6-bit 字形偏移 ox/oy 上限
  coordMax: 2047, // 11-bit 贴图像素坐标上限
  dllLutEntries: 65536, // Selene.dll 内置 Shift_JIS -> slot 表条目数（128 KiB）
  forbiddenTexExt: /\.(png|tga|bmp|dds|jpg|jpeg)$/i, // 引擎会自动拼 "." + pExt，贴图名禁带扩展名
});

// 二代 9,362 槽表相较标准 WHATWG shift_jis 额外排除的 25 个重复/空格码位（经 Beta 1.0.5/1.0.7/1.0.8 逐字节实证）。
const V2_EXCLUDED_CODES = new Set([
  0x8140, 0x8790, 0x8791, 0x8792, 0x8795, 0x8796, 0x8797, 0x879a, 0x879b, 0x879c, 0xfa4a, 0xfa4b,
  0xfa4c, 0xfa4d, 0xfa4e, 0xfa4f, 0xfa50, 0xfa51, 0xfa52, 0xfa53, 0xfa54, 0xfa58, 0xfa59, 0xfa5a,
  0xfa5b,
]);

const DECODER_CP932 = new TextDecoder("shift_jis"); // CP932 解码器（全模块复用）
let cachedV2CodeTable = null; // 懒初始化只读缓存：二代 9,362 槽码表
let cachedV1CodeTable = null; // 懒初始化只读缓存：初代 0..3644 安全区码表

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

/** 判断字节是否为 Shift_JIS 双字节前导字节。 */
function isSjisLeadByte(b) {
  return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
}

/** 将 1 或 2 字节 Shift_JIS 码位编码为对应的原始字节 Buffer。 */
function codeToBytes(code) {
  return code < 0x100 ? Buffer.from([code]) : Buffer.from([(code >> 8) & 0xff, code & 0xff]);
}

/** 按 CP932 解码单个 1 或 2 字节码位。 */
function decodeSjisCode(code) {
  return DECODER_CP932.decode(codeToBytes(code));
}

/** 解包 64-bit 字形位域：`page(8b)|ox(6b)|oy(6b)|x0(11b)|y0(11b)|x1(11b)|y1(11b)`。 */
function unpackGlyph(bits) {
  return {
    page: Number(bits & 0xffn),
    ox: Number((bits >> 8n) & 0x3fn),
    oy: Number((bits >> 14n) & 0x3fn),
    x0: Number((bits >> 20n) & 0x7ffn),
    y0: Number((bits >> 31n) & 0x7ffn),
    x1: Number((bits >> 42n) & 0x7ffn),
    y1: Number((bits >> 53n) & 0x7ffn),
  };
}

/** 校验字形边界与非空矩形后打包为 64-bit 无符号整数字段。 */
function packGlyph(glyph, index) {
  const { page, ox = 0, oy = 0, x0, y0, x1, y1 } = glyph;
  /** 断言字段值为闭区间 `[min, max]` 内的整数。 */
  const check = (val, min, max, field) => {
    if (!Number.isInteger(val) || val < min || val > max) {
      throw new Error(`字形 #${index} 的 ${field}=${val} 超出合法范围 [${min}, ${max}]`);
    }
  };
  check(page, 0, SFF.pageMax, "page");
  check(ox, 0, SFF.offsetMax, "ox");
  check(oy, 0, SFF.offsetMax, "oy");
  check(x0, 0, SFF.coordMax, "x0");
  check(y0, 0, SFF.coordMax, "y0");
  check(x1, 0, SFF.coordMax, "x1");
  check(y1, 0, SFF.coordMax, "y1");
  if (x1 <= x0 || y1 <= y0) {
    throw new Error(`字形 #${index} 宽或高非正：(${x0},${y0})..(${x1},${y1})`);
  }
  return (
    BigInt(page) |
    (BigInt(ox) << 8n) |
    (BigInt(oy) << 14n) |
    (BigInt(x0) << 20n) |
    (BigInt(y0) << 31n) |
    (BigInt(x1) << 42n) |
    (BigInt(y1) << 53n)
  );
}

/** 校验贴图名数组：限制页数上限、仅允许可打印 ASCII、拦截扩展名与 31B 超长。 */
function validateTextureNames(textureNames) {
  if (!Array.isArray(textureNames) || textureNames.length > SFF.pageMax) {
    throw new Error(
      `textureNames 必须是长度不超过 ${SFF.pageMax} 的数组，实际为 ${textureNames?.length}`,
    );
  }
  for (let i = 0; i < textureNames.length; i++) {
    const name = String(textureNames[i] ?? "");
    if (!name) throw new Error(`第 ${i} 张贴图名不能为空`);
    if (/[^\x20-\x7e]/.test(name)) {
      throw new Error(`第 ${i} 张贴图名 "${name}" 含非可打印 ASCII 字符`);
    }
    if (SFF.forbiddenTexExt.test(name)) {
      throw new Error(`第 ${i} 张贴图名 "${name}" 不能带扩展名（Selene 会自动拼接 "." + pExt）`);
    }
    if (name.length >= SFF.texNameSize) {
      throw new Error(`第 ${i} 张贴图名 "${name}" 长度 ${name.length} 超出 31 字节上限`);
    }
  }
}

// ---------------------------------------------------------------------------
// 1. 字符槽位映射表（零 DLL 依赖生成 + Selene.dll 动态提取核验）
// ---------------------------------------------------------------------------

/**
 * 构建二代 `FFS\0` 全部 9,362 槽的 Shift_JIS 码位双向映射表。
 * 经 Beta 1.0.5 / 1.0.7 / 1.0.8 三版 Selene.dll 65,536 项逐字节核对 0 误差。
 */
export function getFfsCodeTable() {
  if (cachedV2CodeTable) return cachedV2CodeTable;
  const slotToCode = new Uint16Array(SFF.tableSizeV2); // 槽号 -> Shift_JIS 码位
  const codeToSlot = new Map(); // Shift_JIS 码位 -> 槽号
  let slot = 0;

  /** 顺序登记一个合法码位并推进槽号游标。 */
  const pushCode = (code) => {
    slotToCode[slot] = code;
    codeToSlot.set(code, slot);
    slot++;
  };

  for (let b = 0x21; b <= 0x7e; b++) pushCode(b);
  for (let b = 0xa1; b <= 0xdf; b++) pushCode(b);
  for (const [leadMin, leadMax] of [
    [0x81, 0x9f],
    [0xe0, 0xea],
    [0xf0, 0xfc],
  ]) {
    for (let hi = leadMin; hi <= leadMax; hi++) {
      for (let lo = 0x40; lo <= 0xfc; lo++) {
        if (lo === SFF.trailDel) continue;
        const code = (hi << 8) | lo;
        if (V2_EXCLUDED_CODES.has(code)) continue;
        const ch = DECODER_CP932.decode(Uint8Array.of(hi, lo));
        if (ch.length === 1 && ch !== "\uFFFD") pushCode(code);
      }
    }
  }

  if (slot !== SFF.tableSizeV2) {
    throw new Error(`二代 SFF 码表构建异常：期望 ${SFF.tableSizeV2} 槽，实际 ${slot}`);
  }
  cachedV2CodeTable = Object.freeze({
    version: "v2",
    slotCount: SFF.tableSizeV2,
    slotToCode,
    codeToSlot,
  });
  return cachedV2CodeTable;
}

/**
 * 构建初代 `SFF\0` 已实证安全区间（0..3644）的 Shift_JIS 码位双向映射表：
 * 0..679 与二代一致（不含 0x87xx NEC 扩展），680..3644 为全部 2,965 个 JIS 一级汉字。
 * 3645..7032 缺少原版 DLL 逐槽核验，不盲猜，按需用 `extractLutFromSeleneDll` 读取。
 */
export function getSffV1CodeTable() {
  if (cachedV1CodeTable) return cachedV1CodeTable;
  const v2 = getFfsCodeTable();
  const slotToCode = new Uint16Array(SFF.tableSizeV1); // 槽号 -> Shift_JIS 码位（未实证区保持 0）
  const codeToSlot = new Map(); // Shift_JIS 码位 -> 槽号

  for (let i = 0; i < SFF.v1KanjiStart; i++) {
    const code = v2.slotToCode[i];
    slotToCode[i] = code;
    codeToSlot.set(code, i);
  }
  // 初代 680..3644 精确对应二代 754..3718（JIS 一级汉字 0x889F..0x9872，共 2,965 字）。
  const shift = SFF.v2KanjiStart - SFF.v1KanjiStart;
  for (let i = SFF.v1KanjiStart; i <= SFF.v1KanjiL1End; i++) {
    const code = v2.slotToCode[i + shift];
    slotToCode[i] = code;
    codeToSlot.set(code, i);
  }

  cachedV1CodeTable = Object.freeze({
    version: "v1",
    slotCount: SFF.tableSizeV1,
    verifiedMaxSlot: SFF.v1KanjiL1End,
    slotToCode,
    codeToSlot,
  });
  return cachedV1CodeTable;
}

/**
 * 从任意版本的 `Selene.dll` 字节中自动定位 128 KiB 静态 Shift_JIS -> SFF 槽位表，
 * 用于遇到未知引擎变体或初代扩展区时交叉核对，无需硬编码文件偏移。
 */
export function extractLutFromSeleneDll(dllInput) {
  const buf = toBuffer(dllInput, "Selene.dll");
  const lutByteLen = SFF.dllLutEntries * 2;
  // 特征签名：0x00..0x20 全为 0xFFFF，紧接 0x21..0x24 为连续 0..3。
  const sig = Buffer.alloc(0x25 * 2);
  sig.fill(0xff, 0, 0x21 * 2);
  for (let i = 0; i < 4; i++) sig.writeUInt16LE(i, (0x21 + i) * 2);

  let pos = 0;
  while (pos >= 0 && pos + lutByteLen <= buf.length) {
    pos = buf.indexOf(sig, pos);
    if (pos === -1 || pos + lutByteLen > buf.length) break;

    let asciiOk = true;
    for (let c = 0x21; c <= 0x7e; c++) {
      if (buf.readUInt16LE(pos + c * 2) !== c - 0x21) {
        asciiOk = false;
        break;
      }
    }
    if (asciiOk && buf.readUInt16LE(pos + SFF.spaceFullwidth * 2) === SFF.emptySlot) {
      const codeToSlot = new Map();
      let maxSlot = -1;
      for (let c = 0; c < SFF.dllLutEntries; c++) {
        const s = buf.readUInt16LE(pos + c * 2);
        if (s !== SFF.emptySlot) {
          codeToSlot.set(c, s);
          if (s > maxSlot) maxSlot = s;
        }
      }
      const slotCount = maxSlot + 1;
      const slotToCode = new Uint16Array(slotCount);
      for (const [c, s] of codeToSlot) slotToCode[s] = c;
      return { offset: pos, slotCount, slotToCode, codeToSlot };
    }
    pos += 2;
  }
  throw new Error("未在 Selene.dll 中找到 128 KiB 静态 Shift_JIS -> SFF 映射表");
}

// ---------------------------------------------------------------------------
// 2. SFF / FFS 解析与构建
// ---------------------------------------------------------------------------

/** 解析 `SFF\0`（v1）或 `FFS\0`（v2）位图字库，严格校验精确字节闭合。 */
export function parseSff(input) {
  const buf = toBuffer(input, "SFF 字库");
  if (buf.length < SFF.headerSizeV2) throw new Error(`SFF 数据过短：${buf.length} 字节`);

  const magic = buf.subarray(0, 4);
  let version; // "v1" 或 "v2"
  let headerSize;
  let tableSize;
  let fontSize;
  let texCount;
  let texWidth = null; // 仅 v1 头部记录贴图宽
  let texHeight = null; // 仅 v1 头部记录贴图高
  let glyphCount;

  if (magic.equals(SFF.magicV1)) {
    if (buf.length < SFF.headerSizeV1) throw new Error(`SFF v1 头部截断：${buf.length} 字节`);
    version = "v1";
    headerSize = SFF.headerSizeV1;
    tableSize = SFF.tableSizeV1;
    fontSize = buf.readUInt8(4);
    texCount = buf.readUInt8(5);
    texWidth = buf.readUInt16LE(6);
    texHeight = buf.readUInt16LE(8);
    glyphCount = buf.readUInt16LE(10);
  } else if (magic.equals(SFF.magicV2)) {
    version = "v2";
    headerSize = SFF.headerSizeV2;
    tableSize = SFF.tableSizeV2;
    fontSize = buf.readUInt8(4);
    texCount = buf.readUInt8(5);
    glyphCount = buf.readUInt16LE(6);
  } else {
    throw new Error(`未知 SFF 魔数：${magic.toString("hex")}（期望 SFF\\0 或 FFS\\0）`);
  }

  const expectedSize =
    headerSize + tableSize * 2 + texCount * SFF.texNameSize + glyphCount * SFF.glyphRecordSize;
  if (buf.length !== expectedSize) {
    throw new Error(`SFF(${version}) 字节长度不闭合：期望 ${expectedSize}，实际 ${buf.length}`);
  }

  const table = new Uint16Array(tableSize);
  for (let i = 0; i < tableSize; i++) {
    table[i] = buf.readUInt16LE(headerSize + i * 2);
  }

  const texBase = headerSize + tableSize * 2;
  const textureNames = [];
  for (let i = 0; i < texCount; i++) {
    const slice = buf.subarray(texBase + i * SFF.texNameSize, texBase + (i + 1) * SFF.texNameSize);
    const nul = slice.indexOf(0);
    textureNames.push(slice.subarray(0, nul === -1 ? SFF.texNameSize : nul).toString("ascii"));
  }

  const glyphBase = texBase + texCount * SFF.texNameSize;
  const glyphs = [];
  for (let i = 0; i < glyphCount; i++) {
    glyphs.push(unpackGlyph(buf.readBigUInt64LE(glyphBase + i * SFF.glyphRecordSize)));
  }

  return {
    version,
    fontSize,
    texCount,
    texWidth,
    texHeight,
    glyphCount,
    table,
    textureNames,
    glyphs,
  };
}

/** 将 SFF 结构对象序列化为二进制 Buffer，强制拦截带扩展名贴图名、空矩形与越界坐标。 */
export function buildSff(sff) {
  const isV1 = sff.version === "v1";
  if (!isV1 && sff.version !== "v2") {
    throw new Error(`无效的 SFF 版本：${sff.version}（仅支持 "v1" 或 "v2"）`);
  }

  const headerSize = isV1 ? SFF.headerSizeV1 : SFF.headerSizeV2;
  const tableSize = isV1 ? SFF.tableSizeV1 : SFF.tableSizeV2;
  validateTextureNames(sff.textureNames);
  const texCount = sff.textureNames.length;
  const glyphCount = sff.glyphs?.length ?? 0;

  if (!sff.table || sff.table.length !== tableSize) {
    throw new Error(
      `SFF(${sff.version}) 索引表长度必须为 ${tableSize}，实际为 ${sff.table?.length}`,
    );
  }
  if (glyphCount >= SFF.emptySlot) {
    throw new Error(`字形数量 ${glyphCount} 超出上限（须小于 ${SFF.emptySlot}）`);
  }

  const totalSize =
    headerSize + tableSize * 2 + texCount * SFF.texNameSize + glyphCount * SFF.glyphRecordSize;
  const out = Buffer.alloc(totalSize);

  if (isV1) {
    if (
      !Number.isInteger(sff.texWidth) ||
      !Number.isInteger(sff.texHeight) ||
      sff.texWidth <= 0 ||
      sff.texHeight <= 0
    ) {
      throw new Error(
        `SFF v1 必须提供正整数 texWidth/texHeight，实际为 ${sff.texWidth}x${sff.texHeight}`,
      );
    }
    SFF.magicV1.copy(out, 0);
    out.writeUInt8(sff.fontSize, 4);
    out.writeUInt8(texCount, 5);
    out.writeUInt16LE(sff.texWidth, 6);
    out.writeUInt16LE(sff.texHeight, 8);
    out.writeUInt16LE(glyphCount, 10);
  } else {
    SFF.magicV2.copy(out, 0);
    out.writeUInt8(sff.fontSize, 4);
    out.writeUInt8(texCount, 5);
    out.writeUInt16LE(glyphCount, 6);
  }

  for (let i = 0; i < tableSize; i++) {
    const g = sff.table[i];
    if (g !== SFF.emptySlot && g >= glyphCount) {
      throw new Error(`索引槽 #${i} 指向越界字形 #${g}（glyphCount=${glyphCount}）`);
    }
    out.writeUInt16LE(g, headerSize + i * 2);
  }

  const texBase = headerSize + tableSize * 2;
  for (let i = 0; i < texCount; i++) {
    out.write(sff.textureNames[i], texBase + i * SFF.texNameSize, SFF.texNameSize - 1, "ascii");
  }

  const glyphBase = texBase + texCount * SFF.texNameSize;
  for (let i = 0; i < glyphCount; i++) {
    const glyph = sff.glyphs[i];
    if (glyph.page >= texCount) {
      throw new Error(`字形 #${i} 页号 ${glyph.page} 超出 texCount(${texCount})`);
    }
    out.writeBigUInt64LE(packGlyph(glyph, i), glyphBase + i * SFF.glyphRecordSize);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. 伪 CP932 双字节槽位分配器
// ---------------------------------------------------------------------------

/**
 * 为目标译文字符集合分配唯一、合法的伪 CP932 双字节槽位，避免与系统槽、控制符及 `0x5C` 冲突。
 * 重建/扩容模式（reuseExistingSlots: false）默认优先使用标准 JIS 汉字区，避开假名/罫线与 >=0xF0 外字区。
 *
 * @param {ReturnType<typeof parseSff>} sff 解析后的 SFF 对象
 * @param {Iterable<string>} chars 需要映射进字库的去重目标字符（不含需原样直出的保留控制符）
 * @param {object} [options]
 * @param {ReturnType<typeof getFfsCodeTable>} [options.codeTable] 自定义码表（默认按 sff.version 自动选取）
 * @param {boolean} [options.reuseExistingSlots=false] true 时仅在原 SFF 已有字形的安全双字节槽中分配（原地等长不扩槽）
 * @param {boolean} [options.avoidExistingUsed=true] 重建新图集时避开原 SFF 已占用的槽位（防破坏未改系统/硬编码字）
 * @param {boolean} [options.passthroughAscii=false] true 时允许 0x00..0x7F 单字节直出（混排半角与标签；硬编码 2 字节步进须保持 false）
 * @param {number} [options.minSlot=365] 分配槽位下界（默认跳过 0..364 系统符号区）
 * @param {number} [options.maxSlot] 分配槽位上界（默认取码表已实证上限）
 * @param {Iterable<number>} [options.preserveSlots] 额外禁止覆写的槽号集合（如光标槽 223）
 * @param {Record<string, number>} [options.passthroughCodes] 原样直出的特殊字符 -> CP932 码位（如 {"\u3000": 0x8140, "＠": 0x8197}）
 */
export function allocateSffSlots(sff, chars, options = {}) {
  const codeTable =
    options.codeTable ?? (sff.version === "v1" ? getSffV1CodeTable() : getFfsCodeTable());
  const reuseExistingSlots = options.reuseExistingSlots ?? false;
  const avoidExistingUsed = options.avoidExistingUsed ?? !reuseExistingSlots;
  const passthroughAscii = options.passthroughAscii ?? false;
  const minSlot = options.minSlot ?? SFF.systemSlotEnd;
  const maxSlot =
    options.maxSlot ??
    (codeTable.verifiedMaxSlot !== undefined ? codeTable.verifiedMaxSlot : codeTable.slotCount - 1);

  const preserveSlots = new Set(options.preserveSlots ?? []); // 禁止覆写的槽号集合
  const passthroughCodes = new Map(Object.entries(options.passthroughCodes ?? {})); // 直出字符 -> 码位
  if (passthroughAscii) {
    for (let b = 0x00; b <= 0x7f; b++) {
      const ch = String.fromCharCode(b);
      if (!passthroughCodes.has(ch)) passthroughCodes.set(ch, b);
    }
  }
  for (const code of passthroughCodes.values()) {
    const slot = codeTable.codeToSlot.get(code);
    if (slot !== undefined) preserveSlots.add(slot);
  }

  const uniqueChars = []; // 去重后的待分配单字符列表
  const seen = new Set();
  for (const ch of chars) {
    if (typeof ch !== "string" || [...ch].length !== 1) {
      throw new Error(`allocateSffSlots 仅接受单字符，收到：${JSON.stringify(ch)}`);
    }
    if (passthroughCodes.has(ch) || seen.has(ch)) continue;
    seen.add(ch);
    uniqueChars.push(ch);
  }

  const kanjiStart = sff.version === "v1" ? SFF.v1KanjiStart : SFF.v2KanjiStart;
  const primarySlots = []; // 第一梯队：标准 JIS 汉字区（或原地复写模式下的全部安全槽）
  const fallbackKanaSlots = []; // 第二梯队：假名/符号双字节安全区
  const fallbackExtSlots = []; // 第三梯队：>=0xF0 PUA/IBM 扩展区

  for (let slot = minSlot; slot <= maxSlot; slot++) {
    if (preserveSlots.has(slot)) continue;
    const isUsed = sff.table[slot] !== SFF.emptySlot;
    if (reuseExistingSlots && !isUsed) continue;
    if (avoidExistingUsed && isUsed) continue;

    const code = codeTable.slotToCode[slot];
    if (!code || code < 0x100) continue; // 仅分配双字节码位，避免与单字节 ASCII 控制/定长混排冲突
    const hi = (code >> 8) & 0xff;
    const lo = code & 0xff;
    if (lo === SFF.trailBackslash || lo === SFF.trailDel) continue;

    if (reuseExistingSlots) {
      primarySlots.push(slot);
    } else if (slot >= kanjiStart && hi < 0xf0) {
      primarySlots.push(slot);
    } else if (slot < kanjiStart) {
      fallbackKanaSlots.push(slot);
    } else {
      fallbackExtSlots.push(slot);
    }
  }
  const candidateSlots = [...primarySlots, ...fallbackKanaSlots, ...fallbackExtSlots];

  if (uniqueChars.length > candidateSlots.length) {
    throw new Error(
      `可用 SFF 槽位不足：需要 ${uniqueChars.length} 槽，当前约束下仅有 ${candidateSlots.length} 槽`,
    );
  }

  const charToSlot = new Map(); // 目标字符 -> 分配的 SFF 槽号（不含直出字符）
  const charToCode = new Map(); // 目标字符 -> 伪 CP932 码位（含直出字符）
  const charToBytes = new Map(); // 目标字符 -> 编码字节 Buffer（含直出字符）
  const codeToChar = new Map(); // 伪 CP932 码位 -> 目标字符（用于回读解码）

  for (const [ch, code] of passthroughCodes) {
    charToCode.set(ch, code);
    charToBytes.set(ch, codeToBytes(code));
    codeToChar.set(code, ch);
  }

  for (let i = 0; i < uniqueChars.length; i++) {
    const ch = uniqueChars[i];
    const slot = candidateSlots[i];
    const code = codeTable.slotToCode[slot];
    charToSlot.set(ch, slot);
    charToCode.set(ch, code);
    charToBytes.set(ch, codeToBytes(code));
    codeToChar.set(code, ch);
  }

  /** 将译文编码为伪 CP932 字节流；遇未分配字符直接抛错，严禁静默替换为 '?'。 */
  const encode = (text) => {
    const chunks = [];
    for (const ch of text) {
      const bytes = charToBytes.get(ch);
      if (!bytes) {
        const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
        throw new Error(`字符 "${ch}" (U+${cp}) 未分配 SFF 编码槽位，严禁静默替换为 '?'`);
      }
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  };

  /** 按 Shift_JIS 步进解码伪 CP932 字节流，优先还原本次分配与直出映射。 */
  const decode = (inputBuf) => {
    const buf = toBuffer(inputBuf, "待解码 SFF 文本字节");
    let out = "";
    for (let i = 0; i < buf.length;) {
      const b0 = buf[i];
      if (isSjisLeadByte(b0)) {
        if (i + 1 >= buf.length) {
          throw new Error(`偏移 ${i} 处存在截断的双字节前导 0x${b0.toString(16)}`);
        }
        const code = (b0 << 8) | buf[i + 1];
        out += codeToChar.get(code) ?? decodeSjisCode(code);
        i += 2;
      } else {
        out += codeToChar.get(b0) ?? decodeSjisCode(b0);
        i += 1;
      }
    }
    return out;
  };

  return {
    charToSlot,
    charToCode,
    charToBytes,
    encode,
    decode,
  };
}

// ---------------------------------------------------------------------------
// 4. 独立只读校验器
// ---------------------------------------------------------------------------

/**
 * 独立只读校验器：直接读落盘 SFF 字节，校验结构闭合、贴图名合规、槽位指向有效、
 * 目标字符 0 缺字、坐标不越贴图边界且同页不重叠。
 */
export function verifySff(sffInput, options = {}) {
  const sff = parseSff(sffInput);
  validateTextureNames(sff.textureNames);

  const textureSizes = options.textureSizes ?? null;
  if (textureSizes && textureSizes.length !== sff.texCount) {
    throw new Error(
      `textureSizes 数量(${textureSizes.length}) 与 SFF texCount(${sff.texCount}) 不一致`,
    );
  }

  const referencedGlyphs = new Map(); // glyphIdx -> 引用它的槽号列表，用于检测意外共享
  for (let slot = 0; slot < sff.table.length; slot++) {
    const gIdx = sff.table[slot];
    if (gIdx === SFF.emptySlot) continue;
    if (gIdx >= sff.glyphs.length) {
      throw new Error(`槽位 #${slot} 指向越界字形 #${gIdx}（总数 ${sff.glyphs.length}）`);
    }
    let owners = referencedGlyphs.get(gIdx);
    if (!owners) {
      owners = [];
      referencedGlyphs.set(gIdx, owners);
    }
    owners.push(slot);
  }

  const allowSharedGlyph = options.allowSharedGlyph ?? false;
  if (!allowSharedGlyph) {
    for (const [gIdx, owners] of referencedGlyphs) {
      if (owners.length > 1) {
        throw new Error(
          `字形 #${gIdx} 被多个槽位共享（${owners.join(", ")}），可能导致不同字符显示同一字形`,
        );
      }
    }
  }

  const byPage = Array.from({ length: sff.texCount }, () => []); // 按贴图页分组，供同页重叠检查
  for (let i = 0; i < sff.glyphs.length; i++) {
    const g = sff.glyphs[i];
    if (g.page >= sff.texCount) {
      throw new Error(`字形 #${i} 页号 ${g.page} 超出 texCount(${sff.texCount})`);
    }
    if (g.x1 <= g.x0 || g.y1 <= g.y0) {
      throw new Error(`字形 #${i} 宽或高非正：(${g.x0},${g.y0})..(${g.x1},${g.y1})`);
    }
    if (textureSizes) {
      const { width, height } = textureSizes[g.page];
      if (g.x1 > width || g.y1 > height) {
        throw new Error(
          `字形 #${i} 超出第 ${g.page} 页贴图尺寸 ${width}x${height}：(${g.x0},${g.y0})..(${g.x1},${g.y1})`,
        );
      }
    }
    byPage[g.page].push({ index: i, ...g });
  }

  const checkOverlap = options.checkOverlap ?? true;
  if (checkOverlap) {
    for (let page = 0; page < byPage.length; page++) {
      const list = byPage[page];
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          if (a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1) {
            throw new Error(
              `第 ${page} 页字形 #${a.index}(${a.x0},${a.y0},${a.x1},${a.y1}) 与 #${b.index}(${b.x0},${b.y0},${b.x1},${b.y1}) 矩形重叠`,
            );
          }
        }
      }
    }
  }

  let checkedExpected = 0; // 已核对通过的期望槽位计数
  if (options.expectedSlots) {
    const iter =
      options.expectedSlots instanceof Map ? options.expectedSlots.values() : options.expectedSlots;
    for (const slot of iter) {
      if (slot < 0 || slot >= sff.table.length || sff.table[slot] === SFF.emptySlot) {
        throw new Error(`期望槽位 #${slot} 缺字或越界`);
      }
      checkedExpected++;
    }
  }

  return {
    ok: true,
    version: sff.version,
    texCount: sff.texCount,
    glyphCount: sff.glyphs.length,
    usedSlotCount: referencedGlyphs.size,
    checkedExpected,
  };
}
