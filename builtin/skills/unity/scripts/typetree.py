"""UnityPy 类型树恢复、节点固化、容器读写与独立只读校验原语。"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Mapping
from pathlib import Path
from typing import Any

import UnityPy
from UnityPy.files.BundleFile import BundleFile
from UnityPy.files.ObjectReader import ObjectReader
from UnityPy.files.SerializedFile import SerializedFile
from UnityPy.helpers.TypeTreeNode import TYPETREENODE_KEYS, TypeTreeNode

ALIGN_BYTES = 0x4000  # Unity TypeTree m_MetaFlag 的 4 字节对齐标志位。
MANAGED_REFERENCE_TYPES = frozenset(
    ("managedReference", "ManagedReferencesRegistry")
)  # 标记 [SerializeReference] 多态引用的节点类型，生成树无法安全直读。
_DUMP_KEYS = tuple(
    key for key in TYPETREENODE_KEYS if key != "m_Children"
)  # 扁平序列化字段集合，剔除 m_Children 避免 TypeTreeNode.from_list 冲突。
_COMPRESSION_MASK = 0x3F  # UnityFS 块标志低 6 位，标识实际块压缩算法。


def load_generator(
    unity_version: str,
    *,
    game_dir: str | Path | None = None,
    dll_folder: str | Path | None = None,
    il2cpp_path: str | Path | None = None,
    metadata_path: str | Path | None = None,
) -> Any:
    """按游戏构建方式初始化 TypeTreeGenerator，自动处理 IL2CPP 字节入参。"""
    from UnityPy.helpers.TypeTreeGenerator import TypeTreeGenerator

    gen = TypeTreeGenerator(unity_version)
    try:
        if game_dir is not None:
            gen.load_local_game(str(game_dir))
        elif dll_folder is not None:
            gen.load_local_dll_folder(str(dll_folder))
        elif il2cpp_path is not None and metadata_path is not None:
            # UnityPy 的 load_il2cpp 接收原始字节而非文件路径字符串。
            gen.load_il2cpp(
                Path(il2cpp_path).read_bytes(), Path(metadata_path).read_bytes()
            )
        else:
            raise ValueError(
                "需提供 game_dir、dll_folder 或 il2cpp_path+metadata_path 之一"
            )
    except AssertionError as exc:
        raise RuntimeError(
            f"TypeTreeGenerator 加载失败（Unity {unity_version}）：{exc}。"
            "Unity 6000.3+ / IL2CPP metadata v39 等新版本可能不受当前 TypeTreeGeneratorAPI 支持，"
            "请优先检查目标资源包是否自带完整类型树。"
        ) from exc
    return gen


def get_generated_nodes(generator: Any, assembly: str, fullname: str) -> TypeTreeNode:
    """按已加载程序集真实键名获取生成类型树并缓存。

    UnityPy 原生 `get_nodes_up` 会强制拼接 `.dll` 后缀，在 IL2CPP 构建中因已加载
    键名不含 `.dll` 而必崩；本函数先核对已加载键名再复用 `generator.cache`。
    """
    cache: dict[tuple[str, str], TypeTreeNode] | None = getattr(
        generator, "cache", None
    )  # 复用 TypeTreeGenerator 自带缓存字典，不额外挂载私有属性。
    key = (assembly, fullname)
    if cache is not None and key in cache:
        return cache[key]

    loaded = set(generator.get_loaded_dll_names())  # 仅未命中缓存时查已加载程序集。
    bare = assembly[:-4] if assembly.endswith(".dll") else assembly
    matched = next(
        (cand for cand in (assembly, bare, f"{bare}.dll") if cand in loaded),
        assembly,
    )  # 按原名、无后缀名、带 .dll 顺序匹配已加载键名。

    base_nodes = generator.get_nodes(matched, fullname)
    root = TypeTreeNode.from_list(
        [
            TypeTreeNode(
                m_Level=node.m_Level,
                m_Type=node.m_Type,
                m_Name=node.m_Name,
                m_ByteSize=0,
                m_Version=0,
                m_MetaFlag=node.m_MetaFlag,
            )
            for node in base_nodes
        ]
    )
    if cache is not None:
        cache[key] = root
    return root


def dump_nodes(root: TypeTreeNode) -> list[dict[str, Any]]:
    """将 TypeTreeNode 序列化为扁平 JSON 列表（不含 m_Children），供 .generic 离线冻结。"""
    return [{key: getattr(node, key) for key in _DUMP_KEYS} for node in root.traverse()]


def load_nodes(data: Iterable[Mapping[str, Any]]) -> TypeTreeNode:
    """从 dump_nodes() 产出的扁平列表还原 TypeTreeNode。"""
    return TypeTreeNode.from_list(
        [{key: item[key] for key in _DUMP_KEYS if key in item} for item in data]
    )


def repair_generated_tree(
    root: TypeTreeNode, unserialized_fields: Collection[str] = ()
) -> TypeTreeNode:
    """返回修复后的独立节点，多态引用交由调用者单独调查。

    `unserialized_fields` 是调用者按程序集签名确认不参与 Unity 序列化的字段路径，
    例如 `grid` 或 `settings.cells`。生成器会把多维数组等字段误加入类型树，节点本身无法区分。
    """
    nodes = []
    path: list[str] = []  # 当前遍历节点自根向下的字段路径栈。
    skipped: set[str] = set()  # 实际命中的 unserialized_fields 集合，用于核对拼写错误。
    skip_level: int | None = None  # 被裁剪子树的根层级；深于此层级的子节点一并跳过。
    for node in root.traverse():
        if skip_level is not None and node.m_Level > skip_level:
            continue
        skip_level = None
        del path[node.m_Level :]
        path.append(node.m_Name)
        field = ".".join(path[1:])
        if field in unserialized_fields:
            skipped.add(field)
            skip_level = node.m_Level
            continue
        if node.m_Type in MANAGED_REFERENCE_TYPES:
            raise NotImplementedError(
                f"多态引用需要单独解析：{node.m_Name} ({node.m_Type})"
            )

        # 重建独立节点，避免修复影响调用者缓存的原始类型树。
        fields = {key: getattr(node, key) for key in _DUMP_KEYS}
        if node.m_Children and node.m_Children[0].m_Type == "Array":
            data = next(
                (
                    child
                    for child in node.m_Children[0].m_Children
                    if child.m_Name == "data"
                ),
                None,
            )
            # 普通字符串的元素是 `char`，`List<string>` 的元素才与外层同为 `string`。
            if data is not None and data.m_Type == node.m_Type:
                fields["m_Type"] = "vector"
        if node.m_Level == 1 and node.m_Name == "m_Enabled":
            # 生成器缺失根级 m_Enabled 的 4 字节对齐标志，会导致后续 m_Script 读偏。
            fields["m_MetaFlag"] = (node.m_MetaFlag or 0) | ALIGN_BYTES
        nodes.append(fields)

    missing = set(unserialized_fields) - skipped
    if missing:
        raise ValueError(f"生成节点中没有这些字段：{sorted(missing)}")
    return TypeTreeNode.from_list(nodes)


def read_monobehaviour(
    obj: ObjectReader,
    generated_nodes: TypeTreeNode | None = None,
    unserialized_fields: Collection[str] = (),
) -> tuple[dict[str, Any], TypeTreeNode]:
    """优先使用资源内置类型树，返回通过完整长度与头部检查的数据及写回节点。"""
    nodes = obj.serialized_type.node if obj.serialized_type else None
    if nodes is None:
        if generated_nodes is None:
            raise ValueError("缺少完整类型树，需要提供生成节点")
        nodes = repair_generated_tree(generated_nodes, unserialized_fields)

    head = obj.parse_monobehaviour_head()
    tree = obj.read_typetree(nodes=nodes, check_read=True)
    script = tree["m_Script"]
    expected = (head.m_Script.m_FileID, head.m_Script.m_PathID)
    actual = (script["m_FileID"], script["m_PathID"])
    if actual != expected:
        raise ValueError(
            f"脚本引用不一致：{obj.assets_file.name}:{obj.path_id}，"
            f"类型树 {actual}，对象头部 {expected}"
        )
    return tree, nodes


def script_info(obj: ObjectReader) -> tuple[str, str] | None:
    """安全获取 MonoBehaviour 的 (assembly, fullname)；Missing Script 返回 None。"""
    head = obj.parse_monobehaviour_head()
    if not head.m_Script.m_PathID:
        return None
    ms = head.m_Script.deref_parse_as_object()
    fullname = (
        f"{ms.m_Namespace}.{ms.m_ClassName}" if ms.m_Namespace else ms.m_ClassName
    )
    return ms.m_AssemblyName, fullname


def load_container(source: str | Path | bytes, *, name: str | None = None) -> Any:
    """加载单个容器；对字节流载入走原生命名入口，使 assets_file.name、env.files 与 env.cabs 一致。"""
    if isinstance(source, (bytes, bytearray, memoryview)):
        env = UnityPy.Environment()
        # 显式传入 name 避免 UnityPy 对独立 SerializedFile 字节流生成数字哈希名。
        env.load_file(bytes(source), name=name)
        if len(env.files) == 1:
            env.file = next(iter(env.files.values()))
        return env
    # UnityPy.load 仅对 str 设置 env.path 以自动定位同目录依赖，Path 须先转 str。
    return UnityPy.load(str(source))


def save_container(
    env: Any, *, container_path: str | Path | None = None, packer: str = "original"
) -> bytes:
    """统一保存单个顶层容器，自动区分 BundleFile 与独立 SerializedFile。"""
    if container_path is not None:
        norm = str(container_path).replace("\\", "/").lower()
        exact = [
            v for k, v in env.files.items() if str(k).replace("\\", "/").lower() == norm
        ]
        if len(exact) == 1:
            target = exact[0]
        else:
            fname = Path(container_path).name.lower()
            by_name = [v for k, v in env.files.items() if Path(k).name.lower() == fname]
            if len(by_name) == 1:
                target = by_name[0]
            elif len(by_name) > 1:
                raise ValueError(f"容器文件名不唯一，请传完整路径：{container_path}")
            else:
                raise KeyError(f"未在 env.files 中找到容器：{container_path}")
    elif len(env.files) == 1:
        target = next(iter(env.files.values()))
    else:
        raise ValueError(
            f"env.files 含多个顶层文件（{len(env.files)}），须显式指定 container_path"
        )

    if isinstance(target, BundleFile):
        return target.save(packer=packer)
    if isinstance(target, SerializedFile):
        return target.save()
    raise TypeError(f"不支持保存的容器类型：{type(target).__name__}")


def _bundle_flags(bundle: BundleFile) -> tuple[int | None, int]:
    """提取 BundleFile 的归档标志与块压缩标志；旧版非 UnityFS 归档返回 (None, 0)。"""
    raw_flags = getattr(bundle, "dataflags", None)
    data_flag = int(raw_flags) if raw_flags is not None else None
    block_flag = getattr(bundle, "_block_info_flags", 0) & _COMPRESSION_MASK
    return data_flag, block_flag


def _iter_members(
    top: Any, default_name: str
) -> tuple[dict[str, SerializedFile], dict[str, bytes]]:
    """拆分容器内的 SerializedFile 资产表与资源流（.resS/.resource）原始字节表。"""
    sfs: dict[str, SerializedFile] = {}
    streams: dict[str, bytes] = {}
    if isinstance(top, BundleFile):
        for fname, member in top.files.items():
            if isinstance(member, SerializedFile):
                sfs[fname] = member
            elif hasattr(member, "bytes"):
                streams[fname] = member.bytes
    elif isinstance(top, SerializedFile):
        sfs[default_name] = top
    else:
        raise TypeError(f"不支持校验的容器类型：{type(top).__name__}")
    return sfs, streams


def _norm_key(item: tuple[str, int | str]) -> tuple[str, str]:
    """将对象坐标 (assets_file, path_id) 统一转为字符串元组，防 64 位整数跨端类型分歧。"""
    return (str(item[0]), str(item[1]))


def verify_container(
    orig_path: str | Path,
    out_path: str | Path,
    *,
    expected_changed: Iterable[tuple[str, int | str]],
    expected_added: Iterable[tuple[str, int | str]] = (),
    nodes_by_key: Mapping[tuple[str, int | str], TypeTreeNode] | None = None,
    verify_changed: Callable[[ObjectReader | None, ObjectReader], None] | None = None,
    allow_externals_change: bool = False,
) -> dict[str, Any]:
    """独立只读校验门禁：重读落盘原容器与输出容器，核对结构、压缩、流数据与全部未改对象零变动。"""
    orig_p, out_p = Path(orig_path), Path(out_path)
    orig_env = UnityPy.load(str(orig_p))
    out_env = UnityPy.load(str(out_p))
    if len(orig_env.files) != 1 or len(out_env.files) != 1:
        raise ValueError("verify_container 仅面向单容器文件对比")

    orig_top = next(iter(orig_env.files.values()))
    out_top = next(iter(out_env.files.values()))
    if type(orig_top) is not type(out_top):
        raise ValueError(
            f"顶层容器类型变化：{type(orig_top).__name__} -> {type(out_top).__name__}"
        )

    if isinstance(orig_top, BundleFile):
        orig_flags = _bundle_flags(orig_top)
        out_flags = _bundle_flags(out_top)
        if orig_flags != out_flags:
            raise ValueError(f"Bundle 压缩标志变化：{orig_flags} -> {out_flags}")

    # 独立 SerializedFile 输出文件名可能异于原文件名，统一以 orig_p.name 对齐逻辑坐标。
    orig_sfs, orig_streams = _iter_members(orig_top, orig_p.name)
    out_sfs, out_streams = _iter_members(out_top, orig_p.name)

    if set(orig_sfs) != set(out_sfs):
        raise ValueError(
            f"SerializedFile 成员集合变化：{sorted(orig_sfs)} -> {sorted(out_sfs)}"
        )
    if set(orig_streams) != set(out_streams):
        raise ValueError(
            f"流文件成员集合变化：{sorted(orig_streams)} -> {sorted(out_streams)}"
        )
    for sname, raw in orig_streams.items():
        if raw != out_streams[sname]:
            raise ValueError(f"资源流内容发生变化：{sname}")

    changed_set = {_norm_key(k) for k in expected_changed}
    added_set = {_norm_key(k) for k in expected_added}
    node_map = {_norm_key(k): v for k, v in (nodes_by_key or {}).items()}

    seen_changed: set[tuple[str, str]] = set()
    seen_added: set[tuple[str, str]] = set()
    unchanged_count = 0
    # 记录 Unity 3.x/4.x (v9) 保存后 data_offset 变化，交调用者评估。
    v9_offset_changes: list[tuple[str, int, int]] = []

    for sf_name, orig_sf in orig_sfs.items():
        out_sf = out_sfs[sf_name]
        if orig_sf.header.version != out_sf.header.version:
            raise ValueError(
                f"{sf_name} SerializedFile 版本变化："
                f"{orig_sf.header.version} -> {out_sf.header.version}"
            )
        if (
            orig_sf.header.version <= 9
            and orig_sf.header.data_offset != out_sf.header.data_offset
        ):
            v9_offset_changes.append(
                (sf_name, orig_sf.header.data_offset, out_sf.header.data_offset)
            )
        if not allow_externals_change:
            orig_ext = [(e.path, e.guid, e.type) for e in orig_sf.externals]
            out_ext = [(e.path, e.guid, e.type) for e in out_sf.externals]
            if orig_ext != out_ext:
                raise ValueError(
                    f"{sf_name} externals 引用变化：{orig_ext} -> {out_ext}"
                )

        orig_objs = orig_sf.objects
        out_objs = out_sf.objects
        removed = set(orig_objs) - set(out_objs)
        if removed:
            raise ValueError(f"{sf_name} 意外丢失对象：{sorted(removed)[:5]}")

        for pid, out_obj in out_objs.items():
            key = (sf_name, str(pid))
            orig_obj = orig_objs.get(pid)
            if orig_obj is None:
                if key not in added_set:
                    raise ValueError(f"存在未声明的新增对象：{key}")
                seen_added.add(key)
                _verify_modified_object(out_obj, key, node_map)
                if verify_changed is not None:
                    verify_changed(None, out_obj)
            elif key in changed_set:
                seen_changed.add(key)
                _verify_modified_object(out_obj, key, node_map)
                if verify_changed is not None:
                    verify_changed(orig_obj, out_obj)
            else:
                if orig_obj.get_raw_data() != out_obj.get_raw_data():
                    raise ValueError(
                        f"未声明改动的对象原始字节发生变化：{key} ({out_obj.type.name})"
                    )
                unchanged_count += 1

    if seen_changed != changed_set:
        raise ValueError(
            f"部分声明改动的对象不存在：{sorted(changed_set - seen_changed)}"
        )
    if seen_added != added_set:
        raise ValueError(f"部分声明新增的对象不存在：{sorted(added_set - seen_added)}")

    return {
        "container": orig_p.name,
        "serialized_files": len(orig_sfs),
        "streams_verified": len(orig_streams),
        "changed_verified": len(seen_changed),
        "added_verified": len(seen_added),
        "unchanged_verified": unchanged_count,
        "v9_data_offset_changes": v9_offset_changes,
    }


def _verify_modified_object(
    out_obj: ObjectReader,
    key: tuple[str, str],
    node_map: Mapping[tuple[str, str], TypeTreeNode],
) -> None:
    """对改动/新增对象强制执行完整长度核对，MonoBehaviour 额外核对脚本头部。"""
    if out_obj.type.name != "MonoBehaviour":
        out_obj.read_typetree(check_read=True)
        return
    has_builtin = bool(
        out_obj.serialized_type and out_obj.serialized_type.node is not None
    )
    if not has_builtin and key not in node_map:
        raise ValueError(
            f"改动对象 {key} 缺少内置类型树，须通过 nodes_by_key 传入写回节点"
        )
    read_monobehaviour(out_obj, node_map.get(key))
