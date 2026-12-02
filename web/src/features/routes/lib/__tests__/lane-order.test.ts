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

import { reorderLaneNames } from '../lane-order'

describe('reorderLaneNames', () => {
  const names = ['a', 'b', 'c', 'd']

  it('moves before a target', () => {
    expect(reorderLaneNames(names, 'd', 'b', 'before')).toEqual([
      'a',
      'd',
      'b',
      'c',
    ])
  })

  it('moves after a target', () => {
    expect(reorderLaneNames(names, 'a', 'c', 'after')).toEqual([
      'b',
      'c',
      'a',
      'd',
    ])
  })

  // 关键回归：基准必须是展示顺序。若误用 /api/v1/models 的顺序
  // （假设为 a,b,c），拖 c 到 a 之后会算成 a,c,b 而不是 c 跟随展示序。
  it('is computed against the given (displayed) order', () => {
    const displayed = ['b', 'c', 'a']
    expect(reorderLaneNames(displayed, 'b', 'c', 'after')).toEqual([
      'c',
      'b',
      'a',
    ])
    // 用另一套顺序做基准会得到不同结果——证明函数确实只依赖入参顺序。
    expect(reorderLaneNames(['a', 'b', 'c'], 'b', 'c', 'after')).toEqual([
      'a',
      'c',
      'b',
    ])
  })

  it('returns the original array for no-op or unknown names', () => {
    expect(reorderLaneNames(names, 'a', 'a', 'after')).toBe(names)
    expect(reorderLaneNames(names, 'x', 'a', 'after')).toBe(names)
    expect(reorderLaneNames(names, 'a', 'x', 'after')).toBe(names)
    expect(reorderLaneNames(names, '', 'a', 'after')).toBe(names)
  })

  it('does not mutate the input', () => {
    const input = ['a', 'b', 'c']
    reorderLaneNames(input, 'a', 'c', 'after')
    expect(input).toEqual(['a', 'b', 'c'])
  })
})
