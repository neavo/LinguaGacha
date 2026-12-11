import { existsSync } from "node:fs";
import path from "node:path";

const EXACT_SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u; // 禁止 ^/~ 浮动范围，防止跨包协议与随包工具漂移

/** 仓库级文档链接与依赖清单静态门闩。 */
export function create_repo_contract_rules() {
  return [create_docs_integrity_rule(), create_package_manifest_rule()];
}

/** 保证 AGENTS.md 与 docs/ 下的文档清单、相对链接和标题锚点始终有效。 */
function create_docs_integrity_rule() {
  return {
    name: "文档集合与链接边界",
    check(context) {
      const errors = [];
      const docs_dir = path.join(context.project_root, "docs");
      const doc_files = context.files
        .filter((file_path) => file_path.endsWith(".md"))
        .map((file_path) => path.relative(docs_dir, file_path).replaceAll(path.sep, "/"));
      const checked_files = [
        path.join(context.project_root, "AGENTS.md"),
        ...doc_files.map((name) => path.join(docs_dir, name)),
      ];
      const anchors_by_file = new Map();
      const get_anchors = (file_path) => {
        if (!anchors_by_file.has(file_path)) {
          anchors_by_file.set(file_path, collect_markdown_anchors(context.read_file(file_path)));
        }
        return anchors_by_file.get(file_path);
      };

      // ARCHITECTURE.md 的专题入口表必须与 docs/ 下全部 Markdown 文件一致。
      const architecture_path = path.join(docs_dir, "ARCHITECTURE.md");
      if (existsSync(architecture_path)) {
        const listed_docs = collect_architecture_topic_docs(context.read_file(architecture_path));
        for (const doc_name of doc_files) {
          if (doc_name !== "ARCHITECTURE.md" && !listed_docs.has(doc_name)) {
            errors.push({
              relative_path: "docs/ARCHITECTURE.md",
              message: `专题入口缺少文档 ${doc_name}`,
            });
          }
        }
        for (const listed_name of listed_docs) {
          if (!doc_files.includes(listed_name)) {
            errors.push({
              relative_path: "docs/ARCHITECTURE.md",
              message: `专题入口引用了不存在的文档 ${listed_name}`,
            });
          }
        }
      }

      for (const file_path of checked_files) {
        if (!existsSync(file_path)) continue;
        const relative_path = context.relative_path(file_path);
        const content = context.read_file(file_path);
        for (const link of collect_markdown_links(content)) {
          const [raw_target, raw_anchor] = link.href.split("#", 2);
          const target_path =
            raw_target === "" ? file_path : path.resolve(path.dirname(file_path), raw_target);
          if (!existsSync(target_path)) {
            errors.push({
              relative_path,
              line: link.line,
              message: `文档链接目标不存在：${link.href}`,
            });
            continue;
          }
          if (raw_anchor !== undefined && raw_anchor !== "" && target_path.endsWith(".md")) {
            const decoded_anchor = decodeURIComponent(raw_anchor).toLowerCase();
            if (!get_anchors(target_path).has(decoded_anchor)) {
              errors.push({
                relative_path,
                line: link.line,
                message: `文档锚点不存在：${link.href}`,
              });
            }
          }
        }
      }

      return errors;
    },
  };
}

