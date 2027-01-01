import React, { useMemo, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  ArrowUpRight,
  Bell,
  Check,
  CheckCheck,
  CircleCheck,
  Clapperboard,
  Clock,
  Inbox,
  RotateCcw,
  X,
} from 'lucide-react'
import { Button } from './components/ui/button.jsx'
import {
  countPendingNotifications,
  countUnreadNotifications,
  filterNotifications,
  formatNotificationTime,
  isNotificationUnread,
} from './notifications.js'

function EventToneIcon({ type, size = 15 }) {
  if (type === 'changes_requested') return <RotateCcw size={size}/>
  if (['approved', 'confirmed', 'returned'].includes(type)) return <CircleCheck size={size}/>
  return <Clapperboard size={size}/>
}

export function SidebarNotificationButton({ unreadCount = 0, open = false, compact = false, onClick }) {
  const badgeText = unreadCount > 99 ? '99+' : String(unreadCount)
  const label = unreadCount > 0 ? `通知中心（${unreadCount} 条未读）` : '通知中心'
  return (
    <button
      type="button"
      className={'sidebar-notify-entry' + (open ? ' active' : '')}
      aria-label={label}
      aria-expanded={open}
      title={compact ? label : undefined}
      onClick={onClick}
    >
      <Bell size={17}/>
      <span>通知中心</span>
      {unreadCount > 0 && <em className="nav-badge">{badgeText}</em>}
    </button>
  )
}

export function MobileNotificationButton({ unreadCount = 0, open = false, onClick }) {
  const badgeText = unreadCount > 99 ? '99+' : String(unreadCount)
  const label = unreadCount > 0 ? `通知中心（${unreadCount} 条未读）` : '通知中心'
  return (
    <button
      type="button"
      className={'mobile-notify-pill' + (open ? ' active' : '')}
      aria-label={label}
      aria-expanded={open}
      onClick={onClick}
    >
      <Bell size={16}/>
      {unreadCount > 0 && <em className="mobile-notify-badge">{badgeText}</em>}
    </button>
  )
}

export function PersistentToastStack({ items, onOpenItem, onDismiss, onDismissAll }) {
  const [expanded, setExpanded] = useState(false)
  if (!items?.length) return null

  const hasOverflow = items.length > 3
  const visibleItems = hasOverflow && !expanded ? items.slice(0, 3) : items

  return (
    <section className="persistent-toast-stack" aria-label="站内待办与审片提醒" role="region">
      {items.length >= 2 && (
        <div className="persistent-toast-toolbar">
          <span><Bell size={13}/>共 {items.length} 条新动态</span>
          <button
            type="button"
            className="persistent-toast-clear-all"
            onClick={() => onDismissAll(items.map(item => item.key))}
          >
            全部知道了
          </button>
        </div>
      )}
      {visibleItems.map(item => (
        <article
          key={item.key}
          className={'persistent-toast-card tone-' + item.tone}
          role="alertdialog"
          aria-label={`${item.title}：${item.projectName} · ${item.stageKind}`}
        >
          <div className="persistent-toast-head">
            <span className={'persistent-toast-icon tone-' + item.tone}>
              <EventToneIcon type={item.type} size={14}/>
            </span>
            <strong>{item.title}</strong>
            <span className={'notify-status-pill tone-' + item.tone}>{item.statusLabel}</span>
            <button
              type="button"
              className="icon-button persistent-toast-close"
              aria-label="关闭此条提醒"
              onClick={() => onDismiss(item.key)}
            >
              <X size={15}/>
            </button>
          </div>

          <div className="persistent-toast-body">
            <p className="persistent-toast-target">
              <strong>{item.projectName} · {item.stageKind}</strong>
              {item.videoName && <span>{item.videoName}</span>}
            </p>
            <p className="persistent-toast-meta">
              {item.actorName ? `${item.actorName} ${item.actionVerb}` : item.actionVerb}
              {item.timestamp ? ` · ${formatNotificationTime(item.timestamp)}` : ''}
            </p>

            {item.type === 'changes_requested' && (
              <div className="persistent-toast-rework">
                {item.reason && (
                  <p className="persistent-toast-reason" title={item.reason}>
                    <strong>退回原因：</strong>{item.reason}
                  </p>
                )}
                <p className="persistent-toast-deadline">
                  <Clock size={12}/>
                  <span>
                    改稿截止：{item.deadlineLabel || '待定'}
                    {item.reworkOwnerName ? ` · 负责人 ${item.reworkOwnerName}` : ''}
                  </span>
                </p>
              </div>
            )}

            {item.nextNote && <p className="persistent-toast-note">{item.nextNote}</p>}
            {item.type !== 'changes_requested' && item.reason && (
              <p className="persistent-toast-note" title={item.reason}>审核备注：{item.reason}</p>
            )}
          </div>

          <div className="persistent-toast-actions">
            <Button size="sm" variant="ghost" onClick={() => onDismiss(item.key)}>知道了</Button>
            <Button size="sm" onClick={() => onOpenItem(item)}>{item.productionOnly ? '查看项目生产' : '立即去查看'}</Button>
          </div>
        </article>
      ))}

      {hasOverflow && (
        <button
          type="button"
          className="persistent-toast-more"
          onClick={() => setExpanded(value => !value)}
        >
          {expanded ? '收起多余提醒' : `展开其余 ${items.length - 3} 条提醒`}
        </button>
      )}
    </section>
  )
}

