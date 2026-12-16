/**
 * 吉里吉里 Z 商业二进制脚本确定性读写与校验原语（`PSB` v3 剧本与 `TJS2100` 字节码）。
 * 仅依赖 Node 内置模块，与 `kirikiri.mjs` 互不导入，仅在作品含 PSB 或 `TJS2100` 时按需随 `.generic` 打包。
 * 所有写回接口均保持输入只读并返回全新 `Buffer`。
 */
import { isDeepStrictEqual } from "node:util";

const PSB = Object.freeze({
  magic: Buffer.from([0x50, 0x53, 0x42, 0x00]), // 4 字节 PSB 魔数（PSB\0）
  supportedVersion: 3, // 实证支持的 PSB v3 剧本格式
  adlerMod: 65521, // Adler-32 素数模数
  headerSize: 44, // v3 头长：4B magic + 4B version + 8*4B 偏移表 + 4B header Adler-32
  arrayBaseTag: 12, // 变长无符号整型向量宽度基址（tag = 12 + byteWidth）
  typeNull0: 0, // 空值标记 0
  typeNull: 1, // 标准 null 标记
  typeTrue: 2, // 布尔 true
  typeFalse: 3, // 布尔 false
  typeIntZero: 4, // 整数 0（零字节载荷）
  typeIntMin: 5, // 5..12 对应 1..8 字节小端有符号整数
  typeIntMax: 12, // 8 字节小端有符号整数（int64）
  typeStrMin: 21, // 21..24 对应 1..4 字节字符串表下标
  typeStrMax: 24, // 4 字节字符串表下标
  typeResMin: 25, // 25..28 对应 1..4 字节资源块下标
  typeResMax: 28, // 4 字节资源块下标
  typeFloatZero: 29, // 浮点数 0.0（零字节载荷）
  typeFloat32: 30, // IEEE-754 float32
  typeFloat64: 31, // IEEE-754 float64
  typeList: 32, // 有序数组容器
  typeObject: 33, // 键值字典容器（键按 nameId 升序）
});

const TJS2100 = Object.freeze({
  magic: Buffer.from("TJS2100\0", "ascii"), // 8 字节预编译 TJS2 字节码魔数
  dataTag: "DATA", // 常量数据区标识
  objectsTag: "OBJS", // 字节码对象区标识
  dataOffset: 12, // 块长度从标识起算，包含标识和长度字段。
  headerSize: 20, // 8B magic + 4B fileSize + 4B "DATA" + 4B dataChunkSize
  prefixTableWidths: Object.freeze([1, 2, 4, 8, 8]), // 字符串表前 5 个定宽常量区字节宽（byte/short/int32/int64/double，各按 4B 对齐）
});

/** 将 Buffer 或 Uint8Array 归一化为 Buffer，拦截非法输入类型。 */
function toBuffer(input, label) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new Error(`${label} 必须是 Buffer 或 Uint8Array`);
}

/** 只校验 `header[8..40)` 的 32 字节偏移表，累加结束后取模即可。 */
function headerChecksum(buf) {
  let a = 1;
  let b = 0;
  for (const byte of buf.subarray(8, 40)) {
    a += byte;
    b += a;
  }
  return (((b % PSB.adlerMod) << 16) | (a % PSB.adlerMod)) >>> 0;
}

/** 计算无符号整数所需的最短小端字节宽（1..4 字节）。 */
function uintWidth(value) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`PSB 无符号整型越界：${value}`);
  }
  if (value < 0x100) return 1;
  if (value < 0x10000) return 2;
  if (value < 0x1000000) return 3;
  return 4;
}

