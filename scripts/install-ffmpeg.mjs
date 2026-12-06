#!/usr/bin/env node
// Install a portable ffmpeg for the musescore-omr plugin.
//
//   node scripts/install-ffmpeg.mjs            # check, then download if missing
//   node scripts/install-ffmpeg.mjs --check    # only report what is installed
//   node scripts/install-ffmpeg.mjs --force    # reinstall even when found
//   node scripts/install-ffmpeg.mjs --url <zip> --dir <folder>
//
// The tool is unpacked into <DSH_HOME>/musescore-omr/ffmpeg and its path is
// written to <DSH_HOME>/musescore-omr/settings.json as ffmpegPath, which the
// plugin prefers over the system PATH. No administrator rights are needed.

import { execFile } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_URL = 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip'
const MIN_BYTES = 40 * 1024 * 1024

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const root = path.join(home, 'musescore-omr')
const settingsFile = path.join(root, 'settings.json')
const installDir = path.join(root, 'ffmpeg')

function parseArgs(argv) {
  const out = { check: false, force: false, url: DEFAULT_URL, dir: installDir }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') out.check = true
    else if (arg === '--force') out.force = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--url') out.url = argv[(i += 1)]
    else if (arg === '--dir') out.dir = path.resolve(argv[(i += 1)])
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return out
}

async function readSettings() {
  try {
    const parsed = JSON.parse(await readFile(settingsFile, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

async function saveFfmpegPath(file) {
  const settings = await readSettings()
  settings.ffmpegPath = file
  await mkdir(root, { recursive: true })
  await writeFile(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
}

async function onPath() {
  try {
    const { stdout } = await execFileAsync('where', ['ffmpeg'], { timeout: 15_000, windowsHide: true })
    const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean)
    return first && existsSync(first) ? first : null
  } catch {
    return null
  }
}

async function findIn(dir) {
  const found = []
  const walk = async (current) => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.toLowerCase() === 'ffmpeg.exe') found.push(full)
    }
  }
  if (existsSync(dir)) await walk(dir)
  return found.sort()[0] ?? null
}

async function download(url, target) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${url}`)
  const total = Number(res.headers.get('content-length') ?? 0)
  const part = `${target}.part`
  await rm(part, { force: true })
  let received = 0
  let last = 0
  const body = Readable.fromWeb(res.body)
  body.on('data', (chunk) => {
    received += chunk.length
    const now = Date.now()
    if (now - last > 2000) {
      last = now
      const mb = (received / 1048576).toFixed(1)
      process.stderr.write(`\r  downloaded ${mb} MiB${total ? ` / ${(total / 1048576).toFixed(1)} MiB` : ''}`)
    }
  })
  await pipeline(body, createWriteStream(part))
  process.stderr.write('\n')
  const size = (await stat(part)).size
  if (size < MIN_BYTES) throw new Error(`Downloaded file is only ${size} bytes; expected about 110 MiB`)
  if (total && size !== total) throw new Error(`Downloaded ${size} bytes but server announced ${total}`)
  await rm(target, { force: true })
  await (await import('node:fs/promises')).rename(part, target)
  return size
}

async function unzip(zip, dest) {
  await mkdir(dest, { recursive: true })
  const script = `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`
  await execFileAsync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    timeout: 15 * 60_000,
    windowsHide: true,
  })
}

async function version(file) {
  try {
    const { stdout, stderr } = await execFileAsync(file, ['-version'], { timeout: 30_000, windowsHide: true })
    return `${stdout}${stderr}`.split(/\r?\n/)[0].trim()
  } catch {
    return ''
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('Usage: node scripts/install-ffmpeg.mjs [--check] [--force] [--url <zip>] [--dir <folder>]')
    return
  }

  const settings = await readSettings()
  const known = [
    ...(settings.ffmpegPath ? [settings.ffmpegPath] : []),
    await findIn(args.dir),
    await onPath(),
  ].filter(Boolean)

  for (const candidate of known) {
    if (!args.force && existsSync(candidate)) {
      await saveFfmpegPath(candidate)
      console.log(JSON.stringify({ ok: true, installed: true, ffmpeg: candidate, version: await version(candidate), settings: settingsFile }))
      return
    }
  }

  if (args.check) {
    console.log(JSON.stringify({ ok: false, installed: false, ffmpeg: '', settings: settingsFile, hint: 'Run without --check to download a portable build.' }))
    process.exitCode = 1
    return
  }

  await mkdir(root, { recursive: true })
  const zip = path.join(root, 'download', 'ffmpeg-essentials.zip')
  await mkdir(path.dirname(zip), { recursive: true })
  process.stderr.write(`Downloading ${args.url}\n`)
  const bytes = await download(args.url, zip)
  process.stderr.write(`Unpacking into ${args.dir}\n`)
  await unzip(zip, args.dir)
  // The archive is ~119 MiB and the unpacked tree is ~330 MiB; keep only the
  // tree so a repeated install never leaves a second copy behind.
  await rm(zip, { force: true })
  await rm(path.dirname(zip), { recursive: true, force: true })
  const ffmpeg = await findIn(args.dir)
  if (!ffmpeg) throw new Error(`No ffmpeg.exe found under ${args.dir}`)
  await saveFfmpegPath(ffmpeg)
  console.log(JSON.stringify({ ok: true, installed: true, ffmpeg, version: await version(ffmpeg), bytes, settings: settingsFile }))
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message ?? err) }))
  process.exitCode = 1
})
