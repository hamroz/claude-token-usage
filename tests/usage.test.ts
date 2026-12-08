import { expect, test } from 'claude-code/testing'

import { UsageIndex, berlinOffset, dayKey, fmt, modelName, projectName, snapshotOf, toCsv, toMarkdown } from '../hooks/register'

const enc = new TextEncoder()
const line = (o: object) => JSON.stringify(o) + '\n'
const msg = (id: string, rid: string, ts: string, model: string, u: number[]) => ({
  type: 'assistant',
  timestamp: ts,
  requestId: rid,
  message: {
    id,
    model,
    usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] },
  },
})

test('parses, de-duplicates, skips malformed lines and groups by Berlin day', async () => {
  const ix = new UsageIndex()
  ix.files.set('a', { offset: 0, pending: null })
  const now = Date.parse('2026-12-08T16:00:00Z')
  const text =
    line(msg('m1', 'r1', '2026-12-07T22:30:00Z', 'claude-opus-5-5', [1, 2, 3, 4])) + // Berlin 23:30 Dec 7
    line(msg('m1', 'r1', '2026-12-07T22:30:00Z', 'claude-opus-5-5', [1, 2, 3, 4])) + // streamed duplicate
    '{"message":{"usage": broken\n' +
    line(msg('m2', 'r2', '2026-12-07T23:30:00Z', 'claude-sonnet-4-5-20250929', [10, 20, 30, 40])) + // Berlin 00:30 Dec 8
    line({ type: 'user', message: { content: 'hi' } })
  const bytes = enc.encode(text)
  // split mid-line to prove the tail is carried over
  ix.feed('a', bytes.subarray(0, 50), 'proj', 0)
  ix.feed('a', bytes.subarray(50), 'proj', 0)
  expect([...ix.hours.values()].reduce((a, r) => a + r[7], 0)).toBe(2)
  expect(ix.malformed).toBe(1)
  const snap = snapshotOf(ix, now, false)
  const days = snap.ranges['7d'].buckets
  expect(days.length).toBe(7)
  expect(days[5]!.key).toBe('2026-12-07')
  expect(days[5]!.c).toEqual([1, 2, 3, 4])
  expect(days[6]!.c).toEqual([10, 20, 30, 40])
  expect(snap.ranges['7d'].models.map(m => m.label)).toEqual(['Sonnet 4.5', 'Opus 5.5'])
  expect(toCsv(snap.ranges['7d'])).toContain('2026-12-08,10,20,30,40,100,60')
  expect(toMarkdown(snap.ranges['7d'], { range: '7d', includeCacheRead: false }, now)).toContain('| **Total** |')
})

test('helpers', async () => {
  expect(berlinOffset(Date.parse('2026-07-01T00:00:00Z'))).toBe(7_200_000)
  expect(berlinOffset(Date.parse('2026-12-01T00:00:00Z'))).toBe(3_600_000)
  expect(dayKey(Date.parse('2026-03-29T00:59:00Z'))).toBe('2026-03-29')
  expect(fmt(12_400_000)).toBe('12.4M')
  expect(fmt(950)).toBe('950')
  expect(modelName('claude-3-5-haiku-20241022')).toBe('Haiku 3.5')
  expect(modelName('claude-opus-4-20250514')).toBe('Opus 4')
  expect(projectName('-Users-me-work-app--claude-worktrees-x-1', '-Users-me-')).toBe('work-app')
  expect(projectName('-Users-me', '-Users-me-')).toBe('~')
})

test('the saved index comes back the same, and still de-duplicates', async () => {
  const ix = new UsageIndex()
  ix.files.set('a', { offset: 0, pending: null })
  const now = Date.parse('2026-12-08T16:00:00Z')
  const first = line(msg('m1', 'r1', '2026-12-08T10:00:00Z', 'claude-opus-5-5', [1, 2, 3, 4]))
  const tail = '{"partial":'
  const bytes = enc.encode(first + tail)
  ix.files.get('a')!.offset = bytes.length
  ix.feed('a', bytes, 'proj', 0)
  const saved = JSON.parse(JSON.stringify(ix.save()))
  expect(saved.files.a).toBe(enc.encode(first).length) // the unfinished line is read again later
  const back = UsageIndex.load(saved)
  back.files.set('b', { offset: 0, pending: null })
  back.feed('b', enc.encode(first), 'other', 0) // the same response copied into another file
  expect(snapshotOf(back, now, false).ranges['24h'].total).toEqual([1, 2, 3, 4])
  expect(UsageIndex.load({ junk: true }).hours.size).toBe(0)
})