/** 读取 PSB 变长无符号整型向量：`[12+countWidth, count, 12+elemWidth, elem...]`。 */
function readPsbVector(buf, pos) {
  if (pos >= buf.length) throw new Error(`PSB 向量在偏移 ${pos} 越界`);
  const countWidth = buf[pos++] - PSB.arrayBaseTag;
  if (countWidth < 1 || countWidth > 4) {
    throw new Error(`PSB 向量计数宽度非法：${countWidth}（偏移 ${pos - 1}）`);
  }
  if (pos + countWidth >= buf.length) throw new Error(`PSB 向量长度字段在偏移 ${pos} 截断`);
  const count = buf.readUIntLE(pos, countWidth);
  pos += countWidth;
  const elemWidth = buf[pos++] - PSB.arrayBaseTag;
  if (elemWidth < 1 || elemWidth > 4) {
    throw new Error(`PSB 向量元素宽度非法：${elemWidth}（偏移 ${pos - 1}）`);
  }
  const end = pos + count * elemWidth;
  if (end > buf.length) throw new Error(`PSB 向量数据越界：需要 ${end}，总长 ${buf.length}`);
  const values = [];
  for (let i = 0; i < count; i++) {
    values.push(buf.readUIntLE(pos + i * elemWidth, elemWidth));
  }
  return { values, next: end };
}

/** 编码 PSB 变长无符号整型向量（使用最短紧凑字节宽）。 */
function encodePsbVector(values) {
  const countWidth = uintWidth(values.length);
  let maxVal = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > maxVal) maxVal = values[i];
  }
  const elemWidth = uintWidth(maxVal);
  const out = Buffer.allocUnsafe(1 + countWidth + 1 + values.length * elemWidth);
  let p = 0;
  out[p++] = PSB.arrayBaseTag + countWidth;
  out.writeUIntLE(values.length, p, countWidth);
  p += countWidth;
  out[p++] = PSB.arrayBaseTag + elemWidth;
  for (let i = 0; i < values.length; i++) {
    out.writeUIntLE(values[i], p, elemWidth);
    p += elemWidth;
  }
  return out;
}

/** 编码 PSB 标量值（null / boolean / number / string）。 */
function encodePsbScalar(value, stringPool, stringIndexMap) {
  if (value === null) return Buffer.from([PSB.typeNull]);
  if (typeof value === "boolean") return Buffer.from([value ? PSB.typeTrue : PSB.typeFalse]);
  if (typeof value === "string") {
    let idx = stringIndexMap.get(value);
    if (idx === undefined) {
      idx = stringPool.length;
      stringPool.push(value);
      stringIndexMap.set(value, idx);
    }
    const w = uintWidth(idx);
    const out = Buffer.allocUnsafe(1 + w);
    out[0] = PSB.typeStrMin - 1 + w;
    out.writeUIntLE(idx, 1, w);
    return out;
  }
  // `-0` 保留浮点符号位，避免编码成整数 `0` 后导致 `Object.is` / `isDeepStrictEqual` 校验不闭合。
  if (!Number.isInteger(value) || Object.is(value, -0)) {
    const out = Buffer.allocUnsafe(9);
    out[0] = PSB.typeFloat64;
    out.writeDoubleLE(value, 1);
    return out;
  }
  if (value === 0) return Buffer.from([PSB.typeIntZero]);
  // 一至四字节使用最短有符号宽度，更大的安全整数统一写入八字节。
  const magnitude = value < 0 ? -value - 1 : value; // 去掉符号位后需要存储的有效数值。
  const width = magnitude < 0x80000000 ? uintWidth(magnitude * 2) : 8;
  const out = Buffer.allocUnsafe(1 + width);
  out[0] = PSB.typeIntZero + width;
  if (width === 8) out.writeBigInt64LE(BigInt(value), 1);
  else out.writeIntLE(value, 1, width);
  return out;
}

// PSB v3

/** 数组按下标定位，字典先读名称编号。两者的偏移都相对于最后一个向量的末尾。 */
function readChildren(buf, ptr, names) {
  const ids = buf[ptr] === PSB.typeObject ? readPsbVector(buf, ptr + 1) : null;
  const offsets = readPsbVector(buf, ids?.next ?? ptr + 1);
  if (ids && ids.values.length !== offsets.values.length)
    throw new Error(`PSB 对象键值数不匹配（偏移 ${ptr}）`);
  const children = new Map();
  for (const [i, offset] of offsets.values.entries()) {
    const key = ids ? names[ids.values[i]] : i;
    if (key === undefined || children.has(key)) throw new Error(`PSB 字典键无效（偏移 ${ptr}）`);
    children.set(key, offsets.next + offset);
  }
  return children;
}

