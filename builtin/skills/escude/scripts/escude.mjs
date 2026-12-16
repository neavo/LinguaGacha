/** Escude 写回脚本随 `.generic` 分发。仅依赖 Node 内置模块，写回时保留输入缓冲区。 */

const ARC2 = Object.freeze({
  magic: Buffer.from("ESC-ARC2", "ascii"),
  headerSize: 20, // 8B 魔数 + 4B seed + 4B count(enc) + 4B namesSize(enc)
  copySize: 1024 * 1024,
  entrySize: 12, // 每条目 3 个 uint32 LE：nameOffset, dataOffset, dataSize
  prngXor: 0x65ac9365, // ESC-ARC2 索引流固定异或常量
});

const ACP = Object.freeze({
  magic: Buffer.from("acp\0", "ascii"),
  headerSize: 8, // 4B 魔数 + 4B 大端解压长度
  initBits: 9,
  maxBits: 23, // 位缓冲还需容纳上轮剩余的 7 位。
  codeEof: 256,
  codeGrow: 257,
  codeReset: 258,
  codeFirstDict: 259,
  literalResetInterval: 240, // 每 240 字节重置字典，保证 9-bit 字面量流永不触发位宽增长
});

const ESCR1 = Object.freeze({
  magic: Buffer.from("ESCR1_00", "ascii"),
  headerSize: 12, // 8B 魔数 + 4B 字符串数量
});

const MESS001 = Object.freeze({
  magic: Buffer.from("@mess:__", "ascii"),
  headerSize: 16, // 8B 魔数 + 4B 条目数 + 4B 字符串池长度
  xorKey: 0x55, // 字符串池整池单字节异或键
});

const LIST_DB = Object.freeze({
  magic: Buffer.from("LIST", "ascii"),
  headerSize: 8, // 4B 魔数 + 4B bodyLen(= 总长 - 8)
  chunkHeaderSize: 8, // 4B int32 blockId + 4B uint32 chunkLen
  defaultPadByte: 0x20, // 定长文本槽位 NUL 后默认空格填充
});

const MDB = Object.freeze({
  magic: Buffer.from("mdb\0", "ascii"),
  headerSize: 4,
  tableHeaderFixed: 8, // 4B tableNameOff + 4B colCount
  colDefSize: 8, // uint16 type + uint16 size + uint32 nameOff
  stringColType: 4, // 指向 string_pool 的 uint32 偏移列类型
  eofSentinelSize: 4, // 末尾固定 4 字节 0x00000000 终止符
});

const SJIS = Object.freeze({
  leadMin: 0x81,
  leadLowMax: 0x9f,
  leadHighMin: 0xe0,
  leadMax: 0xfc,
  trailMin: 0x40,
  trailMax: 0xfc,
  gridLeadMax: 0xef,
  secondRowTrail: 0x9f,
  highStartRow: 62, // 低区 31 个首字节，每个覆盖两行。
  asciiMin: 0x21,
  asciiMax: 0x7e,
  kanaMin: 0xa1,
  kanaMax: 0xdf,
  asciiRow: 94,
  kanaRow: 95,
  jisGridWidth: 94,
  backslashByte: 0x5c,
  delByte: 0x7f,
  defaultStartRow: 15, // JIS 16 区（0-based 第 15 行，一级汉字起点）
  defaultMaxRow: 83, // JIS 84 区（0-based 第 83 行，避开 >= 0xED 扩展越界区）
});

const DECODER_CP932 = new TextDecoder("shift_jis", { fatal: true });
const GBK = Object.freeze({ leadMax: 0xfe, trailMax: 0xfe });
let cp932EncodeTable;
let gbkEncodeTable;

/** 将 Buffer 或 Uint8Array 归一化为 Buffer。 */
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error(`${label} 必须是 Buffer 或 Uint8Array`);
}

/** 统一支持 Buffer 与同步随机读取器 `{ size, read(offset, length) }`，避免百兆封包整包入内存。 */
function toReader(source, label = "归档输入") {
  const buf = source instanceof Uint8Array ? toBuffer(source, label) : null;
  const size = buf?.length ?? source?.size;
  if (!Number.isSafeInteger(size) || size < 0 || (!buf && typeof source?.read !== "function")) {
    throw new Error(`${label}须为字节数组或同步读取器 { size, read(offset, length) }`);
  }
  return {
    size,
    read(offset, length) {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        offset + length > size
      ) {
        throw new Error(`${label}读取越界：[${offset}, ${offset + length})，总长 ${size}`);
      }
      if (buf) return buf.subarray(offset, offset + length);
      if (length === 0) return Buffer.alloc(0);
      const data = toBuffer(source.read(offset, length), `${label} read() 返回值`);
      if (data.length !== length) {
        throw new Error(`${label}短读：偏移 ${offset} 期望 ${length} 字节，实际 ${data.length}`);
      }
      return data;
    },
  };
}

/** 从缓冲区读取 NUL 结尾字节切片。 */
function readCStringBytes(buf, offset, label) {
  if (offset < 0 || offset >= buf.length) {
    throw new Error(`${label} 字符串偏移越界：${offset}（总长 ${buf.length}）`);
  }
  const end = buf.indexOf(0, offset);
  if (end < 0) {
    throw new Error(`${label} 缺少 NUL 终止符：偏移 ${offset}`);
  }
  return buf.subarray(offset, end);
}

/** 归档按名称替换，剧情按数字索引替换。 */
function toReplacementMap(replacements, keyTransform, label) {
  const map = new Map();
  if (!replacements) return map;
  const entries =
    replacements instanceof Map ? replacements.entries() : Object.entries(replacements);
  for (const [k, v] of entries) {
    map.set(keyTransform(k), toBuffer(v, `${label}[${String(k)}]`));
  }
  return map;
}

// ---------------------------------------------------------------------------
// 1. 严格 CP932 / GBK 编解码与 Shift-JIS ↔ JIS 格位映射
// ---------------------------------------------------------------------------

