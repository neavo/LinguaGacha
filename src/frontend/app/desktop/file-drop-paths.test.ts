import { describe, expect, it, vi } from "vitest";
import { has_path_drop_payload, resolve_dropped_paths } from "./file-drop-paths";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

function create_transfer(args: {
  files?: File[];
  types?: string[];
  uri_list?: string;
}): DataTransfer {
  return {
    files: args.files ?? [],
    types: args.types ?? [],
    getData: (type: string) => (type === "text/uri-list" ? (args.uri_list ?? "") : ""),
  } as unknown as DataTransfer;
}

describe("file-drop-paths", () => {
  it("优先通过桌面桥解析本地文件路径", () => {
    const get_path = vi
      .fn()
      .mockReturnValueOnce("E:\\demo\\a.lg")
      .mockReturnValueOnce("E:\\demo\\b.lg");
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock({ methods: { getPathForFile: get_path } }),
    });
    const transfer = create_transfer({
      files: [new File([], "a.lg"), new File([], "b.lg")],
      types: ["Files"],
    });
    expect(has_path_drop_payload(transfer)).toBe(true);
    expect(resolve_dropped_paths(transfer)).toEqual(["E:\\demo\\a.lg", "E:\\demo\\b.lg"]);
  });

  it("桌面桥异常时回退解析 text/uri-list，忽略注释与非文件 URL", () => {
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock({
        methods: {
          getPathForFile: () => {
            throw new Error("unavailable");
          },
        },
      }),
    });
    expect(
      resolve_dropped_paths(
        create_transfer({
          files: [new File([], "unknown.lg")],
          types: ["text/uri-list"],
          uri_list:
            "# comment\nfile:///C:/My%20Book/demo.lg\nfile:///tmp/other.lg\nhttps://example.com/x",
        }),
      ),
    ).toEqual(["C:\\My Book\\demo.lg", "/tmp/other.lg"]);
    expect(
      resolve_dropped_paths(create_transfer({ uri_list: "https://example.com/file\ninvalid" })),
    ).toEqual([]);
  });
});