/** 按魔数与最小头长判断输入是否为 PSB 二进制文件。 */
export function isPsb(input) {
  const buf = toBuffer(input, "isPsb 输入");
  return buf.length >= PSB.headerSize && buf.subarray(0, 4).equals(PSB.magic);
}

/**
 * 解析 PSB v3 文件，返回完整头部、Double-Array Trie 名称表、字符串表与带原始偏移信息的节点树。
 * 业务脚本提取文本时可对 `parsed.root` 调用 `psbToPlain()` 获取干净的普通 JS 对象。
 */
export function readPsb(input) {
  const buf = toBuffer(input, "readPsb 输入");
  if (!isPsb(buf)) {
    throw new Error("无效的 PSB 文件头（期望 PSB\\0 且长度至少 44 字节）");
  }
  const version = buf.readUInt32LE(4);
  if (version !== PSB.supportedVersion) {
    throw new Error(`暂不支持 PSB v${version}（仅支持实证的 PSB v${PSB.supportedVersion}）`);
  }

  const headerFields = []; // 偏移 8..40 依次存放 8 个 uint32 段偏移/头长
  for (let i = 0; i < 8; i++) headerFields.push(buf.readUInt32LE(8 + i * 4));
  const [
    headerLen,
    namesOffset,
    strOffsetsOffset,
    strDataOffset,
    chunkOffsetsOffset,
    chunkLensOffset,
    chunkDataOffset,
    rootOffset,
  ] = headerFields;

  const expectedHeaderHash = buf.readUInt32LE(40); // header[8..40] 的 Adler-32 校验和
  const actualHeaderHash = headerChecksum(buf);
  if (actualHeaderHash !== expectedHeaderHash) {
    throw new Error(
      `PSB 头部 Adler-32 校验失败：期望 0x${expectedHeaderHash.toString(16)}，实际 0x${actualHeaderHash.toString(16)}`,
    );
  }
  if (headerLen !== PSB.headerSize) {
    throw new Error(`PSB v3 头部长度异常：${headerLen}（期望 ${PSB.headerSize}）`);
  }

  // 写回会整体平移资源区，所有切片边界都必须落在文件内且按段排列。
  if (!(
    headerLen <= namesOffset &&
    namesOffset < rootOffset &&
    rootOffset < strOffsetsOffset &&
    strOffsetsOffset < strDataOffset &&
    strDataOffset <= chunkOffsetsOffset &&
    chunkOffsetsOffset <= chunkLensOffset &&
    chunkLensOffset <= chunkDataOffset &&
    chunkDataOffset <= buf.length
  )) {
    throw new Error(
      `PSB v3 段偏移越界或顺序异常（names=${namesOffset}, root=${rootOffset}, strOffs=${strOffsetsOffset}, strData=${strDataOffset}, chunks=${chunkOffsetsOffset}/${chunkLensOffset}/${chunkDataOffset}, size=${buf.length}）`,
    );
  }

  // 解析 Double-Array Trie 名称表（沿 parent 逆向回溯字符字节）
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const baseVec = readPsbVector(buf, namesOffset);
  const parentVec = readPsbVector(buf, baseVec.next);
  const keysVec = readPsbVector(buf, parentVec.next);
  const names = keysVec.values.map((keyNode) => {
    const bytes = [];
    for (let cur = parentVec.values[keyNode]; cur !== 0; cur = parentVec.values[cur]) {
      const parent = parentVec.values[cur];
      const byte = cur - baseVec.values[parent];
      if (!(byte >= 0 && byte <= 255) || bytes.length >= parentVec.values.length) {
        throw new Error(`PSB 名称表的父节点越界或循环引用：${keyNode}`);
      }
      bytes.push(byte);
    }
    bytes.reverse();
    return decoder.decode(Buffer.from(bytes));
  });
  const nameToId = new Map(names.map((n, idx) => [n, idx]));

  // 解析 UTF-8 NUL 终止字符串表
  const strOffVec = readPsbVector(buf, strOffsetsOffset);
  if (strOffVec.next !== strDataOffset) {
    throw new Error(
      `PSB 字符串偏移表尾部 ${strOffVec.next} 与 strDataOffset=${strDataOffset} 不连续`,
    );
  }
  const stringData = buf.subarray(strDataOffset, chunkOffsetsOffset);
  const strings = strOffVec.values.map((relOff, idx) => {
    const nul = stringData.indexOf(0, relOff);
    if (nul < 0) throw new Error(`PSB 字符串 #${idx} 缺少 NUL 终止符`);
    return decoder.decode(stringData.subarray(relOff, nul));
  });

  // 保留文件绝对偏移，同时禁止截断的节点从后面的字符串表借字节。
  const tree = buf.subarray(0, strOffsetsOffset);
  /** 仅容器记录不可枚举的原始偏移，供写回定位子节点切片。 */
  function decodeNode(ptr) {
    if (ptr >= strOffsetsOffset) throw new Error(`PSB 节点偏移越界：${ptr}`);
    const ty = tree[ptr];
    const p = ptr + 1;
    if (ty === PSB.typeNull0 || ty === PSB.typeNull) return null;
    if (ty === PSB.typeTrue) return true;
    if (ty === PSB.typeFalse) return false;
    if (ty === PSB.typeIntZero) return 0;
    if (ty >= PSB.typeIntMin && ty <= PSB.typeIntMax) {
      const byteLen = ty - PSB.typeIntZero; // 5..12 -> 1..8 字节有符号整型
      if (p + byteLen > tree.length) throw new Error(`PSB 整型节点在偏移 ${ptr} 截断`);
      if (byteLen > 6) {
        // 7 字节按符号位扩展至 8 字节再读 BigInt，防止越界多读 1 字节
        let big;
        if (byteLen === 8) {
          big = tree.readBigInt64LE(p);
        } else {
          const pad = Buffer.alloc(8, (tree[p + byteLen - 1] & 0x80) !== 0 ? 0xff : 0x00);
          tree.copy(pad, 0, p, p + byteLen);
          big = pad.readBigInt64LE(0);
        }
        if (big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)) {
          return Number(big);
        }
        return {
          __psbRaw: true,
          rawHex: tree.subarray(ptr, p + byteLen).toString("hex"), // 与偏移无关的值指纹，供 verifyPsb 校验
          ptr,
          end: p + byteLen,
        };
      }
      return tree.readIntLE(p, byteLen);
    }
    if (ty >= PSB.typeStrMin && ty <= PSB.typeStrMax) {
      const w = ty - PSB.typeStrMin + 1; // 21..24 -> 1..4 字节字符串下标
      const idx = tree.readUIntLE(p, w);
      if (idx >= strings.length) throw new Error(`PSB 字符串下标越界：${idx}`);
      return { __psbType: "string", index: idx, value: strings[idx], ptr, end: p + w };
    }
    if (ty >= PSB.typeResMin && ty <= PSB.typeResMax) {
      const w = ty - PSB.typeResMin + 1; // 25..28 -> 1..4 字节资源下标
      const idx = tree.readUIntLE(p, w);
      return { __psbType: "resource", index: idx, ptr, end: p + w };
    }
    if (ty === PSB.typeFloatZero) return 0;
    if (ty === PSB.typeFloat32) return tree.readFloatLE(p);
    if (ty === PSB.typeFloat64) return tree.readDoubleLE(p);
    if (ty === PSB.typeList || ty === PSB.typeObject) {
      const children = readChildren(tree, ptr, names);
      const node =
        ty === PSB.typeList
          ? Array.from(children.values(), decodeNode)
          : Object.fromEntries(Array.from(children, ([key, offset]) => [key, decodeNode(offset)]));
      Object.defineProperty(node, "__psbPtr", { value: ptr });
      return node;
    }
    throw new Error(`未知的 PSB 值类型 0x${ty.toString(16)}（偏移 ${ptr}）`);
  }

  return {
    buf,
    version,
    header: {
      headerLen,
      namesOffset,
      strOffsetsOffset,
      strDataOffset,
      chunkOffsetsOffset,
      chunkLensOffset,
      chunkDataOffset,
      rootOffset,
    },
    names,
    nameToId,
    strings,
    root: decodeNode(rootOffset),
  };
}

