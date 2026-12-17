/**
 * 跨引擎共享的 Win32 传统双字节编码与 SJIS 安全隧道原语（零外部依赖，可随 `.generic` 拷贝自包含）。
 *
 * 覆盖能力：
 * 1. 严格 `CP932`（Shift-JIS）与 `GBK`（CP936）编解码（编码遇不可表示字符立即抛错，禁止静默变 `?`）；
 * 2. 通用 SJIS 安全隧道编解码器（原生 CP932 直出，表外 BMP 字符分配静态隧道双字节，
 *    预留 `0xF8..0xF9` 供 32 位代理 DLL 运行时动态输入与非 ASCII 路径回写，导出标准 C 头文件）。
 */

const SJIS = Object.freeze({
  cp932LeadRanges: [
    [0x81, 0x9f], // JIS 一级双字节首字节区
    [0xe0, 0xea], // JIS 二级双字节首字节区
    [0xed, 0xee], // NEC 选定 IBM 扩展区
    [0xfa, 0xfc], // IBM 扩展区
  ],
  gbkLeadRanges: [[0x81, 0xfe]], // GBK 双字节首字节区
  trailMin: 0x40, // Shift-JIS / GBK 合法低字节下界
  sjisTrailMax: 0xfc, // Shift-JIS 合法低字节上界
  gbkTrailMax: 0xfe, // GBK 合法低字节上界
  trailBackslash: 0x5c, // 避开反斜杠尾字节，防脚本与 INI 转义误判
  trailDel: 0x7f, // DBCS 非法低字节 DEL
  kanaMin: 0xa1, // CP932 单字节半角片假名下界
  kanaMax: 0xdf, // CP932 单字节半角片假名上界
  bmpMax: 0xffff, // UTF-16 单码元上限
});

const DECODER_CP932_LOOSE = new TextDecoder("shift_jis"); // 宽松 CP932 解码器（建表过滤 U+FFFD 与默认解码）
const DECODER_CP932_FATAL = new TextDecoder("shift_jis", { fatal: true }); // 严格 CP932 解码器（遇非法字节抛错）
const DECODER_GBK_LOOSE = new TextDecoder("gbk"); // 宽松 GBK 解码器（建表与默认解码）
const DECODER_GBK_FATAL = new TextDecoder("gbk", { fatal: true }); // 严格 GBK 解码器（遇非法字节抛错）

let cachedCp932EncodeMap = null; // 懒缓存：单字符 -> CP932 原始字节数组（排除 0xF0..0xF9 PUA）
let cachedGbkEncodeMap = null; // 懒缓存：单字符 -> GBK 原始字节数组
let cachedStaticTunnelSlots = null; // 懒缓存：静态隧道双字节码位池

