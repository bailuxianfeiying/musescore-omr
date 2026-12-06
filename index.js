import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, open, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export const name = 'musescore-omr'
export const inject = ['tools']

const PKG_DIR = import.meta.dirname

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.bmp'])
const PAGE_EXT = new Set(['.pdf'])
const MAX_PIXELS = 19_000_000
const AUDIVERIS_TIMEOUT = 25 * 60_000
const LONG_TIMEOUT = 30 * 60_000

const DEFAULT_MUSESCORE = [
  'C:\\Program Files\\MuseScore 4\\bin\\MuseScore4.exe',
  'C:\\Program Files\\MuseScore\\bin\\MuseScore4.exe',
  'C:\\Program Files (x86)\\MuseScore 4\\bin\\MuseScore4.exe',
]
const DEFAULT_AUDIVERIS = [
  'C:\\Program Files\\Audiveris\\Audiveris.exe',
  'C:\\Program Files (x86)\\Audiveris\\Audiveris.exe',
]
const DEFAULT_FFMPEG = [
  'C:\\ffmpeg\\bin\\ffmpeg.exe',
  'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
  'C:\\Program Files (x86)\\ffmpeg\\bin\\ffmpeg.exe',
]

function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: opts.timeout ?? 120_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, cwd: opts.cwd, ...opts },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err?.code ?? 0,
          killed: Boolean(err?.killed),
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          message: err ? String(err.message ?? err) : '',
        })
      },
    )
  })
}

async function onPath(command) {
  const r = await run('where', [command], { timeout: 15_000 })
  if (!r.ok) return null
  const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
  return first && existsSync(first) ? first : null
}

async function resolveExecutable(candidates, bare) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return onPath(bare)
}

async function findFfmpeg(settings) {
  return resolveExecutable([settings?.ffmpegPath, ...DEFAULT_FFMPEG], 'ffmpeg')
}

function listLanguages(dir) {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.traineddata'))
      .map((f) => f.replace(/\.traineddata$/, ''))
      .sort()
  } catch {
    return []
  }
}

function resolveTessdataDir(settings) {
  const candidates = [
    settings?.tessdataDir,
    path.join(PKG_DIR, 'tessdata'),
    path.join(process.cwd(), 'omr-tessdata'),
    process.env.TESSDATA_PREFIX,
  ]
  for (const dir of candidates) {
    if (!dir || !existsSync(dir)) continue
    if (listLanguages(dir).length > 0) return dir
  }
  return null
}

async function imageSize(file) {
  let fh
  try {
    fh = await open(file, 'r')
    const buf = Buffer.alloc(8192)
    const { bytesRead } = await fh.read(buf, 0, 8192, 0)
    const b = buf.subarray(0, bytesRead)
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    }
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i += 1; continue }
        const marker = b[i + 1]
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
        const len = b.readUInt16BE(i + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) }
        }
        i += 2 + len
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fh) await fh.close()
  }
}

const RESIZE_PS = `param([string]$In, [string]$Out, [int]$Width = 2400)
Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($In)
$h = [int]($img.Height * $Width / $img.Width)
$bmp = New-Object System.Drawing.Bitmap $Width, $h
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.DrawImage($img, 0, 0, $Width, $h)
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $img.Dispose()
Write-Output "$In -> $Out ($Width x $h)"
`

async function shrink(file, outDir, notes) {
  const size = await imageSize(file)
  if (!size) return file
  if (size.width * size.height <= MAX_PIXELS) return file
  const width = Math.max(1200, Math.min(2400, size.width))
  const target = path.join(outDir, `shrunk-${path.basename(file, path.extname(file))}.png`)
  const script = path.join(outDir, 'resize.ps1')
  await writeFile(script, RESIZE_PS, 'utf8')
  const r = await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-In', file, '-Out', target, '-Width', String(width)], {
    timeout: 180_000,
  })
  if (!r.ok || !existsSync(target)) {
    notes.push(`Could not shrink ${path.basename(file)} (${size.width}x${size.height} px); Audiveris may reject it: ${r.message || r.stderr.trim()}`)
    return file
  }
  notes.push(`Shrank ${path.basename(file)} from ${size.width}x${size.height} to ${width} px wide.`)
  return target
}

async function listPages(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter((n) => IMAGE_EXT.has(path.extname(n).toLowerCase()) || PAGE_EXT.has(path.extname(n).toLowerCase()))
  files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  return files.map((n) => path.join(dir, n))
}

async function findNewestMxl(dir, notes) {
  const entries = await readdir(dir, { withFileTypes: true })
  const candidates = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (path.extname(entry.name).toLowerCase() === '.mxl') candidates.push(path.join(dir, entry.name))
  }
  if (!candidates.length) return null
  const withTime = await Promise.all(candidates.map(async (f) => ({ f, t: (await stat(f)).mtimeMs })))
  withTime.sort((a, b) => b.t - a.t)
  notes.push(`MusicXML produced: ${path.basename(withTime[0].f)}`)
  return withTime[0].f
}

