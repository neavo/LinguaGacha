---
name: epub
description: 翻译、审校、分析、修改 EPUB 文件前必须加载
---

本技能用于阅读 EPUB 原稿结构、补充语境，以及按需生成工程外独立文件。

# 原稿与条目

EPUB 在 `sources/<file_path>/` 展开为包内目录，例如 `sources/小说/第一章.epub/`。

- 按标准结构定位内容：`META-INF/container.xml` 指向 OPF，`spine` 给出阅读顺序，导航 XHTML 或 NCX 给出目录。
- 解析后的本地路径须留在当前书籍目录内，结果以包内路径和章节位置定位。

# 生成独立 EPUB

仅在用户明确要求工程外的独立文件时执行；独立文件不写入工程。修改稿保存在 `work/`，并遵循以下规则：

- 保留 XHTML 结构、注音、图片、脚注和链接关系，保持目录与正文顺序不变。
- `mimetype` 必须作为首个成员以 `store` 方式写入，内容严格为 `application/epub+zip`。
- 其他成员沿用原相对路径，用修改稿覆盖同名成员，不得写出重复条目。

```js
import { ZipEntry, createZipArchiveSync } from 'node:zlib';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.join('sources', '小说/第一章.epub');
const files = new Map();

async function collectFiles(directory, prefix = '') {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name;
    const source = path.join(directory, entry.name);
    if (entry.isDirectory()) await collectFiles(source, `${name}/`);
    else if (entry.isFile() && name !== 'mimetype') files.set(name, await readFile(source));
  }
}

await collectFiles(root);
// 用 work/ 中的修改稿按包内相对路径覆盖：files.set('OEBPS/ch01.xhtml', await readFile('work/ch01.xhtml'));
const entries = [
  ZipEntry.createSync('mimetype', Buffer.from('application/epub+zip'), { method: 'store' }),
  ...[...files].map(([name, data]) => ZipEntry.createSync(name, data, { method: 'deflate' })),
];
await writeFile('work/修改稿.epub', Buffer.concat([...createZipArchiveSync(entries)]));
```

写出后重新打开核对以下项目：

- `mimetype`、入口、章节顺序、目标正文和资源引用准确无误。
- 未修改的二进制资源与原稿一致。
- 涉及排版调整时，结合实际阅读效果核验。
