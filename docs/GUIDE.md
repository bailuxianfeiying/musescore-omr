# 使用手册

这份文档比 README 细，覆盖安装校验、每个参数的边界、产物含义、日志排查与实现原理。遇到识别失败先翻 [故障排查](#故障排查)，那里按日志原文归类。

> **谁写的**：本插件的代码、README 与本文档都由 **DeepSeek Harness（DSH）** 中的 AI 代理编写。人类用户提出需求、在机器上安装 Audiveris 与 MuseScore、用真实乐谱做验收；AI 负责设计链路、写实现、跑验证、记录失败案例。文中"实测"指在这台机器上真实跑过的结果，不是推测。

## 能力边界

能做：

- 印刷体乐谱的图片（PNG / JPG）、扫描件、PDF 转成可编辑的 `.mscz`
- PDF 多页自动整本识别，输出一本乐谱
- 目录批量：把一个文件夹里的页面按文件名顺序拼成一本
- 超大图自动缩放到 Audiveris 能接受的尺寸
- 谱面文字（标题、速度、表情记号）识别，需要 Tesseract 语言数据
- 视频抽帧、清晰度打分、看图选帧后识别（需要 ffmpeg）

不能做：

- 手写谱、复杂现代记谱、吉他六线谱的高质量识别
- 从录音或 MIDI 反向打谱（这是 OMR，不是转录）
- 自动纠错：识别错的音高、节奏不会自己修，需要在 MuseScore 里人工核对
- 自己判断哪一帧拍得好：插件没有视觉模型，选帧由人或 AI 助手看缩略图完成
- 有 DRM 或加密的 PDF
- 一次处理上百页时的高并发（工具串行更稳）

## 工作原理

```
┌──────────────┐   缩放（>19M 像素时）   ┌────────────┐
│ 图片/PDF/帧   │ ─────────────────────► │ Audiveris  │
└──────────────┘                        │  OMR 引擎   │
                                        └─────┬──────┘
                                              │ MusicXML (.mxl)
                                              ▼
                                        ┌────────────┐
                                        │ MuseScore 4 │  命令行 -o 转存
                                        └─────┬──────┘
                                              │
                                              ▼
                                     .mscz（可编辑乐谱）
```

为什么中间要过 MuseScore 而不是直接交 MusicXML：`.mscz` 是 MuseScore 的原生工程文件，样式、页边距、行距都按它的排版引擎算过一遍，打开即可继续编辑或直接导出 PDF / 图片 / MIDI；MusicXML 是交换格式，排版信息不完整。

Audiveris 内部按固定流水线处理每一页，日志里能看到阶段名，排查时有用：

```
LOAD → BINARY → SCALE → GRID → HEADERS → STEM_SEEDS → BEAMS → LEDGERS
→ HEADS → STEMS → REDUCTION → CUE_BEAMS → TEXTS → MEASURES → CHORDS
→ CURVES → SYMBOLS → LINKS → RHYTHMS → PAGE
```

`BINARY` 是二值化，`SCALE` 决定缩放比例，`GRID` / `MEASURES` 找小节线，`HEADS` 认音符头，`TEXTS` 才做文字 OCR。失败最常见的位置是 `GRID`（谱线找不到）和 `HEADS`（音符头认不出）。

## 安装与验证

### 1. 两个引擎

| 组件 | 作用 | 验证命令 |
| --- | --- | --- |
| Audiveris 5.x | 识别，输出 MusicXML | `Audiveris.exe -version` |
| MuseScore 4 | 转存 `.mscz`、打开成品 | `MuseScore4.exe --version` |

Audiveris 从 [releases](https://github.com/Audiveris/audiveris/releases) 下 Windows 的 `.msi`，装完在 `C:\Program Files\Audiveris\Audiveris.exe`；它自带 Java 运行时，不需要另外装 JDK。MuseScore 4 装完在 `C:\Program Files\MuseScore 4\bin\MuseScore4.exe`。

插件默认查这两个绝对路径；装在别处就在 `cordis.patch.yml` 的 `config` 里写 `audiverisPath` / `musescorePath`。

### 2. 语言数据（可选）

```bash
node scripts/fetch-tessdata.mjs                 # eng + chi_sim，约 68 MB
node scripts/fetch-tessdata.mjs --langs eng     # 只要英文
node scripts/fetch-tessdata.mjs --mirror        # GitHub 直连不稳时走 jsDelivr
```

下载到仓库的 `tessdata/` 目录，插件启动识别时会把 `TESSDATA_PREFIX` 指向它。语言数据缺失不影响音符识别，只是标题、速度记号这类文字会丢。

要确认它真的生效，跑一次 `omr_doctor`，看 `OCR text` 那一行是否列出了 `eng`、`chi_sim`。

### 3. 安装插件

```
plugin_manager action:"install_bundle" target:"<仓库绝对路径>"
```

看返回的 `application` 字段：`applied` 表示已生效。之后插件列表里出现「MuseScore 打谱桥接」。

改代码后重载（不用重启 DSH）：

```
plugin_manager action:"set_plugin" target:"include:musescore-omr" enabled:false
plugin_manager action:"set_plugin" target:"include:musescore-omr" enabled:true
```

## 工具参考

### omr_doctor

无参数，只读，不改任何文件。返回：

| 字段 | 含义 |
| --- | --- |
| `ok` | 图片/PDF 链路可用（Audiveris + MuseScore 都在） |
| `videoReady` | ffmpeg 可用，视频链路可走 |
| `audiveris` / `audiverisVersion` | 解析到的可执行文件路径与版本 |
| `musescore` / `musescoreVersion` | 同上 |
| `ffmpeg` | ffmpeg 路径，空表示没装 |
| `ocrLanguages` | Audiveris 能找到的 Tesseract 语言，空数组表示文字识别不可用 |
| `notes` | 缺失项的补救建议 |

典型输出：

```
Images/PDF: ready
Video: missing ffmpeg
Audiveris: C:\Program Files\Audiveris\Audiveris.exe — 5.11.0
MuseScore: C:\Program Files\MuseScore 4\bin\MuseScore4.exe — MuseScore4 4.7.7
OCR text: eng, chi_sim
Artifacts go to: C:\Users\<you>\Documents\omr-output
```

### omr_score

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `input` | string | 必填 | 单张图片、一个 PDF，或一个装着页面图片的目录 |
| `outputDir` | string | `~/Documents/omr-output/<时间戳>` | 产物目录，不存在会创建 |
| `keepMusicXml` | boolean | `true` | 是否保留中间 MusicXML（当前实现始终保留，设为 `false` 只在结果说明里记一笔） |
| `openInMuseScore` | boolean | `false` | 完成后用 MuseScore 打开 `.mscz` |

行为细节：

- **目录输入**按文件名的自然顺序拼接，命名建议 `p1.png`、`p2.png`…；混杂其他图片会一起送进去。
- **超过 1900 万像素**的图片会先等比缩小到 2400 px 宽（窄长图按下限 1200 px），缩小版另存为 `shrunk-<原名>.png`，原图不动。
- **PDF 不拆页**，直接交给 Audiveris，它自己按页处理；页数在返回的 `pages` 里。
- 单次识别超时 25 分钟，整个工具超时 30 分钟。
- 并发不安全（同一时间只跑一个），避免多个 Audiveris 抢 CPU。

返回字段：`ok`、`score`（`.mscz` 绝对路径）、`musicxml`、`outputDir`、`pages`、`seconds`、`notes`（进度与警告）。

### omr_video

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `input` | string | 必填 | 视频文件 |
| `outputDir` | string | 同上 | 产物目录 |
| `startSec` | number | `0` | 从第几秒开始采样 |
| `intervalSec` | number | 设置值 `2` | 采样间隔，最小 0.5 秒 |
| `frames` | number | 设置值 `24` | 最多抽几帧，上限 60 |
| `pick` | string[] | — | 选定帧的路径；给了就只识别这些帧 |
| `recognize` | boolean | `true` | `false` 时只抽帧返回清单，不识别 |
| `autoSelect` | boolean | `true` | 自动识别时只取最清晰的一帧；`false` 则全部帧都送进 Audiveris |
| `openInMuseScore` | boolean | 设置值 `false` | 打开结果 |

抽帧用一条 ffmpeg 命令，同时得到图像和清晰度数据：`-vf fps=1/<interval>,blurdetect=block_width=32:block_height=32:block_pct=80,metadata=mode=print:file=frames-blur.txt`。随后为每帧生成 480 px 宽的 JPEG 缩略图。返回的 `frames[]` 里，`path` 是原帧、`thumb` 是缩略图、`blur` 是 blurdetect 分数（越小越清晰）、`timeSec` 是时间点。

**为什么要有 `pick`**：清晰度分数只看"糊不糊"，看不出"这一帧被裁掉了半页""只拍到左半边""拍到的是桌面"。所以视频的正确用法是两段式：

```
omr_video input:"C:\rec\a.mp4" recognize:false frames:12 intervalSec:2
```

看 `thumbs/` 里的缩略图，挑出完整谱页，把 `frames/frame-00N.png` 的路径回传：

```
omr_video input:"C:\rec\a.mp4" pick:["C:\out\frames\frame-003.png"]
```

不选帧时默认只识别最清晰的一帧——同一页拍出的多帧会被 Audiveris 当成多页，生成重复乐谱。多页视频要逐页 `pick`，或直接对帧图调用 `omr_score`（它接受多张图片并拼成一本）。

### omr_frames

只抽帧，不识别。参数是 `omr_video` 去掉 `pick`/`recognize`/`autoSelect`/`openInMuseScore`。返回同样的帧清单（路径、缩略图、blur、时间点），适合"先看帧、再决定"的流程。

### omr_settings

| 参数 | 说明 |
| --- | --- |
| `action` | `show`（默认，打印生效值）/ `path`（只打印设置文件路径）/ `set`（写入给定键）/ `reset`（删除设置文件） |
| 其余键 | 与设置表同名，配合 `set` 使用 |

设置文件位于 `<DSH_HOME>/musescore-omr/settings.json`，键名见下一节「配置」。写入后下一次工具调用即生效，不需要重载插件。

没有 ffmpeg 时 `omr_video` / `omr_frames` 不抛异常，而是返回 `ok: false` 并给出安装指引（`scripts/install-ffmpeg.mjs` 或 `winget install Gyan.FFmpeg`）——视频是附加能力，缺依赖不该让整个工具崩掉。

## 典型工作流

**旧谱扫描件（一页一图）**

```
omr_score input:"D:\scores\beethoven\sonata-p1.png"
omr_score input:"D:\scores\beethoven\sonata-p2.png"
```

**多页扫描成一个 PDF**，直接整本：

```
omr_score input:"D:\scores\beethoven\sonata.pdf" openInMuseScore:true
```

**手机拍照**：先裁掉桌面背景，只留谱面，尽量正对、光照均匀。斜拍 2° 以内实测没问题（倾斜 2° + JPEG q62 仍然 128/128 音符全对），再大就要靠裁切和后期。

**批量目录**：一个目录一套谱，按 `01.png`、`02.png` 命名，然后 `omr_score input:"D:\set01"`。

**视频（手机录的谱面）**：先抽帧，看图挑页，再识别。

```
omr_video input:"C:\rec\practice.mp4" recognize:false frames:12 intervalSec:2
```

返回 `frames[]`，每个元素有 `thumb`（480 px 缩略图）、`blur`、`timeSec`。让 AI 助手看这些缩略图（或你自己看），挑出完整、正对、不反光的那几帧，回传它们的 `path`：

```
omr_video input:"C:\rec\practice.mp4" pick:["C:\out\frames\frame-003.png","C:\out\frames\frame-011.png"]
```

选中的帧会作为一本乐谱送进 Audiveris。如果视频只拍一页，直接 `omr_video input:"C:\rec\a.mp4"` 即可，默认自动取最清晰的一帧。

**识别完继续编辑**：`openInMuseScore:true`，或者手动打开 `~/Documents/omr-output/<时间戳>/xxx.mscz`。

## 产物说明

一次成功运行会在输出目录留下：

| 文件 | 说明 |
| --- | --- |
| `<名字>.mscz` | 最终产物，MuseScore 工程文件，可编辑 |
| `<名字>.mxl` | Audiveris 输出的 MusicXML（压缩包格式），跨软件交换用 |
| `audiveris.log` | Audiveris 完整日志，识别异常时先看它 |
| `<名字>.omr` | Audiveris 工程文件，可复用（再次识别同一文件更快） |
| `shrunk-*.png` | 超大原图缩放后的副本，仅在触发缩放时出现 |
| `frames/` | 视频抽帧原图（`frame-001.png`…），`omr_video` / `omr_frames` 产生 |
| `thumbs/` | 帧的 480 px 缩略图（`thumb-001.jpg`…），给人或 AI 看 |
| `frames-blur.txt` | ffmpeg blurdetect 原始报告，`blur` 分数来源 |

`.omr` 有概率写入失败，见下一节。

## 配置

设置文件：`<DSH_HOME>/musescore-omr/settings.json`（Windows 默认 `C:\Users\<你>\.dsh\musescore-omr\settings.json`）。DSH 的「设置 → 插件 → MuseScore OMR」页面、`omr_settings` 工具、直接编辑文件三者等价，写的是同一个文件；写入后下一次工具调用即生效，不需要重载插件。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `audiverisPath` | 自动探测 | Audiveris 可执行文件 |
| `musescorePath` | 自动探测 | MuseScore 可执行文件 |
| `ffmpegPath` | 自动探测 | ffmpeg 可执行文件（`scripts/install-ffmpeg.mjs` 会写入这一项） |
| `tessdataDir` | 包内 `tessdata/` | Tesseract 语言数据目录 |
| `outputDir` | `~/Documents/omr-output` | 产物根目录 |
| `openInMuseScore` | `false` | 出谱后自动打开 |
| `keepMusicXml` | `true` | 保留中间 MusicXML |
| `maxPixels` | `19000000` | 超过则缩放（Audiveris 硬上限 2000 万） |
| `frameIntervalSec` | `2` | 视频默认抽帧间隔（秒） |
| `maxFrames` | `24` | 视频默认抽帧上限 |

优先级：内置默认 < `settings.json` < `cordis.patch.yml` 的 `config` < 单次工具参数。

`cordis.patch.yml` 的 `config` 仍然可用，适合在多个 DSH 实例间统一配置：

```yaml
- insert:
    - id: musescore-omr
      name: '@local/musescore-omr'
      config:
        outputDir: 'D:\scores\omr-out'
```

插件不会自己改写这个文件（那是用户的配置，可能还有别的插件条目）；改配置走 `omr_settings`。

## 故障排查

按日志原文查。

**`Too large image: 139,213,872 pixels (vs 20,000,000 max)`**
Audiveris 单页像素硬上限。插件在送进去之前会把超 1900 万像素的图缩到 2400 宽，正常情况看不到这条；如果你在日志里见到它，说明输入是 PDF（PDF 内部页面不经过缩放）或缩放失败。处理：先把 PDF 每页导出成图片再识别，或手动缩小原图。

**`No system found` 后跟 `Error in export`**
没找到谱表系统。原因通常不是图太小而是谱面在整页里占得太小（A4 页面只在左上角画了两行），或图像对比度太低、谱线断裂。处理：裁切出谱面区域再识别；扫描时保证 ≥2000 px 宽的有效谱面。

**`WARN Book 2528 | Error storing ... .omr ex:java.nio.file.ReadOnlyFileSystemException`**
Audiveris 更新 `.omr` 压缩包需要删除旧条目，某些受 ACL 保护的目录拒绝删除子项。**不影响 MusicXML 和 `.mscz`**，可以忽略；`.omr` 会是 22 字节的空壳。想要可复用的 `.omr`，把 `outputDir` 指到一个普通目录。

**`TesseractOrder. Could not initialize TessBaseAPI languages: eng in legacy mode`**
语言数据不可用。最常见原因是用的是 `tessdata_fast`（只有 LSTM 数据）：Audiveris 以 legacy 模式初始化 Tesseract，fast 版会静默失败。改用完整版 `tessdata`（`scripts/fetch-tessdata.mjs` 下载的就是完整版）。

**`No installed OCR languages` / `The collection of supported languages is empty`**
一个语言包都没找到。检查 `TESSDATA_PREFIX` 指向的目录里是否有 `*.traineddata`，以及 `omr_doctor` 的 `OCR text` 行。

**`ffmpeg` 缺失**
`omr_video` 返回 `ok: false` 并附指引。装法：`winget install Gyan.FFmpeg`，装完重开终端。

**`Audiveris` 或 `MuseScore` 路径为空**
`omr_doctor` 里对应字段是空字符串。装到非默认路径时用 `config` 指定绝对路径；路径错时工具会明确报 `not found` 而不是卡住。

**`failed open log file: ...\AppData\LocalLow\MuseScore\MuseScore4\logs\...`**
MuseScore 找不到自己的日志目录，无害，不影响导出。看到它不用处理。

**识别结果音符对不上**
先看 `audiveris.log` 的 `HEADS` 阶段有没有大量 warning；再核对原图分辨率（有效谱面宽度 <1500 px 时错音率明显上升）；最后确认图片是不是斜拍或透视变形。OMR 不会自己纠错，错了要在 MuseScore 里手动改。

**超时**
单页 25 分钟、整工具 30 分钟（视频 45 分钟）。正常单页 10 秒内；接近超时说明页面极大或机器在跑别的重活。

## 性能与资源

实测环境：Windows 11、无 GPU、Audiveris 5.11.0、MuseScore 4.7.7。

| 输入 | 用时 |
| --- | --- |
| 单页 2400 px 宽、32 小节 | 9 s |
| 2 页 PDF、64 小节 | 15 s |
| 9924×14028 超大图（含缩放） | 9 s + 缩放耗时 |

Audiveris 是纯 CPU 计算，不用 GPU；识别一页时单核占用高，多页串行比并行更稳（并行会让内存和 CPU 争用，收益不大）。

## 开发

```
index.js                     三个工具的定义与执行逻辑（单文件，约 500 行）
cordis.patch.yml             注册到 profile 的 patch
locale/{en,zh}.json          插件元信息，meta.detail 指向 docs/DETAIL.md
docs/DETAIL.md               插件列表里的详情页
docs/GUIDE.md                本文档
scripts/fetch-tessdata.mjs   OCR 语言数据下载
example/                     README 的识别前后对比图
```

实现要点：

- 工具用 `ctx.tools.register({ name, description, parameters, output, execute })` 直接注册，不依赖额外工具库。
- 子进程用 `node:child_process` 的 `execFile` 包装成 `run()`，保留 stdout/stderr 便于报错。
- Audiveris 一次调用可处理多页，插件不做逐页循环。
- 谱面文字的开关就是 `TESSDATA_PREFIX` 指向的目录里有没有语言包。

调试顺序：`omr_doctor` → 小图 → 真实扫描件 → 看 `audiveris.log`。

## 许可与致谢

MIT。识别能力来自 [Audiveris](https://github.com/Audiveris/audiveris)（GPL-3.0，独立进程调用），排版来自 [MuseScore](https://musescore.org)（GPL-3.0，独立进程调用），文字 OCR 数据来自 [tesseract-ocr/tessdata](https://github.com/tesseract-ocr/tessdata)。本插件不链接它们的代码，仅通过命令行调用。
