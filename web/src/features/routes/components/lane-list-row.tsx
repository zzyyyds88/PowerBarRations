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
车道列表行（ui-spec §路由，2026-12-02 用户裁决：取代卡片网格）。

每行一条车道：行首拖动手柄（上下移动并落库）、车道名 + 状态徽章、成员数、
完整成员链（组引用展开、停用成员标灰）、运行态，右端是探活/清除冷却/编辑/删除。
列表占满内容宽度，成员链在行内换行，不再有卡片宽度与高度约束。
*/
import { GripVertical, Pencil, RotateCcw, Trash2, Zap } from 'lucide-react'
import type { DragEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import type { LaneHealthSnapshot } from '@/lib/route-events'
import { cn } from '@/lib/utils'

import type {
  PBRLaneSummaryMember,
  PBRMemberGroup,
  PBRModelSummary,
} from '../api'
import { LaneRuntimeCell } from './lane-runtime-cell'

export interface LaneListRowProps {
  summary: PBRModelSummary
  /** 车道成员（有序）。`enabled=false` = 被人工停用，标灰（ui-spec §6.3）。 */
  members: PBRLaneSummaryMember[]
  /** 成员组目录（左栏共享数据源）：组引用行默认展开组内成员清单。 */
  groups?: PBRMemberGroup[]
  /** 车道模式；manual 时必须校验 active_member 是否仍能解析到成员。 */
  mode?: string
  activeMember?: string
  snapshot?: LaneHealthSnapshot
  now: number
  onEdit: () => void
  onDelete: () => void
  /** 逐成员探活（`POST /lanes/{name}/probe`）；成功会清该成员的冷却/熔断。 */
  onProbe: () => void
  probePending?: boolean
  /** 清除该车道全部冷却与熔断（`POST /lanes/{name}/circuits/reset`）。 */
  onResetCircuits: () => void
  resetPending?: boolean
  /** 拖动状态：本行是否正在被拖、以及拖到本行的上半还是下半。 */
  dragState: 'idle' | 'dragging' | 'over-before' | 'over-after'
  dragHandleProps: {
    draggable: boolean
    onDragStart: (event: DragEvent<HTMLButtonElement>) => void
    onDragEnd: () => void
  }
  onDragOver: (event: DragEvent<HTMLLIElement>) => void
  onDragLeave: () => void
  onDrop: (event: DragEvent<HTMLLIElement>) => void
}

/** manual 点名是否仍能解析到当前展开链里的某个成员（含组内成员）。 */
function manualActiveMissing(
  activeMember: string | undefined,
  members: PBRLaneSummaryMember[],
  groups: PBRMemberGroup[] | undefined
): boolean {
  const active = activeMember?.trim()
  if (!active) return true
  const candidates: { alias?: string; label: string }[] = []
  let unresolvedGroup = false
  for (const member of members) {
    if (member.group) {
      const group = groups?.find((item) => item.name === member.group)
      if (!group) {
        unresolvedGroup = true
        continue
      }
      for (const item of group.members) {
        candidates.push({
          alias: item.public_alias,
          label: `${item.channel}/${item.model}`,
        })
      }
      continue
    }
    candidates.push({
      alias: member.public_alias,
      label: `${member.channel}/${member.model}`,
    })
  }
  // 组目录尚未加载完时不要误报“点名失效”；拿到组定义后再判断。
  if (unresolvedGroup) return false
  return !candidates.some(
    (candidate) => candidate.alias === active || candidate.label === active
  )
}

/** manual 点名成员存在，但成员/渠道/所在组被人工停用。 */
function manualActiveDisabled(
  activeMember: string | undefined,
  members: PBRLaneSummaryMember[],
  groups: PBRMemberGroup[] | undefined
): boolean {
  const active = activeMember?.trim()
  if (!active) return false
  for (const member of members) {
    if (member.group) {
      const group = groups?.find((item) => item.name === member.group)
      if (!group) continue
      const groupOff = member.enabled === false || !group.enabled
      for (const item of group.members) {
        const matches =
          active === `${item.channel}/${item.model}` ||
          (item.public_alias !== undefined && item.public_alias === active)
        if (matches && (groupOff || item.enabled === false)) return true
      }
      continue
    }
    const matches =
      active === `${member.channel}/${member.model}` ||
      (member.public_alias !== undefined && member.public_alias === active)
    if (
      matches &&
      (member.enabled === false || member.channel_enabled === false)
    ) {
      return true
    }
  }
  return false
}

export function LaneListRow(props: LaneListRowProps) {
  const { t } = useTranslation()
  const row = props.summary
  const groups = props.groups
  const unavailable = row.member_count - (row.available_member_count ?? 0)
  // "成员全被我关了"与"上游全挂了"都是 degraded=true，但排障结论完全不同
  // （api-spec §5.7、ui-spec §6.3）：前者靠 disabled_member_count == member_count
  // 判定，文案与配色都必须与"全部成员不可用"区分，不得被它冒充。
  const allMembersDisabled =
    typeof row.disabled_member_count === 'number' &&
    row.member_count > 0 &&
    row.disabled_member_count === row.member_count
  const manualPinMissing =
    props.mode === 'manual' &&
    manualActiveMissing(props.activeMember, props.members, groups)
  const manualPinDisabled =
    props.mode === 'manual' &&
    !manualPinMissing &&
    manualActiveDisabled(props.activeMember, props.members, groups)

  let statusBadge
  if (row.source === 'disabled') {
    statusBadge = (
      <StatusBadge
        label={t('Lane disabled')}
        variant='warning'
        size='sm'
        copyable={false}
      />
    )
  } else if (manualPinMissing) {
    statusBadge = (
      <StatusBadge
        label={t('Select active member')}
        variant='warning'
        size='sm'
        copyable={false}
      />
    )
  } else if (manualPinDisabled) {
    statusBadge = (
      <StatusBadge
        label={t('Active member unavailable')}
        variant='warning'
        size='sm'
        copyable={false}
      />
    )
  } else if (allMembersDisabled) {
    statusBadge = (
      <StatusBadge
        label={t('All members disabled')}
        variant='neutral'
        size='sm'
        copyable={false}
      />
    )
  } else if (row.degraded) {
    statusBadge = (
      <StatusBadge
        label={t('All members unavailable')}
        variant='danger'
        size='sm'
        copyable={false}
      />
    )
  } else {
    const partial =
      typeof row.healthy_member_count === 'number' &&
      typeof row.health_member_count === 'number' &&
      row.health_member_count > 0 &&
      row.healthy_member_count < row.health_member_count
    statusBadge = partial ? (
      <StatusBadge
        label={t('Degraded')}
        variant='warning'
        size='sm'
        copyable={false}
      />
    ) : (
      <StatusBadge
        label={t('Callable')}
        variant='success'
        size='sm'
        copyable={false}
      />
    )
  }

  // 同一组可被引用多次（组不排他）：按出现次序生成稳定 key（组名 # 第 n 次）。
  const groupOccurrence = new Map<string, number>()
  const groupKeyOf = (name: string): string => {
    const n = (groupOccurrence.get(name) ?? 0) + 1
    groupOccurrence.set(name, n)
    return `${name}#${n}`
  }

  return (
    <li
      data-lane-row={row.model}
      data-drag-state={props.dragState}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onDrop={props.onDrop}
      className={cn(
        'border-border/70 bg-card rounded-lg border transition-colors',
        props.dragState === 'dragging' && 'opacity-50',
        props.dragState === 'over-before' && 'border-t-primary border-t-2',
        props.dragState === 'over-after' && 'border-b-primary border-b-2'
      )}
    >
      <div className='flex items-start gap-2 px-3 py-2.5'>
        <button
          type='button'
          aria-label={t('Drag to reorder')}
          title={t('Drag to reorder')}
          className='text-muted-foreground hover:text-foreground mt-0.5 cursor-grab active:cursor-grabbing'
          {...props.dragHandleProps}
        >
          <GripVertical className='size-4' />
        </button>

        <div className='min-w-0 flex-1'>
          <div className='flex flex-wrap items-center gap-x-2 gap-y-1'>
            <span
              className='truncate font-mono text-sm font-medium'
              title={row.model}
            >
              {row.model}
            </span>
            <CopyButton value={row.model} className='size-6 shrink-0' />
            {statusBadge}
            <span className='text-muted-foreground text-xs'>
              {t('{{count}} members', { count: row.member_count })}
              {unavailable > 0 && (
                <span className='text-destructive ml-1'>
                  {t('({{count}} unavailable)', { count: unavailable })}
                </span>
              )}
            </span>
            <span className='ml-auto flex flex-wrap items-center gap-1.5'>
              <LaneRuntimeCell snapshot={props.snapshot} now={props.now} />
              <Button
                size='sm'
                variant='outline'
                onClick={props.onProbe}
                disabled={props.probePending}
              >
                <Zap className='size-3.5' />
                {t('Probe now')}
              </Button>
              <Button
                size='sm'
                variant='outline'
                onClick={props.onResetCircuits}
                disabled={props.resetPending}
              >
                <RotateCcw className='size-3.5' />
                {t('Clear cooldown and circuit')}
              </Button>
              <Button size='sm' variant='outline' onClick={props.onEdit}>
                <Pencil className='size-3.5' />
                {t('Edit members')}
              </Button>
              <Button
                size='sm'
                variant='ghost'
                className='text-destructive hover:text-destructive'
                onClick={props.onDelete}
              >
                <Trash2 className='size-3.5' />
                {t('Delete lane')}
              </Button>
            </span>
          </div>

          {manualPinMissing && (
            <p className='text-warning mt-1 text-xs' role='alert'>
              {t(
                'Manual lane has no valid active member. Open Edit members and pick one; requests return no available member until then.'
              )}
            </p>
          )}
          {manualPinDisabled && (
            <p className='text-warning mt-1 text-xs' role='alert'>
              {t(
                'The active member is disabled or its group is off; requests return no available member.'
              )}
            </p>
          )}

          {props.members.length > 0 && (
            <ol className='text-muted-foreground mt-1.5 space-y-0.5 text-xs'>
              {props.members.map((member, index) => {
                // 组引用元素（ADR 0009）：组名行 + 默认展开的组内成员清单。
                // 组被全局关或本车道引用被关时整组标灰。
                if (member.group) {
                  const groupOff =
                    member.enabled === false || member.group_enabled === false
                  const groupDef = groups?.find((g) => g.name === member.group)
                  let groupTitle: string | undefined
                  if (groupOff) {
                    groupTitle =
                      member.group_enabled === false
                        ? t('Member group is disabled globally')
                        : t('Member group reference is disabled on this lane')
                  }
                  return (
                    <li
                      key={`group\u0000${groupKeyOf(member.group)}`}
                      className={cn('font-mono', groupOff && 'opacity-50')}
                      title={groupTitle}
                    >
                      <span className='truncate'>
                        {index + 1}.{' '}
                        <span className='inline-flex items-center gap-1'>
                          {t('Group')} {member.group}
                          <span className='text-muted-foreground/70'>
                            ({member.group_member_count ?? '-'})
                          </span>
                        </span>
                      </span>
                      <ul className='border-border/60 mt-0.5 ml-4 flex flex-wrap gap-x-3 gap-y-0.5 border-l-2 pl-2'>
                        {(groupDef?.members ?? []).map((item) => (
                          <li
                            key={`${item.channel}\u0000${item.model}`}
                            className={cn(
                              'text-muted-foreground/80 truncate text-[11px]',
                              item.enabled === false && 'opacity-50'
                            )}
                            title={`${item.channel} · ${item.model}`}
                          >
                            {item.channel} · {item.model}
                            {item.enabled === false && (
                              <span className='ml-1'>({t('off')})</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </li>
                  )
                }
                // 被人工停用的成员仍留在链里（开关不是删除别名），但要可见地标灰。
                const disabled = member.enabled === false
                // 成员身份 = 所选模型（ADR 0008）；`upstream_model` 是派生只读真名。
                const renamed = member.upstream_model !== member.model
                return (
                  <li
                    key={`${member.channel}\u0000${member.model}`}
                    className={cn(
                      'truncate font-mono',
                      disabled && 'opacity-50'
                    )}
                    title={`${member.channel} / ${member.model}${
                      renamed ? ` → ${member.upstream_model}` : ''
                    }`}
                  >
                    {index + 1}. {member.channel} · {member.model}
                    {renamed && (
                      <span className='text-muted-foreground/70'>
                        {' '}
                        → {member.upstream_model}
                      </span>
                    )}
                    {disabled && (
                      <StatusBadge
                        className='ml-1 align-middle'
                        label={t('Manually disabled')}
                        variant='neutral'
                        size='sm'
                        copyable={false}
                      />
                    )}
                  </li>
                )
              })}
            </ol>
          )}
        </div>
      </div>
    </li>
  )
}
