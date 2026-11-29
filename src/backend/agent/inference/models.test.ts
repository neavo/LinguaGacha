import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, inject, it, vi } from "vitest";
import { prepare_model_files, type InferenceModel } from "./models";

const CONTENT = Buffer.from("verified model content");
const EXISTING = Buffer.from("existing model content");
const SHA256 = createHash("sha256").update(CONTENT).digest("hex");

const requests: string[] = []; // 已有模型不得发出 HEAD 或下载请求。
let server: http.Server;
let base = "";
let root = "";
let bin_directory = "";
let agent_runtime_directory = "";

/** 首个镜像只提供元数据，下载时由 aria2 自动采用可达镜像。 */
beforeAll(async () => {
  server = http.createServer((request, response) => {
    const mirror = request.url!.split("/")[1]!;
    requests.push(`${request.method}:${mirror}`);
    if (request.method === "HEAD")
      return void response.writeHead(200, { "x-linked-etag": SHA256 }).end();
    if (mirror !== "reachable") return void response.writeHead(404).end();
    const start = Number(/bytes=(\d+)-/u.exec(request.headers.range ?? "")?.[1] ?? 0);
    response.writeHead(start ? 206 : 200, {
      "accept-ranges": "bytes",
      "content-length": CONTENT.length - start,
      ...(start
        ? { "content-range": `bytes ${start}-${CONTENT.length - 1}/${CONTENT.length}` }
        : {}),
    });
    response.end(CONTENT.subarray(start));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "lg-media-models-"));
  requests.length = 0;
  ({ binDirectory: bin_directory, agentRuntimeDirectory: agent_runtime_directory } =
    inject("appResources"));
  for (const name of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ])
    vi.stubEnv(name, "");
});

afterEach(() => rm(root, { recursive: true, force: true }));

const model = (...mirrors: string[]): InferenceModel => ({
  file: "nested/model.onnx",
  urls: mirrors.map((mirror) => `${base}/${mirror}/model.onnx`),
});
const target = () => path.join(root, "models", "nested", "model.onnx");
const stats = () => path.join(root, "cache", "aria2", "models.server-stat");
const download = (value: InferenceModel) =>
  prepare_model_files(
    {
      modelsDirectory: path.join(root, "models"),
      cacheDirectory: path.join(root, "cache", "media"),
      aria2ServerStatPath: stats(),
      binDirectory: bin_directory,
      agentRuntimeDirectory: agent_runtime_directory,
    },
    [value],
  );

it("downloads from the reachable mirror and publishes only verified content", async () => {
  await download(model("missing", "reachable"));
  expect((await readFile(target())).equals(CONTENT)).toBe(true);
});

it("reuses an existing model without contacting mirrors", async () => {
  await mkdir(path.dirname(target()), { recursive: true });
  await writeFile(target(), EXISTING);
  await download(model("reachable"));
  expect(await readFile(target())).toEqual(EXISTING);
  expect(requests).toEqual([]);
});
