import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, open, readdir, stat, writeFile } from 'node:fs/promises'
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

function resolveTessdataDir(config) {
  const candidates = [
    config?.tessdataDir,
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

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const enginePaths = (config) => ({
  musescore: config?.musescorePath || DEFAULT_MUSESCORE,
  audiveris: config?.audiverisPath ? [config.audiverisPath, ...DEFAULT_AUDIVERIS] : DEFAULT_AUDIVERIS,
})

function baseDir(ctx, config) {
  if (config?.outputDir) return config.outputDir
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
      const notes = []
      const audiveris = await resolveExecutable(enginePaths(config).audiveris, 'audiveris')
      const musescore = await resolveExecutable(enginePaths(config).musescore, 'MuseScore4')
      const ffmpeg = await onPath('ffmpeg')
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
      const tessdataDir = resolveTessdataDir(config)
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
      const notes = []
      const input = path.resolve(String(args.input))
      if (!existsSync(input)) throw new Error(`Input not found: ${input}`)
      const statInput = await stat(input)
      if (!statInput.isFile() && !statInput.isDirectory()) throw new Error(`Input is neither a file nor a folder: ${input}`)
      const audiveris = await resolveExecutable(enginePaths(config).audiveris, 'audiveris')
      if (!audiveris) throw new Error('Audiveris not found. Run omr_doctor for a diagnosis.')
      const musescore = await resolveExecutable(enginePaths(config).musescore, 'MuseScore4')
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

      const outRoot = args.outputDir ? path.resolve(String(args.outputDir)) : path.join(baseDir(ctx, config), stamp())
      await mkdir(outRoot, { recursive: true })
      notes.push(`Audiveris: ${audiveris}`)

      let result
      try {
        result = await recognize({ audiveris, pages, workDir: outRoot, notes, tessdataDir: resolveTessdataDir(config) })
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

  ctx.tools.register({
    name: 'omr_video',
    description:
      'Transcribe sheet music shown in a video: extracts frames with ffmpeg, then runs the same Audiveris + MuseScore pipeline. Requires ffmpeg on PATH; still frames and page images give far better results than camera pans.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Absolute path to a video file.' },
        outputDir: { type: 'string', description: 'Folder for the results. Defaults to <home>/Documents/omr-output/<timestamp>.' },
        startSec: { type: 'number', description: 'First second to sample (default 0).' },
        frames: { type: 'number', description: 'Maximum number of frames to sample (default 8).' },
        intervalSec: { type: 'number', description: 'Seconds between sampled frames (default 5).' },
        openInMuseScore: { type: 'boolean', description: 'Open the finished .mscz in MuseScore (default false).' },
      },
      required: ['input'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          score: { type: 'string' },
          outputDir: { type: 'string' },
          frames: { type: 'number', description: 'Frames extracted and fed to Audiveris.' },
          notes: { type: 'array', items: { type: 'string' } },
        },
        required: ['ok', 'score', 'outputDir', 'notes'],
      },
      render: textRender((v) => {
        const lines = [v.ok ? `Editable score: ${v.score}` : 'Video transcription failed.']
        lines.push(`Artifacts: ${v.outputDir}${v.frames ? ` — ${v.frames} frame(s)` : ''}`)
        for (const note of v.notes ?? []) lines.push(`- ${note}`)
        return lines.join('\n')
      }),
    },
    execute: async (args) => {
      const notes = []
      const input = path.resolve(String(args.input))
      if (!existsSync(input)) throw new Error(`Input not found: ${input}`)
      const ffmpeg = await onPath('ffmpeg')
      if (!ffmpeg) {
        return {
          ok: false,
          score: '',
          outputDir: '',
          frames: 0,
          notes: [
            'ffmpeg is not installed, so video frames cannot be extracted.',
            'Install ffmpeg (for example "winget install Gyan.FFmpeg" or from ffmpeg.org), reopen the session, then retry.',
            'Still images and PDFs work without ffmpeg: use omr_score on a screenshot page instead.',
          ],
        }
      }
      const audiveris = await resolveExecutable(enginePaths(config).audiveris, 'audiveris')
      const musescore = await resolveExecutable(enginePaths(config).musescore, 'MuseScore4')
      if (!audiveris || !musescore) throw new Error('Audiveris or MuseScore 4 missing. Run omr_doctor for a diagnosis.')

      const outRoot = args.outputDir ? path.resolve(String(args.outputDir)) : path.join(baseDir(ctx, config), stamp())
      const frameDir = path.join(outRoot, 'frames')
      await mkdir(frameDir, { recursive: true })
      const frames = Math.max(1, Math.min(30, Number(args.frames ?? 8)))
      const interval = Math.max(0.5, Number(args.intervalSec ?? 5))
      const start = Math.max(0, Number(args.startSec ?? 0))
      const fps = 1 / interval
      const ff = await run(ffmpeg, [
        '-y', '-ss', String(start), '-i', input,
        '-vf', `fps=${fps.toFixed(4)}`, '-frames:v', String(frames),
        path.join(frameDir, 'frame-%03d.png'),
      ], { timeout: 10 * 60_000 })
      const extracted = (await readdir(frameDir)).filter((n) => n.toLowerCase().endsWith('.png')).sort()
      if (!extracted.length) {
        return { ok: false, score: '', outputDir: outRoot, frames: 0, notes: [...notes, `ffmpeg produced no frames: ${(ff.stderr || ff.message).slice(-600)}`] }
      }
      notes.push(`Extracted ${extracted.length} frame(s) every ${interval}s from ${start}s.`)
      const pages = extracted.map((n) => path.join(frameDir, n))
      const result = await recognize({ audiveris, pages, workDir: outRoot, notes, tessdataDir: resolveTessdataDir(config) })
      if (!result.mxl) {
        return { ok: false, score: '', outputDir: outRoot, frames: extracted.length, notes: [...notes, 'Audiveris produced no MusicXML; frames may be blurry, skewed or not score pages.'] }
      }
      const target = path.join(outRoot, `${path.basename(result.mxl, path.extname(result.mxl))}.mscz`)
      const mscz = await toMscz({ musescore, mxl: result.mxl, target, notes })
      if (mscz && args.openInMuseScore) await run(musescore, [mscz], { timeout: 60_000 })
      return { ok: Boolean(mscz), score: mscz ?? '', outputDir: outRoot, frames: extracted.length, notes }
    },
    presentCall: (args) => ({ card: 'generic', title: 'Transcribe video score', kind: 'other', rawInput: args }),
    isConcurrencySafe: false,
    timeoutMs: 45 * 60_000,
  })
}
