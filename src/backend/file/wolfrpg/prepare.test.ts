import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { NativeFs } from "../../../native/native-fs";
import { wolf_archive_fixture } from "../../../test/wolf-archive-fixture";
import { wolf_command, wolf_common, wolf_files } from "../../../test/wolf-fixture";
import { wolf_vector, wolf_vectors } from "../../../test/wolf-vectors";
import { FileFormatService } from "../file-format-service";
import { prepare_game_source } from "../shared/game/engines";
import { GameDirectoryOperations } from "../shared/game/game-directory-operations";
import { read_wolf_common } from "./common-events";
import { read_wolf_database } from "./database";
import { stage_wolf_source } from "./prepare";
import { discover_wolf_source } from "./source";

const encrypted_fixture = (name: string) =>
  wolf_vector(wolf_vectors.wolfx.find((v) => v.name === name)!.input);
const prep = async (root: string, native: NativeFs) =>
  prepare_game_source(
    { kind: "game", file_type: "WOLFRPG", game: (await discover_wolf_source(root, native))! },
    native,
  );

function seed_wolf(dir: string, native: NativeFs, extra?: Record<string, string | Uint8Array>) {
  for (const [f, b] of wolf_files()) native.write_file_sync(path.join(dir, f), b);
  if (extra)
    for (const [f, b] of Object.entries(extra)) native.write_file_sync(path.join(dir, f), b);
}

it("根归档与分包按序覆盖、保留嵌套空目录并移除数据提示前缀", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-archives-"));
  const native = new NativeFs();
  const root = path.join(temp.path, "root");
  const files = wolf_files();
  const game_bytes = files.get("Data/BasicData/Game.dat")!;
  const root_members = new Map([...files].map(([n, b]) => [n.slice(5), b]));
  root_members.set(
    "BasicData/Game.dat",
    Buffer.concat([
      Buffer.from("Extracting data from encrypted files violates the guidelines.\0"),
      game_bytes,
    ]),
  );
  root_members.set("BasicData/extra.txt", Buffer.from("old"));
  root_members.set("EnemyGraphic/", Buffer.alloc(0));
  root_members.set("BasicData/Nested/Empty/", Buffer.alloc(0));
  native.write_file_sync(
    path.join(root, "Data.wolf"),
    await wolf_archive_fixture(root_members, 350),
  );
  native.write_file_sync(
    path.join(root, "Data/BasicData.wolf"),
    await wolf_archive_fixture(new Map([["extra.txt", Buffer.from("winner")]])),
  );
  await prep(root, native);
  expect(native.read_text_file(path.join(root, "Data/BasicData/extra.txt"))).toBe("winner");
  expect(native.read_file(path.join(root, "Data/BasicData/Game.dat")).equals(game_bytes)).toBe(
    true,
  );
  expect(fs.statSync(path.join(root, "Data/EnemyGraphic")).isDirectory()).toBe(true);
  expect(fs.statSync(path.join(root, "Data/BasicData/Nested/Empty")).isDirectory()).toBe(true);
  expect(native.exists(path.join(root, "Data.wolf"))).toBe(false);
  expect(native.exists(path.join(root, "Data/BasicData.wolf"))).toBe(false);

  const split = path.join(temp.path, "split");
  seed_wolf(split, native, {
    "Data/EnemyGraphic.wolf": await wolf_archive_fixture(new Map()),
    "Data/BasicData.wolf": await wolf_archive_fixture(
      new Map([["Nested/Empty/", Buffer.alloc(0)]]),
    ),
  });
  await prep(split, native);
  expect(fs.statSync(path.join(split, "Data/EnemyGraphic")).isDirectory()).toBe(true);
  expect(fs.statSync(path.join(split, "Data/BasicData/Nested/Empty")).isDirectory()).toBe(true);
});

