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
自定义路由的行拖拽排序（渠道高级编辑器）。

只有 `incomingPath` 相同的行才互相交换位置：路由按 incomingPath 分组，
跨组拖动会让分组结构跳动。返回**组内各槽位应填入的原下标**，由调用方同时
置换 routes 与 routeKeys；两个下标不在同一组或相等时返回 null。
*/

/**
 * @param pathOf 取某行的分组键（incomingPath）
 * @returns 组内槽位 → 原下标 的映射；无需变更时 null
 */
export function reorderWithinSamePath<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  from: number,
  to: number
): number[] | null {
  if (from === to) return null
  const fromItem = items[from]
  const toItem = items[to]
  if (fromItem === undefined || toItem === undefined) return null
  const path = pathOf(fromItem)
  if (pathOf(toItem) !== path) return null

  const slots = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => pathOf(item) === path)
    .map(({ index }) => index)
  const fromSlot = slots.indexOf(from)
  const toSlot = slots.indexOf(to)
  if (fromSlot < 0 || toSlot < 0) return null

  const order = [...slots]
  const [moved] = order.splice(fromSlot, 1)
  order.splice(toSlot, 0, moved)
  return order
}
