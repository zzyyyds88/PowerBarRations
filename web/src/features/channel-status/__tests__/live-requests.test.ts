/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { describe, expect, it } from 'vitest'

import type { PBRRequestLogListItem } from '@/features/usage-logs/pbr/pbr-logs-api'

import {
  cacheHitRate,
  groupRequests,
  keyGroupKey,
  LIVE_REQUEST_LIMIT,
  metricValue,
  requestAttribution,
  requestOutcome,
  resolveSelectedLog,
  routeNarrative,
  scopeQuery,
  sessionGroupKey,
  startOfLocalDaySeconds,
  storyLog,
  totalTokens,
} from '../lib/live-requests'

function makeLog(
  overrides: Partial<PBRRequestLogListItem> = {}
): PBRRequestLogListItem {
  return {
    id: 1,
    ts: '2026-12-02T05:00:00Z',
    lane: 'lane-a',
    request_model: 'm',
    route_source: 'explicit',
    channel: 'ch-a',
    channel_id: 1,
    upstream_model: 'm',
    key_name: 'k1',
    token_id: 1,
    user_id: 0,
    username: '',
    type: 2,
    ip: '127.0.0.1',
    inbound_format: 'openai',
    success: true,
    http_status: 200,
    error_kind: '',
    error_summary: '',
    prompt_tokens: 100,
    completion_tokens: 50,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 150,
    ttft_ms: 120,
    total_ms: 900,
    is_stream: true,
    attempts: [],
    total_attempts: 1,
    estimated_cost: 0.001,
    ...overrides,
  } as PBRRequestLogListItem
}

describe('startOfLocalDaySeconds', () => {
  it('returns local midnight as unix seconds', () => {
    const noon = new Date(2026, 11, 2, 12, 0, 0).getTime()
    const midnight = new Date(2026, 11, 2, 0, 0, 0).getTime()
    expect(startOfLocalDaySeconds(noon)).toBe(Math.floor(midnight / 1000))
  })
})

describe('scopeQuery', () => {
  it('keeps the live window at 10 requests', () => {
    expect(LIVE_REQUEST_LIMIT).toBe(10)
  })

  it('live scope has no since and uses the gateway limit', () => {
    expect(scopeQuery('live', Date.now())).toEqual({
      limit: LIVE_REQUEST_LIMIT,
    })
  })

  it('today scope carries the local day start', () => {
    const now = new Date(2026, 11, 2, 15, 30, 0).getTime()
    expect(scopeQuery('today', now)).toEqual({
      limit: LIVE_REQUEST_LIMIT,
      since: startOfLocalDaySeconds(now),
    })
  })
})

describe('grouping keys', () => {
  it('prefers session_key then session_id then empty', () => {
    expect(
      sessionGroupKey(makeLog({ session_key: 'sk', session_id: 'sid' }))
    ).toBe('sk')
    expect(
      sessionGroupKey(makeLog({ session_key: '', session_id: 'sid' }))
    ).toBe('sid')
    expect(sessionGroupKey(makeLog({ session_key: '', session_id: '' }))).toBe(
      ''
    )
  })

  it('key group falls back to empty string', () => {
    expect(keyGroupKey(makeLog({ key_name: 'k1' }))).toBe('k1')
    expect(keyGroupKey(makeLog({ key_name: '' }))).toBe('')
  })
})

describe('groupRequests', () => {
  const a = makeLog({ id: 1, session_key: 's1', key_name: 'k1' })
  const b = makeLog({ id: 2, session_key: 's2', key_name: 'k1' })
  const c = makeLog({ id: 3, session_key: 's1', key_name: '' })

  it('request grouping keeps one flat group in order', () => {
    const groups = groupRequests([a, b, c], 'request')
    expect(groups).toHaveLength(1)
    expect(groups[0].items.map((x) => x.id)).toEqual([1, 2, 3])
  })

  it('session grouping preserves first-seen group order', () => {
    const groups = groupRequests([a, b, c], 'session')
    expect(groups.map((g) => g.key)).toEqual(['s1', 's2'])
    expect(groups[0].items.map((x) => x.id)).toEqual([1, 3])
    expect(groups[0].count).toBe(2)
  })

  it('key grouping puts missing keys into the empty bucket, not dropped', () => {
    const groups = groupRequests([a, b, c], 'key')
    expect(groups.map((g) => g.key)).toEqual(['k1', ''])
    const total = groups.reduce((sum, g) => sum + g.count, 0)
    expect(total).toBe(3)
  })

  it('empty input yields no groups', () => {
    expect(groupRequests([], 'session')).toEqual([])
  })
})