it("WolfX 三轮事件依赖链解密、覆盖旧明文，根目录三种字体仅用默认键", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-chain-"));
  const native = new NativeFs();
  const chain = path.join(temp.path, "chain");
  seed_wolf(chain, native, {
    "Data/BasicData/CommonEvent.dat": wolf_common(0x91, [
      wolf_command(122, ["seed"], [3000000]),
      wolf_command(121, [], [2000001, 123456789]),
    ]),
    "Data/MapData/A.mps.wolfx": encrypted_fixture("chain-a"),
    "Data/MapData/A.mps": "stale plaintext",
    "Data/MapData/B.mps.wolfx": encrypted_fixture("chain-b"),
    "Data/Picture.pak": await wolf_archive_fixture(
      new Map([["C.png.wolfx", encrypted_fixture("chain-c")]]),
    ),
  });
  await prep(chain, native);
  expect(fs.readFileSync(path.join(chain, "Data/Picture/C.png"), "utf8")).toBe("final output");
  for (const gone of [
    "Data/MapData/A.mps.wolfx",
    "Data/MapData/B.mps.wolfx",
    "Data/Picture.pak",
    "Data/Picture/C.png.wolfx",
  ])
    expect(fs.existsSync(path.join(chain, gone))).toBe(false);
  const staging = path.join(chain, "stage");
  fs.mkdirSync(staging);
  expect(
    await stage_wolf_source(
      { game: (await discover_wolf_source(chain, native))!, staging },
      native,
    ),
  ).toMatchObject({
    changes: { writes: [], removes: [] },
  });

  const font_dir = path.join(temp.path, "font");
  const def_vec = wolf_vectors.wolfx.find((v) => v.name === "default")!;
  const keyed_vec = wolf_vectors.wolfx.find((v) => v.name === "ascii")!;
  seed_wolf(font_dir, native, {
    "Data/BasicData/CommonEvent.dat": wolf_common(0x91, [
      wolf_command(1000, ["/", keyed_vec.key], [7]),
    ]),
  });
  const fonts = ["ttf", "ttc", "otf"].map((ext) => path.join(font_dir, "font." + ext));
  for (const target of fonts) native.write_file_sync(target + ".wolfx", wolf_vector(def_vec.input));
  native.write_file_sync(fonts[0]! + ".wolfx", wolf_vector(keyed_vec.input));
  await expect(prep(font_dir, native)).rejects.toThrow(
    "font.ttf.wolfx: WolfX: insufficient local key material",
  );
  native.write_file_sync(fonts[0]! + ".wolfx", wolf_vector(def_vec.input));
  await prep(font_dir, native);
  for (const target of fonts)
    expect(fs.readFileSync(target).equals(wolf_vector(def_vec.output))).toBe(true);
});

it("WolfX 拒绝冲突、结构错误、核心坏布局、后出现歧义与不可用地图候选", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolfx-reject-"));
  const native = new NativeFs();
  for (const mode of ["case", "directory", "nested", "structure"] as const) {
    const dir = path.join(temp.path, mode);
    const name = mode === "structure" ? "Data/MapData/Bad.mps" : "Data/Picture/file.bin";
    seed_wolf(dir, native, { [name + ".wolfx"]: encrypted_fixture("default") });
    if (mode === "case") native.write_file_sync(path.join(dir, "Data/Picture/FILE.bin"), "old");
    if (mode === "directory") native.make_dir(path.join(dir, name));
    if (mode === "nested")
      native.write_file_sync(path.join(dir, name + ".wolfx.wolfx"), encrypted_fixture("default"));
    await expect(prep(dir, native)).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, ".tmp"))).toBe(false);
  }
  for (const core of ["Game.dat", "CommonEvent.dat", "SysDatabase.project"]) {
    const dir = path.join(temp.path, "core-" + core);
    seed_wolf(dir, native, { ["Data/BasicData/" + core + ".wolfx"]: encrypted_fixture("default") });
    if (core === "Game.dat") fs.unlinkSync(path.join(dir, "Data/BasicData/Game.dat"));
    await expect(prep(dir, native)).rejects.toThrow(
      core + ".wolfx: WolfX: unsupported core layout",
    );
  }
  const amb = path.join(temp.path, "ambiguous");
  seed_wolf(amb, native, {
    "Data/BasicData/CommonEvent.dat": wolf_common(0x91, [
      wolf_command(122, [wolf_vectors.ambiguity[0]!], [3000001]),
    ]),
    "Data/Picture/ambiguous.bin.wolfx": encrypted_fixture("ambiguous"),
    "Data/MapData/Late.mps.wolfx": encrypted_fixture("late-map"),
  });
  await expect(prep(amb, native)).rejects.toThrow(
    "final candidate validation: Ambiguous WOLFX plaintext",
  );
  expect(fs.existsSync(path.join(amb, "Data/MapData/Late.mps"))).toBe(false);

  const map = wolf_vector(wolf_vectors.wolfx.find((v) => v.name === "chain-a")!.output);
  for (const mode of ["shadowed", "incomplete"] as const) {
    const dir = path.join(temp.path, mode);
    seed_wolf(dir, native, {
      "Data/MapData/Key.mps": mode === "incomplete" ? map.subarray(0, -1) : map,
      ...(mode === "shadowed"
        ? { "Data/MapData/Key.mps.wolfx": encrypted_fixture("chain-b") }
        : {}),
      "Data/Picture/Locked.bin.wolfx": encrypted_fixture("chain-b"),
    });
    await expect(prep(dir, native)).rejects.toThrow(
      "Locked.bin.wolfx: WolfX: insufficient local key material",
    );
  }
});