/** 将 `readPsb()` 解析出的节点树递归转为干净的纯 JS 值（解包字符串引用与偏移无关大整型）。 */
export function psbToPlain(node) {
  if (node === null || typeof node !== "object") return node;
  if (node.__psbType === "string") return node.value;
  if (node.__psbType === "resource") return { __resourceIndex: node.index };
  if (node.__psbRaw) return { __psbInt64Hex: node.rawHex };
  if (Array.isArray(node)) return node.map(psbToPlain);
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, psbToPlain(value)]));
}

/** 路径只穿过实际容器。重复指定同一标量时，以最后一次写入为准。 */
function resolveChanges(parsed, changes) {
  const unique = new Map();
  for (const { path, value } of changes) {
    if (!Array.isArray(path) || !path.length) throw new Error("PSB 变更需要非空路径数组");
    const label = JSON.stringify(path);
    if (
      value !== null &&
      typeof value !== "boolean" &&
      typeof value !== "string" &&
      !(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))
    ) {
      throw new Error(`PSB 仅支持标量写入，数值须有限且整数不能丢失精度：${label}`);
    }
    if (typeof value === "string" && value.includes("\0"))
      throw new Error(`PSB 字符串不能含 NUL：${label}`);
    let node = parsed.root;
    for (const [i, key] of path.entries()) {
      if (node?.__psbPtr == null) throw new Error(`PSB 路径经过非容器节点：${label}`);
      if (Array.isArray(node)) {
        if (!Number.isInteger(key) || key < 0 || key >= node.length)
          throw new Error(`PSB 数组下标越界：${label}`);
      } else if (
        !parsed.nameToId.has(key) ||
        (!Object.hasOwn(node, key) && i !== path.length - 1)
      ) {
        throw new Error(`PSB 路径不存在：${label}`);
      }
      node = Object.hasOwn(node, key) ? node[key] : undefined;
    }
    if (node?.__psbPtr != null) throw new Error(`PSB 不能用标量覆盖整个容器：${label}`);
    if (Object.is(psbToPlain(node), value)) unique.delete(label);
    else unique.set(label, { path, value });
  }
  return unique;
}

