import React, { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertCircle,
  ArrowRightLeft,
  Bell,
  Briefcase,
  CheckCheck,
  CheckCircle2,
  CircleHelp,
  FolderKanban,
  MailCheck,
  MailOpen,
  MessageSquareDot,
  Search,
  Sparkles,
  Trash2
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Toggle } from '@/components/ui/toggle'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { getUiLanguageTag } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { useOrchHubStore } from '@/web/orch-bridge/orch-hub-store'
import {
  openOrchAgentChatById,
  openOrchCenterViewTab,
  openOrchInspectorSidebar
} from '@/web/orch-ui/orch-tab-actions'
import {
  dismissWebDispatchedNotification,
  markWebDispatchedNotificationRead,
  readWebDispatchedNotifications,
  subscribeWebDispatchedNotifications
} from '@/web/preload-api/app/web-notifications-api'
import type { ThreadReadFilter } from '../../../../../shared/agent-status/presentation/agents-view-thread-filters'
import type { ActivityInboxStatusFilter } from './activity-inbox-filters'
import { ActivityInboxEmpty } from './ActivityInboxEmpty'
import { ActivityInboxMarkAllRead } from './ActivityInboxMarkAllRead'
import { ActivityInboxRow } from './ActivityInboxRow'
import { ActivityInboxSearchField } from './ActivityInboxSearchField'
import { ActivityInboxStatusFilterMenu } from './ActivityInboxStatusFilterMenu'
import {
  clearOrchNotification,
  extractOrchNotifications,
  isOrchNotificationUnread,
  markAllOrchNotificationsRead,
  markOrchNotificationRead,
  markOrchNotificationUnread,
  useOrchInboxMarks,
  type OrchNotificationItem
} from './orch-activity-notifications'

function notificationAvatar(item: OrchNotificationItem): React.JSX.Element {
  switch (item.kind) {
    case 'gate':
      return <CircleHelp className="size-3.5 text-amber-500" aria-hidden />
    case 'error':
      return <AlertCircle className="size-3.5 text-destructive" aria-hidden />
    case 'job':
      return (
        <Briefcase
          className={
            item.status === 'failed' ? 'size-3.5 text-destructive' : 'size-3.5 text-emerald-500'
          }
          aria-hidden
        />
      )
    case 'completion':
      return <CheckCircle2 className="size-3.5 text-emerald-500" aria-hidden />
    case 'backup':
      return <ArrowRightLeft className="size-3.5 text-amber-500" aria-hidden />
    default:
      return <Bell className="size-3.5 text-muted-foreground" aria-hidden />
  }
}

function notificationContextIcon(item: OrchNotificationItem): React.JSX.Element {
  if (item.target.type === 'view') {
    return <FolderKanban className="size-3 text-muted-foreground" aria-hidden />
  }
  if (item.target.type === 'inspector') {
    return <Sparkles className="size-3 text-muted-foreground" aria-hidden />
  }
  return <Bell className="size-3 text-muted-foreground" aria-hidden />
}

