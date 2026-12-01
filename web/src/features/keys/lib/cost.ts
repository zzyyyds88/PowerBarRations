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
// 令牌「消耗」金额展示（ui-spec §6.5 / token-spec §3.7）。
// cost 的单位是元（与看板/日志的 estimated_cost 同口径），格式化统一收敛到
// `@/lib/format` 的 `formatCostYuan`；这里仅再导出，避免两套口径漂移。
export { formatCostYuan } from '@/lib/format'
