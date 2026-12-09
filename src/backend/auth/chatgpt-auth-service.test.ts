import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { default_native_fs } from "../../native/native-fs";
import { AppError } from "../../shared/error";
import { AppPathService } from "../app/app-path-service";
import { create_provider_error } from "../network/provider-error";
import { GlobalOperationGate } from "../runtime-operation-gate";
import { ChatGPTAuthService } from "./chatgpt-auth-service";
import { ChatGPTCredentialStore } from "./chatgpt-credential-store";
import * as oauth from "./chatgpt-oauth";
import type { ChatGPTCredential } from "./chatgpt-oauth";

let root: string;
let store: ChatGPTCredentialStore;
let paths: AppPathService;
const services: ChatGPTAuthService[] = [];

const base_cred: ChatGPTCredential = {
  type: "oauth",
  access: "old-access",
  refresh: "old-refresh",
  expires: 0,
  clientId: "registered-client",
  subject: "verified-subject",
  email: "test@example.test",
  scopes: ["chatgpt.tokens.use.direct"],
  session_id: "session-one",
};

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lg-auth-"));
  paths = new AppPathService({ appRoot: root, builtinRoot: root });
  store = new ChatGPTCredentialStore(paths.get_user_data_path("auth", "chatgpt.json"));
  await store.update((account) => {
    account.credential = { ...base_cred };
  });
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.dispose()));
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function create_service(publish = vi.fn(), gate = new GlobalOperationGate()) {
  const auth = new ChatGPTAuthService(paths, gate, publish);
  services.push(auth);
  return { auth, publish, gate };
}

