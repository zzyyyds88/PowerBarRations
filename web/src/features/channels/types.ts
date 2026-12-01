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
import { z } from 'zod'

// ============================================================================
// Channel Schema & Types
// ============================================================================

export const channelInfoSchema = z.object({
  is_multi_key: z.boolean().default(false),
  multi_key_size: z.number().default(0),
  multi_key_status_list: z.record(z.string(), z.number()).optional(),
  multi_key_disabled_reason: z.record(z.string(), z.string()).optional(),
  multi_key_disabled_time: z.record(z.string(), z.number()).optional(),
  multi_key_polling_index: z.number().default(0),
  multi_key_mode: z.enum(['random', 'polling']).default('random'),
})

export type ChannelInfo = z.infer<typeof channelInfoSchema>

export const channelSchema = z.object({
  id: z.number(),
  type: z.number(),
  key: z.string(),
  openai_organization: z.string().nullish(),
  test_model: z.string().nullish(),
  status: z.number(), // 1: enabled, 0: manual disabled, 2: auto disabled
  name: z.string(),
  created_time: z.number(),
  test_time: z.number(),
  response_time: z.number(), // in milliseconds
  base_url: z.string().nullish(),
  other: z.string().default(''),
  balance: z.number().default(0), // in USD
  balance_updated_time: z.number(),
  models: z.string().default(''),
  used_quota: z.number().default(0),
  model_mapping: z.string().nullish(),
  status_code_mapping: z.string().nullish(),
  auto_ban: z.number().nullish(),
  other_info: z.string().default(''),
  tag: z.string().nullish(),
  setting: z.string().nullish(),
  param_override: z.string().nullish(),
  header_override: z.string().nullish(),
  remark: z.string().default(''),
  max_input_tokens: z.number().default(0),
  channel_info: channelInfoSchema.default({
    is_multi_key: false,
    multi_key_size: 0,
    multi_key_polling_index: 0,
    multi_key_mode: 'random',
  }),
  settings: z.string().default('{}'), // other_settings JSON
})

export type Channel = z.infer<typeof channelSchema>

// ============================================================================
// Channel Settings Types
// ============================================================================

// ChannelModelPrice 渠道级上游单价（人民币/百万 token），用于成本折算。
//
// 单层单价（design-v1 §16.9#7）：唯一价格来源就是渠道价（同一模型在不同上游的
// 采购价不同）；渠道未配置该模型时不折算（0），没有全局默认单价层。
export interface ChannelModelPrice {
  model: string
  input?: number
  output?: number
  cache_read?: number
  cache_write?: number
}

// ChannelRateLimit 渠道级出站准入配置（ADR 0012，routing-spec §3.2）。
// max_concurrency = -1 表示自适应 AIMD；0/省略 = 不限制。
export interface ChannelRateLimit {
  model: string
  max_concurrency: number
  max_rpm: number
  queue_limit?: number
  queue_wait_seconds?: number
}

export interface ChannelSettings {
  force_format?: boolean
  thinking_to_content?: boolean
  proxy?: string
  pass_through_body_enabled?: boolean
  system_prompt?: string
  system_prompt_override?: boolean
  http_protocol?: 'auto' | 'http1' | string
  http2_connection_shards?: number
  pbr_prices?: ChannelModelPrice[]
  pbr_rate_limits?: ChannelRateLimit[]
}

export interface ChannelOtherSettings {
  azure_responses_version?: string
  vertex_key_type?: 'json' | 'api_key'
  openrouter_enterprise?: boolean
  aws_key_type?: 'ak_sk' | 'api_key'
  allow_service_tier?: boolean
  disable_store?: boolean
  allow_safety_identifier?: boolean
  allow_include_obfuscation?: boolean
  allow_inference_geo?: boolean
  allow_speed?: boolean
  claude_beta_query?: boolean
  upstream_model_update_check_enabled?: boolean
  upstream_model_update_auto_sync_enabled?: boolean
  upstream_model_update_ignored_models?: string[]
  upstream_model_update_last_check_time?: number
  upstream_model_update_last_detected_models?: string[]
  advanced_custom?: AdvancedCustomConfig
  // 上游协议（ui-spec §6.4）：决定 base_url 自动补全路径与该渠道默认端点。
  // 空值=按渠道类型推断（旧数据）。
  protocol?: ChannelProtocol
}

