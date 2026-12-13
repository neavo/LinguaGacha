/**
 * Artemis Engine PFS（`.pfs` / `.pfs.NNN`）归档底层确定性读写、多卷合并与独立校验原语。
 * 零外部依赖（仅用 Node 内置模块）、不引用其他技能脚本，可整文件随 `.generic` 打包自包含。
 * 覆盖实证过的三代格式：`pf2`（明文无尾表）、`pf6`（明文带尾部偏移表）、`pf8`（带尾表 + 索引区 SHA-1 逐成员独立 XOR）。
 */
import crypto from "node:crypto";

// ---------------------------------------------------------------------------
// 常量定义
// ---------------------------------------------------------------------------

const PFS = Object.freeze({
  prefixSize: 7, // 固定文件头前缀：3B 魔数 + 4B indexSize
  supportedMagics: Object.freeze(["pf2", "pf6", "pf8"]), // 实证支持的归档魔数
  pf2ExtraSize: 12, // pf2 目录项偏移前的 3 个 u32 保留字段字节数
  pf2DefaultFlag: 16, // pf2 目录项首保留 u32 实测固定值
  pf68ExtraSize: 4, // pf6/pf8 目录项偏移前的 1 个 u32 保留字段字节数
  pf8KeySize: 20, // pf8 索引区 SHA-1 密钥字节数
  maxUint32: 0xffffffff, // 归档 32 位无符号偏移与长度上限（4 GiB - 1）
  reservedPatchIndex: 999, // Rev.2398 实测 .pfs.999 会屏蔽主包，禁止作为常规补丁卷号分配
  maxNormalPatchIndex: 998, // 常规递增补丁卷编号上限（.000～.998）
});

const DECODER_UTF8 = new TextDecoder("utf-8", { fatal: true }); // 严格 UTF-8 路径解码器
const DECODER_CP932 = new TextDecoder("shift_jis", { fatal: true }); // 严格 CP932 路径解码器

let cachedCp932EncodeMap = null; // 懒初始化缓存：单个 Unicode 字符 -> CP932 原始字节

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

/** 校验并规范化归档魔数。 */
function normalizeMagic(magic) {
  const value = typeof magic === "string" ? magic : toBuffer(magic, "magic").toString("ascii");
  if (!PFS.supportedMagics.includes(value)) {
    throw new Error(
      `不支持的 Artemis 归档魔数：${JSON.stringify(value)}（仅支持 pf2 / pf6 / pf8）`,
    );
  }
  return value;
}

/** 校验并规范化路径编码名称（`pf8` 固定 `utf-8`，`pf2`/`pf6` 允许 `utf-8` 或 `cp932`）。 */
function normalizeNameEncoding(encoding, magic) {
  if (encoding == null) return magic === "pf8" ? "utf-8" : "cp932";
  const value = String(encoding).toLowerCase();
  if (value === "utf8" || value === "utf-8") return "utf-8";
  if (value === "cp932" || value === "sjis" || value === "shift_jis" || value === "shift-jis") {
    if (magic === "pf8") {
      throw new Error("pf8 归档成员路径固定为 UTF-8，不支持指定 CP932");
    }
    return "cp932";
  }
  throw new Error(`不支持的路径编码：${encoding}（仅支持 utf-8 或 cp932）`);
}

/** 将成员路径统一为引擎内部反斜杠形式，拦截空路径及尾部非法斜杠。 */
function normalizeMemberPath(memberPath) {
  const value = String(memberPath).replaceAll("/", "\\").replace(/^\\+/, "");
  if (value.length === 0 || value.endsWith("\\")) {
    throw new Error(`非法的归档成员路径：${JSON.stringify(memberPath)}`);
  }
  return value;
}

/**
 * 懒构建 CP932 严格反向编码表，避免引入外部编码依赖。
 * 使用非抛错解码器过滤 U+FFFD，避免启动时触发数万次异常开销；多码位映射保留首次出现的低码位。
 */
function getCp932EncodeMap() {
  if (cachedCp932EncodeMap) return cachedCp932EncodeMap;
  const looseDecoder = new TextDecoder("shift_jis"); // 宽松解码器，非法字节返回 U+FFFD
  const map = new Map();

  for (let b = 0x00; b <= 0x7f; b++) {
    map.set(String.fromCharCode(b), Buffer.from([b])); // 标准 ASCII 单字节直出
  }
  const single = new Uint8Array(1);
  for (let b = 0xa1; b <= 0xdf; b++) {
    single[0] = b;
    const ch = looseDecoder.decode(single);
    if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, Buffer.from([b]));
  }
  const pair = new Uint8Array(2);
  for (let lead = 0x81; lead <= 0xfc; lead++) {
    if (lead >= 0xa0 && lead <= 0xdf) continue; // 跳过非双字节前导区
    pair[0] = lead;
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue; // 跳过 CP932 非法尾字节 DEL
      pair[1] = trail;
      const ch = looseDecoder.decode(pair);
      if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) {
        map.set(ch, Buffer.from([lead, trail]));
      }
    }
  }
  cachedCp932EncodeMap = map;
  return map;
}

