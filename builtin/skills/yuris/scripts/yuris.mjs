/**
 * YU-RIS 底层确定性编解码与独立校验原语（零外部依赖，可整文件随 `.generic` 打包自包含）。
 * 覆盖 YU-RIS v466～v488 的 YPF 归档、YSCM/YSTL/YSLB/YSCF/YSTB 字节码与 SJIS 隧道编码。
 */
import zlib from "node:zlib";

// ---------------------------------------------------------------------------
// 常量定义
// ---------------------------------------------------------------------------

const SJIS = Object.freeze({
  cp932LeadRanges: [
    [0x81, 0x9f], // JIS 一级双字节首字节区
    [0xe0, 0xea], // JIS 二级双字节首字节区
    [0xed, 0xee], // NEC 选定 IBM 扩展字符区
    [0xfa, 0xfc], // IBM 扩展字符区
  ],
  trailMin: 0x40, // SJIS 双字节合法尾字节下界
  trailMax: 0xfc, // SJIS 双字节合法尾字节上界
  trailBackslash: 0x5c, // 隧道尾字节避开 ASCII 反斜杠，防转义误判
  trailDel: 0x7f, // SJIS 非法尾字节 DEL
  kanaMin: 0xa1, // CP932 单字节半角片假名下界
  kanaMax: 0xdf, // CP932 单字节半角片假名上界
  bmpMax: 0xffff, // UTF-16 单码元（BMP）上限
});

// 按版本分段选用的 YPF 文件名长度置换表（两两成对互换，编解码共用）。
const YPF_SWAP_00 = [
  0x03, 0x48, 0x06, 0x35, 0x0c, 0x10, 0x11, 0x19, 0x1c, 0x1e, 0x09, 0x0b, 0x0d, 0x13, 0x15, 0x1b,
  0x20, 0x23, 0x26, 0x29, 0x2c, 0x2f, 0x2e, 0x32,
];

const YPF = Object.freeze({
  magic: Buffer.from("YPF\0", "ascii"), // YPF 归档 4 字节魔数
  headerSize: 32, // 文件头固定长度
  v64Version: 0x1d9, // v473+ 起使用 64 位偏移（22B 目录尾）与双 MurmurHash2
  tailSize64: 22, // 64 位偏移目录项尾长度
  tailSize32: 18, // 32 位偏移目录项尾长度
  nameXorMask: 0xff, // 目录文件名与置换后长度字节的异或掩码
  hashProbeLimit: 8, // 探测哈希算法的最大抽样条目数
  deflateLevel: 9, // 写回压缩成员使用的 zlib 最高压缩级别
  recBlockSize: 1024, // 恢复区固定分块与异或奇偶块大小
  recHeaderSize: 8, // 恢复区头（blockSize + blockCount）字节数
  murmurM: 0x5bd1e995, // MurmurHash2 32 位乘数常数
  adlerMod: 65521, // Adler-32 素数模数
  swap00: YPF_SWAP_00, // 默认置换表
  swap04: YPF_SWAP_00.slice(4), // version < 0x100 使用
  swap10: YPF_SWAP_00.slice(10), // 0x12C <= version < 0x196 使用
});

const YBN = Object.freeze({
  yscmHeaderSize: 16, // YSCM 头部长度
  ystlHeaderSize: 12, // YSTL 头部长度
  ystlTailSizes: [20, 16], // 实证记录尾长：v478+ 为 20B，v466 为 16B
  yslbHeaderSize: 12 + 256 * 4, // YSLB 头部（12B + 256 项哈希索引表）
  yslbFixedSize: 12, // YSLB 单条标签名称后的固定元数据字节数
  yscfV478: 478, // YSCF 标题偏移分界版本
  yscfOffsetsNew: [76, 64], // v478+ 优先检测偏移 76，再回退 64
  yscfOffsetsOld: [64, 76], // v478 以下优先检测偏移 64，再回退 76
  ystbHeaderSize: 32, // YSTB 头部固定长度
  ystbCmdSize: 4, // YSTB 指令节每条记录字节数
  ystbArgSize: 12, // YSTB 参数描述符每条记录字节数
  ystbFirstArgOff: 8, // 首条参数描述符中恒为 0 的 valueOffset 字段偏移
  tlvHeaderSize: 3, // TLV token 头长度（1B tag + 2B len）
  tlvLiteralTag: 0x4d, // 字符串字面量 token 标记 'M'
  doubleQuote: 0x22, // '"'，小于 0x40 绝不与 SJIS 尾字节冲突
  singleQuote: 0x27, // "'"，小于 0x40 绝不与 SJIS 尾字节冲突
  jumpCommands: new Set(["IF", "ELSE", "LOOP"]), // 携带数据节跳转偏移的控制流指令
});

// ---------------------------------------------------------------------------
// 1. CP932 与 SJIS 隧道编解码
// ---------------------------------------------------------------------------

const DECODER_CP932 = new TextDecoder("shift_jis"); // 宽松 CP932 解码器（全模块复用）

let cachedCp932EncodeMap = null; // 懒初始化缓存：单字符 -> CP932 原始字节
let cachedStaticTunnelSlots = null; // 懒初始化缓存：按优先级排列的静态隧道码位池

/**
 * 懒构建标准 CP932 反向编码表：避开 PUA（0xF0..0xF9）与隧道优先区，
 * 用非抛错解码器过滤 U+FFFD，避免启动时触发数千次异常开销。
 */
function getCp932EncodeMap() {
  if (cachedCp932EncodeMap) return cachedCp932EncodeMap;
  const map = new Map();
  for (let b = 0x00; b <= 0x7f; b++) {
    map.set(String.fromCharCode(b), Uint8Array.of(b)); // 标准 ASCII 单字节直出
  }
  for (let b = SJIS.kanaMin; b <= SJIS.kanaMax; b++) {
    const ch = DECODER_CP932.decode(Uint8Array.of(b));
    if (ch !== "\uFFFD" && !map.has(ch)) map.set(ch, Uint8Array.of(b));
  }
  for (const [loLead, hiLead] of SJIS.cp932LeadRanges) {
    for (let hi = loLead; hi <= hiLead; hi++) {
      for (let lo = SJIS.trailMin; lo <= SJIS.trailMax; lo++) {
        if (lo === SJIS.trailDel) continue;
        const pair = Uint8Array.of(hi, lo);
        const ch = DECODER_CP932.decode(pair);
        if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, pair);
      }
    }
  }
  cachedCp932EncodeMap = map;
  return map;
}

/**
 * 懒构建静态隧道槽位池：
 * - 优先使用 PUA（0xF0..0xF7）与 CP932 未定义区（0xEB..0xEC, 0xEF, 0xFC4C..0xFCFC）；
 * - 留空 0xF8..0xF9 专供运行时代理 DLL 的动态输入（GetWindowTextA）与非 ASCII 路径编码；
 * - 尾字节避开 0x5C 与 0x7F，并统一排除已进入标准 CP932 编码表的双字节避免碰撞。
 */
