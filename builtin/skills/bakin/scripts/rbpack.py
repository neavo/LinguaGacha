"""Bakin 主包、尾段资源与 .rbr 记录的读写和落盘校验。"""

from __future__ import annotations

import io
import struct
import tempfile
import zipfile
import zlib
from collections.abc import Iterable, Iterator, Mapping
from copy import copy
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

BKNPAK_MAGIC = b"BKNPAK\x00\x01"
RBR_MAGIC = b"YUKAR"
MAX_LOADING_TEXT_BYTES = 255  # 包头文案用单字节记录 UTF-8 长度。
_HEADER = struct.Struct("<8sQ")
_U32 = struct.Struct("<I")
_U64 = struct.Struct("<Q")
_SIZES = struct.Struct("<QQ")  # 资源存储长度、解压长度。
_RECORD = struct.Struct("<IH")  # 记录负载长度、类型。
_ZIP_PREFIX = b"PK\x03\x04\x14\x00\x00\x00"  # 包内以 ZIP 总长覆盖这 8 字节。
_HEADER_SCAN_BYTES = 512
_META_BYTES = 21  # 文案到 ZIP 之间的原始元数据。
_CHUNK = 1024 * 1024
_FONT_SUFFIXES = (".ttf", ".otf", ".ttc")
_FONT_MAGICS = (b"\x00\x01\x00\x00", b"OTTO", b"ttcf", b"true")

# ZIP 外层和着色器共用第一张表，其余成员、资源路径和资源正文用第二张。
ZIP_KEY = (0, 8, 14, 9, 20, 60, 66, 70, 72, 9, 20, 154, 48, 169, 84, 225)
DATA_KEY = (0, 14, 8, 30, 24, 55, 18, 0, 72, 135, 70, 11, 156, 104, 168, 75)


def _tables(key: tuple[int, ...], sign: int) -> tuple[bytes, ...]:
    """预先生成每个相位的平移表，大块数据由 translate 批量处理。"""
    return tuple(bytes((b + sign * shift) & 255 for b in range(256)) for shift in key)


_ZIP_DEC, _ZIP_ENC = _tables(ZIP_KEY, -1), _tables(ZIP_KEY, 1)
_DATA_DEC, _DATA_ENC = _tables(DATA_KEY, -1), _tables(DATA_KEY, 1)


def _transform(data: bytes, tables: tuple[bytes, ...], offset: int = 0) -> bytes:
    """ZIP 外层和资源路径按文件绝对位置起算，成员和资源正文各自从零起算。"""
    buf = bytearray(data)
    period = len(tables)
    for i in range(min(period, len(buf))):
        buf[i::period] = buf[i::period].translate(tables[(offset + i) % period])
    return bytes(buf)


def _member_data(name: str, data: bytes, *, encode: bool) -> bytes:
    """按成员用途选表，避免把着色器当作普通数据处理。"""
    if name.lower().endswith((".cg", ".cgh")):
        return _transform(data, _ZIP_ENC if encode else _ZIP_DEC)
    return _transform(data, _DATA_ENC if encode else _DATA_DEC)


def _read(src: BinaryIO, size: int) -> bytes:
    """定长字段和资源体都不能接受短读。"""
    data = src.read(size)
    if len(data) != size:
        raise ValueError(f"主包在偏移 {src.tell()} 处截断")
    return data


def _read_header(src: BinaryIO, size: int) -> tuple[bytes, int]:
    """由资源表位置反推 ZIP 起点，保留中间的文案和元数据。"""
    magic, relative = _HEADER.unpack(_read(src, _HEADER.size))
    if magic != BKNPAK_MAGIC or _HEADER.size + relative + _U32.size > size:
        raise ValueError("BKNPAK 魔数或资源表位置无效")
    head = src.read(_HEADER_SCAN_BYTES)
    # ZIP 长度从自身字段起算，到资源表为止。文案布局未知时也能定位。
    hits = [
        i
        for i in range(len(head) - _U64.size + 1)
        if i + _U64.unpack_from(head, i)[0] == relative and relative - i > _U64.size
    ]
    if len(hits) != 1:
        raise ValueError(f"无法唯一确定 ZIP 起点，候选相对偏移为 {hits}")
    start = hits[0]
    src.seek(_HEADER.size + start + _U64.size)
    return head[:start], relative - start - _U64.size