/**
 * 按 `[{ path: (string | number)[], value: string | number | boolean | null }]` 写回标量。
 * 变更按路径分组，原树保持只读。共享同一偏移的两条路径可以分别翻译。
 */
export function writePsb(parsed, mutations = []) {
  if (!parsed || !Buffer.isBuffer(parsed.buf) || !parsed.header) {
    throw new Error("writePsb 需要由 readPsb() 返回的解析对象");
  }
  if (!Array.isArray(mutations)) {
    throw new Error("writePsb 的 mutations 必须是数组");
  }
  const { buf, header, names, nameToId, strings, root } = parsed;
  const changes = resolveChanges(parsed, mutations);
  if (!changes.size) return Buffer.from(buf);

  const edits = new Map(); // 分支是下一级更改，叶子是最终标量。
  for (const { path, value } of changes.values()) {
    let branch = edits;
    for (const key of path.slice(0, -1)) {
      if (!branch.has(key)) branch.set(key, new Map());
      branch = branch.get(key);
    }
    branch.set(path.at(-1), value);
  }
  const pool = strings.slice();
  const indices = new Map(strings.map((s, i) => [s, i]));

  /** 用物理顺序找切片终点，用逻辑顺序写子节点。偏移允许重复和乱序。 */
  function emitContainer(node, end, branch) {
    const ptr = node.__psbPtr;
    const children = readChildren(buf, ptr, names);
    const starts = [...new Set(children.values())].sort((a, b) => a - b);
    const ends = new Map(starts.map((start, i) => [start, starts[i + 1] ?? end]));
    const keys = [...children.keys()];
    if (!Array.isArray(node)) {
      for (const key of branch.keys()) if (!children.has(key)) keys.push(key);
      keys.sort((a, b) => nameToId.get(a) - nameToId.get(b));
    }
    const offsets = [];
    const parts = [];
    let size = 0;
    for (const key of keys) {
      const start = children.get(key);
      const change = branch.get(key);
      let bytes;
      if (change === undefined) {
        bytes = buf.subarray(start, ends.get(start)); // 未修改的数字也要保留原始类型和宽度。
      } else if (change instanceof Map) {
        bytes = emitContainer(node[key], ends.get(start), change);
      } else {
        bytes = encodePsbScalar(change, pool, indices);
      }
      offsets.push(size);
      parts.push(bytes);
      size += bytes.length;
    }
    const prefix = [buf.subarray(ptr, ptr + 1)];
    if (!Array.isArray(node)) prefix.push(encodePsbVector(keys.map((key) => nameToId.get(key))));
    return Buffer.concat([...prefix, encodePsbVector(offsets), ...parts]);
  }

  const body = emitContainer(root, header.strOffsetsOffset, edits);
  // 保留原字符串池的共享偏移、对齐和字节，只追加译文。
  const offsets = readPsbVector(buf, header.strOffsetsOffset).values;
  const data = [buf.subarray(header.strDataOffset, header.chunkOffsetsOffset)];
  let size = data[0].length;
  for (const text of pool.slice(strings.length)) {
    offsets.push(size);
    const bytes = Buffer.from(text + "\0", "utf8");
    data.push(bytes);
    size += bytes.length;
  }
  const vector = encodePsbVector(offsets);
  const prefix = Buffer.from(buf.subarray(0, header.rootOffset)); // 头部与名称表
  const strOffsetsOffset = prefix.length + body.length;
  const strDataOffset = strOffsetsOffset + vector.length;
  const delta = strDataOffset + size - header.chunkOffsetsOffset; // 资源区整体平移。
  prefix.writeUInt32LE(strOffsetsOffset, 16);
  prefix.writeUInt32LE(strDataOffset, 20);
  prefix.writeUInt32LE(header.chunkOffsetsOffset + delta, 24);
  prefix.writeUInt32LE(header.chunkLensOffset + delta, 28);
  prefix.writeUInt32LE(header.chunkDataOffset + delta, 32);
  prefix.writeUInt32LE(headerChecksum(prefix), 40);
  return Buffer.concat([prefix, body, vector, ...data, buf.subarray(header.chunkOffsetsOffset)]);
}

