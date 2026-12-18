/**
 * SRPG Studio 归档与配套数据文件的零外部依赖底层原语。
 *
 * 覆盖全部代际容器形态（`SDTS` 未加密 / `SDTS` RC4 旧新密钥 / 无魔数旧版 RC2-CBC）、
 * 独立 `language.dat` 与 `localization.dat` 编解码，以及 `project.dat` UTF-16LE 长度前缀文本槽扫描与局部替换。
 * 写回 `SDTS` 时流式直拷媒体前缀（`Graphics`/`UI`/`Audio`/`Fonts`/`Video`），绝不触碰或重封未改资源段。
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const SRPG = Object.freeze({
  sdtsMagic: 0x53544453, // "SDTS" 小端 u32
  sdatMagic: 0x54414453, // "SDAT" 小端 u32
  sdtsHeaderPre1140: 164, // v < 1140：35 个段偏移项（无 Video 段）
  sdtsHeaderModern: 168, // v >= 1140：36 个段偏移项（含 Video 段）
  legacyHeaderSize: 172, // 无 SDTS 旧版（如 1.048 / 1.074）：32B 元数据 + 35 个段偏移项
  sdtsVideoVersion: 1140, // 0x474：引入 Video 段的版本分界
  sdtsNewCryptVersion: 1301, // 0x515：RC4 密钥从 keyset 切换至 _dynamic 的版本分界
  xor16Words: Object.freeze([0x58c19454, 0x1b924cf4, 0x3a9ee0ad, 0x92c9d149]), // 头部 16 字节固定 XOR 掩码
  copyChunkSize: 8 * 1024 * 1024, // 8 MiB 流式拷贝块，避免大归档整包驻留内存
  legacyProbeBytes: 256, // 探测旧版头所需的最小密文前缀（8 的倍数，> 172）
  minVersion: 100, // 合法 SRPG Studio fileVersion 下界
  maxVersion: 5000, // 合法 SRPG Studio fileVersion 上界
});

/** RFC 2268 RC2 PITABLE。 */
const RC2_PITABLE = Uint8Array.from([
  0xd9, 0x78, 0xf9, 0xc4, 0x19, 0xdd, 0xb5, 0xed, 0x28, 0xe9, 0xfd, 0x79, 0x4a, 0xa0, 0xd8, 0x9d,
  0xc6, 0x7e, 0x37, 0x83, 0x2b, 0x76, 0x53, 0x8e, 0x62, 0x4c, 0x64, 0x88, 0x44, 0x8b, 0xfb, 0xa2,
  0x17, 0x9a, 0x59, 0xf5, 0x87, 0xb3, 0x4f, 0x13, 0x61, 0x45, 0x6d, 0x8d, 0x09, 0x81, 0x7d, 0x32,
  0xbd, 0x8f, 0x40, 0xeb, 0x86, 0xb7, 0x7b, 0x0b, 0xf0, 0x95, 0x21, 0x22, 0x5c, 0x6b, 0x4e, 0x82,
  0x54, 0xd6, 0x65, 0x93, 0xce, 0x60, 0xb2, 0x1c, 0x73, 0x56, 0xc0, 0x14, 0xa7, 0x8c, 0xf1, 0xdc,
  0x12, 0x75, 0xca, 0x1f, 0x3b, 0xbe, 0xe4, 0xd1, 0x42, 0x3d, 0xd4, 0x30, 0xa3, 0x3c, 0xb6, 0x26,
  0x6f, 0xbf, 0x0e, 0xda, 0x46, 0x69, 0x07, 0x57, 0x27, 0xf2, 0x1d, 0x9b, 0xbc, 0x94, 0x43, 0x03,
  0xf8, 0x11, 0xc7, 0xf6, 0x90, 0xef, 0x3e, 0xe7, 0x06, 0xc3, 0xd5, 0x2f, 0xc8, 0x66, 0x1e, 0xd7,
  0x08, 0xe8, 0xea, 0xde, 0x80, 0x52, 0xee, 0xf7, 0x84, 0xaa, 0x72, 0xac, 0x35, 0x4d, 0x6a, 0x2a,
  0x96, 0x1a, 0xd2, 0x71, 0x5a, 0x15, 0x49, 0x74, 0x4b, 0x9f, 0xd0, 0x5e, 0x04, 0x18, 0xa4, 0xec,
  0xc2, 0xe0, 0x41, 0x6e, 0x0f, 0x51, 0xcb, 0xcc, 0x24, 0x91, 0xaf, 0x50, 0xa1, 0xf4, 0x70, 0x39,
  0x99, 0x7c, 0x3a, 0x85, 0x23, 0xb8, 0xb4, 0x7a, 0xfc, 0x02, 0x36, 0x5b, 0x25, 0x55, 0x97, 0x31,
  0x2d, 0x5d, 0xfa, 0x98, 0xe3, 0x8a, 0x92, 0xae, 0x05, 0xdf, 0x29, 0x10, 0x67, 0x6c, 0xba, 0xc9,
  0xd3, 0x00, 0xe6, 0xcf, 0xe1, 0x9e, 0xa8, 0x2c, 0x63, 0x16, 0x01, 0x3f, 0x58, 0xe2, 0x89, 0xa9,
  0x0d, 0x38, 0x34, 0x1b, 0xab, 0x33, 0xff, 0xb0, 0xbb, 0x48, 0x0c, 0x5f, 0xb9, 0xb1, 0xcd, 0x2e,
  0xc5, 0xf3, 0xdb, 0x47, 0xe5, 0xa5, 0x9c, 0x77, 0x0a, 0xa6, 0x20, 0x68, 0xfe, 0x7f, 0xc1, 0xad,
]);