function getStaticTunnelSlots() {
  if (cachedStaticTunnelSlots) return cachedStaticTunnelSlots;
  const usedPairs = new Set(); // 已分配给标准 CP932 反向表的双字节集合
  for (const bytes of getCp932EncodeMap().values()) {
    if (bytes.length === 2) usedPairs.add((bytes[0] << 8) | bytes[1]);
  }
  const slots = [];
  const pushLead = (hi, minLo = SJIS.trailMin, maxLo = SJIS.trailMax) => {
    for (let lo = minLo; lo <= maxLo; lo++) {
      if (lo === SJIS.trailBackslash || lo === SJIS.trailDel) continue;
      const code = (hi << 8) | lo;
      if (!usedPairs.has(code)) slots.push(code);
    }
  };
  for (let hi = 0xf0; hi <= 0xf7; hi++) pushLead(hi); // 第一梯队：用户自定义 PUA 区
  pushLead(0xeb); // 第二梯队：CP932 未定义高区
  pushLead(0xec);
  pushLead(0xef);
  pushLead(0xfc, 0x4c, SJIS.trailMax); // 第三梯队：IBM 扩展汉字尾部未定义区
  for (const hi of [0xed, 0xee, 0xfa, 0xfb]) pushLead(hi); // 溢出兜底区：跳过已占用原生码位
  cachedStaticTunnelSlots = slots;
  return slots;
}

/** 判断字节是否落在 YU-RIS 内部 SJIS_LEAD_TABLE 的双字节首字节范围内。 */
export function isSjisLeadByte(b) {
  return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
}

/** 按 CP932 宽松解码字节流为字符串。 */
export function decodeCp932(buf) {
  return DECODER_CP932.decode(buf);
}

/** 严格编码为 CP932；遇到不可编码字符直接抛错，禁止静默替换为 `?`。 */
export function encodeCp932(str) {
  const encodeMap = getCp932EncodeMap();
  const out = [];
  for (const ch of str) {
    const bytes = encodeMap.get(ch);
    if (!bytes) {
      throw new Error(
        `字符无法编码为 CP932: ${JSON.stringify(ch)} (U+${ch.codePointAt(0).toString(16).toUpperCase()})`,
      );
    }
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  }
  return Buffer.from(out);
}

/**
 * 创建 SJIS 隧道编解码器：
 * 产出字节全部落在合法 SJIS 双字节边界内（不破坏引擎内部 SJIS_LEAD_TABLE 拆字）；
 * 原生 CP932 可无损表示字符直出，其余 BMP 字符按需分配唯一静态隧道码位。
 */
export function createTunnelCodec(initialEntries = []) {
  const encodeMap = getCp932EncodeMap();
  const staticSlots = getStaticTunnelSlots();
  const charToCode = new Map(); // 单字符 -> 16 位隧道码（lead << 8 | trail）
  const codeToChar = new Map(); // 16 位隧道码 -> 单字符（同时充当已占用槽位集合）
  let nextSlotIndex = 0; // 指向 staticSlots 的下一个待分配游标

  for (const entry of initialEntries) {
    const code = (entry.lead << 8) | entry.trail;
    const ch = String.fromCharCode(entry.codeUnit);
    charToCode.set(ch, code);
    codeToChar.set(code, ch);
  }

  /** 为表外 BMP 字符分配下一个空闲静态隧道码位。 */
  function allocSlot(ch) {
    if (ch.codePointAt(0) > SJIS.bmpMax) {
      throw new Error(`SJIS 隧道仅支持 BMP 字符（UTF-16 单码元）: ${JSON.stringify(ch)}`);
    }
    while (nextSlotIndex < staticSlots.length) {
      const code = staticSlots[nextSlotIndex++];
      if (codeToChar.has(code)) continue; // 跳过由 initialEntries 预占的码位
      charToCode.set(ch, code);
      codeToChar.set(code, ch);
      return code;
    }
    throw new Error(`静态 SJIS 隧道槽位已耗尽（上限 ${staticSlots.length}）`);
  }

  /** 将 Unicode 字符串编码为合法 SJIS / 隧道字节流。 */
  function encode(str) {
    const out = [];
    for (const ch of str) {
      const existing = charToCode.get(ch);
      if (existing !== undefined) {
        out.push(existing >> 8, existing & 0xff);
        continue;
      }
      const native = encodeMap.get(ch);
      if (native) {
        // 若 initialEntries 占用了该原生双字节码位，改走隧道槽避免解码歧义。
        if (native.length === 2 && codeToChar.has((native[0] << 8) | native[1])) {
          const code = allocSlot(ch);
          out.push(code >> 8, code & 0xff);
        } else {
          for (let i = 0; i < native.length; i++) out.push(native[i]);
        }
        continue;
      }
      const code = allocSlot(ch);
      out.push(code >> 8, code & 0xff);
    }
    return Buffer.from(out);
  }

  /** 按引擎 SJIS 双字节步进规则解码隧道字节流，与代理 DLL 保持同口径。 */
  function decode(buf) {
    let out = "";
    for (let i = 0; i < buf.length;) {
      const b0 = buf[i];
      if (isSjisLeadByte(b0) && i + 1 < buf.length) {
        const b1 = buf[i + 1];
        const mapped = codeToChar.get((b0 << 8) | b1);
        out += mapped !== undefined ? mapped : DECODER_CP932.decode(buf.subarray(i, i + 2));
        i += 2;
      } else {
        out += b0 < 0x80 ? String.fromCharCode(b0) : DECODER_CP932.decode(buf.subarray(i, i + 1));
        i += 1;
      }
    }
    return out;
  }

  /** 按隧道码位升序返回全部已分配映射项。 */
  function entries() {
    const list = [];
    for (const [code, ch] of codeToChar.entries()) {
      list.push({ lead: code >> 8, trail: code & 0xff, codeUnit: ch.charCodeAt(0), char: ch });
    }
    list.sort((a, b) => ((a.lead << 8) | a.trail) - ((b.lead << 8) | b.trail));
    return list;
  }

  /** 导出可直接 `#include` 编进 `version.dll` 的静态 C 表头，避免交付额外散文件。 */
  function exportTunnelCHeader() {
    const list = entries();
    const lines = [
      "/* Auto-generated by yuris.mjs: static SJIS tunnel table */",
      "#pragma once",
      "#include <stdint.h>",
      "typedef struct { uint8_t lead; uint8_t trail; uint16_t u16; } YurisTunnelEntry;",
      `static const YurisTunnelEntry g_static_tunnel[${Math.max(1, list.length)}] = {`, // 至少保留 1 项以符合 ISO C 非零数组约束
    ];
    if (list.length === 0) {
      lines.push("  { 0, 0, 0 }");
    } else {
      for (const { lead, trail, codeUnit } of list) {
        lines.push(
          `  { 0x${lead.toString(16).padStart(2, "0")}, 0x${trail.toString(16).padStart(2, "0")}, 0x${codeUnit.toString(16).padStart(4, "0")} },`,
        );
      }
    }
    lines.push("};");
    lines.push(`static const uint32_t g_static_tunnel_count = ${list.length}u;`);
    return `${lines.join("\n")}\n`;
  }

  return { encode, decode, entries, exportTunnelCHeader };
}

