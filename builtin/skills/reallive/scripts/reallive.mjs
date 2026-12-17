/**
 * RealLive 底层确定性编解码与独立只读校验原语（零外部依赖，可整文件随 `.generic` 打包自包含）。
 * 覆盖 RealLive v1.3～v1.6（`10002` / `110002`）的 `Seen.txt` 归档、场景加解密与字节码重定位、
 * `Gameexe.ini` 安全读写、SJIS 安全隧道编码与 TTF 垂直度量校准。
 */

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
  trailBackslash: 0x5c, // 避开 ASCII 反斜杠，防止脚本和 INI 转义误判
  trailDel: 0x7f, // SJIS 非法尾字节 DEL
  kanaMin: 0xa1, // CP932 单字节半角片假名下界
  kanaMax: 0xdf, // CP932 单字节半角片假名上界
  bmpMax: 0xffff, // UTF-16 单码元上限
});

const SEEN = Object.freeze({
  slotCount: 10000, // Seen.txt 固定索引槽数（SEEN0000～SEEN9999）
  indexBytes: 80000, // 索引表固定字节数（10000 × 8B）
  headerVersionV2: 464, // RealLive 编译器 2 型场景头标识（0x1D0）
  compilerV10002: 10002, // 仅标准 256B XOR 的主流版本
  compilerV110002: 110002, // 解压后 [256:513] 带 16B 二次 XOR 密钥的后期版本
  entryOffset: 52, // 100 项场景入口偏移表起点（#Z00～#Z99）
  entryCount: 100, // 场景入口点数量
  entryEnd: 452, // 入口偏移表终点（52 + 100 × 4）
  secondaryXorStart: 256, // v110002 二次 XOR 起始偏移
  secondaryXorEnd: 513, // v110002 二次 XOR 结束偏移（不含，共 257B）
  secondaryKeyLen: 16, // v110002 二次 XOR 密钥周期长度
  lzHeaderSize: 8, // 压缩流头部（4B compLen + 4B uncompLen）
  lzMaxMatch: 17, // 4-bit 匹配长度上限（15 + 2）
  lzMinMatch: 3, // 写回压缩最小匹配长度（避免短回溯无收益）
  lzMaxDist: 4095, // 12-bit 回溯距离上限
  endMarker: "ＳｅｅｎＥｎｄ", // 场景末尾哨兵文本
  namelessSentinel: "名無し", // 引擎内部无名占位符
});

// RealLive 标准 256 字节 XOR 掩码（来源：RealLive 引擎内置固定表）。
const XOR_MASK = Buffer.from(
  "8be55dc3a1e030440085c074095f5e33c05b8be55dc38b450c85c075148b55ec" +
    "83c220526a00e8f528010083c40889450c8b45e46a006a005053ff1534b14300" +
    "8b451085c074058b4dec89088a45f084c07578a1e03044008b7de88b750c85c0" +
    "75448b1dd0b0430085ff763781ff000004006a0076438b45f88d55fc52680000" +
    "04005650ff152cb143006a05ffd3a1e030440081ef0000040081c60000040085" +
    "c074c58b5df853e8f4fbffff8b450c83c4045f5e5b8be55dc38b55f88d4dfc51" +
    "575652ff152cb14300ebd88b45e883c020506a00e8472801008b7de88945f48b" +
    "f0a1e030440083c40885c075568b1dd0b0430085ff764981ff000004006a0076",
  "hex",
);

const BYTECODE = Object.freeze({
  quote: 0x22, // '"'
  hash: 0x23, // '#' 指令引导字节（后跟 7B 指令头）
  dollar: 0x24, // '$' 变量或整型字面量前缀
  lparen: 0x28, // '('
  rparen: 0x29, // ')'
  lbrace: 0x7b, // '{'
  rbrace: 0x7d, // '}'
  backslash: 0x5c, // '\'
  markerLine: 0x0a, // 行号标记（共 3B）
  markerEntry: 0x21, // 入口标记 '!'（共 3B）
  markerKidoku: 0x40, // 既读标记 '@'（共 3B）
  specialA: 0x61, // 特殊 2B 前缀 'a'（后跟低字节参数）
  cmdHeaderSize: 8, // '#' + type(1) + mod(1) + op(2) + argc(2) + overload(1)
  jumpModules: new Set([1, 5, 6]), // 携带场景内绝对字节偏移的跳转模块
  tableJumpOps: new Set([3, 4, 8, 9]), // goto_on/case 与 gosub_on/case
  caseJumpOps: new Set([4, 9]), // 每项前含条件括号的 goto_case/gosub_case
  condJumpOps: new Set([1, 2, 6, 7]), // 带条件括号的单目标跳转
});

const INI = Object.freeze({
  protectedPrefixes: ["#REGNAME", "#FOLDNAME", "#SEEN_", "#NAME.", "#LOCALNAME."], // 内部配置键前缀
});

const TTF = Object.freeze({
  sfntTrueType: 0x00010000, // TrueType SFNT 魔数
  sfntTrue: 0x74727565, // Apple 'true' 魔数
  sfntOpenType: 0x4f54544f, // OpenType 'OTTO' 魔数
  os2MinSize: 78, // 读取 usWinAscent/usWinDescent 所需最小 OS/2 表长度
  checksumMagic: 0xb1b0afba, // SFNT head.checkSumAdjustment 魔数
  winLangEnUs: 0x0409, // Windows en-US 名称记录语言 ID
  defaultFamilyName: "LGBaseFontRL", // 独立校准族名，防止与系统同名或旧档碰撞
  defaultAscentRatio: 0.86, // 对齐 MS Gothic 比例（0.859），压平过高 tmInternalLeading
  defaultDescentRatio: 0.14, // 对齐 MS Gothic 比例（0.141）
  defaultLineGap: 0, // 消除额外行距避免 RealLive 字格剃头
  colrTables: ["COLR", "CPAL"], // 可选剥离的彩色字形表
  nameIds: new Set([1, 2, 4, 6, 16]), // 仅解码核心名称记录
});

// ---------------------------------------------------------------------------
// 通用辅助
// ---------------------------------------------------------------------------