// 按字节升序反查编码，重复字符优先使用低区码位。只有枚举空码位时允许替换字符。
function buildEncodeTable(encoding, range) {
  const decoder = new TextDecoder(encoding);
  const map = new Map();
  const pair = Buffer.alloc(2);
  // Node 的 Shift-JIS 解码器会置换部分控制码，单字节也需反查。
  for (let b = 0; b <= (range === SJIS ? SJIS.kanaMax : SJIS.delByte); b++) {
    if (b > SJIS.delByte && b < SJIS.kanaMin) continue;
    const bytes = Buffer.from([b]);
    map.set(decoder.decode(bytes), bytes);
  }
  for (let lead = SJIS.leadMin; lead <= range.leadMax; lead++) {
    if (range === SJIS && !isSjisLead(lead)) continue;
    pair[0] = lead;
    for (let trail = SJIS.trailMin; trail <= range.trailMax; trail++) {
      pair[1] = trail;
      const ch = decoder.decode(pair);
      if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, Buffer.from(pair));
    }
  }
  return map;
}

// 半角假名夹在两段双字节首字节之间。
function isSjisLead(b) {
  return (
    (b >= SJIS.leadMin && b <= SJIS.leadLowMax) || (b >= SJIS.leadHighMin && b <= SJIS.leadMax)
  );
}

