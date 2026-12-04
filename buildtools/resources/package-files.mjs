const EXCLUDED_DIRECTORIES = new Set(["docs", "man", "test", "example", "examples"]);
const LICENSE_FILE = /^(?:licen[cs]e|notice|copying)(?:[._-].*)?$/iu;
const EXCLUDED_FILE = /(?:\.map|\.d\.(?:ts|mts|cts)|\.md)$/iu;

/** 只部署运行时文件，同时保留第三方许可材料。 */
export function keep_deployed_package_path(relative) {
  const segments = relative.split("/").filter(Boolean);
  if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment.toLowerCase()))) return false;
  const name = segments.at(-1) ?? "";
  if (LICENSE_FILE.test(name)) return true;
  return !EXCLUDED_FILE.test(name);
}