/** 引擎以 wchar_t 字符数（而非字节数）传给 CryptHashData，故按字符数截断 UTF-16LE 再做 MD5。 */
function deriveSrpgMd5Key(keyword) {
  const raw = Buffer.from(keyword, "utf16le").subarray(0, keyword.length);
  return createHash("md5").update(raw).digest();
}

const KEY_RC4_OLD = deriveSrpgMd5Key("keyset"); // v < 1301 项目段 RC4 密钥
const KEY_RC4_NEW = deriveSrpgMd5Key("_dynamic"); // v >= 1301 项目段 RC4 密钥
const KEY_RC2_DUMMY = deriveSrpgMd5Key("_dummy"); // 旧版整包、language.dat 与 localization.dat 的 RC2 密钥
const RC2_ROUND_KEYS = expandRc2Key128(KEY_RC2_DUMMY);
const XOR16_BYTES = (() => {
  const b = Buffer.alloc(16);
  for (let i = 0; i < 4; i++) b.writeUInt32LE(SRPG.xor16Words[i] >>> 0, i * 4);
  return b;
})();

/** 将 Buffer 或 Uint8Array 归一化为只读视图 Buffer。 */
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} 必须为 Buffer 或 Uint8Array`);
}

/** 拒绝原地覆盖源底稿路径。 */
function assertDistinctPath(origPath, outPath) {
  if (path.resolve(origPath) === path.resolve(outPath)) {
    throw new Error(`禁止原地覆盖源底稿：${origPath}`);
  }
}

/** 计算 Buffer 的 SHA-256 十六进制摘要。 */
function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** 流式计算文件 `[start, end)` 区间的 SHA-256 十六进制摘要。 */
function sha256FileRange(filePath, start, end) {
  const fd = openSync(filePath, "r");
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(SRPG.copyChunkSize, Math.max(1, end - start)));
    let pos = start;
    while (pos < end) {
      const toRead = Math.min(chunk.length, end - pos);
      const n = readSync(fd, chunk, 0, toRead, pos);
      if (n !== toRead)
        throw new Error(`读取 ${filePath} 范围 [${pos}, ${pos + toRead}) 短读（实读 ${n}）`);
      hash.update(chunk.subarray(0, n));
      pos += n;
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** 从已打开文件精确读取 `[offset, offset + length)` 字节。 */
function readRangeExact(fd, offset, length, label) {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, offset + done);
    if (n <= 0) throw new Error(`${label} 短读：期望 ${length} 字节，实读 ${done} 字节`);
    done += n;
  }
  return buf;
}

/** 向已打开文件精确写入完整 Buffer。 */
function writeAllExact(fd, buf) {
  let done = 0;
  while (done < buf.length) {
    const n = writeSync(fd, buf, done, buf.length - done);
    if (n <= 0) throw new Error(`写入目标文件失败（已写 ${done}/${buf.length} 字节）`);
    done += n;
  }
}

/** 对前 16 字节做固定掩码 XOR，返回新副本（不改原输入）。 */
function xorHeader16(buf) {
  const out = Buffer.from(buf);
  const n = Math.min(16, out.length);
  for (let i = 0; i < n; i++) out[i] ^= XOR16_BYTES[i];
  return out;
}

/** 标准 RC4 加解密（对称，返回新 Buffer）。 */
function rc4Crypt(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    const tmp = s[i];
    s[i] = s[j];
    s[j] = tmp;
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

/** RFC 2268 RC2 密钥扩展（16 字节密钥、effective_keylen = 128）。 */
function expandRc2Key128(key16) {
  const l = new Uint8Array(128);
  l.set(key16, 0);
  for (let i = 16; i < 128; i++) l[i] = RC2_PITABLE[(l[i - 1] + l[i - 16]) & 0xff];
  l[112] = RC2_PITABLE[l[112]];
  for (let i = 111; i >= 0; i--) l[i] = RC2_PITABLE[l[i + 1] ^ l[i + 16]];
  const k = new Uint16Array(64);
  for (let i = 0; i < 64; i++) k[i] = l[2 * i] | (l[2 * i + 1] << 8);
  return k;
}

/** RC2-CBC 解密（零 IV）；`stripPadding = true` 时严格校验并剥离 PKCS7 填充。 */
function rc2DecryptCbcZeroIv(k, data, stripPadding = true) {
  if (data.length === 0 || data.length % 8 !== 0) {
    throw new Error(`RC2-CBC 密文长度非法（非 8 字节倍数）：${data.length}`);
  }
  const out = Buffer.allocUnsafe(data.length);
  let iv0 = 0;
  let iv1 = 0;
  let iv2 = 0;
  let iv3 = 0;
  for (let off = 0; off < data.length; off += 8) {
    const c0 = data[off] | (data[off + 1] << 8);
    const c1 = data[off + 2] | (data[off + 3] << 8);
    const c2 = data[off + 4] | (data[off + 5] << 8);
    const c3 = data[off + 6] | (data[off + 7] << 8);
    let r0 = c0;
    let r1 = c1;
    let r2 = c2;
    let r3 = c3;
    let j = 63;
    for (let round = 15; round >= 0; round--) {
      if (round === 10 || round === 4) {
        r3 = (r3 - k[r2 & 63]) & 0xffff;
        r2 = (r2 - k[r1 & 63]) & 0xffff;
        r1 = (r1 - k[r0 & 63]) & 0xffff;
        r0 = (r0 - k[r3 & 63]) & 0xffff;
      }
      r3 = (((r3 >>> 5) | (r3 << 11)) - k[j--] - (r2 & r1) - (~r2 & r0)) & 0xffff;
      r2 = (((r2 >>> 3) | (r2 << 13)) - k[j--] - (r1 & r0) - (~r1 & r3)) & 0xffff;
      r1 = (((r1 >>> 2) | (r1 << 14)) - k[j--] - (r0 & r3) - (~r0 & r2)) & 0xffff;
      r0 = (((r0 >>> 1) | (r0 << 15)) - k[j--] - (r3 & r2) - (~r3 & r1)) & 0xffff;
    }
    const p0 = r0 ^ iv0;
    const p1 = r1 ^ iv1;
    const p2 = r2 ^ iv2;
    const p3 = r3 ^ iv3;
    iv0 = c0;
    iv1 = c1;
    iv2 = c2;
    iv3 = c3;
    out[off] = p0 & 0xff;
    out[off + 1] = p0 >>> 8;
    out[off + 2] = p1 & 0xff;
    out[off + 3] = p1 >>> 8;
    out[off + 4] = p2 & 0xff;
    out[off + 5] = p2 >>> 8;
    out[off + 6] = p3 & 0xff;
    out[off + 7] = p3 >>> 8;
  }
  if (!stripPadding) return out;
  const pad = out[out.length - 1];
  if (pad < 1 || pad > 8) throw new Error(`RC2-CBC PKCS7 填充值非法：${pad}`);
  for (let i = out.length - pad; i < out.length; i++) {
    if (out[i] !== pad) throw new Error("RC2-CBC PKCS7 填充校验失败（密钥或 XOR 标志不匹配）");
  }
  return out.subarray(0, out.length - pad);
}

/** RC2-CBC 加密（零 IV + PKCS7 8 字节填充）。 */
function rc2EncryptCbcZeroIv(k, plain) {
  const pad = 8 - (plain.length % 8);
  const total = plain.length + pad;
  const padded = Buffer.allocUnsafe(total);
  plain.copy(padded, 0);
  padded.fill(pad, plain.length);
  const out = Buffer.allocUnsafe(total);
  let iv0 = 0;
  let iv1 = 0;
  let iv2 = 0;
  let iv3 = 0;
  for (let off = 0; off < total; off += 8) {
    let r0 = (padded[off] | (padded[off + 1] << 8)) ^ iv0;
    let r1 = (padded[off + 2] | (padded[off + 3] << 8)) ^ iv1;
    let r2 = (padded[off + 4] | (padded[off + 5] << 8)) ^ iv2;
    let r3 = (padded[off + 6] | (padded[off + 7] << 8)) ^ iv3;
    let j = 0;
    for (let round = 0; round < 16; round++) {
      r0 = (r0 + k[j++] + (r3 & r2) + (~r3 & r1)) & 0xffff;
      r0 = ((r0 << 1) | (r0 >>> 15)) & 0xffff;
      r1 = (r1 + k[j++] + (r0 & r3) + (~r0 & r2)) & 0xffff;
      r1 = ((r1 << 2) | (r1 >>> 14)) & 0xffff;
      r2 = (r2 + k[j++] + (r1 & r0) + (~r1 & r3)) & 0xffff;
      r2 = ((r2 << 3) | (r2 >>> 13)) & 0xffff;
      r3 = (r3 + k[j++] + (r2 & r1) + (~r2 & r0)) & 0xffff;
      r3 = ((r3 << 5) | (r3 >>> 11)) & 0xffff;
      if (round === 4 || round === 10) {
        r0 = (r0 + k[r3 & 63]) & 0xffff;
        r1 = (r1 + k[r0 & 63]) & 0xffff;
        r2 = (r2 + k[r1 & 63]) & 0xffff;
        r3 = (r3 + k[r2 & 63]) & 0xffff;
      }
    }
    iv0 = r0;
    iv1 = r1;
    iv2 = r2;
    iv3 = r3;
    out[off] = r0 & 0xff;
    out[off + 1] = r0 >>> 8;
    out[off + 2] = r1 & 0xff;
    out[off + 3] = r1 >>> 8;
    out[off + 4] = r2 & 0xff;
    out[off + 5] = r2 >>> 8;
    out[off + 6] = r3 & 0xff;
    out[off + 7] = r3 >>> 8;
  }
  return out;
}

/** 编码单个 `[u32 byteLen][UTF-16LE + \0]` 文本槽。 */
function encodeUtf16Slot(text, withNull = true) {
  const body = Buffer.from(withNull ? `${text}\0` : text, "utf16le");
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32LE(body.length, 0);
  body.copy(out, 4);
  return out;
}

/** 解码 `ScriptSection`（全代际均采用明文 UTF-16LE 长度前缀串）并原样保留尾部 `Material` 区块。 */
function parseScriptSection(buf) {
  if (buf.length === 0) return { scripts: [], materialTail: Buffer.alloc(0) };
  if (buf.length < 4) throw new Error(`ScriptSection 过短：${buf.length} 字节`);
  let pos = 0;
  const count = buf.readUInt32LE(pos);
  pos += 4;
  const scripts = [];
  for (let i = 0; i < count; i++) {
    if (pos + 4 > buf.length) throw new Error(`ScriptSection 第 ${i} 项名称长度越界`);
    const nameLen = buf.readUInt32LE(pos);
    pos += 4;
    if (nameLen % 2 !== 0 || pos + nameLen > buf.length) {
      throw new Error(`ScriptSection 第 ${i} 项名称字节长非法：${nameLen}`);
    }
    const nameRaw = buf.subarray(pos, pos + nameLen).toString("utf16le");
    const nameHasNull = nameRaw.endsWith("\0");
    const name = nameHasNull ? nameRaw.slice(0, -1) : nameRaw;
    pos += nameLen;

    if (pos + 4 > buf.length) throw new Error(`ScriptSection 第 ${i} 项正文长度越界`);
    const dataLen = buf.readUInt32LE(pos);
    pos += 4;
    if (dataLen % 2 !== 0 || pos + dataLen > buf.length) {
      throw new Error(`ScriptSection 第 ${i} 项（${name}）正文字节长非法：${dataLen}`);
    }
    const dataRaw = buf.subarray(pos, pos + dataLen).toString("utf16le");
    const hasNull = dataRaw.endsWith("\0");
    const text = hasNull ? dataRaw.slice(0, -1) : dataRaw;
    pos += dataLen;
    scripts.push({ name, text, nameHasNull, hasNull });
  }
  const materialTail = Buffer.from(buf.subarray(pos));
  return { scripts, materialTail };
}

/** 按原始记录顺序重编 `ScriptSection` 并原样拼接尾部 `Material` 区块。 */
function buildScriptSection(scripts, materialTail) {
  const parts = [];
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32LE(scripts.length, 0);
  parts.push(head);
  for (const item of scripts) {
    parts.push(encodeUtf16Slot(item.name, item.nameHasNull ?? true));
    parts.push(encodeUtf16Slot(item.text, item.hasNull ?? true));
  }
  if (materialTail && materialTail.length > 0) parts.push(materialTail);
  return Buffer.concat(parts);
}

/** 按 `SDTS` 加密形态对 `ProjectSection` 做对称 RC4 变换或透传。 */
function transformSdtsProject(format, buf) {
  if (format === "sdts-plain") return Buffer.from(buf);
  if (format === "sdts-rc4-old") return rc4Crypt(KEY_RC4_OLD, buf);
  if (format === "sdts-rc4-new") return rc4Crypt(KEY_RC4_NEW, buf);
  throw new Error(`不支持的 SDTS 加密形态：${format}`);
}

/** 校验无 `SDTS` 旧版头部前 172 字节布局是否合理。 */
function tryParseLegacyHeader(plainHead, totalSize) {
  if (plainHead.length < SRPG.legacyHeaderSize) return null;
  const fileVersion = plainHead.readUInt32LE(0);
  if (fileVersion < SRPG.minVersion || fileVersion > SRPG.maxVersion) return null;
  const loadRuntime = plainHead.readUInt32LE(4);
  const projectRel = plainHead.readUInt32LE(8);
  const scriptRel = plainHead.readUInt32LE(168); // 35 项段表末项指向脚本段
  const scriptOffset = SRPG.legacyHeaderSize + scriptRel;
  const projectOffset = SRPG.legacyHeaderSize + projectRel;
  if (
    scriptOffset < SRPG.legacyHeaderSize ||
    projectOffset < scriptOffset ||
    projectOffset > totalSize
  ) {
    return null;
  }
  // 将 5 个旧版段标志合成为兼容位掩码（仅供参考）
  let segments = 0;
  for (let i = 0; i < 5; i++) {
    if (plainHead.readUInt32LE(12 + i * 4) !== 0) segments |= 1 << i;
  }
  return { fileVersion, loadRuntime, segments, scriptOffset, projectOffset };
}

/**
 * 探测 `data.dts` 容器代际、加密形态与关键段偏移（仅读文件头，不解包媒体资源）。
 */
export function inspectDts(dtsPath) {
  const fd = openSync(dtsPath, "r");
  try {
    const totalSize = fstatSync(fd).size;
    if (totalSize < SRPG.sdtsHeaderPre1140) {
      throw new Error(`data.dts 体积过小：${totalSize} 字节`);
    }
    const probeLen = Math.min(totalSize, SRPG.legacyProbeBytes);
    const probe = readRangeExact(fd, 0, probeLen, "data.dts 头部");

    if (probe.readUInt32LE(0) === SRPG.sdtsMagic) {
      const encrypted = probe.readUInt32LE(4) !== 0;
      const fileVersion = probe.readUInt32LE(8);
      const loadRuntime = probe.readUInt32LE(12);
      const segments = probe.readUInt32LE(16);
      const projectRel = probe.readUInt32LE(20);
      const headerSize =
        fileVersion < SRPG.sdtsVideoVersion ? SRPG.sdtsHeaderPre1140 : SRPG.sdtsHeaderModern;
      if (totalSize < headerSize) throw new Error(`SDTS 文件短于头长 ${headerSize}`);
      const scriptRel = probe.readUInt32LE(headerSize - 4);
      const scriptOffset = headerSize + scriptRel;
      const projectOffset = headerSize + projectRel;
      if (scriptOffset < headerSize || projectOffset < scriptOffset || projectOffset > totalSize) {
        throw new Error(
          `SDTS 段偏移越界：scriptOffset=${scriptOffset}, projectOffset=${projectOffset}, totalSize=${totalSize}`,
        );
      }
      const format = !encrypted
        ? "sdts-plain"
        : fileVersion < SRPG.sdtsNewCryptVersion
          ? "sdts-rc4-old"
          : "sdts-rc4-new";
      return {
        format,
        hasSdtsMagic: true,
        encrypted,
        hasHeaderXor: false,
        fileVersion,
        loadRuntime,
        segments,
        headerSize,
        scriptOffset,
        projectOffset,
        totalSize,
      };
    }

    // 无 SDTS 魔数：旧版整包 RC2-CBC，依次试探「无头部 XOR」与「带 16B XOR」
    if (totalSize % 8 !== 0) {
      throw new Error(`无 SDTS 魔数且体积非 8 字节倍数（${totalSize}），不是合法 SRPG Studio 归档`);
    }
    const sample = probe.subarray(0, probe.length - (probe.length % 8));
    for (const hasHeaderXor of [false, true]) {
      const plainHead = rc2DecryptCbcZeroIv(
        RC2_ROUND_KEYS,
        hasHeaderXor ? xorHeader16(sample) : sample,
        false,
      );
      const parsed = tryParseLegacyHeader(plainHead, totalSize);
      if (parsed) {
        return {
          format: "legacy-rc2",
          hasSdtsMagic: false,
          encrypted: true,
          hasHeaderXor,
          fileVersion: parsed.fileVersion,
          loadRuntime: parsed.loadRuntime,
          segments: parsed.segments,
          headerSize: SRPG.legacyHeaderSize,
          scriptOffset: parsed.scriptOffset,
          projectOffset: parsed.projectOffset,
          totalSize,
        };
      }
    }
    throw new Error(
      `无法识别的 data.dts 文件头（首 4 字节 0x${probe.readUInt32LE(0).toString(16)}）`,
    );
  } finally {
    closeSync(fd);
  }
}

/**
 * 读取 `data.dts` 中的脚本段、原始 `Material` 尾块与已解密 `project.dat`。
 * `SDTS` 仅随机读取文件尾部两段，完全不加载前面数百 MB 的图形/音频资源。
 */
export function readDtsWorkPayload(dtsPath) {
  const meta = inspectDts(dtsPath);
  if (meta.hasSdtsMagic) {
    const fd = openSync(dtsPath, "r");
    try {
      const scriptBuf = readRangeExact(
        fd,
        meta.scriptOffset,
        meta.projectOffset - meta.scriptOffset,
        "ScriptSection",
      );
      const projRaw = readRangeExact(
        fd,
        meta.projectOffset,
        meta.totalSize - meta.projectOffset,
        "ProjectSection",
      );
      const { scripts, materialTail } = parseScriptSection(scriptBuf);
      const projectDat = transformSdtsProject(meta.format, projRaw);
      return {
        meta,
        scripts,
        materialTail,
        projectDat,
        minimalConfig: { fileVersion: meta.fileVersion, segments: meta.segments },
      };
    } finally {
      closeSync(fd);
    }
  }

  const encRaw = readFileSync(dtsPath);
  const plain = rc2DecryptCbcZeroIv(
    RC2_ROUND_KEYS,
    meta.hasHeaderXor ? xorHeader16(encRaw) : encRaw,
    true,
  );
  if (meta.projectOffset > plain.length) {
    throw new Error(
      `旧版归档解密后长度不足：projectOffset=${meta.projectOffset}, plain=${plain.length}`,
    );
  }
  const { scripts, materialTail } = parseScriptSection(
    plain.subarray(meta.scriptOffset, meta.projectOffset),
  );
  const projectDat = Buffer.from(plain.subarray(meta.projectOffset));
  return {
    meta,
    scripts,
    materialTail,
    projectDat,
    minimalConfig: { fileVersion: meta.fileVersion, segments: meta.segments },
  };
}

/**
 * 重建 `data.dts`：仅替换提供的 `scripts` 与/或 `projectDat`。
 * `SDTS` 流式直拷 `[headerSize .. scriptOffset)` 媒体前缀，绝不改动或截短既有图形/音频资源。
 */
export function writeDts(origPath, outPath, changes = {}) {
  assertDistinctPath(origPath, outPath);
  const meta = inspectDts(origPath);

  if (meta.hasSdtsMagic) {
    const inFd = openSync(origPath, "r");
    const outFd = openSync(outPath, "w");
    try {
      const header = readRangeExact(inFd, 0, meta.headerSize, "SDTS 头部");
      const oldScriptBuf = readRangeExact(
        inFd,
        meta.scriptOffset,
        meta.projectOffset - meta.scriptOffset,
        "ScriptSection",
      );
      let newScriptBuf = oldScriptBuf;
      if (changes.scripts !== undefined) {
        const { materialTail } = parseScriptSection(oldScriptBuf);
        newScriptBuf = buildScriptSection(changes.scripts, changes.materialTail ?? materialTail);
      }

      const newProjBuf =
        changes.projectDat !== undefined
          ? transformSdtsProject(meta.format, toBuffer(changes.projectDat, "projectDat"))
          : readRangeExact(
              inFd,
              meta.projectOffset,
              meta.totalSize - meta.projectOffset,
              "ProjectSection",
            );

      const newProjectOffset = meta.scriptOffset + newScriptBuf.length;
      header.writeUInt32LE(newProjectOffset - meta.headerSize, 20); // 更新 ProjectSection 相对偏移
      writeAllExact(outFd, header);

      // 流式直拷未修改的媒体前缀 [headerSize .. scriptOffset)
      const chunk = Buffer.allocUnsafe(SRPG.copyChunkSize);
      let pos = meta.headerSize;
      while (pos < meta.scriptOffset) {
        const toRead = Math.min(chunk.length, meta.scriptOffset - pos);
        const n = readSync(inFd, chunk, 0, toRead, pos);
        if (n !== toRead) throw new Error(`流式拷贝媒体前缀短读：pos=${pos}`);
        writeAllExact(outFd, chunk.subarray(0, n));
        pos += n;
      }

      writeAllExact(outFd, newScriptBuf);
      writeAllExact(outFd, newProjBuf);
      return {
        format: meta.format,
        newProjectOffset,
        totalSize: newProjectOffset + newProjBuf.length,
      };
    } finally {
      closeSync(inFd);
      closeSync(outFd);
    }
  }

  // 旧版无 SDTS：解密、替换脚本与项目段、更新头偏移 @8 后重加密
  const encRaw = readFileSync(origPath);
  const plain = rc2DecryptCbcZeroIv(
    RC2_ROUND_KEYS,
    meta.hasHeaderXor ? xorHeader16(encRaw) : encRaw,
    true,
  );
  const prefix = Buffer.from(plain.subarray(0, meta.scriptOffset));
  const oldScriptBuf = plain.subarray(meta.scriptOffset, meta.projectOffset);
  let newScriptBuf = oldScriptBuf;
  if (changes.scripts !== undefined) {
    const { materialTail } = parseScriptSection(oldScriptBuf);
    newScriptBuf = buildScriptSection(changes.scripts, changes.materialTail ?? materialTail);
  }
  const newProjBuf =
    changes.projectDat !== undefined
      ? toBuffer(changes.projectDat, "projectDat")
      : plain.subarray(meta.projectOffset);

  const newProjectOffset = meta.scriptOffset + newScriptBuf.length;
  prefix.writeUInt32LE(newProjectOffset - SRPG.legacyHeaderSize, 8);
  const rebuiltPlain = Buffer.concat([prefix, newScriptBuf, newProjBuf]);
  let encrypted = rc2EncryptCbcZeroIv(RC2_ROUND_KEYS, rebuiltPlain);
  if (meta.hasHeaderXor) encrypted = xorHeader16(encrypted);
  writeFileSync(outPath, encrypted);
  return {
    format: meta.format,
    newProjectOffset,
    totalSize: encrypted.length,
  };
}

/**
 * 落盘只读门禁：直接回读落盘 `outPath`，断言媒体前缀逐字节零改动、`Material` 尾块一致，
 * 并校验脚本段与 `project.dat` 严格命中预期。
 */
export function verifyDts(outPath, origPath, expected = {}) {
  const origMeta = inspectDts(origPath);
  const outMeta = inspectDts(outPath);
  if (outMeta.format !== origMeta.format || outMeta.fileVersion !== origMeta.fileVersion) {
    throw new Error(
      `归档头不匹配：orig=${origMeta.format}/v${origMeta.fileVersion}, out=${outMeta.format}/v${outMeta.fileVersion}`,
    );
  }
  if (outMeta.scriptOffset !== origMeta.scriptOffset) {
    throw new Error(
      `ScriptSection 起始偏移发生意外漂移：${origMeta.scriptOffset} -> ${outMeta.scriptOffset}`,
    );
  }

  let origPayload;
  let outPayload;
  if (origMeta.hasSdtsMagic) {
    const origPrefixHash = sha256FileRange(origPath, origMeta.headerSize, origMeta.scriptOffset);
    const outPrefixHash = sha256FileRange(outPath, outMeta.headerSize, outMeta.scriptOffset);
    if (origPrefixHash !== outPrefixHash) {
      throw new Error(`媒体资源前缀哈希不一致：orig=${origPrefixHash}, out=${outPrefixHash}`);
    }
    origPayload = readDtsWorkPayload(origPath);
    outPayload = readDtsWorkPayload(outPath);
  } else {
    // 旧版整包仅解密一次，同时校验媒体前缀并拆出脚本与项目段，避免重复整包解密
    const origEnc = readFileSync(origPath);
    const outEnc = readFileSync(outPath);
    const origPlain = rc2DecryptCbcZeroIv(
      RC2_ROUND_KEYS,
      origMeta.hasHeaderXor ? xorHeader16(origEnc) : origEnc,
      true,
    );
    const outPlain = rc2DecryptCbcZeroIv(
      RC2_ROUND_KEYS,
      outMeta.hasHeaderXor ? xorHeader16(outEnc) : outEnc,
      true,
    );
    if (
      !origPlain
        .subarray(SRPG.legacyHeaderSize, origMeta.scriptOffset)
        .equals(outPlain.subarray(SRPG.legacyHeaderSize, outMeta.scriptOffset))
    ) {
      throw new Error("旧版归档媒体资源前缀存在非预期字节改动");
    }
    const origSec = parseScriptSection(
      origPlain.subarray(origMeta.scriptOffset, origMeta.projectOffset),
    );
    const outSec = parseScriptSection(
      outPlain.subarray(outMeta.scriptOffset, outMeta.projectOffset),
    );
    origPayload = { ...origSec, projectDat: origPlain.subarray(origMeta.projectOffset) };
    outPayload = { ...outSec, projectDat: outPlain.subarray(outMeta.projectOffset) };
  }

  if (!origPayload.materialTail.equals(outPayload.materialTail)) {
    throw new Error("Material 尾块字节与原归档不一致");
  }

  if (expected.scripts !== undefined) {
    if (outPayload.scripts.length !== expected.scripts.length) {
      throw new Error(
        `脚本数量不匹配：期望 ${expected.scripts.length}，实际 ${outPayload.scripts.length}`,
      );
    }
    for (let i = 0; i < expected.scripts.length; i++) {
      const exp = expected.scripts[i];
      const act = outPayload.scripts[i];
      if (exp.name !== act.name || exp.text !== act.text) {
        throw new Error(`脚本回读不一致（索引 ${i}，${exp.name}）`);
      }
    }
  } else {
    if (outPayload.scripts.length !== origPayload.scripts.length) {
      throw new Error("未声明改动脚本，但脚本数量发生变化");
    }
    for (let i = 0; i < origPayload.scripts.length; i++) {
      if (
        origPayload.scripts[i].name !== outPayload.scripts[i].name ||
        origPayload.scripts[i].text !== outPayload.scripts[i].text
      ) {
        throw new Error(`未声明改动脚本，但 ${origPayload.scripts[i].name} 内容发生变化`);
      }
    }
  }

  if (expected.projectDat !== undefined) {
    const expHash =
      typeof expected.projectDat === "string"
        ? expected.projectDat
        : sha256Buffer(toBuffer(expected.projectDat, "expected.projectDat"));
    const actHash = sha256Buffer(outPayload.projectDat);
    if (actHash !== expHash) {
      throw new Error(`project.dat 回读哈希不匹配：期望 ${expHash}，实际 ${actHash}`);
    }
  } else if (!outPayload.projectDat.equals(origPayload.projectDat)) {
    throw new Error("未声明改动 project.dat，但项目段字节发生变化");
  }

  return {
    format: outMeta.format,
    fileVersion: outMeta.fileVersion,
    scriptCount: outPayload.scripts.length,
    projectSize: outPayload.projectDat.length,
    totalSize: outMeta.totalSize,
  };
}

/**
 * 探测 `localization.dat`：区分 16 字节全零占位与 `16B XOR + RC2-CBC` 加密的 `SDAT` 清单。
 */
export function inspectLocalizationDat(filePath) {
  const raw = readFileSync(filePath);
  if (raw.length === 16 && raw.every((b) => b === 0)) {
    return { kind: "empty-placeholder", scripts: [], plainSize: 0 };
  }
  const plain = rc2DecryptCbcZeroIv(RC2_ROUND_KEYS, xorHeader16(raw), true);
  if (plain.length < 4 || plain.readUInt32LE(0) !== SRPG.sdatMagic) {
    throw new Error(`localization.dat 解密后缺少 SDAT 魔数（长度 ${plain.length}）`);
  }
  // 扫描 SDAT 内部声明的 UTF-16LE 脚本文件名清单
  const scripts = scanProjectUtf16Slots(plain.subarray(8)).map((s) => s.text);
  return { kind: "sdat-manifest", scripts, plainSize: plain.length };
}

/**
 * 解密并解析 `language.dat`（`16B XOR + RC2-CBC` + `<II (count, type)` + UTF-16LE 槽表）。
 */
export function readLanguageDat(filePath) {
  const raw = readFileSync(filePath);
  const plain = rc2DecryptCbcZeroIv(RC2_ROUND_KEYS, xorHeader16(raw), true);
  if (plain.length < 8) throw new Error(`language.dat 解密后过短：${plain.length} 字节`);
  const count = plain.readUInt32LE(0);
  const type = plain.readUInt32LE(4);
  let pos = 8;
  const entries = [];
  for (let index = 0; index < count; index++) {
    if (pos + 4 > plain.length) throw new Error(`language.dat 第 ${index} 槽长度头越界`);
    const offset = pos;
    const byteLen = plain.readUInt32LE(pos);
    pos += 4;
    if (byteLen % 2 !== 0 || pos + byteLen > plain.length) {
      throw new Error(`language.dat 第 ${index} 槽字节长非法：${byteLen}`);
    }
    const textRaw = plain.subarray(pos, pos + byteLen).toString("utf16le");
    const hasNull = textRaw.endsWith("\0");
    entries.push({ index, offset, text: hasNull ? textRaw.slice(0, -1) : textRaw, hasNull });
    pos += byteLen;
  }
  if (pos !== plain.length) {
    throw new Error(`language.dat 末尾未对齐：解析至 ${pos}，实际明文长度 ${plain.length}`);
  }
  return { count, type, plainSize: plain.length, entries };
}

/** 归一化 `updates`（支持 Map、普通对象或 `{ index, text }[]`）为 `Map<number, string>`。 */
function normalizeIndexUpdates(updates) {
  const map = new Map();
  if (updates instanceof Map) {
    for (const [k, v] of updates.entries()) map.set(Number(k), String(v));
  } else if (Array.isArray(updates)) {
    for (const item of updates) map.set(Number(item.index), String(item.text));
  } else if (updates && typeof updates === "object") {
    for (const [k, v] of Object.entries(updates)) map.set(Number(k), String(v));
  } else {
    throw new TypeError("updates 必须为 Map、对象或 { index, text } 数组");
  }
  return map;
}

/**
 * 按槽位索引局部写回 `language.dat` 并重新执行 `RC2-CBC + 16B XOR` 落盘。
 */
export function writeLanguageDat(origPath, outPath, updates) {
  assertDistinctPath(origPath, outPath);
  const parsed = readLanguageDat(origPath);
  const patchMap = normalizeIndexUpdates(updates);
  for (const idx of patchMap.keys()) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= parsed.count) {
      throw new Error(`language.dat 槽位索引越界：${idx}（总槽数 ${parsed.count}）`);
    }
  }

  const head = Buffer.allocUnsafe(8);
  head.writeUInt32LE(parsed.count, 0);
  head.writeUInt32LE(parsed.type, 4);
  const parts = [head];
  for (const entry of parsed.entries) {
    const nextText = patchMap.has(entry.index) ? patchMap.get(entry.index) : entry.text;
    parts.push(encodeUtf16Slot(nextText, entry.hasNull));
  }
  const rebuilt = Buffer.concat(parts);
  const encrypted = xorHeader16(rc2EncryptCbcZeroIv(RC2_ROUND_KEYS, rebuilt));
  writeFileSync(outPath, encrypted);
  return { count: parsed.count, changed: patchMap.size, totalSize: encrypted.length };
}

/**
 * 落盘只读门禁：重新解密 `language.dat` 断言总槽数、声明修改槽与全部未改槽 100% 精确一致。
 */
export function verifyLanguageDat(outPath, origPath, updates) {
  const orig = readLanguageDat(origPath);
  const out = readLanguageDat(outPath);
  const patchMap = normalizeIndexUpdates(updates);
  if (out.count !== orig.count || out.type !== orig.type) {
    throw new Error(
      `language.dat 头字段不匹配：orig=(${orig.count},${orig.type}), out=(${out.count},${out.type})`,
    );
  }
  for (let i = 0; i < orig.count; i++) {
    const expected = patchMap.has(i) ? patchMap.get(i) : orig.entries[i].text;
    if (out.entries[i].text !== expected) {
      throw new Error(`language.dat 第 ${i} 槽回读不匹配`);
    }
  }
  return { count: out.count, verifiedChanged: patchMap.size };
}

/** 检查 UTF-16LE 文本是否不含非法控制符或孤立代理项。 */
function isValidSlotText(text) {
  if (!text || !text.isWellFormed()) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return false;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return false;
  }
  return true;
}

/**
 * 扫描 `project.dat`（或任意二进制段）中的 `[u32 byteLen][UTF-16LE + \0]` 文本槽。
 * 用于现代版 `-c` 漏导出差集补漏，以及旧版/失步降级提取。
 */
export function scanProjectUtf16Slots(projectBuf, options = {}) {
  const buf = toBuffer(projectBuf, "projectBuf");
  const minChars = options.minChars ?? 1;
  const maxByteLen = options.maxByteLen ?? 65536;
  const results = [];
  let pos = 0;
  while (pos + 6 <= buf.length) {
    const byteLen = buf.readUInt32LE(pos);
    if (
      byteLen >= (minChars + 1) * 2 &&
      byteLen <= maxByteLen &&
      byteLen % 2 === 0 &&
      pos + 4 + byteLen <= buf.length &&
      buf.readUInt16LE(pos + 4 + byteLen - 2) === 0
    ) {
      const text = buf.subarray(pos + 4, pos + 4 + byteLen - 2).toString("utf16le");
      if (isValidSlotText(text)) {
        results.push({ offset: pos, end: pos + 4 + byteLen, byteLen, text });
        pos += 4 + byteLen;
        continue;
      }
    }
    pos += 1;
  }
  return results;
}

/**
 * 局部替换 `project.dat` 中的 UTF-16LE 长度前缀文本槽（不修改输入 Buffer）。
 *
 * 每项支持两种定位方式：
 * - 精确偏移：`{ offset, original, replacement }`（校验原偏移处字节严格匹配，支持任意顺序传入）；
 * - 顺序重定位：`{ original, replacement, minOffset? }`（用于 `-a` 之后对漏导出槽二次定位，须按 `project.dat` 出现顺序传入）。
 */
export function patchProjectUtf16Slots(projectBuf, edits) {
  const buf = toBuffer(projectBuf, "projectBuf");
  if (!Array.isArray(edits)) throw new TypeError("edits 必须为数组");
  if (edits.length === 0) return { buffer: Buffer.from(buf), applied: 0, delta: 0 };

  const resolved = [];
  let cursor = 0;
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (typeof edit.original !== "string" || typeof edit.replacement !== "string") {
      throw new TypeError(`第 ${i} 项编辑缺少 original/replacement 字符串`);
    }
    const oldSlot = encodeUtf16Slot(edit.original, true);
    const newSlot = encodeUtf16Slot(edit.replacement, true);
    let offset;
    if (typeof edit.offset === "number") {
      offset = edit.offset;
      if (offset < 0 || offset + oldSlot.length > buf.length) {
        throw new Error(`第 ${i} 项偏移越界：offset=${offset}, len=${oldSlot.length}`);
      }
      if (!buf.subarray(offset, offset + oldSlot.length).equals(oldSlot)) {
        throw new Error(`第 ${i} 项在偏移 ${offset} 处原槽字节不匹配`);
      }
    } else {
      const searchFrom = Math.max(cursor, edit.minOffset ?? 0);
      offset = buf.indexOf(oldSlot, searchFrom);
      if (offset === -1) {
        throw new Error(`第 ${i} 项在偏移 ${searchFrom} 之后未找到精确文本槽`);
      }
      cursor = offset + oldSlot.length;
    }
    resolved.push({ offset, end: offset + oldSlot.length, newSlot });
  }

  // 按起始偏移升序排序并检查无重叠，再一次切片拼接
  resolved.sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < resolved.length; i++) {
    if (resolved[i].offset < resolved[i - 1].end) {
      throw new Error(
        `文本槽编辑区间重叠：[${resolved[i - 1].offset}, ${resolved[i - 1].end}) 与 ${resolved[i].offset}`,
      );
    }
  }

  const parts = [];
  let prev = 0;
  let delta = 0;
  for (const item of resolved) {
    if (item.offset > prev) parts.push(buf.subarray(prev, item.offset));
    parts.push(item.newSlot);
    delta += item.newSlot.length - (item.end - item.offset);
    prev = item.end;
  }
  if (prev < buf.length) parts.push(buf.subarray(prev));
  return { buffer: Buffer.concat(parts), applied: resolved.length, delta };
}