// ---------------------------------------------------------------------------
// 2. YPF 归档读写、增量包生成与校验
// ---------------------------------------------------------------------------

/** 返回新 Buffer，每个字节与单字节掩码异或（用于 YPF 目录文件名编解码）。 */
function xorBytes(buf, mask) {
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = buf[i] ^ mask;
  return out;
}

/** 按 YPF 版本号选择对应的文件名长度置换表。 */
function selectSwapTable(version) {
  if (version < 0x100) return YPF.swap04;
  if (version >= 0x12c && version < 0x196) return YPF.swap10;
  return YPF.swap00;
}

/** 在给定置换表中互换文件名长度字节（未命中则原样返回）。 */
function swapNameLength(table, value) {
  const idx = table.indexOf(value);
  return idx === -1 ? value : table[idx ^ 1];
}

/** 计算 32 位 MurmurHash2（v478+ YPF 文件名与载荷校验算法）。 */
function murmur2(buf, seed = 0) {
  let h = (seed ^ buf.length) >>> 0;
  let i = 0;
  while (i + 4 <= buf.length) {
    let k = Math.imul(buf.readUInt32LE(i), YPF.murmurM);
    k = Math.imul(k ^ (k >>> 24), YPF.murmurM);
    h = (Math.imul(h, YPF.murmurM) ^ k) >>> 0;
    i += 4;
  }
  if (i < buf.length) {
    let rem = 0;
    for (let j = buf.length - 1; j >= i; j--) rem = (rem << 8) | buf[j];
    h = Math.imul(h ^ rem, YPF.murmurM) >>> 0;
  }
  h = Math.imul(h ^ (h >>> 13), YPF.murmurM) >>> 0;
  return (h ^ (h >>> 15)) >>> 0;
}

/** 计算 32 位 Adler-32（v466 等早期 YPF 载荷校验算法）。 */
function adler32(buf) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % YPF.adlerMod;
    b = (b + a) % YPF.adlerMod;
  }
  return ((b << 16) | a) >>> 0;
}

/** 计算指定算法名称对应的 32 位无符号校验值。 */
function computeHash(algo, buf) {
  if (algo === "murmur2") return murmur2(buf, 0);
  if (algo === "crc32") return zlib.crc32(buf) >>> 0;
  if (algo === "adler32") return adler32(buf);
  throw new Error(`未知校验算法: ${algo}`);
}

/** 构造 YU-RIS 1024 字节分块低 16 位 CRC32 + 逐块异或奇偶恢复区。 */
function buildRecoveryBlock(raw) {
  const blockCount = Math.ceil(raw.length / YPF.recBlockSize);
  const parityStart = YPF.recHeaderSize + blockCount * 2;
  const out = Buffer.alloc(parityStart + YPF.recBlockSize);
  out.writeUInt32LE(YPF.recBlockSize, 0);
  out.writeUInt32LE(blockCount, 4);
  for (let i = 0; i < blockCount; i++) {
    const chunk = raw.subarray(i * YPF.recBlockSize, (i + 1) * YPF.recBlockSize);
    out.writeUInt16LE(zlib.crc32(chunk) & 0xffff, YPF.recHeaderSize + i * 2);
    for (let j = 0; j < chunk.length; j++) out[parityStart + j] ^= chunk[j];
  }
  return out;
}

/** 计算给定载荷长度对应的标准恢复区字节数。 */
function expectedRecoverySize(packedSize) {
  return YPF.recHeaderSize + Math.ceil(packedSize / YPF.recBlockSize) * 2 + YPF.recBlockSize;
}

/** 打包单个待写成员载荷（压缩/拷贝、计算校验和及可选恢复区）。 */
function packEntryPayload(plain, compressed, dataAlgo, withRecovery) {
  const raw = compressed
    ? zlib.deflateSync(plain, { level: YPF.deflateLevel })
    : Buffer.from(plain);
  const checksum = computeHash(dataAlgo, raw);
  const rec = withRecovery ? buildRecoveryBlock(raw) : Buffer.alloc(0);
  return { raw, checksum, rec };
}

/** 将目录项尾部的尺寸、偏移与校验和写入 header 缓冲区（兼容 18/22 字节尾）。 */
function writeEntryTail(header, tailOffset, tailSize, meta) {
  header.writeUInt32LE(meta.unpackedSize, tailOffset + 2);
  header.writeUInt32LE(meta.packedSize, tailOffset + 6);
  if (tailSize === YPF.tailSize64) {
    header.writeBigUInt64LE(BigInt(meta.offset), tailOffset + 10);
    header.writeUInt32LE(meta.checksum, tailOffset + 18);
  } else {
    header.writeUInt32LE(meta.offset, tailOffset + 10);
    header.writeUInt32LE(meta.checksum, tailOffset + 14);
  }
}

/**
 * 抽样探测归档实际使用的文件名哈希与载荷校验算法：
 * v473+（0x1D9 起）默认双 MurmurHash2，更早版本默认 CRC32 名哈希 + Adler-32 载荷校验。
 */
function detectHashScheme(version, entries, buf) {
  let nameMur = 0;
  let nameCrc = 0;
  let dataMur = 0;
  let dataAdler = 0;
  const probeCount = Math.min(entries.length, YPF.hashProbeLimit);
  for (let i = 0; i < probeCount; i++) {
    const e = entries[i];
    if (murmur2(e.rawNameBytes) === e.nameHash) nameMur++;
    if (zlib.crc32(e.rawNameBytes) === e.nameHash) nameCrc++;
    const raw = buf.subarray(e.offset, e.offset + e.packedSize);
    if (murmur2(raw) === e.checksum) dataMur++;
    if (adler32(raw) === e.checksum) dataAdler++;
  }
  const defaultNameAlgo = version >= YPF.v64Version ? "murmur2" : "crc32";
  const defaultDataAlgo = version >= YPF.v64Version ? "murmur2" : "adler32";
  const nameAlgo = nameMur === nameCrc ? defaultNameAlgo : nameMur > nameCrc ? "murmur2" : "crc32";
  const dataAlgo =
    dataMur === dataAdler ? defaultDataAlgo : dataMur > dataAdler ? "murmur2" : "adler32";
  return { nameAlgo, dataAlgo };
}

/** 按头部魔数 `YPF\0` 识别真实归档（排除伪装成 `.ypf` 的视频等媒体文件）。 */
export function isYpf(buf) {
  return buf.length >= YPF.headerSize && buf.subarray(0, 4).equals(YPF.magic);
}

