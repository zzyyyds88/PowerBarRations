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
import { useMemo } from 'react'

import type { NavGroup, NavItem } from '@/components/layout/types'
import { useStatus } from '@/hooks/use-status'

type SidebarSectionConfig = {
  enabled: boolean
  [key: string]: boolean
}

type SidebarModulesAdminConfig = Record<string, SidebarSectionConfig>

/**
 * 侧边栏模块白名单 = ui-spec v2 当前 IA。
 * 已否定方向（chat / personal / redemption / user / subscription）不再出现在默认值里，
 * 也不会被渲染；持久化配置里的旧键只是被忽略。
 */
const DEFAULT_SIDEBAR_MODULES: SidebarModulesAdminConfig = {
  console: {
    enabled: true,
    detail: true,
    token: true,
    log: true,
    audit: true,
    task: true,
  },
  admin: {
    enabled: true,
    channel: true,
    models: true,
    setting: true,
  },
}

const mergeWithDefaultSidebarModules = (
  config: SidebarModulesAdminConfig
): SidebarModulesAdminConfig => {
  const merged: SidebarModulesAdminConfig = { ...config }

  Object.entries(DEFAULT_SIDEBAR_MODULES).forEach(
    ([sectionKey, defaultSection]) => {
      const existingSection = merged[sectionKey]
      if (!existingSection) {
        merged[sectionKey] = { ...defaultSection }
        return
      }

      merged[sectionKey] = { ...defaultSection, ...existingSection }
      Object.keys(defaultSection).forEach((moduleKey) => {
        if (merged[sectionKey][moduleKey] === undefined) {
          merged[sectionKey][moduleKey] = defaultSection[moduleKey]
        }
      })
    }
  )

  return merged
}

/**
 * Mapping from URL to configuration keys.
 * 只登记当前 IA 的真实路由；不存在的入口（playground 由顶栏动作进入）不再参与侧边栏开关。
 */
const URL_TO_CONFIG_MAP: Record<string, { section: string; module: string }> = {
  '/overview': { section: 'console', module: 'detail' },
  '/live-routing': { section: 'admin', module: 'models' },
  '/keys': { section: 'console', module: 'token' },
  '/logs': { section: 'console', module: 'log' },
  '/logs/requests': { section: 'console', module: 'log' },
  '/logs/sessions': { section: 'console', module: 'log' },
  '/logs/context': { section: 'console', module: 'log' },
  '/logs/masking': { section: 'console', module: 'log' },
  '/logs/audit': { section: 'console', module: 'audit' },
  '/logs/tasks': { section: 'console', module: 'task' },
  '/connections': { section: 'admin', module: 'channel' },
  '/connections/channels': { section: 'admin', module: 'channel' },
  '/connections/health': { section: 'admin', module: 'channel' },
  '/connections/catalog': { section: 'admin', module: 'models' },
  // 路由与故障切换页归属 models 模块：隐藏「模型」时一并隐藏。
  '/routes': { section: 'admin', module: 'models' },
  '/system-settings': { section: 'admin', module: 'setting' },
  '/system-settings/site': { section: 'admin', module: 'setting' },
  '/system-settings/models': { section: 'admin', module: 'setting' },
  '/system-settings/operations': { section: 'admin', module: 'setting' },
}

/**
 * Parse backend SidebarModulesAdmin configuration
 */
function parseSidebarConfig(
  value: string | null | undefined
): SidebarModulesAdminConfig {
  // If empty string, null, or undefined, use default config
  if (!value || value.trim() === '') {
    return DEFAULT_SIDEBAR_MODULES
  }

  try {
    const parsed = JSON.parse(value) as SidebarModulesAdminConfig
    return mergeWithDefaultSidebarModules(parsed)
  } catch {
    // eslint-disable-next-line no-console
    console.error('Failed to parse sidebar modules configuration')
    return DEFAULT_SIDEBAR_MODULES
  }
}

function isSectionModuleEnabled(
  section: string,
  module: string,
  adminConfig: SidebarModulesAdminConfig
): boolean {
  const adminSection = adminConfig[section]
  return Boolean(
    adminSection && adminSection.enabled && adminSection[module] === true
  )
}

function isModuleEnabled(
  url: string,
  adminConfig: SidebarModulesAdminConfig
): boolean {
  const mapping = URL_TO_CONFIG_MAP[url]
  if (!mapping) {
    // No mapping config, default to visible.
    return true
  }

  return isSectionModuleEnabled(mapping.section, mapping.module, adminConfig)
}

/**
 * Check if a navigation item should be visible
 */
function isNavItemVisible(
  item: NavItem,
  adminConfig: SidebarModulesAdminConfig
): boolean {
  // Handle direct link type
  if ('url' in item && item.url) {
    const configUrls = item.configUrls ?? [item.url]
    return configUrls.some((url) => isModuleEnabled(url as string, adminConfig))
  }

  // Handle collapsible type (with sub-items)
  if ('items' in item && item.items) {
    // If has sub-items, show this collapsible item if at least one sub-item is visible
    return item.items.some((subItem) =>
      isModuleEnabled(subItem.url as string, adminConfig)
    )
  }

  return true
}

/**
 * Filter navigation items
 */
function filterNavItems(
  items: NavItem[],
  adminConfig: SidebarModulesAdminConfig
): NavItem[] {
  return items
    .map((item) => {
      // If collapsible item, also filter its sub-items
      if ('items' in item && item.items) {
        const filteredSubItems = item.items.filter((subItem) =>
          isModuleEnabled(subItem.url as string, adminConfig)
        )

        return {
          ...item,
          items: filteredSubItems,
        }
      }
      return item
    })
    .filter((item) => isNavItemVisible(item, adminConfig))
}

/**
 * Filter sidebar navigation groups by the persisted admin `sidebar_modules`
 * allowlist. PBR 是单用户网关：不存在用户级覆盖层。
 */
export function useSidebarConfig(navGroups: NavGroup[]): NavGroup[] {
  const { status } = useStatus()

  const adminConfig = useMemo(
    () =>
      parseSidebarConfig(
        status?.SidebarModulesAdmin as string | null | undefined
      ),
    [status?.SidebarModulesAdmin]
  )

  return useMemo(
    () =>
      navGroups
        .map((group) => ({
          ...group,
          items: filterNavItems(group.items, adminConfig),
        }))
        .filter((group) => group.items.length > 0),
    [navGroups, adminConfig]
  )
}

/**
 * Check whether a single route is visible under the current sidebar_modules
 * config. Used by entries living outside the sidebar.
 */
export function useIsSidebarModuleVisible(url: string): boolean {
  const { status } = useStatus()
  const adminConfig = parseSidebarConfig(
    status?.SidebarModulesAdmin as string | null | undefined
  )
  return isModuleEnabled(url, adminConfig)
}

/**
 * One hook, one subscription: returns a stable checker for `(section, module)`.
 *
 * Workspace tabs need to test several tabs per render; calling a hook per tab
 * is illegal. This reads status once and memoizes the checker.
 */
export function useSidebarModuleChecker(): (
  section: string,
  module: string
) => boolean {
  const { status } = useStatus()

  const adminConfig = useMemo(
    () =>
      parseSidebarConfig(
        status?.SidebarModulesAdmin as string | null | undefined
      ),
    [status?.SidebarModulesAdmin]
  )

  return useMemo(
    () => (section: string, module: string) =>
      isSectionModuleEnabled(section, module, adminConfig),
    [adminConfig]
  )
}
