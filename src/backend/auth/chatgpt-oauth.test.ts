import { request } from "node:http";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  refresh_chatgpt_credential,
  revoke_chatgpt_session,
  start_chatgpt_login,
  type ChatGPTCredential,
} from "./chatgpt-oauth";

const credential: ChatGPTCredential = {
  type: "oauth",
  access: "old",
  refresh: "refresh",
  expires: 0,
  clientId: "client",
  subject: "account",
  email: "account@example.test",
  session_id: "session",
  scopes: ["chatgpt.tokens.use.direct"],
};
const real_fetch = globalThis.fetch;

afterEach(() => vi.unstubAllGlobals());

describe("ChatGPT 浏览器授权协议", () => {
  it("回调校验 state/方法/Host/重复参数，浏览器拒绝与取消均关闭真实监听", async () => {
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const ac1 = new AbortController();
    const login1 = await start_chatgpt_login({
      host_id: "urn:uuid:fixture-host",
      signal: ac1.signal,
    });
    const url = new URL(login1.url);
    expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(url.searchParams.has("agent_name_hint")).toBe(true);
    expect(url.searchParams.has("login_hint")).toBe(false);

    const callback = new URL(url.searchParams.get("redirect_uri")!);
    const cancelled1 = expect(login1.completion).rejects.toMatchObject({
      code: "runtime.cancelled",
    });
    try {
      callback.search = new URLSearchParams({
        state: "wrong-state",
        error: "access_denied",
      }).toString();
      expect((await real_fetch(callback)).status).toBe(400);

      callback.searchParams.set("state", url.searchParams.get("state")!);
      const bad_method = await real_fetch(callback, { method: "POST" });
      expect(bad_method.status).toBe(400);
      expect(bad_method.headers.get("Cache-Control")).toBe("no-store");
      expect(bad_method.headers.get("Referrer-Policy")).toBe("no-referrer");

      const wrong_host = await new Promise<number | undefined>((res, rej) => {
        request(callback, { headers: { Host: "localhost" } }, (r) => {
          r.resume();
          res(r.statusCode);
        })
          .on("error", rej)
          .end();
      });
      expect(wrong_host).toBe(400);

      for (const key of ["state", "code", "client_id"]) {
        const dup = new URL(callback);
        if (!dup.searchParams.has(key)) dup.searchParams.set(key, "a");
        dup.searchParams.append(key, "b");
        expect((await real_fetch(dup)).status).toBe(400);
      }
      expect((await real_fetch(callback)).status).toBe(200);
      await cancelled1;
      expect(network).not.toHaveBeenCalled();
    } finally {
      ac1.abort();
    }

    // 主动取消立即关闭本地回调监听
    const ac2 = new AbortController();
    const login2 = await start_chatgpt_login({ host_id: "urn:uuid:host", signal: ac2.signal });
    const rejected2 = expect(login2.completion).rejects.toMatchObject({
      code: "runtime.cancelled",
    });
    ac2.abort();
    await rejected2;
    await expect(
      real_fetch(new URL(login2.url).searchParams.get("redirect_uri")!),
    ).rejects.toBeDefined();
  });

  it.each(["success", "wrong_nonce", "missing_scope", "invalid_signature"] as const)(
    "PKCE 换 token 并校验 OIDC 签名、nonce 与套餐 scope：%s",
    async (scenario) => {
      const keys = await generateKeyPair("RS256");
      const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-key" };
      const ac = new AbortController();
      const login = await start_chatgpt_login({
        host_id: "urn:uuid:fixture-host",
        signal: ac.signal,
      });
      const url = new URL(login.url);
      const signing_key =
        scenario === "invalid_signature"
          ? (await generateKeyPair("RS256")).privateKey
          : keys.privateKey;
      const id_token = await new SignJWT({
        nonce: scenario === "wrong_nonce" ? "other" : url.searchParams.get("nonce"),
        email: "account@example.test",
      })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer("https://auth.openai.com")
        .setAudience("issued-client")
        .setSubject("verified-account")
        .setExpirationTime("1h")
        .sign(signing_key);

      const requests: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const endpoint =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          requests.push(endpoint);
          expect(init?.redirect).toBe("error");
          if (endpoint.endsWith("/oauth/token")) {
            const body =
              init?.body instanceof URLSearchParams
                ? init.body
                : new URLSearchParams(typeof init?.body === "string" ? init.body : "");
            expect(body.get("client_id")).toBe("issued-client");
            expect(body.get("code_verifier")).toBeTruthy();
            return Response.json({
              access_token: "access",
              refresh_token: "refresh",
              id_token,
              expires_in: 3600,
              scope: scenario === "missing_scope" ? "openid" : "openid chatgpt.tokens.use.direct",
            });
          }
          if (endpoint.endsWith("openid-configuration"))
            return Response.json({
              issuer: "https://auth.openai.com",
              jwks_uri: "https://auth.openai.com/jwks",
            });
          if (endpoint.endsWith("/jwks")) return Response.json({ keys: [jwk] });
          throw new Error(`Unexpected: ${endpoint}`);
        }),
      );

      const settled = login.completion.catch((err: unknown) => err);
      try {
        const cb = new URL(url.searchParams.get("redirect_uri")!);
        cb.search = new URLSearchParams({
          state: url.searchParams.get("state")!,
          code: "code",
          client_id: "issued-client",
        }).toString();
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        await real_fetch(cb);
        if (scenario === "success")
          expect(await settled).toMatchObject({
            subject: "verified-account",
            clientId: "issued-client",
            access: "access",
          });
        else expect(await settled).toBeInstanceOf(Error);
        expect(requests.some((r) => r.includes("api.openai.com"))).toBe(false);
      } finally {
        ac.abort();
      }
    },
  );

  it("刷新校验 scope 与错误分类，撤销按发现端点跳过或重试", async () => {
    const signal = new AbortController().signal;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 300 }),
      ),
    );
    await expect(refresh_chatgpt_credential(credential, signal)).resolves.toMatchObject({
      refresh: "rotated",
      scopes: credential.scopes,
    });
    await expect(
      refresh_chatgpt_credential({ ...credential, scopes: [] }, signal),
    ).rejects.toMatchObject({
      diagnostic_context: { auth_invalid: true },
    });

    for (const [status, code, retryable, auth_invalid] of [
      [400, "invalid_grant", false, true],
      [400, "invalid_client", false, false],
      [503, "temporarily_unavailable", true, false],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({ error: code, error_description: "Provider msg" }, { status }),
        ),
      );
      await expect(refresh_chatgpt_credential(credential, signal)).rejects.toMatchObject({
        code: "model.provider_failed",
        message: "Provider msg",
        public_details: { status },
        diagnostic_context: { provider_code: code, status, retryable, auth_invalid },
      });
    }

    const issuer = "https://auth.openai.com";
    for (const available of [false, true]) {
      const network = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            issuer,
            jwks_uri: `${issuer}/jwks`,
            ...(available ? { revocation_endpoint: `${issuer}/revoke` } : {}),
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(new Response());
      vi.stubGlobal("fetch", network);
      await revoke_chatgpt_session(credential, signal);
      expect(network).toHaveBeenCalledTimes(available ? 3 : 1);
      for (const [, init] of network.mock.calls) expect(init.redirect).toBe("error");
    }
  });
});