/** 解析 YPF 归档目录、哈希方案、物理边界与恢复区分布。 */
export function readYpf(buf) {
  if (!isYpf(buf)) {
    throw new Error(`非 YPF 归档（魔数为 ${buf.subarray(0, 4).toString("hex")}）`);
  }
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  const dirEnd = buf.readUInt32LE(12);
  const swapTable = selectSwapTable(version);
  const tailSize = version >= YPF.v64Version ? YPF.tailSize64 : YPF.tailSize32;

  let pos = YPF.headerSize;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const dirOffset = pos;
    const nameHash = buf.readUInt32LE(pos);
    const nameLen = swapNameLength(swapTable, buf[pos + 4] ^ YPF.nameXorMask);
    const rawNameBytes = xorBytes(buf.subarray(pos + 5, pos + 5 + nameLen), YPF.nameXorMask);
    const hasTrailingNull = rawNameBytes.length > 0 && rawNameBytes[rawNameBytes.length - 1] === 0;
    const cleanNameBytes = hasTrailingNull ? rawNameBytes.subarray(0, -1) : rawNameBytes;
    const name = decodeCp932(cleanNameBytes);
    const tailOffset = pos + 5 + nameLen;
    const fileType = buf[tailOffset];
    const compressed = buf[tailOffset + 1] !== 0;
    const unpackedSize = buf.readUInt32LE(tailOffset + 2);
    const packedSize = buf.readUInt32LE(tailOffset + 6);
    const offset =
      tailSize === YPF.tailSize64
        ? Number(buf.readBigUInt64LE(tailOffset + 10))
        : buf.readUInt32LE(tailOffset + 10);
    const checksum = buf.readUInt32LE(tailOffset + (tailSize === YPF.tailSize64 ? 18 : 14));
    entries.push({
      index: i,
      dirOffset,
      tailOffset,
      name,
      nameKey: name.toLowerCase(),
      rawNameBytes: cleanNameBytes,
      hasTrailingNull,
      nameHash,
      fileType,
      compressed,
      unpackedSize,
      packedSize,
      offset,
      checksum,
      physicalEnd: offset + packedSize, // 稍后按物理偏移表修正为真实块尾
      hasRecovery: false,
    });
    pos = tailOffset + tailSize;
  }
  if (pos !== dirEnd) {
    throw new Error(`YPF 目录闭合失败：实际结束 ${pos}，头部声明 ${dirEnd}`);
  }

  // 按去重排序后的物理偏移推导每个块的真实结束位置，兼容共享偏移与尾部恢复区。
  const uniqueOffsets = [...new Set(entries.map((e) => e.offset))].sort((a, b) => a - b);
  const nextOffsetByStart = new Map();
  for (let i = 0; i < uniqueOffsets.length; i++) {
    nextOffsetByStart.set(
      uniqueOffsets[i],
      i + 1 < uniqueOffsets.length ? uniqueOffsets[i + 1] : buf.length,
    );
  }
  let recoveryHits = 0;
  for (const e of entries) {
    const physicalEnd = nextOffsetByStart.get(e.offset);
    e.physicalEnd = physicalEnd;
    if (e.offset + e.packedSize + expectedRecoverySize(e.packedSize) === physicalEnd) {
      e.hasRecovery = true;
      recoveryHits++;
    }
  }

  const { nameAlgo, dataAlgo } = detectHashScheme(version, entries, buf);
  return {
    buf,
    version,
    count,
    dirEnd,
    tailSize,
    nameAlgo,
    dataAlgo,
    hasRecovery: recoveryHits > 0,
    entries,
  };
}

/** 按成员压缩标志读取数据并强制核对解压后长度（严禁对未压缩成员调用 inflate）。 */
export function readEntryData(archive, entry) {
  const raw = archive.buf.subarray(entry.offset, entry.offset + entry.packedSize);
  const data = entry.compressed ? zlib.inflateSync(raw) : Buffer.from(raw);
  if (data.length !== entry.unpackedSize) {
    throw new Error(
      `成员 ${entry.name} 解压长度不符：实际 ${data.length}，期望 ${entry.unpackedSize}`,
    );
  }
  return data;
}

/**
 * 完整无损重封原 YPF：
 * - 未改动成员按原物理边界与原压缩流原样透传，保留共享偏移去重；
 * - 已改动成员若原本与其他成员共享偏移，自动拆分为独立块；
 * - replacements 的键须匹配归档内已有成员（不区分大小写），值为未压缩 Buffer。
 */
export function writeYpf(archive, replacements = new Map()) {
  const knownKeys = new Set(archive.entries.map((e) => e.nameKey));
  const repByKey = new Map();
  for (const [k, v] of replacements.entries()) {
    const key = k.toLowerCase();
    if (!knownKeys.has(key)) {
      throw new Error(`重封替换条目在源归档中不存在: ${k}`);
    }
    repByKey.set(key, v);
  }

  const header = Buffer.from(archive.buf.subarray(0, archive.dirEnd));
  const parts = [header];
  let cursor = header.length;

  // 按物理偏移分组，保持未改动成员的共享偏移去重，同时允许单侧修改拆出独立块。
  const groups = new Map();
  for (const e of archive.entries) {
    const list = groups.get(e.offset) ?? [];
    list.push(e);
    groups.set(e.offset, list);
  }
  const sortedOffsets = [...groups.keys()].sort((a, b) => a - b);

  for (const origOff of sortedOffsets) {
    const members = groups.get(origOff);
    const untouched = [];
    const modified = [];
    for (const m of members) {
      if (repByKey.has(m.nameKey)) modified.push(m);
      else untouched.push(m);
    }
    if (untouched.length > 0) {
      const rep = untouched[0];
      const physicalSlice = archive.buf.subarray(rep.offset, rep.physicalEnd);
      const newOffset = cursor;
      parts.push(physicalSlice);
      cursor += physicalSlice.length;
      for (const m of untouched) {
        writeEntryTail(header, m.tailOffset, archive.tailSize, {
          unpackedSize: m.unpackedSize,
          packedSize: m.packedSize,
          offset: newOffset,
          checksum: m.checksum,
        });
      }
    }
    for (const m of modified) {
      const plain = repByKey.get(m.nameKey);
      const { raw, checksum, rec } = packEntryPayload(
        plain,
        m.compressed,
        archive.dataAlgo,
        m.hasRecovery || archive.hasRecovery,
      );
      const newOffset = cursor;
      parts.push(raw);
      cursor += raw.length;
      if (rec.length > 0) {
        parts.push(rec);
        cursor += rec.length;
      }
      writeEntryTail(header, m.tailOffset, archive.tailSize, {
        unpackedSize: plain.length,
        packedSize: raw.length,
        offset: newOffset,
        checksum,
      });
    }
  }

  return Buffer.concat(parts);
}