/** 将路径字符串按指定编码转为原始字节；无法无损编码时立即抛错，绝不静默替换。 */
function encodeMemberPath(memberPath, encoding) {
  const normalized = normalizeMemberPath(memberPath);
  if (encoding === "utf-8") return Buffer.from(normalized, "utf8");
  const map = getCp932EncodeMap();
  const chunks = [];
  for (const ch of normalized) {
    const encoded = map.get(ch);
    if (!encoded) {
      throw new Error(`成员路径 "${normalized}" 包含无法按 CP932 编码的字符 "${ch}"`);
    }
    chunks.push(encoded);
  }
  return Buffer.concat(chunks);
}

/**
 * 解码目录中全部原始路径字节。
 * 未显式指定编码时：`pf8` 固定 `utf-8`；`pf2`/`pf6` 含非 ASCII 字节时先试严格 `utf-8`
 * （兼容 UTF-8 重封的 `pf6`），失败则回退严格 `cp932`。
 */
function decodeEntryNames(rawNames, magic, explicitEncoding) {
  const hasNonAsciiNames = rawNames.some((raw) => raw.some((b) => b >= 0x80)); // 存在高位字节即含非 ASCII 路径

  if (explicitEncoding != null || magic === "pf8") {
    const nameEncoding = normalizeNameEncoding(explicitEncoding, magic);
    const decoder = nameEncoding === "utf-8" ? DECODER_UTF8 : DECODER_CP932;
    return { nameEncoding, hasNonAsciiNames, names: rawNames.map((raw) => decoder.decode(raw)) };
  }

  if (!hasNonAsciiNames) {
    return {
      nameEncoding: "cp932",
      hasNonAsciiNames: false,
      names: rawNames.map((raw) => raw.toString("ascii")),
    };
  }

  try {
    return {
      nameEncoding: "utf-8",
      hasNonAsciiNames: true,
      names: rawNames.map((raw) => DECODER_UTF8.decode(raw)),
    };
  } catch {
    return {
      nameEncoding: "cp932",
      hasNonAsciiNames: true,
      names: rawNames.map((raw) => DECODER_CP932.decode(raw)),
    };
  }
}

/** 按 `pf8` 独立成员流规则执行 20 字节循环 XOR（每成员固定从字节偏移 0 起算）。 */
function xorPf8Payload(data, key) {
  const out = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i++) {
    out[i] = data[i] ^ key[i % PFS.pf8KeySize];
  }
  return out;
}

/** 将数组、Map 或键值对象归一化为 `{ name, data }` 列表；`allowNull` 为真时允许 `null` 表示删除。 */
function normalizeEntryList(entries, allowNull = false) {
  const toData = (val, label) => (allowNull && val === null ? null : toBuffer(val, label));
  if (entries instanceof Map) {
    return Array.from(entries.entries(), ([name, data]) => ({
      name: normalizeMemberPath(name),
      data: toData(data, `成员 "${name}" 数据`),
    }));
  }
  if (Array.isArray(entries)) {
    return entries.map((item, idx) => {
      if (!item || typeof item !== "object") {
        throw new Error(`entries[${idx}] 必须是包含 { name, data } 的对象`);
      }
      return {
        name: normalizeMemberPath(item.name),
        data: toData(item.data, `entries[${idx}].data`),
      };
    });
  }
  if (entries && typeof entries === "object") {
    return Object.entries(entries).map(([name, data]) => ({
      name: normalizeMemberPath(name),
      data: toData(data, `成员 "${name}" 数据`),
    }));
  }
  throw new Error("entries 必须是数组、Map 或键值对象");
}

/** 从卷文件名解析 Artemis 分卷号：主包 `.pfs` 返回 `-1`，`.pfs.NNN` 返回整数 `NNN`。 */
function inferVolumeIndex(volumeName) {
  const lower = String(volumeName).toLowerCase();
  const match = /\.pfs\.(\d{3})$/.exec(lower);
  if (match) return Number.parseInt(match[1], 10);
  if (lower.endsWith(".pfs")) return -1;
  throw new Error(`无法从卷名 "${volumeName}" 识别分卷编号，请显式传入 volumeIndex`);
}

