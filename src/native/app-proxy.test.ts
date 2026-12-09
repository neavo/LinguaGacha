import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";

import { beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { configure_app_proxy } from "./app-proxy";

const { set_proxy } = vi.hoisted(() => ({ set_proxy: vi.fn() }));
vi.mock("electron", () => ({ session: { defaultSession: { setProxy: set_proxy } } }));

beforeEach(() => {
  set_proxy.mockReset().mockResolvedValue(undefined);
});

describe("configure_app_proxy", () => {
  it("空配置沿用默认策略，合法地址归一化为明确 Chromium 规则，Session 失败直接传播", async () => {
    for (const empty of [undefined, "", " \t\n"]) {
      vi.stubEnv("LG_PROXY", empty);
      await configure_app_proxy();
    }
    expect(set_proxy).not.toHaveBeenCalled();

    for (const [value, rules] of [
      ["http://proxy.test", "http://proxy.test:80"],
      ["https://proxy.test/", "https://proxy.test:443"],
      ["socks5://%70ROXY.test", "socks5://proxy.test:1080"],
      ["socks5://代理.test", "socks5://xn--mnq481g.test:1080"],
      ["  HTTP://PROXY.TEST:7890/  ", "http://proxy.test:7890"],
      ["socks5://[2001:db8::1]", "socks5://[2001:db8::1]:1080"],
    ]) {
      set_proxy.mockClear();
      vi.stubEnv("LG_PROXY", value);
      await configure_app_proxy();
      expect(set_proxy).toHaveBeenCalledExactlyOnceWith({
        mode: "fixed_servers",
        proxyRules: rules,
        proxyBypassRules: "localhost;127.0.0.0/8;[::1]",
      });
    }

    vi.stubEnv("LG_PROXY", "http://proxy.test");
    const err = new Error("session failed");
    set_proxy.mockRejectedValueOnce(err);
    await expect(configure_app_proxy()).rejects.toBe(err);
  });

  it("拒绝非法协议、注入分隔符、凭据、路径或越界端口，且错误消息不泄露凭据", async () => {
    for (const [value, reason] of [
      ["proxy.test:7890", "proxy URL"],
      ["http://", "host"],
      ["http://proxy.test:65536", "port"],
      ["http://proxy.test;direct", "host"],
      ["socks5://%3BDIRECT%3B", "host"],
      ["socks5://%253BDIRECT%253B", "host"],
      ["socks4://proxy.test", "supports only"],
      ["http://user:secret@proxy.test", "username or password"],
      ["http://proxy.test/path", "path"],
      ["http://proxy.test?q=1", "query or fragment"],
      ["http://proxy.test\\path", "proxy URL"],
    ]) {
      vi.stubEnv("LG_PROXY", value);
      await expect(configure_app_proxy()).rejects.toThrow(new RegExp(`LG_PROXY.*${reason}`, "u"));
    }
    expect(set_proxy).not.toHaveBeenCalled();

    vi.stubEnv("LG_PROXY", "http://private-user:private-secret@proxy.test:invalid");
    const error = await configure_app_proxy().catch((e: unknown) => e);
    expect(String(error)).toContain("LG_PROXY");
    expect(String(error)).not.toMatch(/private-user|private-secret|proxy.test/u);
    expect((error as Error).cause).toBeUndefined();
  });
});

/** 先用 Node 验证宿主的 IPv6 回环能力，避免将操作系统拒绝连接误判为 Chromium 代理故障。 */
async function require_ipv6_loopback(context: TestContext): Promise<void> {
  const server = createServer((socket) => socket.end());
  let client: Socket | undefined;
  try {
    server.listen(0, "::1");
    await once(server, "listening");
    client = createConnection({
      host: "::1",
      port: (server.address() as AddressInfo).port,
      signal: AbortSignal.timeout(5000),
    });
    await once(client, "connect");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      ["EACCES", "EAFNOSUPPORT", "EPROTONOSUPPORT", "EADDRNOTAVAIL", "ENETUNREACH"].includes(
        error.code,
      )
    ) {
      context.skip(`宿主无法连接 IPv6 回环：${error.code}`);
    }
    throw error;
  } finally {
    client?.destroy();
    if (server.listening) await promisify(server.close.bind(server))();
  }
}

