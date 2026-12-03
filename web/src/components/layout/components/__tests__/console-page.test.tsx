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
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ConsolePage } from '@/components/layout/components/console-page'
import { PageFooterPortal } from '@/components/layout/components/page-footer'

// ui-spec §10：以单卡为主体的观察页可以取消页头，但壳的骨架（Main、
// 滚动内容区、footer portal 容器）必须保留，否则分页会静默消失。

describe('console page shell', () => {
  it('never renders a page title block', () => {
    render(
      <ConsolePage title='Overview' description='Where things stand'>
        <p>content</p>
      </ConsolePage>
    )

    // 2026-12-03 用户裁决：所有页面都不再有标题块。
    expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull()
    expect(screen.queryByText('Where things stand')).toBeNull()
    expect(screen.getByText('content')).toBeVisible()
  })

  // 2026-12-03 用户裁决：标题块移除后，页面按钮不再由壳单独渲染一条
  // 右对齐操作带（会撑开布局）。壳只保留 tabs rail，按钮归各页自己的工具区。
  it('renders the tabs rail and keeps page actions out of the shell', () => {
    render(
      <ConsolePage
        title='System settings'
        tabs={<nav aria-label='sections'>sections</nav>}
      >
        <p>content</p>
      </ConsolePage>
    )

    expect(screen.getByRole('navigation', { name: 'sections' })).toBeVisible()
    expect(
      screen.queryByRole('heading', { name: 'System settings' })
    ).toBeNull()
  })

  it('drops the whole header block when headerless', () => {
    render(
      <ConsolePage headerless title='Live routing' description='ignored'>
        <p>content</p>
      </ConsolePage>
    )

    expect(screen.queryByRole('heading', { name: 'Live routing' })).toBeNull()
    expect(screen.queryByText('ignored')).toBeNull()
    expect(screen.getByText('content')).toBeVisible()
  })

  it('keeps Main and the footer portal container when headerless', () => {
    const { container } = render(
      <ConsolePage headerless title='Live routing'>
        <PageFooterPortal>
          <span>pagination</span>
        </PageFooterPortal>
      </ConsolePage>
    )

    const main = container.querySelector('main')
    expect(main).not.toBeNull()

    // The portal target is the last direct child of Main and receives content.
    const footerContainer = main?.lastElementChild
    expect(footerContainer).toBeInstanceOf(HTMLDivElement)
    expect(footerContainer).toHaveTextContent('pagination')
  })
})
