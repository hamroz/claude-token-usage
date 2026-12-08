import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type {
  Counts,
  RangeId,
  RangeSummary,
  ScanStatus,
  UsageRow,
  UsageSnapshot,
  UsageView,
} from '../types'

// ───────────────────────── state ─────────────────────────

const PANE = 'token-usage'
const REFRESH_MS = 60_000
const KEEP_DAYS = 31
const CHUNK = 4 * 1024 * 1024
const MAX_LINE = 64 * 1024 * 1024

const viewAtom = atom(
  { plugin: 'token-usage', key: 'view' } as const,
  { range: '7d', includeCacheRead: true },
  { shape: 'view-1' },
)
const snapshotAtom = atom({ plugin: 'token-usage', key: 'snapshot' } as const, null, {
  shape: 'snapshot-1',
})
const scanAtom = atom(
  { plugin: 'token-usage', key: 'scan' } as const,
  { isScanning: false, bytesDone: 0, bytesTotal: 0, lastUpdated: 0 },
  { shape: 'scan-1' },
)

// ───────────────────────── time (Europe/Berlin) ─────────────────────────

const HOUR = 3_600_000
const DAY = 86_400_000

/** 01:00 UTC on the last Sunday of a month: when EU clocks change. */
function lastSunday(year: number, month: number): number {
  const d = new Date(Date.UTC(year, month + 1, 0, 1))
  return d.getTime() - d.getUTCDay() * DAY
}

export function berlinOffset(ms: number): number {
  const y = new Date(ms).getUTCFullYear()
  return ms >= lastSunday(y, 2) && ms < lastSunday(y, 9) ? 2 * HOUR : HOUR
}

