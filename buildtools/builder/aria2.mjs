import { run_command } from "../process-exec.mjs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ARIA2_INTEGRITY = Object.freeze({
  "darwin-arm64":
    "sha512-1RBrjn6+Y55im7ehhpV0qTF8AK+YT2SuTiHHcFmZRT8WDqCXF4Y3zqYLyXHg4JDkWGUhW2+Kdmyds+FUBl0ifg==",
  "darwin-x64":
    "sha512-8AvY+userQycCTdg0M3Az0i0pCSrFQ0YIbsFkV+2oVn+RZWISKZd8So7KUREHugzn9zeEyQrOwoNkJVzI26Pmg==",
  "linux-arm64":
    "sha512-DZtnHUG9vI7dltGdbvtvIvXre2DthFfYLWtgENkb7i4GX/BT3didoC/FRfTAYDK5v6BTjFTbfIq92ucJ1qxIfA==",
  "linux-x64":
    "sha512-vSYH/l/WwTbDXzIF+lk94kDLbqPIrwCviy9fGVEBJ9D3X/lVA2E8fjdMhw4TkPnEbmxUjHWnEHaoK6yBygBaOQ==",
  "win32-arm64":
    "sha512-+MJR222WmsGkQpYHC8uKS8OG8qALXCochmi+bFrbDv0jfWlWEVuIVtw2JP33j9+l1YjMLXCALyWMleEMT5osFQ==",
  "win32-x64":
    "sha512-Ezv9RGsiQ29Qhu+DgBBl+1NykM8RCbxOm8RYZ6RddorPkbYBlj0DyOYPwsIj/0JwraHT47IgGQiQyaWELekv1g==",
});

/** 获取目标二进制归档，避开 `npm install` 的宿主架构检查。 */
export async function deploy_aria2({ root, binDirectory, platform, arch }) {
  const integrity = ARIA2_INTEGRITY[`${platform}-${arch}`];
  if (!integrity) throw new Error(`Unsupported aria2 target: ${platform}-${arch}`);
  const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const name = `@leisureyu/dsh-aria2-${platform}-${arch}`;
  const temporary = await mkdtemp(path.join(os.tmpdir(), "lg-aria2-"));
  try {
    const stdout = await run_command(
      process.execPath,
      [
        path.join(root, "node_modules/npm/bin/npm-cli.js"),
        "pack",
        "--json",
        "--pack-destination",
        temporary,
        "--ignore-scripts",
        `${name}@${manifest.bundledTools.aria2}`,
      ],
      {
        cwd: root,
        env: { ...process.env, NODE_OPTIONS: "" },
      },
    );
    const { filename, integrity: packed_integrity } = JSON.parse(stdout)[name];
    // npm pack 根据发布的归档字节给出 integrity，复用它验证本项目锁定的版本。
    if (packed_integrity !== integrity)
      throw new Error(`aria2 archive integrity mismatch: ${name}`);
    const executable = platform === "win32" ? "aria2c.exe" : "aria2c";
    // 使用相对归档路径，避免 GNU tar 将 Windows 盘符解释为远程主机。
    await run_command("tar", ["-xzf", filename, `package/bin/${executable}`], {
      cwd: temporary,
      stdio: "inherit",
    });
    await mkdir(binDirectory, { recursive: true });
    await copyFile(
      path.join(temporary, "package", "bin", executable),
      path.join(binDirectory, executable),
    );
    if (platform !== "win32") await chmod(path.join(binDirectory, executable), 0o755);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
