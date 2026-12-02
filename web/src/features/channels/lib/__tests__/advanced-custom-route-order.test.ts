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

import { reorderWithinSamePath } from '../advanced-custom-route-order'

type Row = { path: string; name: string }

const pathOf = (row: Row) => row.path

describe('reorderWithinSamePath', () => {
  const rows: Row[] = [
    { path: '/a', name: 'a1' },
    { path: '/b', name: 'b1' },
    { path: '/a', name: 'a2' },
    { path: '/a', name: 'a3' },
  ]

  it('moves within a group and keeps other groups in place', () => {
    // 把 a1(0) 移到 a3(3) 的位置：组内槽位 [0,2,3] → 新顺序 [2,3,0]
    expect(reorderWithinSamePath(rows, pathOf, 0, 3)).toEqual([2, 3, 0])
  })

  it('moves upward within a group', () => {
    // 把 a3(3) 移到 a1(0)：[0,2,3] → [3,0,2]
    expect(reorderWithinSamePath(rows, pathOf, 3, 0)).toEqual([3, 0, 2])
  })

  it('refuses cross-group moves (groups would jump)', () => {
    expect(reorderWithinSamePath(rows, pathOf, 0, 1)).toBeNull()
    expect(reorderWithinSamePath(rows, pathOf, 1, 2)).toBeNull()
  })

  it('returns null for no-op or out-of-range indices', () => {
    expect(reorderWithinSamePath(rows, pathOf, 2, 2)).toBeNull()
    expect(reorderWithinSamePath(rows, pathOf, 0, 99)).toBeNull()
    expect(reorderWithinSamePath(rows, pathOf, -1, 0)).toBeNull()
  })

  it('is a pure permutation (no duplicates, same length)', () => {
    const order = reorderWithinSamePath(rows, pathOf, 0, 3)
    expect(order).not.toBeNull()
    expect(order).toHaveLength(3)
    expect(new Set(order).size).toBe(3)
  })
})