async function recognize({ audiveris, pages, workDir, notes, tessdataDir }) {
  await mkdir(workDir, { recursive: true })
  const prepared = path.join(workDir, '_prepared')
  await mkdir(prepared, { recursive: true })
  const inputs = []
  for (const page of pages) {
    inputs.push(PAGE_EXT.has(path.extname(page).toLowerCase()) ? page : await shrink(page, prepared, notes))
  }
  const started = Date.now()
  const r = await run(audiveris, ['-batch', '-export', '-output', workDir, ...inputs], {
    timeout: AUDIVERIS_TIMEOUT,
    cwd: workDir,
    ...(tessdataDir ? { env: { ...process.env, TESSDATA_PREFIX: tessdataDir } } : {}),
  })
  const seconds = Math.round((Date.now() - started) / 1000)
  const text = `${r.stdout}\n${r.stderr}`
  const sheetsMatch = text.match(/(\d+)\s+sheets? in /i)
  const sheets = sheetsMatch ? Number(sheetsMatch[1]) : inputs.length
  const fatal = /Error in export|Failure|No system found/i.test(text)
  const mxl = await findNewestMxl(workDir, notes)
  notes.push(`Audiveris finished in ${seconds}s (exit ${r.code}, ${sheets} sheet(s))${r.killed ? ', timed out' : ''}.`)
  if (fatal && !mxl) {
    return { ok: false, mxl: null, sheets, seconds, output: text.slice(-4000) }
  }
  return { ok: Boolean(mxl), mxl, sheets, seconds, output: text.slice(-4000) }
}

async function toMscz({ musescore, mxl, target, notes }) {
  const r = await run(musescore, ['-o', target, mxl], { timeout: 10 * 60_000 })
  const okFile = existsSync(target) && (await stat(target)).size > 0
  notes.push(okFile ? `MuseScore wrote ${path.basename(target)}.` : `MuseScore export failed: ${(r.stderr || r.message).slice(-500)}`)
  return okFile ? target : null
}

// ---------- video frames: extract, measure sharpness, thumbnail ----------

async function readBlurReport(file) {
  const frames = []
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return frames
  }
  let current = null
  for (const line of text.split(/\r?\n/)) {
    const head = line.match(/^frame:\s*(\d+)\s+pts:\s*\S+\s+pts_time:\s*([\d.]+)/)
    if (head) {
      current = { index: Number(head[1]) + 1, timeSec: Number(head[2]), blur: null }
      frames.push(current)
      continue
    }
    const blur = line.match(/lavfi\.blur=([\d.]+)/)
    if (blur && current) current.blur = Number(blur[1])
  }
  return frames
}

function rankBySharpness(frames) {
  return [...frames].sort((a, b) => (a.blur ?? Infinity) - (b.blur ?? Infinity))
}

async function extractFrames({ ffmpeg, input, outRoot, start, interval, maxFrames, notes }) {
  const frameDir = path.join(outRoot, 'frames')
  const thumbDir = path.join(outRoot, 'thumbs')
  await mkdir(frameDir, { recursive: true })
  await mkdir(thumbDir, { recursive: true })
  const blurFile = 'frames-blur.txt'
  const r = await run(ffmpeg, [
    '-y', '-ss', String(start), '-i', input,
    '-vf', `fps=1/${interval},blurdetect=block_width=32:block_height=32:block_pct=80,metadata=mode=print:file=${blurFile}`,
    '-frames:v', String(maxFrames),
    path.join(frameDir, 'frame-%03d.png'),
  ], { timeout: 15 * 60_000, cwd: outRoot })
  const names = (await readdir(frameDir)).filter((n) => /^frame-\d+\.png$/i.test(n)).sort()
  if (!names.length) {
    notes.push(`ffmpeg produced no frames: ${(r.stderr || r.message).slice(-600)}`)
    return []
  }
  const blur = await readBlurReport(path.join(outRoot, blurFile))
  const byIndex = new Map(blur.map((f) => [f.index, f]))
  const frames = []
  for (const name of names) {
    const index = Number(name.match(/(\d+)/)[1])
    const meta = byIndex.get(index)
    const file = path.join(frameDir, name)
    const thumb = path.join(thumbDir, `thumb-${String(index).padStart(3, '0')}.jpg`)
    await run(ffmpeg, ['-y', '-i', file, '-vf', 'scale=480:-2', '-q:v', '4', thumb], { timeout: 60_000 })
    frames.push({
      index,
      timeSec: meta?.timeSec ?? Math.round((start + (index - 1) * interval) * 10) / 10,
      path: file,
      thumb: existsSync(thumb) ? thumb : '',
      blur: meta?.blur ?? null,
    })
  }
  notes.push(`Extracted ${frames.length} frame(s) every ${interval}s from ${start}s; sharpness measured with ffmpeg blurdetect.`)
  return frames
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

// ---------- settings: <DSH_HOME>/musescore-omr/settings.json ----------

const SETTINGS_ROOT = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'musescore-omr')
const SETTINGS_FILE = path.join(SETTINGS_ROOT, 'settings.json')

