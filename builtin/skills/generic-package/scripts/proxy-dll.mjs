/**
 * 32 位 Windows 系统代理 DLL（`winmm.dll` / `version.dll`）确定性脚手架生成器（零外部依赖）。
 *
 * 解决跨引擎重复手写 PE 导出转发、IAT 扫描、SJIS 隧道解码与私有字体加载代码的高错率问题：
 * 1. `parsePeExports`：解析本机 32 位系统 DLL（或已编代理 DLL）完整导出表（含 `NONAME` 序号导出）；
 * 2. `buildProxyScaffold`：一键产出全量转发 `.def`、x86 `naked` 跳板 `.c` 与通用核心头文件 `lg_proxy_core.h`；
 * 3. `ZIG_CC_X86_BASE_ARGS`：配套 `@lg/uv` + `ziglang cc` 编译 32 位代理 DLL 的标准前置参数。
 */

import { readFileSync } from "node:fs";
import path from "node:path";

const PE32 = Object.freeze({
  dosSignature: 0x5a4d, // "MZ"
  dosHeaderSize: 0x40, // IMAGE_DOS_HEADER 最小长度
  ntSignature: 0x00004550, // "PE\0\0"
  optMagic32: 0x010b, // IMAGE_NT_OPTIONAL_HDR32_MAGIC
  exportDirOffsetInOpt: 96, // DataDirectory[0]（Export Table）在 PE32 OptionalHeader 中的偏移
  sectionHeaderSize: 40, // IMAGE_SECTION_HEADER 结构体字节数
  maxDllNameLen: 30, // 对应 forwarder.c 中 GetSystemDirectoryA(MAX_PATH - 32) 的安全文件名上限
});

/** 使用 `@lg/uv` + `ziglang cc` 编译 32 位 Windows 代理 DLL 的标准前置参数。 */
export const ZIG_CC_X86_BASE_ARGS = Object.freeze([
  "run",
  "--with",
  "ziglang",
  "python",
  "-m",
  "ziglang",
  "cc",
  "-target",
  "x86-windows-gnu",
  "-shared",
  "-O2",
  "-s",
  process.platform === "win32" ? "-Wl,--out-implib,NUL" : "-Wl,--out-implib,/dev/null", // 按宿主平台丢弃多余的导入库 .lib 副产物
]);

