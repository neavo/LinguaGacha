/**
 * Selene / Selene-Lue KCAP（.Pack）归档底层确定性读写与独立校验原语。
 * 零外部依赖（仅用 Node 内置模块）、不引用其他技能脚本，可整文件随 `.generic` 打包自包含。
 * 支持早期 80B 明文目录与 Beta 1.0.5～1.0.8 的 84B 目录（含加密标记与 64 KiB 有符号 MT19937 密钥流）。
 */
import zlib from "node:zlib";

// ---------------------------------------------------------------------------
// 常量定义
// ---------------------------------------------------------------------------

const KCAP = Object.freeze({
  magic: Buffer.from("KCAP", "ascii"), // 归档 4 字节魔数（"PACK" 倒序）
  headerSize: 8, // 文件头长度：4B 魔数 + 4B 成员数
  nameSize: 64, // 目录成员路径定长字段（零填充大写 CP932 相对路径）
  entrySize80: 80, // 早期明文版目录项长度：64B 路径 + 4*u32
  entrySize84: 84, // Beta 1.0.5～1.0.8 目录项长度：64B 路径 + 5*u32（末尾为加密标记）
  keystreamSize: 65536, // 引擎原生 XOR 密钥流周期长度（64 KiB）
  minPasswordBytes: 8, // 引擎口令最小字节数，低于该值自动回退默认口令
  defaultPassword: "Selene.Default.Password", // Selene.dll 内置默认回退口令
});

// Selene::Math::CRandom 使用的有符号 32 位算术右移（sar）版 MT19937 常数。
const MT = Object.freeze({
  n: 624, // 状态向量长度
  m: 397, // 旋转步进偏移
  matrixA: 0x9908b0df, // 线性反馈常向量
  upperMask: 0x80000000, // 最高符号位掩码
  lowerMask: 0x7fffffff, // 低 31 位掩码
  initMult: 1812433253, // 种子递推乘数
  temperB: 0x9d2c5680, // Tempering 掩码 B
  temperC: 0xefc60000, // Tempering 掩码 C
});

const DECODER_CP932 = new TextDecoder("shift_jis"); // 成员路径 CP932 解码器（全模块复用）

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

/** 计算标准 IEEE 802.3 CRC32（无符号 32 位整数）。 */
export function crc32(input) {
  return zlib.crc32(toBuffer(input, "crc32 输入")) >>> 0;
}

/** 将成员路径规范化为大写反斜杠形式，与 Selene 引擎查找口径一致。 */
function normalizeMemberName(name) {
  return String(name).replaceAll("/", "\\").toUpperCase();
}

/** 校验并归一化 64 KiB 周期 XOR 密钥流。 */
function validateKeystream(keystream) {
  const ks = toBuffer(keystream, "keystream");
  if (ks.length !== KCAP.keystreamSize) {
    throw new Error(`密钥流长度必须为 ${KCAP.keystreamSize} 字节，实际为 ${ks.length}`);
  }
  return ks;
}

/**
 * 按指定目录项长度（80B 或 84B）尝试解析完整目录表：
 * 逐项验证路径非空、flag 合法、偏移不越界、nameCrc32 升序且实算一致；失败返回 null。
 */
function tryParseEntries(buf, count, entrySize) {
  const dataStart = KCAP.headerSize + count * entrySize;
  if (dataStart > buf.length) return null;

  const hasFlag = entrySize === KCAP.entrySize84; // 仅 84B 目录含成员加密标记
  const entries = [];
  let minOffset = Infinity; // 数据区最小偏移，用于判断是否与目录紧邻闭合
  let prevHash = -1; // 上一项 nameCrc32，用于校验引擎二分查找依赖的升序约束

  for (let i = 0; i < count; i++) {
    const base = KCAP.headerSize + i * entrySize;
    const nameField = buf.subarray(base, base + KCAP.nameSize);
    const nulPos = nameField.indexOf(0);
    const nameLen = nulPos === -1 ? KCAP.nameSize : nulPos;
    if (nameLen === 0) return null;

    const rawName = nameField.subarray(0, nameLen);
    const nameCrc32 = buf.readUInt32LE(base + 64);
    const dataCrc32 = buf.readUInt32LE(base + 68);
    const offset = buf.readUInt32LE(base + 72);
    const size = buf.readUInt32LE(base + 76);
    const flag = hasFlag ? buf.readUInt32LE(base + 80) : 0;

    if (hasFlag && flag !== 0 && flag !== 1) return null;
    if (offset < dataStart || offset + size > buf.length) return null;
    if (nameCrc32 < prevHash) return null;
    if (zlib.crc32(rawName) >>> 0 !== nameCrc32) return null;

    prevHash = nameCrc32;
    if (offset < minOffset) minOffset = offset;

    entries.push({
      index: i,
      name: DECODER_CP932.decode(rawName),
      rawName: Buffer.from(rawName),
      nameField: Buffer.from(nameField),
      nameCrc32,
      dataCrc32,
      offset,
      size,
      flag,
    });
  }

  // 原版 KCAP 数据区紧接目录表，优先要求首偏移精确闭合；append 后的单成员包允许非紧邻回退。
  const exactClosure = count === 0 || minOffset === dataStart;
  return {
    exactClosure,
    archive: {
      buf,
      entrySize,
      hasFlag,
      count,
      dataStart,
      fileSize: buf.length,
      entries,
    },
  };
}

