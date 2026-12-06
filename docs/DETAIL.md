# MuseScore OCR bridge

把乐谱图片、PDF 或视频画面转成可编辑的 MuseScore 乐谱。全部在本机完成，不上传任何图片。

## 链条

```
图片 / PDF / 视频帧
        │
        ▼
   Audiveris（光学识谱，离线 Java）
        │  MusicXML (.mxl)
        ▼
   MuseScore 4（命令行转换）
        │
        ▼
   可编辑的 .mscz
```

DeepSeek Harness 只是调度者：它调用两个本机程序并回传产物路径。

## 工具

| 工具 | 作用 |
| --- | --- |
| `omr_doctor` | 体检：Audiveris、MuseScore 4、ffmpeg 是否就位，版本与缺失项 |
| `omr_score` | 图片 / PDF / 图片文件夹 → `.mscz` |
| `omr_video` | 视频抽帧 → 选帧 → `.mscz`（需要 ffmpeg） |
| `omr_frames` | 只抽帧、打分并出缩略图，不识别 |
| `omr_settings` | 查看 / 修改插件设置（路径、默认值） |

`omr_score` 参数：

- `input`：图片、PDF 或按顺序存放页图的文件夹（绝对路径）
- `outputDir`：产物目录，默认 `<用户文档>/omr-output/<时间戳>`
- `openInMuseScore`：完成后直接在 MuseScore 打开（默认 `false`）
- `keepMusicXml`：保留中间 MusicXML（默认保留，便于核对识别结果）

设置项共十项：`audiverisPath`、`musescorePath`、`ffmpegPath`、`tessdataDir`、`outputDir`、`openInMuseScore`、`keepMusicXml`、`maxPixels`、`frameIntervalSec`、`maxFrames`。设置文件在 `<DSH_HOME>/musescore-omr/settings.json`，可在 DSH 的「设置 → 插件 → MuseScore OMR」页面里用表单编辑，也可以用 `omr_settings` 读写，写入即生效；详细说明见 `docs/GUIDE.md` 的「配置」一节。

## 前置条件

- **Audiveris 5.x**：本机扫描谱的识谱引擎。Windows 安装包为 `Audiveris-5.11.0-windows-x86_64.msi`（自带 Java 运行时）。
- **MuseScore 4**：把 MusicXML 写成 `.mscz`，也是用户后续编辑的场所。
- **ffmpeg**：仅视频输入需要。缺失时 `omr_video` / `omr_frames` 返回失败并指路，不会静默中断；`node scripts/install-ffmpeg.mjs` 会自动下载便携版、解压并把路径写进设置。

路径与默认值都在设置文件 `<DSH_HOME>/musescore-omr/settings.json` 里，用 `omr_settings` 读写；`cordis.patch.yml` 的 `config` 仍可覆盖。不填则按常见安装位置和 `PATH` 自动探测。

## 已验证的行为

在装有 MuseScore 4.7.7 与 Audiveris 5.11.0 的 Windows 机器上实测：

- 32 小节单行五线谱渲染图 → 32 小节 / 128 个音符，与源文件完全一致。
- 同一页经 2° 倾斜 + JPEG 压缩（quality 62）后 → 仍是 32 小节 / 128 个音符，Audiveris 自动纠偏。
- 64 小节两页 PDF → 2 个 sheet，64 小节 / 256 个音符，与源文件完全一致。
- 12 秒推镜视频 → 抽帧后挑 1 帧识别 → 32 小节 / 128 个音符；不选帧自动取最清晰帧同样正确。
- 页首标题 "OMR Test Scale" → 作为 `credit-words` 写进 MusicXML，转成 `.mscz` 后成为标题文本，可直接编辑。
- 产物 `.mscz` 可被 MuseScore 直接打开编辑。

## 已知限制

- **识别率取决于图片质量**。扫描件、印刷谱通常可用；手机斜拍、阴影、反光、手写谱、低分辨率截图会明显掉音符。识别结果需要人工校对，这不是"一次到位"的转换。
- **超大图会被拒绝**。Audiveris 单张图片上限约 2000 万像素；插件会自动把超过上限的图片等比缩到 2400 px 宽再识别。
- **谱面文字依赖 Tesseract 语言数据**。插件自带 `eng` 与 `chi_sim`（`tessdata/`，约 68 MB，取自官方 `tessdata` 仓库的完整版），识别时通过 `TESSDATA_PREFIX` 交给 Audiveris；`omr_doctor` 的 `OCR text` 一行显示实际加载到的语言。要用**完整版**而不是 `tessdata_fast`：Audiveris 以 legacy 引擎模式初始化 Tesseract，`tessdata_fast` 只有 LSTM 数据，会报 `Could not initialize TessBaseAPI … in legacy mode`，文字仍然识别不出。若语言数据缺失，标题、速度与力度记号会被跳过，音符不受影响。
- **视频是最弱的一环**。抽帧得到的是相机画面，透视、抖动、翻页都会干扰识谱；能拿到静止的页面截图时，优先用 `omr_score`。默认只识别最清晰的一帧，避免同一页被当成多页重复；拍多页时用 `pick` 指定帧——而"哪一帧拍得完整"需要看图判断，插件本身没有视觉模型。
- **Windows 沙箱下的中间文件**：工作区的 ACL 会阻止 Audiveris 保存 `.omr` 工程缓存，日志里会出现 `ReadOnlyFileSystemException`。该失败不影响最终 MusicXML 与 `.mscz`（已实测），可以忽略。