/** 读取文件路径或归一化 Buffer / Uint8Array 输入。 */
function readBuffer(input, label) {
  if (typeof input === "string") return readFileSync(input);
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} 必须为文件路径、Buffer 或 Uint8Array`);
}

/** 根据 PE 节表将相对虚拟地址（RVA）转换为文件偏移。 */
function rvaToOffset(sections, rva) {
  for (const s of sections) {
    const span = Math.max(s.virtualSize, s.rawSize);
    if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
      const off = s.rawPointer + (rva - s.virtualAddress);
      if (off < s.rawPointer + s.rawSize) return off;
    }
  }
  throw new Error(`无法将 RVA 0x${rva.toString(16)} 映射到 PE 文件偏移`);
}

/** 从指定偏移读取以 `\0` 结尾的 ASCII 字符串。 */
function readCString(buf, offset) {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end++;
  return buf.toString("ascii", offset, end);
}

/**
 * 解析 32 位 PE 系统 DLL（如 `SysWOW64\winmm.dll` / `version.dll`）或已编译代理 DLL 的完整导出表。
 * 保留 `NONAME` 序号导出项（`name: null`），防止同进程第三方 DLL 按序号或冷门入口解析失败。
 */
export function parsePeExports(dllInput) {
  const buf = readBuffer(dllInput, "32 位系统 DLL");
  if (buf.length < PE32.dosHeaderSize || buf.readUInt16LE(0) !== PE32.dosSignature) {
    throw new Error("输入不是合法 PE 文件（缺少 MZ 签名）");
  }
  const peOff = buf.readUInt32LE(0x3c); // e_lfanew：PE 头偏移
  if (peOff + 24 > buf.length || buf.readUInt32LE(peOff) !== PE32.ntSignature) {
    throw new Error("输入缺少 PE\\0\\0 签名");
  }
  const numSections = buf.readUInt16LE(peOff + 6); // PE 节数量
  const optSize = buf.readUInt16LE(peOff + 20); // OptionalHeader 字节数
  const optOff = peOff + 24;
  if (optOff + optSize > buf.length || buf.readUInt16LE(optOff) !== PE32.optMagic32) {
    throw new Error("仅支持 32 位 PE32 DLL（请传入 SysWOW64 下的 32 位系统库）");
  }
  const secTableOff = optOff + optSize;
  if (secTableOff + numSections * PE32.sectionHeaderSize > buf.length) {
    throw new Error(`PE 节表越界：numSections=${numSections}`);
  }
  const sections = [];
  for (let i = 0; i < numSections; i++) {
    const p = secTableOff + i * PE32.sectionHeaderSize;
    sections.push({
      virtualSize: buf.readUInt32LE(p + 8),
      virtualAddress: buf.readUInt32LE(p + 12),
      rawSize: buf.readUInt32LE(p + 16),
      rawPointer: buf.readUInt32LE(p + 20),
    });
  }

  const exportRva = buf.readUInt32LE(optOff + PE32.exportDirOffsetInOpt);
  const exportSize = buf.readUInt32LE(optOff + PE32.exportDirOffsetInOpt + 4);
  if (exportRva === 0 || exportSize === 0) throw new Error("目标 DLL 不含导出目录");
  const expOff = rvaToOffset(sections, exportRva);
  const nameRva = buf.readUInt32LE(expOff + 12);
  const baseOrdinal = buf.readUInt32LE(expOff + 16);
  const numFunctions = buf.readUInt32LE(expOff + 20);
  const numNames = buf.readUInt32LE(expOff + 24);
  const addrFuncsOff = rvaToOffset(sections, buf.readUInt32LE(expOff + 28));
  const addrNamesOff = rvaToOffset(sections, buf.readUInt32LE(expOff + 32));
  const addrOrdsOff = rvaToOffset(sections, buf.readUInt32LE(expOff + 36));

  const nameByFuncIndex = new Map();
  for (let i = 0; i < numNames; i++) {
    const funcIndex = buf.readUInt16LE(addrOrdsOff + i * 2);
    const fnNameRva = buf.readUInt32LE(addrNamesOff + i * 4);
    const fnName = readCString(buf, rvaToOffset(sections, fnNameRva));
    if (!nameByFuncIndex.has(funcIndex)) nameByFuncIndex.set(funcIndex, fnName);
  }

  const entries = [];
  for (let i = 0; i < numFunctions; i++) {
    const fnRva = buf.readUInt32LE(addrFuncsOff + i * 4);
    if (fnRva === 0) continue; // 跳过空导出槽
    entries.push({
      ordinal: baseOrdinal + i,
      name: nameByFuncIndex.get(i) ?? null,
    });
  }
  const dllName =
    nameRva !== 0
      ? readCString(buf, rvaToOffset(sections, nameRva))
      : typeof dllInput === "string"
        ? path.basename(dllInput)
        : "proxy.dll";
  return { dllName, baseOrdinal, entries };
}

/** 根据完整导出表生成 `.def` 文件（同时覆盖按名导出与 `NONAME` 序号导出）。 */
function generateProxyDef(exportsInfo) {
  const lines = ["EXPORTS"];
  for (const entry of exportsInfo.entries) {
    if (entry.name) {
      lines.push(`  ${entry.name}=lg_fwd_${entry.ordinal} @${entry.ordinal}`);
    } else {
      lines.push(`  lg_fwd_${entry.ordinal} @${entry.ordinal} NONAME`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 生成 32 位全量转发跳板 C 源码：
 * 在 `DLL_PROCESS_ATTACH` 时加载真系统库并调用宿主钩子文件提供的 `lg_proxy_on_attach()`，
 * 在 `DLL_PROCESS_DETACH` 时调用 `lg_proxy_on_detach()`。
 */
function generateProxyForwarderC(dllName, exportsInfo) {
  if (!/^[A-Za-z0-9._-]+$/.test(dllName) || dllName.length > PE32.maxDllNameLen) {
    throw new Error(`非法系统 DLL 名称：${JSON.stringify(dllName)}`);
  }
  const entries = exportsInfo.entries;
  const count = entries.length;
  const lines = [
    `/* Auto-generated 32-bit full export forwarder for ${dllName} (${count} exports) */`,
    "#define WIN32_LEAN_AND_MEAN",
    "#include <windows.h>",
    "#include <stdint.h>",
    "",
    "void lg_proxy_on_attach(void);",
    "void lg_proxy_on_detach(void);",
    "",
    `static HMODULE g_real_dll = NULL;`,
    `static FARPROC g_real_procs[${Math.max(1, count)}];`,
    "",
    "static int lg_load_real_dll(void) {",
    "  char sysdir[MAX_PATH];",
    "  UINT n = GetSystemDirectoryA(sysdir, MAX_PATH - 32);",
    "  if (n == 0 || n >= MAX_PATH - 32) return 0;",
    `  const char *leaf = "\\\\${dllName}";`,
    "  for (UINT i = 0; leaf[i]; i++) sysdir[n++] = leaf[i];",
    "  sysdir[n] = 0;",
    "  g_real_dll = LoadLibraryA(sysdir);",
    "  if (!g_real_dll) return 0;",
  ];
  entries.forEach((entry, idx) => {
    if (entry.name) {
      lines.push(`  g_real_procs[${idx}] = GetProcAddress(g_real_dll, "${entry.name}");`);
    } else {
      lines.push(
        `  g_real_procs[${idx}] = GetProcAddress(g_real_dll, (LPCSTR)(uintptr_t)${entry.ordinal});`,
      );
    }
  });
  lines.push("  return 1;");
  lines.push("}");
  lines.push("");

  entries.forEach((entry, idx) => {
    lines.push(
      `__attribute__((naked)) void lg_fwd_${entry.ordinal}(void) { __asm__("jmp *%0" : : "m"(g_real_procs[${idx}])); }`,
    );
  });

  lines.push("");
  lines.push("BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID reserved) {");
  lines.push("  (void)reserved;");
  lines.push("  if (reason == DLL_PROCESS_ATTACH) {");
  lines.push("    DisableThreadLibraryCalls(hinst);");
  lines.push("    if (!lg_load_real_dll()) return FALSE;");
  lines.push("    lg_proxy_on_attach();");
  lines.push("  } else if (reason == DLL_PROCESS_DETACH) {");
  lines.push("    lg_proxy_on_detach();");
  lines.push("  }");
  lines.push("  return TRUE;");
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

/**
 * 生成跨引擎通用代理核心头文件 `lg_proxy_core.h`：
 * - `lg_patch_iat`：兼容 INT 与无 INT（`OriginalFirstThunk == 0`，如 Delphi PE），扫全表不提前 `break`；
 * - `lg_hotpatch_api`：标准 Win32 `/hotpatch`（`8B FF` + 前 5B `90/CC`，自动跟随 `FF 25`/`E9` 转发桩），兼容运行时动态解析 IAT 的 32 位 PE；
 * - `lg_hook_api`：优先 `lg_hotpatch_api`，未命中时自动回退主模块 `lg_patch_iat`；
 * - `lg_load_private_font` / `lg_unload_private_font`：`FR_PRIVATE` 免安装加载校准 `LGBaseFont`；
 * - `lg_set_ansi_window_title_w`：经 `DefWindowProcW(WM_SETTEXT)` 绕过 `user32` `W → ACP → A` 有损转码；
 * - `enableTunnel` 为 true 时附带 SJIS 静态（`g_static_tunnel`）+ 动态（`0xF8..0xF9` 临界区）编解码器。
 */
function generateProxyCoreHeader(options = {}) {
  const enableTunnel = options.enableTunnel ?? true;
  const lines = [
    "/* Auto-generated by generic-package/scripts/proxy-dll.mjs */",
    "#pragma once",
    "#define WIN32_LEAN_AND_MEAN",
    "#include <windows.h>",
    "#include <stdint.h>",
    "#include <string.h>",
    "",
    "static int lg_stricmp_ascii(const char *a, const char *b) {",
    "  while (*a && *b) {",
    "    unsigned char ca = (unsigned char)*a++;",
    "    unsigned char cb = (unsigned char)*b++;",
    "    if (ca >= 'A' && ca <= 'Z') ca += 32;",
    "    if (cb >= 'A' && cb <= 'Z') cb += 32;",
    "    if (ca != cb) return (int)ca - (int)cb;",
    "  }",
    "  return (int)(unsigned char)*a - (int)(unsigned char)*b;",
    "}",
    "",
    "/* 扫描 PE 全部导入描述符，兼容 INT 与无 INT（FirstThunk 按地址匹配），命中不提前 break。 */",
    "static int lg_patch_iat(HMODULE mod, const char *dllName, const char *funcName, void *hookFn, void **origOut) {",
    "  if (!mod || !dllName || !funcName || !hookFn) return 0;",
    "  HMODULE targetDll = GetModuleHandleA(dllName);",
    "  if (!targetDll) targetDll = LoadLibraryA(dllName);",
    "  FARPROC realAddr = targetDll ? GetProcAddress(targetDll, funcName) : NULL;",
    "  if (origOut && !*origOut && realAddr) *origOut = (void *)realAddr;",
    "  uint8_t *base = (uint8_t *)mod;",
    "  IMAGE_DOS_HEADER *dos = (IMAGE_DOS_HEADER *)base;",
    "  if (dos->e_magic != IMAGE_DOS_SIGNATURE) return 0;",
    "  IMAGE_NT_HEADERS32 *nt = (IMAGE_NT_HEADERS32 *)(base + dos->e_lfanew);",
    "  if (nt->Signature != IMAGE_NT_SIGNATURE) return 0;",
    "  IMAGE_DATA_DIRECTORY dir = nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];",
    "  if (!dir.VirtualAddress) return 0;",
    "  IMAGE_IMPORT_DESCRIPTOR *desc = (IMAGE_IMPORT_DESCRIPTOR *)(base + dir.VirtualAddress);",
    "  int patched = 0;",
    "  for (; desc->Name; desc++) {",
    "    const char *curDll = (const char *)(base + desc->Name);",
    "    if (lg_stricmp_ascii(curDll, dllName) != 0) continue;",
    "    IMAGE_THUNK_DATA32 *iat = (IMAGE_THUNK_DATA32 *)(base + desc->FirstThunk);",
    "    IMAGE_THUNK_DATA32 *intTbl = desc->OriginalFirstThunk ? (IMAGE_THUNK_DATA32 *)(base + desc->OriginalFirstThunk) : NULL;",
    "    for (size_t i = 0; iat[i].u1.Function; i++) {",
    "      int match = 0;",
    "      if (intTbl && !IMAGE_SNAP_BY_ORDINAL32(intTbl[i].u1.Ordinal)) {",
    "        IMAGE_IMPORT_BY_NAME *imp = (IMAGE_IMPORT_BY_NAME *)(base + intTbl[i].u1.AddressOfData);",
    "        if (strcmp((const char *)imp->Name, funcName) == 0) match = 1;",
    "      }",
    "      if (!match && realAddr && (FARPROC)(uintptr_t)iat[i].u1.Function == realAddr) match = 1;",
    "      if (!match) continue;",
    "      if (origOut && !*origOut) *origOut = (void *)(uintptr_t)iat[i].u1.Function;",
    "      DWORD oldProt = 0;",
    "      if (VirtualProtect(&iat[i].u1.Function, sizeof(DWORD), PAGE_READWRITE, &oldProt)) {",
    "        iat[i].u1.Function = (DWORD)(uintptr_t)hookFn;",
    "        VirtualProtect(&iat[i].u1.Function, sizeof(DWORD), oldProt, &oldProt);",
    "        patched++;",
    "      }",
    "    }",
    "  }",
    "  return patched;",
    "}",
    "",
    "/* 标准 Win32 /hotpatch 挂钩：自动追踪 FF 25 / E9 转发桩，校验 8B FF + 前 5B 90/CC 后原子落位，兼容动态解析 IAT 的 32 位 PE。 */",
    "static int lg_hotpatch_api(const char *dllName, const char *funcName, void *hookFn, void **origOut) {",
    "  if (!dllName || !funcName || !hookFn) return 0;",
    "  HMODULE mod = GetModuleHandleA(dllName);",
    "  if (!mod) mod = LoadLibraryA(dllName);",
    "  if (!mod) return 0;",
    "  uint8_t *fn = (uint8_t *)GetProcAddress(mod, funcName);",
    "  if (!fn) return 0;",
    "  for (int hop = 0; hop < 3; hop++) {",
    "    if (fn[0] == 0x8B && fn[1] == 0xFF) break; /* 已抵达标准 mov edi, edi 热补丁入口 */",
    "    if (fn[0] == 0xFF && fn[1] == 0x25) { /* 跟随 JMP [imm32] 导入表转发桩 */",
    "      uint8_t **slot = *(uint8_t ***)(fn + 2);",
    "      if (!slot || !*slot) break;",
    "      fn = *slot;",
    "    } else if (fn[0] == 0xE9) { /* 跟随 JMP rel32 相对跳转桩 */",
    "      fn = fn + 5 + *(int32_t *)(fn + 1);",
    "    } else {",
    "      break;",
    "    }",
    "  }",
    "  if (!(fn[0] == 0x8B && fn[1] == 0xFF)) return 0;",
    "  for (int i = -5; i < 0; i++) {",
    "    if (fn[i] != 0x90 && fn[i] != 0xCC) return 0; /* 校验前 5B 均为 NOP/INT3 填充 */",
    "  }",
    "  DWORD oldProt = 0;",
    "  if (!VirtualProtect(fn - 5, 7, PAGE_EXECUTE_READWRITE, &oldProt)) return 0;",
    "  fn[-5] = 0xE9; /* 写入 5B 长跳指向 hookFn */",
    "  *(int32_t *)(fn - 4) = (int32_t)((uint8_t *)hookFn - fn);",
    "  *(volatile uint16_t *)fn = 0xF9EB; /* 原子写入 2B 短跳 jmp -7 至 fn[-5] */",
    "  FlushInstructionCache(GetCurrentProcess(), fn - 5, 7);",
    "  VirtualProtect(fn - 5, 7, oldProt, &oldProt);",
    "  if (origOut) *origOut = (void *)(fn + 2); /* 跳过 2B 热补丁头进入原函数体 */",
    "  return 1;",
    "}",
    "",
    "/* 统一挂钩入口：优先标准 /hotpatch（兼容动态 IAT 虚拟封装 PE），未命中时回退主模块 IAT 挂钩。 */",
    "static int lg_hook_api(const char *dllName, const char *funcName, void *hookFn, void **origOut) {",
    "  if (lg_hotpatch_api(dllName, funcName, hookFn, origOut)) return 1;",
    "  return lg_patch_iat(GetModuleHandleA(NULL), dllName, funcName, hookFn, origOut);",
    "}",
    "",
    "/* 绕过 user32 对 ANSI 窗口的 W -> ACP -> A 有损转码，安全刷新顶层窗口标题。 */",
    "static inline LRESULT lg_set_ansi_window_title_w(HWND hwnd, const wchar_t *wtitle) {",
    "  return DefWindowProcW(hwnd, WM_SETTEXT, 0, (LPARAM)wtitle);",
    "}",
    "",
    "/* 私有加载同目录校准字体（免系统安装，退进程自动卸载）。 */",
    "static INIT_ONCE g_lg_font_once = INIT_ONCE_STATIC_INIT;",
    "static wchar_t g_lg_font_path[MAX_PATH * 2];",
    "static int g_lg_font_loaded = 0;",
    "",
    "static BOOL CALLBACK lg_font_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {",
    "  (void)once; (void)ctx;",
    "  const wchar_t *leaf = (const wchar_t *)param;",
    "  wchar_t dir[MAX_PATH * 2];",
    "  DWORD n = GetModuleFileNameW(NULL, dir, MAX_PATH * 2 - 96);",
    "  if (n == 0 || n >= MAX_PATH * 2 - 96) return TRUE;",
    "  while (n > 0 && dir[n - 1] != L'\\\\' && dir[n - 1] != L'/') n--;",
    "  for (DWORD i = 0; leaf[i] && n < MAX_PATH * 2 - 2; i++) dir[n++] = leaf[i];",
    "  dir[n] = 0;",
    "  if (AddFontResourceExW(dir, FR_PRIVATE, NULL) > 0) {",
    "    for (DWORD i = 0; i <= n; i++) g_lg_font_path[i] = dir[i];",
    "    g_lg_font_loaded = 1;",
    "  }",
    "  return TRUE;",
    "}",
    "",
    "static int lg_load_private_font(const wchar_t *fileName) {",
    "  InitOnceExecuteOnce(&g_lg_font_once, lg_font_init_cb, (PVOID)fileName, NULL);",
    "  return g_lg_font_loaded;",
    "}",
    "",
    "static void lg_unload_private_font(void) {",
    "  if (g_lg_font_loaded && g_lg_font_path[0]) {",
    "    RemoveFontResourceExW(g_lg_font_path, FR_PRIVATE, NULL);",
    "    g_lg_font_loaded = 0;",
    "  }",
    "}",
  ];

  if (enableTunnel) {
    lines.push(
      "",
      "/* SJIS 隧道运行时（需在本头文件前 #include 由 encoding.mjs 导出的静态隧道表头）。 */",
      "static uint16_t g_lg_tunnel[256][256];",
      "static uint16_t g_lg_rev_tunnel[65536];",
      "static CRITICAL_SECTION g_lg_tunnel_cs;",
      "static int g_lg_tunnel_ready = 0;",
      "static uint8_t g_lg_dyn_lead = 0xF8;",
      "static uint8_t g_lg_dyn_trail = 0x40;",
      "",
      "static inline int lg_is_sjis_lead(uint8_t b) {",
      "  return (b >= 0x81 && b <= 0x9F) || (b >= 0xE0 && b <= 0xFC);",
      "}",
      "",
      "static void lg_tunnel_init(void) {",
      "  if (g_lg_tunnel_ready) return;",
      "  InitializeCriticalSection(&g_lg_tunnel_cs);",
      "  memset(g_lg_tunnel, 0, sizeof(g_lg_tunnel));",
      "  memset(g_lg_rev_tunnel, 0, sizeof(g_lg_rev_tunnel));",
      "  for (uint32_t i = 0; i < g_static_tunnel_count; i++) {",
      "    uint8_t b0 = g_static_tunnel[i].lead;",
      "    uint8_t b1 = g_static_tunnel[i].trail;",
      "    uint16_t u16 = g_static_tunnel[i].u16;",
      "    g_lg_tunnel[b0][b1] = u16;",
      "    if (u16 && !g_lg_rev_tunnel[u16]) g_lg_rev_tunnel[u16] = (uint16_t)((b0 << 8) | b1);",
      "  }",
      "  g_lg_tunnel_ready = 1;",
      "}",
      "",
      "static void lg_tunnel_destroy(void) {",
      "  if (g_lg_tunnel_ready) { DeleteCriticalSection(&g_lg_tunnel_cs); g_lg_tunnel_ready = 0; }",
      "}",
      "",
      "static wchar_t lg_tunnel_decode_char(UINT ch) {",
      "  if (ch > 0xFF) {",
      "    uint8_t b0 = (uint8_t)((ch >> 8) & 0xFF);",
      "    uint8_t b1 = (uint8_t)(ch & 0xFF);",
      "    uint16_t mapped = g_lg_tunnel[b0][b1];",
      "    if (mapped) return (wchar_t)mapped;",
      "    char pair[2] = { (char)b0, (char)b1 };",
      "    wchar_t w = 0;",
      "    if (MultiByteToWideChar(932, 0, pair, 2, &w, 1) == 1) return w;",
      "    return (wchar_t)ch;",
      "  }",
      "  if (ch < 0x80) return (wchar_t)ch;",
      "  char s = (char)(ch & 0xFF);",
      "  wchar_t w = 0;",
      "  if (MultiByteToWideChar(932, 0, &s, 1, &w, 1) == 1) return w;",
      "  return (wchar_t)ch;",
      "}",
      "",
      "/* 返回写入的 wchar_t 数量（不含末尾 NUL）；始终在容量允许时补 NUL。 */",
      "static int lg_tunnel_decode_to_wide(const char *src, int srcLen, wchar_t *dst, int dstCap) {",
      "  if (!src || !dst || dstCap <= 0) return 0;",
      "  int n = srcLen < 0 ? (int)strlen(src) : srcLen;",
      "  int out = 0;",
      "  for (int i = 0; i < n && out < dstCap - 1; ) {",
      "    uint8_t b0 = (uint8_t)src[i];",
      "    if (lg_is_sjis_lead(b0) && i + 1 < n) {",
      "      uint8_t b1 = (uint8_t)src[i + 1];",
      "      uint16_t mapped = g_lg_tunnel[b0][b1];",
      "      if (mapped) {",
      "        dst[out++] = (wchar_t)mapped;",
      "      } else {",
      "        wchar_t w = 0;",
      "        int c = MultiByteToWideChar(932, 0, src + i, 2, &w, 1);",
      "        dst[out++] = c == 1 ? w : L'?';",
      "      }",
      "      i += 2;",
      "    } else if (b0 < 0x80) {",
      "      dst[out++] = (wchar_t)b0;",
      "      i += 1;",
      "    } else {",
      "      wchar_t w = 0;",
      "      int c = MultiByteToWideChar(932, 0, src + i, 1, &w, 1);",
      "      dst[out++] = c == 1 ? w : L'?';",
      "      i += 1;",
      "    }",
      "  }",
      "  dst[out] = 0;",
      "  return out;",
      "}",
      "",
      "/* 将 Unicode 宽串编回合法 SJIS/隧道字节（优先无损 CP932 且不撞静态槽，否则复用/分配 0xF8..0xF9 动态槽）。 */",
      "static int lg_tunnel_encode_from_wide(const wchar_t *src, int srcLen, char *dst, int dstCap) {",
      "  if (!src || !dst || dstCap <= 0 || !g_lg_tunnel_ready) return 0;",
      "  int n = srcLen < 0 ? (int)wcslen(src) : srcLen;",
      "  int out = 0;",
      "  for (int i = 0; i < n && out < dstCap - 1; i++) {",
      "    wchar_t w = src[i];",
      "    if (w < 0x80) { dst[out++] = (char)w; continue; }",
      "    uint16_t rev = g_lg_rev_tunnel[(uint16_t)w];",
      "    if (rev) {",
      "      if (out + 2 >= dstCap) break;",
      "      dst[out++] = (char)(rev >> 8);",
      "      dst[out++] = (char)(rev & 0xFF);",
      "      continue;",
      "    }",
      "    char mb[4];",
      "    BOOL usedDefault = FALSE;",
      "    int mbLen = WideCharToMultiByte(932, WC_NO_BEST_FIT_CHARS, &w, 1, mb, sizeof(mb), NULL, &usedDefault);",
      "    if (mbLen == 1 && !usedDefault) { dst[out++] = mb[0]; continue; }",
      "    if (mbLen == 2 && !usedDefault && !g_lg_tunnel[(uint8_t)mb[0]][(uint8_t)mb[1]]) {",
      "      if (out + 2 >= dstCap) break;",
      "      dst[out++] = mb[0];",
      "      dst[out++] = mb[1];",
      "      continue;",
      "    }",
      "    uint16_t slot = 0;",
      "    EnterCriticalSection(&g_lg_tunnel_cs);",
      "    slot = g_lg_rev_tunnel[(uint16_t)w];",
      "    if (!slot) {",
      "      while (g_lg_dyn_lead <= 0xF9) {",
      "        uint8_t b0 = g_lg_dyn_lead;",
      "        uint8_t b1 = g_lg_dyn_trail++;",
      "        if (g_lg_dyn_trail > 0xFC) { g_lg_dyn_lead++; g_lg_dyn_trail = 0x40; }",
      "        if (b1 == 0x5C || b1 == 0x7F) continue;",
      "        if (g_lg_tunnel[b0][b1]) continue;",
      "        g_lg_tunnel[b0][b1] = (uint16_t)w;",
      "        slot = (uint16_t)((b0 << 8) | b1);",
      "        g_lg_rev_tunnel[(uint16_t)w] = slot;",
      "        break;",
      "      }",
      "    }",
      "    LeaveCriticalSection(&g_lg_tunnel_cs);",
      "    if (slot) {",
      "      if (out + 2 >= dstCap) break;",
      "      dst[out++] = (char)(slot >> 8);",
      "      dst[out++] = (char)(slot & 0xFF);",
      "    } else {",
      "      dst[out++] = '?';",
      "    }",
      "  }",
      "  dst[out] = 0;",
      "  return out;",
      "}",
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * 一键生成 32 位代理 DLL 骨架（`.def`、全量转发 `.c`、`lg_proxy_core.h`）。
 * @param {{ dllName: string, systemDllPath?: string, enableTunnel?: boolean }} options
 */
export function buildProxyScaffold(options) {
  const { dllName, enableTunnel = true } = options;
  const sysPath =
    options.systemDllPath ??
    path.join(process.env.SystemRoot ?? "C:\\Windows", "SysWOW64", dllName); // 默认定位本机 32 位系统库
  const exportsInfo = parsePeExports(sysPath);
  return {
    def: generateProxyDef(exportsInfo),
    forwarderC: generateProxyForwarderC(dllName, exportsInfo),
    coreH: generateProxyCoreHeader({ enableTunnel }),
    exportCount: exportsInfo.entries.length,
  };
}
