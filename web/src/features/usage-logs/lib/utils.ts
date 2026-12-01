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
/**
 * Utility functions for usage logs feature
 */
import {
  LOG_TYPES,
  DISPLAYABLE_LOG_TYPES,
  TIMING_LOG_TYPES,
} from '../constants'
import { listPBRRequestLogsPaged } from '../pbr/pbr-logs-api'
import type { GetLogsResponse, FetchLogsConfig } from '../types'
import { mapPBRLogsResponse } from './pbr-mapper'

export { buildQueryParams } from './query-params'

// ============================================================================
// Type Checkers & Utilities
// ============================================================================

/**
 * Check if log type is displayable (has detailed info)
 */
export function isDisplayableLogType(type: number): boolean {
  return (DISPLAYABLE_LOG_TYPES as readonly number[]).includes(type)
}

/**
 * Check if log type shows timing info
 */
export function isTimingLogType(type: number): boolean {
  return (TIMING_LOG_TYPES as readonly number[]).includes(type)
}

/**
 * Get log type configuration by type number
 */
export function getLogTypeConfig(type: number) {
  return LOG_TYPES.find((t) => t.value === type) || LOG_TYPES[0]
}

/**
 * Check if log uses per-call billing
 */
export function isPerCallBilling(modelPrice?: number): boolean {
  return (modelPrice ?? 0) > 0
}

/**
 * Get default time range (today 00:00:00 to now + 1 hour)
 */
export function getDefaultTimeRange(): { start: Date; end: Date } {
  const now = new Date()
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const end = new Date(now.getTime() + 3600 * 1000) // +1 hour

  return { start, end }
}

/**
 * Convert milliseconds timestamp to seconds for API
 */
function timestampToSeconds(ms: number): number {
  return Math.floor(ms / 1000)
}

/**
 * Build time range parameters with default values
 * Shared logic for all log types
 */
function buildTimeRangeParams(
  searchParams: Record<string, unknown>,
  useMilliseconds: boolean
): { start_timestamp?: number; end_timestamp?: number } {
  const hasTimeParams = searchParams.startTime ?? searchParams.endTime
  const defaultTimeRange = !hasTimeParams ? getDefaultTimeRange() : null

  const convertTimestamp = (timestamp: number) =>
    useMilliseconds ? timestamp : timestampToSeconds(timestamp)

  const getTimestamp = (paramTime?: unknown, defaultTime?: Date) => {
    const time = (paramTime as number) || defaultTime?.getTime()
    return time ? convertTimestamp(time) : undefined
  }

  return {
    start_timestamp: getTimestamp(
      searchParams.startTime,
      defaultTimeRange?.start
    ),
    end_timestamp: getTimestamp(searchParams.endTime, defaultTimeRange?.end),
  }
}

// ============================================================================
// Data Fetching
// ============================================================================

/**
 * Fetch logs based on category type
 */
export async function fetchLogsByCategory(
  config: FetchLogsConfig
): Promise<GetLogsResponse> {
  const { logCategory, page, pageSize, searchParams } = config

  // PBR 统一日志表（ui-spec §6.6）：经 mapPBRLogToUsageLog 塑成 UsageLog 形状，
  // 复用 common-logs-columns。筛选维度是车道/渠道(名)/令牌/模型/成功与否 + 时间范围。
  // `common`（基座旧 logs 表）与计费面一起删除：该表已停写，旧读端点不再有数据源。
  if (logCategory !== 'pbr') {
    throw new Error('unsupported log category')
  }
  const timeRange = buildTimeRangeParams(searchParams, false)
  let success: boolean | undefined
  if (searchParams.success === 'true') {
    success = true
  } else if (searchParams.success === 'false') {
    success = false
  }
  let masked: boolean | undefined
  if (searchParams.masked === 'true') {
    masked = true
  } else if (searchParams.masked === 'false') {
    masked = false
  }
  const res = await listPBRRequestLogsPaged({
    page,
    page_size: pageSize,
    lane: String(searchParams.lane ?? ''),
    channel: String(searchParams.channel ?? ''),
    key: String(searchParams.key ?? ''),
    model: String(searchParams.model ?? ''),
    client: String(searchParams.client ?? ''),
    session: String(searchParams.session ?? ''),
    success,
    masked,
    since: timeRange.start_timestamp,
    until: timeRange.end_timestamp,
  })
  return mapPBRLogsResponse(res)
}
