import { mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { AcpService } from "./acp-service";

it("模型探测缺少本机 CLI 时返回安装引导，并回收创建中的运行目录", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "lg-acp-"));
  const service = new AcpService(
    () => root,
    () => "test",
    { resolveProxy: async () => "DIRECT" },
  );
  vi.stubEnv("PATH", root);
  try {
    await expect(service.list_models()).rejects.toMatchObject({
      code: "model.provider_failed",
      diagnostic_context: { reason: "acp_binary_not_found", retryable: false },
    });
    expect(await readdir(root)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