/** 校验 Pi 同仓库包精确同版、KaTeX 无嵌套异版与后端解析器包声明。 */
function create_package_manifest_rule() {
  return {
    name: "依赖清单契约",
    check(context) {
      const errors = [];
      const manifest_path = path.join(context.project_root, "package.json");
      const manifest = JSON.parse(context.read_file(manifest_path));
      const all_deps = { ...manifest.dependencies, ...manifest.devDependencies };

      // Pi 同仓库包按同一精确版本升级，避免跨包协议与持久化 schema 漂移。
      const pi_entries = Object.entries(all_deps).filter(([name]) =>
        name.startsWith("@earendil-works/"),
      );
      const pi_versions = new Set();
      for (const [name, version] of pi_entries) {
        if (typeof version !== "string" || !EXACT_SEMVER_PATTERN.test(version)) {
          errors.push({
            relative_path: "package.json",
            message: `${name} 必须使用精确版本号（当前为 ${version}）`,
          });
        } else {
          pi_versions.add(version);
        }
      }
      if (pi_versions.size > 1) {
        errors.push({
          relative_path: "package.json",
          message: `@earendil-works/* 同仓库包版本必须一致（当前包含 ${[...pi_versions].join(", ")}）`,
        });
      }

      // 后端动态解析器包与 Python 语法包都必须在依赖中显式声明。
      const required_parsers = [...(manifest.backendParserPackages ?? []), "tree-sitter-python"];
      for (const pkg of required_parsers) {
        if (all_deps[pkg] === undefined) {
          errors.push({
            relative_path: "package.json",
            message: `backendParserPackages 声明的 ${pkg} 缺失于依赖列表`,
          });
        }
      }

      if (
        typeof manifest.bundledTools?.uv !== "string" ||
        !EXACT_SEMVER_PATTERN.test(manifest.bundledTools.uv)
      ) {
        errors.push({
          relative_path: "package.json",
          message: "bundledTools.uv 必须是规范的精确版本号",
        });
      }

      // KaTeX 样式与 @streamdown/math 渲染器须共享同一已解析版本。
      const lock_path = path.join(context.project_root, "package-lock.json");
      if (existsSync(lock_path)) {
        const lock = JSON.parse(context.read_file(lock_path));
        if (lock.packages?.["node_modules/@streamdown/math/node_modules/katex"] !== undefined) {
          errors.push({
            relative_path: "package-lock.json",
            message: "检测到 @streamdown/math 嵌套了独立版本 katex，须与根 katex 版本对齐",
          });
        }
      }

      return errors;
    },
  };
}

/** 提取 ARCHITECTURE.md 专题入口表中引用的 docs 文件名。 */
function collect_architecture_topic_docs(content) {
  const result = new Set();
  const lines = content.split(/\r?\n/u);
  let in_topic_section = false;
  for (const line of lines) {
    if (/^##\s+.*专题入口\s*$/u.test(line)) {
      in_topic_section = true;
      continue;
    }
    if (in_topic_section && /^##\s+/u.test(line)) break;
    if (!in_topic_section) continue;
    for (const match of line.matchAll(/\[[^\]]+\]\(([^)#\s]+\.md)(?:#[^)\s]+)?\)/gu)) {
      const target = match[1];
      if (!target.startsWith("http") && !target.startsWith("../")) result.add(target);
    }
  }
  return result;
}

/** 按 GitHub 标题锚点规则提取 Markdown 文档内全部可用锚点。 */
function collect_markdown_anchors(content) {
  const anchors = new Set();
  const counts = new Map();
  let in_fence = false;
  for (const line of content.split(/\r?\n/u)) {
    if (/^\s*```/u.test(line)) {
      in_fence = !in_fence;
      continue;
    }
    if (in_fence) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*$/u.exec(line);
    if (!match) continue;
    const base = slugify_github_heading(match[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

/** 与 GitHub/GFM 一致的标题 slug 规则：保留字母数字空格连字符与下划线，空格转连字符。 */
function slugify_github_heading(text) {
  return text
    .replace(/`([^`]*)`/gu, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, "")
    .replace(/ /gu, "-");
}

/** 收集 Markdown 正文中的本地相对链接，跳过围栏代码块与行内代码。 */
function collect_markdown_links(content) {
  const links = [];
  const lines = content.split(/\r?\n/u);
  let in_fence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/u.test(line)) {
      in_fence = !in_fence;
      continue;
    }
    if (in_fence) continue;
    // 用空格替换行内代码，既跳过代码内的伪链接，也保留 [`text`](url) 这类反引号链接文本。
    const without_code = line.replace(/`[^`]*`/gu, " ");
    for (const match of without_code.matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)\)/gu)) {
      const href = match[1];
      if (/^(?:https?:|mailto:|file:|#?$)/u.test(href)) continue;
      links.push({ href, line: index + 1 });
    }
  }
  return links;
}