function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array)
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError(`${label} 必须为 Buffer 或 Uint8Array`);
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function bisectRight(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// 1. CP932 与 SJIS 安全隧道编解码
// ---------------------------------------------------------------------------

const DECODER_CP932 = new TextDecoder("shift_jis"); // 宽松 CP932 解码器（全模块复用）

let cachedCp932EncodeMap = null;
let cachedStaticTunnelSlots = null;

/** 懒构建标准 CP932 反向编码表：排除 PUA（0xF0..0xF9）确保原生字与静态隧道零碰撞。 */
function getCp932EncodeMap() {
  if (cachedCp932EncodeMap) return cachedCp932EncodeMap;
  const map = new Map();
  for (let b = 0x00; b <= 0x7f; b++) {
    map.set(String.fromCharCode(b), Uint8Array.of(b));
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
 * - 第一梯队使用 CP932 官方 EUDC 私有区 `0xF0..0xF7`（1,488 槽，与标准 CP932 日文零碰撞）；
 * - 留空 `0xF8..0xF9`（372 槽）专供代理 DLL 运行时动态输入（主角名框 `GetWindowTextA` 等）；
 * - 溢出后启用 `0xEB..0xEC`、`0xEF`、`0xFC4C..0xFCFC` 等未定义区，尾字节一律避开 `0x5C` 与 `0x7F`。
 */
function getStaticTunnelSlots() {
  if (cachedStaticTunnelSlots) return cachedStaticTunnelSlots;
  const usedPairs = new Set();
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
  for (let hi = 0xf0; hi <= 0xf7; hi++) pushLead(hi); // 第一梯队：EUDC 私有区（1488 槽）
  pushLead(0xeb); // 第二梯队：CP932 未定义高区
  pushLead(0xec);
  pushLead(0xef);
  pushLead(0xfc, 0x4c, SJIS.trailMax); // 第三梯队：IBM 扩展区尾部未定义区
  for (const hi of [0xed, 0xee, 0xfa, 0xfb]) pushLead(hi); // 兜底未占原生位
  cachedStaticTunnelSlots = slots;
  return slots;
}

/** 判断字节是否落在 CP932 / Shift-JIS 双字节首字节范围内。 */
export function isSjisLeadByte(b) {
  return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
}

/** 按 CP932 解码字节流为字符串。 */
export function decodeCp932(buf) {
  return DECODER_CP932.decode(toBuffer(buf, "decodeCp932 输入"));
}

/** 严格编码为 CP932；遇不可表示字符立即抛错，禁止静默替换为 `?`。 */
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
 * 创建 RealLive SJIS 隧道编解码器：
 * 原生 CP932 字符直出，其余 BMP 字符按需分配唯一静态隧道双字节码位；
 * 尾字节避开 `0x5C`/`0x7F`，同时兼容 `Seen.txt` 字节码与 `Gameexe.ini` 引号解析。
 */
export function createTunnelCodec(initialEntries = []) {
  const encodeMap = getCp932EncodeMap();
  const staticSlots = getStaticTunnelSlots();
  const charToCode = new Map();
  const codeToChar = new Map();
  let nextSlotIndex = 0;

  for (const entry of initialEntries) {
    const code = (entry.lead << 8) | entry.trail;
    const ch = String.fromCharCode(entry.codeUnit);
    charToCode.set(ch, code);
    codeToChar.set(code, ch);
  }

  function allocSlot(ch) {
    if (ch.codePointAt(0) > SJIS.bmpMax) {
      throw new Error(`SJIS 隧道仅支持 BMP 字符（UTF-16 单码元）: ${JSON.stringify(ch)}`);
    }
    while (nextSlotIndex < staticSlots.length) {
      const code = staticSlots[nextSlotIndex++];
      if (codeToChar.has(code)) continue;
      charToCode.set(ch, code);
      codeToChar.set(code, ch);
      return code;
    }
    throw new Error(`静态 SJIS 隧道槽位已耗尽（上限 ${staticSlots.length}）`);
  }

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

  function decode(input) {
    const buf = toBuffer(input, "tunnel.decode 输入");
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

  function entries() {
    const list = [];
    for (const [code, ch] of codeToChar.entries()) {
      list.push({ lead: code >> 8, trail: code & 0xff, codeUnit: ch.charCodeAt(0), char: ch });
    }
    list.sort((a, b) => ((a.lead << 8) | a.trail) - ((b.lead << 8) | b.trail));
    return list;
  }

  /** 导出可直接 `#include` 编进 32 位 `winmm.dll` 的静态隧道表头文件。 */
  function exportTunnelCHeader() {
    const list = entries();
    const lines = [
      "/* Auto-generated by reallive.mjs: static SJIS tunnel table */",
      "#pragma once",
      "#include <stdint.h>",
      "typedef struct { uint8_t lead; uint8_t trail; uint16_t u16; } RealLiveTunnelEntry;",
      `#define REALLIVE_STATIC_TUNNEL_COUNT ${list.length}`,
      `static const RealLiveTunnelEntry g_static_tunnel[${Math.max(1, list.length)}] = {`,
    ];
    if (list.length === 0) {
      lines.push("  { 0, 0, 0 },");
    } else {
      for (const e of list) {
        lines.push(
          `  { 0x${e.lead.toString(16).padStart(2, "0")}, 0x${e.trail.toString(16).padStart(2, "0")}, 0x${e.codeUnit.toString(16).padStart(4, "0")} },`,
        );
      }
    }
    lines.push("};");
    return `${lines.join("\n")}\n`;
  }

  return { encode, decode, entries, exportTunnelCHeader };
}

// ---------------------------------------------------------------------------
// 2. Seen.txt 归档读写与校验
// ---------------------------------------------------------------------------

/** 判断缓冲区是否为合法 RealLive `Seen.txt` 场景归档。 */
export function isSeenArchive(input) {
  const buf = toBuffer(input, "isSeenArchive 输入");
  if (buf.length < SEEN.indexBytes + 48) return false;
  let validScenes = 0;
  for (let id = 0; id < SEEN.slotCount; id++) {
    const offset = buf.readUInt32LE(id * 8);
    const size = buf.readUInt32LE(id * 8 + 4);
    if (offset === 0 && size === 0) continue;
    if (offset < SEEN.indexBytes || size < 48 || offset + size > buf.length) return false;
    const h0 = buf.readUInt32LE(offset);
    const h1 = buf.readUInt32LE(offset + 4);
    if (
      h0 !== SEEN.headerVersionV2 ||
      (h1 !== SEEN.compilerV10002 && h1 !== SEEN.compilerV110002)
    ) {
      return false;
    }
    validScenes += 1;
  }
  return validScenes > 0;
}

/** 读取 `Seen.txt` 索引表、全部非空场景原字节与索引外尾部附加数据。 */
export function readSeenArchive(input) {
  const buf = toBuffer(input, "readSeenArchive 输入");
  if (buf.length < SEEN.indexBytes) {
    throw new Error(`Seen.txt 长度不足索引表：${buf.length} < ${SEEN.indexBytes}`);
  }
  const entries = new Map();
  let maxEnd = SEEN.indexBytes;
  for (let id = 0; id < SEEN.slotCount; id++) {
    const offset = buf.readUInt32LE(id * 8);
    const size = buf.readUInt32LE(id * 8 + 4);
    if (offset === 0 && size === 0) continue;
    if (offset < SEEN.indexBytes || size === 0 || offset + size > buf.length) {
      throw new Error(
        `Seen.txt 槽位 ${id} 越界：offset=${offset}, size=${size}, total=${buf.length}`,
      );
    }
    entries.set(id, {
      id,
      offset,
      size,
      raw: buf.subarray(offset, offset + size),
    });
    if (offset + size > maxEnd) maxEnd = offset + size;
  }
  if (entries.size === 0) throw new Error("Seen.txt 不含任何有效场景");
  return {
    entries,
    tailOffset: maxEnd,
    tail: buf.subarray(maxEnd), // 实证 5/5 样本均存在索引外尾块，写回须原样保留
  };
}

/**
 * 写回 `Seen.txt` 归档：
 * - 按原场景偏移顺序紧密排列，未替换场景原样透传；
 * - 完整保留索引外尾块；无替换时严格逐字节往返。
 */
export function writeSeenArchive(archiveOrBuf, replacements = new Map()) {
  const archive = archiveOrBuf instanceof Uint8Array ? readSeenArchive(archiveOrBuf) : archiveOrBuf;
  const repMap =
    replacements instanceof Map
      ? replacements
      : new Map(Object.entries(replacements).map(([k, v]) => [Number(k), v]));

  for (const id of repMap.keys()) {
    if (!archive.entries.has(id)) {
      throw new Error(`writeSeenArchive 声明了不存在的场景编号：${id}`);
    }
  }

  const ordered = [...archive.entries.values()].sort((a, b) => a.offset - b.offset);
  const indexBuf = Buffer.alloc(SEEN.indexBytes);
  const chunks = [indexBuf];
  let cursor = SEEN.indexBytes;

  for (const item of ordered) {
    const data = repMap.has(item.id) ? toBuffer(repMap.get(item.id), `场景 ${item.id}`) : item.raw;
    indexBuf.writeUInt32LE(cursor, item.id * 8);
    indexBuf.writeUInt32LE(data.length, item.id * 8 + 4);
    chunks.push(data);
    cursor += data.length;
  }
  if (archive.tail.length > 0) chunks.push(archive.tail);
  return Buffer.concat(chunks);
}

/** 独立只读门禁：核对落盘 `Seen.txt` 索引表、尾块、声明变更场景与未声明场景零污染。 */
export function verifySeenArchive(outBuf, origBuf, options = {}) {
  const out = readSeenArchive(toBuffer(outBuf, "verifySeenArchive out"));
  const orig = readSeenArchive(toBuffer(origBuf, "verifySeenArchive orig"));
  const expected = new Set((options.expectedChangedIds ?? []).map(Number));

  if (out.entries.size !== orig.entries.size) {
    throw new Error(`Seen.txt 场景数变化：orig=${orig.entries.size}, out=${out.entries.size}`);
  }
  if (!out.tail.equals(orig.tail)) {
    throw new Error(
      `Seen.txt 索引外尾块发生意外变化：orig=${orig.tail.length}B, out=${out.tail.length}B`,
    );
  }

  const changedIds = [];
  for (const [id, origItem] of orig.entries) {
    const outItem = out.entries.get(id);
    if (!outItem) throw new Error(`Seen.txt 缺失场景 ${id}`);
    const same = outItem.raw.equals(origItem.raw);
    if (!same) {
      changedIds.push(id);
      if (!expected.has(id)) {
        throw new Error(`Seen.txt 场景 ${id} 发生未声明变更`);
      }
    }
  }
  return { sceneCount: out.entries.size, tailBytes: out.tail.length, changedIds };
}

// ---------------------------------------------------------------------------
// 3. 场景头解析、加解密与 LZ77 压缩
// ---------------------------------------------------------------------------

function applyXorMask(buf) {
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i] ^ XOR_MASK[i & 0xff];
  }
  return out;
}

function applySecondaryXor(buf, key) {
  if (!key) return buf;
  const k = toBuffer(key, "secondaryKey");
  if (k.length !== SEEN.secondaryKeyLen) {
    throw new Error(
      `v110002 二次 XOR 密钥长度必须为 ${SEEN.secondaryKeyLen} 字节，实际 ${k.length}`,
    );
  }
  const out = Buffer.from(buf);
  const end = Math.min(out.length, SEEN.secondaryXorEnd);
  for (let i = SEEN.secondaryXorStart; i < end; i++) {
    out[i] ^= k[(i - SEEN.secondaryXorStart) % SEEN.secondaryKeyLen];
  }
  return out;
}

/** 解析单个 `SEEN` 场景二进制头（编译器版本 `10002` / `110002`）。 */
export function parseSceneHeader(sceneInput) {
  const buf = toBuffer(sceneInput, "parseSceneHeader 输入");
  if (buf.length < SEEN.headerVersionV2) {
    throw new Error(`场景头过短：${buf.length} < ${SEEN.headerVersionV2}`);
  }
  const headerVersion = buf.readUInt32LE(0);
  const compilerVersion = buf.readUInt32LE(4);
  if (headerVersion !== SEEN.headerVersionV2) {
    throw new Error(`不支持的场景头版本：${headerVersion}（仅支持 ${SEEN.headerVersionV2}）`);
  }
  if (compilerVersion !== SEEN.compilerV10002 && compilerVersion !== SEEN.compilerV110002) {
    throw new Error(`不支持的编译器版本：${compilerVersion}`);
  }
  const kidokuOffset = buf.readUInt32LE(8);
  const kidokuCount = buf.readUInt32LE(12);
  const dramatisOffset = buf.readUInt32LE(20);
  const dramatisCount = buf.readUInt32LE(24);
  const bytecodeOffset = buf.readUInt32LE(32);
  const uncompressedSize = buf.readUInt32LE(36);
  const compressedSize = buf.readUInt32LE(40);
  if (bytecodeOffset < SEEN.headerVersionV2 || bytecodeOffset > buf.length) {
    throw new Error(`场景 bytecodeOffset 非法：${bytecodeOffset}（场景长 ${buf.length}）`);
  }
  const entryPoints = [];
  for (let p = SEEN.entryOffset; p < SEEN.entryEnd; p += 4) {
    entryPoints.push(buf.readUInt32LE(p));
  }
  return {
    headerVersion,
    compilerVersion,
    headerSize: bytecodeOffset,
    kidokuOffset,
    kidokuCount,
    dramatisOffset,
    dramatisCount,
    bytecodeOffset,
    uncompressedSize,
    compressedSize,
    entryPoints,
    rawHeader: buf.subarray(0, bytecodeOffset),
  };
}

/** 解密并解压单个场景，返回解析头与明文字节码；`v110002` 须传入 `secondaryKey`。 */
export function decompressScene(sceneInput, options = {}) {
  const buf = toBuffer(sceneInput, "decompressScene 输入");
  const header = parseSceneHeader(buf);
  const payload = applyXorMask(buf.subarray(header.bytecodeOffset));
  if (payload.length < SEEN.lzHeaderSize) {
    throw new Error(`场景压缩流过短：${payload.length}`);
  }
  const compLen = payload.readUInt32LE(0);
  const uncompLen = payload.readUInt32LE(4);
  if (
    compLen !== payload.length ||
    compLen !== header.compressedSize ||
    uncompLen !== header.uncompressedSize
  ) {
    throw new Error(
      `场景长度字段不一致：hdr=(${header.compressedSize},${header.uncompressedSize}), stream=(${compLen},${uncompLen}), actual=${payload.length}`,
    );
  }

  const out = Buffer.allocUnsafe(uncompLen);
  let src = SEEN.lzHeaderSize;
  let dst = 0;
  while (dst < uncompLen) {
    if (src >= payload.length) throw new Error("RealLive LZ77 解压提前到达流尾");
    const flags = payload[src++];
    for (let bit = 0; bit < 8 && dst < uncompLen; bit++) {
      if ((flags >>> bit) & 1) {
        if (src >= payload.length) throw new Error("RealLive LZ77 字面量越界");
        out[dst++] = payload[src++];
      } else {
        if (src + 1 >= payload.length) throw new Error("RealLive LZ77 回溯令牌越界");
        const token = payload.readUInt16LE(src);
        src += 2;
        const dist = token >>> 4;
        const count = (token & 0x0f) + 2;
        if (dist === 0 || dist > dst) {
          throw new Error(`RealLive LZ77 回溯距离越界：dist=${dist}, dst=${dst}`);
        }
        for (let k = 0; k < count && dst < uncompLen; k++) {
          out[dst] = out[dst - dist];
          dst += 1;
        }
      }
    }
  }

  const bytecode =
    header.compilerVersion === SEEN.compilerV110002 && options.secondaryKey
      ? applySecondaryXor(out, options.secondaryKey)
      : out;
  return { header, bytecode };
}

/** 轻量 RealLive LZ77 压缩（默认启用哈希表匹配；`compress: false` 输出无压缩全字面量流）。 */
function encodeLz77(src, compress = true) {
  const chunks = [];
  let pos = 0;
  if (!compress) {
    while (pos < src.length) {
      const end = Math.min(pos + 8, src.length);
      chunks.push(Buffer.of(0xff), src.subarray(pos, end));
      pos = end;
    }
    return Buffer.concat(chunks);
  }

  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(src.length).fill(-1);
  const hash3 = (i) => ((src[i] << 8) ^ (src[i + 1] << 4) ^ src[i + 2]) & 0xffff;
  const insert = (i) => {
    if (i + 2 >= src.length) return;
    const h = hash3(i);
    prev[i] = head[h];
    head[h] = i;
  };

  const out = [];
  while (pos < src.length) {
    const flagPos = out.length;
    out.push(0);
    let flags = 0;
    for (let bit = 0; bit < 8 && pos < src.length; bit++) {
      let bestLen = 0;
      let bestDist = 0;
      if (pos + SEEN.lzMinMatch <= src.length) {
        const h = hash3(pos);
        let cand = head[h];
        let steps = 0;
        while (cand >= 0 && pos - cand <= SEEN.lzMaxDist && steps++ < 32) {
          let len = 0;
          const maxL = Math.min(SEEN.lzMaxMatch, src.length - pos);
          while (len < maxL && src[cand + len] === src[pos + len]) len++;
          if (len >= SEEN.lzMinMatch && len > bestLen) {
            bestLen = len;
            bestDist = pos - cand;
            if (bestLen === SEEN.lzMaxMatch) break;
          }
          cand = prev[cand];
        }
      }
      if (bestLen >= SEEN.lzMinMatch) {
        const token = (bestDist << 4) | (bestLen - 2);
        out.push(token & 0xff, (token >>> 8) & 0xff);
        for (let k = 0; k < bestLen; k++) insert(pos + k);
        pos += bestLen;
      } else {
        flags |= 1 << bit;
        out.push(src[pos]);
        insert(pos);
        pos += 1;
      }
    }
    out[flagPos] = flags;
  }
  return Buffer.from(out);
}

/** 压缩并加密单个场景，同步更新头部 `uncompressedSize`（偏移 36）与 `compressedSize`（偏移 40）。 */
export function compressScene(headerInput, bytecodeInput, options = {}) {
  const headerBuf = Buffer.from(toBuffer(headerInput, "compressScene header"));
  const header = parseSceneHeader(headerBuf);
  const rawBytecode = toBuffer(bytecodeInput, "compressScene bytecode");
  if (header.compilerVersion === SEEN.compilerV110002 && !options.secondaryKey) {
    throw new Error("v110002 场景写回必须提供 16 字节 secondaryKey");
  }
  const encoded =
    header.compilerVersion === SEEN.compilerV110002
      ? applySecondaryXor(rawBytecode, options.secondaryKey)
      : rawBytecode;
  const body = encodeLz77(encoded, options.compress ?? true);
  const stream = Buffer.allocUnsafe(SEEN.lzHeaderSize + body.length);
  stream.writeUInt32LE(stream.length, 0);
  stream.writeUInt32LE(encoded.length, 4);
  body.copy(stream, SEEN.lzHeaderSize);
  const encrypted = applyXorMask(stream);

  headerBuf.writeUInt32LE(encoded.length, 36);
  headerBuf.writeUInt32LE(encrypted.length, 40);
  return Buffer.concat([headerBuf, encrypted]);
}

/**
 * 对 `v110002` 场景集合跨场景统计 `[256:513]` 区间最频繁的 16B 周期字节（字节码高频 `0x00`），
 * 推断候选 16 字节二次 XOR 密钥并用字节码扫描校验合法性。
 */
export function detectSecondaryKey(sceneBuffers) {
  const samples = [];
  for (const raw of sceneBuffers) {
    const { header, bytecode } = decompressScene(raw);
    if (header.compilerVersion !== SEEN.compilerV110002) continue;
    if (bytecode.length >= SEEN.secondaryXorEnd) samples.push({ raw, bytecode });
  }
  if (samples.length === 0) return null;

  const key = Buffer.alloc(SEEN.secondaryKeyLen);
  for (let lane = 0; lane < SEEN.secondaryKeyLen; lane++) {
    const freq = new Uint32Array(256);
    for (const { bytecode } of samples) {
      for (
        let i = SEEN.secondaryXorStart + lane;
        i < SEEN.secondaryXorEnd;
        i += SEEN.secondaryKeyLen
      ) {
        freq[bytecode[i]] += 1;
      }
    }
    let bestByte = 0;
    let bestCount = -1;
    for (let b = 0; b < 256; b++) {
      if (freq[b] > bestCount) {
        bestCount = freq[b];
        bestByte = b;
      }
    }
    key[lane] = bestByte;
  }

  let verifiedScenes = 0;
  for (const { raw } of samples) {
    const { bytecode } = decompressScene(raw, { secondaryKey: key });
    try {
      scanSceneBytecode(bytecode);
      verifiedScenes += 1;
    } catch {
      // 统计推断未通过该场景跳转边界校验时如实计数，不静默宣称完全验证
    }
  }
  return {
    key,
    keyHex: key.toString("hex"),
    sampleCount: samples.length,
    verifiedScenes,
  };
}

// ---------------------------------------------------------------------------
// 4. 字节码词法扫描、偏移重定位与只读校验
// ---------------------------------------------------------------------------

function classifyTokenKind(cmd, depth, inSelect) {
  if (depth === 0) return inSelect ? "choice" : "dialogue";
  if (!cmd) return "other";
  const [type, mod, op] = cmd;
  if (type === 1 && mod === 4 && op === 0) return "title";
  if (type === 1 && mod === 4 && op === 1313) return "inputPrompt";
  if (type === 0 && mod === 3 && op === 120) return "ruby";
  if (type === 0 && mod === 1 && op === 16) return "gosubArg";
  if (type === 1 && mod === 10 && op === 0) return "strAssign";
  return "other";
}

/**
 * 扫描单个解压后的场景字节码，提取所有文本 token、跳转偏移槽位、成对 Ruby 指令区间与合法指令边界。
 * 严格规避 `goto(0,1,0)` / `gosub(0,1,5)` 无参数列表时的 `0x28` 首字节误判，
 * 精确识别 `select(0,2,*)` `{ ... }` 选项块，并将场景尾 `ＳｅｅｎＥｎｄ` 与流末尾纳入合法边界。
 */
export function scanSceneBytecode(bytecodeInput, options = {}) {
  const buf = toBuffer(bytecodeInput, "scanSceneBytecode 输入");
  const decodeText = options.decode ?? decodeCp932;
  const tokens = [];
  const jumps = [];
  const rubyCommands = [];
  const bounds = new Set([buf.length]);

  const stepAtom = (i) => {
    const c = buf[i];
    if (c === BYTECODE.dollar) return i + (buf[i + 1] === 0xff ? 6 : 2);
    if (c === BYTECODE.markerLine || c === BYTECODE.markerEntry || c === BYTECODE.markerKidoku) {
      return i + 3;
    }
    if (
      c === BYTECODE.backslash ||
      (c === BYTECODE.specialA && i + 1 < buf.length && buf[i + 1] < 0x20)
    ) {
      return i + 2;
    }
    if (isSjisLeadByte(c) && i + 1 < buf.length) return i + 2;
    return i + 1;
  };

  const skipQuoted = (start) => {
    let i = start + 1;
    while (i < buf.length && buf[i] !== BYTECODE.quote) {
      if (buf[i] === BYTECODE.backslash || isSjisLeadByte(buf[i])) i += 2;
      else i += 1;
    }
    if (i >= buf.length) throw new Error(`字节码双引号未闭合：offset=${start}`);
    return i + 1;
  };

  /** 递归扫描括号参数组，同时捕获括号内可译字符串（标题、注音、输入提示等）。 */
  const scanParenGroup = (start, cmd, depth) => {
    if (buf[start] !== BYTECODE.lparen) {
      throw new Error(`期望 '('：offset=${start}, actual=0x${(buf[start] ?? 0).toString(16)}`);
    }
    let i = start + 1;
    while (i < buf.length && buf[i] !== BYTECODE.rparen) {
      const c = buf[i];
      if (c === BYTECODE.lparen) {
        i = scanParenGroup(i, cmd, depth + 1);
      } else if (c === BYTECODE.quote) {
        const end = skipQuoted(i);
        pushToken(i, end, true, cmd, depth, false);
        i = end;
      } else if (isSjisLeadByte(c)) {
        const tokStart = i;
        while (i < buf.length && isSjisLeadByte(buf[i]) && i + 1 < buf.length) i += 2;
        pushToken(tokStart, i, false, cmd, depth, false);
      } else {
        i = stepAtom(i);
      }
    }
    if (i >= buf.length) throw new Error(`字节码括号未闭合：offset=${start}`);
    return i + 1;
  };

  const pushToken = (start, end, quoted, cmd, depth, inSelect) => {
    const inner = quoted ? buf.subarray(start + 1, end - 1) : buf.subarray(start, end);
    const text = decodeText(inner);
    const kind = classifyTokenKind(cmd, depth, inSelect);
    const isSentinel = text === SEEN.endMarker || text === SEEN.namelessSentinel;
    const item = {
      start,
      end,
      raw: buf.subarray(start, end),
      text,
      quoted,
      cmd,
      depth,
      kind,
      isSentinel,
    };
    // 对白前缀 `【nameKey】` 自动拆出键与正文坐标（保持原键不变）。
    if (kind === "dialogue" && !quoted && text.startsWith("【")) {
      const closeIdx = text.indexOf("】");
      if (closeIdx > 1) {
        const prefixStr = text.slice(0, closeIdx + 1);
        const prefixBytes = encodeCp932SafeLength(inner, prefixStr);
        if (prefixBytes > 0) {
          item.nameKey = text.slice(1, closeIdx);
          item.bodyStart = start + prefixBytes;
          item.bodyText = text.slice(closeIdx + 1);
        }
      }
    }
    tokens.push(item);
  };

  let i = 0;
  let activeCmd = null;
  let inSelectBlock = false;
  while (i < buf.length) {
    bounds.add(i);
    const c = buf[i];
    if (c === BYTECODE.hash) {
      if (i + BYTECODE.cmdHeaderSize > buf.length) {
        throw new Error(`字节码指令头截断：offset=${i}`);
      }
      const cmdStart = i;
      const type = buf[i + 1];
      const mod = buf[i + 2];
      const op = buf.readUInt16LE(i + 3);
      const argc = buf.readUInt16LE(i + 5);
      const overload = buf[i + 7];
      activeCmd = [type, mod, op];
      i += BYTECODE.cmdHeaderSize;

      const isJump =
        type === 0 && BYTECODE.jumpModules.has(mod) && (op < 10 || (op === 16 && mod !== 5));
      if (isJump) {
        if (BYTECODE.tableJumpOps.has(op)) {
          // goto_on / goto_case / gosub_on / gosub_case：先表达式，再 `{ ... }` 跳转表。
          while (i < buf.length && buf[i] !== BYTECODE.lbrace) {
            i = buf[i] === BYTECODE.lparen ? scanParenGroup(i, activeCmd, 1) : stepAtom(i);
          }
          if (buf[i] !== BYTECODE.lbrace) throw new Error(`跳转表缺少 '{'：offset=${i}`);
          i += 1;
          for (let k = 0; k < argc; k++) {
            if (BYTECODE.caseJumpOps.has(op)) {
              i = scanParenGroup(i, activeCmd, 1);
            }
            jumps.push(i);
            i += 4;
          }
          if (buf[i] !== BYTECODE.rbrace) throw new Error(`跳转表缺少 '}'：offset=${i}`);
          i += 1;
        } else {
          // 显式区分有/无条件括号，杜绝把 goto(0,1,0)/gosub(0,1,5) 目标首字节 0x28 误判为 '('。
          const hasCondParen =
            (BYTECODE.condJumpOps.has(op) && !(op === 1 && (mod === 5 || mod === 6))) ||
            (mod === 6 && op === 0) ||
            (op === 16 && buf[i] === BYTECODE.lparen);
          if (hasCondParen) i = scanParenGroup(i, activeCmd, 1);
          jumps.push(i);
          i += 4;
        }
      } else {
        if (i < buf.length && buf[i] === BYTECODE.lparen) {
          i = scanParenGroup(i, activeCmd, 1);
        }
        // 记录成对 Ruby 注音指令：argc=0,overload=1 为开启标记，argc=1,overload=0 为关闭并附读音。
        if (type === 0 && mod === 3 && op === 120) {
          rubyCommands.push({
            start: cmdStart,
            end: i,
            role: argc === 0 && overload === 1 ? "begin" : "end",
          });
        }
        // select(0,2,*) 紧跟 `{` 进入分支选项文本块，直到匹配的 `}`。
        if (type === 0 && mod === 2 && i < buf.length && buf[i] === BYTECODE.lbrace) {
          inSelectBlock = true;
          i += 1;
        }
      }
      continue;
    }
    if (c === BYTECODE.rbrace && inSelectBlock) {
      inSelectBlock = false;
      i += 1;
      continue;
    }
    if (c === BYTECODE.quote) {
      const end = skipQuoted(i);
      pushToken(i, end, true, activeCmd, 0, inSelectBlock);
      i = end;
      continue;
    }
    if (isSjisLeadByte(c)) {
      const tokStart = i;
      while (i < buf.length && isSjisLeadByte(buf[i]) && i + 1 < buf.length) i += 2;
      pushToken(tokStart, i, false, activeCmd, 0, inSelectBlock);
      continue;
    }
    if (c === BYTECODE.lparen) {
      i = scanParenGroup(i, activeCmd, 1);
      continue;
    }
    i = stepAtom(i);
  }

  for (const jOff of jumps) {
    const target = buf.readUInt32LE(jOff);
    if (!bounds.has(target)) {
      throw new Error(`字节码跳转目标未落于指令边界：ref=${jOff}, target=${target}`);
    }
  }
  const endMarker = tokens.find((t) => t.text === SEEN.endMarker);
  return {
    tokens,
    jumps,
    rubyCommands,
    bounds,
    endMarkerOffset: endMarker ? endMarker.start : null,
  };
}

/** 计算原字节段中 `【...】` 前缀的精确字节长度（避免依赖全表重编码）。 */
function encodeCp932SafeLength(inner, prefixStr) {
  let bytes = 0;
  let chars = 0;
  while (bytes < inner.length && chars < prefixStr.length) {
    if (isSjisLeadByte(inner[bytes]) && bytes + 1 < inner.length) bytes += 2;
    else bytes += 1;
    chars += 1;
  }
  return chars === prefixStr.length ? bytes : -1;
}

/**
 * 格式化写回字节码的带引号正文（可选附带保持在引号外的 `【nameKey】` 原键）：
 * 按 SJIS 双字节步进校验边界完整性，放行原生 CP932 合法双字节（含 `0x5C` 尾字节如「能/表/十/―」），
 * 仅拦截截断双字节、非法尾字节及单字节裸 `"`、`\`、`\r`、`\n`。
 */
export function formatDialogueBytes(bodyBytesInput, nameKey = "") {
  const body = toBuffer(bodyBytesInput, "formatDialogueBytes bodyBytes");
  if (body.length === 0) throw new Error("formatDialogueBytes 正文字节不能为空");
  for (let i = 0; i < body.length;) {
    const b = body[i];
    if (isSjisLeadByte(b)) {
      if (i + 1 >= body.length) {
        throw new Error(`正文字节末尾存在截断 SJIS 首字节 0x${b.toString(16)}`);
      }
      const lo = body[i + 1];
      if (lo < SJIS.trailMin || lo > SJIS.trailMax || lo === SJIS.trailDel) {
        throw new Error(`正文字节存在非法 SJIS 尾字节 0x${lo.toString(16)}：offset=${i}`);
      }
      i += 2;
    } else {
      if (b === BYTECODE.quote || b === BYTECODE.backslash || b === 0x0d || b === 0x0a) {
        throw new Error(`正文字节含未转义单字节控制/引号 0x${b.toString(16)}：offset=${i}`);
      }
      i += 1;
    }
  }
  const quoted = Buffer.concat([Buffer.of(BYTECODE.quote), body, Buffer.of(BYTECODE.quote)]);
  if (!nameKey) return quoted;
  const keyPrefix = encodeCp932(`【${nameKey}】`);
  return Buffer.concat([keyPrefix, quoted]);
}

/**
 * 按字节区间修改单个场景并完整重定位全部指令内跳转偏移与头部 100 项入口表（52..452）。
 * 修改完成后自动重解压并二次扫描字节码，确保控制流 100% 合法。
 */
export function patchSceneBytecode(sceneInput, edits, options = {}) {
  const origScene = toBuffer(sceneInput, "patchSceneBytecode 输入");
  if (!edits || edits.length === 0) return Buffer.from(origScene);

  const { header, bytecode } = decompressScene(origScene, options);
  const { jumps } = scanSceneBytecode(bytecode, options);

  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let prevEnd = 0;
  for (const e of sorted) {
    if (e.start < prevEnd || e.end < e.start || e.end > bytecode.length) {
      throw new Error(`场景替换区间非法或重叠：[${e.start}, ${e.end})（前段止于 ${prevEnd}）`);
    }
    prevEnd = e.end;
  }

  // 断言替换区间内部不吞掉任何跳转落点或入口点（允许落在区间起点 start）。
  const protectedTargets = new Set(header.entryPoints);
  for (const jOff of jumps) protectedTargets.add(bytecode.readUInt32LE(jOff));
  for (const target of protectedTargets) {
    for (const e of sorted) {
      if (target > e.start && target < e.end) {
        throw new Error(`替换区间 [${e.start}, ${e.end}) 内部存在活动跳转/入口目标 ${target}`);
      }
    }
  }

  const ends = [];
  const deltas = [0];
  const parts = [];
  let cursor = 0;
  for (const e of sorted) {
    const rep = toBuffer(e.bytes, `edit[${e.start}:${e.end}]`);
    parts.push(bytecode.subarray(cursor, e.start), rep);
    ends.push(e.end);
    deltas.push(deltas[deltas.length - 1] + rep.length - (e.end - e.start));
    cursor = e.end;
  }
  parts.push(bytecode.subarray(cursor));
  const nextBytecode = Buffer.concat(parts);
  const mapPos = (p) => p + deltas[bisectRight(ends, p)];

  for (const jOff of jumps) {
    const oldTarget = bytecode.readUInt32LE(jOff);
    nextBytecode.writeUInt32LE(mapPos(oldTarget), mapPos(jOff));
  }

  const nextHeader = Buffer.from(header.rawHeader);
  for (let p = SEEN.entryOffset; p < SEEN.entryEnd; p += 4) {
    const oldEntry = header.rawHeader.readUInt32LE(p);
    if (oldEntry > bytecode.length) {
      throw new Error(`场景入口偏移越界：hdr[${p}]=${oldEntry} > ${bytecode.length}`);
    }
    nextHeader.writeUInt32LE(mapPos(oldEntry), p);
  }

  const outScene = compressScene(nextHeader, nextBytecode, options);
  // 闭环回读校验：二次解压并扫描确认控制流和跳转偏移全部有效。
  const roundtrip = decompressScene(outScene, options);
  if (!roundtrip.bytecode.equals(nextBytecode)) {
    throw new Error("patchSceneBytecode 压缩回读字节码不一致");
  }
  const reScan = scanSceneBytecode(roundtrip.bytecode, options);
  const expectedJumps = jumps.map(mapPos);
  if (reScan.jumps.length !== expectedJumps.length) {
    throw new Error(
      `重定位后跳转数变化：before=${expectedJumps.length}, after=${reScan.jumps.length}`,
    );
  }
  for (let k = 0; k < expectedJumps.length; k++) {
    if (reScan.jumps[k] !== expectedJumps[k]) {
      throw new Error(
        `重定位后第 ${k} 处跳转位置偏移：expect=${expectedJumps[k]}, actual=${reScan.jumps[k]}`,
      );
    }
  }
  for (const entry of roundtrip.header.entryPoints) {
    if (!reScan.bounds.has(entry)) {
      throw new Error(`重定位后场景入口 ${entry} 未落于指令边界`);
    }
  }
  return outScene;
}

/** 独立只读门禁：核对落盘场景头、控制流拓扑、入口表、全部跳转重定位及预期替换字节。 */
export function verifySceneBytecode(outSceneInput, origSceneInput, options = {}) {
  const orig = decompressScene(origSceneInput, options);
  const out = decompressScene(outSceneInput, options);
  if (out.header.compilerVersion !== orig.header.compilerVersion) {
    throw new Error(
      `场景编译器版本变化：orig=${orig.header.compilerVersion}, out=${out.header.compilerVersion}`,
    );
  }
  if (out.header.rawHeader.length !== orig.header.rawHeader.length) {
    throw new Error(
      `场景头长度变化：orig=${orig.header.rawHeader.length}, out=${out.header.rawHeader.length}`,
    );
  }
  // 校验头部除长度字段（36..44）与 100 项入口表（52..452）之外的全部区域零污染。
  if (
    !out.header.rawHeader.subarray(0, 36).equals(orig.header.rawHeader.subarray(0, 36)) ||
    !out.header.rawHeader
      .subarray(44, SEEN.entryOffset)
      .equals(orig.header.rawHeader.subarray(44, SEEN.entryOffset)) ||
    !out.header.rawHeader
      .subarray(SEEN.entryEnd)
      .equals(orig.header.rawHeader.subarray(SEEN.entryEnd))
  ) {
    throw new Error("场景头非长度/非入口区域发生意外改动");
  }
  const origScan = scanSceneBytecode(orig.bytecode, options);
  const outScan = scanSceneBytecode(out.bytecode, options);
  if (outScan.jumps.length !== origScan.jumps.length) {
    throw new Error(`场景跳转数量变化：orig=${origScan.jumps.length}, out=${outScan.jumps.length}`);
  }
  for (const entry of out.header.entryPoints) {
    if (!outScan.bounds.has(entry)) {
      throw new Error(`场景入口偏移 ${entry} 未落于合法指令边界`);
    }
  }
  const edits = options.expectedEdits ?? [];
  if (edits.length === 0) {
    if (!out.bytecode.equals(orig.bytecode)) {
      throw new Error("未声明改动但场景明文字节码发生变化");
    }
  } else {
    const sorted = [...edits].sort((a, b) => a.start - b.start);
    const ends = [];
    const deltas = [0];
    for (const e of sorted) {
      const rep = toBuffer(e.bytes, `expectedEdit[${e.start}:${e.end}]`);
      ends.push(e.end);
      deltas.push(deltas[deltas.length - 1] + rep.length - (e.end - e.start));
    }
    const mapPos = (p) => p + deltas[bisectRight(ends, p)];

    // 校验全部 100 个场景入口点重定位精确匹配。
    for (let idx = 0; idx < SEEN.entryCount; idx++) {
      const expectEntry = mapPos(orig.header.entryPoints[idx]);
      if (out.header.entryPoints[idx] !== expectEntry) {
        throw new Error(
          `场景入口 #Z${String(idx).padStart(2, "0")} 偏移不符：expect=${expectEntry}, actual=${out.header.entryPoints[idx]}`,
        );
      }
    }

    // 构造预期字节流（原字节 + 声明替换 + 全部跳转偏移重定位），与落盘输出逐字节比对。
    const parts = [];
    let origCur = 0;
    for (const e of sorted) {
      parts.push(
        orig.bytecode.subarray(origCur, e.start),
        toBuffer(e.bytes, `expectedEdit[${e.start}:${e.end}]`),
      );
      origCur = e.end;
    }
    parts.push(orig.bytecode.subarray(origCur));
    const expectedBytecode = Buffer.concat(parts);
    for (const jOff of origScan.jumps) {
      expectedBytecode.writeUInt32LE(mapPos(orig.bytecode.readUInt32LE(jOff)), mapPos(jOff));
    }
    if (!out.bytecode.equals(expectedBytecode)) {
      let diffPos = 0;
      const minLen = Math.min(out.bytecode.length, expectedBytecode.length);
      while (diffPos < minLen && out.bytecode[diffPos] === expectedBytecode[diffPos]) diffPos++;
      throw new Error(
        `落盘场景字节码与预期不符（首处差异偏移 ${diffPos}，out=${out.bytecode.length}B, expect=${expectedBytecode.length}B）`,
      );
    }
  }
  return {
    compilerVersion: out.header.compilerVersion,
    jumpCount: outScan.jumps.length,
    tokenCount: outScan.tokens.length,
    bytecodeSize: out.bytecode.length,
  };
}

// ---------------------------------------------------------------------------
// 5. Gameexe.ini 安全解析与写回
// ---------------------------------------------------------------------------

/** 按行切分原始字节并保留每行原始换行符（CRLF/LF），保证零改动逐字节往返。 */
function splitRawLines(buf) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      lines.push({ start, end: i + 1, raw: buf.subarray(start, i + 1) });
      start = i + 1;
    }
  }
  if (start < buf.length) {
    lines.push({ start, end: buf.length, raw: buf.subarray(start) });
  }
  return lines;
}

