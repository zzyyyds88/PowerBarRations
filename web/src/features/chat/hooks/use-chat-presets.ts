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
import type { ChatPreset } from '../lib/chat-links'

/**
 * Chat presets 已从 PBR 控制台删除（ui-spec v2 的 IA 没有 chat，且旧实现会把
 * 明文客户端密钥拼进外部 URL）。
 *
 * 这里保留一个恒为空的读取点，是因为 `features/keys/**` 的行内动作仍引用它；
 * 该目录归属另一条工作流，本任务不得修改。没有预设时 Keys 的 Chat 子菜单不会
 * 渲染，也不会再进行任何密钥拼接。等 Keys 侧移除引用后，本文件与 `chat-links`
 * 应一并删除。
 */
export function useChatPresets(): {
  chatPresets: ChatPreset[]
  serverAddress: string
} {
  return { chatPresets: [], serverAddress: '' }
}