def is_rbpack(path: str | Path) -> bool:
    """仅探测主包头，同扩展名的音频不应进入解包流程。"""
    path = Path(path)
    if not path.is_file():
        return False
    with path.open("rb") as src:
        try:
            _read_header(src, path.stat().st_size)
        except ValueError:
            return False  # 非主包也是正常的调查结果。
    return True


def _label(prefix: bytes) -> tuple[bytes | None, str | None]:
    """区分旧版长度前缀和新版标志。无法消歧或解码时只允许原样保留。"""
    field = prefix[:-_META_BYTES]
    if field == b"\0":
        return None, ""  # 旧版空串与省略文案的包头同形。
    for flag in (b"\x01", b""):
        if not field.startswith(flag):
            continue
        label = field[len(flag) :]
        if label and label[0] == len(label) - 1:
            try:
                return flag, label[1:].decode("utf-8")
            except UnicodeDecodeError:
                break  # 非 UTF-8 文案无法安全改写。
    return None, None


@dataclass(frozen=True)
class ResourceEntry:
    """资源正文按需读取，索引只保留位置和长度。"""

    offset: int
    stored_size: int
    raw_size: int


def _read_index(src: BinaryIO, size: int) -> dict[str, ResourceEntry]:
    """路径按存储位置解码，所有资源正文紧随整张表连续排列。"""
    (count,) = _U32.unpack(_read(src, _U32.size))
    rows = {}
    for i in range(count):
        length = _read(src, 1)[0]
        offset = src.tell()
        try:
            name = _transform(_read(src, length), _DATA_DEC, offset).decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError(
                f"第 {i} 项资源路径解码失败，请核对绝对偏移 {offset}"
            ) from exc
        if name in rows:
            raise ValueError(f"资源路径重复 {name}")
        rows[name] = _SIZES.unpack(_read(src, _SIZES.size))

    cursor = src.tell()
    entries = {}
    for name, (stored, raw) in rows.items():
        entries[name] = ResourceEntry(cursor, stored, raw)
        cursor += stored
    if cursor != size:
        raise ValueError(f"资源结束位置 {cursor} 与主包大小 {size} 不符")
    return entries


def _chunks(src: BinaryIO, entry: ResourceEntry) -> Iterator[bytes]:
    """复制和对照共用同一读取边界，大资源不整块驻留内存。"""
    src.seek(entry.offset)
    remaining = entry.stored_size
    while remaining:
        chunk = _read(src, min(_CHUNK, remaining))
        remaining -= len(chunk)
        yield chunk