it("核心保护按种子还原、缺配对原子拒绝、清理说明幂等且独立坏库保持原字节", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-core-"));
  const native = new NativeFs();
  const seeds = path.join(temp.path, "seeds");
  seed_wolf(seeds, native);
  const non_db = wolf_vectors.cores.filter(
    (v) => v.branch === "pro57" && v.name !== "DataBase.dat",
  );
  for (const v of non_db)
    native.write_file_sync(path.join(seeds, "Data/BasicData", v.name), wolf_vector(v.input));
  const pairs = [
    ["DataBase", 4294967168],
    ["CDataBase", 4294967295],
    ["SysDatabase", 0],
  ] as const;
  for (const [name, seed] of pairs) {
    native.write_file_sync(
      path.join(seeds, "Data/BasicData", name + ".dat"),
      wolf_vector(
        wolf_vectors.cores.find((v) => v.name === "DataBase.dat" && v.seed === seed)!.input,
      ),
    );
    native.write_file_sync(
      path.join(seeds, "Data/BasicData", name + ".project"),
      wolf_vector(wolf_vectors.projects.find((v) => v.seed === seed)!.input),
    );
  }
  const missing = path.join(seeds, "Data/BasicData/CDataBase.project");
  const saved = fs.readFileSync(missing);
  fs.unlinkSync(missing);
  await expect(prep(seeds, native)).rejects.toThrow(
    "CDataBase.project: project protection: Missing",
  );
  fs.writeFileSync(missing, saved);
  await prep(seeds, native);
  for (const v of non_db)
    expect(
      fs.readFileSync(path.join(seeds, "Data/BasicData", v.name)).equals(wolf_vector(v.output)),
    ).toBe(true);
  for (const [name, seed] of pairs) {
    expect(
      fs
        .readFileSync(path.join(seeds, "Data/BasicData", name + ".project"))
        .equals(wolf_vector(wolf_vectors.projects.find((v) => v.seed === seed)!.output)),
    ).toBe(true);
  }
  const write_spy = vi.spyOn(native, "write_file");
  await prep(seeds, native);
  expect(write_spy).not.toHaveBeenCalled();
  write_spy.mockRestore();

  const desc = path.join(temp.path, "desc");
  const v = wolf_vectors.descriptions;
  seed_wolf(desc, native, {
    "Data/BasicData/CommonEvent.dat": wolf_vector(v.common),
    "Data/BasicData/SysDatabase.project": wolf_vector(v.project),
    "Data/BasicData/SysDatabase.dat": wolf_vector(v.data),
    "Data/BasicData/DataBase.dat": Buffer.of(0),
    "Data/BasicData/DataBase.project": Buffer.of(0),
  });
  await prep(desc, native);
  expect(
    read_wolf_common(fs.readFileSync(path.join(desc, "Data/BasicData/CommonEvent.dat"))).details
      .events[0]!.description,
  ).toBe("保護説明\n");
  expect(
    read_wolf_database(
      fs.readFileSync(path.join(desc, "Data/BasicData/SysDatabase.project")),
      fs.readFileSync(path.join(desc, "Data/BasicData/SysDatabase.dat")),
    ).project.descriptions![0]!.text,
  ).toBe("保護説明\n");
  expect(fs.readFileSync(path.join(desc, "Data/BasicData/DataBase.dat")).equals(Buffer.of(0))).toBe(
    true,
  );
});

