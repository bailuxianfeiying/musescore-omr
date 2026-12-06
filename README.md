# musescore-omr

把乐谱图片、扫描件或 PDF 交给 AI 助手，拿回一份可以在 MuseScore 里继续编辑的乐谱。

这是一个 DeepSeek Harness 插件：识别用 [Audiveris](https://github.com/Audiveris/audiveris)，排版与导出用 [MuseScore 4](https://musescore.org/download)，两者都跑在本机——图片不出电脑。

| 输入 | 输出 |
| --- | --- |
| 乐谱照片 / 扫描件（PNG、JPG） | `.mscz` 可编辑乐谱 |
| PDF（自动多页） | `.mxl` MusicXML（跨软件交换） |
| 视频（抽帧 + 看图选帧） | 选中的谱页各生成一份 `.mscz` |

完整手册（参数边界、日志排查、实现原理）见 [docs/GUIDE.md](docs/GUIDE.md)。

识别前 → 识别后：

![识别前的乐谱图片](example/before.png)

![识别后的 MuseScore 乐谱](example/after.png)

## 工作原理

```
图片 / PDF ──► Audiveris（OMR，超 1900 万像素自动缩到 2400 宽）
                    │  MusicXML (.mxl)
                    ▼
              MuseScore 4（命令行转存）
                    │
                    ▼
              .mscz 可编辑乐谱 ──► MuseScore 打开，或再导出 PDF / PNG / MIDI
```

## 前置条件

1. **Audiveris 5.x**（识别引擎，Java，安装包自带运行时）
   从 [releases](https://github.com/Audiveris/audiveris/releases) 下载，Windows 选 `Audiveris-x.y.z-windows-x86_64.msi`。
2. **MuseScore 4**：[下载页](https://musescore.org/download)，Windows 默认装在 `C:\Program Files\MuseScore 4`。
3. **Tesseract 语言数据**（可选，用于谱面文字：标题、速度、表情记号）
   ```bash
   node scripts/fetch-tessdata.mjs                  # eng + chi_sim，约 68 MB
   node scripts/fetch-tessdata.mjs --langs eng      # 只要英文
   node scripts/fetch-tessdata.mjs --mirror         # GitHub 直连失败时走 jsDelivr
   ```
   > 必须用完整版 `tessdata`，不要用 `tessdata_fast`：Audiveris 以 legacy 引擎模式初始化 Tesseract，fast 版只有 LSTM 数据，会让文字识别静默失效。
4. **ffmpeg**（可选，仅视频输入）
   ```bash
   node scripts/install-ffmpeg.mjs          # 下载便携版到 ~/.dsh/musescore-omr/ffmpeg，并写入设置
   node scripts/install-ffmpeg.mjs --check  # 只检查，不下载
   ```
   也可以自己装（`winget install Gyan.FFmpeg`），或把现成的 `ffmpeg.exe` 路径写进 `omr_settings`。

## 安装插件

把本仓库克隆到任意目录，在 DeepSeek Harness 里执行：

```
plugin_manager action:"install_bundle" target:"<仓库绝对路径>"
```

返回 `application: "applied"` 即生效，插件列表里出现「MuseScore 打谱桥接」。

改完代码要重载时（无需重启应用）：

```
plugin_manager action:"set_plugin" target:"include:musescore-omr" enabled:false
plugin_manager action:"set_plugin" target:"include:musescore-omr" enabled:true
```

## 设置

设置文件：`<DSH_HOME>/musescore-omr/settings.json`，Windows 默认 `C:\Users\<你>\.dsh\musescore-omr\settings.json`。首次运行 `omr_settings` 或安装脚本时创建；直接改文件也行，下一次工具调用即生效，不用重启。

三种改法等价，读写的是同一个文件：DSH 的「设置 → 插件 → MuseScore OMR」页面（表单，改完点保存即生效）、`omr_settings` 工具、直接编辑该文件。

| 项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `audiverisPath` | string | 自动探测 | `Audiveris.exe` 全路径 |
| `musescorePath` | string | 自动探测 | `MuseScore4.exe` 全路径 |
| `ffmpegPath` | string | 自动探测 | `ffmpeg.exe` 全路径（`install-ffmpeg.mjs` 会自动填） |
| `tessdataDir` | string | 包内 `tessdata/` | Tesseract 语言数据目录 |
| `outputDir` | string | `~/Documents/omr-output` | 产物根目录 |
| `openInMuseScore` | boolean | `false` | 出谱后自动打开 |
| `keepMusicXml` | boolean | `true` | 保留中间 MusicXML |
| `maxPixels` | number | `19000000` | 超过该像素数的图片先缩放 |
| `frameIntervalSec` | number | `2` | 视频抽帧间隔（秒） |
| `maxFrames` | number | `24` | 单次最多抽帧数 |

读写都用工具，不用手改配置文件：

```
omr_settings                                        # 看当前生效值
omr_settings action:"set" ffmpegPath:"D:\tools\ffmpeg\bin\ffmpeg.exe"
omr_settings action:"set" frameIntervalSec:1 maxFrames:40
omr_settings action:"path"                          # 只打印设置文件位置
omr_settings action:"reset"                         # 删除设置文件，回到默认
```

优先级：内置默认 < `settings.json` < `cordis.patch.yml` 的 `config` < 单次工具调用参数。

## 用法

**一张图 → 一份谱**

```
omr_score input:"C:\scan\sonata-p1.png"
```

产物在 `~/Documents/omr-output/<时间戳>/`：`sonata-p1.mscz` 与 `sonata-p1.mxl`。

**多页扫描或 PDF**

```
omr_score input:"C:\scan\sonata.pdf"
omr_score input:"C:\scan\pages"          # 目录，按文件名顺序拼成一本
```

**识别完直接打开**

```
omr_score input:"C:\scan\sonata.pdf" openInMuseScore:true
```

**视频：抽帧 → 看图选帧 → 识别**

视频里大部分帧是废的（模糊、翻页中、拍到桌面）。插件先用 ffmpeg 抽帧，给每帧算清晰度分数（ffmpeg `blurdetect`），生成小缩略图，把清单交回来：

```
omr_video input:"C:\rec\practice.mp4" recognize:false intervalSec:2 frames:12
```

看 `thumbs/` 里的缩略图，挑出真正对着完整谱面的那几帧，再传回去识别：

```
omr_video input:"C:\rec\practice.mp4" pick:["C:\rec\out\frames\frame-003.png"]
```

不选帧也可以让它自动取最清晰的一帧直接识别（默认行为）：

```
omr_video input:"C:\rec\practice.mp4"
```

只要帧、不识别，用 `omr_frames`。

> 为什么不让插件自己认图：插件是纯 Node 的 host 插件，不带视觉模型。抽帧、打分、缩略图这些机械步骤给插件，判断"这一帧是不是一张完整谱页"交给 AI 助手——它就在这条对话里。

**自检**

```
omr_doctor
```

打印 Audiveris / MuseScore / ffmpeg 的实际路径与版本、OCR 语言数据、当前输出目录。

## 参数

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `omr_score` | `input` | 图片、PDF 或目录，必填 |
| | `outputDir` | 产物目录，默认 `~/Documents/omr-output/<时间戳>` |
| | `keepMusicXml` | 保留 Audiveris 中间产物，默认 `true` |
| | `openInMuseScore` | 完成后用 MuseScore 打开，默认 `false` |
| `omr_video` | `input` | 视频文件，必填 |
| | `pick` | 选定的帧图路径数组；给了就只识别这些帧 |
| | `recognize` | `false` 只抽帧不识别，默认 `true` |
| | `autoSelect` | 自动识别时只取最清晰的一帧（默认 `true`），`false` 则所有帧都送进去 |
| | `frames` | 最多抽几帧，默认取设置 `maxFrames`（24） |
| | `intervalSec` | 采样间隔（秒），默认取设置 `frameIntervalSec`（2） |
| | `startSec` | 从第几秒开始，默认 `0` |
| `omr_frames` | `input` | 视频文件，必填；只抽帧 + 打分 + 缩略图，不识别 |
| `omr_settings` | `action` | `show`（默认）/ `path` / `set` / `reset` |
| | 其余同名键 | 配合 `action:"set"` 写入设置 |
| `omr_doctor` | — | 只读探测，不改动任何文件 |

所有路径与默认值都可在设置里改，见上面的「设置」一节；`cordis.patch.yml` 的 `config` 仍然有效（优先级更高）。

## 实测结果

开发机：Windows 11 / Audiveris 5.11.0 / MuseScore 4.7.7 / 无 GPU。

| 输入 | 识别结果 | 耗时 |
| --- | --- | --- |
| 2400 px 宽单页渲染图，32 小节 | 32 小节 / 128 音符，与源文件 100% 一致 | 9 s |
| 同上，另加 2° 倾斜 + JPEG q62 | 32 小节 / 128 音符，100% 一致 | 9 s |
| 2 页 PDF，64 小节 | 64 小节 / 256 音符，100% 一致 | 15 s |
| 9924×14028 超大图（1.39 亿像素） | 自动缩到 2400 宽后识别成功 | 9 s |
| 带标题的谱页 | 标题文字正确写入 MusicXML `<credit-words>`，在 mscz 中为 title 样式 | — |
| 12 s 视频（1600×2266，缓慢推镜 4 帧） | 看图选第 1 帧 → 32 小节 / 128 音符，与源文件一致 | 7 s |
| 12 s 视频（不选帧，自动取最清晰帧） | 同上，32 小节 / 128 音符 | 7 s |

## 已知限制

- **识别率取决于图片质量**：印刷谱、正射扫描、干净 PDF 最好；手写谱、斜拍照片、阴影、透视变形会掉音。
- **A4 整页只放一小段谱**会失败（日志 `No system found`）：谱线太细小。插件只限制最大像素，不做自动裁切，请先裁出谱面区域。
- **2000 万像素**是 Audiveris 的硬上限，插件在超过 1900 万时把图等比缩到 2400 px 宽（极窄长图取下限 1200 px）；未超限的原图不动。
- **谱面文字**依赖 Tesseract 语言数据，没装时音符照常识别，标题 / 速度 / 表情记号会丢失。
- 某些 Windows ACL 限制的目录下，Audiveris 写 `.omr` 会报 `ReadOnlyFileSystemException`；不影响 MusicXML 与 `.mscz` 输出，可忽略（日志里是 WARN）。
- **视频默认只取一帧**：自动模式只识别最清晰的一帧，避免同一页被当成多页重复；拍多页视频时用 `pick` 指定每页对应的帧。
- **blur 分数看不出构图问题**：清晰但被裁掉半页、或只拍到局部谱面的帧，`blurdetect` 可能给高分——这正是需要看图选帧的地方。
- 只覆盖 Audiveris 擅长的常规五线谱；吉他六线谱、打击乐谱、现代谱支持有限。

## 开发

```
index.js                     插件入口：三个工具的定义与执行逻辑
cordis.patch.yml             注册到 profile 的 patch
locale/{en,zh}.json          插件元信息（标题、描述、详情文档）
docs/DETAIL.md               插件详情页文档
scripts/fetch-tessdata.mjs   OCR 语言数据下载
scripts/install-ffmpeg.mjs   便携 ffmpeg 下载、解压，并把路径写入设置
example/                     README 用的识别前后对比图
```

调试顺序建议：`omr_doctor` → 小图验证 → 真实扫描件。Audiveris 的完整日志在产物目录的 `audiveris.log`，识别失败时先看它。

## 作者与来源

插件代码、文档与验证记录由 **DeepSeek Harness（DSH）** 中的 AI 代理编写；需求提出、第三方软件（Audiveris、MuseScore）安装与成品验收由人类用户完成。

## 许可证

MIT，见 [LICENSE](LICENSE)。