/**
 * 渠道上游协议（ui-spec §6.4）。控制台只暴露这 4 种；适配器 type 由协议决定
 * （openai-* → 1，anthropic → 14，gemini → 24）。
 */
export type ChannelProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini'

export function isChannelProtocol(value: unknown): value is ChannelProtocol {
  return (
    value === 'openai-chat' ||
    value === 'openai-responses' ||
    value === 'anthropic' ||
    value === 'gemini'
  )
}

export interface AdvancedCustomConfig {
  advanced_routes?: AdvancedCustomRoute[]
}

export interface AdvancedCustomRoute {
  incoming_path?: string
  upstream_path?: string
  converter?: AdvancedCustomConverter
  models?: string[]
  auth?: AdvancedCustomRouteAuth
}

export interface AdvancedCustomRouteAuth {
  type?: AdvancedCustomAuthType
  name?: string
  value?: string
}

export type AdvancedCustomConverter =
  | 'none'
  | 'anthropic_messages_to_openai_chat_completions'
  | 'openai_chat_completions_to_anthropic_messages'
  | 'openai_chat_completions_to_openai_responses'
  | 'openai_responses_to_openai_chat_completions'
  | 'openai_responses_to_gemini_generate_content'
  | 'gemini_generate_content_to_openai_chat_completions'
  | 'openai_chat_completions_to_gemini_generate_content'

export type AdvancedCustomAuthType = 'none' | 'header' | 'query'

// ============================================================================
// API Response Types
//
// 管理面已统一响应信封（api-spec §2.3）：成功一律返回**裸资源**，没有
// `{success,message,data}` 包装；失败是 §3 错误包络 + 真实 HTTP 状态码，由 axios
// 拒绝承载。因此下列响应类型直接描述裸形状。
// ============================================================================

/**
 * 基座兼容面 `GET /api/channel/` 与 `/search` 的成功体。
 *
 * 注意：这是**基座面**端点（api-spec §9 列为"参数/响应随控制台变动"），仍按
 * page/page_size 分页并返回 total；稳定面的 cursor 列表是 `{items,next_cursor}`。
 * 控制台分页参数由请求端控制，因此保留 total 用于页码计算。
 */
export interface GetChannelsResponse {
  items: Channel[]
  total: number
  page?: number
  page_size?: number
  type_counts?: Record<string, number>
}

export interface SearchChannelsResponse {
  items: Channel[]
  total: number
  type_counts?: Record<string, number>
}

/** `GET /api/channel/:id` 成功即裸渠道对象。 */
export type GetChannelResponse = Channel

/** `GET /api/channel/test/:id` 成功即 `{success:true,time}`（基座面裸化）。 */
export interface ChannelTestResponse {
  success: boolean
  message?: string
  error_code?: string
  time?: number
  data?: {
    response_time?: number
    error?: string
  }
}

/** `GET|POST /api/channel/fetch_models*` 成功即裸字符串数组。 */
export type FetchModelsResponse = string[]

/** `POST /api/channel/copy/:id` 成功即裸 `{id}`。 */
export interface CopyChannelResponse {
  id: number
}

// ============================================================================
// Lane Reference Conflict Types (PBR 车道守卫)
// ============================================================================

/** 渠道被车道引用时的冲突明细：单条删除给 lanes，批量删除给 blocked。 */
export interface ChannelReferenceInfo {
  /** 单条删除冲突：引用该渠道的车道名。 */
  lanes?: string[]
  /** 批量删除冲突：渠道名 -> 引用它的车道名。 */
  blocked?: Record<string, string[]>
}

