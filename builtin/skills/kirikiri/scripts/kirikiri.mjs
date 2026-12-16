/**
 * 吉里吉里（Kirikiri2 / Kirikiri Z）确定性底层原语，随 `.generic` 独立打包，仅依赖 Node 内置模块。
 * 覆盖三类能力：XP3 v1/v2 与 EXE 内嵌归档按需读写校验、脚本文本编码与 `FEFE01` 双向转换、TTF 垂直度量与独立别名校准校验。
 * 所有写回与校准接口均不修改调用方输入缓冲区，返回全新 `Buffer`。
 */
import { isUtf8 } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import zlib from "node:zlib";

const XP3 = Object.freeze({
  magic: Buffer.from("5850330d0a200a1a8b6701", "hex"), // 11 字节 XP3 归档魔数（XP3\r\n \n\x1a\x8bg\x01）
  v1HeaderSize: 19, // XP3 v1 头长：11B 魔数 + 8B 索引起点
  v2HeaderSize: 40, // XP3 v2 头长：11B 魔数 + 8B(=23) + 4B minorVersion + 1B flag(0x80) + 8B(=0) + 8B 索引偏移
  v2ContinuationOffset: 23, // XP3 v2 首个索引指针固定指向相对偏移 23
  indexHeaderSize: 9, // 标志位和磁盘长度，压缩时另附 8 字节原长。
  v2MinorVersion: 1, // 实证 XP3 v2 次版本号
  indexFlagCompressed: 0x01, // 索引块 zlib 压缩标志位
  indexFlagContinue: 0x80, // 索引链续接标志位（v2 扩展头与分段索引共用）
  infoFlagProtected: 0x80000000, // TVP_XP3_FILE_PROTECTED 保护标记位（仅声明，不必然加密）
  segFlagCompressed: 0x01, // 成员数据段 zlib 压缩标志位
  infoFixedSize: 22, // info 子块定长前缀：4B flags + 8B origSize + 8B compSize + 2B nameChars
  segEntrySize: 28, // 单个 segm 条目长度：4B flags + 8B offset + 8B origSize + 8B compSize
  chunkHeaderSize: 12, // 块头长度：4B ASCII tag + 8B u64 size
  defaultOverlayScanBytes: 32 * 1024 * 1024, // 扫描 EXE Overlay 魔数的默认上限（32 MiB）
  scanWindowBytes: 64 * 1024, // 滑动扫描窗口大小
  adlerMod: 65521, // Adler-32 素数模数
  adlerNmax: 5552, // uint32 不溢出的单批最大累加字节数
});

const PSB_MAGIC = Buffer.from("PSB\0");
const TJS_MAGIC = Buffer.from("TJS2100\0");
const TEXT_HEADERS = Object.freeze({
  fefe01: Buffer.from("fefe01fffe", "hex"), // 仅交换文件头之后的 UTF-16LE 字节。
  "utf16le-bom": Buffer.from("fffe", "hex"),
  "utf8-bom": Buffer.from("efbbbf", "hex"),
});

const TTF = Object.freeze({
  sfntTrueType: 0x00010000, // 标准 TrueType sfnt 版本号
  sfntTrue: 0x74727565, // Apple 'true' TrueType 标识
  sfntOpenType: 0x4f54544f, // CFF OpenType 'OTTO' 标识
  checksumMagic: 0xb1b0afba, // OpenType head.checkSumAdjustment 校验魔数
  os2MinSize: 78, // 读取/写入 usWinDescent（偏移 76..78）所需的 OS/2 最小字节数
  winLangEnUs: 0x0409, // Windows name 表英语（美国）语言 ID
  defaultFamilyName: "LGBaseFontKR", // 默认独立族名，避开宿主已装原版同名冲突与删文件测试假阳性
  defaultAscentRatio: 0.86, // 对齐 MS Gothic (0.859) 的实证默认上升比例
  defaultDescentRatio: 0.14, // 对齐 MS Gothic (0.141) 的实证默认下降比例
  defaultLineGap: 0, // 默认行距增量
  colrTables: Object.freeze(["COLR", "CPAL"]), // 老构建拒收 COLR v1 时可选剥离的彩色字形表
});

const DECODER_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); // 文件头由解码入口剥离，保留正文中的 `U+FEFF`。
const DECODER_CP932 = new TextDecoder("shift_jis", { fatal: true }); // 严格 CP932（Shift-JIS）解码器

/** 将 Buffer 或 Uint8Array 归一化为 Buffer，拦截非法输入类型。 */
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error(`${label} 必须是 Buffer 或 Uint8Array`);
}

/** 索引和载荷共用同一读取边界。外部读取器须返回请求的全部字节。 */
function toReader(source) {
  const buf = source instanceof Uint8Array ? toBuffer(source, "XP3 输入") : null;
  const size = buf?.length ?? source?.size;
  if (!Number.isSafeInteger(size) || size < 0 || (!buf && typeof source.read !== "function")) {
    throw new Error("XP3 输入须为字节数组或同步读取器 { size, read(offset, length) }");
  }
  return {
    size,
    // 在分配读取缓冲区前拦截损坏索引或非法调用参数中的越界与非整数偏移。
    read(offset, length) {
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length < 0 ||
        offset + length > size
      ) {
        throw new Error(`XP3 读取越界或参数非法：[${offset}, ${offset + length})，总长 ${size}`);
      }
      if (buf) return buf.subarray(offset, offset + length);
      if (!length) return Buffer.alloc(0);
      const data = toBuffer(source.read(offset, length), "XP3 read() 返回值");
      if (data.length !== length) {
        throw new Error(`XP3 短读：偏移 ${offset} 期望 ${length} 字节，实际 ${data.length}`);
      }
      return data;
    },
  };
}