describe('metrics', () => {
  it('cacheHitRate uses cache_read over read+prompt', () => {
    expect(
      cacheHitRate(makeLog({ cache_read_tokens: 300, prompt_tokens: 100 }))
    ).toBe(0.75)
  })

  it('cacheHitRate is null when denominator is zero', () => {
    expect(
      cacheHitRate(makeLog({ cache_read_tokens: 0, prompt_tokens: 0 }))
    ).toBeNull()
  })

  it('totalTokens sums prompt and completion', () => {
    expect(
      totalTokens(makeLog({ prompt_tokens: 10, completion_tokens: 5 }))
    ).toBe(15)
  })

  it('metricValue returns null for absent/zero values instead of 0', () => {
    const log = makeLog({ total_ms: 0, prompt_tokens: 0, completion_tokens: 0 })
    expect(metricValue(log, 'latency')).toBeNull()
    expect(metricValue(log, 'tokens')).toBeNull()
    expect(metricValue(makeLog({ total_ms: 900 }), 'latency')).toBe(900)
  })

  it('cost metric keeps zero cost as a real value', () => {
    expect(metricValue(makeLog({ estimated_cost: 0 }), 'cost')).toBe(0)
  })
})

describe('selection', () => {
  const items = [makeLog({ id: 5 }), makeLog({ id: 4 })]

  it('resolveSelectedLog finds by id and returns undefined when gone', () => {
    expect(resolveSelectedLog(items, 4)?.id).toBe(4)
    expect(resolveSelectedLog(items, 99)).toBeUndefined()
    expect(resolveSelectedLog(items, null)).toBeUndefined()
  })

  it('storyLog falls back to the newest when the pinned one is gone', () => {
    expect(storyLog(items, 99)?.id).toBe(5)
    expect(storyLog(items, 4)?.id).toBe(4)
    expect(storyLog([], 4)).toBeUndefined()
  })
})

describe('requestAttribution', () => {
  const failedThenOk = makeLog({
    id: 1,
    attempts: [
      { attempt_num: 1, member: 'a/m', status: 'failed', duration_ms: 10 },
      { attempt_num: 2, member: 'b/m', status: 'success', duration_ms: 20 },
    ],
  })

  it('marks the success attempt as answered and earlier failures as bypassed', () => {
    expect(requestAttribution(failedThenOk)).toEqual({
      answered: 'b/m',
      bypassed: ['a/m'],
    })
  })

  it('counts skipped attempts as bypassed too', () => {
    const log = makeLog({
      attempts: [
        { attempt_num: 1, member: 'a/m', status: 'cooldown', duration_ms: 0 },
        { attempt_num: 2, member: 'b/m', status: 'success', duration_ms: 20 },
      ],
    })
    expect(requestAttribution(log).bypassed).toEqual(['a/m'])
  })

  it('does not mark a member both answered and bypassed', () => {
    const log = makeLog({
      attempts: [
        { attempt_num: 1, member: 'a/m', status: 'failed', duration_ms: 10 },
        { attempt_num: 2, member: 'a/m', status: 'success', duration_ms: 20 },
      ],
    })
    expect(requestAttribution(log)).toEqual({ answered: 'a/m', bypassed: [] })
  })

  it('returns no attribution without an attempts chain', () => {
    expect(requestAttribution(undefined)).toEqual({ bypassed: [] })
    expect(requestAttribution(makeLog({ attempts: [] }))).toEqual({
      bypassed: [],
    })
  })
})

describe('routeNarrative', () => {
  it('summarises skips and failures before the answer', () => {
    const log = makeLog({
      attempts: [
        { attempt_num: 1, member: 'a/m', status: 'cooldown', duration_ms: 0 },
        { attempt_num: 2, member: 'b/m', status: 'failed', duration_ms: 10 },
        { attempt_num: 3, member: 'c/m', status: 'success', duration_ms: 20 },
      ],
    })
    expect(routeNarrative(log, 'failover')).toEqual({
      mode: 'failover',
      upstreamAttempts: 2,
      skipped: 1,
      failedBeforeSuccess: 1,
      answered: 'c/m',
    })
  })

  it('a failed request has no answered member', () => {
    const log = makeLog({
      success: false,
      attempts: [
        { attempt_num: 1, member: 'a/m', status: 'failed', duration_ms: 10 },
      ],
    })
    expect(routeNarrative(log, 'manual').answered).toBeUndefined()
    expect(routeNarrative(log, 'manual').upstreamAttempts).toBe(1)
  })

  it('empty chain yields zeroed narrative', () => {
    expect(routeNarrative(undefined, 'manual')).toEqual({
      mode: 'manual',
      upstreamAttempts: 0,
      skipped: 0,
      failedBeforeSuccess: 0,
      answered: undefined,
    })
  })
})

describe('requestOutcome', () => {
  it('clean success has no error_kind', () => {
    expect(requestOutcome(makeLog({ success: true, error_kind: '' }))).toBe(
      'success'
    )
  })

  it('success=true with error_kind is degraded, not clean success', () => {
    // api-spec §4.4 例外：流式提交后收到流内 error 帧，传输层 200 但上游报错。
    expect(
      requestOutcome(makeLog({ success: true, error_kind: 'upstream_reject' }))
    ).toBe('degraded')
  })

  it('success=false is failed regardless of error_kind', () => {
    expect(requestOutcome(makeLog({ success: false, error_kind: '' }))).toBe(
      'failed'
    )
    expect(
      requestOutcome(makeLog({ success: false, error_kind: 'timeout' }))
    ).toBe('failed')
  })
})
