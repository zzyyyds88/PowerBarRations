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
 * Chat preset 链接类型仅保留形状，供 `features/keys/**` 的行内动作通过类型检查。
 * 真正的预设解析、外部跳转与客户端密钥注入已删除（ui-spec v2 的 IA 没有 chat，
 * 且明文密钥不得拼进外部 URL）。
 */
export type ChatLinkType = 'web' | 'custom-protocol' | 'fluent'

export type ChatPreset = {
  id: string
  name: string
  url: string
  type: ChatLinkType
}

export type ResolveChatUrlParams = {
  template: string
  apiKey?: string
  serverAddress: string
}

/** 预设入口已删除：任何调用都返回空串，调用方按“无效链接”处理。 */
export function resolveChatUrl(_params: ResolveChatUrlParams): string {
  return ''
}