// Node 单测使用 Session 替身，真实代理协议在独立 Electron 进程中验证。
it.for([
  { family: "IPv4", address: "0.0.0.0", hosts: ["localhost", "127.0.0.1", "127.1.2.3"] },
  { family: "IPv6", address: "::1", hosts: ["[::1]"] },
])(
  "真实 Electron Session 与 Undici 共用应用代理，$family 回环固定直连",
  { timeout: 40_000 },
  async ({ family, address, hosts }, context) => {
    if (family === "IPv6") await require_ipv6_loopback(context);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "linguagacha-app-proxy-"));
    try {
      await fs.symlink(
        path.resolve("node_modules"),
        path.join(directory, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          outDir: path.join(directory, "bundle"),
          lib: {
            entry: {
              configuration: path.resolve("src/native/app-proxy.ts"),
              client: path.resolve("src/native/proxy-http-client.ts"),
            },
            formats: ["es"],
            fileName: (_format, name) => `${name}.mjs`,
          },
          rolldownOptions: { external: ["electron", "undici", /^node:/u], platform: "node" },
          minify: false,
        },
      });
      const entry = path.join(directory, "main.mjs");
      await fs.writeFile(
        entry,
        `
import { app, session } from 'electron';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { configure_app_proxy } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/configuration.mjs")).href)};
import { ProxyHttpClient } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/client.mjs")).href)};
app.commandLine.appendSwitch('disable-gpu');
void (async () => {
  await app.whenReady();
  const requests = [];
  const origin = http.createServer((request, response) => response.end('origin:' + request.url));
  const proxy = http.createServer((request, response) => {
    requests.push(request.url);
    response.end('origin:' + new URL(request.url).pathname);
  });
  const client = new ProxyHttpClient({resolveProxy: url => session.defaultSession.resolveProxy(url)});
  try {
    origin.listen(0, ${JSON.stringify(address)});
    await once(origin, 'listening');
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    for (const [value, route] of [
      ['http://proxy.invalid', 'PROXY proxy.invalid:80'],
      ['https://proxy.invalid', 'HTTPS proxy.invalid:443'],
      ['socks5://proxy.invalid', 'SOCKS5 proxy.invalid:1080'],
      ['socks5://%70ROXY.invalid', 'SOCKS5 proxy.invalid:1080'],
      ['http://[::1]:7890', 'PROXY [::1]:7890'],
    ]) {
      process.env.LG_PROXY = value;
      await configure_app_proxy();
      assert.equal(await session.defaultSession.resolveProxy('https://target.invalid'), route);
    }
    process.env.LG_PROXY = 'socks5://%3BDIRECT%3B';
    await assert.rejects(configure_app_proxy(), /LG_PROXY.*host/);
    assert.equal(await session.defaultSession.resolveProxy('https://target.invalid'), 'PROXY [::1]:7890');
    process.env.LG_PROXY = 'http://127.0.0.1:' + proxy.address().port;
    await configure_app_proxy();
    assert.equal(await (await session.defaultSession.fetch('http://proxy-fixture.invalid/chromium')).text(), 'origin:/chromium');
    assert.equal(await (await client.fetch('http://proxy-fixture.invalid/undici', {signal: AbortSignal.timeout(5000)})).text(), 'origin:/undici');
    assert.deepEqual(requests, ['http://proxy-fixture.invalid/chromium', 'http://proxy-fixture.invalid/undici']);
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '[::1]']) {
      assert.equal(await session.defaultSession.resolveProxy('http://' + host), 'DIRECT');
    }
    for (const host of ${JSON.stringify(hosts)}) {
      const url = 'http://' + host + ':' + origin.address().port + '/loopback';
      assert.equal(await (await session.defaultSession.fetch(url)).text(), 'origin:/loopback');
      assert.equal(await (await client.fetch(url, {signal: AbortSignal.timeout(5000)})).text(), 'origin:/loopback');
    }
    assert.equal(requests.length, 2);
    // 空配置保留现有 Session 策略，关闭代理后验证请求失败。
    process.env.LG_PROXY = '  ';
    await configure_app_proxy();
    assert.equal(await session.defaultSession.resolveProxy('http://target.invalid'), 'PROXY 127.0.0.1:' + proxy.address().port);
    await session.defaultSession.closeAllConnections();
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await assert.rejects(session.defaultSession.fetch('http://proxy-fixture.invalid/unavailable', {signal: AbortSignal.timeout(5000)}));
    await assert.rejects(client.fetch('http://proxy-fixture.invalid/unavailable', {signal: AbortSignal.timeout(5000)}));
    console.log('app-proxy-ok');
  } finally {
    await client.dispose();
    await session.defaultSession.closeAllConnections();
    proxy.closeAllConnections();
    origin.closeAllConnections();
    await Promise.all([proxy.listening ? new Promise(resolve => proxy.close(resolve)) : undefined, new Promise(resolve => origin.close(resolve))]);
  }
})().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
`,
      );
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      delete env.LG_PROXY;
      const executable = createRequire(import.meta.url)("electron") as string;
      const result = await promisify(execFile)(
        executable,
        [entry, `--user-data-dir=${path.join(directory, "profile")}`],
        { env, timeout: 30_000, windowsHide: true },
      );
      expect(result.stdout).toContain("app-proxy-ok");
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