/** `PUT /api/channel/` 收窄模型命中车道/成员组时回 409 conflict + details（稳定面）或 code=models_referenced_by_lanes（基座面）；确认后以 cleanup_models:true 重试。 */
export interface ChannelUpdateResponse {
  /** 成功时为写后回读的渠道对象；失败时不会到达这里（axios 拒绝）。 */
  id?: number
  cleaned_lanes?: string[]
  deleted_lanes?: string[]
  /** 因点名成员被移除而清空 active_member 的 manual 车道。 */
  manual_lanes_cleared?: string[]
  /** 被摘除命中条目的成员组（组本身保留，与退役同口径）。 */
  groups_affected?: string[]
  /** 摘除后变空的成员组。 */
  groups_emptied?: string[]
  [key: string]: unknown
}

// ============================================================================
// Multi-Key Management Types
// ============================================================================

export interface KeyStatus {
  index: number
  status: number // 1: enabled, 2: manual disabled, 3: auto disabled
  disabled_time?: number
  reason?: string
  key_preview?: string
}

export type MultiKeyConfirmAction = {
  type:
    | 'enable'
    | 'disable'
    | 'delete'
    | 'enable-all'
    | 'disable-all'
    | 'delete-disabled'
  keyIndex?: number
}

/**
 * `POST /api/channel/multi_key/manage` 的 `get_key_status` 成功体：
 * 基座面分页对象裸化（`keys/total/page/...`）。
 */
export interface MultiKeyStatusResponse {
  keys: KeyStatus[]
  total: number
  page: number
  page_size: number
  total_pages: number
  enabled_count: number
  manual_disabled_count: number
  auto_disabled_count: number
}

// ============================================================================
// API Request Parameters
// ============================================================================

export type ChannelSortBy =
  | 'id'
  | 'name'
  | 'balance'
  | 'response_time'
  | 'test_time'

export type ChannelSortOrder = 'asc' | 'desc'

export interface GetChannelsParams {
  p?: number
  page_size?: number
  status?: string // 'enabled', 'disabled', or empty for all
  type?: number
  id_sort?: boolean
  tag_mode?: boolean
  sort_by?: ChannelSortBy
  sort_order?: ChannelSortOrder
}

export interface SearchChannelsParams {
  keyword?: string
  model?: string
  status?: string
  type?: number
  id_sort?: boolean
  tag_mode?: boolean
  sort_by?: ChannelSortBy
  sort_order?: ChannelSortOrder
  p?: number
  page_size?: number
}

export interface ChannelTestParams {
  test_model?: string
}

export interface CopyChannelParams {
  suffix?: string
  reset_balance?: boolean
}

export interface MultiKeyManageParams {
  channel_id: number
  action:
    | 'get_key_status'
    | 'disable_key'
    | 'enable_key'
    | 'enable_all_keys'
    | 'disable_all_keys'
    | 'delete_key'
    | 'delete_disabled_keys'
  key_index?: number
  page?: number
  page_size?: number
  status?: number // 1=enabled, 2=manual_disabled, 3=auto_disabled
}

export interface BatchDeleteParams {
  ids: number[]
}

export interface BatchSetTagParams {
  ids: number[]
  tag: string | null
}

export interface TagOperationParams {
  tag: string
  new_tag?: string
  model_mapping?: string
  models?: string
}

// ============================================================================
// Form Data Types
// ============================================================================

export interface ChannelFormData {
  name: string
  type: number
  base_url: string
  key: string
  openai_organization?: string
  models: string
  model_mapping?: string
  test_model?: string
  auto_ban?: number
  status: number
  status_code_mapping?: string
  tag?: string
  remark?: string
  setting?: string
  param_override?: string
  header_override?: string
  settings?: string
  other?: string
  // Multi-key specific
  multi_key_mode?: 'single' | 'batch' | 'multi_to_single'
  multi_key_type?: 'random' | 'polling'
  batch_add_set_key_prefix_2_name?: boolean
}

// ============================================================================
// Add Channel Request (special structure)
// ============================================================================

export interface AddChannelRequest {
  mode: 'single' | 'batch' | 'multi_to_single'
  multi_key_mode?: 'random' | 'polling'
  batch_add_set_key_prefix_2_name?: boolean
  channel: Partial<Channel>
}