const SETTINGS_DEFAULTS = {
  audiverisPath: '',
  musescorePath: '',
  ffmpegPath: '',
  tessdataDir: '',
  outputDir: '',
  openInMuseScore: false,
  keepMusicXml: true,
  maxPixels: MAX_PIXELS,
  frameIntervalSec: 2,
  maxFrames: 24,
}

const SETTINGS_KEYS = Object.keys(SETTINGS_DEFAULTS)

/** Field kinds for the settings page; labels and hints live in the client locale. */
const SETTINGS_META = [
  { key: 'audiverisPath', type: 'text' },
  { key: 'musescorePath', type: 'text' },
  { key: 'ffmpegPath', type: 'text' },
  { key: 'tessdataDir', type: 'text' },
  { key: 'outputDir', type: 'text' },
  { key: 'openInMuseScore', type: 'boolean' },
  { key: 'keepMusicXml', type: 'boolean' },
  { key: 'maxPixels', type: 'number' },
  { key: 'frameIntervalSec', type: 'number' },
  { key: 'maxFrames', type: 'number' },
]

async function readSettingsFile() {
  try {
    const parsed = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function normalizeSettings(input) {
  const out = {}
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!SETTINGS_KEYS.includes(key)) continue
    const fallback = SETTINGS_DEFAULTS[key]
    if (typeof fallback === 'boolean') {
      if (typeof value === 'boolean') out[key] = value
      continue
    }
    if (typeof fallback === 'number') {
      const n = Number(value)
      if (Number.isFinite(n) && n >= 0) out[key] = n
      continue
    }
    out[key] = typeof value === 'string' ? value : String(value ?? '')
  }
  return out
}

async function loadSettings(config) {
  const stored = normalizeSettings(await readSettingsFile())
  return { ...SETTINGS_DEFAULTS, ...stored, ...normalizeSettings(config ?? {}) }
}

