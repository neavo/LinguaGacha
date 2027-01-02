/**
 * 跨引擎共享的单字体 TTF/OTF 垂直度量校准、族名隔离与 `cmap` 覆盖校验原语（零外部依赖）。
 *
 * 解决 `ws.fontsDirectory` 下的 `LGBaseFont`（原始行高比约 `1.48×UPM`）在老式日文 GDI / 紧凑行距引擎
 * （如 Kirikiri、RealLive、YU-RIS、LiveMaker）中因高 Ascent 触发的「剃头 / 剃脚」及同名系统字体冲突。
 */

import { readFileSync } from "node:fs";

const TTF = Object.freeze({
  sfntTrueType: 0x00010000, // TrueType SFNT 魔数
  sfntTrue: 0x74727565, // Apple 'true' 魔数
  sfntOpenType: 0x4f54544f, // OpenType 'OTTO' 魔数
  os2MinSize: 78, // 读取 usWinAscent/usWinDescent 所需最小 OS/2 表长度
  checksumMagic: 0xb1b0afba, // SFNT head.checkSumAdjustment 魔数
  winLangEnUs: 0x0409, // Windows en-US 名称记录语言 ID
  defaultFamilyName: "LGBaseFontCalibrated", // 默认独立族名，各引擎宜传入专属短名（如 LGBaseFontKR/RL/YR/LM）
  defaultAscentRatio: 0.86, // 对齐 MS Gothic 比例（0.859），压平过高 tmInternalLeading
  defaultDescentRatio: 0.14, // 对齐 MS Gothic 比例（0.141）
  defaultLineGap: 0, // 消除额外行距避免老式引擎字格裁切
  colrTables: ["COLR", "CPAL"], // 可选剥离的彩色字形表（供老构建兼容）
  nameIds: new Set([1, 2, 4, 6, 16]), // 仅解码核心名称记录
});

/** 将文件路径、Buffer 或 Uint8Array 归一化为 Buffer，拦截非法输入类型。 */
function toBuffer(input, label) {
  if (typeof input === "string") return readFileSync(input);
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} 必须为文件路径、Buffer 或 Uint8Array`);
}

/** 按 ASCII / UTF-16 码元升序比较表标签（SFNT 表目录要求严格按标签字节升序排列）。 */
function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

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

/** 解码 `name` 表中的核心名称记录（优先 Windows UTF-16BE en-US，回退 Mac Roman）。 */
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
        const evenLen = len & ~1; // 截齐偶数字节防老旧字体奇数字节触发 swap16 崩溃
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

/** 构造仅包含 Mac Roman + Windows UTF-16BE 名称的干净 `name` 表，彻底隔离独立字体族名。 */
function buildCleanNameTable(familyName, subFamily) {
  if (!familyName || !/^[\x20-\x7e]+$/.test(familyName)) {
    throw new Error(`独立字体别名必须为非空可见 ASCII：${JSON.stringify(familyName)}`);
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

/** 解析 `cmap` 表返回码点到字形索引的查询函数（优先全 Unicode format 12，回退 BMP format 4）。 */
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
    if (fmt12Off + 16 > cmapBuf.length) throw new Error("TTF cmap format 12 头部截断");
    const nGroups = cmapBuf.readUInt32BE(fmt12Off + 12);
    if (fmt12Off + 16 + nGroups * 12 > cmapBuf.length) {
      throw new Error("TTF cmap format 12 分组数组越界");
    }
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
    const segCount = cmapBuf.readUInt16BE(fmt4Off + 6) >>> 1;
    const endOff = fmt4Off + 14;
    const startOff = endOff + segCount * 2 + 2;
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

/** 从已解析的 SFNT 表结构提取核心垂直度量、名称与特性标志。 */
function readMetrics({ byTag, head, hhea, os2 }) {
  const nameTbl = byTag.get("name");
  return {
    upm: head.readUInt16BE(18), // 每 em 单位数（unitsPerEm）
    checkSumAdjustment: head.readUInt32BE(8), // 整文件校验调整值
    hheaAscent: hhea.readInt16BE(4), // 水平排版上沿
    hheaDescent: hhea.readInt16BE(6), // 水平排版下沿（负值）
    hheaLineGap: hhea.readInt16BE(8), // 水平行间距
    weightClass: os2.readUInt16BE(4), // 字重（400=Regular, 700=Bold）
    fsSelection: os2.readUInt16BE(62), // OS/2 样式标志位
    typoAscent: os2.readInt16BE(68), // Typo 上沿
    typoDescent: os2.readInt16BE(70), // Typo 下沿（负值）
    typoLineGap: os2.readInt16BE(72), // Typo 行间距
    winAscent: os2.readUInt16BE(74), // Windows GDI 上沿（正值）
    winDescent: os2.readUInt16BE(76), // Windows GDI 下沿（正值）
    hasColr: byTag.has("COLR"), // 是否含彩色矢量字形表
    hasVhea: byTag.has("vhea"), // 是否含竖排度量表
    names: nameTbl ? parseNameRecords(nameTbl.data) : {},
  };
}

/** 按 UPM 与调用选项解析并校验目标垂直度量与独立族名。 */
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
  const { familyName = TTF.defaultFamilyName } = options; // 显式传 null 时保留原族名
  return { ascent, descent, lineGap, familyName };
}

/** 按 SFNT 规范重排表目录、4 字节对齐填充并重算每表校验和与整文件 `checkSumAdjustment`。 */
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

/** 读取单字体 TTF/OTF 的核心垂直度量、名称表与特性标志。 */
export function readTtfMetrics(input) {
  return readMetrics(parseSfntTables(toBuffer(input, "readTtfMetrics 输入")));
}

/** 从只读源字体（如 `ws.fontsDirectory/LGBaseFont-Regular.ttf`）现场生成垂直度量校准与族名隔离副本。 */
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
  // 同步 hhea / sTypo / usWin 三组垂直度量（仅 Windows usWinDescent 为正值）。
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

/** 独立只读门禁：核对校准后 TTF 的全表与整文件校验和、族名、三组度量、`stripColr` 与目标字符 `cmap` 0 缺字。 */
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
  if (expected.stripColr && TTF.colrTables.some((tag) => byTag.has(tag))) {
    throw new Error("TTF 仍含 COLR 或 CPAL 表");
  }

  let checkedChars = 0;
  if (expected.requiredChars != null) {
    const cmap = byTag.get("cmap");
    if (!cmap) throw new Error("verifyCalibratedTtf 缺少 cmap 表");
    const lookup = buildCmapLookup(cmap.data);
    const seen = new Set(); // 已校验码点去重集合
    const missing = []; // 缺失字形的字符诊断列表
    const chars =
      typeof expected.requiredChars === "string"
        ? expected.requiredChars
        : [...expected.requiredChars].join(""); // 同时兼容字符串与字符串/单字可迭代集合
    for (const ch of chars) {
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
