#!/usr/bin/env node
// 下载 Audiveris 需要的 Tesseract 语言数据到 ./tessdata。
// 必须是完整版 tessdata（含 legacy 引擎数据），tessdata_fast 会让 Audiveris
// 在 legacy 模式下初始化失败，谱面文字识别不出来。
import { createWriteStream } from 'node:fs'
import { mkdir, rename, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG = path.resolve(HERE, '..')
const BASE = 'https://github.com/tesseract-ocr/tessdata/raw/main'
const MIRROR = 'https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata@main'
const MIN_BYTES = 1_000_000

const USAGE = `用法: node scripts/fetch-tessdata.mjs [选项]

  --langs <list>   逗号分隔的语言，默认 eng,chi_sim
  --dir <path>     目标目录，默认 <包目录>/tessdata
  --mirror         改用 jsDelivr 镜像（GitHub 直连失败时）
  --force          已存在也重新下载
  --help           显示本帮助`

function parseArgs(argv) {
  const opts = { langs: ['eng', 'chi_sim'], dir: path.join(PKG, 'tessdata'), force: false, mirror: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') {
      console.log(USAGE)
      process.exit(0)
    } else if (a === '--langs') {
      opts.langs = String(argv[++i] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (opts.langs.length === 0) throw new Error('--langs 不能为空')
    } else if (a === '--dir') {
      opts.dir = path.resolve(argv[++i] ?? '')
    } else if (a === '--force') {
      opts.force = true
    } else if (a === '--mirror') {
      opts.mirror = true
    } else {
      throw new Error(`未知参数: ${a}`)
    }
  }
  return opts
}

function sizeOf(file) {
  return stat(file).then((s) => (s.isFile() ? s.size : 0)).catch(() => 0)
}

function human(n) {
  return `${(n / 1024 / 1024).toFixed(1)} MiB`
}

async function download(url, target) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} — ${url}`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  const tmp = `${target}.part`
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp))
  const written = await sizeOf(tmp)
  if (declared && written !== declared) {
    throw new Error(`长度不符: 收到 ${written} 字节，声明 ${declared}`)
  }
  if (written < MIN_BYTES) {
    throw new Error(`下载内容过小 (${written} 字节)，可能不是 traineddata`)
  }
  return { tmp, written }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const base = opts.mirror ? MIRROR : BASE
  await mkdir(opts.dir, { recursive: true })
  console.log(`语言数据目录: ${opts.dir}`)
  if (opts.mirror) console.log(`下载源: ${MIRROR}（镜像）`)

  for (const lang of opts.langs) {
    const target = path.join(opts.dir, `${lang}.traineddata`)
    const existing = await sizeOf(target)
    if (existing >= MIN_BYTES && !opts.force) {
      console.log(`= ${lang}: 已存在 (${human(existing)})，跳过`)
      continue
    }
    const url = `${base}/${lang}.traineddata`
    process.stdout.write(`↓ ${lang}: 下载中 … `)
    try {
      const { tmp, written } = await download(url, target)
      await rename(tmp, target)
      console.log(`完成 (${human(written)})`)
    } catch (err) {
      console.log('失败')
      throw new Error(`${lang}: ${err.message}\n  可重试加 --mirror，或手动把 ${lang}.traineddata 放进 ${opts.dir}`)
    }
  }
  console.log('完成。omr_doctor 的 "OCR text" 一行应列出: ' + opts.langs.join(', '))
}

main().catch((err) => {
  console.error(`\n错误: ${err.message}`)
  process.exit(1)
})