/**
 * 导出构造增量包 `update1.ypf` 所需的精简归档元信息（纯 JSON，可随 `.generic` 冻结）。
 * 合并单大包无需整包入库，写回时直接将该 JSON 对象传给 `buildUpdateYpf()` 即可离线打包。
 */
export function exportArchiveMeta(archive, entryNames = null) {
  const filterSet = entryNames ? new Set([...entryNames].map((n) => n.toLowerCase())) : null;
  const entries = [];
  for (const e of archive.entries) {
    if (filterSet && !filterSet.has(e.nameKey)) continue;
    entries.push({
      name: e.name,
      rawNameHex: e.rawNameBytes.toString("hex"),
      hasTrailingNull: e.hasTrailingNull,
      nameHash: e.nameHash,
      fileType: e.fileType,
      compressed: e.compressed,
    });
  }
  return {
    version: archive.version,
    tailSize: archive.tailSize,
    nameAlgo: archive.nameAlgo,
    dataAlgo: archive.dataAlgo,
    hasRecovery: archive.hasRecovery,
    entries,
  };
}

/**
 * 复用源归档元信息（直接兼容完整 `readYpf()` 结果或 `exportArchiveMeta()` 导出的纯 JSON），
 * 仅将指定修改条目打包为轻量增量包（`update1.ypf`），并按 `nameHash` 无符号升序排目录。
 */