/** 按 SJIS 双字节规则扫描单行内的双引号字面量区间（跳过双字节尾字节）。 */
function scanIniQuotes(lineBuf) {
  const quotes = [];
  let i = 0;
  while (i < lineBuf.length) {
    const b = lineBuf[i];
    if (b === 0x3b) break; // ';' 行内注释（引号外）
    if (isSjisLeadByte(b) && i + 1 < lineBuf.length) {
      i += 2;
      continue;
    }
    if (b === BYTECODE.quote) {
      const open = i;
      i += 1;
      while (i < lineBuf.length && lineBuf[i] !== BYTECODE.quote) {
        if (isSjisLeadByte(lineBuf[i]) && i + 1 < lineBuf.length) i += 2;
        else i += 1;
      }
      if (i >= lineBuf.length) {
        throw new Error(`Gameexe.ini 引号未闭合：${decodeCp932(lineBuf).trim()}`);
      }
      quotes.push({ start: open + 1, end: i, raw: lineBuf.subarray(open + 1, i) });
      i += 1;
      continue;
    }
    i += 1;
  }
  return quotes;
}

/** 解析 `Gameexe.ini`，提取键名、引号字面量、`#NAMAE` 映射表与窗口字号设置。 */
export function parseGameexeIni(bufInput, options = {}) {
  const buf = toBuffer(bufInput, "parseGameexeIni 输入");
  const decodeText = options.decode ?? decodeCp932;
  const rawLines = splitRawLines(buf);
  const items = [];
  const namae = new Map();
  const windows = [];

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const raw = rawLines[lineIdx].raw;
    const text = decodeText(raw);
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("#")) continue;
    const keyMatch = trimmed.match(/^(#[A-Za-z0-9_.]+)/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const keyUpper = key.toUpperCase();
    const quotes = scanIniQuotes(raw);
    const isProtected = INI.protectedPrefixes.some((p) => keyUpper.startsWith(p));

    if (keyUpper === "#NAMAE" && quotes.length >= 2) {
      const nameKey = decodeCp932(quotes[0].raw);
      const display = decodeText(quotes[1].raw);
      namae.set(nameKey, { lineIndex: lineIdx, quoteIndex: 1, key: nameKey, display });
    }
    if (/^#WINDOW\.\d+\.MOJI_CNT$/i.test(keyUpper)) {
      windows.push({ lineIndex: lineIdx, key, value: trimmed.split("=")[1]?.trim() ?? "" });
    }
    items.push({
      lineIndex: lineIdx,
      key,
      isProtected,
      quotes: quotes.map((q, idx) => ({
        quoteIndex: idx,
        start: q.start,
        end: q.end,
        raw: q.raw,
        text: decodeText(q.raw),
      })),
    });
  }
  return { rawLines, items, namae, windows };
}

