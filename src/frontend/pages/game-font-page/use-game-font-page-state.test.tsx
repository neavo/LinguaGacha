import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { useGameFontPageState } from "@frontend/pages/game-font-page/use-game-font-page-state";
import { create_desktop_bridge_api_mock } from "../../../test/desktop-bridge-mock";

const toast = vi.hoisted(() => ({ push_toast: vi.fn(), push_error_toast: vi.fn() }));
vi.mock("@frontend/app/feedback/desktop-toast", () => ({
  push_toast: toast.push_toast,
  push_error_toast: toast.push_error_toast,
  run_modal_progress_toast: (args: { task: () => Promise<unknown> }) => args.task(),
}));
vi.mock("@frontend/app/locale/locale-context", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@frontend/app/desktop/desktop-api", async (import_original) => ({
  ...(await import_original<typeof import("@frontend/app/desktop/desktop-api")>()),
  api_fetch: vi.fn(),
}));

const FONT_PATH = "E:/font.ttf";
const GAME_PATH = "E:/game/Game.exe";
const INSPECT = "/api/toolbox/game-font/inspect";

function Probe(props: { on_state: (state: ReturnType<typeof useGameFontPageState>) => void }) {
  const state = useGameFontPageState();
  useEffect(() => {
    props.on_state(state);
  });
  return null;
}

describe("useGameFontPageState", () => {
  let container: HTMLDivElement;
  let root: Root;
  let state: ReturnType<typeof useGameFontPageState>;

  beforeEach(async () => {
    Object.defineProperty(window, "desktopApp", {
      configurable: true,
      value: create_desktop_bridge_api_mock({
        methods: {
          pickGameFontFilePath: vi.fn(async () => ({ canceled: false, paths: [FONT_PATH] })),
          pickGameExecutablePath: vi.fn(async () => ({ canceled: false, paths: [GAME_PATH] })),
          pickSourceDirectoryPath: vi.fn(async () => ({ canceled: true, paths: [] })),
        },
      }),
    });
    vi.mocked(api_fetch).mockResolvedValue({});
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () => root.render(<Probe on_state={(next) => (state = next)} />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.mocked(api_fetch).mockReset();
    toast.push_toast.mockReset();
    toast.push_error_toast.mockReset();
  });

  async function select_both(): Promise<void> {
    await act(async () => state.pick_font_file());
    await act(async () => state.drop_path("game_path", GAME_PATH));
  }

  it("拒绝非法扩展名且不锁定，支持大小写 TTF；检查失败禁执行、修改失败可重试", async () => {
    await act(async () => state.drop_path("font_path", "E:/font.otf"));
    expect(state.paths.font_path).toBeNull();
    expect(toast.push_error_toast).toHaveBeenCalledTimes(1);
    expect(api_fetch).not.toHaveBeenCalled();

    vi.mocked(window.desktopApp.pickGameFontFilePath).mockResolvedValueOnce({
      canceled: false,
      paths: ["E:/bad.otf"],
    });
    await act(async () => state.pick_font_file());
    expect(state.input_locked).toBe(false);
    expect(state.paths.font_path).toBeNull();

    vi.mocked(api_fetch).mockRejectedValueOnce(new Error("Unsupported game"));
    await act(async () => state.drop_path("font_path", "E:/font.TtF"));
    await act(async () => state.drop_path("game_path", GAME_PATH));
    expect(api_fetch).toHaveBeenCalledWith(INSPECT, {
      font_path: "E:/font.TtF",
      game_path: GAME_PATH,
    });
    expect(state.can_apply).toBe(false);
    expect(state.input_locked).toBe(false);

    await act(async () => state.drop_path("game_path", GAME_PATH));
    expect(state.can_apply).toBe(true);
    vi.mocked(api_fetch).mockRejectedValueOnce(new Error("Write failed"));
    await act(async () => state.request_apply());
    await act(async () => state.confirm_apply());
    expect(toast.push_error_toast).toHaveBeenLastCalledWith(
      "app.feedback.operation_failed",
      expect.any(Error),
    );
    expect(state.can_apply).toBe(true);
  });

  it("Godot 排序弹窗支持取消恢复与确认顺序提交，二次执行不再重弹", async () => {
    const game_root = "E:/game";
    const orders = [{ game_root, ordered_pcks: ["patch.pck", "base.pck"] }];
    vi.mocked(api_fetch).mockResolvedValueOnce({
      godot_packs: [{ game_root, game_name: "game", external_pcks: ["base.pck", "patch.pck"] }],
    });
    await select_both();

    await act(async () => void state.request_apply());
    expect(state.godot_pack_order.dialog_props.games).toHaveLength(1);
    expect(state.confirm_open).toBe(false);
    await act(async () => state.godot_pack_order.finish(null));
    expect(state.can_apply).toBe(true);
    expect(api_fetch).toHaveBeenCalledTimes(1);

    await act(async () => void state.request_apply());
    await act(async () => state.godot_pack_order.finish(orders));
    expect(state.confirm_open).toBe(true);
    await act(async () => state.confirm_apply());
    expect(api_fetch).toHaveBeenLastCalledWith(
      "/api/toolbox/game-font/apply",
      expect.objectContaining({ godot_pack_orders: orders }),
    );

    await act(async () => state.request_apply());
    expect(state.godot_pack_order.dialog_props.games).toHaveLength(0);
    await act(async () => state.confirm_apply());
    expect(api_fetch).toHaveBeenLastCalledWith(
      "/api/toolbox/game-font/apply",
      expect.objectContaining({ godot_pack_orders: [{ game_root, ordered_pcks: [] }] }),
    );
  });

  it("确认与忙碌期间拒绝重复输入，更换或清除撤销旧资格", async () => {
    await act(async () => {
      void state.pick_font_file();
      void state.pick_font_file();
    });
    expect(window.desktopApp.pickGameFontFilePath).toHaveBeenCalledTimes(1);

    const pending = Promise.withResolvers<object>();
    vi.mocked(api_fetch).mockReturnValueOnce(pending.promise);
    act(() => void state.drop_path("game_path", GAME_PATH));
    expect(state.input_locked).toBe(true);
    await act(async () => state.drop_path("game_path", "E:/ignored"));
    await act(async () => state.clear_path("font_path"));
    await act(async () => pending.resolve({}));
    expect(state.paths).toEqual({ font_path: FONT_PATH, game_path: GAME_PATH });
    expect(state.can_apply).toBe(true);

    // 确认窗期间锁定输入，取消确认恢复资格；取消目录选择保留旧值。
    await act(async () => state.request_apply());
    await act(async () => state.clear_path("font_path"));
    expect(state.paths.font_path).toBe(FONT_PATH);
    act(() => state.close_confirm());
    await act(async () => state.pick_game_directory());
    expect(state.can_apply).toBe(true);

    await act(async () => state.clear_path("font_path"));
    expect(state.can_apply).toBe(false);
    await act(async () => state.request_apply());
    expect(state.confirm_open).toBe(false);
  });
});