/** 将 Buffer 或 Uint8Array 归一化为 Buffer，拦截非法输入类型。 */
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} 必须为 Buffer 或 Uint8Array`);
}

/**
 * 基于宽松 TextDecoder 懒构建反向编码表（避免枚举空槽触发上万次异常）；
 * 多码位映射到同一字符时按字节升序保留首个低码位。
 */
function buildEncodeMap(decoder, leadRanges, trailMax, includeSjisKana) {
  const map = new Map(); // 单字符 -> 1~2 字节编码映射
  // 0x00..0x7F 固定按标准 ASCII 1:1 映射，规避 ICU shift_jis 对 0x1A/0x1C/0x7F 的控制码旋转。
  for (let b = 0x00; b <= 0x7f; b++) {
    map.set(String.fromCharCode(b), Uint8Array.of(b));
  }
  if (includeSjisKana) {
    const single = new Uint8Array(1); // 复用的单字节解码缓冲
    for (let b = SJIS.kanaMin; b <= SJIS.kanaMax; b++) {
      single[0] = b;
      const ch = decoder.decode(single);
      if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) map.set(ch, Uint8Array.of(b));
    }
  }
  const pair = new Uint8Array(2); // 复用的双字节解码缓冲
  for (const [loLead, hiLead] of leadRanges) {
    for (let hi = loLead; hi <= hiLead; hi++) {
      pair[0] = hi;
      for (let lo = SJIS.trailMin; lo <= trailMax; lo++) {
        if (lo === SJIS.trailDel) continue;
        pair[1] = lo;
        const ch = decoder.decode(pair);
        if (ch.length === 1 && ch !== "\uFFFD" && !map.has(ch)) {
          map.set(ch, Uint8Array.of(hi, lo));
        }
      }
    }
  }
  return map;
}

/** 懒获取严格 CP932 反向编码表（不含 0xF0..0xF9 EUDC 私有区）。 */
function getCp932EncodeMap() {
  return (cachedCp932EncodeMap ??= buildEncodeMap(
    DECODER_CP932_LOOSE,
    SJIS.cp932LeadRanges,
    SJIS.sjisTrailMax,
    true,
  ));
}

/** 懒获取严格 GBK（CP936）反向编码表。 */
function getGbkEncodeMap() {
  return (cachedGbkEncodeMap ??= buildEncodeMap(
    DECODER_GBK_LOOSE,
    SJIS.gbkLeadRanges,
    SJIS.gbkTrailMax,
    false,
  ));
}

/** 按指定反向映射表严格编码字符串，遇不可表示字符立即抛错。 */
function encodeWithMap(text, encodeMap, encodingName) {
  if (typeof text !== "string") {
    throw new TypeError(`${encodingName} 编码输入必须为字符串`);
  }
  const out = []; // 累积编码字节
  for (const ch of text) {
    const bytes = encodeMap.get(ch);
    if (!bytes) {
      const cp = ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      throw new Error(`字符无法编码为 ${encodingName}: ${JSON.stringify(ch)} (U+${cp})`);
    }
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i]);
  }
  return Buffer.from(out);
}

/**
 * 构建静态隧道槽位池：
 * - 第一梯队：EUDC 私有区 `0xF0..0xF7`（1,488 槽，与标准 CP932 零碰撞）；
 * - 留空 `0xF8..0xF9`（372 槽）专供 32 位代理 DLL 运行时动态分配（玩家输入框与非 ASCII 路径）；
 * - 溢出梯队：`0xEB..0xEC`、`0xEF`、`0xFC4C..0xFCFC` 及 `[0xED, 0xEE, 0xFA, 0xFB]` 未占码位；
 * - 全部尾字节避开 `0x5C`（`\`）与 `0x7F`（DEL）。
 */
function getStaticTunnelSlots() {
  if (cachedStaticTunnelSlots) return cachedStaticTunnelSlots;
  const usedPairs = new Set();
  for (const bytes of getCp932EncodeMap().values()) {
    if (bytes.length === 2) usedPairs.add((bytes[0] << 8) | bytes[1]);
  }
  const slots = [];
  const pushLead = (hi, minLo = SJIS.trailMin, maxLo = SJIS.sjisTrailMax) => {
    for (let lo = minLo; lo <= maxLo; lo++) {
      if (lo === SJIS.trailBackslash || lo === SJIS.trailDel) continue;
      const code = (hi << 8) | lo;
      if (!usedPairs.has(code)) slots.push(code);
    }
  };
  for (let hi = 0xf0; hi <= 0xf7; hi++) pushLead(hi);
  pushLead(0xeb);
  pushLead(0xec);
  pushLead(0xef);
  pushLead(0xfc, 0x4c, SJIS.sjisTrailMax);
  for (const hi of [0xed, 0xee, 0xfa, 0xfb]) pushLead(hi);
  cachedStaticTunnelSlots = slots;
  return slots;
}

/** 判断字节是否落在 CP932 / Shift-JIS 双字节首字节范围内。 */
export function isSjisLeadByte(b) {
  return (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
}

/** 判断字节是否落在 CP932 / Shift-JIS 合法双字节尾字节范围内（`0x40..0xFC` 且排除 `0x7F`）。 */
export function isSjisTrailByte(b) {
  return b >= SJIS.trailMin && b <= SJIS.sjisTrailMax && b !== SJIS.trailDel;
}

/** 查询单个字符的原生 CP932 编码字节副本（不可编码时返回 `null`，不抛错）。 */
export function tryEncodeCp932Char(ch) {
  const bytes = getCp932EncodeMap().get(ch);
  return bytes ? Buffer.from(bytes) : null;
}

/** 按 CP932 解码字节流；传 `{ fatal: true }` 时遇非法字节立即抛错。 */
export function decodeCp932(input, options = {}) {
  const decoder = options.fatal ? DECODER_CP932_FATAL : DECODER_CP932_LOOSE;
  return decoder.decode(toBuffer(input, "decodeCp932 输入"));
}

/** 严格编码为 CP932；遇不可表示字符立即抛错，禁止静默替换为 `?`。 */
export function encodeCp932(text) {
  return encodeWithMap(text, getCp932EncodeMap(), "CP932");
}

/** 按 GBK（CP936）解码字节流；传 `{ fatal: true }` 时遇非法字节立即抛错。 */
export function decodeGbk(input, options = {}) {
  const decoder = options.fatal ? DECODER_GBK_FATAL : DECODER_GBK_LOOSE;
  return decoder.decode(toBuffer(input, "decodeGbk 输入"));
}

/** 严格编码为 GBK（CP936）；遇不可表示字符立即抛错，禁止静默替换为 `?`。 */
export function encodeGbk(text) {
  return encodeWithMap(text, getGbkEncodeMap(), "GBK");
}

/**
 * 创建 SJIS 安全隧道编解码器：
 * 原生 CP932 可无损表示字符直出，其余 BMP 字符按需分配唯一静态隧道双字节码位；
 * 导出标准 C 头文件直接供 `lg_proxy_core.h` 消费，不向交付目录散落外部映射表。
 */
export function createSjisTunnel(initialEntries = []) {
  const encodeMap = getCp932EncodeMap();
  const staticSlots = getStaticTunnelSlots();
  const charToCode = new Map(); // 单字符 -> 16 位隧道码（lead << 8 | trail）
  const codeToChar = new Map(); // 16 位隧道码 -> 单字符（同时充当已占槽集合）
  let nextSlotIndex = 0; // 指向 staticSlots 的下一个待分配游标

  for (const entry of initialEntries) {
    const code = (entry.lead << 8) | entry.trail;
    const ch = String.fromCharCode(entry.codeUnit);
    charToCode.set(ch, code);
    codeToChar.set(code, ch);
  }

  /** 为表外 BMP 字符分配下一个空闲静态隧道双字节码位。 */
  function allocSlot(ch) {
    if (ch.codePointAt(0) > SJIS.bmpMax) {
      throw new Error(`SJIS 隧道仅支持 BMP 字符（UTF-16 单码元）: ${JSON.stringify(ch)}`);
    }
    while (nextSlotIndex < staticSlots.length) {
      const code = staticSlots[nextSlotIndex++];
      if (codeToChar.has(code)) continue; // 跳过 initialEntries 预占的码位
      charToCode.set(ch, code);
      codeToChar.set(code, ch);
      return code;
    }
    throw new Error(`静态 SJIS 隧道槽位已耗尽（上限 ${staticSlots.length}）`);
  }

  /** 将 Unicode 字符串编码为合法 SJIS / 隧道字节流（原生可表示直出，其余自动分配隧道槽）。 */
  function encode(str) {
    if (typeof str !== "string") throw new TypeError("tunnel.encode 输入必须为字符串");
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

  /** 按 Shift-JIS 双字节步进解码隧道字节流，与 `lg_proxy_core.h` 保持完全同口径。 */
  function decode(input) {
    const buf = toBuffer(input, "tunnel.decode 输入");
    let out = "";
    for (let i = 0; i < buf.length;) {
      const b0 = buf[i];
      if (isSjisLeadByte(b0) && i + 1 < buf.length) {
        const b1 = buf[i + 1];
        const mapped = codeToChar.get((b0 << 8) | b1);
        out += mapped !== undefined ? mapped : DECODER_CP932_LOOSE.decode(buf.subarray(i, i + 2));
        i += 2;
      } else {
        // 0x00..0x7F 直转 ASCII，规避 ICU shift_jis 对 0x1A/0x1C/0x7F 的旋转。
        out +=
          b0 < 0x80 ? String.fromCharCode(b0) : DECODER_CP932_LOOSE.decode(buf.subarray(i, i + 1));
        i += 1;
      }
    }
    return out;
  }

  /** 按隧道码位升序返回全部已分配的静态隧道映射项。 */
  function entries() {
    const list = [];
    for (const [code, ch] of codeToChar.entries()) {
      list.push({ lead: code >> 8, trail: code & 0xff, codeUnit: ch.charCodeAt(0), char: ch });
    }
    list.sort((a, b) => ((a.lead << 8) | a.trail) - ((b.lead << 8) | b.trail));
    return list;
  }

  /** 导出可直接 `#include` 编进 32 位代理 DLL 的标准静态隧道表头（与 `lg_proxy_core.h` 配套）。 */
  function exportTunnelCHeader() {
    const list = entries();
    const lines = [
      "/* Auto-generated by generic-package/scripts/encoding.mjs */",
      "#pragma once",
      "#include <stdint.h>",
      "typedef struct { uint8_t lead; uint8_t trail; uint16_t u16; } LgTunnelEntry;",
      `#define LG_STATIC_TUNNEL_COUNT ${list.length}u`,
      `static const LgTunnelEntry g_static_tunnel[${Math.max(1, list.length)}] = {`,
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
    lines.push("static const uint32_t g_static_tunnel_count = LG_STATIC_TUNNEL_COUNT;");
    return `${lines.join("\n")}\n`;
  }

  return { encode, decode, entries, exportTunnelCHeader };
}