/** 校验待写入 `Gameexe.ini` 双引号槽位的字节安全合法（放行原生 CP932 合法双字节含 0x5C 尾字节）。 */
function assertSafeIniValueBytes(bytes, label) {
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    if (isSjisLeadByte(b)) {
      if (i + 1 >= bytes.length) {
        throw new Error(`${label} 末尾存在截断 SJIS 首字节 0x${b.toString(16)}`);
      }
      const lo = bytes[i + 1];
      if (lo < SJIS.trailMin || lo > SJIS.trailMax || lo === SJIS.trailDel) {
        throw new Error(`${label} 存在非法 SJIS 尾字节 0x${lo.toString(16)}`);
      }
      i += 2;
    } else {
      if (b === BYTECODE.quote || b === 0x0d || b === 0x0a) {
        throw new Error(`${label} 包含非法引号或换行字节 0x${b.toString(16)}`);
      }
      i += 1;
    }
  }
}

/**
 * 安全改写 `Gameexe.ini`：
 * - `edits`: `Array<{ lineIndex, quoteIndex, bytes }>`，仅替换目标双引号内部字节，保留 `#NAMAE` 键与第 3 段语音元组；
 * - `appendNamae`: 可选追加未注册 `#NAMAE` 条目 `Array<{ key, displayBytes, params?: "(1, 000, -1)" }>`。
 */
