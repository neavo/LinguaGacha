import { compare_app_version, parse_app_version } from "../app-version";

export const GITHUB_REPOSITORY_URL = "https://github.com/neavo/LinguaGacha";
export const GITHUB_LATEST_RELEASE_URL =
  "https://github.com/neavo/LinguaGacha/releases/latest/download/latest.json";
export const R2_LATEST_RELEASE_URL = "https://lg-gh.neavo.me/latest.json";
export const RELEASE_MANIFEST_URLS = Object.freeze([
  R2_LATEST_RELEASE_URL,
  GITHUB_LATEST_RELEASE_URL,
]);

export type WindowsReleaseArch = "x64" | "arm64";

/** 面向 renderer 的展示信息，不暴露 main 持有的下载源与校验细节。 */
export type DesktopUpdateInfo = Readonly<{
  latest_version: string;
  release_notes: string;
  release_url: string;
}>;

export type WindowsReleaseDownloadAsset = Readonly<{
  urls: readonly string[];
  sha256: string;
}>;

export type ParsedReleaseSnapshot = DesktopUpdateInfo &
  Readonly<{
    windows_assets: Partial<Record<WindowsReleaseArch, WindowsReleaseDownloadAsset>>;
  }>;

const WINDOWS_RELEASE_ARCHES: readonly WindowsReleaseArch[] = ["x64", "arm64"];
const SHA256_DIGEST = /^sha256:([a-f0-9]{64})$/iu;

/** 解析由 R2 与 GitHub Release Asset 共同分发的统一发布清单。 */
export function parse_release_snapshot(payload: unknown): ParsedReleaseSnapshot | null {
  if (!is_record(payload)) return null;
  const version = extract_app_version(payload.tag_name);
  const release_url = normalize_http_url(payload.html_url);
  if (version === null || release_url === null) return null;

  const assets = Array.isArray(payload.assets) ? payload.assets.filter(is_record) : [];
  const windows_assets: Partial<Record<WindowsReleaseArch, WindowsReleaseDownloadAsset>> = {};
  for (const arch of WINDOWS_RELEASE_ARCHES) {
    const asset = select_windows_release_asset(assets, version, arch);
    if (asset === null) continue;
    const urls = read_asset_urls(asset);
    const digest = typeof asset.digest === "string" ? asset.digest.match(SHA256_DIGEST) : null;
    if (urls.length === 0 || digest?.[1] === undefined) continue;
    windows_assets[arch] = {
      urls,
      sha256: digest[1].toLowerCase(),
    };
  }

  return {
    latest_version: version,
    release_notes: typeof payload.body === "string" ? payload.body : "",
    release_url,
    windows_assets,
  };
}

/** 只接受严格升高的规范三段版本；无效当前版本不会误触发更新。 */
export function is_newer_release(latest_version: string, current_version: string): boolean {
  const latest = parse_app_version(latest_version);
  const current = parse_app_version(current_version);
  return latest !== null && current !== null && compare_app_version(latest, current) > 0;
}

export function normalize_windows_release_arch(value: unknown): WindowsReleaseArch | null {
  return value === "x64" || value === "arm64" ? value : null;
}

export function build_windows_release_zip_name(version: string, arch: WindowsReleaseArch): string {
  return `LinguaGacha_v${version}_Windows_${arch}.zip`;
}

function extract_app_version(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return parse_app_version(value.match(/[0-9]+\.[0-9]+\.[0-9]+/u)?.[0])?.value ?? null;
}

function normalize_http_url(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function select_windows_release_asset(
  assets: Record<string, unknown>[],
  version: string,
  arch: WindowsReleaseArch,
): Record<string, unknown> | null {
  const expected_name = build_windows_release_zip_name(version, arch);
  return assets.find((asset) => asset.name === expected_name) ?? null;
}

function read_asset_urls(asset: Record<string, unknown>): string[] {
  const candidates = Array.isArray(asset.download_urls) ? asset.download_urls : [];
  const urls: string[] = [];
  for (const candidate of candidates) {
    const url = normalize_http_url(candidate);
    if (url !== null && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function is_record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