/** 将差异值压缩为简短可读文本，避免报错打印整棵子树。 */
function formatDiffValue(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
}

/** 仅在校验失败时定位首个差异路径，用于生成可读错误上下文。 */
function findFirstDiffPath(actual, expected, path = []) {
  if (Object.is(actual, expected)) return null;
  if (
    actual == null ||
    expected == null ||
    typeof actual !== "object" ||
    typeof expected !== "object" ||
    Array.isArray(actual) !== Array.isArray(expected)
  ) {
    return { path: path.slice(), actual, expected };
  }
  if (Array.isArray(actual)) {
    const len = Math.max(actual.length, expected.length);
    for (let i = 0; i < len; i++) {
      path.push(i);
      const diff = findFirstDiffPath(actual[i], expected[i], path);
      path.pop();
      if (diff) return diff;
    }
    return null;
  }
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  for (const key of keys) {
    path.push(key);
    const hasA = Object.hasOwn(actual, key);
    const hasE = Object.hasOwn(expected, key);
    const diff =
      !hasA || !hasE
        ? {
            path: path.slice(),
            actual: hasA ? actual[key] : undefined,
            expected: hasE ? expected[key] : undefined,
          }
        : findFirstDiffPath(actual[key], expected[key], path);
    path.pop();
    if (diff) return diff;
  }
  return null;
}