export function patchGameexeIni(bufInput, edits = [], options = {}) {
  const buf = toBuffer(bufInput, "patchGameexeIni 输入");
  const parsed = parseGameexeIni(buf);
  const byLine = new Map();
  for (const e of edits) {
    if (!byLine.has(e.lineIndex)) byLine.set(e.lineIndex, []);
    byLine.get(e.lineIndex).push(e);
  }

  const outLines = parsed.rawLines.map((lineObj, lineIdx) => {
    const lineEdits = byLine.get(lineIdx);
    if (!lineEdits) return lineObj.raw;
    const item = parsed.items.find((it) => it.lineIndex === lineIdx);
    if (!item) throw new Error(`Gameexe.ini 第 ${lineIdx} 行不是可编辑键行`);
    if (item.key.toUpperCase() === "#NAMAE" && lineEdits.some((e) => e.quoteIndex === 0)) {
      throw new Error(`禁止修改 #NAMAE 第 0 号键段（lineIndex=${lineIdx}）`);
    }
    const sorted = [...lineEdits].sort((a, b) => a.quoteIndex - b.quoteIndex);
    const parts = [];
    let cursor = 0;
    for (const e of sorted) {
      const q = item.quotes[e.quoteIndex];
      if (!q) throw new Error(`Gameexe.ini 第 ${lineIdx} 行不存在第 ${e.quoteIndex} 个引号槽`);
      const rep = toBuffer(e.bytes, `Gameexe.ini[${lineIdx}:${e.quoteIndex}]`);
      assertSafeIniValueBytes(rep, `Gameexe.ini[${lineIdx}:${e.quoteIndex}]`);
      parts.push(lineObj.raw.subarray(cursor, q.start), rep);
      cursor = q.end;
    }
    parts.push(lineObj.raw.subarray(cursor));
    const merged = Buffer.concat(parts);
    scanIniQuotes(merged); // 二次扫描确认引号与 SJIS 边界闭合
    return merged;
  });

  const appendList = options.appendNamae ?? [];
  if (appendList.length > 0) {
    const lastLine = outLines[outLines.length - 1];
    if (lastLine && lastLine[lastLine.length - 1] !== 0x0a) {
      outLines.push(Buffer.from("\r\n", "ascii"));
    }
    for (const entry of appendList) {
      const keyBytes = encodeCp932(entry.key);
      const displayBytes = toBuffer(entry.displayBytes, `appendNamae(${entry.key})`);
      assertSafeIniValueBytes(keyBytes, `appendNamae.key(${entry.key})`);
      assertSafeIniValueBytes(displayBytes, `appendNamae.display(${entry.key})`);
      const params = Buffer.from(entry.params ?? "(1, 000, -1)", "ascii");
      const line = Buffer.concat([
        Buffer.from('#NAMAE = "', "ascii"),
        keyBytes,
        Buffer.from('" = "', "ascii"),
        displayBytes,
        Buffer.from('" = ', "ascii"),
        params,
        Buffer.from("\r\n", "ascii"),
      ]);
      scanIniQuotes(line);
      outLines.push(line);
    }
  }
  return Buffer.concat(outLines);
}

