import { expect, it } from "vitest";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { restore_wolf_core, restore_wolf_project } from "./protection";

it("核心与 project 保护还原匹配全部参考向量并拒绝截断与未知标记", async () => {
  await expect(
    restore_wolf_core("Data/BasicData/Game.dat", Buffer.from([0, 0x50, 0, 0, 0, 0x55])),
  ).rejects.toThrow("Truncated WOLF core protection");
  for (const { name, input, output, seed } of wolf_vectors.cores) {
    const result = await restore_wolf_core("Data/BasicData/" + name, wolf_vector(input));
    expect(result?.bytes.equals(wolf_vector(output))).toBe(true);
    expect(result).toHaveProperty("project_seed", seed);
    expect(await restore_wolf_core("Data/BasicData/" + name, result!.bytes)).toBeNull();
  }
  for (const { seed, input, output } of wolf_vectors.projects) {
    expect((await restore_wolf_project(wolf_vector(input), seed)).equals(wolf_vector(output))).toBe(
      true,
    );
  }
  const bad = wolf_vector(
    wolf_vectors.cores.find((v) => v.branch === "pro57" && v.name === "Game.dat")!.input,
  );
  bad[5] = 0x58;
  await expect(restore_wolf_core("Game.dat", bad)).rejects.toThrow(
    "Unsupported WOLF core protection",
  );
});