class RbPack:
    """主包只在内存中保留内层 ZIP、包头和资源索引。"""

    def __init__(self, path: str | Path) -> None:
        """读取目录，拒绝无法按名称唯一定位的成员。"""
        self.path = Path(path)
        self.file_size = self.path.stat().st_size
        with self.path.open("rb") as src:
            self._prefix, length = _read_header(src, self.file_size)
            self._flag, self.loading_text = _label(self._prefix)
            start = src.tell()
            self._zip = _ZIP_PREFIX + _transform(_read(src, length), _ZIP_DEC, start)
            self.resources = _read_index(src, self.file_size)
        self._archive = zipfile.ZipFile(io.BytesIO(self._zip))
        self.members = tuple(self._archive.namelist())
        if len(set(self.members)) != len(self.members):
            raise ValueError("ZIP 内存在重名成员")

    def read_member(self, name: str) -> bytes:
        """解压并还原成员明文，ZipFile 在读取时核对 CRC。"""
        return _member_data(name, self._archive.read(name), encode=False)

    def read_resource(self, name: str) -> bytes:
        """存储长度与原长相同时，资源没有经过 zlib 压缩。"""
        entry = self.resources[name]
        with self.path.open("rb") as src:
            src.seek(entry.offset)
            data = _read(src, entry.stored_size)
        if entry.stored_size != entry.raw_size:
            data = zlib.decompress(data)
        if len(data) != entry.raw_size:
            raise ValueError(f"资源解压长度不符 {name}")
        return _transform(data, _DATA_DEC)

    def _header_prefix(self, text: str | None) -> bytes:
        """改写启动文案时保留版本标志和后续元数据。"""
        if text is None or text == self.loading_text:
            return self._prefix
        if self._flag is None:
            raise ValueError("包头文案布局不明，无法改写 loading_text")
        raw = text.encode("utf-8")
        if len(raw) > MAX_LOADING_TEXT_BYTES:
            raise ValueError(f"启动文案超过 {MAX_LOADING_TEXT_BYTES} 字节")
        return self._flag + bytes([len(raw)]) + raw + self._prefix[-_META_BYTES:]

    def _build_zip(self, members: Mapping[str, bytes]) -> bytes:
        """仅重压真正修改的成员，未改动时连中央目录也原样保留。"""
        changed = {
            n: data for n, data in members.items() if self.read_member(n) != data
        }
        if not changed:
            return self._zip

        infos = self._archive.infolist()
        offsets = sorted(info.header_offset for info in infos)
        ends = dict(zip(offsets, offsets[1:] + [self._archive.start_dir]))
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as out:
            out.comment = self._archive.comment
            for original in infos:
                info = copy(original)  # ZipFile 会修改传入的偏移、长度和 CRC。
                name = info.filename
                if name in changed:
                    out.writestr(info, _member_data(name, changed[name], encode=True))
                    continue
                # zipfile 没有复制压缩块的接口。同步目录项和下次写入位置，
                # 让 writestr 和 close 在原始局部头及压缩数据之后继续写。
                start = original.header_offset
                info.header_offset = buf.tell()
                buf.write(self._zip[start : ends[start]])
                out.filelist.append(info)
                out.start_dir = buf.tell()
        data = buf.getvalue()
        if not data.startswith(_ZIP_PREFIX):
            raise ValueError("ZIP 首成员头无法由 BKNPAK 长度字段还原")
        return data

    def write(
        self,
        out_path: str | Path,
        *,
        members: Mapping[str, bytes] | None = None,
        resources: Mapping[str, bytes] | None = None,
        loading_text: str | None = None,
    ) -> None:
        """以原包为只读底稿，完成所有写入后在目标目录原子替换。"""
        target = Path(out_path)
        if target.resolve() == self.path.resolve():
            raise ValueError("输出路径不能覆盖原包")
        prefix = self._header_prefix(loading_text)
        archive = self._build_zip(members or {})
        resources = resources or {}
        changed = {}
        for name, plain in resources.items():
            if self.read_resource(name) != plain:
                data = _transform(plain, _DATA_ENC)
                compressed = zlib.compress(data)
                changed[name] = compressed if len(compressed) < len(data) else data

        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            dir=target.parent, delete_on_close=False
        ) as dst:
            with self.path.open("rb") as src:
                dst.write(_HEADER.pack(BKNPAK_MAGIC, len(prefix) + len(archive)))
                dst.write(prefix)
                dst.write(_U64.pack(len(archive)))
                dst.write(_transform(archive[_U64.size :], _ZIP_ENC, dst.tell()))

                # 文案或 ZIP 变长会移动整张表，即使路径没改也要按新位置编码。
                dst.write(_U32.pack(len(self.resources)))
                for name, entry in self.resources.items():
                    raw = name.encode("utf-8")
                    dst.write(bytes([len(raw)]))
                    dst.write(_transform(raw, _DATA_ENC, dst.tell()))
                    if name in changed:
                        dst.write(_SIZES.pack(len(changed[name]), len(resources[name])))
                    else:
                        dst.write(_SIZES.pack(entry.stored_size, entry.raw_size))

                for name, entry in self.resources.items():
                    if name in changed:
                        dst.write(changed[name])
                    else:
                        dst.writelines(_chunks(src, entry))
            dst.close()  # Windows 替换前先关闭句柄，失败时由上下文清理临时文件。
            Path(dst.name).replace(target)


def _check_data(name: str, actual: bytes, expected: bytes) -> None:
    """逐字节核对写回内容，替换的字体还需具有可识别的文件头。"""
    if actual != expected:
        raise ValueError(f"写回内容不符 {name}")
    if name.lower().endswith(_FONT_SUFFIXES) and not actual.startswith(_FONT_MAGICS):
        raise ValueError(f"字体文件头无效 {name}")