describe("ChatGPT 账户共享凭据", () => {
  it("退出不等待远端撤销，本地写失败不撤销，设置重置失败仍发布登出并撤销", async () => {
    // 1. 本地写盘失败保留连接且不发远端撤销
    const { auth, publish } = create_service();
    const revoke = vi.spyOn(oauth, "revoke_chatgpt_session").mockResolvedValue();
    vi.spyOn(default_native_fs, "write_file_atomic").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(auth.logout((s) => s)).rejects.toThrow("disk full");
    expect(auth.snapshot().connected).toBe(true);
    expect(revoke).not.toHaveBeenCalled();

    // 2. 设置重置回调抛错仍发布已退出快照并撤销
    await expect(
      auth.logout(() => {
        throw new Error("settings write failed");
      }),
    ).rejects.toThrow("settings write failed");
    expect(publish).toHaveBeenCalledWith("model.auth_changed", {
      snapshot: expect.objectContaining({ connected: false, email: null }),
    });
    expect(revoke).toHaveBeenCalledOnce();

    // 3. 退出与 dispose 不等待慢撤销，dispose 取消在途撤销且失败不影响本地状态
    await store.update((a) => {
      a.credential = { ...base_cred };
    });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let revoke_signal: AbortSignal | undefined;
    revoke.mockImplementation(async (_cred, signal) => {
      revoke_signal = signal;
      started.resolve();
      await finish.promise;
    });
    const auth2 = create_service().auth;
    const logout = auth2.logout((s) => s);
    try {
      await expect(auth2.login()).rejects.toMatchObject({ code: "runtime.busy" });
      await started.promise;
      await logout;
      expect(auth2.snapshot().connected).toBe(false);
      await auth2.dispose();
      expect(revoke_signal?.aborted).toBe(true);
    } finally {
      finish.resolve();
    }
  });

  it.each(["success", "invalid", "network"] as const)(
    "退出不等待在途刷新，迟到刷新 %s 不覆盖新登录且轮换 token 补发撤销",
    async (outcome) => {
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      vi.spyOn(oauth, "refresh_chatgpt_credential").mockImplementation(async (cur) => {
        if (cur.session_id === "session-two")
          return { ...cur, access: "account-b", expires: Date.now() + 3_600_000 };
        started.resolve();
        await finish.promise;
        if (outcome === "invalid")
          throw create_provider_error("expired", 400, { auth_invalid: true });
        if (outcome === "network") throw new Error("offline");
        return {
          ...cur,
          access: "rotated",
          refresh: "rotated-refresh",
          expires: Date.now() + 3_600_000,
        };
      });
      const revoke = vi.spyOn(oauth, "revoke_chatgpt_session").mockResolvedValue();
      const { auth, gate } = create_service();
      const resolving = auth.resolve(auth.bind());
      const rejected = expect(resolving).rejects.toBeDefined();
      await started.promise;
      try {
        expect(await auth.logout((s) => s)).toMatchObject({ connected: false, email: null });
        const lease = gate.begin_runtime("model_test");
        gate.finish_runtime(lease);
        await store.update((a) => {
          a.credential = { ...base_cred, session_id: "session-two" };
        });
        expect(await auth.resolve("session-two")).toEqual({ apiKey: "account-b" });
      } finally {
        finish.resolve();
        await rejected;
      }
      expect(store.read_account().credential).toMatchObject({
        session_id: "session-two",
        access: "account-b",
      });
      expect(revoke).toHaveBeenCalledWith(
        expect.objectContaining({ refresh: "old-refresh" }),
        expect.any(AbortSignal),
      );
      if (outcome === "success") {
        expect(revoke).toHaveBeenCalledWith(
          expect.objectContaining({ refresh: "rotated-refresh" }),
          expect.any(AbortSignal),
        );
      }
    },
  );

  it("登出与过期后重登保留 host_id，失败/取消保留旧连接并清理 login_id，跨进程归属受保护", async () => {
    const host_id = store.read_account().host_id;
    const { auth, publish } = create_service();

    // 1. 并发登录去重，浏览器取消保留原连接且不报错误
    const cancel_c = Promise.withResolvers<ChatGPTCredential>();
    const start_spy = vi.spyOn(oauth, "start_chatgpt_login").mockResolvedValueOnce({
      url: "https://auth.openai.com/authorize",
      completion: cancel_c.promise,
    });
    const [a, b] = await Promise.all([auth.login(), auth.login()]);
    expect(a.id).toBe(b.id);
    expect(start_spy).toHaveBeenCalledOnce();
    cancel_c.reject(new AppError("runtime.cancelled"));
    await vi.waitFor(() => expect(auth.snapshot().login?.status).toBe("cancelled"));
    expect(publish.mock.calls.at(-1)?.[1]).not.toHaveProperty("error");
    expect(store.read_account().credential?.refresh).toBe("old-refresh");

    // 2. 启动失败与授权失败保留旧连接，成功后替换凭据并保留 host_id
    start_spy.mockRejectedValueOnce(new Error("listener failed"));
    await expect(auth.login()).rejects.toMatchObject({ message: "listener failed" });
    expect(store.read_account().login_id).toBeNull();

    const fail_c = Promise.withResolvers<ChatGPTCredential>();
    start_spy.mockResolvedValueOnce({
      url: "https://auth.openai.com/authorize",
      completion: fail_c.promise,
    });
    const failed_login = await auth.login();
    fail_c.reject(create_provider_error("Permission denied"));
    await vi.waitFor(() =>
      expect(auth.snapshot().login).toMatchObject({
        id: failed_login.id,
        status: "failed",
        error: { code: "model.provider_failed", message: "Permission denied" },
      }),
    );
    expect(store.read_account().credential?.access).toBe("old-access");

    // 3. 另一进程接管 login_id 后，旧回调不能覆盖新归属
    const hijacked_c = Promise.withResolvers<ChatGPTCredential>();
    start_spy.mockResolvedValueOnce({
      url: "https://auth.openai.com/authorize",
      completion: hijacked_c.promise,
    });
    const hijacked = await auth.login();
    await store.update((acc) => {
      acc.login_id = "other-process";
    });
    hijacked_c.resolve({ ...base_cred, session_id: "late-session" });
    await vi.waitFor(() =>
      expect(auth.snapshot().login).toEqual({ id: hijacked.id, status: "cancelled" }),
    );
    expect(store.read_account()).toMatchObject({
      login_id: "other-process",
      credential: { session_id: "session-one" },
    });

    // 4. 过期清除后全新授权换号并保留 host_id
    vi.spyOn(oauth, "refresh_chatgpt_credential").mockRejectedValueOnce(
      create_provider_error("expired", 400, { auth_invalid: true }),
    );
    await expect(auth.resolve(auth.bind())).rejects.toBeDefined();
    expect(auth.snapshot().connected).toBe(false);
    start_spy.mockResolvedValueOnce({
      url: "https://auth.openai.com/authorize",
      completion: Promise.resolve({ ...base_cred, subject: "account-b", session_id: "session-b" }),
    });
    const next_login = await auth.login();
    await vi.waitFor(() =>
      expect(auth.snapshot().login).toEqual({ id: next_login.id, status: "succeeded" }),
    );
    expect(start_spy).toHaveBeenLastCalledWith({ host_id, signal: expect.any(AbortSignal) });
    expect(store.read_account()).toMatchObject({
      host_id,
      login_id: null,
      credential: { subject: "account-b" },
    });
    expect(auth.bind()).toBe("session-b");
  });

  it("取消后重开隔离旧取消，授权超时关闭真实监听并保留失败快照", async () => {
    const signals: AbortSignal[] = [];
    const start_spy = vi
      .spyOn(oauth, "start_chatgpt_login")
      .mockImplementation(async ({ signal }) => {
        signals.push(signal);
        return {
          url: `https://auth.openai.com/authorize?attempt=${signals.length}`,
          completion: new Promise<ChatGPTCredential>((_res, rej) => {
            signal.addEventListener("abort", () => rej(new AppError("runtime.cancelled")), {
              once: true,
            });
          }),
        };
      });
    const { auth } = create_service();
    const first = await auth.login();
    expect(await auth.cancel_login(first.id)).toMatchObject({
      snapshot: { login: { id: first.id, status: "cancelled" } },
    });
    const second = await auth.login();
    expect(second.id).not.toBe(first.id);
    await auth.cancel_login(first.id);
    expect(signals[1]?.aborted).toBe(false);
    await auth.cancel_login(second.id);
    expect(signals.every((s) => s.aborted)).toBe(true);

    // 真实监听超时自动关闭端口
    start_spy.mockRestore();
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const real_login = await auth.login();
    const callback = new URL(real_login.url).searchParams.get("redirect_uri")!;
    timeout.abort();
    await vi.waitFor(() =>
      expect(auth.snapshot().login).toMatchObject({
        id: real_login.id,
        status: "failed",
        error: { code: "model.provider_failed", message: "ChatGPT sign-in timed out." },
      }),
    );
    await expect(fetch(callback)).rejects.toBeDefined();
    expect(store.read_account().login_id).toBeNull();
  });

  it("多后端并发解析单次刷新且不泄露 refresh，临时失败保留连接，明确失效清除凭据", async () => {
    const refresh = vi
      .spyOn(oauth, "refresh_chatgpt_credential")
      .mockRejectedValueOnce(new Error("network failed"))
      .mockImplementationOnce(async (cur) => ({
        ...cur,
        access: "new-access",
        refresh: "new-refresh",
        expires: Date.now() + 3_600_000,
      }))
      .mockRejectedValueOnce(
        create_provider_error("Session expired.", 400, { auth_invalid: true }),
      );

    const first = create_service().auth;
    const second = create_service().auth;
    await expect(first.resolve(first.bind())).rejects.toMatchObject({
      code: "model.provider_failed",
    });
    expect(store.read_account().credential?.refresh).toBe("old-refresh");

    const results = await Promise.all([
      first.resolve(first.bind()),
      second.resolve(second.bind()),
      first.resolve(first.bind()),
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(results.map((r) => r.apiKey)).toEqual(["new-access", "new-access", "new-access"]);
    expect(JSON.stringify(first.snapshot())).not.toContain("new-refresh");
    expect(await create_service().auth.resolve("session-one")).toEqual({ apiKey: "new-access" });

    await store.update((a) => {
      a.credential!.expires = 0;
    });
    await expect(first.resolve("session-one")).rejects.toMatchObject({
      code: "model.provider_failed",
      message: "Session expired.",
    });
    expect(store.read_account().credential).toBeNull();
  });

  it("取消单个等待者仍落盘轮换并拒绝旧会话，dispose 拒绝新请求且等待在途轮换落盘", async () => {
    const started1 = Promise.withResolvers<void>();
    const finish1 = Promise.withResolvers<void>();
    const refresh = vi
      .spyOn(oauth, "refresh_chatgpt_credential")
      .mockImplementationOnce(async (cur) => {
        started1.resolve();
        await finish1.promise;
        return { ...cur, access: "rotated-1", refresh: "r-1", expires: Date.now() + 3_600_000 };
      });

    const auth1 = create_service().auth;
    const ac = new AbortController();
    const pending1 = auth1.resolve(auth1.bind(), ac.signal);
    const rejected1 = expect(pending1).rejects.toBeDefined();
    await started1.promise;
    ac.abort();
    finish1.resolve();
    await rejected1;
    await auth1.resolve("session-one");
    expect(store.read_account().credential?.refresh).toBe("r-1");

    await store.update((a) => {
      a.credential = { ...base_cred, session_id: "session-two" };
    });
    await expect(auth1.resolve("session-one")).rejects.toMatchObject({
      code: "model.auth_required",
    });

    // dispose 拒绝新登录与刷新，等待在途轮换落盘后再中止信号
    const started2 = Promise.withResolvers<void>();
    const finish2 = Promise.withResolvers<void>();
    let refresh_signal: AbortSignal | undefined;
    refresh.mockImplementationOnce(async (cur, signal) => {
      refresh_signal = signal;
      started2.resolve();
      await finish2.promise;
      return {
        ...cur,
        access: "rotated-dispose",
        refresh: "r-dispose",
        expires: Date.now() + 3_600_000,
      };
    });
    const auth2 = create_service().auth;
    const pending2 = auth2.resolve("session-two");
    await started2.promise;
    const disposing = auth2.dispose();
    expect(refresh_signal?.aborted).toBe(false);
    await expect(auth2.resolve("session-two")).rejects.toMatchObject({ code: "runtime.cancelled" });
    await expect(auth2.login()).rejects.toMatchObject({ code: "runtime.cancelled" });
    finish2.resolve();
    await Promise.all([pending2, disposing]);
    expect(refresh_signal?.aborted).toBe(true);
    expect(store.read_account().credential).toMatchObject({
      access: "rotated-dispose",
      refresh: "r-dispose",
    });
  });
});