/**
 * 将已编码且排序完成的记录列表序列化为完整 PFS 归档字节。
 * 每条记录须含 `{ rawName, data, meta, physRank }`：目录按传入顺序写出，数据区按 `physRank` 顺序落盘，
 * 使 `writePfs` 能保留原物理布局实现零改动逐字节往返。
 */
function packPfsRecords(fmt, records, pf2HeaderFlag) {
  const count = records.length; // 归档成员总数
  const entryMetaBytes = fmt === "pf2" ? PFS.pf2ExtraSize + 8 : PFS.pf68ExtraSize + 8; // 单目录项路径后的元数据 + offset + size

  let entriesSectionLen = fmt === "pf2" ? 8 : 4; // pf2 含 headerFlag+count(8B)，pf6/pf8 仅含 count(4B)
  for (const rec of records) {
    entriesSectionLen += 4 + rec.rawName.length + entryMetaBytes;
  }
  const tailLen = fmt === "pf2" ? 0 : 4 + (count + 1) * 8 + 4; // pf6/pf8 尾部偏移表长度
  const indexSize = entriesSectionLen + tailLen; // 紧随 7B 前缀之后的完整索引区长度
  const headerEnd = PFS.prefixSize + indexSize; // 数据区起始绝对偏移

  // 按物理写入序（physRank）依次为每条记录分配数据区绝对偏移
  const physicalOrder = records
    .map((rec, sortedIndex) => ({ sortedIndex, physRank: rec.physRank }))
    .sort((a, b) => a.physRank - b.physRank)
    .map((item) => item.sortedIndex);

  let cursor = headerEnd; // 数据区写入游标
  const offsets = new Uint32Array(count); // 各目录项的数据区绝对偏移
  for (const idx of physicalOrder) {
    const nextCursor = cursor + records[idx].data.length;
    if (nextCursor > PFS.maxUint32) {
      throw new Error(`PFS 归档总大小超出 32 位偏移上限（4 GiB）：${nextCursor} 字节`);
    }
    offsets[idx] = cursor;
    cursor = nextCursor;
  }

  const out = Buffer.allocUnsafe(cursor); // 最终归档缓冲区
  out.write(fmt, 0, "ascii");
  out.writeUInt32LE(indexSize, 3);

  let pos = PFS.prefixSize; // 索引区写入游标
  if (fmt === "pf2") {
    out.writeUInt32LE(pf2HeaderFlag >>> 0, pos);
    pos += 4;
  }
  out.writeUInt32LE(count, pos);
  pos += 4;

  const metaRels = new Uint32Array(count); // 各目录项元数据相对偏移 7 的位置（供 pf6/pf8 尾表引用）
  for (let i = 0; i < count; i++) {
    const rec = records[i];
    out.writeUInt32LE(rec.rawName.length, pos);
    pos += 4;
    rec.rawName.copy(out, pos);
    pos += rec.rawName.length;
    metaRels[i] = pos - PFS.prefixSize;
    if (fmt === "pf2") {
      const m = rec.meta ?? [PFS.pf2DefaultFlag, 0, 0];
      out.writeUInt32LE(m[0] >>> 0, pos);
      out.writeUInt32LE(m[1] >>> 0, pos + 4);
      out.writeUInt32LE(m[2] >>> 0, pos + 8);
      pos += PFS.pf2ExtraSize;
    } else {
      const m = rec.meta ?? [0];
      out.writeUInt32LE(m[0] >>> 0, pos);
      pos += PFS.pf68ExtraSize;
    }
    out.writeUInt32LE(offsets[i], pos);
    out.writeUInt32LE(rec.data.length, pos + 4);
    pos += 8;
  }

  // 写出 pf6/pf8 尾部偏移查询表：项数(count+1) + count 项 [metaRel, 0] + 哨兵 [0, 0] + 尾表相对起点
  if (fmt !== "pf2") {
    const tailStartRel = pos - PFS.prefixSize;
    out.writeUInt32LE(count + 1, pos);
    pos += 4;
    for (let i = 0; i < count; i++) {
      out.writeUInt32LE(metaRels[i], pos);
      out.writeUInt32LE(0, pos + 4);
      pos += 8;
    }
    out.writeUInt32LE(0, pos);
    out.writeUInt32LE(0, pos + 4);
    out.writeUInt32LE(tailStartRel, pos + 8);
  }

  // pf8 使用完整索引区字节的 SHA-1 作为逐成员循环 XOR 密钥
  const key =
    fmt === "pf8"
      ? crypto.createHash("sha1").update(out.subarray(PFS.prefixSize, headerEnd)).digest()
      : null;

  for (const idx of physicalOrder) {
    const rec = records[idx];
    const targetOffset = offsets[idx];
    if (fmt === "pf8") {
      xorPf8Payload(rec.data, key).copy(out, targetOffset);
    } else {
      rec.data.copy(out, targetOffset);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// 1. 归档识别与解析
// ---------------------------------------------------------------------------

/** 判断缓冲区是否以受支持的 Artemis 归档魔数（`pf2` / `pf6` / `pf8`）开头。 */
export function isPfs(input) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) return false;
  if (input.length < PFS.prefixSize + 4) return false;
  const magic = String.fromCharCode(input[0], input[1], input[2]);
  return PFS.supportedMagics.includes(magic);
}

/**
 * 解析 Artemis `pf2` / `pf6` / `pf8` 归档索引，按需不拷贝成员载荷。
 * 严格校验索引区边界、目录闭合、`pf6`/`pf8` 尾部偏移表、成员偏移范围与路径唯一性。
 */
export function readPfs(input, options = {}) {
  const buf = toBuffer(input, "PFS 归档");
  if (buf.length < PFS.prefixSize + 4) {
    throw new Error(`PFS 归档过短：${buf.length} 字节`);
  }

  const magic = normalizeMagic(buf.subarray(0, 3).toString("ascii")); // 3 字节归档魔数
  const indexSize = buf.readUInt32LE(3); // 索引区总字节数（不含 7B 前缀）
  const headerEnd = PFS.prefixSize + indexSize; // 数据区起始绝对偏移
  if (headerEnd > buf.length) {
    throw new Error(`PFS 索引区越界：headerEnd=${headerEnd} 超过文件大小 ${buf.length}`);
  }

  let pos = PFS.prefixSize; // 索引区读取游标
  let pf2HeaderFlag = 0; // pf2 头部扩展标记（pf6/pf8 固定为 0）
  if (magic === "pf2") {
    if (pos + 8 > headerEnd) throw new Error(`pf2 索引区过短：${indexSize}`);
    pf2HeaderFlag = buf.readUInt32LE(pos);
    pos += 4;
  } else if (pos + 4 > headerEnd) {
    throw new Error(`${magic} 索引区过短：${indexSize}`);
  }

  const count = buf.readUInt32LE(pos); // 目录成员总数
  pos += 4;

  const rawRecords = []; // 原始目录项结构列表
  const rawNames = []; // 原始路径字节列表（供统一解码）
  for (let i = 0; i < count; i++) {
    if (pos + 4 > headerEnd) {
      throw new Error(`目录第 ${i} 项长度字段超出索引区边界`);
    }
    const nameLen = buf.readUInt32LE(pos);
    pos += 4;
    if (nameLen === 0 || pos + nameLen > headerEnd) {
      throw new Error(`目录第 ${i} 项路径长度异常：${nameLen}`);
    }
    const rawName = Buffer.from(buf.subarray(pos, pos + nameLen));
    pos += nameLen;

    const metaRel = pos - PFS.prefixSize; // pf6/pf8 尾表指向相对偏移 7 的元数据起点
    let meta; // 成员保留元数据字段数组
    if (magic === "pf2") {
      if (pos + PFS.pf2ExtraSize + 8 > headerEnd) {
        throw new Error(`pf2 目录第 ${i} 项元数据超出索引区边界`);
      }
      meta = [buf.readUInt32LE(pos), buf.readUInt32LE(pos + 4), buf.readUInt32LE(pos + 8)];
      pos += PFS.pf2ExtraSize;
    } else {
      if (pos + PFS.pf68ExtraSize + 8 > headerEnd) {
        throw new Error(`${magic} 目录第 ${i} 项元数据超出索引区边界`);
      }
      meta = [buf.readUInt32LE(pos)];
      pos += PFS.pf68ExtraSize;
    }

    const offset = buf.readUInt32LE(pos); // 成员载荷绝对偏移
    const size = buf.readUInt32LE(pos + 4); // 成员载荷字节数
    pos += 8;

    if (offset < headerEnd || offset + size > buf.length) {
      throw new Error(
        `目录第 ${i} 项载荷越界：offset=${offset}, size=${size}, headerEnd=${headerEnd}, fileSize=${buf.length}`,
      );
    }
    rawNames.push(rawName);
    rawRecords.push({ index: i, rawName, metaRel, meta, offset, size });
  }

  // 校验索引区闭合与 pf6/pf8 尾部偏移查询表完整性
  if (magic === "pf2") {
    if (pos !== headerEnd) {
      throw new Error(`pf2 索引区未精确闭合：pos=${pos} !== headerEnd=${headerEnd}`);
    }
  } else {
    const tailStartRel = pos - PFS.prefixSize; // 尾表起点相对偏移 7 的位置
    const expectedTailLen = 4 + (count + 1) * 8 + 4; // 理论尾表字节数
    const actualTailLen = headerEnd - pos; // 实际剩余索引字节数
    if (actualTailLen !== expectedTailLen) {
      throw new Error(
        `${magic} 尾部偏移表长度异常：期望 ${expectedTailLen}，实际 ${actualTailLen}`,
      );
    }
    const tailCount = buf.readUInt32LE(pos);
    pos += 4;
    if (tailCount !== count + 1) {
      throw new Error(`${magic} 尾部偏移表项数异常：期望 ${count + 1}，实际 ${tailCount}`);
    }
    for (let i = 0; i < count; i++) {
      const entryRel = buf.readUInt32LE(pos);
      const reserved = buf.readUInt32LE(pos + 4);
      pos += 8;
      if (entryRel !== rawRecords[i].metaRel || reserved !== 0) {
        throw new Error(
          `${magic} 尾部偏移表第 ${i} 项不匹配：期望 (${rawRecords[i].metaRel}, 0)，实际 (${entryRel}, ${reserved})`,
        );
      }
    }
    const sentinelA = buf.readUInt32LE(pos); // 尾表哨兵低 32 位（恒为 0）
    const sentinelB = buf.readUInt32LE(pos + 4); // 尾表哨兵高 32 位（恒为 0）
    const footer = buf.readUInt32LE(pos + 8); // 尾表末指针（须等于 tailStartRel）
    if (sentinelA !== 0 || sentinelB !== 0 || footer !== tailStartRel) {
      throw new Error(
        `${magic} 尾部哨兵或表尾指针异常：sentinel=(${sentinelA}, ${sentinelB}), footer=${footer}, 期望 ${tailStartRel}`,
      );
    }
  }

  const decoded = decodeEntryNames(rawNames, magic, options.nameEncoding);
  const seenNames = new Set(); // 检测目录中重复成员路径
  const entries = rawRecords.map((rec, i) => {
    const name = decoded.names[i];
    if (seenNames.has(name)) {
      throw new Error(`PFS 目录存在重复成员路径："${name}"`);
    }
    seenNames.add(name);
    return {
      index: rec.index,
      name,
      rawName: rec.rawName,
      offset: rec.offset,
      size: rec.size,
      meta: rec.meta,
    };
  });

  const key =
    magic === "pf8"
      ? crypto.createHash("sha1").update(buf.subarray(PFS.prefixSize, headerEnd)).digest()
      : null; // pf8 逐成员解密密钥

  return {
    buf,
    magic,
    pf2HeaderFlag,
    indexSize,
    headerEnd,
    fileSize: buf.length,
    count,
    nameEncoding: decoded.nameEncoding,
    hasNonAsciiNames: decoded.hasNonAsciiNames,
    key,
    entries,
  };
}

/** 在已解析归档中查找成员（优先精确匹配，默认回退大小写不敏感匹配）；不存在返回 null。 */
export function findPfsEntry(archive, memberPath, options = {}) {
  const target = normalizeMemberPath(memberPath);
  for (const entry of archive.entries) {
    if (entry.name === target) return entry;
  }
  if (options.caseInsensitive !== false) {
    const targetLower = target.toLowerCase();
    for (const entry of archive.entries) {
      if (entry.name.toLowerCase() === targetLower) return entry;
    }
  }
  return null;
}

/** 按需读取单个成员的明文字节（`pf8` 自动从成员字节 0 独立 XOR 解密）。 */
export function readPfsEntry(archive, entryOrName) {
  const entry = typeof entryOrName === "string" ? findPfsEntry(archive, entryOrName) : entryOrName;
  if (!entry) {
    throw new Error(`归档中不存在成员："${String(entryOrName)}"`);
  }
  const slice = archive.buf.subarray(entry.offset, entry.offset + entry.size);
  if (archive.magic === "pf8") {
    if (!archive.key) throw new Error("pf8 归档缺少 SHA-1 密钥");
    return xorPf8Payload(slice, archive.key);
  }
  return Buffer.from(slice);
}

// ---------------------------------------------------------------------------
// 2. 多卷 VFS 合并与安全补丁卷号计算
// ---------------------------------------------------------------------------

/**
 * 按 Artemis 启动加载优先级合并主包（`.pfs`）与分卷（`.pfs.000`～`.pfs.998`），高编号覆盖低编号。
 * 返回最终生效文件视图、跨卷覆盖清单、非 ASCII 路径标志及下一个安全补丁卷后缀（严禁分配 `.999`）。
 */
export function mergePfsVolumes(volumes) {
  if (!Array.isArray(volumes) || volumes.length === 0) {
    throw new Error("mergePfsVolumes 至少需要传入 1 个已解析分卷");
  }

  const seenIndices = new Set(); // 拦截重复传入的同一分卷号
  const normalized = volumes.map((vol, idx) => {
    if (!vol || !vol.archive || !Array.isArray(vol.archive.entries)) {
      throw new Error(`volumes[${idx}] 必须包含 { volumeName, archive }`);
    }
    const volumeName = String(vol.volumeName ?? `volume_${idx}`);
    const volumeIndex =
      vol.volumeIndex == null ? inferVolumeIndex(volumeName) : Number(vol.volumeIndex);
    if (
      !Number.isInteger(volumeIndex) ||
      volumeIndex < -1 ||
      volumeIndex > PFS.reservedPatchIndex
    ) {
      throw new Error(`分卷 "${volumeName}" 的编号非法：${volumeIndex}（期望 -1 或 0..999）`);
    }
    if (seenIndices.has(volumeIndex)) {
      throw new Error(`存在重复的分卷编号：${volumeIndex}（卷 "${volumeName}"）`);
    }
    seenIndices.add(volumeIndex);
    return { volumeName, volumeIndex, archive: vol.archive };
  });

  // 按编号升序叠加：主包(-1) -> .000 -> .001 -> ...
  normalized.sort((a, b) => a.volumeIndex - b.volumeIndex);

  const files = new Map(); // lowerPath -> 最终生效条目记录
  const overrideHistory = new Map(); // lowerPath -> 出现过的全部卷名列表
  let hasNonAsciiNames = false; // 任一常规分卷含非 ASCII 路径时置真
  let hasReserved999 = false; // 检测到危险 .999 分卷时置真
  let maxNormalIndex = -1; // 当前已存在的最高常规分卷号

  for (const vol of normalized) {
    if (vol.volumeIndex === PFS.reservedPatchIndex) {
      hasReserved999 = true;
      continue; // .999 在部分旧版引擎会屏蔽主包，不混入常规合并统计
    }
    if (vol.volumeIndex > maxNormalIndex) maxNormalIndex = vol.volumeIndex;
    if (vol.archive.hasNonAsciiNames) hasNonAsciiNames = true;

    for (const entry of vol.archive.entries) {
      const key = entry.name.toLowerCase();
      const history = overrideHistory.get(key) ?? [];
      history.push(vol.volumeName);
      overrideHistory.set(key, history);
      files.set(key, {
        name: entry.name,
        rawName: entry.rawName,
        volumeName: vol.volumeName,
        volumeIndex: vol.volumeIndex,
        archive: vol.archive,
        entry,
      });
    }
  }

  const overrides = []; // 跨卷存在同名覆盖的路径记录
  for (const [key, history] of overrideHistory) {
    if (history.length > 1) {
      const winner = files.get(key);
      overrides.push({
        name: winner.name,
        winnerVolume: winner.volumeName,
        volumes: history,
      });
    }
  }

  const nextPatchIndex = maxNormalIndex + 1; // 推荐的下一个常规增量补丁卷编号
  if (nextPatchIndex > PFS.maxNormalPatchIndex) {
    throw new Error(
      `当前最大常规分卷号已达 ${maxNormalIndex}，无法分配安全补丁卷号（禁止使用 .999）`,
    );
  }

  return {
    volumes: normalized,
    files,
    overrides,
    hasNonAsciiNames,
    hasReserved999,
    maxNormalIndex,
    nextPatchIndex,
    nextPatchExt: `.${String(nextPatchIndex).padStart(3, "0")}`,
  };
}

// ---------------------------------------------------------------------------
// 3. 归档构建与无损重封
// ---------------------------------------------------------------------------

/**
 * 构建全新的 `pf2` / `pf6` / `pf8` 归档（适用于增量补丁卷或全新封包）。
 * 目录严格按路径原始字节区分大小写字典序排列，自动重建尾表与 `pf8` SHA-1 XOR 载荷。
 */
export function buildPfs(magic, entries, options = {}) {
  const fmt = normalizeMagic(magic);
  const nameEncoding = normalizeNameEncoding(options.nameEncoding, fmt);
  const pf2HeaderFlag = options.pf2HeaderFlag ?? 0;
  const normalizedList = normalizeEntryList(entries);

  const seenHex = new Set(); // 按编码后路径原始字节去重
  const records = normalizedList.map(({ name, data }) => {
    const rawName = encodeMemberPath(name, nameEncoding);
    const dedupKey = rawName.toString("hex");
    if (seenHex.has(dedupKey)) {
      throw new Error(`buildPfs 存在重复成员路径："${name}"`);
    }
    seenHex.add(dedupKey);
    return { rawName, data, meta: null, physRank: 0 };
  });

  // 目录顺序必须满足路径原始字节区分大小写字典序；全新构建时数据区按目录序紧邻落盘
  records.sort((a, b) => Buffer.compare(a.rawName, b.rawName));
  records.forEach((rec, index) => {
    rec.physRank = index;
  });

  return packPfsRecords(fmt, records, pf2HeaderFlag);
}

/**
 * 基于既有归档执行无损重封、成员增删改或索引编码迁移（如将含日文路径的 `pf6` 升为 `utf-8` 索引）。
 * 保持既有成员的原始物理写入顺序，且编码未变时保留原路径字节，确保零改动往返逐字节等于原归档。
 */
export function writePfs(archive, replacements = new Map(), options = {}) {
  const fmt = options.magic ? normalizeMagic(options.magic) : archive.magic;
  const targetEncoding = normalizeNameEncoding(options.nameEncoding ?? archive.nameEncoding, fmt);
  const keepOriginalRawName = targetEncoding === archive.nameEncoding; // 编码未变时直用原路径字节，防止 CP932 等价码位漂移
  const keepOriginalMeta = (fmt === "pf2") === (archive.magic === "pf2"); // 跨 pf2 与 pf6/pf8 转换时丢弃旧代保留元数据，改用目标默认槽位

  const repMap = new Map(); // lowerPath -> { name, data(Buffer | null) }
  for (const item of normalizeEntryList(replacements ?? new Map(), true)) {
    const lower = item.name.toLowerCase();
    if (repMap.has(lower)) {
      throw new Error(`writePfs 替换表中存在重复成员路径："${item.name}"`);
    }
    repMap.set(lower, item);
  }

  // 记录原成员的物理偏移顺序秩（归档目录序常不同于数据区物理偏移序）
  const physRankByLower = new Map();
  const origSortedByPhys = [...archive.entries].sort(
    (a, b) => a.offset - b.offset || a.index - b.index,
  );
  origSortedByPhys.forEach((entry, rank) => {
    physRankByLower.set(entry.name.toLowerCase(), rank);
  });

  const records = []; // 待打包记录集合
  const usedRepKeys = new Set(); // 已匹配到既有成员的替换键

  for (const entry of archive.entries) {
    const lower = entry.name.toLowerCase();
    const rep = repMap.get(lower);
    if (rep) {
      usedRepKeys.add(lower);
      if (rep.data === null) continue; // 显式传 null 表示删除该成员
    }
    records.push({
      rawName: keepOriginalRawName ? entry.rawName : encodeMemberPath(entry.name, targetEncoding),
      data: rep ? rep.data : readPfsEntry(archive, entry),
      meta: keepOriginalMeta ? entry.meta : null,
      physRank: physRankByLower.get(lower),
    });
  }

  // 新增成员按传入顺序追加至数据区物理末尾
  let nextRank = origSortedByPhys.length;
  for (const [lower, rep] of repMap) {
    if (usedRepKeys.has(lower) || rep.data === null) continue;
    records.push({
      rawName: encodeMemberPath(rep.name, targetEncoding),
      data: rep.data,
      meta: null,
      physRank: nextRank++,
    });
  }

  // 重排目录为路径原始字节区分大小写字典序（packPfsRecords 仍按 physRank 写数据区）
  records.sort((a, b) => Buffer.compare(a.rawName, b.rawName));
  return packPfsRecords(fmt, records, archive.pf2HeaderFlag);
}

// ---------------------------------------------------------------------------
// 4. 独立只读校验器
// ---------------------------------------------------------------------------

/**
 * 脱离写回中间态直接读取落盘归档字节，校验头/尾表闭合、目录字节升序、载荷无重叠与未改成员零污染。
 */
export function verifyPfs(outInput, options = {}) {
  const outBuf = toBuffer(outInput, "待校验 PFS 归档");
  const parsed = readPfs(outBuf, { nameEncoding: options.nameEncoding });

  // 校验目录路径满足区分大小写原始字节严格升序
  for (let i = 1; i < parsed.entries.length; i++) {
    if (Buffer.compare(parsed.entries[i - 1].rawName, parsed.entries[i].rawName) >= 0) {
      throw new Error(
        `目录未满足字节升序：第 ${i - 1} 项 "${parsed.entries[i - 1].name}" >= 第 ${i} 项 "${parsed.entries[i].name}"`,
      );
    }
  }

  // 校验物理载荷区间无重叠（readPfs 已保证每项 offset >= headerEnd 且 offset + size <= fileSize）
  const byOffset = [...parsed.entries].sort((a, b) => a.offset - b.offset || a.index - b.index);
  let prevEnd = parsed.headerEnd; // 上一成员物理终点偏移
  for (const entry of byOffset) {
    if (entry.offset < prevEnd) {
      throw new Error(
        `成员 "${entry.name}" 偏移重叠：offset=${entry.offset} < 上一成员终点 ${prevEnd}`,
      );
    }
    prevEnd = entry.offset + entry.size;
  }

  // 按需核对指定成员回读明文与期望字节逐字节一致
  if (options.expectedMembers) {
    for (const { name, data: expectedData } of normalizeEntryList(options.expectedMembers)) {
      const actual = readPfsEntry(parsed, name);
      if (!actual.equals(expectedData)) {
        throw new Error(
          `成员 "${name}" 回读内容不一致：期望 ${expectedData.length} 字节，实际 ${actual.length} 字节`,
        );
      }
    }
  }

  // 若提供原始归档，断言除显式声明外的全部成员明文逐字节零变动，并校验声明清单无悬空项
  if (options.originalBuf) {
    const orig = readPfs(options.originalBuf, { nameEncoding: options.originalNameEncoding });
    const allowedChanged = new Set(
      Array.from(options.expectedChangedNames ?? [], (n) => normalizeMemberPath(n).toLowerCase()),
    ); // 允许内容改动的既有成员集合
    const allowedAdded = new Set(
      Array.from(options.expectedAddedNames ?? [], (n) => normalizeMemberPath(n).toLowerCase()),
    ); // 允许新增的成员集合
    const allowedDeleted = new Set(
      Array.from(options.expectedDeletedNames ?? [], (n) => normalizeMemberPath(n).toLowerCase()),
    ); // 允许删除的既有成员集合

    const origLowerSet = new Set(orig.entries.map((e) => e.name.toLowerCase()));
    const outByLower = new Map(parsed.entries.map((e) => [e.name.toLowerCase(), e]));
    const seenChanged = new Set(); // 已命中的声明修改成员
    const seenAdded = new Set(); // 已命中的声明新增成员
    const seenDeleted = new Set(); // 已命中的声明删除成员

    let unchangedCount = 0; // 明文逐字节一致的未改成员数
    let changedCount = 0; // 实际发生明文变动的已声明成员数
    let addedCount = 0; // 实际新增的已声明成员数
    let deletedCount = 0; // 实际删除的已声明成员数

    for (const outEntry of parsed.entries) {
      const lower = outEntry.name.toLowerCase();
      if (!origLowerSet.has(lower)) {
        if (!allowedAdded.has(lower)) {
          throw new Error(`输出归档包含未声明的新增成员："${outEntry.name}"`);
        }
        seenAdded.add(lower);
        addedCount++;
      }
    }

    for (const origEntry of orig.entries) {
      const lower = origEntry.name.toLowerCase();
      const outEntry = outByLower.get(lower);
      if (!outEntry) {
        if (!allowedDeleted.has(lower)) {
          throw new Error(`原成员 "${origEntry.name}" 在输出归档中意外丢失`);
        }
        seenDeleted.add(lower);
        deletedCount++;
        continue;
      }
      if (allowedDeleted.has(lower)) {
        throw new Error(`声明删除的成员 "${origEntry.name}" 仍存在于输出归档中`);
      }
      const same = readPfsEntry(orig, origEntry).equals(readPfsEntry(parsed, outEntry));
      if (allowedChanged.has(lower)) {
        seenChanged.add(lower);
        if (same) unchangedCount++;
        else changedCount++;
      } else if (!same) {
        throw new Error(`未声明修改的成员 "${origEntry.name}" 内容发生意外变动`);
      } else {
        unchangedCount++;
      }
    }

    for (const name of allowedChanged) {
      if (!seenChanged.has(name)) throw new Error(`声明修改的成员不存在于原归档："${name}"`);
    }
    for (const name of allowedAdded) {
      if (!seenAdded.has(name)) throw new Error(`声明新增的成员未出现在输出归档："${name}"`);
    }
    for (const name of allowedDeleted) {
      if (!seenDeleted.has(name)) throw new Error(`声明删除的成员不存在于原归档："${name}"`);
    }

    return {
      ok: true,
      magic: parsed.magic,
      count: parsed.count,
      nameEncoding: parsed.nameEncoding,
      unchangedCount,
      changedCount,
      addedCount,
      deletedCount,
    };
  }

  return {
    ok: true,
    magic: parsed.magic,
    count: parsed.count,
    nameEncoding: parsed.nameEncoding,
  };
}