export function NotificationCenter({
  open,
  onOpenChange,
  compact = false,
  notifications = [],
  readKeys = [],
  currentUser = null,
  onOpenItem,
  onOpenStudio,
  onMarkRead,
  onMarkAllRead,
}) {
  const [tab, setTab] = useState('all')
  const readSet = useMemo(() => new Set(readKeys), [readKeys])
  const unreadCount = useMemo(
    () => countUnreadNotifications(notifications, readSet, currentUser),
    [notifications, readSet, currentUser]
  )
  const pendingCount = useMemo(
    () => countPendingNotifications(notifications),
    [notifications]
  )
  const visible = useMemo(
    () => filterNotifications(notifications, tab, readSet, currentUser),
    [notifications, tab, readSet, currentUser]
  )

  const emptyMessage = {
    all: '当前还没有审片与协作通知',
    unread: '没有未读通知，所有动态都已查看',
    pending: '当前没有待审核或待改稿的视频',
  }[tab]

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay notify-overlay"/>
        <Dialog.Content className="dialog-content notify-drawer" data-compact={compact ? 'true' : undefined}>
          <div className="notify-drawer-head">
            <div className="notify-drawer-title">
              <Bell size={17}/>
              <Dialog.Title>通知中心</Dialog.Title>
              {unreadCount > 0 && <span className="notify-unread-summary">{unreadCount} 条未读</span>}
            </div>
            <Dialog.Description className="sr-only">
              查看全员审片、终审、退回修改、审核通过和项目生产动态，点击可查看对应审片版本或项目。
            </Dialog.Description>
            <div className="notify-drawer-head-actions">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={unreadCount === 0}
                onClick={onMarkAllRead}
              >
                <CheckCheck size={14}/>全部已读
              </Button>
              <Dialog.Close className="icon-button" aria-label="关闭通知中心">
                <X size={16}/>
              </Dialog.Close>
            </div>
          </div>

          <div className="tabs notify-filter-tabs" role="tablist" aria-label="通知筛选">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'all'}
              className={tab === 'all' ? 'active' : ''}
              onClick={() => setTab('all')}
            >
              全部 <small>{notifications.length}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'unread'}
              className={tab === 'unread' ? 'active' : ''}
              onClick={() => setTab('unread')}
            >
              未读 <small>{unreadCount}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'pending'}
              className={tab === 'pending' ? 'active' : ''}
              onClick={() => setTab('pending')}
            >
              待处理 <small>{pendingCount}</small>
            </button>
          </div>

          <div className="notify-list">
            {visible.length === 0 ? (
              <div className="notify-empty">
                <Inbox size={26}/>
                <p>{emptyMessage}</p>
              </div>
            ) : (
              visible.map(item => {
                const unread = isNotificationUnread(item, readSet, currentUser)
                return (
                  <article
                    key={item.key}
                    className={
                      'notify-card' +
                      (unread ? ' is-unread' : '') +
                      (item.superseded ? ' is-superseded' : '')
                    }
                  >
                    <button
                      type="button"
                      className="notify-card-hit"
                      onClick={() => onOpenItem(item)}
                    >
                      <div className="notify-card-top">
                        {unread && <i className="notify-unread-dot" aria-label="未读"/>}
                        <span className={'notify-status-pill tone-' + item.tone}>
                          {item.statusLabel}
                        </span>
                        <span className="notify-actor">
                          {item.actorName ? `${item.actorName} · ${item.actionVerb}` : item.actionVerb}
                        </span>
                        {item.timestamp && (
                          <time className="notify-time">{formatNotificationTime(item.timestamp)}</time>
                        )}
                      </div>

                      <div className="notify-card-subject">
                        <strong>{item.projectName} · {item.stageKind}</strong>
                        {item.videoName && <span>{item.videoName}</span>}
                      </div>

                      {item.type === 'changes_requested' && (
                        <div className="notify-rework-box">
                          <p className="notify-rework-reason">
                            <strong>退回原因：</strong>{item.reason || '请按审片批注修改'}
                          </p>
                          <p className="notify-rework-deadline">
                            <Clock size={12}/>
                            <span>
                              改稿截止：{item.deadlineLabel || '待定'}
                              {item.reworkOwnerName ? ` · 负责人 ${item.reworkOwnerName}` : ''}
                            </span>
                          </p>
                        </div>
                      )}

                      {item.nextNote && <p className="notify-approve-note">{item.nextNote}</p>}
                      {item.type !== 'changes_requested' && item.reason && (
                        <p className="notify-approve-note">审核备注：{item.reason}</p>
                      )}
                    </button>

                    <div className="notify-card-foot">
                      <button
                        type="button"
                        className="notify-jump-link"
                        onClick={() => onOpenItem(item)}
                      >
                        <span>{item.videoAvailable ? '定位到审片版本' : item.productionOnly ? '查看项目生产' : '打开项目协作'}</span>
                        <ArrowUpRight size={13}/>
                      </button>
                      {item.videoAvailable && onOpenStudio && (
                        <button
                          type="button"
                          className="notify-secondary-btn"
                          onClick={() => onOpenStudio(item)}
                        >
                          {item.studioStep === 'production' ? '项目生产' : '项目协作'}
                        </button>
                      )}
                      {unread && (
                        <button
                          type="button"
                          className="notify-secondary-btn is-mark-read"
                          onClick={() => onMarkRead(item.key)}
                        >
                          <Check size={12}/>标为已读
                        </button>
                      )}
                    </div>
                  </article>
                )
              })
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