/** 独立只读门禁：核对落盘 `Gameexe.ini` 引号合法、未声明行逐字节一致、`#NAMAE` 键与参数完整。 */
export function verifyGameexeIni(outInput, origInput, options = {}) {
  const orig = parseGameexeIni(origInput);
  const out = parseGameexeIni(outInput);
  const expectedLines = new Set(options.expectedChangedLines ?? []);
  const allowAppended = options.allowAppendedLines ?? 0;

  if (
    out.rawLines.length < orig.rawLines.length ||
    out.rawLines.length > orig.rawLines.length + allowAppended
  ) {
    throw new Error(
      `Gameexe.ini 行数异常：orig=${orig.rawLines.length}, out=${out.rawLines.length}, allowAppended=${allowAppended}`,
    );
  }

  const changedLines = [];
  for (let i = 0; i < orig.rawLines.length; i++) {
    const origRaw = orig.rawLines[i].raw;
    const outRaw = out.rawLines[i].raw;
    const isAppendedTailBreak =
      allowAppended > 0 &&
      i === orig.rawLines.length - 1 &&
      origRaw[origRaw.length - 1] !== 0x0a &&
      (outRaw.equals(Buffer.concat([origRaw, Buffer.from("\r\n", "ascii")])) ||
        outRaw.equals(Buffer.concat([origRaw, Buffer.from("\n", "ascii")])));
    const same = outRaw.equals(origRaw) || isAppendedTailBreak;
    if (!same) {
      changedLines.push(i);
      if (!expectedLines.has(i)) {
        throw new Error(`Gameexe.ini 第 ${i} 行发生未声明改动`);
      }
      // 若改了 #NAMAE 行，断言第 0 号键名与第 2 号引号后参数段原样保留。
      const origItem = orig.items.find((it) => it.lineIndex === i);
      const outItem = out.items.find((it) => it.lineIndex === i);
      if (origItem?.key.toUpperCase() === "#NAMAE") {
        if (!outItem || !outItem.quotes[0].raw.equals(origItem.quotes[0].raw)) {
          throw new Error(`Gameexe.ini 第 ${i} 行 #NAMAE 姓名键被改动`);
        }
        const origTail = orig.rawLines[i].raw.subarray(origItem.quotes[1].end + 1);
        const outTail = out.rawLines[i].raw.subarray(outItem.quotes[1].end + 1);
        if (!outTail.equals(origTail)) {
          throw new Error(`Gameexe.ini 第 ${i} 行 #NAMAE 语音参数段被改动`);
        }
      }
    }
  }
  return { lineCount: out.rawLines.length, changedLines, namaeCount: out.namae.size };
}

