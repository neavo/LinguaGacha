import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, inject, it } from "vitest";
import { image_text_renderer_plugin } from "../../buildtools/vite/image-text-renderer-plugin";
import { bundle_electron_modules, run_electron_app } from "../test/electron-fixture";

it("真实 Chromium 保持排版、像素门禁和取消回收", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "lg-image-text-host-"));
  try {
    await bundle_electron_modules({
      entry: path.resolve("src/native/image-text-host.ts"),
      outDir: path.join(directory, "bundle"),
      fileName: "host.mjs",
      publicDir: false,
      plugins: [image_text_renderer_plugin()],
    });
    const report = process.env.LINGUAGACHA_IMAGE_TEXT_QA_DIR;
    if (report) await fs.mkdir(report, { recursive: true });
    const entry = path.join(directory, "main.mjs");
    await fs.writeFile(
      entry,
      `
      import { app, BrowserWindow, nativeImage } from 'electron';
      import fs from 'node:fs/promises';
      import assert from 'node:assert/strict';
      import { create_image_text_host } from ${JSON.stringify(pathToFileURL(path.join(directory, "bundle/host.mjs")).href)};
      void (async () => {
        await app.whenReady(); app.on('window-all-closed', () => {});
        const host = create_image_text_host(${JSON.stringify({
          fontsDirectory: inject("appResources").fontsDirectory,
        })});
        try {
          const report = ${JSON.stringify(report)}; // 可选 QA 视觉复核导出目录，未设时跳过落盘
          // 构造单个绘字区域输入（默认使用矩形到边距离场）。
          function region(direction, text, color = [0,0,0], width = 64, height = 76,
            distanceAt = (x,y) => Math.min(x+1,y+1,width-x,height-y), kind = 'bubble') {
            const distance = Buffer.alloc(width*height*4);
            for(let y=0;y<height;y++)for(let x=0;x<width;x++)distance.writeFloatLE(distanceAt(x,y),(y*width+x)*4);
            return {regionId:'r1',kind,text,direction,textColor:color,size:[width,height],distance:distance.toString('base64')};
          }
          // 构造仅含单页单区域的最小批绘字请求。
          function single(direction, text, color = [0,0,0], width = 64, height = 76,
            distanceAt = (x,y) => Math.min(x+1,y+1,width-x,height-y)) {
            return {kind:'render_image_text',pages:[[region(direction,text,color,width,height,distanceAt)]]};
          }
          // 按图集矩形裁剪单个气泡的 PNG 字节，供 QA 目录留档。
          function crop_paint(result, paint) {
            const [x, y, width, height] = paint.rect;
            return nativeImage.createFromBuffer(Buffer.from(result.sheets[paint.sheet])).crop({ x, y, width, height }).toPNG();
          }
          const samples = [
            region('horizontal-tb','中文「你好！」'),
            region('horizontal-tb','New York\\n\\ncafé', [255,255,255]),
            region('horizontal-tb','指令', [255,162,0]),
            region('horizontal-tb','警告', [214,65,87]),
            {...region('horizontal-tb','角色台词', [255,255,255]), strokeColor: [24,160,88]},
            // 内置 COLR 彩色 Emoji 与中英文混排须稳定通过最终像素门禁。
            region('horizontal-tb','A😀中文'),
            // 无框薄条横幅零阅读留白仍须稳定通过真实 Chromium 描边像素门禁。
            region('horizontal-tb','突发新闻', [0,0,0], 200, 30, undefined, 'block'),
          ];
          let rejectNextCapture=false;
          let layouts;
          let createdWindows=0;
          let activeContents=null;
          app.on('web-contents-created',(_event,contents)=>{
            createdWindows++;
            activeContents=contents;
            const send=contents.debugger.sendCommand.bind(contents.debugger);
            contents.debugger.sendCommand=async (...args)=>{
              const result=await send(...args);
              if(args[0]==='Page.captureScreenshot' && layouts){
                const captured = await contents.executeJavaScript(
                  [
                    'Array.from(document.querySelectorAll("body > div > div[data-region-id]"), cell =>',
                    '  Array.from(cell.querySelectorAll(":scope > span"), line => {',
                    '    const font = getComputedStyle(line);',
                    '    const marks = Array.from(line.children, mark => ({',
                    '      text: mark.textContent, advance: mark.getBoundingClientRect().height,',
                    '    }));',
                    '    return { text: line.textContent, size: parseFloat(font.fontSize), left: parseFloat(line.style.left), top: parseFloat(line.style.top), writingMode: font.writingMode, textOrientation: font.textOrientation, fontFamily: font.fontFamily, fontWeight: font.fontWeight, color: font.color, strokeColor: font.webkitTextStrokeColor, strokeWidth: font.webkitTextStrokeWidth, marks };',
                    '  })',
                    ')',
                  ].join(' ')
                );
                layouts.push(...captured);
              }
              if(args[0]==='Page.captureScreenshot' && rejectNextCapture){
                rejectNextCapture=false;
                const raster=nativeImage.createFromDataURL('data:image/png;base64,'+result.data);
                const bitmap=raster.toBitmap();
                bitmap[3]=255; // 图集左上角即首个气泡 (0,0) 墨迹落在安全区域之外。
                result.data=nativeImage.createFromBitmap(bitmap,raster.getSize()).toPNG().toString('base64');
              }
              return result;
            };
          });
          layouts = [];
          const sampleBatch = {
            kind:'render_image_text',
            pages:[samples.map((item, index) => ({...item, regionId:'sample'+index}))],
          };
          const sampleResult = await host(sampleBatch);
          assert.equal(sampleResult.sheets.length, 1);
          // 检查 Chromium 的实际计算样式，反色亮度边界由共享规则单测覆盖。
          const [dark, light] = layouts;
          assert.equal(dark[0].strokeColor, light[0].color);
          assert.equal(light[0].strokeColor, dark[0].color);
          for (const [index,paint] of sampleResult.pages[0].entries()) {
            assert.notEqual(paint.sheet, null, 'No raster for sample '+index);
            const { textColor, strokeColor } = samples[index];
            const [line] = layouts[index];
            assert.equal(line.color, 'rgb('+textColor.join(', ')+')');
            if (strokeColor) assert.equal(line.strokeColor, 'rgb('+strokeColor.join(', ')+')');
            if(report) await fs.writeFile(report+'/sample-'+index+'.png', crop_paint(sampleResult, paint));
          }
          layouts = undefined;
          // 多批与多页共用同一个常驻热窗口，且跨页同名 regionId 互不干扰。
          const windowsBeforeBatch = createdWindows;
          const multiPage = await host({
            kind:'render_image_text',
            pages:[
              [region('horizontal-tb','第一页')],
              [region('horizontal-tb','第二页')],
            ],
          });
          assert.equal(createdWindows, windowsBeforeBatch, 'Subsequent batches should reuse the persistent window');
          assert.equal(createdWindows, 1);
          assert.equal(multiPage.sheets.length, 1);
          assert.equal(multiPage.pages.length, 2);
          assert(multiPage.pages.every(page => page.length === 1 && page[0].regionId === 'r1' && page[0].sheet === 0));
          assert.notDeepEqual(multiPage.pages[0][0].rect, multiPage.pages[1][0].rect);

          const text = '桃色吐息式告白眼看做不成了';
          const balanced = region('vertical-rl',text, [0,0,0], 42, 112);
          const largerBubble = {...region('vertical-rl',text, [0,0,0], 84, 224), regionId:'large'};
          const round = {...region('vertical-rl','我不会因此就讨厌你的', [0,0,0], 100, 104, (x,y) => {
            const radius = Math.hypot((x+0.5-50)/49, (y+0.5-52)/51);
            return radius <= 1 ? Math.max(1,(1-radius)*49) : 0;
          }), regionId:'round'};
          // 复现漫画竖排气泡：上缘对齐、规避「我…」单字+符号列、列长均衡且括号/引号/句逗/省略号/破折号原生竖排。
          const manga = {...region('vertical-rl','水原还没真的「喜欢上」我，…—', [0,0,0], 96, 128), regionId:'manga'};
          // 显式单换行强制分列，同组竖排列仍保持上缘对齐。
          const manualBreak = {...region('vertical-rl','那次接吻\\n对水原来说\\n“调查”。', [0,0,0], 96, 140), regionId:'manual-break'};
          // 横排多行同样执行均衡断行与防单字/符号末行。
          const horizontalBalanced = {...region('horizontal-tb','那次接吻对水原来说也只是调查的一环…', [0,0,0], 160, 80), regionId:'horizontal-balanced'};
          // 竖排下数字、字母、型号与普通符号统一正立，原生 vert 标点保留原码点，其余按漫画风格映射。
          const uprightMixed = {...region('vertical-rl','用8层硅胶，S-188和355式～：；(注)♥', [0,0,0], 112, 160), regionId:'upright-mixed'};
          // 涵盖中点、半角大写与无 lang 韩文竖排气泡，同时验证原生 vert 跨脚本生效与视觉居中。
          const uprightCjkKo = {...region('vertical-rl','白·萝·卜？\\n跟B班\\n한글「테스트」—～', [0,0,0], 140, 200), regionId:'upright-cjk-ko'};
          // 不含 CJK 的字母语言正文落入竖排气泡时自动改走横排。
          const latinFallback = {...region('vertical-rl','By the way, this is the S-188 cyborg.', [0,0,0], 160, 120), regionId:'latin-fallback'};
          // 纯数字与符号气泡保持原竖排正立方向。
          const numericVertical = {...region('vertical-rl','355！', [0,0,0], 56, 120), regionId:'numeric-vertical'};
          layouts = [];
          const paintsResult = await host({
            kind:'render_image_text',
            pages:[[balanced, largerBubble, round, manga, manualBreak, horizontalBalanced, uprightMixed, uprightCjkKo, latinFallback, numericVertical]],
          });
          const paints = paintsResult.pages[0];
          assert(paints.every(paint => paint.sheet !== null));
          const [
            balancedLines,
            largerBubbleLines,
            roundLines,
            mangaLines,
            manualBreakLines,
            horizontalLines,
            uprightMixedLines,
            uprightCjkKoLines,
            latinFallbackLines,
            numericVerticalLines,
          ] = layouts;
          layouts = undefined;
          assert.equal(paints[0].fontSize, balancedLines[0].size);
          assert.equal(balancedLines.map(line => line.text).join(''), text);
          assert(balancedLines.length === 2 && Math.abs(balancedLines[0].text.length - balancedLines[1].text.length) <= 1,
            'A narrow bubble should balance both columns');
          assert(largerBubbleLines[0].size > balancedLines[0].size, 'The same translation should grow in a larger container');
          assert(roundLines.length > 1 && roundLines[0].text.length > 1 && roundLines.at(-1).text.length > 1,
            'An oval should avoid single-character outer columns: '+JSON.stringify(roundLines));
          for (const lines of [balancedLines, roundLines, mangaLines, manualBreakLines]) {
            assert(lines.every(line => line.top === lines[0].top), 'Columns in the same group should share a top: '+JSON.stringify(lines));
          }
          assert.equal(mangaLines.map(line => line.text).join(''), '水原还没真的「喜欢上」我︐︙—');
          assert.equal(manualBreakLines.length, 3, 'Single explicit breaks split columns within one aligned group');
          assert.equal(manualBreakLines.at(-1).text, '﹁调查﹂︒');
          assert.equal(uprightMixedLines.map(line => line.text).join(''), '用8层硅胶︐S-188和355式～︓︔︵注︶♥');
          assert.equal(uprightCjkKoLines.map(line => line.text).join(''), '白·萝·卜︖跟B班한글「테스트」—～');
          for (const lines of [mangaLines, uprightMixedLines, uprightCjkKoLines, numericVerticalLines]) {
            assert(lines.every(line => line.writingMode === 'vertical-rl' && line.textOrientation === 'upright'),
              'Vertical CJK and numeric/symbol text should stay upright: '+JSON.stringify(lines));
          }
          assert(latinFallbackLines.every(line => line.writingMode === 'horizontal-tb'),
            'Non-CJK alphabetic text in a vertical bubble should fall back to horizontal: '+JSON.stringify(latinFallbackLines));
          for (const lines of [mangaLines, horizontalLines]) {
            assert(lines.length >= 2 && lines.every(line => (line.text.match(/[\\p{L}\\p{N}]/gu) ?? []).length >= 2),
              'Multi-line layout should avoid orphan symbol or single-character lines: '+JSON.stringify(lines));
            const lengths = lines.map(line => Array.from(line.text).length);
            assert(Math.max(...lengths) - Math.min(...lengths) <= 2,
              'Lines should stay balanced: '+JSON.stringify(lines));
          }
          if(report) {
            await fs.writeFile(report+'/manga.png', crop_paint(paintsResult, paints[3]));
            await fs.writeFile(report+'/upright-mixed.png', crop_paint(paintsResult, paints[6]));
            await fs.writeFile(report+'/upright-cjk-ko.png', crop_paint(paintsResult, paints[7]));
          }

          // 单字竖排 A 与 · 的真实位图防贴顶门禁，拦截未来字体丢失 vmtx 导致直立半角上漂。
          layouts = [];
          const vmtxProbeResult = await host({
            kind:'render_image_text',
            pages:[[
              {...region('vertical-rl','白\\nA', [0,0,0], 160, 96), regionId:'probe-A', fontSize:48}, // 纯拉丁会触发横排回退，首列借汉字留在 vertical-rl
              {...region('vertical-rl','·', [0,0,0], 96, 96), regionId:'probe-dot', fontSize:48},
            ]],
          });
          const [probeAPaint, probeDotPaint] = vmtxProbeResult.pages[0];
          assert(probeAPaint.sheet !== null && probeDotPaint.sheet !== null);
          const [probeALines, probeDotLines] = layouts;
          layouts = undefined;
          // 从真实截屏中测量单个竖排字格的黑色字形本体墨迹，断言不贴顶且居中于 [0.40, 0.60]。
          function assert_vertical_glyph_centered(result, paint, line, label) {
            const [rx, ry, rw, rh] = paint.rect;
            const img = nativeImage.createFromBuffer(Buffer.from(result.sheets[paint.sheet])).crop({ x: rx, y: ry, width: rw, height: rh });
            const bitmap = img.toBitmap();
            const { width: bw, height: bh } = img.getSize();
            const x0 = Math.max(0, Math.floor(line.left));
            const x1 = Math.min(bw, Math.ceil(line.left + line.size));
            const y0 = Math.max(0, Math.floor(line.top));
            const y1 = Math.min(bh, Math.ceil(line.top + line.size));
            let minY = Infinity;
            let maxY = -1;
            for (let y = y0; y < y1; y++) {
              for (let x = x0; x < x1; x++) {
                const o = (y * bw + x) * 4;
                // 仅统计黑色字形本体，过滤外圈白色反色描边（三通道同阈值故同时兼容 BGRA/RGBA）
                if (bitmap[o + 3] > 128 && bitmap[o] < 128 && bitmap[o + 1] < 128 && bitmap[o + 2] < 128) {
                  if (y < minY) minY = y;
                  if (y > maxY) maxY = y;
                }
              }
            }
            assert(maxY >= minY, label + ' produced no ink pixels');
            const inkTop = minY - line.top;
            const midY = (minY + maxY + 1) / 2 - line.top;
            const ratio = midY / line.size;
            assert(inkTop > 0 && ratio >= 0.4 && ratio <= 0.6,
              label + ' vertical centering failed: inkTop=' + inkTop + ', ratio=' + ratio.toFixed(3));
          }
          assert_vertical_glyph_centered(vmtxProbeResult, probeAPaint, probeALines[1], 'vertical-A');
          assert_vertical_glyph_centered(vmtxProbeResult, probeDotPaint, probeDotLines[0], 'vertical-dot');

          const adjustedBase = region('vertical-rl','  甲　！？乙⁉\\n\\n丙丁戊己庚辛？', [0,0,0], 164, 156);
          const adjusted = {
            kind:'render_image_text',
            pages:[[
              {...adjustedBase, fontSize:24},
              {...adjustedBase, regionId:'too-large', fontSize:100},
              // 窄列只剩一格放三个叹号。双联符号和普通问叹号混排时，四个符号应分成两对。
              {...region('vertical-rl','甲！！！', [0,0,0], 44, 70), regionId:'narrow', fontSize:24},
              {...region('vertical-rl','甲⁈！?', [0,0,0], 44, 110), regionId:'overflow-marks', fontSize:24},
            ]],
          };
          layouts = [];
          const adjustedResult = await host(adjusted);
          const [fixed, tooLarge, combined, splitMarks] = adjustedResult.pages[0];
          assert.notEqual(fixed.sheet, null);
          assert.equal(tooLarge.sheet, null);
          assert.notEqual(combined.sheet, null, 'Up to 3 punctuation marks should fit in one cell');
          assert.notEqual(splitMarks.sheet, null, 'More than 3 punctuation marks should split into multiple cells');
          const [fixedColumns, narrowColumns, overflowColumns] = layouts;
          layouts = undefined;
          const blank = fixedColumns.findIndex(({text}) => text === '');
          assert(blank > 0, 'Explicit empty lines are kept');
          assert.equal(fixedColumns.slice(0, blank).map(({text}) => text).join(''), '  甲　!?乙!?');
          assert(fixedColumns.length > blank + 2, 'Text after hard breaks can still wrap');
          assert.equal(fixedColumns.slice(blank + 1).map(({text}) => text).join(''), '丙丁戊己庚辛︖');
          assert(fixedColumns.every(({size}) => size === 24));
          const columns = [...fixedColumns, ...narrowColumns, ...overflowColumns];
          assert.deepEqual(columns.flatMap(line => line.marks.map(mark => mark.text)), ['!?', '!?', '!!!', '?!', '!?']);
          assert(columns.every(line => line.marks.every(({advance}) => Math.abs(advance - line.size) < 1)),
            'Each mark group occupies one vertical cell');
          if(report) {
            await fs.writeFile(report+'/vertical-marks.png', crop_paint(adjustedResult, fixed));
            await fs.writeFile(report+'/vertical-narrow-marks.png', crop_paint(adjustedResult, combined));
            await fs.writeFile(report+'/vertical-overflow-marks.png', crop_paint(adjustedResult, splitMarks));
          }

          // 2D 矢量旋转：覆盖横排斜无框薄条、竖排斜气泡纵中横，以及竖排斜框转英文横排，均须通过原图距离场门禁。
          // 构造局部旋转矩形在原图外接框内的精确到边欧氏距离场函数。
          function rotated_rect_distance(width, height, halfW, halfH, angle) {
            const rad = (angle * Math.PI) / 180;
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);
            return (x, y) => {
              const dx = x + 0.5 - width / 2;
              const dy = y + 0.5 - height / 2;
              const u = cos * dx + sin * dy;
              const v = -sin * dx + cos * dy;
              return Math.abs(u) <= halfW && Math.abs(v) <= halfH
                ? Math.min(halfW - Math.abs(u), halfH - Math.abs(v))
                : 0;
            };
          }
          const stripDist = rotated_rect_distance(224, 132, 108, 18, -25);
          const rotatedBatch = await host({
            kind:'render_image_text',
            pages:[[
              {...region('horizontal-tb','笔记本雨宫静久', [0,0,0], 224, 132, stripDist, 'block'), regionId:'strip-upright'},
              {...region('horizontal-tb','笔记本雨宫静久', [0,0,0], 224, 132, stripDist, 'block'), regionId:'strip-rotated', angle:-25},
              {...region('vertical-rl','不会讨厌你！？', [0,0,0], 150, 180, rotated_rect_distance(150, 180, 48, 76, -15)), regionId:'vertical-rotated', angle:-15},
              {...region('vertical-rl','Read this notice!', [0,0,0], 150, 180, rotated_rect_distance(150, 180, 48, 76, -15)), regionId:'vertical-to-latin-rotated', angle:-15},
            ]],
          });
          const [stripUpright, stripRotated, verticalRotated, latinRotated] = rotatedBatch.pages[0];
          assert(rotatedBatch.pages[0].every(paint => paint.sheet !== null), 'All rotated samples must pass original distance gate');
          assert(stripRotated.fontSize > stripUpright.fontSize, 'Rotating a tilted strip should allow a larger font');
          if(report) {
            await fs.writeFile(report+'/strip-rotated.png', crop_paint(rotatedBatch, stripRotated));
            await fs.writeFile(report+'/vertical-rotated.png', crop_paint(rotatedBatch, verticalRotated));
            await fs.writeFile(report+'/vertical-to-latin-rotated.png', crop_paint(rotatedBatch, latinRotated));
          }

          // 验证本机字体查询、内置常规/粗体真实区分、自定义本机字体横竖排与描边开关/尺寸均复用同一常驻窗口。
          const installedFonts = await host({ kind: 'list_image_text_fonts' });
          assert(Array.isArray(installedFonts) && installedFonts.length > 0, 'Should enumerate installed system fonts');
          const preferredFamilies = ['Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'KaiTi', 'SimHei', 'Arial'];
          const systemFamily =
            preferredFamilies.find(name => installedFonts.some(item => item.family === name)) ??
            installedFonts[0].family;
          layouts = [];
          const styledBatch = await host({
            kind: 'render_image_text',
            pages: [[
              {...region('horizontal-tb', '粗细对照', [0,0,0], 140, 56), regionId: 'style-reg', fontSize: 28, strokeWidth: 0},
              {...region('horizontal-tb', '粗细对照', [0,0,0], 140, 56), regionId: 'style-bold', fontSize: 28, fontWeight: 700, strokeWidth: 0},
              {...region('horizontal-tb', '粗细对照', [0,0,0], 140, 56), regionId: 'style-fallback', font: 'NoSuchFont_LG_Fallback', fontSize: 28, strokeWidth: 0},
              {...region('horizontal-tb', '无边测试', [20,40,200], 140, 56), regionId: 'style-stroke0', strokeWidth: 0},
              {...region('horizontal-tb', '粗边测试', [255,255,255], 160, 64), regionId: 'style-stroke5', strokeColor: [200,20,40], strokeWidth: 5},
              {...region('horizontal-tb', '突发新闻', [0,0,0], 200, 30, undefined, 'block'), regionId: 'style-sys-h', font: systemFamily, fontWeight: 700},
              {...region('vertical-rl', '本机竖排测试', [0,0,0], 96, 140), regionId: 'style-sys-v', font: systemFamily, fontWeight: 700},
            ]],
          });
          const [styleReg, styleBold, styleFallback, styleStroke0, styleStroke5, styleSysH, styleSysV] = styledBatch.pages[0];
          assert(styledBatch.pages[0].every(paint => paint.sheet !== null), 'All custom style and system font samples must pass pixel gate');
          const [regLine, boldLine, fallbackLine, stroke0Line, stroke5Line, sysHLine, sysVLine] = layouts;
          layouts = undefined;
          assert.equal(regLine[0].fontWeight, '400');
          assert.equal(boldLine[0].fontWeight, '700');
          assert.equal(stroke0Line[0].strokeWidth, '0px');
          assert.equal(stroke5Line[0].strokeWidth, '5px');
          assert.equal(stroke5Line[0].strokeColor, 'rgb(200, 20, 40)');
          assert(sysHLine[0].fontFamily.includes(systemFamily) && sysHLine[0].fontFamily.includes('ImageText'));
          assert(sysVLine[0].fontFamily.includes(systemFamily) && sysVLine[0].fontFamily.includes('ImageText'));
          // 内置粗体墨迹像素严格多于常规体，且未知字体名精确回退内置常规体。
          const count_opaque = (paint) => {
            const bmp = nativeImage.createFromBuffer(Buffer.from(styledBatch.sheets[paint.sheet])).crop({
              x: paint.rect[0], y: paint.rect[1], width: paint.rect[2], height: paint.rect[3],
            }).toBitmap();
            let count = 0;
            for (let i = 3; i < bmp.length; i += 4) if (bmp[i] > 0) count++;
            return count;
          };
          assert(count_opaque(styleBold) > count_opaque(styleReg), 'Built-in bold font should produce heavier ink than regular');
          assert.equal(count_opaque(styleFallback), count_opaque(styleReg), 'Unknown font family should fall back to built-in regular');

          assert.equal(BrowserWindow.getAllWindows().length, 1);
          assert.equal(createdWindows, 1);
          rejectNextCapture=true;
          const adjacent = {
            kind:'render_image_text',
            pages:[[
              structuredClone(samples[0]),
              {...structuredClone(samples[0]), regionId:'r2'},
              {...region('vertical-rl','字'), regionId:'r3', distance:Buffer.alloc(64*76*4).toString('base64')},
            ]],
          };
          const fallback = await host(adjacent);
          assert.deepEqual(
            fallback.pages[0].map(({regionId,sheet})=>[regionId,sheet !== null]),
            [['r1',false],['r2',true],['r3',false]],
          );
          let activeDone=false;
          const active=host(single('horizontal-tb','A')).finally(()=>{activeDone=true});
          const queuedController=new AbortController();const reason=new Error('queued cancellation');
          const queued=host(single('horizontal-tb','B'),queuedController.signal);queuedController.abort(reason);
          await assert.rejects(queued,e=>e===reason);assert.equal(activeDone,false);await active;
          const controller=new AbortController();const stopped=new Error('active cancellation');
          const execute=activeContents.executeJavaScript.bind(activeContents);
          activeContents.executeJavaScript=(...args)=>{
            const result=execute(...args);
            if(args[0].startsWith('ImageTextRenderer.prepare_batch'))setImmediate(()=>controller.abort(stopped));
            return result;
          };
          await assert.rejects(host(single('horizontal-tb','C'),controller.signal),e=>e===stopped);
          assert.equal(BrowserWindow.getAllWindows().length,0);
          await host(single('horizontal-tb','A'));
          assert.equal(createdWindows, 2);
          assert.equal(BrowserWindow.getAllWindows().length, 1);
          await host.dispose();
          assert.equal(BrowserWindow.getAllWindows().length, 0);
          await assert.rejects(host(single('horizontal-tb','A')));
          console.log('IMAGE_TEXT_HOST_OK');app.exit(0);
        } catch(error) {console.error(error);await host.dispose();app.exit(1)}
      })();
    `,
    );
    const result = await run_electron_app(entry, [], { timeout: 120_000 });
    expect(result.stdout).toContain("IMAGE_TEXT_HOST_OK");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}, 150_000);