/** 从成品独立解码。传入原件时，在原树的普通值副本上应用 `expectedChanges`，再核对整树和资源区。 */
export function verifyPsb(outInput, origInput = null, options = {}) {
  const out = readPsb(outInput);
  if (origInput != null) {
    const orig = readPsb(origInput);
    const expected = psbToPlain(orig.root);
    for (const { path, value } of resolveChanges(orig, options.expectedChanges ?? []).values()) {
      let parent = expected;
      for (const key of path.slice(0, -1)) parent = parent[key];
      Object.defineProperty(parent, path.at(-1), { value, enumerable: true });
    }
    const actual = psbToPlain(out.root);
    if (!isDeepStrictEqual(actual, expected)) {
      const diff = findFirstDiffPath(actual, expected);
      const detail = diff
        ? `（首处差异路径 ${JSON.stringify(diff.path)}：期望 ${formatDiffValue(diff.expected)}，实际 ${formatDiffValue(diff.actual)}）`
        : "";
      throw new Error(`PSB 节点发生意外变动或声明的译文未写入${detail}`);
    }
    const a = orig.header;
    const b = out.header;
    const delta = b.chunkOffsetsOffset - a.chunkOffsetsOffset;
    if (
      b.chunkLensOffset - a.chunkLensOffset !== delta ||
      b.chunkDataOffset - a.chunkDataOffset !== delta ||
      !out.buf.subarray(b.chunkOffsetsOffset).equals(orig.buf.subarray(a.chunkOffsetsOffset))
    ) {
      throw new Error("PSB 资源区发生意外变动");
    }
  }
  return { version: out.version, nameCount: out.names.length, stringCount: out.strings.length };
}

// TJS2100

/** 按魔数与最小头长判断输入是否为 `TJS2100` 预编译字节码。 */
export function isTjs2100(input) {
  const buf = toBuffer(input, "isTjs2100 输入");
  return buf.length >= TJS2100.headerSize && buf.subarray(0, 8).equals(TJS2100.magic);
}

/** 解析 `TJS2100` 字节码的 `DATA` 字符串常量池，返回字符串数组与字节区间 `[start, end)`。 */
export function readTjs2100Strings(input) {
  const buf = toBuffer(input, "readTjs2100Strings 输入");
  if (!isTjs2100(buf)) {
    throw new Error("无效的 TJS2100 文件头（期望 TJS2100\\0）");
  }
  const fileSize = buf.readUInt32LE(8); // 偏移 8：文件总字节长
  const dataTag = buf.toString("ascii", TJS2100.dataOffset, 16); // 偏移 12："DATA"
  const dataSize = buf.readUInt32LE(16); // 包含 `DATA` 标识与长度字段。
  if (dataTag !== TJS2100.dataTag) {
    throw new Error(`TJS2100 缺少 DATA 块标识：实际为 ${JSON.stringify(dataTag)}`);
  }
  if (fileSize !== buf.length) {
    throw new Error(`TJS2100 头记录文件长度 ${fileSize} 与实际长度 ${buf.length} 不符`);
  }
  const dataEnd = TJS2100.dataOffset + dataSize;
  if (
    dataEnd + 8 > buf.length ||
    buf.toString("ascii", dataEnd, dataEnd + 4) !== TJS2100.objectsTag ||
    dataEnd + buf.readUInt32LE(dataEnd + 4) !== buf.length
  ) {
    throw new Error("TJS2100 的 DATA 长度、OBJS 起点或末尾与文件不符");
  }

  let p = TJS2100.headerSize;
  for (const width of TJS2100.prefixTableWidths) {
    if (p + 4 > dataEnd) throw new Error(`TJS2100 定宽常量区在偏移 ${p} 截断`);
    const count = buf.readUInt32LE(p);
    p += 4 + Math.ceil((count * width) / 4) * 4; // 每个常量表载荷尾部按 4 字节对齐
    if (p > dataEnd) throw new Error(`TJS2100 定宽常量区越界：p=${p}, dataEnd=${dataEnd}`);
  }

  const start = p; // 字符串常量表起点（含 4B count）
  if (p + 4 > dataEnd) throw new Error(`TJS2100 字符串计数在偏移 ${p} 截断`);
  const count = buf.readUInt32LE(p);
  p += 4;
  const strings = [];
  for (let i = 0; i < count; i++) {
    if (p + 4 > dataEnd) throw new Error(`TJS2100 字符串 #${i} 长度字段截断`);
    const charLen = buf.readUInt32LE(p); // UTF-16LE 码元数
    p += 4;
    const byteLen = charLen * 2;
    const padded = Math.ceil(byteLen / 4) * 4; // 奇数长度串尾部补 2B 零对齐至 4 字节
    if (p + padded > dataEnd) {
      throw new Error(`TJS2100 字符串 #${i} 越界（charLen=${charLen}）`);
    }
    strings.push(buf.toString("utf16le", p, p + byteLen));
    p += padded;
  }

  return { strings, start, end: p, dataSize, dataEnd };
}

