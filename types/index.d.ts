/** input, output, cache write, cache read */
export type Counts = [number, number, number, number]

export type UsageRow = { key: string; label: string; sub?: string; c: Counts }

export type RangeId = '24h' | '7d' | '30d'

export type RangeSummary = {
  title: string
  unit: 'hour' | 'day'
  buckets: UsageRow[]
  models: UsageRow[]
  projects: UsageRow[]
  total: Counts
  messages: number
}

export type UsageSnapshot = {
  generatedAt: number
  ranges: { '24h': RangeSummary; '7d': RangeSummary; '30d': RangeSummary }
  files: number
  malformed: number
  hasLogs: boolean
  isPartial: boolean
}

export type UsageView = { range: RangeId; includeCacheRead: boolean }

export type ScanStatus = {
  isScanning: boolean
  bytesDone: number
  bytesTotal: number
  lastUpdated: number
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'token-usage': {
      view: Shaped<UsageView>
      snapshot: Shaped<UsageSnapshot | null>
      scan: Shaped<ScanStatus>
    }
  }
}