// 字库映射和原生编码均拒绝用问号替代缺字。
function encodeWithTable(text, table, encodingName) {
  if (typeof text !== "string") throw new Error(`${encodingName} 编码输入须为字符串`);
  const chunks = [];
  for (const ch of text) {
    const bytes = table.get(ch);
    if (!bytes) {
      const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      throw new Error(`${encodingName} 无法编码字符 "${ch}" (U+${cp})`);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** 严格按 CP932 (Shift-JIS) 解码字节数组。 */
export function decodeCp932(input) {
  return DECODER_CP932.decode(toBuffer(input, "CP932 解码输入"));
}

/** 严格按 CP932 (Shift-JIS) 编码字符串，遇不可编码字符立即抛错。 */
export function encodeCp932(text) {
  return encodeWithTable(text, (cp932EncodeTable ??= buildEncodeTable("shift_jis", SJIS)), "CP932");
}

/** 严格按 GBK (CP936) 编码字符串，遇不可编码字符立即抛错。 */
export function encodeGbk(text) {
  return encodeWithTable(text, (gbkEncodeTable ??= buildEncodeTable("gbk", GBK)), "GBK");
}

/**
 * 将 Shift-JIS 单/双字节映射为 Escude 自绘字库格位 `(row, col)`。
 * - 双字节：`row ∈ [0..93]`, `col ∈ [0..93]`（`0x81..0x9F` / `0xE0..0xEF`）
 * - 单字节 ASCII (`0x21..0x7E`)：`row = 94`
 * - 单字节半角片假名 (`0xA1..0xDF`)：`row = 95`
 * 越界或非可绘格位返回 `null`。
 */
export function sjisToJisCell(b0, b1) {
  if (b1 === undefined) {
    if (b0 >= SJIS.asciiMin && b0 <= SJIS.asciiMax) {
      return { row: SJIS.asciiRow, col: b0 - SJIS.asciiMin, isHalf: true };
    }
    if (b0 >= SJIS.kanaMin && b0 <= SJIS.kanaMax) {
      return { row: SJIS.kanaRow, col: b0 - SJIS.kanaMin, isHalf: true };
    }
    return null;
  }
  if (
    !isSjisLead(b0) ||
    b0 > SJIS.gridLeadMax ||
    b1 < SJIS.trailMin ||
    b1 > SJIS.trailMax ||
    b1 === SJIS.delByte
  )
    return null;
  const high = b0 >= SJIS.leadHighMin;
  const second = b1 >= SJIS.secondRowTrail;
  const row =
    (b0 - (high ? SJIS.leadHighMin : SJIS.leadMin)) * 2 +
    (high ? SJIS.highStartRow : 0) +
    Number(second);
  const col = second ? b1 - SJIS.secondRowTrail : b1 - SJIS.trailMin - Number(b1 > SJIS.delByte);
  return { row, col, isHalf: false };
}

/** 将 Escude 字库格位 `(row, col)` 反算为 Shift-JIS 字节。 */
export function jisCellToSjis(row, col) {
  if (row === SJIS.asciiRow) {
    const b0 = SJIS.asciiMin + col;
    if (b0 < SJIS.asciiMin || b0 > SJIS.asciiMax) throw new Error(`ASCII 格位越界：col=${col}`);
    return Buffer.from([b0]);
  }
  if (row === SJIS.kanaRow) {
    const b0 = SJIS.kanaMin + col;
    if (b0 < SJIS.kanaMin || b0 > SJIS.kanaMax) throw new Error(`半角假名格位越界：col=${col}`);
    return Buffer.from([b0]);
  }
  if (row < 0 || row >= SJIS.jisGridWidth || col < 0 || col >= SJIS.jisGridWidth) {
    throw new Error(`JIS 格位越界：row=${row}, col=${col}`);
  }
  // 每个首字节覆盖两行，前一行跳过 `0x7F`。
  const lead =
    row < SJIS.highStartRow
      ? SJIS.leadMin + Math.floor(row / 2)
      : SJIS.leadHighMin + Math.floor((row - SJIS.highStartRow) / 2);
  const first = col + SJIS.trailMin;
  const trail = row % 2 ? col + SJIS.secondRowTrail : first + Number(first >= SJIS.delByte);
  return Buffer.from([lead, trail]);
}

// 单字节与双字节用同一整数键索引。
function bytesKey(buf) {
  return buf.length === 1 ? buf[0] : (buf[0] << 8) | buf[1];
}

/**
 * 构建 Escude 位图字库 CP932 安全格位重映射。
 * 保留可无损往返且安全格位内的原生字符，其余字符确定性分配到空闲 JIS 汉字区；
 * 默认避开双字节尾字节 `0x5C`（防 C 源码字面量转义）与 `>= 0xED` 越界区，并保护 `reservedChars`。
 */
export function buildEscudeCharmap(requiredChars, options = {}) {
  const {
    reservedChars = [],
    forbidTrailBackslash = true,
    startRow = SJIS.defaultStartRow,
    maxRow = SJIS.defaultMaxRow,
    preferHighRows = false,
  } = options;
  if (
    !Number.isInteger(startRow) ||
    !Number.isInteger(maxRow) ||
    startRow < 0 ||
    startRow > maxRow ||
    maxRow >= SJIS.jisGridWidth
  )
    throw new Error(`JIS 重映射行范围无效：${startRow}..${maxRow}`);
  const cp932 = (cp932EncodeTable ??= buildEncodeTable("shift_jis", SJIS));
  const charToBytes = new Map();
  const bytesKeyToChar = new Map();
  const reserved = new Set();
  for (const ch of reservedChars) {
    const bytes = cp932.get(ch);
    if (bytes) reserved.add(bytesKey(bytes));
  }

  // 先确定所有原生字符，再分配空位，避免先出现的译字占用后续原字格。
  const chars = [...new Set(requiredChars)].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
  const pending = new Set();
  for (const ch of chars) {
    const bytes = cp932.get(ch);
    const cell = bytes && sjisToJisCell(...bytes);
    const unsafeTrail = forbidTrailBackslash && bytes?.[1] === SJIS.backslashByte;
    if (bytes?.length !== 1 && (!cell || cell.row > maxRow || unsafeTrail)) {
      pending.add(ch);
      continue;
    }
    charToBytes.set(ch, Buffer.from(bytes)); // 返回的格位不能与全局编码表共享可写字节。
    bytesKeyToChar.set(bytesKey(bytes), ch);
  }

  const nativeCount = charToBytes.size;
  const remapped = [];
  const queue = pending.values();
  let freeSlots = 0;
  for (let i = 0; i <= maxRow - startRow; i++) {
    const row = preferHighRows ? maxRow - i : startRow + i;
    for (let col = 0; col < SJIS.jisGridWidth; col++) {
      const bytes = jisCellToSjis(row, col);
      const key = bytesKey(bytes);
      if (bytes[1] === SJIS.backslashByte || reserved.has(key) || bytesKeyToChar.has(key)) continue;
      if (remapped.length === pending.size) {
        freeSlots++;
        continue;
      }
      const char = queue.next().value;
      charToBytes.set(char, bytes);
      bytesKeyToChar.set(key, char);
      remapped.push({ char, bytes, row, col });
    }
  }
  if (remapped.length < pending.size)
    throw new Error(`JIS 重映射需要 ${pending.size} 个格位，仅有 ${remapped.length} 个`);

  // 空格和控制符参与编码，但没有可重绘的格位。
  const entries = [];
  for (const char of chars) {
    const bytes = charToBytes.get(char);
    const cell = sjisToJisCell(...bytes);
    if (cell) entries.push({ char, bytes, ...cell, remapped: pending.has(char) });
  }

  // 未重映射的原文仍按 CP932 解码。
  function decode(input) {
    const buf = toBuffer(input, "charmap.decode 输入");
    let out = "";
    for (let i = 0; i < buf.length;) {
      const end = i + (isSjisLead(buf[i]) ? 2 : 1);
      if (end > buf.length) throw new Error(`charmap.decode 尾部双字节截断：偏移 ${i}`);
      const bytes = buf.subarray(i, end);
      out += bytesKeyToChar.get(bytesKey(bytes)) ?? DECODER_CP932.decode(bytes);
      i = end;
    }
    return out;
  }

  return {
    encode: (text) => encodeWithTable(text, charToBytes, "charmap"),
    decode,
    charToBytes,
    bytesKeyToChar,
    entries,
    remapped,
    nativeCount,
    freeSlots,
  };
}

// ---------------------------------------------------------------------------
// 2. `ESC-ARC2` 归档读写、保序/索引重排写回与独立只读门禁
// ---------------------------------------------------------------------------

// 索引密钥随记录位置推进，重排后必须按新位置重新加密。
function nextArc2Key(seed) {
  const x = (seed ^ ARC2.prngXor) >>> 0;
  return (x ^ (((x >>> 1) ^ x) >>> 3) ^ ((((x << 1) ^ x) << 3) >>> 0)) >>> 0;
}

/** 比较两个原始文件名字节串的 ASCII 小写无符号字节序（2020+ 构建默认排序）。 */
export function compareAsciiIgnoreCase(aBytes, bBytes) {
  const a = toBuffer(aBytes, "比较参数 A");
  const b = toBuffer(bBytes, "比较参数 B");
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let ca = a[i];
    let cb = b[i];
    if (ca >= 0x41 && ca <= 0x5a) ca += 0x20;
    if (cb >= 0x41 && cb <= 0x5a) cb += 0x20;
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** 检测输入是否以 `ESC-ARC2` 魔数开头。 */
export function isEscArc2(source) {
  const reader = toReader(source, "ESC-ARC2 输入");
  if (reader.size < ARC2.headerSize) return false;
  return reader.read(0, ARC2.magic.length).equals(ARC2.magic);
}

/** 解析 `ESC-ARC2` 目录索引（支持大文件同步随机读取器）。 */
export function readEscArc2(source) {
  const reader = toReader(source, "ESC-ARC2 归档");
  if (reader.size < ARC2.headerSize) throw new Error(`ESC-ARC2 文件过短：${reader.size} 字节`);
  const header = reader.read(0, ARC2.headerSize);
  if (!header.subarray(0, ARC2.magic.length).equals(ARC2.magic)) {
    throw new Error("非 ESC-ARC2 归档：魔数不匹配");
  }
  const seed = header.readUInt32LE(8);
  let key = nextArc2Key(seed);
  const count = (header.readUInt32LE(12) ^ key) >>> 0;
  key = nextArc2Key(key);
  const namesSize = (header.readUInt32LE(16) ^ key) >>> 0;

  const indexBytesLen = count * ARC2.entrySize;
  const namesBase = ARC2.headerSize + indexBytesLen;
  if (namesBase + namesSize > reader.size) {
    throw new Error(
      `ESC-ARC2 索引或名表越界：期望至少 ${namesBase + namesSize}，总长 ${reader.size}`,
    );
  }

  const indexBuf = reader.read(ARC2.headerSize, indexBytesLen);
  const namesRaw = Buffer.from(reader.read(namesBase, namesSize));
  const entries = [];

  for (let i = 0; i < count; i++) {
    const p = i * ARC2.entrySize;
    key = nextArc2Key(key);
    const nameOffset = (indexBuf.readUInt32LE(p) ^ key) >>> 0;
    key = nextArc2Key(key);
    const dataOffset = (indexBuf.readUInt32LE(p + 4) ^ key) >>> 0;
    key = nextArc2Key(key);
    const dataSize = (indexBuf.readUInt32LE(p + 8) ^ key) >>> 0;
    if (dataOffset + dataSize > reader.size) {
      throw new Error(`ESC-ARC2 成员 #${i} 数据越界：[${dataOffset}, ${dataOffset + dataSize})`);
    }
    const nameBytes = Buffer.from(readCStringBytes(namesRaw, nameOffset, `ESC-ARC2 名表 #${i}`));
    entries[i] = {
      index: i,
      name: decodeCp932(nameBytes),
      nameBytes,
      nameOffset,
      dataOffset,
      dataSize,
    };
  }

  return { seed, count, namesSize, namesBase, namesRaw, entries };
}

/** 按指定比较器对 `ESC-ARC2` 目录执行二分查找，返回命中条目或 `null`。 */
export function findEscArc2Entry(parsed, targetName, comparator = compareAsciiIgnoreCase) {
  const targetBytes =
    typeof targetName === "string" ? encodeCp932(targetName) : toBuffer(targetName, "查找名");
  let lo = 0;
  let hi = parsed.entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = comparator(parsed.entries[mid].nameBytes, targetBytes);
    if (cmp === 0) return parsed.entries[mid];
    if (cmp < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

/** 从归档中读取单个成员的原始字节（若成员为 `acp\0` 压缩流，再调 `decompressAcp`）。 */
export function readEscArc2Entry(source, entry) {
  const reader = toReader(source, "ESC-ARC2 归档");
  return Buffer.from(reader.read(entry.dataOffset, entry.dataSize));
}

/**
 * 重建 `ESC-ARC2` 归档。
 * - 默认严格保持原 `seed`、原文件名池与原成员顺序，未改成员透传原字节，零改动时逐字节恒等；
 * - 传入 `options.indexOrder`（`0..count-1` 的有效排列）时，仅重排 12 字节加密索引记录，
 *   保留原始文件名字节、名表位置和物理载荷顺序（用于 LCID 免转区索引适配）。
 */
export function writeEscArc2(source, replacements = null, options = {}) {
  const reader = toReader(source, "ESC-ARC2 归档");
  const parsed = readEscArc2(source);
  const replaceMap = toReplacementMap(replacements, String, "ESC-ARC2 替换成员");

  const knownNames = new Set(parsed.entries.map((e) => e.name));
  for (const name of replaceMap.keys()) {
    if (!knownNames.has(name)) {
      throw new Error(`ESC-ARC2 替换目标不存在于原归档："${name}"`);
    }
  }

  const { entries, seed, count } = parsed;
  const order = options.indexOrder;
  if (order != null) {
    if (!Array.isArray(order) || order.length !== count || new Set(order).size !== count)
      throw new Error("ESC-ARC2 indexOrder 必须是全部成员下标的排列");
    for (const index of order) {
      if (!Number.isInteger(index) || !entries[index])
        throw new Error(`ESC-ARC2 无效成员下标：${index}`);
    }
  }

  // 只在替换处切开原包。成员之间的填充、名表和尾部附加数据都随原字节保留。
  const physical = physicalEntries(parsed);
  let length = reader.size;
  for (const entry of entries) {
    const replacement = replaceMap.get(entry.name);
    if (replacement) length += replacement.length - entry.dataSize;
  }
  const out = Buffer.allocUnsafe(length);
  let from = 0;
  let to = 0;
  // 限制随机读取器的临时缓冲区，避免大包写回时同时持有两份完整载荷。
  function copyUntil(end) {
    while (from < end) {
      const size = Math.min(end - from, ARC2.copySize);
      reader.read(from, size).copy(out, to);
      from += size;
      to += size;
    }
  }
  for (const entry of physical) {
    const replacement = replaceMap.get(entry.name);
    const offset = entry.dataOffset;
    if (replacement) {
      copyUntil(offset);
      from += entry.dataSize;
      entry.dataSize = replacement.length;
      replacement.copy(out, to);
      entry.dataOffset = to;
      to += replacement.length;
    } else {
      entry.dataOffset += to - from;
    }
  }
  copyUntil(reader.size);

  // 包头的数量和名表长度占用密钥流的前两项。
  let key = nextArc2Key(nextArc2Key(seed));
  let pos = ARC2.headerSize;
  for (let i = 0; i < count; i++) {
    const entry = entries[order?.[i] ?? i];
    for (const value of [entry.nameOffset, entry.dataOffset, entry.dataSize]) {
      key = nextArc2Key(key);
      out.writeUInt32LE((value ^ key) >>> 0, pos);
      pos += 4;
    }
  }
  return out;
}

// 索引顺序不代表物理顺序。重叠区间无法独立替换。
function physicalEntries(parsed) {
  const entries = [...parsed.entries].sort(
    (a, b) => a.dataOffset - b.dataOffset || a.dataSize - b.dataSize,
  );
  let end = parsed.namesBase + parsed.namesSize;
  for (const entry of entries) {
    if (entry.dataOffset < end) throw new Error(`ESC-ARC2 数据区间重叠：${entry.name}`);
    end = entry.dataOffset + entry.dataSize;
  }
  return entries;
}

/**
 * 独立只读校验 `ESC-ARC2` 落盘产物：
 * 1. 按 `comparator` 验证全部条目严格升序、无重名且全量二分查找 100% 命中；
 * 2. 验证物理数据区间无越界与重叠；
 * 3. 提供 `origSource` 时，断言成员集合一致且未声明变更成员逐字节零污染。
 */
export function verifyEscArc2(outSource, origSource = null, options = {}) {
  const { comparator = compareAsciiIgnoreCase, expectedChangedNames = [] } = options;
  const outReader = toReader(outSource, "ESC-ARC2 待验归档");
  const outParsed = readEscArc2(outSource);

  for (let i = 1; i < outParsed.entries.length; i++) {
    const cmp = comparator(outParsed.entries[i - 1].nameBytes, outParsed.entries[i].nameBytes);
    if (cmp >= 0) {
      throw new Error(
        `ESC-ARC2 目录排序或唯一性校验失败：#${i - 1} "${outParsed.entries[i - 1].name}" >= #${i} "${outParsed.entries[i].name}"`,
      );
    }
  }
  for (const entry of outParsed.entries) {
    const hit = findEscArc2Entry(outParsed, entry.nameBytes, comparator);
    if (!hit || hit.index !== entry.index) {
      throw new Error(`ESC-ARC2 二分查找未命中："${entry.name}" (index=${entry.index})`);
    }
  }

  physicalEntries(outParsed);

  const changedNames = [];

  if (origSource) {
    const origReader = toReader(origSource, "ESC-ARC2 原始归档");
    const origParsed = readEscArc2(origSource);
    if (outParsed.count !== origParsed.count) {
      throw new Error(`ESC-ARC2 成员数不一致：输出 ${outParsed.count}，原包 ${origParsed.count}`);
    }
    const expectedSet = new Set(expectedChangedNames);
    const origByOffset = new Map(origParsed.entries.map((e) => [e.nameOffset, e]));
    if (origParsed.seed !== outParsed.seed || !origParsed.namesRaw.equals(outParsed.namesRaw))
      throw new Error("ESC-ARC2 种子或名表发生变动");

    for (const entry of outParsed.entries) {
      const origEntry = origByOffset.get(entry.nameOffset);
      if (!origEntry) throw new Error(`ESC-ARC2 出现原包不存在的成员："${entry.name}"`);
      const outBytes = outReader.read(entry.dataOffset, entry.dataSize);
      const origBytes = origReader.read(origEntry.dataOffset, origEntry.dataSize);
      const same = outBytes.equals(origBytes);
      if (!same) {
        if (!expectedSet.has(entry.name)) {
          throw new Error(`ESC-ARC2 未声明成员发生意外变动："${entry.name}"`);
        }
        changedNames.push(entry.name);
      }
    }
  }

  return {
    count: outParsed.count,
    changedNames,
    unchangedCount: outParsed.count - changedNames.length,
  };
}

// ---------------------------------------------------------------------------
// 3. `acp\0` 变长位宽 LZW 解压与安全 9-bit 无损打包
// ---------------------------------------------------------------------------

// 探测时只检查最短头与魔数，具体区间在解析时核对。
function hasHeader(input, format) {
  const buf = toBuffer(input, format.magic.toString());
  return (
    buf.length >= format.headerSize && buf.subarray(0, format.magic.length).equals(format.magic)
  );
}

/** 识别 `acp\0` 压缩流。 */
export function isAcp(input) {
  return hasHeader(input, ACP);
}

/** 解压 Escude `acp\0` 变长位宽 LZW 流，强校验输出字节长度。 */
export function decompressAcp(input) {
  const buf = toBuffer(input, "acp 压缩输入");
  if (!isAcp(buf)) throw new Error("非 acp\\0 压缩流：魔数不匹配");
  const unpackedSize = buf.readUInt32BE(4);
  const out = Buffer.allocUnsafe(unpackedSize);
  const starts = [];

  let outPos = 0;
  let width = ACP.initBits;
  let bitBuf = 0;
  let bitCount = 0;
  let inPos = ACP.headerSize;

  while (outPos < unpackedSize) {
    while (bitCount < width && inPos < buf.length) {
      bitBuf = (bitBuf << 8) | buf[inPos++];
      bitCount += 8;
    }
    if (bitCount < width) {
      throw new Error(`acp\\0 码流提前截断：已解压 ${outPos}/${unpackedSize} 字节`);
    }
    bitCount -= width;
    const code = (bitBuf >>> bitCount) & ((1 << width) - 1);

    if (code === ACP.codeEof) break;
    if (code === ACP.codeGrow) {
      width += 1;
      if (width > ACP.maxBits) throw new Error(`acp\\0 异常位宽：${width}`);
    } else if (code === ACP.codeReset) {
      starts.length = 0;
      width = ACP.initBits;
    } else if (code < ACP.codeEof) {
      starts.push(outPos);
      out[outPos++] = code;
    } else {
      const dictIdx = code - ACP.codeFirstDict;
      if (dictIdx >= starts.length) {
        throw new Error(`acp\\0 字典索引越界：code=${code}, dictLen=${starts.length}`);
      }
      const st = starts[dictIdx];
      const len = (dictIdx + 1 < starts.length ? starts[dictIdx + 1] : outPos) - st + 1;
      if (outPos + len > unpackedSize) {
        throw new Error(`acp\\0 解压溢出：${outPos + len} > ${unpackedSize}`);
      }
      starts.push(outPos);
      // 必须逐字节复制以正确处理重叠自引用片段。
      for (let j = 0; j < len; j++) {
        out[outPos++] = out[st + j];
      }
    }
  }

  if (outPos !== unpackedSize) {
    throw new Error(`acp\\0 解压长度不符：实际 ${outPos}，头声明 ${unpackedSize}`);
  }
  return out;
}

/** 用固定 9 位字面量与周期清表写回，避免引擎切换字典位宽。 */
export function compressAcp(input) {
  const raw = toBuffer(input, "acp 待压输入");
  const totalCodes = raw.length + Math.floor(raw.length / ACP.literalResetInterval) + 1;
  const bodyCap = Math.ceil((totalCodes * ACP.initBits) / 8);
  const out = Buffer.allocUnsafe(ACP.headerSize + bodyCap);
  ACP.magic.copy(out, 0);
  out.writeUInt32BE(raw.length, 4);

  let outPos = ACP.headerSize;
  let bitBuf = 0;
  let bitCount = 0;

  // 高位先出，保留不足一个字节的尾位。
  function emit9(code) {
    bitBuf = (bitBuf << ACP.initBits) | code;
    bitCount += ACP.initBits;
    while (bitCount >= 8) {
      bitCount -= 8;
      out[outPos++] = (bitBuf >>> bitCount) & 0xff;
    }
  }

  for (let i = 0; i < raw.length; i++) {
    emit9(raw[i]);
    if ((i + 1) % ACP.literalResetInterval === 0) emit9(ACP.codeReset);
  }
  emit9(ACP.codeEof);
  if (bitCount > 0) {
    out[outPos++] = (bitBuf << (8 - bitCount)) & 0xff;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. 剧情脚本容器：`ESCR1_00`（旧/中代）与 `@mess:__`（2026 新代 `.001`）
// ---------------------------------------------------------------------------

/** 识别带字节码的 `ESCR1_00` 剧情脚本。 */
export function isEscr1(input) {
  return hasHeader(input, ESCR1);
}

/** 识别与字节码分离的 `@mess:__` 消息表。 */
export function isMess001(input) {
  return hasHeader(input, MESS001);
}

// 两代脚本都用相对池首的偏移。旧版在偏移表后插入字节码，新版把池长放在头部。
function readScript(input, format) {
  const label = format.magic.toString();
  const buf = toBuffer(input, label);
  if (!hasHeader(buf, format)) throw new Error(`${label} 脚本头无效`);
  const count = buf.readUInt32LE(8);
  const end = format.headerSize + count * 4;
  if (end > buf.length) throw new Error(`${label} 偏移表越界`);
  let poolStart = end;
  let poolSizePos = 12;
  let bytecode;
  if (format === ESCR1) {
    if (end + 4 > buf.length) throw new Error("ESCR1_00 缺少字节码长度");
    poolSizePos = end + 4 + buf.readUInt32LE(end);
    poolStart = poolSizePos + 4;
    if (poolStart > buf.length) throw new Error("ESCR1_00 字节码区越界");
    bytecode = Buffer.from(buf.subarray(end + 4, poolSizePos));
  }
  if (poolStart + buf.readUInt32LE(poolSizePos) !== buf.length)
    throw new Error(`${label} 字符串池长度不符`);
  let pool = buf.subarray(poolStart);
  if (format === MESS001) {
    pool = Buffer.from(pool);
    xorMessPool(pool);
  }
  const offsets = Array.from({ length: count }, (_, i) =>
    buf.readUInt32LE(format.headerSize + i * 4),
  );
  const rawStrings = offsets.map((offset, i) =>
    Buffer.from(readCStringBytes(pool, offset, `${label} #${i}`)),
  );
  if (format === ESCR1) {
    if (rawStrings[0]?.length) throw new Error("ESCR1_00 索引 #0 必须为空");
    return { count, offsets, rawStrings, bytecode };
  }
  return { count, offsets, rawStrings };
}

// 终止符也参与异或，读写只操作各自的副本。
function xorMessPool(pool) {
  for (let i = 0; i < pool.length; i++) pool[i] ^= MESS001.xorKey;
}

// 先确定每条的最终字节，再一次分配偏移表和含 NUL 的字符串池。
function writeScript(input, replacements, format) {
  const label = format.magic.toString();
  const parsed = input?.rawStrings ? input : readScript(input, format);
  const { count, bytecode } = parsed;
  const changes = toReplacementMap(replacements, Number, label);
  // 同一字符串可以被多个偏移引用，空写回保留原池布局。
  if (!changes.size && input instanceof Uint8Array) return Buffer.from(input);
  const strings = parsed.rawStrings.slice();
  for (const [i, value] of changes) {
    if (!Number.isInteger(i) || i < 0 || i >= count) throw new Error(`${label} 替换索引越界：${i}`);
    if (value.includes(0)) throw new Error(`${label} #${i} 替换串含 NUL`);
    strings[i] = value;
  }
  if (format === ESCR1 && strings[0]?.length) throw new Error("ESCR1_00 索引 #0 必须为空");
  const end = format.headerSize + count * 4;
  const poolStart = format === ESCR1 ? end + 8 + bytecode.length : end;
  const size = strings.reduce((n, s) => n + s.length + 1, 0);
  const out = Buffer.alloc(poolStart + size);
  format.magic.copy(out);
  out.writeUInt32LE(count, 8);
  if (format === ESCR1) {
    out.writeUInt32LE(bytecode.length, end);
    bytecode.copy(out, end + 4);
    out.writeUInt32LE(size, poolStart - 4);
  } else {
    out.writeUInt32LE(size, 12);
  }
  let pos = poolStart;
  for (const [i, bytes] of strings.entries()) {
    out.writeUInt32LE(pos - poolStart, format.headerSize + i * 4);
    bytes.copy(out, pos);
    pos += bytes.length + 1;
  }
  if (format === MESS001) xorMessPool(out.subarray(poolStart));
  return out;
}

// 从成品重新解析，按索引比对，允许译文变长导致后续偏移变化。
function verifyScript(output, original, options, format) {
  const out = readScript(output, format);
  const changedIndices = [];
  if (original) {
    const orig = readScript(original, format);
    if (out.count !== orig.count) throw new Error(`${format.magic} 字符串数量变化`);
    if (format === ESCR1 && !out.bytecode.equals(orig.bytecode))
      throw new Error("ESCR1_00 字节码发生变化");
    const expected = new Set(options?.expectedChangedIndices);
    for (const [i, bytes] of out.rawStrings.entries()) {
      if (bytes.equals(orig.rawStrings[i])) continue;
      if (!expected.has(i)) throw new Error(`${format.magic} 未声明索引 #${i} 发生变动`);
      changedIndices.push(i);
    }
  }
  return { count: out.count, changedIndices };
}

/** 保留字节码和原始字符串，半角压缩由调用方按本作规则还原。 */
export function readEscr1(input) {
  return readScript(input, ESCR1);
}

/** 按索引替换字符串，保留 `#0` 空哨兵。 */
export function writeEscr1(input, replacements) {
  return writeScript(input, replacements, ESCR1);
}

/** 核对字节码与 `expectedChangedIndices` 之外的原串。 */
export function verifyEscr1(out, orig, options) {
  return verifyScript(out, orig, options, ESCR1);
}

/** 返回解密后的 `.001` 原始字符串。 */
export function readMess001(input) {
  return readScript(input, MESS001);
}

/** 按索引替换消息并重新加密。 */
export function writeMess001(input, replacements) {
  return writeScript(input, replacements, MESS001);
}

/** 核对 `expectedChangedIndices` 之外的消息。 */
export function verifyMess001(out, orig, options) {
  return verifyScript(out, orig, options, MESS001);
}

// ---------------------------------------------------------------------------
// 5. 数据库容器：`LIST` 分块表（旧/中代）与 `mdb\0` 多表池（2026 新代）
// ---------------------------------------------------------------------------

/** 检测缓冲区是否为 `LIST` 分块数据库。 */
export function isListDb(input) {
  const buf = toBuffer(input, "LIST 输入");
  return hasHeader(buf, LIST_DB) && buf.readUInt32LE(4) === buf.length - LIST_DB.headerSize;
}

/**
 * 解析 `LIST` 分块数据库。
 * 严格按 `bodyLen === len - 8` 切分全部 `(id: int32LE, data)` 块，
 * 自然兼容 `9999`、`-1` 及带非 1 字节附载的尾块，不硬编码哨兵值。
 */
export function readListDb(input) {
  const buf = toBuffer(input, "LIST 输入");
  if (!isListDb(buf)) throw new Error("非 LIST 数据库：魔数或体长不匹配");
  const bodyLen = buf.readUInt32LE(4);
  const blocks = [];
  let pos = LIST_DB.headerSize;

  while (pos < buf.length) {
    if (pos + LIST_DB.chunkHeaderSize > buf.length) {
      throw new Error(`LIST 块头截断：偏移 ${pos}`);
    }
    const id = buf.readInt32LE(pos);
    const size = buf.readUInt32LE(pos + 4);
    const dataStart = pos + LIST_DB.chunkHeaderSize;
    if (dataStart + size > buf.length) {
      throw new Error(`LIST 块 id=${id} 越界：[${dataStart}, ${dataStart + size})`);
    }
    blocks.push({
      index: blocks.length,
      id,
      data: Buffer.from(buf.subarray(dataStart, dataStart + size)),
    });
    pos = dataStart + size;
  }

  return { bodyLen, blocks };
}

/**
 * 在副本上修补 `LIST` 块内的单个定长文本槽位。
 * 强校验 `encoded.length < fieldSize` 且无内嵌 NUL；写回 `encoded + 0x00`，
 * 余位默认按 `0x20` 空格填充（传 `preserveTail: true` 可保留原槽位 NUL 后字节）。
 */
export function patchListField(blockData, offset, fieldSize, encodedBytes, options = {}) {
  const src = toBuffer(blockData, "LIST 块数据");
  const val = toBuffer(encodedBytes, "LIST 定长字段值");
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(fieldSize) ||
    offset < 0 ||
    fieldSize <= 0 ||
    offset + fieldSize > src.length
  ) {
    throw new Error(`LIST 字段槽位越界：[${offset}, ${offset + fieldSize})，块长 ${src.length}`);
  }
  if (val.includes(0)) throw new Error(`LIST 字段偏移 ${offset} 写入值不得包含 NUL`);
  if (val.length >= fieldSize) {
    throw new Error(
      `LIST 字段偏移 ${offset} 字节超限：写入 ${val.length}B >= 槽宽 ${fieldSize}B（须留 1B NUL）`,
    );
  }
  const out = Buffer.from(src);
  val.copy(out, offset);
  out[offset + val.length] = 0;
  if (!options.preserveTail) {
    out.fill(
      options.padByte ?? LIST_DB.defaultPadByte,
      offset + val.length + 1,
      offset + fieldSize,
    );
  }
  return out;
}

/** 将 `LIST` 块数组重组为完整二进制缓冲区。 */
export function writeListDb(blocks) {
  if (!Array.isArray(blocks)) throw new Error("writeListDb 输入须为 blocks 数组");
  const parts = [];
  let bodyLen = 0;
  for (const blk of blocks) {
    const data = toBuffer(blk.data, `LIST 块 id=${blk.id}`);
    const ch = Buffer.allocUnsafe(LIST_DB.chunkHeaderSize);
    ch.writeInt32LE(blk.id, 0);
    ch.writeUInt32LE(data.length, 4);
    parts.push(ch, data);
    bodyLen += LIST_DB.chunkHeaderSize + data.length;
  }
  const head = Buffer.allocUnsafe(LIST_DB.headerSize);
  LIST_DB.magic.copy(head, 0);
  head.writeUInt32LE(bodyLen, 4);
  return Buffer.concat([head, ...parts]);
}

/** 独立校验 `LIST` 数据库：断言块数、各块 ID 与长度不变，且未声明块零污染。 */
export function verifyListDb(outBuf, origBuf = null, options = {}) {
  const out = readListDb(outBuf);
  const changedBlockIds = [];
  if (origBuf) {
    const orig = readListDb(origBuf);
    if (out.blocks.length !== orig.blocks.length) {
      throw new Error(`LIST 块数不一致：${out.blocks.length} !== ${orig.blocks.length}`);
    }
    const expected = new Set(options.expectedChangedBlockIds ?? []);
    for (let i = 0; i < out.blocks.length; i++) {
      if (out.blocks[i].id !== orig.blocks[i].id) {
        throw new Error(`LIST 第 ${i} 块 ID 变动：${out.blocks[i].id} !== ${orig.blocks[i].id}`);
      }
      if (out.blocks[i].data.length !== orig.blocks[i].data.length) {
        throw new Error(
          `LIST 块 id=${out.blocks[i].id} 长度变动：${out.blocks[i].data.length} !== ${orig.blocks[i].data.length}`,
        );
      }
      if (!out.blocks[i].data.equals(orig.blocks[i].data)) {
        if (!expected.has(out.blocks[i].id)) {
          throw new Error(`LIST 未声明块 id=${out.blocks[i].id} 发生变动`);
        }
        changedBlockIds.push(out.blocks[i].id);
      }
    }
  }
  return { blockCount: out.blocks.length, changedBlockIds };
}

/** 检测缓冲区是否为 `mdb\0` 多表数据库。 */
export function isMdb(input) {
  const buf = toBuffer(input, "mdb\\0 输入");
  return (
    buf.length >= MDB.headerSize + MDB.eofSentinelSize &&
    buf.subarray(0, MDB.magic.length).equals(MDB.magic)
  );
}

/** 解析 `mdb\0` 多表数据库（含全部表名、列定义、行缓冲、字符串池与末尾 4B 终止符）。 */
export function readMdb(input) {
  const buf = toBuffer(input, "mdb\\0 输入");
  if (!isMdb(buf)) throw new Error("非 mdb\\0 数据库：魔数不匹配");
  const tables = [];
  let pos = MDB.headerSize;

  // 每张表依次存放三个带长度前缀的区段。只有表头长度为零才结束整个文件。
  function readSection(label) {
    if (pos + 4 > buf.length) throw new Error(`mdb\\0 ${label}缺少长度：偏移 ${pos}`);
    const size = buf.readUInt32LE(pos);
    const start = pos + 4;
    pos = start + size;
    if (pos > buf.length) throw new Error(`mdb\\0 ${label}越界：偏移 ${start}`);
    return Buffer.from(buf.subarray(start, pos));
  }

  while (pos + MDB.eofSentinelSize <= buf.length) {
    const headerRaw = readSection("表头");
    if (!headerRaw.length) {
      if (pos !== buf.length) throw new Error(`mdb\\0 终止符后存在多余字节：偏移 ${pos}`);
      return { tables };
    }
    if (headerRaw.length < MDB.tableHeaderFixed)
      throw new Error(`mdb\\0 表头截断：表 #${tables.length}`);
    const rowsRaw = readSection("行数据");
    const poolRaw = readSection("字符串池");
    const rowsLen = rowsRaw.length;
    const headerLen = headerRaw.length;
    const nameOffset = headerRaw.readUInt32LE(0);
    const colCount = headerRaw.readUInt32LE(4);
    if (MDB.tableHeaderFixed + colCount * MDB.colDefSize !== headerLen) {
      throw new Error(`mdb\\0 表头列数与头长不符：colCount=${colCount}, headerLen=${headerLen}`);
    }

    const name = decodeCp932(readCStringBytes(poolRaw, nameOffset, `mdb 表名 #${tables.length}`));
    const cols = [];
    let rowStride = 0;
    for (let c = 0; c < colCount; c++) {
      const cp = MDB.tableHeaderFixed + c * MDB.colDefSize;
      const type = headerRaw.readUInt16LE(cp);
      const size = headerRaw.readUInt16LE(cp + 2);
      const colNameOff = headerRaw.readUInt32LE(cp + 4);
      const colName = decodeCp932(readCStringBytes(poolRaw, colNameOff, `mdb 列名 ${name}#${c}`));
      cols.push({
        index: c,
        type,
        size,
        nameOffset: colNameOff,
        name: colName,
        offsetInRow: rowStride,
      });
      rowStride += size;
    }
    if (rowStride === 0 || rowsLen % rowStride !== 0) {
      throw new Error(`mdb\\0 表 "${name}" 行长不整除：rowsLen=${rowsLen}, rowStride=${rowStride}`);
    }

    tables.push({
      index: tables.length,
      name,
      nameOffset,
      headerRaw,
      cols,
      rowStride,
      rowCount: rowsLen / rowStride,
      rowsRaw,
      poolRaw,
    });
  }

  throw new Error(`mdb\\0 缺少 4 字节终止符：偏移 ${pos}`);
}

// 表与列都支持名称和下标，最终按实际位置核对变更。
function resolveMdbItem(items, ref, label) {
  const item = typeof ref === "number" ? items[ref] : items.find((x) => x.name === ref);
  if (!item) throw new Error(`mdb\\0 找不到${label}：${ref}`);
  return item;
}

// 读写与校验使用同一行列定位规则，避免误把数值列当作字符串偏移。
function stringField(table, row, colRef) {
  if (!Number.isInteger(row) || row < 0 || row >= table.rowCount)
    throw new Error(`mdb\\0 表 ${table.name} 行号越界：${row}`);
  const col = resolveMdbItem(table.cols, colRef, `${table.name} 的列`);
  if (col.type !== MDB.stringColType || col.size !== 4)
    throw new Error(`mdb\\0 ${table.name}.${col.name} 不是字符串偏移列`);
  return { pos: row * table.rowStride + col.offsetInRow, row, col: col.name };
}

/** 按行号和列名或下标读取原始字符串。 */
export function readMdbStringBytes(table, row, col) {
  return Buffer.from(readFieldBytes(table, stringField(table, row, col)));
}

// 校验时直接比较字符串切片，对外读取才复制。
function readFieldBytes(table, { pos, row, col }) {
  const offset = table.rowsRaw.readUInt32LE(pos);
  return readCStringBytes(table.poolRaw, offset, `mdb ${table.name}[${row}].${col}`);
}

// 用表对象和行内字段的绝对字节位置分组，允许混用名称与下标。
function groupMdbChanges(tables, changes) {
  const groups = new Map();
  for (const change of changes) {
    const table = resolveMdbItem(tables, change.table, "表");
    const field = stringField(table, change.row, change.col);
    if (!groups.has(table)) groups.set(table, new Map());
    groups.get(table).set(field.pos, { ...field, value: change.value });
  }
  return groups;
}

/** 按 `{ table, row, col, value }` 替换字符串。同表相同译文只追加一次，保留共享原串。 */
export function writeMdb(input, changes = []) {
  const { tables } = input?.tables ? input : readMdb(input);
  const groups = groupMdbChanges(tables, changes);
  const parts = [MDB.magic];
  for (const table of tables) {
    const edits = groups.get(table);
    const rows = edits ? Buffer.from(table.rowsRaw) : table.rowsRaw;
    const pool = [table.poolRaw];
    const offsets = new Map();
    let size = table.poolRaw.length;
    for (const [pos, change] of edits ?? []) {
      const bytes = toBuffer(change.value, `mdb ${table.name}[${change.row}].${change.col}`);
      if (bytes.includes(0))
        throw new Error(`mdb ${table.name}[${change.row}].${change.col} 写入值含 NUL`);
      const key = bytes.toString("hex");
      if (!offsets.has(key)) {
        offsets.set(key, size);
        pool.push(bytes, Buffer.alloc(1));
        size += bytes.length + 1;
      }
      rows.writeUInt32LE(offsets.get(key), pos);
    }
    parts.push(
      uint32(table.headerRaw.length),
      table.headerRaw,
      uint32(rows.length),
      rows,
      uint32(size),
    );
    for (const chunk of pool) parts.push(chunk);
  }
  parts.push(Buffer.alloc(MDB.eofSentinelSize));
  return Buffer.concat(parts);
}

// 表头、行区与字符串池各自带一个小端长度前缀。
function uint32(value) {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32LE(value);
  return buf;
}

/** 原池只能追加。行区只有 `expectedChanges` 指定的偏移字段允许变化。 */
export function verifyMdb(outBuf, origBuf, options = {}) {
  const { tables } = readMdb(outBuf);
  const changedCells = [];
  if (!origBuf) return { tableCount: tables.length, changedCells };
  const orig = readMdb(origBuf);
  if (tables.length !== orig.tables.length) throw new Error("mdb\\0 表数变化");
  const groups = groupMdbChanges(orig.tables, options.expectedChanges ?? []);
  for (const source of orig.tables) {
    const out = tables[source.index];
    if (
      !source.headerRaw.equals(out.headerRaw) ||
      source.rowCount !== out.rowCount ||
      !source.poolRaw.equals(out.poolRaw.subarray(0, source.poolRaw.length))
    ) {
      throw new Error(`mdb\\0 表 ${source.name} 结构、行数或原字符串池变化`);
    }
    // 原池和偏移都不变时，共享字符串的所有引用自然保持不变。
    const edits = groups.get(source);
    for (const field of edits?.values() ?? []) {
      const { pos, row, col } = field;
      if (!readFieldBytes(source, field).equals(readFieldBytes(out, field))) {
        changedCells.push({ table: source.name, row, col });
      }
      // 只在解析副本里还原允许变化的偏移，再一次比对整个行区。
      out.rowsRaw.writeUInt32LE(source.rowsRaw.readUInt32LE(pos), pos);
    }
    if (!source.rowsRaw.equals(out.rowsRaw))
      throw new Error(`mdb\\0 表 ${source.name} 未声明字段发生变动`);
  }
  return { tableCount: tables.length, changedCells };
}
