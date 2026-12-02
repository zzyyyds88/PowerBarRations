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
/*
车道拖拽排序的纯逻辑（ui-spec §路由）。

**必须以屏幕上显示的顺序为基准**，不能用 `/api/v1/models` 的返回顺序：
后端 `lane-summaries` 按 priority 排好，而 models 是另一套顺序；拿 models
去算 from/target 下标，会在两者不同时算出错误的排列（2026-12-02 真机验证发现）。
*/

export type DropPosition = 'before' | 'after'

/**
 * 把 `dragged` 移到 `target` 的前/后，返回新顺序。
 *
 * 输入必须是**当前展示顺序**；`dragged`/`target` 不在列表里时原样返回（防御）。
 */
export function reorderLaneNames(
  names: string[],
  dragged: string,
  target: string,
  position: DropPosition
): string[] {
  if (!dragged || dragged === target) return names
  const next = [...names]
  const from = next.indexOf(dragged)
  if (from < 0) return names
  next.splice(from, 1)
  const targetIndex = next.indexOf(target)
  if (targetIndex < 0) return names
  next.splice(position === 'after' ? targetIndex + 1 : targetIndex, 0, dragged)
  return next
}
