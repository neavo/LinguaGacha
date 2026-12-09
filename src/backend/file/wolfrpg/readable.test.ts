import { expect, it } from "vitest";
import { wolf_command, wolf_common, wolf_files } from "../../../test/wolf-fixture";
import { write_zip } from "../../../test/zip-fixture";
import { FileFormatService } from "../file-format-service";
import { read_game_container } from "../shared/game/format";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import type { WolfSlot } from "./binary";
import { read_wolf_common } from "./common-events";
import { read_wolf_metadata, wolf_location_key } from "./item";
import { read_wolf_map } from "./map";
import { read_wolf_projections } from "./readable";

it("地图登记资格与空槽位在条目和 Agent 投影中一致", async () => {
  const files = wolf_files();
  const common_path = "Data/BasicData/CommonEvent.dat";
  const registered = "Data/MapData/Map001.mps";
  const unregistered = "Data/MapData/Unregistered.mps";
  files.set(common_path, wolf_common(0x91, [wolf_command(101, ["原文"]), wolf_command(101, [""])]));
  const content = write_zip(new Map<string, string | Uint8Array>(files));
  const parsed = await new FileFormatService(new GameDirectoryOperations(), {
    target_language: "ZH",
  }).parse_asset("game.zip", content, "WOLFRPG");

  const projections = new Map<
    string,
    Pick<WolfSlot, "text" | "location" | "usage" | "context">[]
  >();
  for await (const [name, bytes] of read_wolf_projections(
    read_game_container(content, "game.zip").members,
  )) {
    expect(files.has(name)).toBe(false);
    if ([registered, unregistered, common_path].some((f) => name === f + ".reference.json")) {
      projections.set(
        name.slice(0, -".reference.json".length),
        JSON.parse(Buffer.from(bytes).toString()).strings,
      );
    }
  }
  for (const file of [registered, unregistered, common_path]) {
    const original =
      file === common_path ? read_wolf_common(files.get(file)!) : read_wolf_map(files.get(file)!);
    const projection = projections.get(file)!;
    for (const slot of original.slots) {
      const usage = file === unregistered ? "metadata" : slot.usage;
      const projected = projection.find(
        (v) => wolf_location_key(v.location) === wolf_location_key(slot.location),
      );
      expect(projected).toEqual({
        text: slot.text,
        location: slot.location,
        context: slot.context,
        usage,
      });
      if (slot.text === "") continue;
      const item = parsed.items.find((i) => {
        const m = read_wolf_metadata(i.extra_field);
        return (
          m.internal_file_path === file &&
          wolf_location_key(m.location) === wolf_location_key(slot.location)
        );
      })!;
      expect(item).toMatchObject({
        src: slot.text,
        status: usage === "text" ? "NONE" : "RULE_SKIPPED",
      });
    }
  }
  expect(projections.get(common_path)!.some((s) => s.text === "")).toBe(true);
});