def verify_rbpack(
    out_path: str | Path,
    orig_path: str | Path,
    *,
    members: Mapping[str, bytes] | None = None,
    resources: Mapping[str, bytes] | None = None,
    loading_text: str | None = None,
) -> None:
    """从磁盘重开两份主包，以 write 的同一组参数核对改动和未改部分。"""
    orig, out = RbPack(orig_path), RbPack(out_path)
    members, resources = members or {}, resources or {}
    # 旧版写入空串后只剩单个零字节，单看成品无法区分旧版空串与新版省略文案。
    # 由原包确定预期布局，同时核对成品实际读出的文案。
    expected_text = orig.loading_text if loading_text is None else loading_text
    if (
        out._prefix != orig._header_prefix(loading_text)
        or out.loading_text != expected_text
    ):
        raise ValueError("启动文案或包头元数据不符")
    if out.members != orig.members or tuple(out.resources) != tuple(orig.resources):
        raise ValueError("ZIP 成员或尾段资源的路径、顺序发生变化")
    if members.keys() - set(orig.members) or resources.keys() - orig.resources.keys():
        raise ValueError("待核对的成员或资源不存在")

    # 逐项读取已覆盖 ZIP 的 CRC 检查，无需 testzip 再解压一遍。
    for name in orig.members:
        if name in members:
            _check_data(name, out.read_member(name), members[name])
        elif out._archive.read(name) != orig._archive.read(name):
            raise ValueError(f"未声明的 ZIP 成员发生变化 {name}")

    with orig.path.open("rb") as src, out.path.open("rb") as dst:
        for name, before in orig.resources.items():
            if name in resources:
                _check_data(name, out.read_resource(name), resources[name])
                continue
            after = out.resources[name]
            if (before.stored_size, before.raw_size) != (
                after.stored_size,
                after.raw_size,
            ):
                raise ValueError(f"未声明的资源长度发生变化 {name}")
            for a, b in zip(_chunks(src, before), _chunks(dst, after), strict=True):
                if a != b:
                    raise ValueError(f"未声明的资源内容发生变化 {name}")


@dataclass(frozen=True)
class RbrRecord:
    """原生记录保留类型和完整负载，首条版本记录也参与编号。"""

    kind: int
    payload: bytes


def read_rbr(data: bytes) -> list[RbrRecord]:
    """按记录头声明的负载长度读取，拒绝截断的记录。"""
    if not data.startswith(RBR_MAGIC):
        raise ValueError("缺少 .rbr 文件头 YUKAR")
    records = []
    pos = len(RBR_MAGIC)
    while pos < len(data):
        if pos + _RECORD.size > len(data):
            raise ValueError(f"偏移 {pos} 处的记录头不完整")
        length, kind = _RECORD.unpack_from(data, pos)
        pos += _RECORD.size
        end = pos + length
        if end > len(data):
            raise ValueError(f"偏移 {pos} 处的记录负载越界")
        records.append(RbrRecord(kind, data[pos:end]))
        pos = end
    return records


def write_rbr(records: Iterable[RbrRecord]) -> bytes:
    """根据最终负载重新生成每条记录的长度。"""
    out = bytearray(RBR_MAGIC)
    for rec in records:
        out.extend(_RECORD.pack(len(rec.payload), rec.kind))
        out.extend(rec.payload)
    return bytes(out)


def encode_dotnet_string(text: str) -> bytes:
    """BinaryWriter.Write(string) 以 7 位变长整数记录 UTF-8 字节数。"""
    raw = text.encode("utf-8")
    n = len(raw)
    prefix = bytearray()
    while n >= 0x80:
        prefix.append((n & 0x7F) | 0x80)
        n >>= 7
    prefix.append(n)
    return bytes(prefix) + raw


def patch_rbr_strings(
    payload: bytes,
    edits: Iterable[tuple[int, str, str]],
    *,
    subchunk_len_offsets: Iterable[int] = (),
) -> bytes:
    """按原负载中的长度前缀偏移、原文、译文改写字符串及其所属子块长度。"""
    spans = []
    for start, old, new in sorted(edits):
        expected = encode_dotnet_string(old)
        if start < 0 or not payload.startswith(expected, start):
            raise ValueError(f"偏移 {start} 处的长度前缀或原文不匹配")
        if spans and start < spans[-1][1]:
            raise ValueError(f"偏移 {start} 处的替换区间重叠")
        spans.append((start, start + len(expected), encode_dotnet_string(new)))

    # 先在原坐标写定宽长度头，再倒序替换变长字段，前面的改动会连同后面的头一起移动。
    out = bytearray(payload)
    for offset in subchunk_len_offsets:
        body = offset + _U32.size
        if offset < 0 or body > len(payload):
            raise ValueError(f"子块长度头越界 {offset}")
        (length,) = _U32.unpack_from(payload, offset)
        limit = body + length
        if limit > len(payload):
            raise ValueError(f"偏移 {offset} 处的子块越界")
        for start, end, replacement in spans:
            if body <= start and end <= limit:
                length += len(replacement) - (end - start)
            elif start < limit and end > offset:
                raise ValueError(f"偏移 {start} 处的字符串跨越子块边界 {offset}")
        _U32.pack_into(out, offset, length)
    for start, end, replacement in reversed(spans):
        out[start:end] = replacement
    return bytes(out)