// ---------------------------------------------------------------------------
// 1. 归档识别与解析
// ---------------------------------------------------------------------------

/** 判断缓冲区是否以 `KCAP` 魔数开头。 */
export function isKcap(input) {
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) return false;
  if (input.length < KCAP.headerSize) return false;
  return (
    input[0] === KCAP.magic[0] &&
    input[1] === KCAP.magic[1] &&
    input[2] === KCAP.magic[2] &&
    input[3] === KCAP.magic[3]
  );
}

/**
 * 解析 KCAP 归档目录，自动识别 80B（早期明文版）与 84B（含加密标记版）布局。
 * 校验目录偏移边界、nameCrc32 升序与实算值，结构不闭合直接抛错。
 */
export function readKcap(input) {
  const buf = toBuffer(input, "KCAP 归档");
  if (!isKcap(buf)) throw new Error("文件头不是合法的 KCAP 魔数");

  const count = buf.readUInt32LE(4);
  if (count === 0) {
    if (buf.length !== KCAP.headerSize) {
      throw new Error(`空 KCAP 归档长度异常：期望 ${KCAP.headerSize}，实际 ${buf.length}`);
    }
    return {
      buf,
      entrySize: KCAP.entrySize84,
      hasFlag: true,
      count: 0,
      dataStart: KCAP.headerSize,
      fileSize: buf.length,
      entries: [],
    };
  }

  const parsed84 = tryParseEntries(buf, count, KCAP.entrySize84);
  if (parsed84?.exactClosure) return parsed84.archive;
  const parsed80 = tryParseEntries(buf, count, KCAP.entrySize80);
  if (parsed80?.exactClosure) return parsed80.archive;
  if (parsed84) return parsed84.archive;
  if (parsed80) return parsed80.archive;

  throw new Error(`无法按 80B 或 84B 目录格式闭合 KCAP 归档（count=${count}, size=${buf.length}）`);
}

/** 按路径查找成员（忽略大小写与正反斜杠差异）；不存在返回 null。 */
export function findKcapEntry(archive, memberName) {
  const target = normalizeMemberName(memberName);
  return archive.entries.find((entry) => normalizeMemberName(entry.name) === target) ?? null;
}

// ---------------------------------------------------------------------------
// 2. 64 KiB 周期 XOR 密钥流派生、恢复与成员读取
// ---------------------------------------------------------------------------

/**
 * 按 Selene.dll 原生算法派生 65,536 字节周期 XOR 密钥流。
 * 口令字节数低于 8 时按引擎行为回退默认口令 `Selene.Default.Password`。
 * JS 的 `>>` 为 32 位有符号算术右移，精确匹配 Selene::Math::CRandom 的 x86 `sar` 指令。
 */
