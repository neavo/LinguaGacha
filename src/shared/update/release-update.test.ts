import { describe, expect, it } from "vitest";

import { parse_release_snapshot } from "./release-update";

describe("release-update", () => {
  it("解析 R2 发布快照的双源地址、摘要与 Windows 资产", () => {
    expect(
      parse_release_snapshot({
        tag_name: "v1.2.4",
        html_url: "https://github.com/neavo/LinguaGacha/releases/tag/v1.2.4",
        body: "notes",
        assets: [
          {
            name: "LinguaGacha_v1.2.4_Windows_x64.zip",
            download_urls: [
              "https://lg-gh.neavo.me/releases/v1.2.4/x64.zip",
              "https://github.com/neavo/LinguaGacha/releases/download/v1.2.4/x64.zip",
              "https://lg-gh.neavo.me/releases/v1.2.4/x64.zip",
              "file:///bad.zip",
            ],
            digest: `sha256:${"AB".repeat(32)}`,
          },
          {
            name: "LinguaGacha_MANUAL_BUILD_v1.2.4_Windows_arm64.zip",
            download_urls: ["https://lg-gh.neavo.me/releases/v1.2.4/arm64.zip"],
            digest: "md5:bad",
          },
        ],
      }),
    ).toEqual({
      latest_version: "1.2.4",
      release_url: "https://github.com/neavo/LinguaGacha/releases/tag/v1.2.4",
      release_notes: "notes",
      windows_assets: {
        x64: {
          urls: [
            "https://lg-gh.neavo.me/releases/v1.2.4/x64.zip",
            "https://github.com/neavo/LinguaGacha/releases/download/v1.2.4/x64.zip",
          ],
          sha256: "ab".repeat(32),
        },
      },
    });
  });

  it("只消费统一清单的 download_urls 与 SHA-256 契约", () => {
    expect(
      parse_release_snapshot({
        tag_name: "release-01.002.0003",
        html_url: "https://example.com/release",
        assets: [
          {
            name: "LinguaGacha_v1.2.3_Windows_x64.zip",
            browser_download_url: "https://example.com/x64.zip",
            digest: `sha256:${"ab".repeat(32)}`,
          },
          {
            name: "LinguaGacha_v1.2.3_Windows_arm64.zip",
            download_urls: ["https://example.com/arm64.zip"],
            digest: "md5:bad",
          },
        ],
      }),
    ).toEqual({
      latest_version: "1.2.3",
      release_url: "https://example.com/release",
      release_notes: "",
      windows_assets: {},
    });
  });

  it.each([
    null,
    { tag_name: "nightly", html_url: "https://example.com" },
    { tag_name: "v1.2.3", html_url: "file:///release" },
  ])("拒绝非法发布结构 %#", (payload) => {
    expect(parse_release_snapshot(payload)).toBeNull();
  });
});
