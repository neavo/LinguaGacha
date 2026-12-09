import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  capture_renderer_error: vi.fn(),
  request_user_attention: vi.fn<() => Promise<boolean>>(),
  play: vi.fn<() => Promise<void>>(),
}));

vi.mock("@frontend/app/diagnostics/renderer-error-reporter", () => ({
  capture_renderer_error: mocks.capture_renderer_error,
}));

class FakeAudio extends EventTarget {
  public static instances: FakeAudio[] = [];
  public currentTime = 0;
  public error: MediaError | null = null;
  public readonly play = mocks.play;
  public constructor() {
    super();
    FakeAudio.instances.push(this);
  }
  public emit(type: "ended" | "error"): void {
    this.dispatchEvent(new Event(type));
  }
}

describe("desktop-attention", () => {
  beforeEach(() => {
    mocks.capture_renderer_error.mockReset();
    mocks.request_user_attention.mockReset();
    mocks.play.mockReset().mockResolvedValue(undefined);
    FakeAudio.instances = [];
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("desktopApp", { requestUserAttention: mocks.request_user_attention });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("宿主返回 false 不初始化音频，播放中合并并发请求，ended 后复用单实例重播", async () => {
    const { request_user_attention } = await import("./desktop-attention");
    mocks.request_user_attention.mockResolvedValueOnce(false);
    await request_user_attention({ title: "Story", body: "Done" });
    expect(FakeAudio.instances).toHaveLength(0);

    const play_gate = Promise.withResolvers<void>();
    mocks.request_user_attention.mockResolvedValue(true);
    mocks.play.mockReturnValueOnce(play_gate.promise);
    const first = request_user_attention();
    await vi.waitFor(() => expect(FakeAudio.instances).toHaveLength(1));
    const audio = FakeAudio.instances[0]!;

    // 启动中与播放中均合并，不重播。
    await request_user_attention();
    play_gate.resolve();
    await first;
    audio.currentTime = 0.7;
    await request_user_attention();
    expect(mocks.play).toHaveBeenCalledTimes(1);

    // ended 后重置进度并复用同一实例重播。
    audio.emit("ended");
    await request_user_attention();
    expect(FakeAudio.instances).toHaveLength(1);
    expect(audio.currentTime).toBe(0);
    expect(mocks.play).toHaveBeenCalledTimes(2);
  });

  it("IPC 拒绝、媒体错误并发与 play 拒绝各只上报一次且允许后续恢复", async () => {
    const { request_user_attention } = await import("./desktop-attention");

    // IPC 失败只记录诊断，不影响下次恢复。
    mocks.request_user_attention
      .mockRejectedValueOnce(new Error("ipc failed"))
      .mockResolvedValue(true);
    await request_user_attention();
    expect(mocks.capture_renderer_error).toHaveBeenCalledTimes(1);
    expect(FakeAudio.instances).toHaveLength(0);

    // 媒体 error 重建实例，且旧 play() 迟到拒绝不重复报错或释放新占用。
    const play_gate = Promise.withResolvers<void>();
    mocks.play.mockReturnValueOnce(play_gate.promise);
    const failed = request_user_attention();
    await vi.waitFor(() => expect(FakeAudio.instances).toHaveLength(1));
    FakeAudio.instances[0]!.error = { code: 3, message: "decode" } as MediaError;
    FakeAudio.instances[0]!.emit("error");
    expect(mocks.capture_renderer_error).toHaveBeenCalledTimes(2);

    await request_user_attention();
    expect(FakeAudio.instances).toHaveLength(2);
    play_gate.reject(new Error("decode failed"));
    await failed;
    await request_user_attention();
    expect(mocks.play).toHaveBeenCalledTimes(2);
    expect(mocks.capture_renderer_error).toHaveBeenCalledTimes(2);

    // 新实例 ended 后遭遇 play() 拒绝会释放占用，允许再次重试。
    FakeAudio.instances[1]!.emit("ended");
    mocks.play.mockRejectedValueOnce(new DOMException("Blocked", "NotAllowedError"));
    await request_user_attention();
    expect(mocks.capture_renderer_error).toHaveBeenCalledTimes(3);
    await request_user_attention();
    expect(mocks.play).toHaveBeenCalledTimes(4);
  });
});