export function deriveKeystream(password = "") {
  let rawPw; // 原始口令字节
  if (typeof password === "string") {
    for (let i = 0; i < password.length; i++) {
      if (password.charCodeAt(i) > 0x7f) {
        throw new Error("非 ASCII 口令请直接传入原始字节 Buffer/Uint8Array，避免编码截断");
      }
    }
    rawPw = Buffer.from(password, "ascii");
  } else {
    rawPw = toBuffer(password, "password");
  }
  const pw =
    rawPw.length < KCAP.minPasswordBytes ? Buffer.from(KCAP.defaultPassword, "ascii") : rawPw;

  const mt = new Int32Array(MT.n); // 有符号 32 位 MT19937 状态向量
  mt[0] = (zlib.crc32(pw) >>> 0) | 0;
  for (let i = 1; i < MT.n; i++) {
    const prev = mt[i - 1];
    mt[i] = (Math.imul(MT.initMult, prev ^ (prev >> 30)) + i) | 0;
  }

  let idx = MT.n; // 下一待消费状态下标，初始置满以在首次取值前触发 twist
  /** 推进 MT19937 状态向量一整轮（有符号算术右移版）。 */
  const twist = () => {
    for (let i = 0; i < MT.n; i++) {
      const y = (mt[i] & MT.upperMask) | (mt[(i + 1) % MT.n] & MT.lowerMask);
      mt[i] = mt[(i + MT.m) % MT.n] ^ (y >> 1) ^ ((y & 1) !== 0 ? MT.matrixA | 0 : 0);
    }
    idx = 0;
  };

  const out = Buffer.allocUnsafe(KCAP.keystreamSize);
  for (let i = 0; i < KCAP.keystreamSize; i++) {
    if (idx >= MT.n) twist();
    let y = mt[idx++];
    y ^= y >> 11;
    y ^= (y << 7) & MT.temperB;
    y ^= (y << 15) & MT.temperC;
    y ^= y >> 18;
    out[i] = ((y >>> 16) & 0xff) ^ pw[i % pw.length];
  }
  return out;
}

/**
 * 利用连续 65,536 字节全零明文区（如未压缩 32bpp TGA 透明底部）无损恢复偏移 0 对齐的完整密钥流。
 * 适用于口令在 EXE 内动态拼接、难以静态提取时的解密兜底。
 */
export function recoverKeystreamFromZeroBlock(encryptedMemberBuf, zeroBlockOffset) {
  const raw = toBuffer(encryptedMemberBuf, "加密成员数据");
  if (
    !Number.isInteger(zeroBlockOffset) ||
    zeroBlockOffset < 0 ||
    zeroBlockOffset + KCAP.keystreamSize > raw.length
  ) {
    throw new Error(
      `全零块范围越界：offset=${zeroBlockOffset}, 需要 ${KCAP.keystreamSize} 字节, 实际成员长度 ${raw.length}`,
    );
  }
  const ks = Buffer.allocUnsafe(KCAP.keystreamSize);
  for (let i = 0; i < KCAP.keystreamSize; i++) {
    ks[(zeroBlockOffset + i) & 0xffff] = raw[zeroBlockOffset + i];
  }
  return ks;
}

/** 使用 65,536 字节周期密钥流对缓冲区执行 XOR 加解密。 */
export function xorWithKeystream(input, keystream, startOffset = 0) {
  const buf = toBuffer(input, "待加解密数据");
  const ks = validateKeystream(keystream);
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i] ^ ks[(startOffset + i) & 0xffff];
  }
  return out;
}

/** 读取指定成员的明文字节；80B 包或 `flag === 0` 直接返回，加密成员须提供 64 KiB 密钥流。 */
export function readKcapEntry(archive, entry, keystream = null) {
  const raw = archive.buf.subarray(entry.offset, entry.offset + entry.size);
  if (entry.flag === 0) return Buffer.from(raw);
  if (!keystream) {
    throw new Error(
      `成员 ${entry.name} 已加密（flag=${entry.flag}），请传入由 deriveKeystream 或已知明文恢复的 64 KiB 密钥流`,
    );
  }
  return xorWithKeystream(raw, keystream, 0);
}

// ---------------------------------------------------------------------------
// 3. 归档写回与独立只读校验
// ---------------------------------------------------------------------------

/** 校验替换表并转换为 `entry.index -> 明文 Buffer` 映射，拦截不存在或重复指定的成员。 */
function normalizeReplacements(archive, replacements) {
  const entriesIter =
    replacements instanceof Map ? replacements.entries() : Object.entries(replacements ?? {});
  const map = new Map();
  for (const [name, data] of entriesIter) {
    const target = findKcapEntry(archive, name);
    if (!target) throw new Error(`待替换成员不存在于 KCAP 目录：${name}`);
    if (map.has(target.index)) throw new Error(`待替换成员重复指定：${target.name}`);
    map.set(target.index, toBuffer(data, `替换数据(${target.name})`));
  }
  return map;
}

