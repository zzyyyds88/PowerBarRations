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
import {
  Boxes,
  FileText,
  Key,
  LayoutDashboard,
  ListChecks,
  Radio,
  Settings,
  ShieldCheck,
  Waypoints,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { SidebarData } from '@/components/layout/types'
import { CONSOLE_ROUTES } from '@/config/routes'

/**
 * Root navigation groups for the application sidebar.
 *
 * Grouped IA: the operator works by question, not by backend table. Overview is
 * the first thing an operator opens after the live topology, so it is a
 * top-level entry directly below Live routing; Usage (requests/sessions/context)
 * and Channels & models stay collapsible groups. Masking is instance
 * configuration, not a log view, so it lives in the System section next to
 * audit/tasks. Pages no longer carry a second tab strip. Playground is a
 * global header/command action, not a nav item.
 */
export function useSidebarData(): SidebarData {
  const { t } = useTranslation()

  return {
    navGroups: [
      {
        id: 'general',
        title: t('Nav console'),
        items: [
          {
            title: t('Nav live routing'),
            url: CONSOLE_ROUTES.liveRouting,
            icon: Waypoints,
          },
          {
            title: t('Nav overview'),
            url: CONSOLE_ROUTES.overview,
            icon: LayoutDashboard,
          },
          {
            title: t('Nav routing'),
            url: CONSOLE_ROUTES.routing,
            icon: Waypoints,
          },
          // 2026-12-02 IA 收敛：渠道管理 / 使用日志提为一级入口，
          // 「渠道与模型」「用量」分组取消（渠道状态、会话、上下文页面已删除）。
          {
            title: t('Nav channels'),
            url: CONSOLE_ROUTES.connectionsChannels,
            configUrls: [CONSOLE_ROUTES.connectionsChannels],
            icon: Radio,
          },
          {
            title: t('Nav requests'),
            url: CONSOLE_ROUTES.logsRequests,
            icon: FileText,
          },
          {
            title: t('Nav api keys'),
            url: CONSOLE_ROUTES.keys,
            icon: Key,
          },
        ],
      },
      {
        id: 'admin',
        title: t('Nav system'),
        items: [
          {
            title: t('Nav masking'),
            url: CONSOLE_ROUTES.logsMasking,
            activeUrls: [CONSOLE_ROUTES.logsMasking],
            icon: ShieldCheck,
          },
          {
            title: t('Nav audit logs'),
            url: CONSOLE_ROUTES.logsAudit,
            icon: FileText,
          },
          {
            title: t('Nav system tasks'),
            url: CONSOLE_ROUTES.logsTasks,
            icon: ListChecks,
          },
          {
            title: t('Nav settings'),
            icon: Settings,
            activeUrls: ['/system-settings'],
            items: [
              {
                title: t('Site & Branding'),
                url: '/system-settings/site',
                activeUrls: ['/system-settings/site'],
                icon: LayoutDashboard,
              },
              {
                title: t('Models & Routing'),
                url: '/system-settings/models',
                activeUrls: ['/system-settings/models'],
                icon: Boxes,
              },
              {
                title: t('Nav model catalog'),
                url: CONSOLE_ROUTES.connectionsCatalog,
                activeUrls: [CONSOLE_ROUTES.connectionsCatalog],
                icon: Boxes,
              },
              {
                title: t('Console Content'),
                url: '/system-settings/content',
                activeUrls: ['/system-settings/content'],
                icon: FileText,
              },
              {
                title: t('Operations'),
                url: '/system-settings/operations',
                activeUrls: ['/system-settings/operations'],
                icon: Settings,
              },
            ],
          },
        ],
      },
    ],
  }
}