/**
 * 重写 `TJS2100` 字节码的常量字符串池，保持前后定宽常量表与 `OBJS` 字节码段逐字节原样不变。
 * `replacements` 支持：`string[]`（全量替换数组）或 `Map<number, string>`（按索引局部替换）。
 */
export function writeTjs2100Strings(input, replacements) {
  const buf = toBuffer(input, "writeTjs2100Strings 输入");
  const parsed = readTjs2100Strings(buf);
  const nextStrings = parsed.strings;
  if (Array.isArray(replacements)) {
    if (replacements.length !== nextStrings.length) throw new Error("TJS2100 字符串数组长度不符");
  } else if (!(replacements instanceof Map)) {
    throw new Error("TJS2100 替换值须为 string[] 或 Map<number, string>");
  }

  let changed = false;
  for (const [idx, value] of replacements.entries()) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= nextStrings.length)
      throw new Error(`TJS2100 字符串索引越界：${idx}`);
    if (typeof value !== "string") throw new Error(`TJS2100 字符串 #${idx} 必须是 string`);
    changed ||= nextStrings[idx] !== value;
    nextStrings[idx] = value;
  }
  if (!changed) return Buffer.from(buf);

  // 字符串总数固定，保留原计数字段。奇数个 UTF-16 码元需补两个零字节。
  const parts = [buf.subarray(0, parsed.start + 4)];
  for (const text of nextStrings) {
    const record = Buffer.alloc(4 + Math.ceil(text.length / 2) * 4);
    record.writeUInt32LE(text.length);
    record.write(text, 4, "utf16le");
    parts.push(record);
  }
  parts.push(buf.subarray(parsed.end));
  const out = Buffer.concat(parts);
  const delta = out.length - buf.length;
  out.writeUInt32LE(out.length, 8); // 刷新文件总长
  out.writeUInt32LE(parsed.dataSize + delta, 16); // 刷新 DATA 块长度
  return out;
}

/**
 * 独立只读校验落盘 `TJS2100` 字节码：
 * - 验证头长度、DATA 块长度与全部字符串；
 * - 对照原件时，只有 `expectedChangedIndices` 中的字符串可变，表外常量和 `OBJS` 必须逐字节一致。
 */
export function verifyTjs2100(outInput, origInput = null, options = {}) {
  const outBuf = toBuffer(outInput, "verifyTjs2100 输出");
  const outParsed = readTjs2100Strings(outBuf);

  if (origInput != null) {
    const origBuf = toBuffer(origInput, "verifyTjs2100 原件");
    const origParsed = readTjs2100Strings(origBuf);
    if (outParsed.strings.length !== origParsed.strings.length) {
      throw new Error(
        `verifyTjs2100 字符串总数变动：原 ${origParsed.strings.length}，现 ${outParsed.strings.length}`,
      );
    }
    if (
      !outBuf
        .subarray(TJS2100.headerSize, outParsed.start)
        .equals(origBuf.subarray(TJS2100.headerSize, origParsed.start))
    ) {
      throw new Error("verifyTjs2100 检测到字符串表之前的定宽常量区发生污染");
    }
    if (!outBuf.subarray(outParsed.end).equals(origBuf.subarray(origParsed.end))) {
      throw new Error("verifyTjs2100 检测到字符串表之后的 OBJS/尾段字节发生污染");
    }
    const allowed = new Set(options.expectedChangedIndices ?? []);
    for (const idx of allowed) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= outParsed.strings.length)
        throw new Error(`TJS2100 声明的索引越界：${idx}`);
    }
    for (const [i, text] of outParsed.strings.entries()) {
      if (text !== origParsed.strings[i] && !allowed.has(i))
        throw new Error(`TJS2100 未声明修改的字符串索引 #${i}`);
    }
  }

  return { stringCount: outParsed.strings.length, fileSize: outBuf.length };
}