async function writeSettings(patch) {
  const merged = { ...(await readSettingsFile()), ...normalizeSettings(patch) }
  await mkdir(SETTINGS_ROOT, { recursive: true })
  await writeFile(SETTINGS_FILE, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return merged
}

const enginePaths = (s) => ({
  musescore: s?.musescorePath || DEFAULT_MUSESCORE,
  audiveris: s?.audiverisPath ? [s.audiverisPath, ...DEFAULT_AUDIVERIS] : DEFAULT_AUDIVERIS,
})

function baseDir(settings) {
  if (settings?.outputDir) return settings.outputDir
  return path.join(os.homedir(), 'Documents', 'omr-output')
}

const textRender = (fn) => (_args, value) => [{ type: 'text', text: fn(value) }]

export function apply(ctx, config) {
  ctx.tools.register({
    name: 'omr_doctor',
    description:
      'Check whether the optical music recognition chain is usable on this computer: Audiveris (OMR engine), MuseScore 4 (writes the editable score) and ffmpeg (needed for video). Reports resolved executable paths, versions, and missing pieces.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'True when images/PDF can be transcribed.' },
          videoReady: { type: 'boolean', description: 'True when ffmpeg is available for video input.' },
          audiveris: { type: 'string', description: 'Resolved Audiveris executable, empty when missing.' },
          audiverisVersion: { type: 'string', description: 'Reported Audiveris version.' },
          musescore: { type: 'string', description: 'Resolved MuseScore executable, empty when missing.' },
          musescoreVersion: { type: 'string', description: 'Reported MuseScore version.' },
          ffmpeg: { type: 'string', description: 'Resolved ffmpeg executable, empty when missing.' },
          ocrLanguages: { type: 'array', items: { type: 'string' }, description: 'Tesseract languages Audiveris can use for score text, empty when none.' },
          notes: { type: 'array', items: { type: 'string' }, description: 'Diagnostics and remediation hints.' },
        },
        required: ['ok', 'videoReady', 'audiveris', 'musescore', 'notes'],
      },
      render: textRender((v) => {
        const lines = [
          `Images/PDF: ${v.ok ? 'ready' : 'not ready'}`,
          `Audiveris : ${v.audiveris || '(missing)'}${v.audiverisVersion ? ` — ${v.audiverisVersion}` : ''}`,
          `MuseScore : ${v.musescore || '(missing)'}${v.musescoreVersion ? ` — ${v.musescoreVersion}` : ''}`,
          `ffmpeg    : ${v.ffmpeg || '(missing)'}${v.videoReady ? '' : ' — video input unavailable'}`,
          `OCR text  : ${v.ocrLanguages?.length ? v.ocrLanguages.join(', ') : '(no language data — titles and text marks are skipped)'}`,
        ]
        for (const note of v.notes ?? []) lines.push(`- ${note}`)
        return lines.join('\n')
      }),
    },
    execute: async () => {
      const settings = await loadSettings(config)
      const notes = []
      const audiveris = await resolveExecutable(enginePaths(settings).audiveris, 'audiveris')
      const musescore = await resolveExecutable(enginePaths(settings).musescore, 'MuseScore4')
      const ffmpeg = await findFfmpeg(settings)
      let audiverisVersion = ''
      if (audiveris) {
        const r = await run(audiveris, ['-version'], { timeout: 90_000 })
        const m = r.stdout.match(/Version:\s*([\w.\-]+)/i) || r.stdout.match(/(\d+\.\d+\.\d+)/)
        audiverisVersion = m ? m[1] : r.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? ''
        if (!audiverisVersion) notes.push('Audiveris did not report a version but the executable exists.')
      } else {
        notes.push('Audiveris not found. Install "Audiveris-5.11.0-windows-x86_64.msi" (or newer) and pass its path as audiverisPath.')
      }
      let musescoreVersion = ''
      if (musescore) {
        const r = await run(musescore, ['--version'], { timeout: 90_000 })
        musescoreVersion = r.stdout.trim().split(/\r?\n/).filter(Boolean)[0] ?? ''
      } else {
        notes.push('MuseScore 4 not found. Install MuseScore Studio 4 and pass MuseScore4.exe as musescorePath.')
      }
      if (!ffmpeg) notes.push('ffmpeg not found: video input needs ffmpeg on PATH (image and PDF input do not).')
      const tessdataDir = resolveTessdataDir(settings)
      const ocrLanguages = tessdataDir ? listLanguages(tessdataDir) : []
      if (!tessdataDir) {
        notes.push(
          'No Tesseract language data found: score text (title, tempo and expression marks) will be skipped. Put eng.traineddata in the plugin tessdata folder or pass tessdataDir.',
        )
      }
      return {
        ok: Boolean(audiveris && musescore),
        videoReady: Boolean(ffmpeg && audiveris && musescore),
        audiveris: audiveris ?? '',
        audiverisVersion,
        musescore: musescore ?? '',
        musescoreVersion,
        ffmpeg: ffmpeg ?? '',
        ocrLanguages,
        notes,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'Check OMR chain', kind: 'other', rawInput: args }),
    isConcurrencySafe: true,
  })

  ctx.tools.register({
    name: 'omr_score',
    description:
      'Transcribe sheet music from an image, a PDF or a folder of page images into an editable MuseScore score (.mscz). Runs Audiveris for optical music recognition, then MuseScore 4 to write the editable file. Returns the .mscz path plus the intermediate MusicXML.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Absolute path to a score image, a PDF, or a folder holding the page images in order.' },
        outputDir: { type: 'string', description: 'Folder for the results. Defaults to <home>/Documents/omr-output/<timestamp>.' },
        openInMuseScore: { type: 'boolean', description: 'Open the finished .mscz in MuseScore after export (default false).' },
        keepMusicXml: { type: 'boolean', description: 'Keep the intermediate .mxl next to the result (default true).' },
      },
      required: ['input'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'True when a .mscz was produced.' },
          score: { type: 'string', description: 'Absolute path of the editable MuseScore file.' },
          musicxml: { type: 'string', description: 'Absolute path of the intermediate MusicXML.' },
          outputDir: { type: 'string', description: 'Folder holding the run artifacts.' },
          pages: { type: 'number', description: 'Number of sheets Audiveris processed.' },
          seconds: { type: 'number', description: 'Recognition duration in seconds.' },
          notes: { type: 'array', items: { type: 'string' }, description: 'Per-step progress and warnings.' },
        },
        required: ['ok', 'score', 'outputDir', 'notes'],
      },
      render: textRender((v) => {
        const lines = [v.ok ? `Editable score: ${v.score}` : 'Transcription failed.']
        if (v.musicxml) lines.push(`MusicXML: ${v.musicxml}`)
        lines.push(`Artifacts: ${v.outputDir}${v.pages ? ` — ${v.pages} sheet(s), ${v.seconds}s` : ''}`)
        for (const note of v.notes ?? []) lines.push(`- ${note}`)
        return lines.join('\n')
      }),
    },
    execute: async (args, exec) => {
      const settings = await loadSettings(config)
      const notes = []
      const input = path.resolve(String(args.input))
      if (!existsSync(input)) throw new Error(`Input not found: ${input}`)
      const statInput = await stat(input)
      if (!statInput.isFile() && !statInput.isDirectory()) throw new Error(`Input is neither a file nor a folder: ${input}`)
      const audiveris = await resolveExecutable(enginePaths(settings).audiveris, 'audiveris')
      if (!audiveris) throw new Error('Audiveris not found. Run omr_doctor for a diagnosis.')
      const musescore = await resolveExecutable(enginePaths(settings).musescore, 'MuseScore4')
      if (!musescore) throw new Error('MuseScore 4 not found. Run omr_doctor for a diagnosis.')

      let pages
      if (statInput.isDirectory()) {
        pages = await listPages(input)
        if (!pages.length) throw new Error(`No page images found in ${input}`)
        notes.push(`Folder input: ${pages.length} page(s).`)
      } else {
        const ext = path.extname(input).toLowerCase()
        if (!IMAGE_EXT.has(ext) && !PAGE_EXT.has(ext)) {
          throw new Error(`Unsupported input type "${ext}". Use PNG/JPEG/TIFF/BMP images, a PDF, or a folder of images.`)
        }
        pages = [input]
      }

      const outRoot = args.outputDir ? path.resolve(String(args.outputDir)) : path.join(baseDir(settings), stamp())
      await mkdir(outRoot, { recursive: true })
      notes.push(`Audiveris: ${audiveris}`)

      let result
      try {
        result = await recognize({ audiveris, pages, workDir: outRoot, notes, tessdataDir: resolveTessdataDir(settings) })
      } catch (error) {
        throw new Error(`Audiveris failed: ${String(error?.message ?? error)}`)
      }
      if (!result.mxl) {
        const hint = /No system found/i.test(result.output)
          ? 'Audiveris found no staff system: the image may be too small, cropped, skewed, or not a score page.'
          : 'Audiveris produced no MusicXML; see the artifacts folder log.'
        return { ok: false, score: '', outputDir: outRoot, pages: result.sheets, seconds: result.seconds, notes: [...notes, hint] }
      }

      const target = path.join(outRoot, `${path.basename(result.mxl, path.extname(result.mxl))}.mscz`)
      const mscz = await toMscz({ musescore, mxl: result.mxl, target, notes })
      if (mscz && args.openInMuseScore) {
        const open = await run(musescore, [mscz], { timeout: 60_000 })
        notes.push(open.ok ? 'Opened the score in MuseScore.' : `Could not open MuseScore: ${open.message}`)
      }
      if (mscz && args.keepMusicXml === false) notes.push('MusicXML kept for verification.')
      void exec
      return {
        ok: Boolean(mscz),
        score: mscz ?? '',
        musicxml: result.mxl,
        outputDir: outRoot,
        pages: result.sheets,
        seconds: result.seconds,
        notes,
      }
    },
    presentCall: (args) => ({ card: 'generic', title: 'Transcribe sheet music', kind: 'other', rawInput: args }),
    isConcurrencySafe: false,
    timeoutMs: LONG_TIMEOUT,
  })

  const frameItemSchema = {
    type: 'object',
    properties: {
      index: { type: 'number' },
      timeSec: { type: 'number' },
      path: { type: 'string' },
      thumb: { type: 'string', description: 'Small JPEG thumbnail for visual inspection, empty when not written.' },
      blur: { type: 'number', description: 'Blur score from ffmpeg blurdetect; lower is sharper, -1 when not measured.' },
    },
    required: ['index', 'timeSec', 'path'],
  }

  const frameLines = (frames) => {
    const lines = []
    for (const f of rankBySharpness(frames ?? []).slice(0, 12)) {
      const blurText = typeof f.blur === 'number' ? f.blur.toFixed(2) : 'n/a'
      lines.push(`  ${String(f.index).padStart(3, '0')}  ${f.timeSec}s  blur ${blurText}  ${f.thumb || f.path}`)
    }
    return lines
  }

  ctx.tools.register({
    name: 'omr_video',
    description:
      'Extract candidate score pages from a video: ffmpeg samples frames, ffmpeg blurdetect scores how sharp each frame is, and small thumbnails are written so a vision model can inspect them and choose pages. Call it again with pick:[frame paths], or with recognize:true, to run the Audiveris + MuseScore pipeline.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Absolute path to a video file.' },
        outputDir: { type: 'string', description: 'Folder for the results. Defaults to <home>/Documents/omr-output/<timestamp>.' },
        startSec: { type: 'number', description: 'First second to sample (default 0).' },
        intervalSec: { type: 'number', description: 'Seconds between sampled frames (default from settings: frameIntervalSec, 2).' },
        frames: { type: 'number', description: 'Maximum frames to extract (default from settings: maxFrames, 24).' },
        pick: {
          type: 'array',
          items: { type: 'string' },
          description: 'Frame image paths chosen after inspecting the thumbnails; when given, only these frames are transcribed.',
        },
        recognize: { type: 'boolean', description: 'Run the transcription in this call (default true). Set false to only extract frames for inspection.' },
        autoSelect: { type: 'boolean', description: 'When transcribing without pick, keep only the sharpest frames (default true).' },
        openInMuseScore: { type: 'boolean', description: 'Open the finished .mscz in MuseScore (default from settings).' },
      },
      required: ['input'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          score: { type: 'string', description: 'Editable .mscz written, empty when only frames were extracted.' },
          outputDir: { type: 'string' },
          frameCount: { type: 'number' },
          frames: { type: 'array', items: frameItemSchema, description: 'Extracted frames in playback order.' },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'score', 'outputDir', 'frameCount', 'frames', 'notes'],
      },
      render: textRender((v) => {
        const head = v.ok
          ? v.score
            ? `Editable score: ${v.score}`
            : 'Frames extracted (no transcription requested).'
          : 'Video transcription failed.'
        const lines = [head, `Artifacts: ${v.outputDir} — ${v.frameCount ?? (v.frames ?? []).length} frame(s)`]
        lines.push(...frameLines(v.frames))
        for (const note of v.notes ?? []) lines.push(`- ${note}`)
        return lines.join('\n')
      }),
    },
    execute: async (args) => {
      const settings = await loadSettings(config)
      const notes = []
      const input = path.resolve(String(args.input))
      if (!existsSync(input)) throw new Error(`Input not found: ${input}`)
      const ffmpeg = await findFfmpeg(settings)
      if (!ffmpeg) {
        return {
          ok: false,
          score: '',
          outputDir: '',
          frameCount: 0,
          frames: [],
          notes: [
            'ffmpeg is not installed, so video frames cannot be extracted.',
            'Run "node scripts/install-ffmpeg.mjs" from the plugin package, or "winget install Gyan.FFmpeg", then retry.',
            'Still images and PDFs work without ffmpeg: use omr_score on a screenshot page instead.',
          ],
        }
      }
      const outRoot = args.outputDir ? path.resolve(String(args.outputDir)) : path.join(baseDir(settings), stamp())
      const interval = Math.max(0.5, Number(args.intervalSec ?? settings.frameIntervalSec ?? 2))
      const maxFrames = Math.max(1, Math.min(60, Number(args.frames ?? settings.maxFrames ?? 24)))
      const start = Math.max(0, Number(args.startSec ?? 0))
      const frames = await extractFrames({ ffmpeg, input, outRoot, start, interval, maxFrames, notes })
      if (!frames.length) {
        return { ok: false, score: '', outputDir: outRoot, frameCount: 0, frames: [], notes }
      }
      const picked = Array.isArray(args.pick) ? args.pick.map((p) => path.resolve(String(p))).filter((p) => existsSync(p)) : []
      if (Array.isArray(args.pick) && picked.length !== args.pick.length) {
        notes.push(`${args.pick.length - picked.length} picked path(s) do not exist and were ignored.`)
      }
      if (!picked.length && args.recognize === false) {
        notes.push('Frames only. Inspect the thumbnails, then call omr_video with pick:[...] or pass frame paths to omr_score.')
        return { ok: true, score: '', outputDir: outRoot, frameCount: frames.length, frames, notes }
      }
      const ranked = rankBySharpness(frames)
      const pages = picked.length
        ? picked
        : args.autoSelect === false
          ? frames.map((f) => f.path)
          // One page per video is the common case; extra frames would be
          // transcribed as extra pages of the same music. Multi-page videos
          // pass the pages they want through pick.
          : ranked.slice(0, 1).map((f) => f.path)
      const audiveris = await resolveExecutable(enginePaths(settings).audiveris, 'audiveris')
      const musescore = await resolveExecutable(enginePaths(settings).musescore, 'MuseScore4')
      if (!audiveris || !musescore) throw new Error('Audiveris or MuseScore 4 missing. Run omr_doctor for a diagnosis.')
      notes.push(picked.length ? `Transcribing ${pages.length} picked frame(s).` : `Transcribing the ${pages.length} sharpest frame(s).`)
      const result = await recognize({ audiveris, pages, workDir: outRoot, notes, tessdataDir: resolveTessdataDir(settings) })
      if (!result.mxl) {
        return {
          ok: false,
          score: '',
          outputDir: outRoot,
          frameCount: frames.length,
          frames,
          notes: [...notes, 'Audiveris produced no MusicXML: frames may be blurry, skewed or not score pages. Inspect the thumbnails and pick better frames.'],
        }
      }
      const target = path.join(outRoot, `${path.basename(result.mxl, path.extname(result.mxl))}.mscz`)
      const mscz = await toMscz({ musescore, mxl: result.mxl, target, notes })
      const open = args.openInMuseScore ?? settings.openInMuseScore
      if (mscz && open) await run(musescore, [mscz], { timeout: 60_000 })
      return { ok: Boolean(mscz), score: mscz ?? '', outputDir: outRoot, frameCount: frames.length, frames, notes }
    },
    presentCall: (args) => ({ card: 'generic', title: 'Video to frames / score', kind: 'other', rawInput: args }),
    isConcurrencySafe: false,
    timeoutMs: 45 * 60_000,
  })

  ctx.tools.register({
    name: 'omr_frames',
    description:
      'Extract frames from a video only: writes frames plus small thumbnails and reports a sharpness score for each, without transcribing. Use it when a vision model should choose the pages, then pass the chosen frame paths to omr_score.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Absolute path to a video file.' },
        outputDir: { type: 'string', description: 'Folder for the frames. Defaults to <home>/Documents/omr-output/<timestamp>.' },
        startSec: { type: 'number', description: 'First second to sample (default 0).' },
        intervalSec: { type: 'number', description: 'Seconds between sampled frames (default from settings: frameIntervalSec, 2).' },
        frames: { type: 'number', description: 'Maximum frames to extract (default from settings: maxFrames, 24).' },
      },
      required: ['input'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          outputDir: { type: 'string' },
          frameCount: { type: 'number' },
          frames: { type: 'array', items: frameItemSchema },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'outputDir', 'frameCount', 'frames', 'notes'],
      },
      render: textRender((v) => {
        const lines = [v.ok ? `Extracted ${v.frameCount} frame(s)` : 'Frame extraction failed', `Artifacts: ${v.outputDir}`]
        lines.push(...frameLines(v.frames))
        for (const note of v.notes ?? []) lines.push(`- ${note}`)
        return lines.join('\n')
      }),
    },
    execute: async (args) => {
      const settings = await loadSettings(config)
      const notes = []
      const input = path.resolve(String(args.input))
      if (!existsSync(input)) throw new Error(`Input not found: ${input}`)
      const ffmpeg = await findFfmpeg(settings)
      if (!ffmpeg) {
        return {
          ok: false,
          outputDir: '',
          frameCount: 0,
          frames: [],
          notes: [
            'ffmpeg is not installed, so video frames cannot be extracted.',
            'Run "node scripts/install-ffmpeg.mjs" from the plugin package, or "winget install Gyan.FFmpeg", then retry.',
          ],
        }
      }
      const outRoot = args.outputDir ? path.resolve(String(args.outputDir)) : path.join(baseDir(settings), stamp())
      const interval = Math.max(0.5, Number(args.intervalSec ?? settings.frameIntervalSec ?? 2))
      const maxFrames = Math.max(1, Math.min(60, Number(args.frames ?? settings.maxFrames ?? 24)))
      const start = Math.max(0, Number(args.startSec ?? 0))
      const frames = await extractFrames({ ffmpeg, input, outRoot, start, interval, maxFrames, notes })
      return { ok: frames.length > 0, outputDir: outRoot, frameCount: frames.length, frames, notes }
    },
    presentCall: (args) => ({ card: 'generic', title: 'Extract video frames', kind: 'other', rawInput: args }),
    isConcurrencySafe: false,
    timeoutMs: 20 * 60_000,
  })

  ctx.tools.register({
    name: 'omr_settings',
    description:
      'Show or change the saved settings of this plugin. Values live in <DSH_HOME>/musescore-omr/settings.json and cover tool paths (audiveris, musescore, ffmpeg, tessdata), the output folder, and video defaults. Precedence: built-in defaults < settings.json < plugin config.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['show', 'path', 'set', 'reset'], description: 'show (default): print effective settings; path: print the settings file path; set: save the given keys; reset: delete the file.' },
        audiverisPath: { type: 'string', description: 'Full path to Audiveris.exe.' },
        musescorePath: { type: 'string', description: 'Full path to MuseScore4.exe.' },
        ffmpegPath: { type: 'string', description: 'Full path to ffmpeg.exe.' },
        tessdataDir: { type: 'string', description: 'Folder holding Tesseract *.traineddata files.' },
        outputDir: { type: 'string', description: 'Default root folder for artifacts.' },
        openInMuseScore: { type: 'boolean', description: 'Open the result in MuseScore after transcribing.' },
        keepMusicXml: { type: 'boolean', description: 'Keep the intermediate MusicXML next to the .mscz.' },
        maxPixels: { type: 'number', description: 'Images above this pixel count are scaled down before recognition.' },
        frameIntervalSec: { type: 'number', description: 'Default seconds between sampled video frames.' },
        maxFrames: { type: 'number', description: 'Default maximum video frames per run.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          path: { type: 'string', description: 'Settings file location.' },
          settings: { type: 'object', description: 'Effective settings after the action.' },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'path', 'settings', 'notes'],
      },
      render: textRender((v) => `Settings file: ${v.path}\n${JSON.stringify(v.settings, null, 2)}${(v.notes ?? []).length ? `\n${v.notes.map((n) => `- ${n}`).join('\n')}` : ''}`),
    },
    execute: async (args) => {
      const action = String(args.action ?? 'show')
      const patch = {}
      for (const key of SETTINGS_KEYS) if (args[key] !== undefined) patch[key] = args[key]
      const notes = []
      if (action === 'reset') {
        try {
          await unlink(SETTINGS_FILE)
          notes.push('Settings file removed; built-in defaults apply.')
        } catch {
          notes.push('No settings file to remove.')
        }
      } else if (action === 'set') {
        const keys = Object.keys(patch).filter((k) => SETTINGS_KEYS.includes(k))
        if (!keys.length) throw new Error(`Nothing to set. Keys: ${SETTINGS_KEYS.join(', ')}`)
        await writeSettings(patch)
        notes.push(`Saved: ${keys.join(', ')}.`)
      }
      const settings = await loadSettings(config)
      return { ok: true, path: SETTINGS_FILE, settings, notes }
    },
    presentCall: (args) => ({ card: 'generic', title: 'OMR settings', kind: 'other', rawInput: args }),
    isConcurrencySafe: false,
    timeoutMs: 30_000,
  })

  // The Web client's settings page edits the same file as the omr_settings tool.
  // webServer can come up after this plugin, so wait for it instead of probing once.
  const settingsRoute = (server) =>
    server.register({
      kind: 'exact',
      path: '/plugins/musescore-omr/settings',
  handler: async (request, response) => {
            const send = (status, body) => {
              response.statusCode = status
              response.setHeader('content-type', 'application/json; charset=utf-8')
              response.setHeader('cache-control', 'no-store')
              response.end(JSON.stringify(body))
            }
            // A foreign page must not be able to rewrite settings through the user's browser.
            const origin = request.headers.origin
            if (origin) {
              let sameOrigin = false
              try {
                sameOrigin = new URL(origin).host === request.headers.host
              } catch {
                sameOrigin = false
              }
              if (!sameOrigin) return send(403, { ok: false, error: 'cross-origin request refused' })
            }
            try {
              if (request.method === 'GET') {
                const settings = await loadSettings(config)
                return send(200, { ok: true, path: SETTINGS_FILE, settings, keys: SETTINGS_META })
              }
              if (request.method === 'DELETE') {
                let removed = true
                try {
                  await unlink(SETTINGS_FILE)
                } catch {
                  removed = false
                }
                const settings = await loadSettings(config)
                return send(200, { ok: true, path: SETTINGS_FILE, removed, settings })
              }
              if (request.method === 'POST') {
                const chunks = []
                let size = 0
                for await (const chunk of request) {
                  size += chunk.length
                  if (size > 64 * 1024) return send(413, { ok: false, error: 'body too large' })
                  chunks.push(chunk)
                }
                let body = {}
                try {
                  body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
                } catch {
                  return send(400, { ok: false, error: 'body is not JSON' })
                }
                const patch = {}
                for (const [key, value] of Object.entries(body?.patch ?? {})) {
                  if (SETTINGS_KEYS.includes(key)) patch[key] = value
                }
                if (!Object.keys(patch).length) return send(400, { ok: false, error: 'no valid keys in patch' })
                await writeSettings(patch)
                const settings = await loadSettings(config)
                return send(200, { ok: true, path: SETTINGS_FILE, settings })
              }
              response.setHeader('allow', 'GET, POST, DELETE')
              return send(405, { ok: false, error: 'method not allowed' })
            } catch (error) {
              return send(500, { ok: false, error: String(error?.message ?? error) })
            }
      },
    })

  const mountSettingsRoute = (scope) => {
    const server = scope.get?.('webServer') ?? ctx.get('webServer')
    if (!server?.register) return
    if (typeof scope.effect === 'function') {
      scope.effect(() => settingsRoute(server), 'musescore-omr settings route')
    } else {
      settingsRoute(server)
    }
  }

  try {
    ctx.inject(['webServer'], mountSettingsRoute)
  } catch {
    mountSettingsRoute(ctx)
  }
}