it("配套密钥校验与准备失败（加密/缺核心/暂存读失败）原子保留原件", async () => {
  using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-wolf-keys-rb-"));
  const native = new NativeFs();
  const vector = wolf_vectors.keys.find((k) => k.type === "A1")!;
  for (const mode of ["same", "conflict", "missing", "output"] as const) {
    const dir = path.join(temp.path, "k-" + mode);
    const members = new Map([...wolf_files()].map(([n, b]) => [n.slice(5), b]));
    if (mode === "output") members.set("List.pak", Buffer.from("must not overwrite key"));
    native.write_file_sync(
      path.join(dir, "Data.assets"),
      await wolf_archive_fixture(members, 1010, { companion: Buffer.from(vector.key, "hex") }),
    );
    if (mode !== "missing") {
      native.write_file_sync(path.join(dir, "Game.wolf"), wolf_vector(vector.input));
      const second = wolf_vector(vector.input);
      if (mode === "conflict") second[30]! ^= 1;
      native.write_file_sync(path.join(dir, "Data/List.pak"), second);
    }
    const run = prep(dir, native);
    if (mode === "same") {
      await run;
      expect(fs.readFileSync(path.join(dir, "Game.wolf")).equals(wolf_vector(vector.input))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(dir, "Data.assets"))).toBe(false);
    } else {
      await expect(run).rejects.toThrow(
        mode === "missing"
          ? "Missing WOLF companion key"
          : mode === "output"
            ? "WOLF output conflicts with companion key"
            : "Conflicting WOLF companion key",
      );
    }
  }

  for (const failure of ["unsupported", "core", "map-read", "companion-read"] as const) {
    const root = path.join(temp.path, "rb-" + failure);
    const local = new NativeFs();
    const files = wolf_files();
    if (failure === "companion-read") {
      files.set("Data/BasicData/DataBase.dat", files.get("Data/BasicData/SysDatabase.dat")!);
      files.set(
        "Data/BasicData/DataBase.project",
        files.get("Data/BasicData/SysDatabase.project")!,
      );
    }
    if (failure === "map-read" || failure === "companion-read") {
      const read = local.read_file.bind(local);
      const suffix = failure === "map-read" ? "Map001.mps" : "DataBase.project";
      vi.spyOn(local, "read_file").mockImplementation((f) => {
        if (f.includes(path.sep + "stage" + path.sep) && f.endsWith(suffix))
          throw new Error("staged read failure");
        return read(f);
      });
    }
    if (failure === "core") files.delete("Data/BasicData/SysDatabase.project");
    const packed = await wolf_archive_fixture(new Map([...files].map(([n, b]) => [n.slice(5), b])));
    if (failure === "unsupported") packed.writeUInt32LE((999 << 16) | 2, 44);
    local.write_file_sync(path.join(root, "Data.wolf"), packed);
    local.write_file_sync(path.join(root, "Data/BasicData/CommonEvent.dat"), "original loose");
    const svc = new FileFormatService(
      new GameDirectoryOperations(),
      { target_language: "ZH" },
      local,
    );
    const entry = (await svc.collect_source_file_entries([root]))[0]!;
    if (failure === "unsupported")
      await expect(svc.prepare_source(entry)).rejects.toThrow("crypt=999");
    else
      await expect(svc.prepare_source(entry)).resolves.toMatchObject({
        directory_changed: false,
        diagnostics: expect.any(Array),
      });
    expect(fs.readFileSync(path.join(root, "Data.wolf")).equals(packed)).toBe(true);
    expect(fs.readFileSync(path.join(root, "Data/BasicData/CommonEvent.dat"), "utf8")).toBe(
      "original loose",
    );
    expect(fs.existsSync(path.join(root, ".tmp"))).toBe(false);
  }
});
