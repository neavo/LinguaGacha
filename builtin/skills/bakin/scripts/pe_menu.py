"""从 Bakin 的 Windows DLL 识别原生菜单宿主，按原槽位读写标准 RT_MENU。"""

from __future__ import annotations

import struct
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, replace
from pathlib import Path

_RT_MENU = 4
_MF_POPUP = 0x0010
_MF_END = 0x0080
_DIRECTORY = 1 << 31  # 资源目录项的最高位区分子目录与数据项。
_U16 = struct.Struct("<H")
_U32 = struct.Struct("<I")
# 可选头魔数决定数据目录起点与导入项宽度。
_PE_LAYOUT = {
    0x10B: (96, _U32),
    0x20B: (112, struct.Struct("<Q")),
}
_DOS = struct.Struct("<2s58xI")  # 文件签名、PE 头偏移。
_COFF = struct.Struct("<4s2xH12xH2x")  # PE 签名、节数、可选头长度。
_DIRECTORIES = struct.Struct("<8xI4xI4x")  # 跳过导出表，取导入表和资源表的 RVA。
_SECTION = struct.Struct("<12xIII16x")  # RVA、磁盘长度、文件偏移。
_RESOURCE_DIR = struct.Struct("<12xHH")  # 命名项数、编号项数。
_MENU_HEADER = struct.Struct("<HH")
_PAIR = struct.Struct("<II")
_IMPORT = struct.Struct("<IIIII")
_LOAD_MENU = {b"LoadMenuA", b"LoadMenuW"}

Source = str | Path | bytes | bytearray
MenuKey = tuple[int, int, int]  # 资源 ID、语言 ID、模板内序号。


def _read(source: Source) -> bytes:
    """同一套接口可处理独立 DLL 和启动器 ZIP 内的成员。"""
    return (
        Path(source).read_bytes() if isinstance(source, (str, Path)) else bytes(source)
    )


class _PeFile:
    """只解析导入目录和资源目录共用的 PE 地址映射。"""

    def __init__(self, data: bytes) -> None:
        """根据可选头区分 PE32 与 PE32+ 的目录起点和导入项宽度。"""
        self.data = data
        if len(data) < _DOS.size or not data.startswith(b"MZ"):
            raise ValueError("缺少 DOS 文件头")
        _, pe = _DOS.unpack_from(data)
        signature, count, size = _COFF.unpack_from(data, pe)
        if signature != b"PE\0\0":
            raise ValueError("缺少 PE 签名")
        opt = pe + _COFF.size
        (magic,) = _U16.unpack_from(data, opt)
        if magic not in _PE_LAYOUT:
            raise ValueError(f"未知 PE 可选头 {magic:#x}")
        directories, self.thunk = _PE_LAYOUT[magic]
        if directories + _DIRECTORIES.size > size:
            raise ValueError("PE 数据目录不完整")
        self.imports, self.resources = _DIRECTORIES.unpack_from(data, opt + directories)
        self.sections = [
            _SECTION.unpack_from(data, opt + size + i * _SECTION.size)
            for i in range(count)
        ]

    def offset(self, rva: int, size: int = 1) -> int:
        """只映射磁盘上实际存在的字节，不能写入节在内存中的补零区。"""
        for address, length, start in self.sections:
            delta = rva - address
            if (
                0 <= delta
                and delta + size <= length
                and start + delta + size <= len(self.data)
            ):
                return start + delta
        raise ValueError(f"PE 地址超出文件范围 {rva:#x}")

    def user32_imports(self) -> Iterator[bytes]:
        """只取 USER32 的具名导入，跳过按序号导入的函数。"""
        if not self.imports:
            return
        pos = self.offset(self.imports)
        ordinal = 1 << (self.thunk.size * 8 - 1)
        while True:
            lookup, _, _, name, address = _IMPORT.unpack_from(self.data, pos)
            if not name:
                return
            pos += _IMPORT.size
            start = self.offset(name)
            if self.data[start : self.data.index(0, start)].lower() != b"user32.dll":
                continue
            entry = self.offset(lookup or address)
            while True:
                (value,) = self.thunk.unpack_from(self.data, entry)
                if not value:
                    break
                entry += self.thunk.size
                if not value & ordinal:
                    start = self.offset(value) + _U16.size  # 跳过 Hint。
                    yield self.data[start : self.data.index(0, start)]

    def menu_slots(self) -> Iterator[tuple[int, int, int, int]]:
        """按类型、资源 ID、语言 ID 遍历，只把最终数据项的 RVA 转为文件偏移。"""
        if not self.resources:
            return
        base = self.offset(self.resources)

        def entries(node: int) -> Iterator[tuple[int, int]]:
            """子目录偏移相对于资源根目录。"""
            if not node & _DIRECTORY:
                raise ValueError("RT_MENU 缺少子目录")
            pos = base + (node & ~_DIRECTORY)
            named, ids = _RESOURCE_DIR.unpack_from(self.data, pos)
            for i in range(named + ids):
                yield _PAIR.unpack_from(
                    self.data, pos + _RESOURCE_DIR.size + i * _PAIR.size
                )

        for kind, node in entries(_DIRECTORY):
            if kind != _RT_MENU:
                continue
            for res_id, langs in entries(node):
                for lang_id, item in entries(langs):
                    rva, size = _PAIR.unpack_from(self.data, base + item)
                    yield res_id, lang_id, self.offset(rva, size), size