/** 按归档版本与加密选项编码单个替换成员的落盘载荷及目录 flag。 */
function encodeReplacementBody(archive, entry, plainBuf, encryptOpt, keystream) {
  if (!archive.hasFlag) {
    if (encryptOpt === true) throw new Error("80B 早期 KCAP 不支持加密标记，无法加密写回");
    return { body: plainBuf, flag: 0 };
  }
  // 84B 包：未显式要求加密时默认走 flag=0 明文通道（Beta 1.0.5～1.0.8 均实证支持跳过解密）。
  const shouldEncrypt = encryptOpt === true || (encryptOpt === "preserve" && entry.flag !== 0);
  if (!shouldEncrypt) return { body: plainBuf, flag: 0 };
  if (!keystream) {
    throw new Error(`成员 ${entry.name} 要求加密写回，但未提供 64 KiB keystream`);
  }
  return { body: xorWithKeystream(plainBuf, keystream, 0), flag: 1 };
}

/** 将单条目录记录写入输出缓冲区（保持原始 64B 名称字段与 nameCrc32 不变）。 */
function writeDirectoryRecord(out, entrySize, index, entry, dataCrc32, offset, size, flag) {
  const base = KCAP.headerSize + index * entrySize;
  entry.nameField.copy(out, base);
  out.writeUInt32LE(entry.nameCrc32, base + 64);
  out.writeUInt32LE(dataCrc32 >>> 0, base + 68);
  out.writeUInt32LE(offset >>> 0, base + 72);
  out.writeUInt32LE(size >>> 0, base + 76);
  if (entrySize === KCAP.entrySize84) out.writeUInt32LE(flag >>> 0, base + 80);
}

/**
 * 写回 KCAP 归档（保持原目录顺序与 nameCrc32 二分序不变）。
 *
 * @param {ReturnType<typeof readKcap>} archive 解析后的归档对象（含原始字节 `buf`）
 * @param {Map<string, Buffer>|Record<string, Buffer>} replacements 成员名 -> 新明文字节
 * @param {object} [options]
 * @param {"repack"|"append"} [options.mode="repack"]
 *   - "repack"：按原物理顺序紧凑重封，未改成员原样透传密文/明文，零改动与等长改写均保原偏移；
 *   - "append"：完整保留原文件前缀，仅将改动成员追尾并更新目录偏移，适合超大加密包局部替换。
 * @param {boolean|"preserve"} [options.encrypt=false] 84B 包写回加密策略（默认 false 走明文 flag=0）
 * @param {Buffer|Uint8Array|null} [options.keystream=null] 加密写回所需的 64 KiB 密钥流
 */
export function writeKcap(archive, replacements, options = {}) {
  const src = archive.buf;
  const mode = options.mode ?? "repack";
  const encryptOpt = options.encrypt ?? false;
  const keystream = options.keystream ? validateKeystream(options.keystream) : null;
  const replaceMap = normalizeReplacements(archive, replacements);

  if (mode === "append") {
    const encoded = []; // 待追尾成员载荷列表
    let extraBytes = 0; // 追尾总字节数
    for (const [index, plain] of replaceMap) {
      const entry = archive.entries[index];
      const { body, flag } = encodeReplacementBody(archive, entry, plain, encryptOpt, keystream);
      encoded.push({ entry, body, flag });
      extraBytes += body.length;
    }

    const out = Buffer.allocUnsafe(src.length + extraBytes);
    src.copy(out, 0);
    let cursor = src.length;
    for (const { entry, body, flag } of encoded) {
      body.copy(out, cursor);
      writeDirectoryRecord(
        out,
        archive.entrySize,
        entry.index,
        entry,
        zlib.crc32(body) >>> 0,
        cursor,
        body.length,
        flag,
      );
      cursor += body.length;
    }
    return out;
  }

  if (mode !== "repack") {
    throw new Error(`不支持的 writeKcap 模式：${String(mode)}（仅支持 repack / append）`);
  }

  // 按原物理偏移升序重排数据区，保证零改动往返逐字节一致、等长改写零位移。
  const byPhysicalOrder = [...archive.entries].sort(
    (a, b) => a.offset - b.offset || a.index - b.index,
  );
  const planned = Array.from({ length: archive.count }); // 按目录下标暂存每项最终载荷与元数据
  let totalDataSize = 0;

  for (const entry of byPhysicalOrder) {
    const plain = replaceMap.get(entry.index);
    if (plain === undefined) {
      const raw = src.subarray(entry.offset, entry.offset + entry.size);
      planned[entry.index] = { body: raw, dataCrc32: entry.dataCrc32, flag: entry.flag };
      totalDataSize += raw.length;
    } else {
      const { body, flag } = encodeReplacementBody(archive, entry, plain, encryptOpt, keystream);
      planned[entry.index] = { body, dataCrc32: zlib.crc32(body) >>> 0, flag };
      totalDataSize += body.length;
    }
  }

  const out = Buffer.allocUnsafe(archive.dataStart + totalDataSize);
  KCAP.magic.copy(out, 0);
  out.writeUInt32LE(archive.count, 4);

  let cursor = archive.dataStart;
  for (const entry of byPhysicalOrder) {
    const item = planned[entry.index];
    item.body.copy(out, cursor);
    writeDirectoryRecord(
      out,
      archive.entrySize,
      entry.index,
      entry,
      item.dataCrc32,
      cursor,
      item.body.length,
      item.flag,
    );
    cursor += item.body.length;
  }
  return out;
}

