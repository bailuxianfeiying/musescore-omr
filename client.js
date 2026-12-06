window.__ModuleLoader__.load({
  id: '@local/musescore-omr',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/plugins/musescore-omr/settings'

    // The host route answers JSON; anything else (404 from an older host build,
    // a proxy error page, an empty body) must not surface as a raw SyntaxError.
    const readReply = async (reply) => {
      const text = await reply.text()
      if (!text.trim()) throw new Error(`HTTP ${reply.status}: empty response (host route missing; restart DSH after installing)`)
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(`HTTP ${reply.status}: response is not JSON`)
      }
    }

    const STRINGS = {
      en: {
        title: 'MuseScore OMR',
        intro:
          'Paths and defaults for the omr_* tools. They live in settings.json, so the settings page and the omr_settings tool always agree. Empty paths fall back to auto-detection.',
        labels: {
          audiverisPath: 'Audiveris executable',
          musescorePath: 'MuseScore executable',
          ffmpegPath: 'ffmpeg executable',
          tessdataDir: 'Tesseract data directory',
          outputDir: 'Output directory',
          openInMuseScore: 'Open MuseScore after transcription',
          keepMusicXml: 'Keep intermediate MusicXML',
          maxPixels: 'Image pixel limit',
          frameIntervalSec: 'Video frame interval (s)',
          maxFrames: 'Max frames per video',
        },
        hints: {
          audiverisPath: 'Empty auto-detects C:\\Program Files\\Audiveris\\Audiveris.exe.',
          musescorePath: 'Empty auto-detects C:\\Program Files\\MuseScore 4\\bin\\MuseScore4.exe.',
          ffmpegPath: 'Only needed for video. scripts/install-ffmpeg.mjs writes this for you.',
          tessdataDir: 'Empty uses the tessdata/ folder shipped with the plugin.',
          outputDir: 'Empty uses ~/Documents/omr-output.',
          maxPixels: 'Images above this are scaled down first; Audiveris stops at 20,000,000.',
          frameIntervalSec: 'Seconds between sampled frames.',
          maxFrames: 'Seconds of video sampled: interval × frames.',
        },
        empty: 'auto',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved.',
        reset: 'Restore defaults',
        wiping: 'Restoring…',
        reset_confirm: 'Delete settings.json and fall back to the built-in defaults?',
        load_failed: 'Could not read settings',
        save_failed: 'Could not save settings',
        file: 'File',
      },
      zh: {
        title: 'MuseScore 打谱',
        intro:
          'omr_* 工具使用的路径与默认值，统一存放在 settings.json，因此这个页面和 omr_settings 工具读写的是同一份配置。留空的路径会走自动探测。',
        labels: {
          audiverisPath: 'Audiveris 可执行文件',
          musescorePath: 'MuseScore 可执行文件',
          ffmpegPath: 'ffmpeg 可执行文件',
          tessdataDir: 'Tesseract 语言数据目录',
          outputDir: '产物目录',
          openInMuseScore: '识别后打开 MuseScore',
          keepMusicXml: '保留中间 MusicXML',
          maxPixels: '图片像素上限',
          frameIntervalSec: '视频抽帧间隔（秒）',
          maxFrames: '每个视频最多抽帧数',
        },
        hints: {
          audiverisPath: '留空则自动探测 C:\\Program Files\\Audiveris\\Audiveris.exe。',
          musescorePath: '留空则自动探测 C:\\Program Files\\MuseScore 4\\bin\\MuseScore4.exe。',
          ffmpegPath: '只有视频输入才需要；scripts/install-ffmpeg.mjs 会自动写入。',
          tessdataDir: '留空使用插件自带的 tessdata/ 目录。',
          outputDir: '留空使用 ~/Documents/omr-output。',
          maxPixels: '超过这个像素数会先等比缩放；Audiveris 上限为 2000 万。',
          frameIntervalSec: '每隔多少秒取一帧。',
          maxFrames: '抽帧覆盖的时长 = 间隔 × 帧数。',
        },
        empty: '自动',
        save: '保存',
        saving: '保存中…',
        saved: '已保存。',
        reset: '恢复默认',
        wiping: '恢复中…',
        reset_confirm: '删除 settings.json 并回退到内置默认值？',
        load_failed: '读取设置失败',
        save_failed: '保存设置失败',
        file: '文件',
      },
    }

    const styles = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
        padding: '20px 24px',
        maxWidth: 780,
        color: 'var(--dsw-alias-label-primary)',
      },
      title: { margin: 0, fontSize: 16, fontWeight: 600 },
      intro: { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
      field: {
        display: 'grid',
        gridTemplateColumns: 'minmax(180px, 220px) minmax(0, 1fr)',
        columnGap: 16,
        rowGap: 4,
        alignItems: 'center',
      },
      label: { fontSize: 13 },
      hint: { gridColumn: '2', fontSize: 12, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        outline: 'none',
      },
      actions: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      primary: {
        padding: '6px 14px',
        fontSize: 13,
        color: '#fff',
        background: 'var(--dsw-alias-brand-primary)',
        border: 'none',
        borderRadius: 6,
        cursor: 'pointer',
      },
      secondary: {
        padding: '6px 14px',
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 6,
        cursor: 'pointer',
      },
      meta: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, monospace' },
      good: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' },
      bad: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      divider: { height: 1, background: 'var(--dsw-alias-border-l1)' },
    }

    function detectLanguage(ctx) {
      try {
        const fromCtx = ctx?.locale?.getLocale?.()?.id
        if (typeof fromCtx === 'string' && fromCtx) return fromCtx.toLowerCase().startsWith('zh') ? 'zh' : 'en'
      } catch {
        /* fall through to the browser */
      }
      try {
        return String(navigator.language || 'en').toLowerCase().startsWith('zh') ? 'zh' : 'en'
      } catch {
        return 'en'
      }
    }

    function SettingsPage(props) {
      const t = STRINGS[detectLanguage(props?.ctx)]
      const [values, setValues] = React.useState(null)
      const [file, setFile] = React.useState('')
      const [meta, setMeta] = React.useState([])
      const [busy, setBusy] = React.useState(true)
      const [message, setMessage] = React.useState('')
      const [failure, setFailure] = React.useState('')

      const adopt = (body) => {
        setValues({ ...body.settings })
        setFile(body.path || '')
        if (Array.isArray(body.keys)) setMeta(body.keys)
      }

      const load = React.useCallback(async () => {
        setBusy(true)
        setFailure('')
        setMessage('')
        try {
          const reply = await fetch(API, { headers: { accept: 'application/json' } })
          const body = await readReply(reply)
          if (!body?.ok) throw new Error(body?.error || `${reply.status}`)
          adopt(body)
        } catch (error) {
          setFailure(`${t.load_failed}: ${String(error?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }, [t])

      React.useEffect(() => {
        void load()
      }, [load])

      const save = async () => {
        if (!values) return
        setBusy(true)
        setFailure('')
        setMessage('')
        try {
          const reply = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ patch: values }),
          })
          const body = await readReply(reply)
          if (!body?.ok) throw new Error(body?.error || `${reply.status}`)
          adopt(body)
          setMessage(t.saved)
        } catch (error) {
          setFailure(`${t.save_failed}: ${String(error?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }

      const reset = async () => {
        if (!window.confirm(t.reset_confirm)) return
        setBusy(true)
        setFailure('')
        setMessage('')
        try {
          const reply = await fetch(API, { method: 'DELETE' })
          const body = await readReply(reply)
          if (!body?.ok) throw new Error(body?.error || `${reply.status}`)
          adopt(body)
          setMessage(t.saved)
        } catch (error) {
          setFailure(`${t.save_failed}: ${String(error?.message ?? error)}`)
        } finally {
          setBusy(false)
        }
      }

      const update = (key, next) => setValues((current) => ({ ...current, [key]: next }))

      const fields = (meta.length ? meta : Object.keys(values || {}).map((key) => ({ key, type: typeof (values || {})[key] === 'boolean' ? 'boolean' : typeof (values || {})[key] === 'number' ? 'number' : 'text' }))).map((entry) => {
        const key = entry.key
        const value = values ? values[key] : ''
        const label = t.labels[key] || key
        const hint = t.hints[key]
        let control
        if (entry.type === 'boolean') {
          control = h('input', {
            type: 'checkbox',
            checked: Boolean(value),
            disabled: busy,
            onChange: (event) => update(key, event.target.checked),
          })
        } else if (entry.type === 'number') {
          control = h('input', {
            type: 'number',
            min: 0,
            value: value ?? 0,
            disabled: busy,
            style: styles.input,
            onChange: (event) => update(key, event.target.value === '' ? 0 : Number(event.target.value)),
          })
        } else {
          control = h('input', {
            type: 'text',
            value: value ?? '',
            placeholder: t.empty,
            spellCheck: false,
            disabled: busy,
            style: styles.input,
            onChange: (event) => update(key, event.target.value),
          })
        }
        return h(
          'div',
          { key, style: styles.field },
          h('label', { style: styles.label }, label),
          control,
          hint ? h('div', { style: styles.hint }, hint) : null,
        )
      })

      return h(
        'div',
        { style: styles.root },
        h('h2', { style: styles.title }, t.title),
        h('p', { style: styles.intro }, t.intro),
        h('div', { style: styles.divider }),
        busy && !values ? h('div', { style: styles.meta }, '…') : fields,
        h(
          'div',
          { style: styles.actions },
          h('button', { type: 'button', style: styles.primary, disabled: busy || !values, onClick: save }, busy ? t.saving : t.save),
          h('button', { type: 'button', style: styles.secondary, disabled: busy, onClick: reset }, busy ? t.wiping : t.reset),
          message ? h('span', { style: styles.good }, message) : null,
          failure ? h('span', { style: styles.bad }, failure) : null,
        ),
        file ? h('div', { style: styles.meta }, `${t.file}: ${file}`) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(
          () =>
            ctx.slots.inject('settings.section', () =>
              ctx.slots.register(
                {
                  name: 'settings.section',
                  id: 'musescore-omr',
                  order: 64,
                  label: () => 'MuseScore OMR',
                },
                SettingsPage,
              ),
            ),
          'musescore-omr settings section',
        )
      },
    }
  },
})