export function buildUpdateYpf(archiveOrMeta, entriesMap) {
  const byKey = new Map(archiveOrMeta.entries.map((e) => [e.nameKey ?? e.name.toLowerCase(), e]));
  const swapTable = selectSwapTable(archiveOrMeta.version);
  const selected = [];
  for (const [name, plain] of entriesMap.entries()) {
    const srcEntry = byKey.get(name.toLowerCase());
    if (!srcEntry) {
      throw new Error(`增量包条目在源归档中不存在: ${name}`);
    }
    const cleanNameBytes = srcEntry.rawNameBytes ?? Buffer.from(srcEntry.rawNameHex, "hex");
    const rawNameBytes = srcEntry.hasTrailingNull
      ? Buffer.concat([cleanNameBytes, Buffer.from([0])])
      : cleanNameBytes;
    const encName = xorBytes(rawNameBytes, YPF.nameXorMask);
    const encLenByte = swapNameLength(swapTable, rawNameBytes.length) ^ YPF.nameXorMask;
    const { raw, checksum, rec } = packEntryPayload(
      plain,
      srcEntry.compressed,
      archiveOrMeta.dataAlgo,
      archiveOrMeta.hasRecovery,
    );
    selected.push({
      srcEntry,
      nameHash: srcEntry.nameHash >>> 0,
      encName,
      encLenByte,
      unpackedSize: plain.length,
      raw,
      checksum,
      rec,
    });
  }
  // 原生 YPF 目录严格按 nameHash 无符号升序排列，保持一致以兼容引擎二分查找。
  selected.sort((a, b) => a.nameHash - b.nameHash);

  let dirSize = YPF.headerSize;
  for (const item of selected) {
    dirSize += 5 + item.encName.length + archiveOrMeta.tailSize;
  }

  const header = Buffer.alloc(dirSize);
  YPF.magic.copy(header, 0);
  header.writeUInt32LE(archiveOrMeta.version, 4);
  header.writeUInt32LE(selected.length, 8);
  header.writeUInt32LE(dirSize, 12);

  const parts = [header];
  let dirPos = YPF.headerSize;
  let dataPos = dirSize;
  for (const item of selected) {
    header.writeUInt32LE(item.nameHash, dirPos);
    header[dirPos + 4] = item.encLenByte;
    item.encName.copy(header, dirPos + 5);
    const tailOffset = dirPos + 5 + item.encName.length;
    header[tailOffset] = item.srcEntry.fileType;
    header[tailOffset + 1] = item.srcEntry.compressed ? 1 : 0;
    writeEntryTail(header, tailOffset, archiveOrMeta.tailSize, {
      unpackedSize: item.unpackedSize,
      packedSize: item.raw.length,
      offset: dataPos,
      checksum: item.checksum,
    });
    dirPos = tailOffset + archiveOrMeta.tailSize;
    parts.push(item.raw);
    dataPos += item.raw.length;
    if (item.rec.length > 0) {
      parts.push(item.rec);
      dataPos += item.rec.length;
    }
  }

  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// 3. YSCM / YSTL / YSLB / YSCF 辅助元数据原语
// ---------------------------------------------------------------------------

/** 解析 `ysc.ybn`（YSCM）命令表，返回按 opcode 下标索引的命令定义与名称映射。 */
export function parseYscm(buf) {
  if (buf.subarray(0, 4).toString("ascii") !== "YSCM") {
    throw new Error("非 YSCM 命令表文件");
  }
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  let pos = YBN.yscmHeaderSize;
  const commands = [];
  const nameToOp = new Map();

  /** 读取 NUL 终止的 CP932 字符串并推进游标。 */
  const readCString = () => {
    const end = buf.indexOf(0, pos);
    if (end === -1) throw new Error("YSCM 字符串未以 NUL 终止");
    const text = decodeCp932(buf.subarray(pos, end));
    pos = end + 1;
    return text;
  };

  for (let op = 0; op < count; op++) {
    const name = readCString();
    const argCount = buf[pos++];
    const args = [];
    for (let a = 0; a < argCount; a++) {
      const argName = readCString();
      const flags = buf.readUInt16LE(pos);
      pos += 2;
      args.push({ name: argName, flags });
    }
    commands.push({ op, name, args });
    nameToOp.set(name, op);
  }
  return { version, commands, nameToOp };
}

/** 解析 `yst_list.ybn`（YSTL）已登记脚本清单，按实证尾部尺寸（20B/16B）精确闭合探测。 */
export function parseYstl(buf) {
  if (buf.subarray(0, 4).toString("ascii") !== "YSTL") {
    throw new Error("非 YSTL 脚本清单文件");
  }
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  for (const extra of YBN.ystlTailSizes) {
    let pos = YBN.ystlHeaderSize;
    const scripts = [];
    let ok = true;
    for (let i = 0; i < count; i++) {
      if (pos + 8 > buf.length) {
        ok = false;
        break;
      }
      const id = buf.readUInt32LE(pos);
      const pathLen = buf.readUInt32LE(pos + 4);
      if (pos + 8 + pathLen + extra > buf.length) {
        ok = false;
        break;
      }
      const sourcePath = decodeCp932(buf.subarray(pos + 8, pos + 8 + pathLen));
      scripts.push({ id, sourcePath });
      pos += 8 + pathLen + extra;
    }
    if (ok && pos === buf.length) {
      return { version, count, extraSize: extra, scripts };
    }
  }
  throw new Error(
    `YSTL 记录尾部尺寸不匹配（version=${version}, count=${count}, length=${buf.length}）`,
  );
}

/** 解析 `ysl.ybn`（YSLB）全局标签表，用于交叉核对脚本可达性。 */
export function parseYslb(buf) {
  if (buf.subarray(0, 4).toString("ascii") !== "YSLB") {
    throw new Error("非 YSLB 标签表文件");
  }
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  let pos = YBN.yslbHeaderSize;
  const labels = [];
  for (let i = 0; i < count; i++) {
    const nameLen = buf[pos++];
    const name = decodeCp932(buf.subarray(pos, pos + nameLen));
    pos += nameLen;
    const hash = buf.readUInt32LE(pos);
    const cmdIndex = buf.readUInt32LE(pos + 4);
    const scriptId = buf.readUInt16LE(pos + 8);
    const flags = buf.readUInt16LE(pos + 10);
    pos += YBN.yslbFixedSize;
    labels.push({ name, hash, cmdIndex, scriptId, flags });
  }
  if (pos !== buf.length) {
    throw new Error(`YSLB 长度未闭合：实际 ${pos}，总长 ${buf.length}`);
  }
  return { version, count, labels };
}

/** 解析 `yscfg.ybn`（YSCF）配置尾部的窗口标题位置与原文。 */
export function parseYscf(buf) {
  if (buf.subarray(0, 4).toString("ascii") !== "YSCF") {
    throw new Error("非 YSCF 配置文件");
  }
  const version = buf.readUInt32LE(4);
  const candidates = version < YBN.yscfV478 ? YBN.yscfOffsetsOld : YBN.yscfOffsetsNew;
  for (const offset of candidates) {
    if (offset + 2 > buf.length) continue;
    const len = buf.readUInt16LE(offset);
    if (offset + 2 + len === buf.length) {
      const captionBytes = Buffer.from(buf.subarray(offset + 2));
      return { version, captionOffset: offset, captionBytes, caption: decodeCp932(captionBytes) };
    }
  }
  throw new Error(`无法定位 YSCF 窗口标题偏移（version=${version}, length=${buf.length}）`);
}

/** 仅替换 `yscfg.ybn` 尾部的窗口标题长度与字节内容，其余配置字节原样保留。 */
export function patchYscfCaption(buf, newCaptionBytes) {
  const { captionOffset } = parseYscf(buf);
  const prefix = Buffer.from(buf.subarray(0, captionOffset + 2));
  prefix.writeUInt16LE(newCaptionBytes.length, captionOffset);
  return Buffer.concat([prefix, newCaptionBytes]);
}

// ---------------------------------------------------------------------------
// 4. YSTB 字节码解析、TLV 局部替换与全量控制流重定位
// ---------------------------------------------------------------------------

/** 按 4 字节循环密钥对单个 YSTB 节执行 XOR 加/解密，返回新 Buffer。 */
function xorSection(src, key) {
  const out = Buffer.from(src);
  for (let i = 0; i < out.length; i++) out[i] ^= key[i & 3];
  return out;
}

/**
 * 从首条属性描述符的 `valueOffset`（位于 `32 + cmdLen + 8`，明文恒为 0）精确推导 4 字节密钥。
 * 若脚本不含任何属性（`argLen < 12`），返回 null。
 */
export function deriveYstbKey(buf) {
  if (buf.length < YBN.ystbHeaderSize || buf.subarray(0, 4).toString("ascii") !== "YSTB") {
    throw new Error("非 YSTB 脚本文件");
  }
  const cmdLen = buf.readUInt32LE(12);
  const argLen = buf.readUInt32LE(16);
  if (argLen < YBN.ystbArgSize) return null;
  const offPos = YBN.ystbHeaderSize + cmdLen + YBN.ystbFirstArgOff;
  return Uint8Array.of(buf[offPos], buf[offPos + 1], buf[offPos + 2], buf[offPos + 3]);
}

/** 解密并解析 `yst*.ybn`（YSTB）四节字节码，构建指令表、参数切片与有效数据节偏移边界。 */
export function parseYstb(buf, yscm, explicitKey = null) {
  if (buf.length < YBN.ystbHeaderSize || buf.subarray(0, 4).toString("ascii") !== "YSTB") {
    throw new Error("非 YSTB 脚本文件");
  }
  const version = buf.readUInt32LE(4);
  const cmdCount = buf.readUInt32LE(8);
  const cmdLen = buf.readUInt32LE(12);
  const argLen = buf.readUInt32LE(16);
  const dataLen = buf.readUInt32LE(20);
  const lineLen = buf.readUInt32LE(24);
  if (YBN.ystbHeaderSize + cmdLen + argLen + dataLen + lineLen !== buf.length) {
    throw new Error(`YSTB 节长度之和与文件尺寸不符（version=${version}）`);
  }

  const key = explicitKey ? Uint8Array.from(explicitKey) : deriveYstbKey(buf);
  /** 解密指定字节区间；空脚本无密钥时保持原字节，便于零改动往返逐字节一致。 */
  const decrypt = (start, len) =>
    key
      ? xorSection(buf.subarray(start, start + len), key)
      : Buffer.from(buf.subarray(start, start + len));

  const sCmd = decrypt(YBN.ystbHeaderSize, cmdLen);
  const sArg = decrypt(YBN.ystbHeaderSize + cmdLen, argLen);
  const sData = decrypt(YBN.ystbHeaderSize + cmdLen + argLen, dataLen);
  const sLine = decrypt(YBN.ystbHeaderSize + cmdLen + argLen + dataLen, lineLen);

  const commands = [];
  const params = [];
  let argIndex = 0;
  let curOff = 0; // 数据节顺序消费游标
  const validBoundaries = new Set([0]); // 数据节全部合法切片边界，供校验控制流跳转目标

  // 无参数空脚本且未显式提供密钥时无法反推 XOR 密钥，保持 cmd/line 原字节不展开指令。
  if (argLen > 0 || key !== null) {
    for (let i = 0; i < cmdCount; i++) {
      const op = sCmd[i * YBN.ystbCmdSize];
      const argCount = sCmd[i * YBN.ystbCmdSize + 1];
      const cmdDef = yscm.commands[op];
      const cmdName = cmdDef ? cmdDef.name : `OP_${op}`;
      const cmdParams = [];

      for (let j = 0; j < argCount; j++) {
        const pOff = argIndex * YBN.ystbArgSize;
        const argId = sArg.readUInt16LE(pOff);
        const type = sArg.readUInt16LE(pOff + 2);
        const len = sArg.readUInt32LE(pOff + 4);
        const off = sArg.readUInt32LE(pOff + 8);
        const argName = cmdDef?.args[argId]?.name ?? `ARG_${argId}`;

        let kind;
        let data = null;
        if (type !== 0) {
          if (off !== curOff) {
            throw new Error(
              `YSTB 数据偏移不连续：cmd#${i}(${cmdName}) arg#${j} off=${off} != ${curOff}`,
            );
          }
          kind = "data";
          data = sData.subarray(off, off + len);
          validBoundaries.add(curOff);
          curOff += len;
          validBoundaries.add(curOff);
        } else if (cmdName === "RETURNCODE") {
          kind = "returncode";
        } else if (
          YBN.jumpCommands.has(cmdName) ||
          (len === 0 && off !== curOff) ||
          (argId === 0 && (off !== curOff || (len > 0 && off + len > dataLen)))
        ) {
          // 除已知控制流指令外，同时按结构特征兜底识别同归档内相邻子版本混编导致的 opcode 漂移。
          kind = "jump";
        } else {
          if (off !== curOff) {
            throw new Error(
              `YSTB type=0 数据偏移异常：cmd#${i}(${cmdName}) arg#${j} off=${off} != ${curOff}`,
            );
          }
          kind = "data";
          data = sData.subarray(off, off + len);
          validBoundaries.add(curOff);
          curOff += len;
          validBoundaries.add(curOff);
        }

        const param = {
          paramIndex: argIndex,
          cmdIndex: i,
          argPos: j,
          op,
          cmdName,
          argId,
          argName,
          type,
          kind,
          len,
          off,
          data,
        };
        params.push(param);
        cmdParams.push(param);
        argIndex++;
      }
      commands.push({ cmdIndex: i, op, cmdName, argCount, params: cmdParams });
    }
  }

  if (argIndex * YBN.ystbArgSize !== argLen) {
    throw new Error(`YSTB 参数描述符未全部消费：${argIndex * YBN.ystbArgSize} != ${argLen}`);
  }
  if (curOff !== dataLen) {
    throw new Error(`YSTB 数据节未完全闭合：消费 ${curOff} != ${dataLen}`);
  }

  return {
    version,
    header: Buffer.from(buf.subarray(0, YBN.ystbHeaderSize)),
    key,
    cmdCount,
    sCmd,
    sArg,
    sData,
    sLine,
    commands,
    params,
    validBoundaries,
  };
}

/**
 * 扫描任意 `type !== 0` 表达式中的全部 TLV token，返回其中的 `M`（0x4D）字符串字面量列表。
 * 严格按 `[tag: u8][len: u16 LE][payload: len]` 步进，避免把变量/运算符中的 0x4D 误判为字面量。
 */
export function scanTlvLiterals(exprBuf) {
  const literals = [];
  let pos = 0;
  while (pos < exprBuf.length) {
    if (pos + YBN.tlvHeaderSize > exprBuf.length) {
      throw new Error(`TLV 表达式在偏移 ${pos} 处截断`);
    }
    const tag = exprBuf[pos];
    const tlen = exprBuf.readUInt16LE(pos + 1);
    if (pos + YBN.tlvHeaderSize + tlen > exprBuf.length) {
      throw new Error(`TLV token 越界：pos=${pos}, len=${tlen}, total=${exprBuf.length}`);
    }
    if (tag === YBN.tlvLiteralTag && tlen >= 2) {
      const first = exprBuf[pos + YBN.tlvHeaderSize];
      const last = exprBuf[pos + YBN.tlvHeaderSize + tlen - 1];
      const isDouble = first === YBN.doubleQuote && last === YBN.doubleQuote;
      const isSingle = first === YBN.singleQuote && last === YBN.singleQuote;
      if (isDouble || isSingle) {
        literals.push({
          offset: pos,
          tokenLen: YBN.tlvHeaderSize + tlen,
          quote: first,
          contentOffset: pos + YBN.tlvHeaderSize + 1,
          contentLen: tlen - 2,
          rawBytes: exprBuf.subarray(
            pos + YBN.tlvHeaderSize + 1,
            pos + YBN.tlvHeaderSize + tlen - 1,
          ),
        });
      }
    }
    pos += YBN.tlvHeaderSize + tlen;
  }
  return literals;
}

/**
 * 按偏移倒序原地替换单个表达式中的一或多个 `M` 字面量，保持前后变量与运算符字节零触碰。
 * replacements: Array<{ offset: number, bytes: Buffer }>
 */
export function replaceTlvLiterals(exprBuf, replacements) {
  const existing = new Map(scanTlvLiterals(exprBuf).map((lit) => [lit.offset, lit]));
  const seenOffsets = new Set();
  for (const rep of replacements) {
    if (seenOffsets.has(rep.offset)) {
      throw new Error(`TLV 替换清单包含重复偏移: ${rep.offset}`);
    }
    seenOffsets.add(rep.offset);
  }
  const sorted = [...replacements].sort((a, b) => b.offset - a.offset);
  let out = Buffer.from(exprBuf);
  for (const rep of sorted) {
    const lit = existing.get(rep.offset);
    if (!lit) {
      throw new Error(`目标偏移 ${rep.offset} 处不存在合法 M 字面量 token`);
    }
    // ASCII 引号（0x22 / 0x27）均小于 0x40，绝不会出现在合法 SJIS 双字节内，可直接按字节检测。
    if (rep.bytes.includes(lit.quote)) {
      throw new Error(`替换字节包含未转义的同种引号 0x${lit.quote.toString(16)}`);
    }
    const token = Buffer.alloc(YBN.tlvHeaderSize + rep.bytes.length + 2);
    token[0] = YBN.tlvLiteralTag;
    token.writeUInt16LE(rep.bytes.length + 2, 1);
    token[YBN.tlvHeaderSize] = lit.quote;
    rep.bytes.copy(token, YBN.tlvHeaderSize + 1);
    token[YBN.tlvHeaderSize + 1 + rep.bytes.length] = lit.quote;
    out = Buffer.concat([
      out.subarray(0, lit.offset),
      token,
      out.subarray(lit.offset + lit.tokenLen),
    ]);
  }
  return out;
}

/**
 * 全量重排数据节并同步重定向全部 `IF`/`ELSE`/`LOOP` 控制流 `+8` 数据节偏移，重建加密 YSTB。
 * patchMap: Map<paramIndex, Buffer>（仅允许修改 `kind === "data"` 的参数；未传入项原字节保留）。
 */
export function buildYstb(parsed, patchMap = new Map()) {
  for (const idx of patchMap.keys()) {
    const target = parsed.params[idx];
    if (!target || target.kind !== "data") {
      throw new Error(`patchMap 目标参数 #${idx} 不存在或非数据参数`);
    }
  }

  const sArg = Buffer.from(parsed.sArg);
  const oldToNewOff = new Map(); // 旧数据节偏移 -> 重排后的新数据节偏移
  const chunks = [];
  let newOff = 0;

  for (const param of parsed.params) {
    if (param.kind !== "data") continue;
    const pOff = param.paramIndex * YBN.ystbArgSize;
    const nextBytes = patchMap.get(param.paramIndex) ?? param.data;
    if (param.data.length > 0 && nextBytes.length === 0) {
      throw new Error(
        `禁止将非空槽位写为空串（cmd#${param.cmdIndex} ${param.cmdName} param#${param.paramIndex}），避免破坏跳转偏移锚点`,
      );
    }
    if (!oldToNewOff.has(param.off)) oldToNewOff.set(param.off, newOff); // 多个空串同偏移时保留首条新锚点
    sArg.writeUInt32LE(nextBytes.length, pOff + 4);
    sArg.writeUInt32LE(newOff, pOff + 8);
    chunks.push(nextBytes);
    newOff += nextBytes.length;
  }
  oldToNewOff.set(parsed.sData.length, newOff); // 兼容指向数据节末尾的控制流跳转

  for (const param of parsed.params) {
    if (param.kind !== "jump") continue;
    if (param.len === 0 && param.off === 0) continue; // 无条件空占位跳转不指向数据节
    const mapped = oldToNewOff.get(param.off);
    if (mapped === undefined) {
      throw new Error(
        `控制流跳转偏移无法重定位：cmd#${param.cmdIndex}(${param.cmdName}) oldOff=${param.off}`,
      );
    }
    sArg.writeUInt32LE(mapped, param.paramIndex * YBN.ystbArgSize + 8);
  }

  const sData = Buffer.concat(chunks);
  const header = Buffer.from(parsed.header);
  header.writeUInt32LE(sData.length, 20);

  const encrypt = (sec) => (parsed.key ? xorSection(sec, parsed.key) : sec);
  return Buffer.concat([
    header,
    encrypt(parsed.sCmd),
    encrypt(sArg),
    encrypt(sData),
    encrypt(parsed.sLine),
  ]);
}

// ---------------------------------------------------------------------------
// 5. 独立只读校验器（不复用写回中间态）
// ---------------------------------------------------------------------------

/** 独立校验 YPF 归档的目录闭合、文件名哈希、载荷校验、解压尺寸与恢复区完整性。 */
export function verifyYpf(buf) {
  const archive = readYpf(buf);
  let verifiedRecovery = 0;
  for (const e of archive.entries) {
    const actualNameHash = computeHash(archive.nameAlgo, e.rawNameBytes);
    if (actualNameHash !== e.nameHash) {
      throw new Error(`YPF 文件名哈希不匹配: ${e.name}`);
    }
    const raw = buf.subarray(e.offset, e.offset + e.packedSize);
    const actualDataHash = computeHash(archive.dataAlgo, raw);
    if (actualDataHash !== e.checksum) {
      throw new Error(`YPF 载荷校验不匹配: ${e.name}`);
    }
    readEntryData(archive, e);
    const trailingBytes = e.physicalEnd - (e.offset + e.packedSize);
    if (e.hasRecovery) {
      const expectedRec = buildRecoveryBlock(raw);
      const actualRec = buf.subarray(e.offset + e.packedSize, e.physicalEnd);
      if (!actualRec.equals(expectedRec)) {
        throw new Error(`YPF 恢复区校验失败: ${e.name}`);
      }
      verifiedRecovery++;
    } else if (
      trailingBytes >= 4 &&
      buf.readUInt32LE(e.offset + e.packedSize) === YPF.recBlockSize
    ) {
      // 仅对携带 1024B 恢复区头但尺寸不闭合的块报错，避免误伤大包中合法的非恢复区媒体间隙。
      throw new Error(
        `YPF 恢复区长度异常（疑似截断或损坏）: ${e.name}（trailing=${trailingBytes}）`,
      );
    }
  }
  return {
    version: archive.version,
    entryCount: archive.entries.length,
    nameAlgo: archive.nameAlgo,
    dataAlgo: archive.dataAlgo,
    verifiedRecovery,
  };
}

/**
 * 独立校验 YSTB 字节码：验证密钥、数据节闭合、全部控制流跳转偏移零过期/零越界；
 * 若提供 originalBuf 与 expectedPatchedIndices，额外断言 cmd/line 节与非目标参数零意外变动。
 */
export function verifyYstb(buf, yscm, originalBuf = null, expectedPatchedIndices = null) {
  const parsed = parseYstb(buf, yscm);
  let jumpCount = 0;
  for (const param of parsed.params) {
    if (param.kind !== "jump") continue;
    if (param.len === 0 && param.off === 0) continue;
    if (param.len > parsed.cmdCount) {
      throw new Error(
        `控制流目标指令越界：cmd#${param.cmdIndex}(${param.cmdName}) targetCmd=${param.len} > ${parsed.cmdCount}`,
      );
    }
    if (!parsed.validBoundaries.has(param.off)) {
      throw new Error(
        `控制流跳转偏移失效/越界：cmd#${param.cmdIndex}(${param.cmdName}) off=${param.off}`,
      );
    }
    jumpCount++;
  }

  if (originalBuf) {
    const orig = parseYstb(originalBuf, yscm);
    if (!parsed.sCmd.equals(orig.sCmd)) throw new Error("YSTB 指令节 cmd 发生意外变动");
    if (!parsed.sLine.equals(orig.sLine)) throw new Error("YSTB 行号节 line 发生意外变动");
    if (parsed.params.length !== orig.params.length) throw new Error("YSTB 参数总数变化");
    const expectedOffMap = new Map();
    for (let i = 0; i < parsed.params.length; i++) {
      const a = parsed.params[i];
      const b = orig.params[i];
      if (a.kind !== b.kind) throw new Error(`参数 #${i} 类别发生变化`);
      if (a.kind === "data" && !expectedOffMap.has(b.off)) {
        expectedOffMap.set(b.off, a.off);
      }
    }
    expectedOffMap.set(orig.sData.length, parsed.sData.length);
    for (let i = 0; i < parsed.params.length; i++) {
      const a = parsed.params[i];
      const b = orig.params[i];
      if (a.kind === "jump") {
        if (a.len !== b.len) {
          throw new Error(`控制流参数 #${i} 目标指令号发生意外变化：${b.len} -> ${a.len}`);
        }
        if (!(b.len === 0 && b.off === 0)) {
          const expectedOff = expectedOffMap.get(b.off);
          if (a.off !== expectedOff) {
            throw new Error(
              `控制流参数 #${i}（cmd#${a.cmdIndex} ${a.cmdName}）偏移过期：实际 ${a.off}，期望 ${expectedOff}`,
            );
          }
        }
      } else if (
        a.kind === "data" &&
        expectedPatchedIndices &&
        !expectedPatchedIndices.has(i) &&
        !a.data.equals(b.data)
      ) {
        throw new Error(`未声明修改的参数 #${i}（cmd#${a.cmdIndex} ${a.cmdName}）发生意外字节变动`);
      }
    }
  }

  return {
    version: parsed.version,
    cmdCount: parsed.cmdCount,
    paramCount: parsed.params.length,
    jumpCount,
    dataLength: parsed.sData.length,
  };
}