/** 读取 uint64 LE 并转为安全 JS 整数，超出安全整数上限立即报错。 */
function readU64(buf, offset, label) {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} 数值超出安全整数上限：${val}`);
  }
  return Number(val);
}

/** 归档偏移可能超过 4 GiB，写入时保留完整的 64 位字段。 */
function writeU64(buf, offset, value) {
  buf.writeBigUInt64LE(BigInt(value), offset);
}

/** 构造 XP3 四字节块：`tag(4B) + size(8B) + payload`（按 latin1 写出，与读取对称）。 */
function makeXp3Chunk(tag, payload) {
  if (typeof tag !== "string" || tag.length !== 4) {
    throw new Error(`XP3 块标识必须为 4 字节字符串：${JSON.stringify(tag)}`);
  }
  const tagBuf = Buffer.from(tag, "latin1");
  const out = Buffer.allocUnsafe(XP3.chunkHeaderSize + payload.length);
  tagBuf.copy(out, 0);
  writeU64(out, 4, payload.length);
  payload.copy(out, XP3.chunkHeaderSize);
  return out;
}

/** 查找时忽略前导斜杠、目录分隔符差异与大小写。 */
function normalizeLookupKey(name) {
  return name.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
}

/** 普通归档保留大小写。仅挂载根目录的补丁只写小写文件名。 */
function normalizeWriteName(name, flatten) {
  const cleaned = name.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.endsWith("/") || cleaned.includes("\0")) {
    throw new Error(`非法的 XP3 成员名：${JSON.stringify(name)}`);
  }
  return flatten ? cleaned.slice(cleaned.lastIndexOf("/") + 1).toLowerCase() : cleaned;
}

/** 稳定字典序比较（按 UTF-16 码元序）。 */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// XP3 归档

/** 计算标准 Adler-32 校验和（返回无符号 32 位整数）。 */
export function adler32(input) {
  const buf = toBuffer(input, "adler32 输入");
  let a = 1; // 低 16 位累加和
  let b = 0; // 高 16 位二次累加和
  // 按 5552 字节分批取模，确保 uint32 不溢出且避免逐字节取模开销
  for (let i = 0; i < buf.length;) {
    const end = Math.min(i + XP3.adlerNmax, buf.length);
    while (i < end) {
      a += buf[i++];
      b += a;
    }
    a %= XP3.adlerMod;
    b %= XP3.adlerMod;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * 扫描独立 `.xp3` 或 EXE PE Overlay 中的 XP3 魔数偏移；未命中返回 -1。
 * 独立 XP3 位于偏移 0；自包含 EXE 内嵌 XP3 位于 PE 映像之后（通常数 MiB 内）。
 */
export function findXp3Offset(source, maxScanBytes) {
  return scanXp3Offset(toReader(source), maxScanBytes);
}

/** 独立归档只读魔数，内嵌归档分窗口搜索。 */
function scanXp3Offset(reader, maxScanBytes = XP3.defaultOverlayScanBytes) {
  if (reader.size < XP3.v1HeaderSize) return -1;
  if (reader.read(0, XP3.magic.length).equals(XP3.magic)) return 0;

  const limit = Math.min(reader.size, maxScanBytes);
  const step = XP3.scanWindowBytes - (XP3.magic.length - 1); // 窗口重叠 10B，防止魔数跨块漏检
  for (let off = 0; off < limit; off += step) {
    const len = Math.min(XP3.scanWindowBytes, limit - off);
    const hit = reader.read(off, len).indexOf(XP3.magic);
    if (hit >= 0) return off + hit;
    if (off + len >= limit) break;
  }
  return -1;
}

/** 按魔数判断输入（独立 `.xp3` 或内嵌 EXE）是否包含 XP3 归档。 */
export function isXp3(source, maxScanBytes) {
  return findXp3Offset(source, maxScanBytes) >= 0;
}

/** 顶层块和 `File` 子块使用同一布局。切片限定在父块内，避免跨块读取。 */
function* xp3Chunks(buf) {
  for (let pos = 0; pos < buf.length;) {
    const start = pos + XP3.chunkHeaderSize;
    if (start > buf.length) throw new Error(`XP3 块头在偏移 ${pos} 截断`);
    const tag = buf.toString("latin1", pos, pos + 4);
    const end = start + readU64(buf, pos + 4, `XP3 ${tag} 长度`);
    if (end > buf.length) throw new Error(`XP3 ${tag} 块在偏移 ${pos} 越界`);
    yield { tag, data: buf.subarray(start, end) };
    pos = end;
  }
}

/** 保留所有 `segm` 段和 `time` 等附加子块，重封时只需更新数据偏移。 */
function readXp3File(file) {
  let info, segs, hash;
  const extraChunks = [];
  for (const { tag, data } of xp3Chunks(file)) {
    if (tag === "info") {
      if (data.length < XP3.infoFixedSize) throw new Error("XP3 info 子块截断");
      const end = XP3.infoFixedSize + data.readUInt16LE(20) * 2; // 文件名长度按 UTF-16 码元计。
      if (end > data.length) throw new Error("XP3 info 文件名越界");
      info = {
        name: data.toString("utf16le", XP3.infoFixedSize, end),
        infoFlags: data.readUInt32LE(0),
        origSize: readU64(data, 4, "XP3 info.origSize"),
        compSize: readU64(data, 12, "XP3 info.compSize"),
      };
    } else if (tag === "segm") {
      if (data.length % XP3.segEntrySize) throw new Error("XP3 segm 子块截断");
      segs = [];
      for (let pos = 0; pos < data.length; pos += XP3.segEntrySize) {
        segs.push({
          flags: data.readUInt32LE(pos),
          offset: readU64(data, pos + 4, "XP3 segm.offset"),
          origSize: readU64(data, pos + 12, "XP3 segm.origSize"),
          compSize: readU64(data, pos + 20, "XP3 segm.compSize"),
        });
      }
    } else if (tag === "adlr") {
      if (data.length !== 4) throw new Error("XP3 adlr 子块长度异常");
      hash = data.readUInt32LE(0);
    } else {
      extraChunks.push({ tag, data });
    }
  }
  if (!info || !segs || hash == null) throw new Error("XP3 File 缺少 info、segm 或 adlr 子块");
  return {
    ...info,
    key: normalizeLookupKey(info.name),
    isProtectedFlag: (info.infoFlags & XP3.infoFlagProtected) !== 0,
    adler32: hash,
    segs,
    extraChunks,
  };
}

/** 索引和成员段共用压缩格式。明文段也必须符合声明长度。 */
function unpackXp3(data, compressed, size, label) {
  if (compressed) {
    try {
      data = zlib.inflateSync(data, { maxOutputLength: Math.max(1, size) });
    } catch (cause) {
      throw new Error(`XP3 ${label} 解压失败，数据可能损坏或已加密`, { cause });
    }
  }
  if (data.length !== size) {
    throw new Error(`XP3 ${label} 长度不符：期望 ${size}，实际 ${data.length}`);
  }
  return data;
}

/**
 * 读取 XP3 归档目录（支持独立 `.xp3`、EXE PE Overlay、v1/v2 链式索引、多段 `segm` 与大文件随机读取器）。
 * 不提前加载大媒体载荷，返回的结构化对象可直接交给 `readXp3Entry()` 或 `writeXp3()`。
 */
export function readXp3(source, options = {}) {
  const reader = toReader(source);
  const baseOffset = options.baseOffset ?? scanXp3Offset(reader, options.maxScanBytes);
  if (!Number.isSafeInteger(baseOffset) || baseOffset < 0) {
    throw new Error("未在输入中找到有效的 XP3 魔数（XP3\\r\\n \\n\\x1a\\x8bg\\x01）");
  }
  if (baseOffset + XP3.v1HeaderSize > reader.size) {
    throw new Error(`XP3 头部截断：baseOffset=${baseOffset}, size=${reader.size}`);
  }
  if (options.baseOffset != null && !reader.read(baseOffset, XP3.magic.length).equals(XP3.magic)) {
    throw new Error(`指定偏移 ${baseOffset} 处不是有效的 XP3 魔数`);
  }

  const first = readU64(reader.read(baseOffset + XP3.magic.length, 8), 0, "XP3 索引起点");
  let version = 1;
  let minorVersion = 0;
  let indexCompressed = false;
  const entries = [];
  const visited = new Set(); // 链上的偏移均相对于归档起点，不能重复。
  let cursor = first;
  while (true) {
    if (visited.has(cursor)) throw new Error(`XP3 索引链在偏移 ${cursor} 循环引用`);
    visited.add(cursor);
    const start = baseOffset + cursor;
    const header = reader.read(start, XP3.indexHeaderSize);
    const flag = header[0];
    const length = readU64(header, 1, "XP3 索引长度");
    const compressed = (flag & XP3.indexFlagCompressed) !== 0;
    const afterHeader = start + header.length;
    const size = compressed ? readU64(reader.read(afterHeader, 8), 0, "XP3 索引原长") : length;
    const dataOffset = afterHeader + (compressed ? 8 : 0);
    indexCompressed ||= compressed;
    // v2 扩展头就是一个空的续接块，沿用普通索引链读取下一跳。
    if (
      cursor === first &&
      first === XP3.v2ContinuationOffset &&
      flag === XP3.indexFlagContinue &&
      !length
    ) {
      version = 2;
      minorVersion = reader.read(baseOffset + XP3.v1HeaderSize, 4).readUInt32LE();
    }
    const index = unpackXp3(reader.read(dataOffset, length), compressed, size, "索引");
    for (const { tag, data } of xp3Chunks(index)) {
      if (tag === "File") entries.push(readXp3File(data));
    }
    if (!(flag & XP3.indexFlagContinue)) break;
    cursor = readU64(reader.read(dataOffset + length, 8), 0, "XP3 续索引偏移");
  }

  // 校验全部成员数据段范围并建立大小写不敏感查找索引
  const byKey = new Map();
  const duplicateKeys = [];
  let protectedCount = 0;
  for (const entry of entries) {
    if (entry.isProtectedFlag) protectedCount += 1;
    let segOrigSum = 0;
    for (const seg of entry.segs) {
      const absStart = baseOffset + seg.offset;
      const absEnd = absStart + seg.compSize;
      if (absEnd > reader.size) {
        throw new Error(
          `XP3 成员 ${entry.name} 数据段越界：[${absStart}, ${absEnd}) 超出总长 ${reader.size}`,
        );
      }
      segOrigSum += seg.origSize;
    }
    // 仅以 `origSize` 判定失配：既识别 Releaser 虚标诱饵，又兼容部分打包器将普通成员 `info.compSize` 置 0。
    entry.hasSizeMismatch = segOrigSum !== entry.origSize;
    if (byKey.has(entry.key)) duplicateKeys.push(entry.name);
    byKey.set(entry.key, entry);
  }

  return {
    version,
    minorVersion,
    baseOffset,
    size: reader.size,
    indexCompressed,
    protectedCount,
    duplicateKeys,
    entries,
    byKey,
    reader,
  };
}

/** 按路径查找 XP3 成员（兼容正反斜杠与 ASCII 大小写不敏感）。 */
export function findXp3Entry(archive, name) {
  return archive.byKey.get(normalizeLookupKey(name)) ?? null;
}

/** 保护位本身不代表加密。以实际段长度、解压结果和明文校验和为准。 */
export function readXp3Entry(archive, entryOrName) {
  const entry = typeof entryOrName === "string" ? findXp3Entry(archive, entryOrName) : entryOrName;
  if (!entry) throw new Error(`XP3 归档中不存在成员：${entryOrName}`);
  if (entry.hasSizeMismatch) throw new Error(`XP3 成员 ${entry.name} 的 info 与 segm 长度不符`);
  const parts = entry.segs.map((seg, i) =>
    unpackXp3(
      archive.reader.read(archive.baseOffset + seg.offset, seg.compSize),
      seg.flags & XP3.segFlagCompressed,
      seg.origSize,
      `${entry.name} 第 ${i} 段`,
    ),
  );
  const out = Buffer.concat(parts); // 返回独立副本，调用方可直接编辑。
  const actualHash = adler32(out);
  if (actualHash !== entry.adler32) {
    throw new Error(
      `XP3 成员 ${entry.name} Adler-32 校验失败（期望 0x${entry.adler32.toString(16)}，实际 0x${actualHash.toString(16)}，infoFlags=0x${entry.infoFlags.toString(16)}）；该封包可能启用了游戏专属加密`,
    );
  }
  return out;
}

/** 序列化单个成员的 `File` 索引块（直接按固定布局写入，避免大量小块拼接）。 */
function serializeXp3FileChunk(meta) {
  const nameBuf = Buffer.from(meta.name, "utf16le");
  const infoPayload = Buffer.allocUnsafe(XP3.infoFixedSize + nameBuf.length);
  infoPayload.writeUInt32LE((meta.infoFlags ?? 0) >>> 0, 0);
  writeU64(infoPayload, 4, meta.origSize);
  writeU64(infoPayload, 12, meta.compSize);
  infoPayload.writeUInt16LE(meta.name.length, 20);
  nameBuf.copy(infoPayload, XP3.infoFixedSize);

  const segmPayload = Buffer.allocUnsafe(meta.segs.length * XP3.segEntrySize);
  for (let i = 0; i < meta.segs.length; i++) {
    const s = meta.segs[i];
    const p = i * XP3.segEntrySize;
    segmPayload.writeUInt32LE(s.flags >>> 0, p);
    writeU64(segmPayload, p + 4, s.offset);
    writeU64(segmPayload, p + 12, s.origSize);
    writeU64(segmPayload, p + 20, s.compSize);
  }

  const adlrPayload = Buffer.allocUnsafe(4);
  adlrPayload.writeUInt32LE(meta.adler32 >>> 0, 0);

  const subChunks = [
    makeXp3Chunk("info", infoPayload),
    makeXp3Chunk("segm", segmPayload),
    makeXp3Chunk("adlr", adlrPayload),
  ];
  for (const extra of meta.extraChunks ?? []) {
    subChunks.push(makeXp3Chunk(extra.tag, toBuffer(extra.data, `extraChunk(${extra.tag})`)));
  }
  return makeXp3Chunk("File", Buffer.concat(subChunks));
}

/** 新建与重封共用一套物理布局。仅无 `data` 的原成员透传各段，其余按单段写入。 */
function assembleXp3(
  entries,
  { version = 2, minorVersion = XP3.v2MinorVersion, compressIndex = true },
  archive,
) {
  if (version !== 1 && version !== 2) throw new Error(`不支持 XP3 v${version}`);
  const header = Buffer.alloc(version === 2 ? XP3.v2HeaderSize : XP3.v1HeaderSize);
  const buffers = [header];
  let offset = header.length;
  // 每个段的实际位置和下一个可用位置只在追加载荷时计算一次。
  function append(data, seg) {
    const start = offset;
    buffers.push(data);
    offset += data.length;
    return { ...seg, offset: start, compSize: data.length };
  }

  const chunks = entries.map((entry) => {
    if (entry.data == null) {
      const segs = entry.segs.map((seg) =>
        append(archive.reader.read(seg.offset, seg.compSize), seg),
      );
      return serializeXp3FileChunk({ ...entry, segs });
    }
    const data = entry.data;
    const disk = entry.compress ? zlib.deflateSync(data) : data;
    const seg = append(disk, {
      flags: entry.compress ? XP3.segFlagCompressed : 0,
      origSize: data.length,
    });
    return serializeXp3FileChunk({
      ...entry,
      origSize: data.length,
      compSize: disk.length,
      adler32: adler32(data),
      segs: [seg],
    });
  });

  XP3.magic.copy(header);
  if (version === 2) {
    writeU64(header, 11, XP3.v2ContinuationOffset);
    header.writeUInt32LE(minorVersion, 19);
    header[XP3.v2ContinuationOffset] = XP3.indexFlagContinue; // 空续接块的长度已随缓冲区初始化为 0。
  }
  writeU64(header, header.length - 8, offset);
  const raw = Buffer.concat(chunks);
  const index = compressIndex ? zlib.deflateSync(raw) : raw;
  const indexHeader = Buffer.alloc(XP3.indexHeaderSize + (compressIndex ? 8 : 0));
  indexHeader[0] = compressIndex ? XP3.indexFlagCompressed : 0;
  writeU64(indexHeader, 1, index.length);
  if (compressIndex) writeU64(indexHeader, XP3.indexHeaderSize, raw.length);
  return Buffer.concat([...buffers, indexHeader, index]);
}

/**
 * 用 `Map<路径, 字节数组>` 或 `[{ name, data, compress?, infoFlags?, extraChunks? }]` 构建补丁。
 * `flatten: true` 适用于只挂载 `patch.xp3>` 根目录的游戏，重名时报告两条源路径。
 */
export function buildXp3(entries, options = {}) {
  const items =
    entries instanceof Map ? Array.from(entries, ([name, data]) => ({ name, data })) : entries;
  if (!Array.isArray(items)) throw new Error("buildXp3 需要 Map 或条目数组");
  const seen = new Map();
  const files = items.map((item) => {
    const name = normalizeWriteName(item.name, options.flatten);
    const key = name.toLowerCase(); // 写入路径已统一分隔符。
    if (seen.has(key))
      throw new Error(`XP3 成员重名冲突：${seen.get(key)} 与 ${item.name} 均映射为 ${key}`);
    seen.set(key, item.name);
    return {
      ...item,
      name,
      data: toBuffer(item.data, `XP3 成员 ${name}`),
      compress: item.compress ?? options.compress ?? true,
    };
  });
  files.sort((a, b) => compareCodeUnits(a.name, b.name));
  return assembleXp3(files, options);
}

/**
 * 重封独立归档。`replacements` 按路径指定内容，`null` 删除成员，新成员追加到末尾。
 * 未指定压缩方式时，替换沿用原首段的压缩标志，新成员默认压缩。
 */
export function writeXp3(archive, replacements = new Map(), options = {}) {
  if (archive.baseOffset) throw new Error("请用 buildXp3() 生成补丁，禁止改写 EXE 内嵌 XP3");
  const changes = new Map();
  const items = replacements instanceof Map ? replacements : Object.entries(replacements);
  for (const [name, data] of items) {
    const key = normalizeLookupKey(name);
    if (changes.has(key)) throw new Error(`XP3 替换目标重复：${name}`);
    changes.set(key, { name, data: data === null ? null : toBuffer(data, `替换成员 ${name}`) });
  }
  if (changes.size && archive.duplicateKeys.length) {
    throw new Error("XP3 原包存在重名成员，无法按路径重封");
  }
  // 原稿回放可能显式传回相同内容。保留原段布局，避免重压缩导致索引或共享段变化。
  if (options.compress == null) {
    for (const [key, { data }] of changes) {
      const entry = archive.byKey.get(key);
      if (
        entry &&
        data?.length === entry.origSize &&
        adler32(data) === entry.adler32 &&
        readXp3Entry(archive, entry).equals(data)
      )
        changes.delete(key);
    }
  }
  const version = options.version ?? archive.version;
  const compressIndex = options.compressIndex ?? archive.indexCompressed;
  if (!changes.size && version === archive.version && compressIndex === archive.indexCompressed) {
    return Buffer.from(archive.reader.read(0, archive.size));
  }
  if (archive.duplicateKeys.length) throw new Error("XP3 原包存在重名成员，无法按路径重封");
  const files = [];
  for (const entry of archive.entries) {
    const change = changes.get(entry.key);
    if (!change) {
      files.push(entry);
      continue;
    }
    changes.delete(entry.key);
    if (change.data === null) continue;
    files.push({
      ...entry,
      data: change.data,
      compress: options.compress ?? Boolean(entry.segs[0]?.flags & XP3.segFlagCompressed),
    });
  }
  for (const { name, data } of changes.values()) {
    if (data === null) throw new Error(`XP3 尝试删除不存在的成员：${name}`);
    files.push({ name: normalizeWriteName(name, false), data, compress: options.compress ?? true });
  }
  return assembleXp3(
    files,
    {
      version,
      compressIndex,
      minorVersion: archive.version === 2 ? archive.minorVersion : XP3.v2MinorVersion,
    },
    archive,
  );
}

/** 未声明改动的成员应保留原始段和元数据，不能用解压后相等替代。 */
function hasIdenticalRawSegments(origArc, origEntry, outArc, outEntry) {
  if (
    origEntry.segs.length !== outEntry.segs.length ||
    origEntry.name !== outEntry.name ||
    origEntry.infoFlags !== outEntry.infoFlags ||
    origEntry.origSize !== outEntry.origSize ||
    origEntry.compSize !== outEntry.compSize ||
    origEntry.adler32 !== outEntry.adler32 ||
    !isDeepStrictEqual(origEntry.extraChunks, outEntry.extraChunks)
  ) {
    return false;
  }

  for (let i = 0; i < origEntry.segs.length; i++) {
    const a = origEntry.segs[i];
    const b = outEntry.segs[i];
    if (a.flags !== b.flags || a.origSize !== b.origSize || a.compSize !== b.compSize) {
      return false;
    }
    const rawA = origArc.reader.read(origArc.baseOffset + a.offset, a.compSize);
    const rawB = outArc.reader.read(outArc.baseOffset + b.offset, b.compSize);
    if (!rawA.equals(rawB)) return false;
  }
  return true;
}

/**
 * 单包校验读取全部业务成员。对照原包时，增改成员校验明文，未声明成员只允许物理偏移变化。
 * `expectedChangedNames`、`expectedAddedNames`、`expectedDeletedNames` 分别声明改、增、删的路径。
 */
export function verifyXp3(outSource, origSource = null, options = {}) {
  const outArc = readXp3(outSource, { baseOffset: options.baseOffset });
  if (outArc.duplicateKeys.length > 0) {
    throw new Error(`verifyXp3 发现大小写不敏感重名成员：${outArc.duplicateKeys.join(", ")}`);
  }

  const orig =
    origSource == null ? null : readXp3(origSource, { baseOffset: options.origBaseOffset });
  // 原包可能复用相同图片或音频头。仅允许原成员保留原位置的共享区间。
  const spans = [];
  for (const entry of outArc.entries) {
    if (options.requireFlatNames && entry.name !== normalizeWriteName(entry.name, true)) {
      throw new Error(`XP3 补丁只允许小写纯文件名：${entry.name}`);
    }
    const original = orig?.byKey.get(entry.key);
    for (const [i, seg] of entry.segs.entries()) {
      if (seg.compSize > 0) {
        const prev = original?.segs[i];
        spans.push({
          inherited: prev?.offset === seg.offset && prev.compSize === seg.compSize,
          start: outArc.baseOffset + seg.offset,
          end: outArc.baseOffset + seg.offset + seg.compSize,
          name: entry.name,
        });
      }
    }
  }
  if (!orig) {
    for (const entry of outArc.entries) {
      // Releaser 诱饵故意虚标长度。对照原包时仍须逐字节核对它。
      if (entry.hasSizeMismatch && entry.name.startsWith("$$$")) continue;
      readXp3Entry(outArc, entry);
    }
  } else {
    if (orig.duplicateKeys.length) throw new Error("XP3 原包存在重名成员，无法按路径校验");
    const changed = new Set((options.expectedChangedNames ?? []).map(normalizeLookupKey));
    const added = new Set((options.expectedAddedNames ?? []).map(normalizeLookupKey));
    const deleted = new Set((options.expectedDeletedNames ?? []).map(normalizeLookupKey));
    // 按实际差异消费声明，剩余路径就是没有对应成员的声明。
    for (const entry of orig.entries) {
      const next = outArc.byKey.get(entry.key);
      if (!next) {
        if (!deleted.delete(entry.key)) throw new Error(`XP3 未声明删除：${entry.name}`);
      } else if (changed.delete(entry.key)) {
        readXp3Entry(outArc, next);
      } else if (!hasIdenticalRawSegments(orig, entry, outArc, next)) {
        throw new Error(`XP3 校验失败，发现未声明修改的成员：${entry.name}`);
      }
    }
    for (const entry of outArc.entries) {
      if (orig.byKey.has(entry.key)) continue;
      if (!added.delete(entry.key)) throw new Error(`XP3 未声明新增：${entry.name}`);
      readXp3Entry(outArc, entry);
    }
    if (changed.size || added.size || deleted.size) {
      throw new Error(`XP3 变更声明与成员不符：${[...changed, ...added, ...deleted].join(", ")}`);
    }
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  let last;
  for (const span of spans) {
    if (last && span.start < last.end && !(span.inherited && last.inherited)) {
      throw new Error(`XP3 数据段重叠：${last.name} 与 ${span.name}`);
    }
    if (!last || span.end > last.end) last = span; // 共享的小段可能完全落在大段内部。
  }

  return {
    version: outArc.version,
    baseOffset: outArc.baseOffset,
    entryCount: outArc.entries.length,
    protectedCount: outArc.protectedCount,
  };
}

// 脚本编码

/** `FEFE01` 的奇偶位交换自逆。只处理新缓冲区，解码时保留原稿。 */
function swapFefeBits(data) {
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    data[i] = ((b & 0x55) << 1) | ((b & 0xaa) >> 1);
  }
  return data;
}

/** 探测脚本/文本缓冲区的真实格式与编码，区分二进制载体（PSB / TJS2100 / 含 NUL 二进制）与五类文本编码。 */
export function detectKirikiriText(input) {
  const buf = toBuffer(input, "detectKirikiriText 输入");
  if (buf.subarray(0, PSB_MAGIC.length).equals(PSB_MAGIC)) {
    return { format: "psb", hasBom: false, isBinary: true };
  }
  if (buf.subarray(0, TJS_MAGIC.length).equals(TJS_MAGIC)) {
    return { format: "tjs2100", hasBom: false, isBinary: true };
  }
  for (const [format, header] of Object.entries(TEXT_HEADERS)) {
    if (!buf.subarray(0, header.length).equals(header)) continue;
    if (format !== "utf8-bom" && (buf.length - header.length) % 2) {
      return { format: "binary", hasBom: false, isBinary: true };
    }
    return { format, hasBom: true, isBinary: false };
  }
  // 无文件头时先排除含 NUL 的二进制，再按 UTF-8、CP932 的顺序探测。
  if (buf.includes(0)) return { format: "binary", hasBom: false, isBinary: true };
  if (isUtf8(buf)) return { format: "utf8", hasBom: false, isBinary: false };
  try {
    DECODER_CP932.decode(buf);
    return { format: "cp932", hasBom: false, isBinary: false };
  } catch {
    // 非法 CP932 字节表示两种候选编码都不适用。
    return { format: "binary", hasBom: false, isBinary: true };
  }
}

/** 解码吉里吉里脚本文本（自动探测或显式指定编码）；遇 PSB / TJS2100 / 未知二进制立即抛错。 */
export function decodeKirikiriText(input, format = null) {
  const buf = toBuffer(input, "decodeKirikiriText 输入");
  const fmt = format ?? detectKirikiriText(buf).format;
  if (fmt === "psb" || fmt === "tjs2100") {
    throw new Error(`输入为二进制 ${fmt.toUpperCase()} 载体，请改用 scripts/psb.mjs 解析`);
  }
  if (fmt === "utf8") return DECODER_UTF8.decode(buf);
  if (fmt === "cp932") return DECODER_CP932.decode(buf);
  const header = TEXT_HEADERS[fmt];
  if (!Object.hasOwn(TEXT_HEADERS, fmt) || !buf.subarray(0, header.length).equals(header)) {
    throw new Error(`无法解码为 ${fmt}，请检查脚本格式与文件头`);
  }
  const data = buf.subarray(header.length);
  if (fmt === "utf8-bom") return DECODER_UTF8.decode(data);
  if (data.length % 2) throw new Error(`${fmt} 的 UTF-16LE 载荷长度为奇数`);
  return (fmt === "fefe01" ? swapFefeBits(Buffer.from(data)) : data).toString("utf16le");
}

/** 将文本编码为指定吉里吉里写回格式：`utf16le-bom`、`utf8`、`utf8-bom` 或 `fefe01`。 */
export function encodeKirikiriText(text, format = "utf16le-bom") {
  if (typeof text !== "string") {
    throw new Error("encodeKirikiriText 的 text 必须是字符串");
  }
  if (format === "utf8") return Buffer.from(text, "utf8");
  if (!Object.hasOwn(TEXT_HEADERS, format)) throw new Error(`不支持的吉里吉里写回格式：${format}`);
  const data = Buffer.from(text, format === "utf8-bom" ? "utf8" : "utf16le");
  return Buffer.concat([TEXT_HEADERS[format], format === "fefe01" ? swapFefeBits(data) : data]);
}

// 字体校准

/** 计算 OpenType 表或整文件的无符号 32 位大端求和校验（尾部不足 4 字节按 0 补齐）。 */
function calcSfntChecksum(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i += 4) {
    const word =
      (((buf[i] ?? 0) << 24) >>> 0) |
      ((buf[i + 1] ?? 0) << 16) |
      ((buf[i + 2] ?? 0) << 8) |
      (buf[i + 3] ?? 0);
    sum = (sum + word) >>> 0;
  }
  return sum;
}

/** 解析单字体 SFNT 表目录（不处理 TTC 集合）。 */
function parseSfntTables(buf) {
  if (buf.length < 12) throw new Error(`TTF 文件过短：${buf.length} 字节`);
  const sfntVersion = buf.readUInt32BE(0);
  if (
    sfntVersion !== TTF.sfntTrueType &&
    sfntVersion !== TTF.sfntTrue &&
    sfntVersion !== TTF.sfntOpenType
  ) {
    throw new Error(`不支持的 SFNT 魔数：0x${sfntVersion.toString(16)}（仅支持单字体 TTF/OTF）`);
  }
  const numTables = buf.readUInt16BE(4); // SFNT 表数量
  if (12 + numTables * 16 > buf.length) {
    throw new Error(`SFNT 表目录越界：numTables=${numTables}, size=${buf.length}`);
  }

  const byTag = new Map();
  for (let i = 0; i < numTables; i++) {
    const p = 12 + i * 16; // 每条表目录项固定 16B：4B tag + 4B checksum + 4B offset + 4B length
    const tag = buf.toString("ascii", p, p + 4);
    const checksum = buf.readUInt32BE(p + 4);
    const offset = buf.readUInt32BE(p + 8);
    const length = buf.readUInt32BE(p + 12);
    if (offset + length > buf.length) {
      throw new Error(`SFNT 表 ${tag} 越界：[${offset}, ${offset + length}) 超出 ${buf.length}`);
    }
    byTag.set(tag, { tag, checksum, data: buf.subarray(offset, offset + length) });
  }
  const head = byTag.get("head")?.data;
  const hhea = byTag.get("hhea")?.data;
  const os2 = byTag.get("OS/2")?.data;
  if (!head || !hhea || !os2) throw new Error("TTF 缺少必需表（head / hhea / OS/2）");
  if (os2.length < TTF.os2MinSize) throw new Error(`TTF OS/2 表过短：${os2.length} 字节`);
  return { sfntVersion, byTag, head, hhea, os2 };
}

const TTF_NAME_IDS = new Set([1, 2, 4, 6, 16]); // 仅解码 `parseNameRecords` 实际消费的核心名称编号

/** 解码 `name` 表中的核心名称记录（优先 Windows UTF-16BE en-US，回退 Mac Roman）。 */
function parseNameRecords(nameBuf) {
  if (nameBuf.length < 6) return {};
  const count = nameBuf.readUInt16BE(2); // NameRecord 条数
  const strOffset = nameBuf.readUInt16BE(4); // 字符串存储区起点
  const picked = new Map();
  for (let i = 0; i < count; i++) {
    const p = 6 + i * 12; // 每条 NameRecord 固定 12B
    if (p + 12 > nameBuf.length) break;
    const pid = nameBuf.readUInt16BE(p); // platformID
    const eid = nameBuf.readUInt16BE(p + 2); // encodingID
    const lid = nameBuf.readUInt16BE(p + 4); // languageID
    const nid = nameBuf.readUInt16BE(p + 6); // nameID
    if (!TTF_NAME_IDS.has(nid)) continue;
    const len = nameBuf.readUInt16BE(p + 8);
    const start = strOffset + nameBuf.readUInt16BE(p + 10);
    if (start + len > nameBuf.length) continue;
    if (pid === 3 && (eid === 1 || eid === 10)) {
      if (!picked.has(nid) || lid === TTF.winLangEnUs) {
        // 截齐至偶数字节防老旧字体奇数字节记录触发 `swap16()` 崩溃。
        const evenLen = len & ~1;
        picked.set(
          nid,
          Buffer.from(nameBuf.subarray(start, start + evenLen))
            .swap16()
            .toString("utf16le"),
        );
      }
    } else if (pid === 1 && eid === 0 && !picked.has(nid)) {
      picked.set(nid, nameBuf.subarray(start, start + len).toString("latin1"));
    }
  }
  return {
    familyName: picked.get(1) ?? null, // nameID 1: 字体族名
    subFamily: picked.get(2) ?? null, // nameID 2: 字重/子族名
    fullName: picked.get(4) ?? null, // nameID 4: 完整名称
    postScriptName: picked.get(6) ?? null, // nameID 6: PostScript 名称
    typoFamilyName: picked.get(16) ?? null, // nameID 16: Typographic Family
  };
}

/** 构造仅包含标准 Mac Roman + Windows UTF-16BE 名称的干净 `name` 表，彻底隔离独立字体族名。 */
function buildCleanNameTable(familyName, subFamily) {
  if (!familyName || !/^[\x20-\x7e]+$/.test(familyName)) {
    throw new Error(`独立字体别名必须为非空可见 ASCII：${JSON.stringify(familyName)}`);
  }
  const fullName = subFamily === "Regular" ? familyName : `${familyName} ${subFamily}`;
  const psBase = familyName.replace(/[^A-Za-z0-9-]/g, "");
  const psName = subFamily === "Regular" ? psBase : `${psBase}-${subFamily.replace(/\s+/g, "")}`;
  const pairs = [
    [1, familyName], // Font Family
    [2, subFamily], // Font Subfamily
    [3, `${psName};LG-calibrated`], // Unique Identifier
    [4, fullName], // Full Font Name
    [5, "Version 1.0"], // Version
    [6, psName], // PostScript Name
    [16, familyName], // Typographic Family
    [17, subFamily], // Typographic Subfamily
  ];

  // 按平台、编码、语言、名称编号升序写入，字符串偏移相对于记录表末尾。
  const platforms = [
    [1, 0, 0],
    [3, 1, TTF.winLangEnUs],
  ]; // Mac Roman 与 Windows UTF-16BE
  const count = platforms.length * pairs.length;
  const header = Buffer.alloc(6 + count * 12);
  header.writeUInt16BE(count, 2);
  header.writeUInt16BE(header.length, 4);
  const parts = [header];
  let pos = 6;
  let offset = 0;
  for (const [platform, encoding, language] of platforms) {
    for (const [id, value] of pairs) {
      const data =
        platform === 1 ? Buffer.from(value, "latin1") : Buffer.from(value, "utf16le").swap16();
      for (const field of [platform, encoding, language, id, data.length, offset]) {
        pos = header.writeUInt16BE(field, pos);
      }
      parts.push(data);
      offset += data.length;
    }
  }
  return Buffer.concat(parts);
}

/** 解析 `cmap` 表返回码点到字形索引的查询函数（优先全 Unicode format 12，回退 BMP format 4）。 */
function buildCmapLookup(cmapBuf) {
  if (cmapBuf.length < 4) throw new Error("TTF cmap 表过短");
  const numTables = cmapBuf.readUInt16BE(2);
  let fmt12Off = -1; // 32 位全 Unicode 子表偏移
  let fmt4Off = -1; // 16 位 BMP 子表偏移
  for (let i = 0; i < numTables; i++) {
    const p = 4 + i * 8;
    if (p + 8 > cmapBuf.length) break;
    const pid = cmapBuf.readUInt16BE(p);
    const eid = cmapBuf.readUInt16BE(p + 2);
    const subOff = cmapBuf.readUInt32BE(p + 4);
    if (subOff + 2 > cmapBuf.length) continue;
    const fmt = cmapBuf.readUInt16BE(subOff);
    if (fmt === 12 && (pid === 3 || pid === 0)) fmt12Off = subOff;
    if (fmt === 4 && ((pid === 3 && eid === 1) || pid === 0) && fmt4Off < 0) fmt4Off = subOff;
  }

  if (fmt12Off >= 0) {
    if (fmt12Off + 16 > cmapBuf.length) throw new Error("TTF cmap format 12 头部截断");
    const nGroups = cmapBuf.readUInt32BE(fmt12Off + 12);
    if (fmt12Off + 16 + nGroups * 12 > cmapBuf.length) {
      throw new Error("TTF cmap format 12 分组数组越界");
    }
    // 分组已按码点排序，直接在原表上二分，避免复制完整字形索引。
    return (cp) => {
      let lo = 0;
      let hi = nGroups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const pos = fmt12Off + 16 + mid * 12;
        const start = cmapBuf.readUInt32BE(pos);
        if (cp < start) hi = mid - 1;
        else if (cp > cmapBuf.readUInt32BE(pos + 4)) lo = mid + 1;
        else return cmapBuf.readUInt32BE(pos + 8) + cp - start;
      }
      return 0;
    };
  }

  if (fmt4Off >= 0) {
    if (fmt4Off + 14 > cmapBuf.length) throw new Error("TTF cmap format 4 头部截断");
    const segCount = cmapBuf.readUInt16BE(fmt4Off + 6) >>> 1; // segCountX2 / 2
    const endOff = fmt4Off + 14;
    const startOff = endOff + segCount * 2 + 2; // 跳过 2B reservedPad
    const deltaOff = startOff + segCount * 2;
    const rangeOff = deltaOff + segCount * 2;
    if (rangeOff + segCount * 2 > cmapBuf.length) throw new Error("TTF cmap format 4 分段表越界");
    return (cp) => {
      if (cp > 0xffff) return 0;
      for (let i = 0; i < segCount; i++) {
        const end = cmapBuf.readUInt16BE(endOff + i * 2);
        if (cp > end) continue;
        const start = cmapBuf.readUInt16BE(startOff + i * 2);
        if (cp < start) return 0;
        const delta = cmapBuf.readInt16BE(deltaOff + i * 2);
        const ro = cmapBuf.readUInt16BE(rangeOff + i * 2);
        if (ro === 0) return (cp + delta) & 0xffff;
        const gidPos = rangeOff + i * 2 + ro + (cp - start) * 2;
        if (gidPos + 2 > cmapBuf.length) return 0;
        const gid = cmapBuf.readUInt16BE(gidPos);
        return gid === 0 ? 0 : (gid + delta) & 0xffff;
      }
      return 0;
    };
  }

  throw new Error("TTF cmap 表不含支持的 Unicode 子表（format 12 或 format 4）");
}

/** 读取单字体 TTF/OTF 的核心垂直度量、名称表与特性标志。 */
export function readTtfMetrics(input) {
  return readMetrics(parseSfntTables(toBuffer(input, "readTtfMetrics 输入")));
}

/** 读取与校验复用已解析的表目录。 */
function readMetrics({ byTag, head, hhea, os2 }) {
  const nameTbl = byTag.get("name");
  return {
    upm: head.readUInt16BE(18), // head.unitsPerEm
    checkSumAdjustment: head.readUInt32BE(8), // head.checkSumAdjustment
    hheaAscent: hhea.readInt16BE(4), // hhea.ascender
    hheaDescent: hhea.readInt16BE(6), // hhea.descender（负值）
    hheaLineGap: hhea.readInt16BE(8), // hhea.lineGap
    weightClass: os2.readUInt16BE(4), // OS/2.usWeightClass
    fsSelection: os2.readUInt16BE(62), // OS/2.fsSelection
    typoAscent: os2.readInt16BE(68), // OS/2.sTypoAscender
    typoDescent: os2.readInt16BE(70), // OS/2.sTypoDescender（负值）
    typoLineGap: os2.readInt16BE(72), // OS/2.sTypoLineGap
    winAscent: os2.readUInt16BE(74), // OS/2.usWinAscent（正值）
    winDescent: os2.readUInt16BE(76), // OS/2.usWinDescent（正值）
    hasColr: byTag.has("COLR"),
    hasVhea: byTag.has("vhea"),
    names: nameTbl ? parseNameRecords(nameTbl.data) : {},
  };
}

/** 写入与回读使用同一组目标值。绝对度量优先于比例，下降量统一为正值。 */
function fontTargets(upm, options) {
  const ascent = Math.round(
    options.ascent ?? upm * (options.ascentRatio ?? TTF.defaultAscentRatio),
  );
  const descent =
    options.descent == null
      ? Math.round(upm * (options.descentRatio ?? TTF.defaultDescentRatio))
      : Math.abs(Math.round(options.descent));
  const lineGap = Math.round(options.lineGap ?? TTF.defaultLineGap);
  if (!(ascent > 0 && descent > 0 && Number.isFinite(lineGap))) {
    throw new Error(`非法的垂直度量：ascent=${ascent}, descent=${descent}, lineGap=${lineGap}`);
  }
  const { familyName = TTF.defaultFamilyName } = options; // 显式传入 `null` 时保留原族名。
  return { ascent, descent, lineGap, familyName };
}

/** 按标签升序重建目录。只复制到最终输出，未变动的大字形表无需中间副本。 */
function buildSfnt(sfntVersion, byTag) {
  const tags = [...byTag.keys()].sort(compareCodeUnits);
  const entrySelector = Math.floor(Math.log2(tags.length));
  const searchRange = 16 * 2 ** entrySelector;
  let offset = 12 + tags.length * 16;
  for (const tag of tags) {
    const table = byTag.get(tag);
    table.offset = offset;
    offset += Math.ceil(table.data.length / 4) * 4; // SFNT 表按 4 字节对齐，填充字节须为零。
  }
  const out = Buffer.alloc(offset);
  out.writeUInt32BE(sfntVersion, 0);
  out.writeUInt16BE(tags.length, 4);
  out.writeUInt16BE(searchRange, 6);
  out.writeUInt16BE(entrySelector, 8);
  out.writeUInt16BE(tags.length * 16 - searchRange, 10);
  for (const [i, tag] of tags.entries()) {
    const table = byTag.get(tag);
    const pos = 12 + i * 16;
    out.write(tag, pos, 4, "ascii");
    out.writeUInt32BE(calcSfntChecksum(table.data), pos + 4);
    out.writeUInt32BE(table.offset, pos + 8);
    out.writeUInt32BE(table.data.length, pos + 12);
    table.data.copy(out, table.offset);
  }
  // 目录中的 `head` 校验和按调整值为零计算，最后才回填整文件的差额。
  out.writeUInt32BE(
    (TTF.checksumMagic - calcSfntChecksum(out)) >>> 0,
    byTag.get("head").offset + 8,
  );
  return out;
}

/** 从只读源字体生成独立副本，避免系统已安装的同名字体覆盖游戏内校准结果。 */
export function calibrateTtfFont(srcInput, options = {}) {
  const { sfntVersion, byTag, head, hhea, os2 } = parseSfntTables(toBuffer(srcInput, "源字体"));
  const { ascent, descent, lineGap, familyName } = fontTargets(head.readUInt16BE(18), options);
  if (options.stripColr) {
    for (const tag of TTF.colrTables) byTag.delete(tag);
  }
  if (familyName !== null) {
    const subFamily = options.subFamily ?? (os2.readUInt16BE(4) >= 600 ? "Bold" : "Regular");
    byTag.set("name", { data: buildCleanNameTable(familyName, subFamily) });
  }
  // GDI 和 FreeType 读取的基线来源不同。同步三组度量，只有 Windows 下降量为正。
  const horizontal = Buffer.from(hhea);
  const windows = Buffer.from(os2);
  horizontal.writeInt16BE(ascent, 4);
  horizontal.writeInt16BE(-descent, 6);
  horizontal.writeInt16BE(lineGap, 8);
  windows.writeInt16BE(ascent, 68);
  windows.writeInt16BE(-descent, 70);
  windows.writeInt16BE(lineGap, 72);
  windows.writeUInt16BE(ascent, 74);
  windows.writeUInt16BE(descent, 76);
  const header = Buffer.from(head);
  header.writeUInt32BE(0, 8);
  byTag.set("head", { data: header });
  byTag.set("hhea", { data: horizontal });
  byTag.set("OS/2", { data: windows });
  return buildSfnt(sfntVersion, byTag);
}

/** 从成品核对校验和、族名和三组度量。自定义校准时传入相同选项，可另传 `requiredChars` 查缺字。 */
export function verifyCalibratedTtf(input, expected = {}) {
  const buf = toBuffer(input, "verifyCalibratedTtf 输入");
  const font = parseSfntTables(buf);
  const { byTag } = font;
  const metrics = readMetrics(font);
  for (const { tag, data, checksum } of byTag.values()) {
    // 去掉 `head.checkSumAdjustment` 对表内求和的贡献，无需修改输入。
    const adjustment = tag === "head" ? metrics.checkSumAdjustment : 0;
    if ((calcSfntChecksum(data) - adjustment) >>> 0 !== checksum)
      throw new Error(`TTF ${tag} 表校验和不符`);
  }
  if (calcSfntChecksum(buf) !== TTF.checksumMagic) throw new Error("TTF 整文件校验和不符");
  const { ascent, descent, lineGap, familyName } = fontTargets(metrics.upm, expected);
  if (familyName !== null && metrics.names.familyName !== familyName) {
    throw new Error(`TTF 族名不符：期望 ${familyName}，实际 ${metrics.names.familyName}`);
  }
  if (
    metrics.hheaAscent !== ascent ||
    metrics.typoAscent !== ascent ||
    metrics.winAscent !== ascent ||
    metrics.hheaDescent !== -descent ||
    metrics.typoDescent !== -descent ||
    metrics.winDescent !== descent ||
    metrics.hheaLineGap !== lineGap ||
    metrics.typoLineGap !== lineGap
  ) {
    throw new Error(`TTF 垂直度量不符，期望上升 ${ascent}、下降 ${descent}、行距 ${lineGap}`);
  }
  if (expected.stripColr && TTF.colrTables.some((tag) => byTag.has(tag)))
    throw new Error("TTF 仍含 COLR 或 CPAL 表");

  let checkedChars = 0;
  if (expected.requiredChars != null) {
    const cmap = byTag.get("cmap");
    if (!cmap) throw new Error("verifyCalibratedTtf 缺少 cmap 表");
    const lookup = buildCmapLookup(cmap.data);
    const seen = new Set();
    const missing = [];
    const iterable =
      typeof expected.requiredChars === "string"
        ? expected.requiredChars
        : Array.from(expected.requiredChars).join("");
    for (const ch of iterable) {
      const cp = ch.codePointAt(0);
      if (cp < 0x20 || cp === 0x7f || cp === 0xfeff || seen.has(cp)) continue;
      seen.add(cp);
      checkedChars += 1;
      if (lookup(cp) === 0) {
        missing.push(`${ch}(U+${cp.toString(16).toUpperCase().padStart(4, "0")})`);
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `verifyCalibratedTtf 检测到 ${missing.length} 个缺字：${missing.slice(0, 20).join(", ")}`,
      );
    }
  }

  return { metrics, checkedChars };
}