/**
 * 独立只读校验器：直接检查落盘 KCAP 字节的目录完整性、二分序、数据区不重叠、CRC32 与未改成员字节一致。
 */
export function verifyKcap(outInput, originalInput = null, options = {}) {
  const outBuf = toBuffer(outInput, "待校验 KCAP 归档");
  const outArc = readKcap(outBuf);
  const checkDataCrc = options.checkDataCrc ?? true;

  const byOffset = [...outArc.entries].sort((a, b) => a.offset - b.offset || a.index - b.index);
  for (let i = 0; i < byOffset.length; i++) {
    const cur = byOffset[i];
    if (i > 0) {
      const prev = byOffset[i - 1];
      if (prev.offset + prev.size > cur.offset) {
        throw new Error(
          `成员数据区重叠：${prev.name}[${prev.offset}..${prev.offset + prev.size}) 与 ${cur.name}[${cur.offset}..${cur.offset + cur.size})`,
        );
      }
    }
    if (checkDataCrc) {
      const actualCrc = zlib.crc32(outBuf.subarray(cur.offset, cur.offset + cur.size)) >>> 0;
      if (actualCrc !== cur.dataCrc32) {
        throw new Error(
          `成员 ${cur.name} 的 dataCrc32 不一致：目录 ${cur.dataCrc32}，实算 ${actualCrc}`,
        );
      }
    }
  }

  let unchangedCount = 0; // 与原包字节及加密标记完全一致的未改成员数
  const changedNames = []; // 实际发生变化的已声明成员名列表
  if (originalInput !== null) {
    const origBuf = toBuffer(originalInput, "原始 KCAP 归档");
    const origArc = readKcap(origBuf);
    if (origArc.entrySize !== outArc.entrySize || origArc.count !== outArc.count) {
      throw new Error(
        `KCAP 目录形态改变：原 (${origArc.entrySize}B, ${origArc.count} 项)，现 (${outArc.entrySize}B, ${outArc.count} 项)`,
      );
    }

    const expectedChanged = new Set(
      (options.expectedChangedNames ?? []).map((name) => normalizeMemberName(name)),
    );
    const seenExpected = new Set(); // 已在目录中命中的声明修改成员集合

    for (let i = 0; i < origArc.count; i++) {
      const a = origArc.entries[i];
      const b = outArc.entries[i];
      if (a.name !== b.name || a.nameCrc32 !== b.nameCrc32) {
        throw new Error(`目录第 ${i} 项名称或哈希变化：原 ${a.name}，现 ${b.name}`);
      }
      const norm = normalizeMemberName(a.name);
      const rawA = origBuf.subarray(a.offset, a.offset + a.size);
      const rawB = outBuf.subarray(b.offset, b.offset + b.size);
      const same = a.flag === b.flag && rawA.equals(rawB);

      if (expectedChanged.has(norm)) {
        seenExpected.add(norm);
        if (!same) changedNames.push(b.name);
      } else {
        if (!same) throw new Error(`未声明修改的成员发生字节或标记变化：${b.name}`);
        unchangedCount++;
      }
    }

    for (const norm of expectedChanged) {
      if (!seenExpected.has(norm)) throw new Error(`声明修改的成员不存在于归档目录：${norm}`);
    }
  }

  return {
    ok: true,
    entrySize: outArc.entrySize,
    count: outArc.count,
    unchangedCount,
    changedNames,
  };
}
