"""Unity Addressables catalog.json (1.x) 与 catalog.bin / catalog.hash (2.x) 读写及独立校验原语。"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import struct
import zlib
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any

from UnityPy.files.BundleFile import BundleFile
from UnityPy.streams import EndianBinaryReader

CATALOG_BIN_MAGIC = 0x0DE38942  # Addressables 2.x ContentCatalogData 二进制魔数。
_SUPPORTED_BIN_VERSIONS = frozenset((1, 2))  # 已实证兼容的 catalog.bin 结构体版本。
_BIN_OPTIONS_CRC_OFFSET = 8  # SerializedData 中 crc/bundleSize 起始偏移。
_HASH128_BYTES = 16  # Unity Hash128 原始字节长度。
_INVALID = 0xFFFFFFFF  # BinaryStorageBuffer 空偏移哨兵值。
_FLAG_UNICODE = 0x80000000  # 字符串偏移高位标志：1 为 UTF-16LE，0 为 ASCII。
_FLAG_DYNAMIC = 0x40000000  # 字符串偏移高位标志：1 为链表分段拼接字符串。
_CLEAR_MASK = 0x3FFFFFFF  # 清除字符串高位标志后的真实字节偏移掩码。

_JSON_OBJECT_TAG = 7  # 1.x m_ExtraDataString 中 JsonObject 类型标记。
_JSON_ENTRY_HEADER_BYTES = 4  # m_EntryDataString 头部 u32 计数长度。
_JSON_ENTRY_STRIDE = 28  # m_EntryDataString 单条记录长度（7 个 int32）。
_JSON_DATA_INDEX_OFFSET = 16  # 单条记录内第 5 个 int32（dataIndex）的字节偏移。

_RUNTIME_PREFIX_RE = re.compile(
    r"^\{[^}]+\}[\\/]"
)  # 剥离 {UnityEngine.AddressableAssets.Addressables.RuntimePath}/ 等运行时前缀。


class _CrcProbeBundle(BundleFile):
    """仅解压 UnityFS 块流以计算 Addressables m_Crc，跳过内部资产反序列化。"""

    def __init__(self, reader: EndianBinaryReader) -> None:
        """初始化探测归档并触发 BundleFile 解析流程。"""
        self._uncompressed_crc: int | None = None
        super().__init__(reader, None)

    def read_fs(self, reader: EndianBinaryReader):
        """截获解压拼接后的全部块流并计算无符号 32 位 zlib.crc32。"""
        dirs, blocks_reader = super().read_fs(reader)
        self._uncompressed_crc = zlib.crc32(blocks_reader.bytes) & 0xFFFFFFFF
        return dirs, blocks_reader

    def read_files(self, blocks_reader: Any, m_DirectoryInfo: Any) -> None:
        """跳过 SerializedFile 与对象解析，避免无关反序列化开销。"""


def _read_bytes(source: str | Path | bytes) -> bytes:
    """将文件路径或字节对象统一读取为不可变 bytes。"""
    return (
        Path(source).read_bytes() if isinstance(source, (str, Path)) else bytes(source)
    )


def bundle_crc32(source: str | Path | bytes) -> int:
    """计算 Addressables m_Crc：UnityFS 解压拼接全部块流后的 zlib.crc32。"""
    probe = _CrcProbeBundle(EndianBinaryReader(_read_bytes(source)))
    if probe._uncompressed_crc is None:
        raise ValueError(f"不支持非 UnityFS 归档的 CRC 计算：{probe.signature}")
    return probe._uncompressed_crc


def catalog_hash(raw: bytes) -> str:
    """计算 Addressables 2.x catalog.hash（Unity Hash128.Compute = SpookyHash V2 128-bit LE）。"""
    import spookyhash  # 按需延迟导入，纯 1.x 项目不强依赖 spookyhash。

    return spookyhash.hash128(raw).to_bytes(_HASH128_BYTES, "little").hex()


def _detect_hash_algo(raw: bytes, expected_hex: str) -> str:
    """对照原 catalog 与原 .hash 确认哈希算法，兼容 1.x MD5 与 2.x SpookyHash V2。"""
    norm = expected_hex.strip().lower()
    if hashlib.md5(raw).hexdigest() == norm:
        return "md5"
    try:
        if catalog_hash(raw) == norm:
            return "spooky"
    except ModuleNotFoundError as exc:
        raise RuntimeError(
            "校验或更新 SpookyHash catalog.hash 需安装 spookyhash>=2.1.2"
        ) from exc
    raise ValueError(
        f"原 catalog.hash 与原 catalog 内容不匹配或算法未知：{expected_hex}"
    )


def _compute_hash(raw: bytes, algo: str) -> str:
    """按已识别的算法（md5 或 spooky）计算 catalog 哈希串。"""
    if algo == "md5":
        return hashlib.md5(raw).hexdigest()
    if algo == "spooky":
        return catalog_hash(raw)
    raise ValueError(f"未知的 catalog.hash 算法：{algo}")


def _norm_rel(internal_id: str) -> str:
    """去除 Addressables 运行时路径变量前缀并统一为正斜杠相对路径。"""
    return _RUNTIME_PREFIX_RE.sub("", internal_id).replace("\\", "/")


def _bin_read_auto_str(buf: bytes, sid: int) -> str | None:
    """读取 BinaryStorageBuffer 的单个定长字符串（长度存于数据区前 4 字节）。"""
    if sid == _INVALID:
        return None
    off = sid & _CLEAR_MASK
    length = struct.unpack_from("<I", buf, off - 4)[0]  # 块前置字节长度。
    raw = buf[off : off + length]
    return raw.decode("utf-16-le" if (sid & _FLAG_UNICODE) else "ascii")


def _bin_read_str(buf: bytes, sid: int, sep: str = "") -> str | None:
    """读取 BinaryStorageBuffer 字符串，自动展开 _FLAG_DYNAMIC 逆序分段链表。"""
    if sid == _INVALID:
        return None
    if not (sid & _FLAG_DYNAMIC):
        return _bin_read_auto_str(buf, sid)
    parts: list[str] = []
    cur = sid
    while cur != _INVALID:
        # 动态字符串节点为 (当前段 sid, 前驱段 next_id)，逆序串联还原完整串。
        str_id, next_id = struct.unpack_from("<2I", buf, cur & _CLEAR_MASK)
        parts.append(_bin_read_auto_str(buf, str_id) or "")
        cur = next_id
    return sep.join(reversed(parts))


def _parse_bin(raw: bytes) -> dict[str, Any]:
    """按官方 BinaryStorageBuffer 结构体解析 catalog.bin 全部 AssetBundleRequestOptions。"""
    magic, version, keys_off = struct.unpack_from("<iiI", raw, 0)
    if magic != CATALOG_BIN_MAGIC:
        raise ValueError(f"非 Addressables catalog.bin 魔数：{hex(magic)}")
    if version not in _SUPPORTED_BIN_VERSIONS:
        raise ValueError(f"不支持的 catalog.bin 版本：{version}")

    # Header -> KeyData 数组（每项 8B：keyId + locSetOff）-> 去重汇总全部 ResourceLocation 偏移。
    key_bytes = struct.unpack_from("<I", raw, keys_off - 4)[0]
    loc_offsets: set[int] = set()
    for i in range(key_bytes // 8):
        _, loc_set_off = struct.unpack_from("<2I", raw, keys_off + i * 8)
        if loc_set_off != _INVALID:
            count = struct.unpack_from("<I", raw, loc_set_off - 4)[0] // 4
            loc_offsets.update(struct.unpack_from(f"<{count}I", raw, loc_set_off))

    entries: list[dict[str, Any]] = []
    seen_obj: set[int] = set()  # 多个 Key 可共享同一条 AssetBundleRequestOptions 实例。
    for lo in sorted(loc_offsets):
        # ResourceLocation 为 7 个 u32：primaryKey, internalId, provider, depKey, depHash, extraData, type。
        _, iid_off, _, _, _, extra_off, _ = struct.unpack_from("<7I", raw, lo)
        if extra_off == _INVALID:
            continue
        type_id, obj_id = struct.unpack_from("<2I", raw, extra_off)
        if obj_id in seen_obj:
            continue
        _, cls_id = struct.unpack_from("<2I", raw, type_id)
        cls_name = _bin_read_str(raw, cls_id, ".") or ""
        if not cls_name.endswith("AssetBundleRequestOptions"):
            continue
        seen_obj.add(obj_id)
        # SerializedData 为 5 个 u32 定长字段：hashId, bundleNameId, crc, bundleSize, commonId。
        hash_id, bname_id, crc, bsize, _common_id = struct.unpack_from(
            "<5I", raw, obj_id
        )
        iid = _bin_read_str(raw, iid_off, "/") or ""
        bname = _bin_read_str(raw, bname_id, "_") or ""
        h_hex = (
            raw[hash_id : hash_id + _HASH128_BYTES].hex() if hash_id != _INVALID else ""
        )  # hash_id 为 16 字节 Hash128 原始偏移。
        entries.append(
            {
                "rel_path": _norm_rel(iid),
                "internal_id": iid,
                "bundle_name": bname,
                "hash": h_hex,
                "crc": crc,
                "bundle_size": bsize,
                "obj_offset": obj_id,
            }
        )
    return {"format": "bin", "version": version, "entries": entries}


def _parse_json_extra_record(
    xdata: bytes, offset: int
) -> tuple[str, dict[str, Any], int, int]:
    """解析 1.x m_ExtraDataString 单条 JsonObject 记录，返回 (类名, JSON 对象, 长度字段偏移, 记录尾偏移)。"""
    pos = offset
    tag = xdata[pos]
    pos += 1
    if tag != _JSON_OBJECT_TAG:
        raise ValueError(f"不支持的 m_ExtraDataString 对象标记：{tag} @ {offset}")
    asm_len = xdata[pos]
    pos += 1 + asm_len
    cls_len = xdata[pos]
    cls_name = xdata[pos + 1 : pos + 1 + cls_len].decode("ascii")
    pos += 1 + cls_len
    json_len_pos = pos
    json_len = struct.unpack_from("<i", xdata, pos)[0]
    pos += 4
    meta = json.loads(xdata[pos : pos + json_len].decode("utf-16-le"))
    return cls_name, meta, json_len_pos, pos + json_len


def _parse_json(raw: bytes) -> dict[str, Any]:
    """解析 Addressables 1.x catalog.json 全部 AssetBundleRequestOptions 条目。"""
    doc = json.loads(raw.decode("utf-8"))
    edata = base64.b64decode(doc["m_EntryDataString"])
    xdata = base64.b64decode(doc["m_ExtraDataString"])
    iids = doc["m_InternalIds"]
    count = struct.unpack_from("<I", edata, 0)[0]

    entries: list[dict[str, Any]] = []
    seen_off: set[int] = set()  # 多个条目可共享同一 dataIndex，按偏移去重。
    for idx in range(count):
        base = _JSON_ENTRY_HEADER_BYTES + idx * _JSON_ENTRY_STRIDE
        iid_idx, _, _, _, data_idx, _, _ = struct.unpack_from("<7i", edata, base)
        if data_idx < 0 or data_idx in seen_off:
            continue
        if xdata[data_idx] != _JSON_OBJECT_TAG:
            continue
        cls_name, meta, _, _ = _parse_json_extra_record(xdata, data_idx)
        if not cls_name.endswith("AssetBundleRequestOptions"):
            continue
        seen_off.add(data_idx)
        iid = iids[iid_idx]
        entries.append(
            {
                "rel_path": _norm_rel(iid),
                "internal_id": iid,
                "bundle_name": meta.get("m_BundleName", ""),
                "hash": meta.get("m_Hash", ""),
                "crc": int(meta.get("m_Crc", 0)),
                "bundle_size": int(meta.get("m_BundleSize", 0)),
                "extra_offset": data_idx,
            }
        )
    return {"format": "json", "version": 1, "entries": entries}


def _parse_catalog(raw: bytes) -> dict[str, Any]:
    """按前 4 字节魔数自动分流解析 catalog.bin 或 catalog.json。"""
    if len(raw) >= 4 and struct.unpack_from("<I", raw, 0)[0] == CATALOG_BIN_MAGIC:
        return _parse_bin(raw)
    return _parse_json(raw)


def read_catalog(path: str | Path) -> dict[str, Any]:
    """自动按魔数识别并读取 catalog.json 或 catalog.bin 中的全部 AssetBundle 条目。"""
    return _parse_catalog(Path(path).read_bytes())


def _match_entry(entries: list[dict[str, Any]], key: str) -> dict[str, Any]:
    """按相对路径精确匹配 bundle 条目；未命中且短文件名唯一时回退文件名匹配。"""
    norm = _norm_rel(key).lstrip("/")
    exact = [e for e in entries if e["rel_path"].lower() == norm.lower()]
    if len(exact) == 1:
        return exact[0]
    by_name = [
        e for e in entries if e["rel_path"].rsplit("/", 1)[-1].lower() == norm.lower()
    ]
    if len(by_name) == 1:
        return by_name[0]
    if len(by_name) > 1:
        raise ValueError(
            f"bundle 文件名不唯一，请改传相对路径：{key}（命中 {len(by_name)} 项）"
        )
    raise KeyError(f"catalog 中未找到 bundle 条目：{key}")


def _patch_json_catalog(
    raw: bytes, plan: Mapping[str, tuple[dict[str, Any], int, int]]
) -> bytes:
    """仅重写 1.x catalog.json 改动项的 m_ExtraDataString，并重定位 m_EntryDataString 偏移。"""
    doc = json.loads(raw.decode("utf-8"))
    edata = bytearray(base64.b64decode(doc["m_EntryDataString"]))
    xdata = base64.b64decode(doc["m_ExtraDataString"])
    by_off = {
        entry["extra_offset"]: (entry, sz, crc) for entry, sz, crc in plan.values()
    }

    count = struct.unpack_from("<I", edata, 0)[0]
    all_offs = sorted(
        {
            off
            for i in range(count)
            if (
                off := struct.unpack_from(
                    "<i",
                    edata,
                    _JSON_ENTRY_HEADER_BYTES
                    + i * _JSON_ENTRY_STRIDE
                    + _JSON_DATA_INDEX_OFFSET,
                )[0]
            )
            >= 0
        }
    )

    rebuilt = bytearray()
    offset_map: dict[int, int] = {}  # 原 m_ExtraDataString 偏移 -> 重排后的新偏移。
    cursor = 0
    for idx, off in enumerate(all_offs):
        if off > cursor:
            rebuilt.extend(xdata[cursor:off])
        offset_map[off] = len(rebuilt)
        if off in by_off:
            _, new_size, new_crc = by_off[off]
            _, meta, json_len_pos, rec_end = _parse_json_extra_record(xdata, off)
            meta["m_BundleSize"] = new_size
            meta["m_Crc"] = new_crc
            # 与 Unity JsonUtility 紧凑输出对齐，不插多余空白。
            encoded = json.dumps(
                meta, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-16-le")
            rebuilt.extend(xdata[off:json_len_pos])
            rebuilt.extend(struct.pack("<i", len(encoded)))
            rebuilt.extend(encoded)
            cursor = rec_end
        else:
            rec_end = all_offs[idx + 1] if idx + 1 < len(all_offs) else len(xdata)
            rebuilt.extend(xdata[off:rec_end])
            cursor = rec_end
    if cursor < len(xdata):
        rebuilt.extend(xdata[cursor:])

    for i in range(count):
        pos = (
            _JSON_ENTRY_HEADER_BYTES + i * _JSON_ENTRY_STRIDE + _JSON_DATA_INDEX_OFFSET
        )
        old_off = struct.unpack_from("<i", edata, pos)[0]
        if old_off >= 0:
            struct.pack_into("<i", edata, pos, offset_map[old_off])

    doc["m_EntryDataString"] = base64.b64encode(bytes(edata)).decode("ascii")
    doc["m_ExtraDataString"] = base64.b64encode(bytes(rebuilt)).decode("ascii")
    return json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def update_catalog(
    catalog_path: str | Path,
    updated_bundles: Mapping[str, str | Path | bytes],
    *,
    out_catalog_path: str | Path,
    out_hash_path: str | Path | None = None,
    orig_bundles: Mapping[str, str | Path | bytes] | None = None,
    preserve_zero_crc: bool = True,
) -> dict[str, Any]:
    """同步更新 catalog.json 或 catalog.bin 的 bundle 大小与 CRC，并按原配置同步 catalog.hash。"""
    cat_p = Path(catalog_path)
    out_p = Path(out_catalog_path)
    raw = cat_p.read_bytes()
    parsed = _parse_catalog(raw)
    entries = parsed["entries"]

    # 统一将 orig_bundles 键归一化为 rel_path，避免与 updated_bundles 路径写法不同导致跳过预检。
    orig_map = (
        {_match_entry(entries, k)["rel_path"]: v for k, v in orig_bundles.items()}
        if orig_bundles is not None
        else {}
    )

    plan: dict[str, tuple[dict[str, Any], int, int]] = {}
    for key, src in updated_bundles.items():
        entry = _match_entry(entries, key)
        rel = entry["rel_path"]
        if rel in plan:
            raise ValueError(f"updated_bundles 重复指定了同一 bundle：{rel}")
        if rel in orig_map:
            o_raw = _read_bytes(orig_map[rel])
            if len(o_raw) != entry["bundle_size"]:
                raise ValueError(
                    f"原 bundle 大小与 catalog 不一致：{key} ({len(o_raw)} != {entry['bundle_size']})"
                )
            if entry["crc"] != 0 and bundle_crc32(o_raw) != entry["crc"]:
                raise ValueError(f"原 bundle CRC 与 catalog 不一致：{key}")

        new_raw = _read_bytes(src)
        new_size = len(new_raw)
        new_crc = (
            0 if (entry["crc"] == 0 and preserve_zero_crc) else bundle_crc32(new_raw)
        )
        plan[rel] = (entry, new_size, new_crc)

    orig_hash_p = (
        cat_p.with_suffix(".hash") if cat_p.with_suffix(".hash").exists() else None
    )
    target_hash = (
        Path(out_hash_path)
        if out_hash_path is not None
        else (out_p.with_suffix(".hash") if orig_hash_p is not None else None)
    )
    hash_algo: str | None = None
    if orig_hash_p is not None:
        hash_algo = _detect_hash_algo(raw, orig_hash_p.read_text(encoding="ascii"))
    elif target_hash is not None:
        if parsed["format"] == "bin":
            hash_algo = "spooky"
        else:
            raise ValueError(
                "catalog.json 缺少原 .hash 文件，无法确定目标 catalog.hash 算法"
            )

    if parsed["format"] == "bin":
        buf = bytearray(raw)
        for entry, new_size, new_crc in plan.values():
            struct.pack_into(
                "<2I",
                buf,
                entry["obj_offset"] + _BIN_OPTIONS_CRC_OFFSET,
                new_crc,
                new_size,
            )
        out_bytes = bytes(buf)
    else:
        out_bytes = _patch_json_catalog(raw, plan)

    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_bytes(out_bytes)
    new_hash = None
    if target_hash is not None and hash_algo is not None:
        new_hash = _compute_hash(out_bytes, hash_algo)
        target_hash.parent.mkdir(parents=True, exist_ok=True)
        target_hash.write_text(new_hash, encoding="ascii")
    return {"format": parsed["format"], "updated": len(plan), "hash": new_hash}


def verify_catalog(
    orig_catalog_path: str | Path,
    out_catalog_path: str | Path,
    bundle_root: str | Path,
    *,
    expected_changed: Iterable[str],
    hash_path: str | Path | None = None,
) -> dict[str, Any]:
    """独立只读校验：重读落盘 catalog，核对改动项与磁盘文件一致、未改项零变动及 .hash 匹配。"""
    orig_p, out_p = Path(orig_catalog_path), Path(out_catalog_path)
    orig_raw = orig_p.read_bytes()
    out_raw = out_p.read_bytes()
    orig = _parse_catalog(orig_raw)
    out = _parse_catalog(out_raw)
    if orig["format"] != out["format"]:
        raise ValueError(f"catalog 格式变化：{orig['format']} -> {out['format']}")

    orig_map = {e["rel_path"]: e for e in orig["entries"]}
    out_map = {e["rel_path"]: e for e in out["entries"]}
    if set(orig_map) != set(out_map):
        raise ValueError("catalog bundle 条目集合发生变化")

    changed_rels = {
        _match_entry(out["entries"], k)["rel_path"] for k in expected_changed
    }
    root = Path(bundle_root)

    for rel, out_e in out_map.items():
        orig_e = orig_map[rel]
        if rel in changed_rels:
            bp = root / rel
            if not bp.exists():
                raise FileNotFoundError(f"缺少改写后的 bundle 文件：{bp}")
            raw = bp.read_bytes()
            if out_e["bundle_size"] != len(raw):
                raise ValueError(
                    f"{rel} catalog 大小不符：{out_e['bundle_size']} != {len(raw)}"
                )
            if orig_e["crc"] != 0 or out_e["crc"] != 0:
                actual_crc = bundle_crc32(raw)
                if out_e["crc"] != actual_crc:
                    raise ValueError(
                        f"{rel} catalog CRC 不符：{out_e['crc']} != {actual_crc}"
                    )
            for field in ("internal_id", "bundle_name", "hash"):
                if out_e[field] != orig_e[field]:
                    raise ValueError(f"{rel} 非预期字段发生变化：{field}")
        else:
            for field in ("internal_id", "bundle_name", "hash", "crc", "bundle_size"):
                if orig_e[field] != out_e[field]:
                    raise ValueError(
                        f"未声明改动的 catalog 条目发生变化：{rel}.{field}"
                    )

    # 显式传入 hash_path 或原目录存在 .hash 时强制校验，杜绝漏写 catalog.hash 产生假绿。
    orig_hp = orig_p.with_suffix(".hash")
    out_hp = out_p.with_suffix(".hash")
    require_hash = hash_path is not None or orig_hp.exists()
    hp = (
        Path(hash_path)
        if hash_path is not None
        else (out_hp if (require_hash or out_hp.exists()) else None)
    )

    hash_checked = False
    if hp is not None:
        if not hp.exists():
            raise FileNotFoundError(f"缺少输出 catalog.hash 文件：{hp}")
        if orig_hp.exists():
            algo = _detect_hash_algo(orig_raw, orig_hp.read_text(encoding="ascii"))
        elif out["format"] == "bin":
            algo = "spooky"
        else:
            raise ValueError(
                "catalog.json 缺少原 .hash 文件，无法确定 catalog.hash 校验算法"
            )
        expected_h = _compute_hash(out_raw, algo)
        actual_h = hp.read_text(encoding="ascii").strip().lower()
        if expected_h != actual_h:
            raise ValueError(f"catalog.hash 不匹配：{actual_h} != {expected_h}")
        hash_checked = True

    return {
        "format": out["format"],
        "total_bundles": len(out_map),
        "changed_verified": len(changed_rels),
        "unchanged_verified": len(out_map) - len(changed_rels),
        "hash_verified": hash_checked,
    }