function berlin(ms: number): Date {
  return new Date(ms + berlinOffset(ms))
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function ymd(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

export function dayKey(ms: number): string {
  return ymd(berlin(ms))
}

function stamp(ms: number): string {
  const d = berlin(ms)
  return `${ymd(d)} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

function clock(ms: number): string {
  const d = berlin(ms)
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

// ───────────────────────── names ─────────────────────────

export function modelName(raw: string | undefined): string {
  if (!raw) return 'Unknown'
  if (raw === '<synthetic>') return 'Synthetic'
  const m = raw
    .replace(/\[.*\]$/, '')
    .replace(/@.*$/, '')
    .replace(/^.*\//, '')
    .replace(/^(us|eu|apac|global)\.anthropic\./, '')
    .replace(/^anthropic\./, '')
    .replace(/-v\d+(:\d+)?$/, '')
    .replace(/-\d{8}$/, '')
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  let x = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(m)
  if (x) return `${cap(x[1]!)} ${x[2]}${x[3] ? '.' + x[3] : ''}`
  x = /^claude-(\d+)(?:-(\d{1,2}))?-([a-z]+)$/.exec(m)
  if (x) return `${cap(x[3]!)} ${x[1]}${x[2] ? '.' + x[2] : ''}`
  return m
}

export function projectName(folder: string, homePrefix: string): string {
  let p = folder.replace(/--claude-worktrees-.*$/, '')
  if (homePrefix && p === homePrefix.replace(/-$/, '')) return '~'
  if (homePrefix && p.startsWith(homePrefix)) p = p.slice(homePrefix.length)
  return p.replace(/^-+/, '') || folder
}

// ───────────────────────── numbers ─────────────────────────

export function fmt(n: number): string {
  const a = Math.abs(n)
  const unit = (v: number, s: string) => (v >= 100 ? v.toFixed(0) : v.toFixed(1)).replace(/\.0$/, '') + s
  if (a < 1000) return String(Math.round(n))
  if (a < 1e6) return unit(n / 1e3, 'K')
  if (a < 1e9) return unit(n / 1e6, 'M')
  return unit(n / 1e9, 'B')
}

const groupDigits = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

export function totalOf(c: Counts, includeCacheRead: boolean): number {
  return c[0] + c[1] + c[2] + (includeCacheRead ? c[3] : 0)
}

const zero = (): Counts => [0, 0, 0, 0]
function add(into: Counts, c: Counts) {
  into[0] += c[0]
  into[1] += c[1]
  into[2] += c[2]
  into[3] += c[3]
}

// ───────────────────────── the incremental index ─────────────────────────

/** One hour of one model in one project: [hour start, model, project, input, output, cache write, cache read, responses]. */
type HourRow = [number, string, string, number, number, number, number, number]

/** What sessions share through $.store, so a new session reads only lines added since. */
type SavedIndex = {
  v: 1
  files: Record<string, number>
  hours: HourRow[]
  keys: Record<string, string>
  malformed: number
}

/** A 40-bit hash of a message id + request id: small to keep, collisions negligible. */
function hash40(s: string): number {
  let a = 0x811c9dc5
  let b = 0x9747b28c
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x5bd1e995)
    b ^= b >>> 15
  }
  return (a >>> 0) * 256 + (b & 255)
}
type FileState = { offset: number; pending: Uint8Array | null }
type FoundFile = { path: string; size: number; mtimeMs: number; project: string }

const decoder = new TextDecoder()

function fromBase64(b64: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64
  if (native) return native(b64)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function concat(a: Uint8Array | null, b: Uint8Array): Uint8Array {
  if (!a || a.length === 0) return b
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

type Num = unknown
const num = (v: Num) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export class UsageIndex {
  files = new Map<string, FileState>()
  /** message key hash -> day number it was seen on (ts / DAY) */
  seen = new Map<number, number>()
  hours = new Map<string, HourRow>()
  malformed = 0
  fileCount = 0
  hasLogs = false

  /** Parses one JSONL line. Lines without usage are ignored; broken ones are counted. */
  line(text: string, project: string, cutoff: number): void {
    if (text.indexOf('"usage"') < 0) return
    let o: {
      timestamp?: unknown
      requestId?: unknown
      message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> }
    }
    try {
      o = JSON.parse(text)
    } catch {
      this.malformed++
      return
    }
    const u = o?.message?.usage
    if (!u || typeof u.input_tokens !== 'number' || typeof u.output_tokens !== 'number') return
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
    if (!Number.isFinite(ts)) return
    const id = o.message?.id
    const rid = o.requestId
    if (typeof id === 'string' && typeof rid === 'string') {
      const h = hash40(`${id}:${rid}`)
      if (this.seen.has(h)) return
      this.seen.set(h, Math.floor(ts / DAY))
    }
    if (ts < cutoff) return
    const hour = Math.floor(ts / HOUR) * HOUR
    const model = modelName(typeof o.message?.model === 'string' ? o.message.model : undefined)
    const k = `${hour}|${model}|${project}`
    let r = this.hours.get(k)
    if (!r) this.hours.set(k, (r = [hour, model, project, 0, 0, 0, 0, 0]))
    r[3] += num(u.input_tokens)
    r[4] += num(u.output_tokens)
    r[5] += num(u.cache_creation_input_tokens)
    r[6] += num(u.cache_read_input_tokens)
    r[7] += 1
  }

  /** Feeds a chunk of a file's bytes; complete lines are parsed, the tail kept. */
  feed(path: string, bytes: Uint8Array, project: string, cutoff: number): void {
    const st = this.files.get(path)!
    const all = concat(st.pending, bytes)
    const nl = all.lastIndexOf(10)
    if (nl < 0) {
      st.pending = all.length > MAX_LINE ? null : all
      return
    }
    const text = decoder.decode(all.subarray(0, nl))
    st.pending = nl + 1 < all.length ? all.slice(nl + 1) : null
    let start = 0
    while (start <= text.length) {
      let end = text.indexOf('\n', start)
      if (end < 0) end = text.length
      if (end > start) this.line(text.slice(start, end), project, cutoff)
      start = end + 1
    }
  }

  /** Drops what is older than the window; true when anything went. */
  prune(cutoff: number): boolean {
    let changed = false
    for (const [k, r] of this.hours)
      if (r[0] < cutoff - HOUR) {
        this.hours.delete(k)
        changed = true
      }
    const oldest = Math.floor(cutoff / DAY) - 1
    for (const [h, d] of this.seen)
      if (d < oldest) {
        this.seen.delete(h)
        changed = true
      }
    return changed
  }

  save(): SavedIndex {
    const files: Record<string, number> = {}
    for (const [path, st] of this.files) files[path] = st.offset - (st.pending?.length ?? 0)
    const byDay = new Map<number, string[]>()
    for (const [h, d] of this.seen) {
      let list = byDay.get(d)
      if (!list) byDay.set(d, (list = []))
      list.push(h.toString(36))
    }
    const keys: Record<string, string> = {}
    for (const [d, list] of byDay) keys[String(d)] = list.join(',')
    return { v: 1, files, hours: [...this.hours.values()], keys, malformed: this.malformed }
  }

  /** Rebuilds an index from what a session saved; a broken value gives an empty one. */
  static load(value: unknown): UsageIndex {
    const ix = new UsageIndex()
    const s = value as Partial<SavedIndex> | undefined
    if (!s || s.v !== 1 || typeof s.files !== 'object' || !Array.isArray(s.hours) || typeof s.keys !== 'object')
      return ix
    for (const [path, offset] of Object.entries(s.files ?? {}))
      if (typeof offset === 'number' && offset >= 0) ix.files.set(path, { offset, pending: null })
    for (const r of s.hours)
      if (Array.isArray(r) && r.length === 8 && typeof r[0] === 'number')
        ix.hours.set(`${r[0]}|${r[1]}|${r[2]}`, [...r] as HourRow)
    for (const [d, list] of Object.entries(s.keys ?? {})) {
      const day = Number(d)
      if (typeof list !== 'string' || !Number.isFinite(day)) continue
      for (const k of list.split(',')) if (k) ix.seen.set(parseInt(k, 36), day)
    }
    ix.malformed = typeof s.malformed === 'number' ? s.malformed : 0
    return ix
  }
}

// ───────────────────────── summaries ─────────────────────────

function rank(map: Map<string, Counts>): UsageRow[] {
  return [...map.entries()]
    .map(([label, c]) => ({ key: label, label, c }))
    .filter(r => totalOf(r.c, true) > 0)
    .sort((a, b) => totalOf(b.c, true) - totalOf(a.c, true))
}

function summarize(rows: HourRow[], now: number, range: RangeId): RangeSummary {
  const buckets: UsageRow[] = []
  const index = new Map<string, UsageRow>()
  let from: number
  let keyOf: (ts: number) => string
  if (range === '24h') {
    const top = Math.floor(now / HOUR) * HOUR
    from = top - 23 * HOUR
    for (let t = from; t <= top; t += HOUR) {
      const d = berlin(t)
      const row: UsageRow = {
        key: `${ymd(d)} ${pad2(d.getUTCHours())}:00`,
        label: `${pad2(d.getUTCHours())}:00`,
        sub: ymd(d),
        c: zero(),
      }
      buckets.push(row)
      index.set(row.key, row)
    }
    keyOf = ts => {
      const d = berlin(Math.floor(ts / HOUR) * HOUR)
      return `${ymd(d)} ${pad2(d.getUTCHours())}:00`
    }
  } else {
    const n = range === '7d' ? 7 : 30
    const today = berlin(now)
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i))
      const row: UsageRow = {
        key: ymd(d),
        label: ymd(d),
        sub: WEEKDAYS[d.getUTCDay()],
        c: zero(),
      }
      buckets.push(row)
      index.set(row.key, row)
    }
    // earliest instant that can fall on the first day, with slack for the offset
    from = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - (n - 1)) - 3 * HOUR
    keyOf = dayKey
  }
  const models = new Map<string, Counts>()
  const projects = new Map<string, Counts>()
  const total = zero()
  let messages = 0
  for (const r of rows) {
    const ts = r[0]
    if (ts < from || ts > now + HOUR) continue
    const b = index.get(keyOf(ts))
    if (!b) continue
    const c: Counts = [r[3], r[4], r[5], r[6]]
    add(b.c, c)
    add(total, c)
    messages += r[7]
    let m = models.get(r[1])
    if (!m) models.set(r[1], (m = zero()))
    add(m, c)
    let p = projects.get(r[2])
    if (!p) projects.set(r[2], (p = zero()))
    add(p, c)
  }
  const title = range === '24h' ? 'last 24 hours' : range === '7d' ? 'last 7 days' : 'last 30 days'
  return {
    title,
    unit: range === '24h' ? 'hour' : 'day',
    buckets,
    models: rank(models),
    projects: rank(projects),
    total,
    messages,
  }
}

export function snapshotOf(ix: UsageIndex, now: number, isPartial: boolean): UsageSnapshot {
  const rows = [...ix.hours.values()]
  return {
    generatedAt: now,
    ranges: {
      '24h': summarize(rows, now, '24h'),
      '7d': summarize(rows, now, '7d'),
      '30d': summarize(rows, now, '30d'),
    },
    files: ix.fileCount,
    malformed: ix.malformed,
    hasLogs: ix.hasLogs,
    isPartial,
  }
}

// ───────────────────────── exports ─────────────────────────

export function toMarkdown(s: RangeSummary, v: UsageView, at: number): string {
  const tot = (c: Counts) => fmt(totalOf(c, v.includeCacheRead))
  const note = v.includeCacheRead ? '' : ' · cache reads excluded from totals'
  const first = s.unit === 'hour' ? 'Hour' : 'Date'
  const lines = [
    `**Claude Code token usage — ${s.title}** (Europe/Berlin, as of ${stamp(at)}${note})`,
    '',
    `| ${first} | Input | Output | Cache write | Cache read | Total |`,
    '|---|--:|--:|--:|--:|--:|',
    ...s.buckets.map(
      b =>
        `| ${s.unit === 'hour' ? `${b.sub} ${b.label}` : `${b.label} (${b.sub})`} | ${fmt(b.c[0])} | ${fmt(b.c[1])} | ${fmt(b.c[2])} | ${fmt(b.c[3])} | ${tot(b.c)} |`,
    ),
    `| **Total** | **${fmt(s.total[0])}** | **${fmt(s.total[1])}** | **${fmt(s.total[2])}** | **${fmt(s.total[3])}** | **${tot(s.total)}** |`,
    '',
    '| Model | Total | Share |',
    '|---|--:|--:|',
    ...shareRows(s.models, v),
    '',
    '| Project | Total | Share |',
    '|---|--:|--:|',
    ...shareRows(s.projects, v),
  ]
  return lines.join('\n') + '\n'
}

function shareRows(rows: UsageRow[], v: UsageView): string[] {
  const all = rows.reduce((a, r) => a + totalOf(r.c, v.includeCacheRead), 0) || 1
  return rows.map(r => {
    const t = totalOf(r.c, v.includeCacheRead)
    return `| ${r.label} | ${fmt(t)} | ${((t / all) * 100).toFixed(1)}% |`
  })
}

export function toCsv(s: RangeSummary): string {
  const head = `${s.unit === 'hour' ? 'hour' : 'date'},input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,total_tokens,total_excl_cache_read`
  const row = (label: string, c: Counts) =>
    `${label},${c[0]},${c[1]},${c[2]},${c[3]},${totalOf(c, true)},${totalOf(c, false)}`
  return [
    head,
    ...s.buckets.map(b => row(s.unit === 'hour' ? `${b.sub} ${b.label}` : b.label, b.c)),
    row('total', s.total),
  ].join('\n') + '\n'
}

// ───────────────────────── the refresh loop ─────────────────────────

const STORE_KEY = 'index-v1'
const STORE_MAX = 3_600_000 // the store holds 4 MiB in all

/** Set at session.start: starts a refresh, or queues one behind the running one. */
let kick: () => void = () => {}
/** Set at session.start: starts a refresh unless one is running. */
let kickIfIdle: () => void = () => {}
/** Whether the panel is open in this session: the minute timer only reads logs while it is. */
let isPaneOpen = false
let home = ''

// ───────────────────────── drawing ─────────────────────────

const COLORS = ['#4C8DF6', '#F59E0B', '#A855F7', '#14B8A6'] as const
const KINDS = ['Input', 'Output', 'Cache write', 'Cache read'] as const

function chartSvg(s: RangeSummary, v: UsageView): string {
  const W = 640
  const H = 240
  const L = 48
  const R = 8
  const T = 10
  const B = 34
  const n = s.buckets.length
  const kinds = v.includeCacheRead ? 4 : 3
  const totals = s.buckets.map(b => totalOf(b.c, v.includeCacheRead))
  const max = Math.max(1, ...totals)
  // a "nice" axis maximum
  const p = Math.pow(10, Math.floor(Math.log10(max)))
  const step = [1, 2, 2.5, 5, 10].map(m => m * p).find(st => max / st <= 5) ?? p * 10
  const top = Math.ceil(max / step) * step
  const ph = H - T - B
  const pw = W - L - R
  const slot = pw / n
  const bw = Math.max(2, slot * (n > 12 ? 0.7 : 0.6))
  const y = (val: number) => T + ph - (val / top) * ph
  const parts: string[] = []
  for (let g = 0; g <= top + 1e-9; g += step) {
    const yy = y(g).toFixed(1)
    parts.push(
      `<line x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}" stroke="#8884" stroke-width="1"/>`,
      `<text x="${L - 6}" y="${(+yy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#8a8a8a">${fmt(g)}</text>`,
    )
  }
  const every = n <= 8 ? 1 : n <= 24 ? 3 : 5
  s.buckets.forEach((b, i) => {
    const x = L + i * slot + (slot - bw) / 2
    let acc = 0
    for (let k = 0; k < kinds; k++) {
      const val = b.c[k]!
      if (val <= 0) continue
      const y0 = y(acc)
      const y1 = y(acc + val)
      acc += val
      parts.push(
        `<rect x="${x.toFixed(1)}" y="${y1.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, y0 - y1).toFixed(1)}" fill="${COLORS[k]}"><title>${KINDS[k]}: ${groupDigits(val)}</title></rect>`,
      )
    }
    const isLast = i === n - 1
    if ((n - 1 - i) % every === 0 || isLast) {
      const cx = (x + bw / 2).toFixed(1)
      const top1 = s.unit === 'hour' ? b.label : (b.sub ?? '')
      const top2 = s.unit === 'hour' ? '' : b.label.slice(5).replace('-', '/')
      parts.push(
        `<text x="${cx}" y="${H - B + 15}" text-anchor="middle" font-size="11" fill="#8a8a8a"${isLast ? ' font-weight="600"' : ''}>${top1}</text>`,
      )
      if (top2)
        parts.push(`<text x="${cx}" y="${H - B + 28}" text-anchor="middle" font-size="10" fill="#8a8a8a">${top2}</text>`)
    }
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="-apple-system, system-ui, sans-serif">${parts.join('')}</svg>`
}

/** Text bars for the terminal, which has no Svg. */
function textBars(s: RangeSummary, v: UsageView, width: number): string[] {
  const totals = s.buckets.map(b => totalOf(b.c, v.includeCacheRead))
  const max = Math.max(1, ...totals)
  const room = Math.max(10, width - 20)
  const glyphs = ['█', '▓', '▒', '░']
  return s.buckets.map(b => {
    let bar = ''
    for (let k = 0; k < (v.includeCacheRead ? 4 : 3); k++) bar += glyphs[k]!.repeat(Math.round((b.c[k]! / max) * room))
    const label = s.unit === 'hour' ? b.label : `${b.sub} ${b.label.slice(5)}`
    return `${label.padEnd(9)} ${bar} ${fmt(totalOf(b.c, v.includeCacheRead))}`
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    let ix = new UsageIndex()
    /** The store version `ix` was loaded from or saved as; -1 forces a reload. */
    let heldVersion = -1
    let running = false
    let again = false

    /** Shares the index with other sessions; false when another session saved first. */
    const save = async (): Promise<boolean> => {
      try {
        const data = ix.save()
        if (JSON.stringify(data).length > STORE_MAX) return true // too big to share: this session keeps it
        const res = (await $.store.set(STORE_KEY, data, { ifVersion: heldVersion < 0 ? 0 : heldVersion })) as {
          isSet: boolean
          version: number
        }
        if (res.isSet) {
          heldVersion = res.version
          return true
        }
        heldVersion = -1
        return false
      } catch {
        return true // the store is busy: try again next refresh
      }
    }

    const scanOnce = async () => {
      const now = await $.clock.now()
      const cutoff = now - KEEP_DAYS * DAY
      try {
        if (!home) home = (await $.env.get('HOME')) ?? ''
        const root = `${home}/.claude/projects`
        const homePrefix = home.replace(/[^A-Za-z0-9]/g, '-') + '-'

        // pick up what this or another session already read
        try {
          const held = (await $.store.get(STORE_KEY, { isVersioned: true })) as { value: unknown; version: number }
          if (held.version !== heldVersion) {
            ix = UsageIndex.load(held.value)
            heldVersion = held.version
          }
        } catch {
          // the store is busy: go on with what this session has
        }

        // find every *.jsonl under the projects folder
        let top: Awaited<ReturnType<typeof $.fs.list>> | null = null
        try {
          top = await $.fs.list(root)
        } catch {
          top = null
        }
        const found: FoundFile[] = []
        const dirs: { path: string; project: string; depth: number }[] = []
        for (const en of top ?? []) {
          if (!en.isLink && en.kind === 'dir')
            dirs.push({ path: `${root}/${en.name}`, project: projectName(en.name, homePrefix), depth: 1 })
        }
        while (dirs.length) {
          const d = dirs.pop()!
          let entries: Awaited<ReturnType<typeof $.fs.list>>
          try {
            entries = await $.fs.list(d.path)
          } catch {
            continue
          }
          for (const en of entries) {
            if (en.isLink) continue
            const p = `${d.path}/${en.name}`
            if (en.kind === 'dir' && d.depth < 6) dirs.push({ path: p, project: d.project, depth: d.depth + 1 })
            else if (en.kind === 'file' && en.name.endsWith('.jsonl'))
              found.push({ path: p, size: en.size, mtimeMs: en.mtimeMs, project: d.project })
          }
        }
        ix.hasLogs = found.length > 0
        ix.fileCount = found.length

        // what is new since the last pass
        const todo: FoundFile[] = []
        let bytesTotal = 0
        for (const f of found) {
          let st = ix.files.get(f.path)
          if (!st) {
            if (f.mtimeMs < cutoff) continue
            st = { offset: 0, pending: null }
            ix.files.set(f.path, st)
          }
          if (f.size < st.offset) {
            st.offset = 0
            st.pending = null
          }
          if (f.size > st.offset) {
            todo.push(f)
            bytesTotal += f.size - st.offset
          }
        }
        todo.sort((a, b) => b.mtimeMs - a.mtimeMs)
        const isBig = bytesTotal > 64 * 1024 * 1024
        if (isBig) await update($, scanAtom, s => ({ ...s, isScanning: true, bytesDone: 0, bytesTotal }))

        let bytesDone = 0
        let lastTick = now
        let lastSnap = now
        let lastSave = now
        for (const f of todo) {
          const st = ix.files.get(f.path)!
          while (st.offset < f.size) {
            const length = Math.min(CHUNK, f.size - st.offset)
            let bytes: Uint8Array
            try {
              const r = await $.fs.read(f.path, { as: 'bytes', offset: st.offset, length })
              bytes = fromBase64((r as { base64: string }).base64)
            } catch {
              break // vanished or unreadable: tried again next refresh
            }
            if (bytes.length === 0) break
            st.offset += bytes.length
            bytesDone += bytes.length
            ix.feed(f.path, bytes, f.project, cutoff)
          }
          if (isBig) {
            const t = await $.clock.now()
            if (t - lastTick > 400) {
              lastTick = t
              await update($, scanAtom, s => ({ ...s, bytesDone }))
            }
            if (t - lastSnap > 2500) {
              lastSnap = t
              await update($, snapshotAtom, () => snapshotOf(ix, t, true))
            }
            if (t - lastSave > 20_000) {
              lastSave = t
              if (!(await save())) {
                again = true // another session got further: carry on from theirs
                return
              }
            }
          }
        }
        const pruned = ix.prune(cutoff)
        if ((bytesDone > 0 || pruned || heldVersion <= 0) && !(await save())) again = true
        const done = await $.clock.now()
        await update($, snapshotAtom, () => snapshotOf(ix, done, false))
        await update($, scanAtom, () => ({ isScanning: false, bytesDone: bytesTotal, bytesTotal, lastUpdated: done }))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await update($, scanAtom, s => ({ ...s, isScanning: false, error: message }))
      }
    }

    kick = () => {
      if (running) {
        again = true
        return
      }
      running = true
      void (async () => {
        try {
          let passes = 0
          do {
            again = false
            await scanOnce()
          } while (again && ++passes < 4)
        } finally {
          running = false
        }
      })()
    }

    kickIfIdle = () => {
      if (!running) kick()
    }

    await $.command.register({
      name: 'token-usage',
      description: 'Open the Claude Code token usage panel (add "mini" for a small floating widget)',
      argumentHint: '[mini]',
    })
    // nothing is read until the panel is opened; then once a minute while it stays open
    $.clock.every(REFRESH_MS, () => {
      if (isPaneOpen) kick()
    })
    return next(e)
  })

  on('command.run', { command: 'token-usage' }, async ($, e) => {
    const isMini = /^(mini|widget|small)$/i.test(e.args.trim())
    kick()
    const opened = await $.ui.open(
      isMini ? { id: PANE, title: 'Token usage', placement: 'widget' } : { id: PANE, title: 'Token usage' },
    )
    isPaneOpen = opened.isPlaced
    return { text: isMini ? 'Token usage opened as a small widget.' : 'Token usage panel opened.' }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) isPaneOpen = false
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Progress } = $.ui.resolve(e)
    const surface = e.surface
    const view = await read($, viewAtom)
    const snap = await read($, snapshotAtom)
    const scan = await read($, scanAtom)
    const cols = e.props.bodyColumns ?? 60
    // drawn means open: the app may also bring back a panel left open earlier
    isPaneOpen = true
    if (!snap || Date.now() - snap.generatedAt > 2 * REFRESH_MS) kickIfIdle()

    if (!snap) {
      return (
        <Box flexDirection="column" gap={1} padding={1}>
          <Text weight="semibold">Reading Claude Code logs…</Text>
          {scan.bytesTotal > 0 ? (
            <Progress
              label="Session logs"
              value={scan.bytesDone}
              max={scan.bytesTotal}
              valueText={`${fmt(scan.bytesDone)}B of ${fmt(scan.bytesTotal)}B`}
            />
          ) : (
            <Progress label="Looking for session logs" />
          )}
          {scan.error ? <Text color="error">{scan.error}</Text> : null}
        </Box>
      )
    }

    if (!snap.hasLogs) {
      return (
        <Box flexDirection="column" gap={1} padding={1}>
          <Text weight="semibold">No Claude Code logs found</Text>
          <Text dimColor>Nothing to show yet: no session logs in ~/.claude/projects.</Text>
          <Text dimColor>Usage appears here after your first conversation.</Text>
          <Button key="refresh" label="Check again" onPress={() => kick()} />
        </Box>
      )
    }

    const s = snap.ranges[view.range]
    const total = totalOf(s.total, view.includeCacheRead)
    const shown = view.includeCacheRead ? 4 : 3

    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text dimColor>Claude Code tokens · {s.title}</Text>
          <Text size="title" weight="bold">
            {fmt(total)}
          </Text>
          <Text dimColor>
            {KINDS.slice(0, shown)
              .map((k, i) => `${k.toLowerCase()} ${fmt(s.total[i]!)}`)
              .join(' · ')}
          </Text>
        </Box>
      )
    }

    const setRange = (range: RangeId) => () => update($, viewAtom, v => ({ ...v, range }))
    const toggleCache = () => update($, viewAtom, v => ({ ...v, includeCacheRead: !v.includeCacheRead }))
    const copy = async () => {
      const v = await read($, viewAtom)
      const sn = await read($, snapshotAtom)
      if (!sn) return
      const res = await $.ui.copy({ text: toMarkdown(sn.ranges[v.range], v, sn.generatedAt), surface })
      $.ui.toast(res.isCopied ? 'Copied the summary as a Markdown table.' : `Could not copy (${res.reason}).`)
    }
    const exportCsv = async () => {
      const v = await read($, viewAtom)
      const sn = await read($, snapshotAtom)
      if (!sn) return
      const csv = toCsv(sn.ranges[v.range])
      const name = `claude-token-usage-${v.range}-${dayKey(sn.generatedAt)}.csv`
      const path = `${home}/Downloads/${name}`
      try {
        await $.fs.write(path, csv)
        $.ui.toast(`Saved ${path.replace(home, '~')}`)
      } catch {
        const res = await $.ui.copy({ text: csv, surface })
        $.ui.toast(res.isCopied ? 'Could not save the file, so the CSV was copied instead.' : 'Could not save or copy the CSV.')
      }
    }

    const colW = cols >= 64 ? 9 : 8
    const firstW = s.unit === 'hour' ? 6 : cols >= 64 ? 15 : 11
    const cell = (t: string) => t.padStart(colW)
    const header =
      (s.unit === 'hour' ? 'Hour' : 'Date').padEnd(firstW) +
      cell('Input') + cell('Output') + cell('C.write') + cell('C.read') + cell('Total')
    const rowText = (label: string, c: Counts) =>
      label.padEnd(firstW) + cell(fmt(c[0])) + cell(fmt(c[1])) + cell(fmt(c[2])) + cell(fmt(c[3])) + cell(fmt(totalOf(c, view.includeCacheRead)))
    const bucketLabel = (b: UsageRow) =>
      s.unit === 'hour' ? b.label : cols >= 64 ? `${b.sub} ${b.label}` : `${b.sub} ${b.label.slice(5)}`

    const share = (rows: UsageRow[], limit: number) => {
      const sorted = [...rows].sort((a, b) => totalOf(b.c, view.includeCacheRead) - totalOf(a.c, view.includeCacheRead))
      const all = sorted.reduce((a, r) => a + totalOf(r.c, view.includeCacheRead), 0) || 1
      const top = sorted.slice(0, limit)
      const rest = sorted.slice(limit)
      if (rest.length) {
        const c = zero()
        rest.forEach(r => add(c, r.c))
        top.push({ key: 'others', label: `${rest.length} others`, c })
      }
      const nameW = Math.max(8, Math.min(28, cols - 24))
      const barW = Math.max(4, Math.min(16, cols - nameW - 18))
      return top.map(r => {
        const t = totalOf(r.c, view.includeCacheRead)
        const pct = (t / all) * 100
        const name = r.label.length > nameW ? r.label.slice(0, nameW - 1) + '…' : r.label
        const bar = '█'.repeat(Math.round((pct / 100) * barW)).padEnd(barW, '·')
        return (
          <Text mono>
            {name.padEnd(nameW)} <Text color="claude">{bar}</Text> {fmt(t).padStart(7)} <Text dimColor>{pct.toFixed(0).padStart(3)}%</Text>
          </Text>
        )
      })
    }

    const Svg = e.surface === 'terminal' ? undefined : $.ui.resolve(e).Svg

    return (
      <Box flexDirection="column" paddingX={1} gap={1}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1}>
          <Box flexDirection="row" gap={1}>
            <Button key="r24" label="24h" variant={view.range === '24h' ? 'primary' : 'secondary'} onPress={setRange('24h')} />
            <Button key="r7" label="7 days" variant={view.range === '7d' ? 'primary' : 'secondary'} onPress={setRange('7d')} />
            <Button key="r30" label="30 days" variant={view.range === '30d' ? 'primary' : 'secondary'} onPress={setRange('30d')} />
          </Box>
          <Button
            key="cache"
            label={view.includeCacheRead ? '✓ Cache reads counted' : '✗ Cache reads left out'}
            onPress={toggleCache}
          />
        </Box>

        <Box flexDirection="column">
          <Text dimColor>Claude Code tokens · {s.title}</Text>
          <Text size="title" weight="bold">
            {fmt(total)}
          </Text>
          <Text dimColor>
            {groupDigits(total)} tokens · {groupDigits(s.messages)} responses
            {view.includeCacheRead ? '' : ' · without cache reads'}
          </Text>
        </Box>

        <Box flexDirection="row" flexWrap="wrap" columnGap={3} rowGap={0}>
          {KINDS.map((k, i) => (
            <Box flexDirection="column">
              <Text dimColor={i === 3 && !view.includeCacheRead}>
                <Text color={COLORS[i]}>■</Text> {k}
              </Text>
              <Text weight="semibold" dimColor={i === 3 && !view.includeCacheRead}>
                {fmt(s.total[i]!)}
                {i === 3 && !view.includeCacheRead ? ' (not counted)' : ''}
              </Text>
            </Box>
          ))}
        </Box>

        {Svg ? (
          <Svg
            source={chartSvg(s, view)}
            alt={`Stacked bar chart of tokens per ${s.unit}, ${s.title}`}
            isInteractive
          />
        ) : (
          <Box flexDirection="column" overflowX="scroll">
            {textBars(s, view, cols).map(line => (
              <Text mono>{line}</Text>
            ))}
            <Text dimColor>█ input ▓ output ▒ cache write{shown === 4 ? ' ░ cache read' : ''}</Text>
          </Box>
        )}

        <Box flexDirection="column" overflowX="scroll">
          <Text mono weight="semibold">
            {header}
          </Text>
          {[...s.buckets].reverse().map(b => (
            <Text mono dimColor={totalOf(b.c, true) === 0}>
              {rowText(bucketLabel(b), b.c)}
            </Text>
          ))}
          <Text mono weight="bold">
            {rowText('Total', s.total)}
          </Text>
        </Box>

        <Box flexDirection="column">
          <Text weight="semibold">By model</Text>
          {s.models.length ? share(s.models, 8) : <Text dimColor>No usage in this range.</Text>}
        </Box>

        <Box flexDirection="column">
          <Text weight="semibold">By project</Text>
          {s.projects.length ? share(s.projects, 10) : <Text dimColor>No usage in this range.</Text>}
        </Box>

        <Box flexDirection="row" gap={1} flexWrap="wrap">
          <Button key="copy" label="Copy as table" onPress={copy} />
          <Button key="csv" label="Export CSV" onPress={exportCsv} />
          <Button key="refresh" label="Refresh" onPress={() => kick()} />
        </Box>

        {scan.isScanning ? (
          <Progress
            label={snap.isPartial ? 'Reading older logs (numbers still growing)' : 'Reading new log lines'}
            value={scan.bytesDone}
            max={Math.max(1, scan.bytesTotal)}
            valueText={`${fmt(scan.bytesDone)}B of ${fmt(scan.bytesTotal)}B`}
          />
        ) : null}
        <Text dimColor>
          Updated {clock(snap.generatedAt)} (Europe/Berlin) · refreshes every minute · {groupDigits(snap.files)} log files
          {snap.malformed ? ` · ${snap.malformed} unreadable lines skipped` : ''}
        </Text>
        {scan.error ? <Text color="error">Last refresh failed: {scan.error}</Text> : null}
      </Box>
    )
  })
}
