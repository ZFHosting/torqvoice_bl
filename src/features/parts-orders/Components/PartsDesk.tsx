'use client'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useTranslations, useFormatter } from 'next-intl'
import { Check, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useConfirm } from '@/components/confirm-dialog'
import { decideParts, placeParts } from '../Actions/orders'
import {
  type Order,
  type Status,
  canDecide,
  mayReconcile,
  customerPrice,
  ref,
  skuKey,
  statuses,
  totals,
  usd,
} from '../Lib/model'
import { OrderDialog } from './OrderDialog'
import { type Desk, PolicyForm, selectClass } from './PolicyForm'

type Action = Parameters<typeof decideParts>[0]['action'] | 'place'
type Task = (orders: Order[], action: Action, note?: string, receipt?: string) => void
const money = (o: Order) => totals(o.parts, o.pricing)
const permitted = (desk: Desk, o: Order) => !!desk.policy && canDecide(desk.viewer, o, desk.policy)
function Purchase({
  order: o,
  desk,
  pending,
  perform,
}: {
  order: Order
  desk: Desk
  pending: boolean
  perform: Task
}) {
  const t = useTranslations('integrations.partsOrders')
  const format = useFormatter()
  const [note, setNote] = useState('')
  const [receipt, setReceipt] = useState('')
  const buyer = permitted(desk, o)
  const mine = desk.viewer.actor.id === o.author.id
  const open = buyer && (o.state === 'pending' || o.state === 'approved')
  const rejected = mine && o.state === 'rejected'
  const reconcile = buyer && mayReconcile(o, desk.now)
  const last = o.history.at(-1)
  const canPlace =
    o.mode === desk.mode &&
    (o.mode !== 'live' || desk.liveAllowed) &&
    o.approvedRole === desk.policy?.[o.kind]
  const button = (action: Action, disabled = false, primary = false) => (
    <Button
      type="button"
      size="sm"
      disabled={pending || disabled}
      variant={primary ? 'default' : 'outline'}
      onClick={() => perform([o], action, note.trim(), receipt.trim())}
    >
      {action === 'place' && o.mode === 'demo' ? t('simulate') : t(action)}
    </Button>
  )
  return (
    <article className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-mono">{ref(o.id)}</span> · {t(o.mode)}
            <span
              className={
                'rounded-full px-2 py-1 font-medium ' +
                (o.state === 'rejected' || o.state === 'review'
                  ? 'bg-destructive/10 text-destructive'
                  : o.state === 'pending'
                    ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                    : 'bg-muted')
              }
            >
              {t(o.state)}
            </span>
          </div>
          {o.work ? (
            <Link
              className="block font-semibold text-primary underline-offset-4 hover:underline"
              href={'/vehicles/' + o.work.vehicleId + '/service/' + o.work.id}
            >
              {o.work.label} · {o.work.vehicle}
            </Link>
          ) : (
            <h2 className="font-semibold">
              {t('shop')} · {o.purpose}
            </h2>
          )}
          <p className="text-xs text-muted-foreground">
            {o.author.name} ·{' '}
            {format.dateTime(new Date(o.created), {
              dateStyle: 'medium',
              timeStyle: 'short',
              timeZone: desk.timeZone,
            })}
          </p>
        </div>
        <div className="tabular-nums sm:text-right">
          <p className="text-base font-semibold">
            {t('cost')} {usd(money(o).cost)}
          </p>
          {o.work && (
            <p className="text-xs text-muted-foreground">
              {t('invoice')} {usd(money(o).sell)} · {t(o.pricing.basis)} · {o.pricing.percent}%
            </p>
          )}
        </div>
      </div>
      <ul className="divide-y rounded-md bg-muted/50 px-3">
        {o.parts.map((p) => (
          <li key={skuKey(p)} className="flex flex-wrap justify-between gap-x-3 py-2">
            <span>
              {p.quantity} × {p.brandID} {p.productDesc}{' '}
              <span className="text-xs text-muted-foreground">{p.productID}</span>
            </span>
            <span className="text-xs tabular-nums">
              {t('cost')} {usd(p.price)}
              {o.work && (
                <>
                  {' '}
                  · {t('list')} {p.listPrice ? usd(p.listPrice) : '—'} · {t('sell')}{' '}
                  {usd(customerPrice(p, o.pricing) ?? 0)}
                </>
              )}
              {!!p.corePrice && (
                <>
                  {' '}
                  · {t('core')} {usd(p.corePrice)}
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
      {o.receipt && (
        <p className="break-all">
          {t('reference')} · {o.receipt}
        </p>
      )}
      {last?.note && (
        <p className="break-words font-medium">
          {last.by.name} · {last.note}
        </p>
      )}
      {o.state === 'rejected' && o.work && <p className="text-destructive">{t('retained')}</p>}
      {(o.state === 'review' || o.state === 'submitting') && (
        <p className="text-destructive">{t('verify')}</p>
      )}
      {open && o.state === 'approved' && !canPlace && <p>{t('blocked')}</p>}
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">{t('history')}</summary>
        <ol className="mt-2 space-y-1 text-xs">
          {o.history.map((h) => (
            <li key={h.at + h.state} className="break-words">
              {format.dateTime(new Date(h.at), {
                dateStyle: 'short',
                timeStyle: 'short',
                timeZone: desk.timeZone,
              })}{' '}
              · {h.by.name} · {t(h.state)} {h.note}
            </li>
          ))}
        </ol>
      </details>
      {(open || rejected || reconcile) && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="min-w-44 flex-1"
            aria-label={t('note')}
            placeholder={open ? t('reason') : t('note')}
            value={note}
            maxLength={500}
            disabled={pending}
            onChange={(e) => setNote(e.target.value)}
          />
          {open && (
            <>
              {button('reject', !note.trim())}
              {o.state === 'pending'
                ? button('approve', false, true)
                : button('place', !canPlace, true)}
            </>
          )}
          {rejected && (
            <>
              {button('resolve', !note.trim())}
              {button('resubmit', !note.trim(), true)}
            </>
          )}
          {reconcile && (
            <>
              <Input
                className="max-w-52"
                aria-label={t('reference')}
                placeholder={t('reference')}
                value={receipt}
                onChange={(e) => setReceipt(e.target.value)}
                maxLength={256}
              />
              {button('cancel', !note.trim())}
              {button('confirm', !note.trim() || !receipt.trim())}
            </>
          )}
        </div>
      )}
    </article>
  )
}

export function PartsDesk({ desk, workId }: { desk: Desk; workId?: string }) {
  const t = useTranslations('integrations.partsOrders')
  const router = useRouter()
  const confirm = useConfirm()
  const [filter, setFilter] = useState<Status | 'all'>('all')
  const [kind, setKind] = useState('all')
  const [query, setQuery] = useState('')
  const [pending, run] = useTransition()
  const { orders, viewer, policy } = desk
  const visible = orders.filter(
    (o) =>
      (!workId || o.work?.id === workId) &&
      (kind === 'all' || o.kind === kind) &&
      (filter === 'all' || o.state === filter) &&
      [
        o.id,
        ref(o.id),
        o.author.name,
        o.work?.label,
        o.work?.vehicle,
        o.purpose,
        o.receipt,
        ...o.parts.flatMap((p) => [p.productID, p.productDesc, p.brandID]),
      ]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase().trim())
  )
  const priority: Record<Status, number> = {
    review: 0,
    pending: 1,
    rejected: 2,
    approved: 3,
    submitting: 4,
    ordered: 5,
    resolved: 6,
  }
  visible.sort((a, b) => priority[a.state] - priority[b.state])
  const batch = visible.filter((o) => o.state === 'pending' && permitted(desk, o))
  const perform: Task = async (group, action, note = '', receipt = '') => {
    if (pending || !group.length) return
    const first = group[0]
    const total = usd(group.reduce((sum, o) => sum + money(o).cost, 0))
    const title =
      action === 'approve' && group.length > 1
        ? t('bulk', { count: group.length })
        : action === 'place' && first.mode === 'demo'
          ? t('simulate')
          : t(action)
    const description =
      action === 'place'
        ? t('confirmOrder', { mode: t(first.mode), ref: ref(first.id), amount: total })
        : action === 'approve'
          ? t('confirmApproval', { count: group.length, amount: total })
          : t('confirmChange', { ref: ref(first.id), note })
    if (!(await confirm({ title, description, confirmLabel: title }))) return
    run(async () => {
      try {
        let done = 0
        let error = ''
        for (const o of group) {
          const ticket = { id: o.id, revision: o.revision }
          const r =
            action === 'place'
              ? await placeParts(ticket)
              : await decideParts({ ...ticket, action, note, receipt: receipt || undefined })
          if (r.data?.state === 'review') error = t('verify')
          else if (r.success) done++
          else error = r.error || t('failed')
        }
        if (error) toast.error(t('processed', { count: done }) + ' ' + error)
        else toast.success(t('processed', { count: done }))
        router.refresh()
      } catch {
        toast.error(t('failed'))
        router.refresh()
      }
    })
  }
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">
            {desk.mode ? t(desk.mode) : t('offline')} ·{' '}
            {t('summary', {
              pending: orders.filter((o) => o.state === 'pending').length,
              approved: orders.filter((o) => o.state === 'approved').length,
            })}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            aria-label={t('refresh')}
            disabled={pending}
            onClick={() => router.refresh()}
          >
            <RefreshCw className="size-4" />
          </Button>
          {viewer.supplies && policy && desk.mode && <OrderDialog workId={null} />}
        </div>
      </div>
      {viewer.owner && <PolicyForm desk={desk} />}
      {!policy && !viewer.owner && <p>{t('setup')}</p>}
      {policy && (
        <>
          <p className="text-sm text-muted-foreground">{t('how')}</p>
          {workId && (
            <Link href="/parts-orders" className="text-sm underline">
              {t('showAll')}
            </Link>
          )}
          <div className="flex flex-wrap gap-2">
            <Input
              className="min-w-44 flex-1"
              type="search"
              aria-label={t('filter')}
              placeholder={t('filter')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <select
              className={selectClass}
              aria-label={t('type')}
              value={kind}
              onChange={(e) => setKind(e.target.value)}
            >
              <option value="all">{t('allTypes')}</option>
              <option value="work">{t('work')}</option>
              <option value="supplies">{t('shop')}</option>
            </select>
            <select
              className={selectClass}
              aria-label={t('status')}
              value={filter}
              onChange={(e) => setFilter(e.target.value as Status | 'all')}
            >
              <option value="all">{t('all')}</option>
              {statuses.map((s) => (
                <option key={s} value={s}>
                  {t(s)}
                </option>
              ))}
            </select>
            {batch.length > 0 && (
              <Button disabled={pending} onClick={() => perform(batch, 'approve')}>
                <Check />
                {t('bulk', { count: batch.length })}
              </Button>
            )}
          </div>
          {!visible.length && (
            <p className="rounded-lg border border-dashed p-8 text-center text-muted-foreground">
              {t('nothing')}
            </p>
          )}
          {visible.map((o) => (
            <Purchase
              key={o.id + o.revision}
              order={o}
              desk={desk}
              pending={pending}
              perform={perform}
            />
          ))}
        </>
      )}
    </>
  )
}