export function OrchActivityInbox({
  actionsTarget,
  countTarget,
  readFilter,
  setReadFilter,
  fullPage = false
}: {
  actionsTarget?: HTMLElement | null
  countTarget?: HTMLElement | null
  readFilter: ThreadReadFilter
  setReadFilter: (filter: ThreadReadFilter) => void
  fullPage?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  const hub = useOrchHubStore()
  const marks = useOrchInboxMarks()
  const dispatched = useSyncExternalStore(
    subscribeWebDispatchedNotifications,
    readWebDispatchedNotifications,
    readWebDispatchedNotifications
  )
  const [statusFilter, setStatusFilter] = useState<ActivityInboxStatusFilter>('all')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const searchInputRef = React.useRef<HTMLInputElement>(null)

  const dispatchedReadById = useMemo(
    () => new Map(dispatched.map((item) => [item.id, item.read])),
    [dispatched]
  )

  const allItems = useMemo(
    () =>
      extractOrchNotifications(hub, dispatched).filter((item) => !marks.clearedIds.has(item.id)),
    [hub, dispatched, marks.clearedIds, t]
  )

  const unreadsOnly = readFilter === 'unread'
  const setUnreadsOnly = useCallback(
    (next: boolean) => setReadFilter(next ? 'unread' : 'all'),
    [setReadFilter]
  )

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return allItems.filter((item) => {
      const unread = isOrchNotificationUnread(item, marks, dispatchedReadById)
      if (unreadsOnly && !unread) return false
      if (statusFilter !== 'all' && item.status !== statusFilter) return false
      if (q) {
        const hay = `${item.title} ${item.detail ?? ''} ${item.context} ${item.badge ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [allItems, marks, dispatchedReadById, unreadsOnly, statusFilter, searchQuery])

  const unreadNewsIds = useMemo(
    () =>
      allItems
        .filter((item) => !item.todo && isOrchNotificationUnread(item, marks, dispatchedReadById))
        .map((item) => item.id),
    [allItems, marks, dispatchedReadById]
  )

  const handleMarkAllRead = useCallback(() => {
    markAllOrchNotificationsRead(unreadNewsIds)
    for (const item of allItems) {
      if (!item.todo && item.dispatchedId) {
        markWebDispatchedNotificationRead(item.dispatchedId, true)
      }
    }
  }, [unreadNewsIds, allItems])

  const handleOpenItem = useCallback(
    (item: OrchNotificationItem) => {
      setSelectedId(item.id)
      if (!item.todo) {
        markOrchNotificationRead(item.id)
        if (item.dispatchedId) {
          markWebDispatchedNotificationRead(item.dispatchedId, true)
        }
      }
      if (item.target.type === 'agent') {
        openOrchAgentChatById(item.target.agentId, hub.activeProject)
      } else if (item.target.type === 'inspector') {
        openOrchInspectorSidebar()
      } else if (item.target.type === 'view') {
        openOrchCenterViewTab(item.target.view, {
          project: hub.activeProject,
          targetId: item.target.targetId
        })
      }
    },
    [hub.activeProject]
  )

  const handleClearItem = useCallback((item: OrchNotificationItem) => {
    clearOrchNotification(item.id)
    if (item.dispatchedId) {
      dismissWebDispatchedNotification(item.dispatchedId)
    }
  }, [])

  const clearFilters = useCallback(() => {
    setStatusFilter('all')
    setSearchQuery('')
    setUnreadsOnly(false)
  }, [setUnreadsOnly])

  const statusLabels: Record<ActivityInboxStatusFilter, string> = {
    all: t('activityInbox.statusAll', isZh ? '全部' : 'All'),
    attention: t('activityInbox.statusAttention', isZh ? '需要您处理' : 'Needs you'),
    done: t('activityInbox.statusDone', isZh ? '已完成' : 'Done'),
    failed: t('activityInbox.statusFailed', isZh ? '失败' : 'Failed')
  }

  const hasRows = allItems.length > 0
  const filtersApplied = statusFilter !== 'all' || searchQuery.trim().length > 0
  const headerActions = actionsTarget
    ? createPortal(
        <ActivityInboxMarkAllRead
          disabled={unreadNewsIds.length === 0}
          onMarkAllRead={handleMarkAllRead}
        />,
        actionsTarget
      )
    : null
  const headerCount = countTarget
    ? createPortal(
        <>
          {visibleItems.length > 0 ? (
            <span
              aria-hidden
              className="shrink-0 whitespace-nowrap text-xs font-normal tabular-nums text-muted-foreground/70 select-none"
            >
              {visibleItems.length}
            </span>
          ) : null}
          <span role="status" className="sr-only">
            {isZh
              ? `${visibleItems.length} 项`
              : visibleItems.length === 1
                ? '1 item'
                : `${visibleItems.length} items`}
          </span>
        </>,
        countTarget
      )
    : null

  return (
    <div
      data-orch-activity-inbox="true"
      className={
        fullPage
          ? 'flex h-full min-h-0 flex-1 flex-col bg-background'
          : 'flex min-h-0 flex-1 flex-col'
      }
    >
      {headerActions}
      {headerCount}
      {fullPage ? (
        <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5">
          <div className="flex items-center gap-2">
            <Bell className="size-4 text-muted-foreground" aria-hidden />
            <h2 className="text-sm font-semibold text-foreground">
              {t('appRail.activity', isZh ? '活动通知' : 'Activity')}
            </h2>
            {visibleItems.length > 0 ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {visibleItems.length}
              </span>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={unreadNewsIds.length === 0}
            onClick={handleMarkAllRead}
          >
            <CheckCheck className="size-3.5" />
            {t(
              'auto.components.activity.ActivityPrototypePage.023ff75afe',
              isZh ? '全部标为已读' : 'Mark all read'
            )}
          </Button>
        </div>
      ) : null}
      {hasRows || statusFilter !== 'all' ? (
        <div className="shrink-0 px-2 pt-0.5 pb-1.5">
          <div className="flex h-6 min-w-0 items-center gap-1">
            <Toggle
              variant="chip-filter"
              size="toolbar-compact"
              pressed={unreadsOnly}
              onPressedChange={setUnreadsOnly}
            >
              <MessageSquareDot className="size-3" />
              <span className="truncate">
                {t('activityInbox.unreads', isZh ? '未读' : 'Unreads')}
              </span>
            </Toggle>
            <ActivityInboxStatusFilterMenu
              statusFilter={statusFilter}
              statusLabels={statusLabels}
              onChange={setStatusFilter}
            />
            <div className="ml-auto shrink-0">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Toggle
                    variant="chip-filter"
                    size="icon-toolbar-compact"
                    pressed={searchOpen || searchQuery.length > 0}
                    aria-label={t('activityInbox.search', isZh ? '搜索活动' : 'Search activity')}
                    onPressedChange={(open) => {
                      setSearchOpen(open)
                      if (open) {
                        requestAnimationFrame(() => searchInputRef.current?.focus())
                      } else if (searchQuery) {
                        setSearchQuery('')
                      }
                    }}
                  >
                    <Search className="size-3" />
                  </Toggle>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={4}>
                  {t('activityInbox.search', isZh ? '搜索活动' : 'Search activity')}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
          {searchOpen || searchQuery.length > 0 ? (
            <ActivityInboxSearchField
              inputRef={searchInputRef}
              query={searchQuery}
              onQueryChange={setSearchQuery}
              onEscape={() => {
                setSearchQuery('')
                setSearchOpen(false)
              }}
            />
          ) : null}
        </div>
      ) : null}
      <div
        data-activity-inbox-scroll={readFilter}
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-1.5 pt-1.5 pb-2 outline-none scrollbar-sleek"
      >
        {visibleItems.length > 0 ? (
          <div
            role="list"
            aria-label={t('appRail.activity', 'Activity')}
            className="group/inbox isolate flex flex-col gap-0.5"
          >
            {visibleItems.map((item, idx) => {
              const unread = isOrchNotificationUnread(item, marks, dispatchedReadById)
              const readState = item.todo ? undefined : unread ? 'unread' : 'read'
              return (
                <ActivityInboxRow
                  key={item.id}
                  rowKey={item.id}
                  isFirst={idx === 0}
                  selected={selectedId === item.id}
                  avatar={notificationAvatar(item)}
                  title={item.title}
                  timestamp={item.at}
                  line={item.detail}
                  contextIcon={notificationContextIcon(item)}
                  context={item.context}
                  badge={item.badge}
                  readState={readState}
                  readLabel={
                    item.todo
                      ? undefined
                      : unread
                        ? t('orch.activityInbox.unread', isZh ? '未读' : 'Unread')
                        : t('orch.activityInbox.read', isZh ? '已读' : 'Read')
                  }
                  onOpen={() => handleOpenItem(item)}
                  actions={
                    <>
                      {!item.todo ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={
                            unread
                              ? t('orch.activityInbox.markRead', isZh ? '标为已读' : 'Mark read')
                              : t('orch.activityInbox.markUnread', isZh ? '标为未读' : 'Mark unread')
                          }
                          onClick={(event) => {
                            event.stopPropagation()
                            if (unread) {
                              markOrchNotificationRead(item.id)
                              if (item.dispatchedId) {
                                markWebDispatchedNotificationRead(item.dispatchedId, true)
                              }
                            } else {
                              markOrchNotificationUnread(item.id)
                              if (item.dispatchedId) {
                                markWebDispatchedNotificationRead(item.dispatchedId, false)
                              }
                            }
                          }}
                        >
                          {unread ? (
                            <MailCheck className="size-3" />
                          ) : (
                            <MailOpen className="size-3" />
                          )}
                        </Button>
                      ) : null}
                      {!item.todo ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t(
                            'orch.activityInbox.clearNotification',
                            isZh ? '清除通知' : 'Clear notification'
                          )}
                          onClick={(event) => {
                            event.stopPropagation()
                            handleClearItem(item)
                          }}
                        >
                          <Trash2 className="size-3" />
                        </Button>
                      ) : null}
                    </>
                  }
                />
              )
            })}
          </div>
        ) : (
          <ActivityInboxEmpty
            onClearFilters={hasRows && filtersApplied ? clearFilters : undefined}
            onShowRead={unreadsOnly && hasRows ? () => setUnreadsOnly(false) : undefined}
            detail={t(
              'orch.activityInbox.emptyDetail',
              isZh
                ? '待回答的问题、智能体失败、已完成的任务和结束的后台任务会显示在这里。'
                : 'Open questions, agent failures, completed assignments and finished jobs show up here.'
            )}
          />
        )}
      </div>
    </div>
  )
}