def is_menu_host(source: Source) -> bool:
    """仅选择同时带有菜单资源、加载和挂载导入的候选宿主。"""
    pe = _PeFile(_read(source))
    if not any(pe.menu_slots()):
        return False
    imports = set(pe.user32_imports())
    return b"SetMenu" in imports and bool(imports & _LOAD_MENU)


@dataclass(frozen=True)
class PeMenuItem:
    """保留菜单树位置，弹出子菜单没有命令 ID。"""

    index: int
    flags: int
    cmd_id: int | None
    text: str
    depth: int


@dataclass(frozen=True)
class PeMenuResource:
    """一个语言槽位及其原始模板头，写回不能占用相邻资源。"""

    res_id: int
    lang_id: int
    file_offset: int
    size: int
    header: bytes
    items: tuple[PeMenuItem, ...]


def _decode_menu(raw: bytes, res_id: int, lang_id: int, offset: int) -> PeMenuResource:
    """按 MF_POPUP 进入子菜单，末项同时结束自身及标为末项的上级菜单。"""
    version, extra = _MENU_HEADER.unpack_from(raw)
    if version:
        raise ValueError(f"不支持扩展菜单模板 {version}")
    pos = _MENU_HEADER.size + extra
    header = raw[:pos]
    items = []
    ends = [True]  # 栈底标记顶层菜单结束。
    while ends:
        if pos + _U16.size > len(raw):
            raise ValueError("菜单在层级结束前截断")
        (flags,) = _U16.unpack_from(raw, pos)
        pos += _U16.size
        command = None
        if not flags & _MF_POPUP:
            (command,) = _U16.unpack_from(raw, pos)
            pos += _U16.size

        start = pos
        while pos + 2 <= len(raw) and raw[pos : pos + 2] != b"\0\0":
            pos += 2
        if pos + 2 > len(raw):
            raise ValueError("菜单文字缺少 UTF-16LE 终止符")
        text = raw[start:pos].decode("utf-16-le")
        pos += 2
        items.append(PeMenuItem(len(items), flags, command, text, len(ends) - 1))
        if flags & _MF_POPUP:
            ends.append(bool(flags & _MF_END))
        elif flags & _MF_END:
            while ends and ends.pop():
                pass

    if any(raw[pos:]):
        raise ValueError(f"菜单结束后存在非零数据 {pos}")
    return PeMenuResource(res_id, lang_id, offset, len(raw), header, tuple(items))


def read_pe_menus(source: Source) -> list[PeMenuResource]:
    """按文件位置返回各语言菜单，便于逐段核对槽位外的字节。"""
    pe = _PeFile(_read(source))
    menus = [
        _decode_menu(pe.data[start : start + size], res, lang, start)
        for res, lang, start, size in pe.menu_slots()
    ]
    return sorted(menus, key=lambda menu: menu.file_offset)


def _updated_menus(data: bytes, updates: Mapping[MenuKey, str]) -> list[PeMenuResource]:
    """只允许替换现有坐标的文字，未命中的坐标不能静默丢弃。"""
    pending = dict(updates)
    result = []
    for menu in read_pe_menus(data):
        items = []
        for item in menu.items:
            key = (menu.res_id, menu.lang_id, item.index)
            text = pending.pop(key, item.text)
            if "\0" in text:
                raise ValueError(f"菜单文字包含空字符 {key}")
            items.append(replace(item, text=text))
        result.append(replace(menu, items=tuple(items)))
    if pending:
        raise KeyError(f"找不到菜单项 {list(pending)}")
    return result


def write_pe_menus(source: Source, updates: Mapping[MenuKey, str]) -> bytes:
    """在原模板内写入译文，剩余空间补零，超长时拒绝生成 DLL。"""
    data = _read(source)
    out = bytearray(data)
    for menu in _updated_menus(data, updates):
        body = bytearray(menu.header)
        for item in menu.items:
            body.extend(_U16.pack(item.flags))
            if item.cmd_id is not None:
                body.extend(_U16.pack(item.cmd_id))
            body.extend(item.text.encode("utf-16-le") + b"\0\0")
        if len(body) > menu.size:
            raise ValueError(
                f"菜单 {menu.res_id}/{menu.lang_id} 超出槽位 {len(body)} > {menu.size}"
            )
        start = menu.file_offset
        out[start : start + menu.size] = body.ljust(menu.size, b"\0")
    return bytes(out)


def verify_pe_menus(
    out_source: Source, orig_source: Source, updates: Mapping[MenuKey, str]
) -> None:
    """回读菜单树并核对译文、命令和模板头，槽位外的字节必须完全相同。"""
    original, output = _read(orig_source), _read(out_source)
    expected = _updated_menus(original, updates)
    if read_pe_menus(output) != expected:
        raise ValueError("菜单槽位、结构或文字与预期不符")

    # 按槽位间隙比较，无需再复制两份 DLL 并抹除菜单。
    offset = 0
    for menu in expected:
        if original[offset : menu.file_offset] != output[offset : menu.file_offset]:
            raise ValueError(f"菜单前的 PE 数据发生变化 {menu.file_offset}")
        offset = menu.file_offset + menu.size
    if original[offset:] != output[offset:]:
        raise ValueError("菜单后的 PE 数据发生变化")