// ---------------------------------------------------------------------------
// 6. 轻量纯 JS TTF 垂直度量校准与校验（根治 RealLive 高 Ascent 字体剃头）
// ---------------------------------------------------------------------------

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
  const numTables = buf.readUInt16BE(4);
  if (12 + numTables * 16 > buf.length) {
    throw new Error(`SFNT 表目录越界：numTables=${numTables}, size=${buf.length}`);
  }
  const byTag = new Map();
  for (let i = 0; i < numTables; i++) {
    const p = 12 + i * 16;
    const tag = buf.toString("ascii", p, p + 4);
    const checksum = buf.readUInt32BE(p + 4);
    const offset = buf.readUInt32BE(p + 8);
    const length = buf.readUInt32BE(p + 12);
    if (offset + length > buf.length) {
      throw new Error(`SFNT 表 ${tag} 越界：[${offset}, ${offset + length}) > ${buf.length}`);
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

function parseNameRecords(nameBuf) {
  if (nameBuf.length < 6) return {};
  const count = nameBuf.readUInt16BE(2);
  const strOffset = nameBuf.readUInt16BE(4);
  const picked = new Map();
  for (let i = 0; i < count; i++) {
    const p = 6 + i * 12;
    if (p + 12 > nameBuf.length) break;
    const pid = nameBuf.readUInt16BE(p);
    const eid = nameBuf.readUInt16BE(p + 2);
    const lid = nameBuf.readUInt16BE(p + 4);
    const nid = nameBuf.readUInt16BE(p + 6);
    if (!TTF.nameIds.has(nid)) continue;
    const len = nameBuf.readUInt16BE(p + 8);
    const start = strOffset + nameBuf.readUInt16BE(p + 10);
    if (start + len > nameBuf.length) continue;
    if (pid === 3 && (eid === 1 || eid === 10)) {
      if (!picked.has(nid) || lid === TTF.winLangEnUs) {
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
    familyName: picked.get(1) ?? null,
    subFamily: picked.get(2) ?? null,
    fullName: picked.get(4) ?? null,
    postScriptName: picked.get(6) ?? null,
    typoFamilyName: picked.get(16) ?? null,
  };
}

function buildCleanNameTable(familyName, subFamily) {
  if (!familyName || !/^[\x20-\x7e]+$/.test(familyName)) {
    throw new Error(`独立字体族名必须为非空可见 ASCII：${JSON.stringify(familyName)}`);
  }
  const fullName = subFamily === "Regular" ? familyName : `${familyName} ${subFamily}`;
  const psBase = familyName.replace(/[^A-Za-z0-9-]/g, "");
  const psName = subFamily === "Regular" ? psBase : `${psBase}-${subFamily.replace(/\s+/g, "")}`;
  const pairs = [
    [1, familyName],
    [2, subFamily],
    [3, `${psName};LG-calibrated`],
    [4, fullName],
    [5, "Version 1.0"],
    [6, psName],
    [16, familyName],
    [17, subFamily],
  ];
  const platforms = [
    [1, 0, 0],
    [3, 1, TTF.winLangEnUs],
  ];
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

function buildCmapLookup(cmapBuf) {
  if (cmapBuf.length < 4) throw new Error("TTF cmap 表过短");
  const numTables = cmapBuf.readUInt16BE(2);
  let fmt12Off = -1;
  let fmt4Off = -1;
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
    const nGroups = cmapBuf.readUInt32BE(fmt12Off + 12);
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
    const segCount = cmapBuf.readUInt16BE(fmt4Off + 6) >>> 1;
    const endOff = fmt4Off + 14;
    const startOff = endOff + segCount * 2 + 2;
    const deltaOff = startOff + segCount * 2;
    const rangeOff = deltaOff + segCount * 2;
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

function readMetrics({ byTag, head, hhea, os2 }) {
  const nameTbl = byTag.get("name");
  return {
    upm: head.readUInt16BE(18),
    checkSumAdjustment: head.readUInt32BE(8),
    hheaAscent: hhea.readInt16BE(4),
    hheaDescent: hhea.readInt16BE(6),
    hheaLineGap: hhea.readInt16BE(8),
    weightClass: os2.readUInt16BE(4),
    typoAscent: os2.readInt16BE(68),
    typoDescent: os2.readInt16BE(70),
    typoLineGap: os2.readInt16BE(72),
    winAscent: os2.readUInt16BE(74),
    winDescent: os2.readUInt16BE(76),
    names: nameTbl ? parseNameRecords(nameTbl.data) : {},
  };
}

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
  const { familyName = TTF.defaultFamilyName } = options;
  return { ascent, descent, lineGap, familyName };
}

function buildSfnt(sfntVersion, byTag) {
  const tags = [...byTag.keys()].sort(compareCodeUnits);
  const entrySelector = Math.floor(Math.log2(tags.length));
  const searchRange = 16 * 2 ** entrySelector;
  let offset = 12 + tags.length * 16;
  for (const tag of tags) {
    const table = byTag.get(tag);
    table.offset = offset;
    offset += Math.ceil(table.data.length / 4) * 4;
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
  out.writeUInt32BE(
    (TTF.checksumMagic - calcSfntChecksum(out)) >>> 0,
    byTag.get("head").offset + 8,
  );
  return out;
}

/** 读取单字体 TTF/OTF 的垂直度量与核心名称。 */
export function readTtfMetrics(input) {
  return readMetrics(parseSfntTables(toBuffer(input, "readTtfMetrics 输入")));
}

/** 从只读源字体（如 `ws.fontsDirectory/LGBaseFont-Regular.ttf`）现场生成垂直度量校准副本。 */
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

/** 独立只读门禁：核对校准后 TTF 的全表与整文件校验和、族名、三组度量与目标字符 `cmap` 覆盖。 */
export function verifyCalibratedTtf(input, expected = {}) {
  const buf = toBuffer(input, "verifyCalibratedTtf 输入");
  const font = parseSfntTables(buf);
  const { byTag } = font;
  const metrics = readMetrics(font);
  for (const { tag, data, checksum } of byTag.values()) {
    const adjustment = tag === "head" ? metrics.checkSumAdjustment : 0;
    if ((calcSfntChecksum(data) - adjustment) >>> 0 !== checksum) {
      throw new Error(`TTF ${tag} 表校验和不符`);
    }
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
    throw new Error(
      `TTF 垂直度量不符：期望 ascent=${ascent}, descent=${descent}, lineGap=${lineGap}`,
    );
  }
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
