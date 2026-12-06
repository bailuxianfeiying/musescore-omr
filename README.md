# musescore-omr

把乐谱图片、扫描件或 PDF 交给 AI 助手，拿回一份可以在 MuseScore 里继续编辑的乐谱。

这是一个 DeepSeek Harness 插件：识别用 [Audiveris](https://github.com/Audiveris/audiveris)，排版与导出用 [MuseScore 4](https://musescore.org/download)，两者都跑在本机——图片不出电脑。

| 输入 | 输出 |
| --- | --- |
| 乐谱照片 / 扫描件（PNG、JPG） | `.mscz` 可编辑乐谱 |
| PDF（自动多页） | `.mxl` MusicXML（跨软件交换） |
| 视频（按间隔抽帧） | 每帧一份 `.mscz` |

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
4. **ffmpeg**（可选，仅视频输入）：`winget install Gyan.FFmpeg`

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

**视频**

```
omr_video input:"C:\rec\practice.mp4" intervalSec:2 frames:12
```

按间隔抽帧后逐帧识别。镜头晃动、翻页、遮挡都会显著降低识别率，正式使用建议截单帧图交给 `omr_score`。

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
| | `frames` | 最多抽几帧，默认 `8` |
| | `intervalSec` | 采样间隔（秒），默认 `5` |
| | `startSec` | 从第几秒开始，默认 `0` |
| `omr_doctor` | — | 只读探测，不改动任何文件 |

可选配置（写在 `cordis.patch.yml` 的 `config` 里）：`audiverisPath`、`musescorePath`、`outputDir`、`tessdataDir`。

## 实测结果

开发机：Windows 11 / Audiveris 5.11.0 / MuseScore 4.7.7 / 无 GPU。

| 输入 | 识别结果 | 耗时 |
| --- | --- | --- |
| 2400 px 宽单页渲染图，32 小节 | 32 小节 / 128 音符，与源文件 100% 一致 | 9 s |
| 同上，另加 2° 倾斜 + JPEG q62 | 32 小节 / 128 音符，100% 一致 | 9 s |
| 2 页 PDF，64 小节 | 64 小节 / 256 音符，100% 一致 | 15 s |
| 9924×14028 超大图（1.39 亿像素） | 自动缩到 2400 宽后识别成功 | 9 s |
| 带标题的谱页 | 标题文字正确写入 MusicXML `<credit-words>`，在 mscz 中为 title 样式 | — |

## 已知限制

- **识别率取决于图片质量**：印刷谱、正射扫描、干净 PDF 最好；手写谱、斜拍照片、阴影、透视变形会掉音。
- **A4 整页只放一小段谱**会失败（日志 `No system found`）：谱线太细小。插件只限制最大像素，不做自动裁切，请先裁出谱面区域。
- **2000 万像素**是 Audiveris 的硬上限，插件在超过 1900 万时把图等比缩到 2400 px 宽（极窄长图取下限 1200 px）；未超限的原图不动。
- **谱面文字**依赖 Tesseract 语言数据，没装时音符照常识别，标题 / 速度 / 表情记号会丢失。
- 某些 Windows ACL 限制的目录下，Audiveris 写 `.omr` 会报 `ReadOnlyFileSystemException`；不影响 MusicXML 与 `.mscz` 输出，可忽略（日志里是 WARN）。
- 只覆盖 Audiveris 擅长的常规五线谱；吉他六线谱、打击乐谱、现代谱支持有限。

## 开发

```
index.js                     插件入口：三个工具的定义与执行逻辑
cordis.patch.yml             注册到 profile 的 patch
locale/{en,zh}.json          插件元信息（标题、描述、详情文档）
docs/DETAIL.md               插件详情页文档
scripts/fetch-tessdata.mjs   OCR 语言数据下载
example/                     README 用的识别前后对比图
```

调试顺序建议：`omr_doctor` → 小图验证 → 真实扫描件。Audiveris 的完整日志在产物目录的 `audiveris.log`，识别失败时先看它。

## 作者与来源

插件代码、文档与验证记录由 **DeepSeek Harness（DSH）** 中的 AI 代理编写；需求提出、第三方软件（Audiveris、MuseScore）安装与成品验收由人类用户完成。

## 许可证

MIT，见 [LICENSE](LICENSE)。
