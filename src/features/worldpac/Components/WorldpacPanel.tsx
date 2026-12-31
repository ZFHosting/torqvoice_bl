'use client'
import { useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { roundMoney } from '@/lib/money'
import { Button } from '@/components/ui/button'
import { OrderDialog } from '@/features/parts-orders/Components/OrderDialog'
import { Input } from '@/components/ui/input'
import { recentSessions, documents, reviewCatalog, startCatalog } from '../Actions/catalog'
import { importParts } from '../Actions/importParts'
import { useConfirm } from '@/components/confirm-dialog'
import { DemoCatalog } from '@/features/worldpac-demo/Components/DemoCatalog'

type Data<T extends (...args: never[]) => Promise<{ data?: unknown }>> = NonNullable<
  Awaited<ReturnType<T>>['data']
>
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export function WorldpacPanel({
  demo = false,
  managed = false,
}: {
  demo?: boolean
  managed?: boolean
}) {
  const t = useTranslations('integrations.worldpacPanel')
  const td = useTranslations('integrations.worldpacDemo')
  const confirm = useConfirm()
  const [pending, run] = useTransition()
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<Data<typeof documents>>([])
  const [session, setSession] = useState<{
    label: string
    production: boolean
    url: string
    remoteId: string
  } | null>(null)
  const [review, setReview] = useState<Data<typeof reviewCatalog> | null>(null)
  const [recent, setRecent] = useState<Data<typeof recentSessions>>([])
  const [notice, setNotice] = useState('')
  function failure(result: { error?: string; forbidden?: boolean }) {
    if (result.forbidden) return setNotice(t('forbidden'))
    if (result.error === 'Document changed') return setNotice(t('stale'))
    if (result.error === 'Worldpac requires USD') return setNotice(t('currency'))
    if (result.error === 'Expired') return setNotice(t('expired'))
    if (result.error === 'Worldpac session failed') return setNotice(t('sessionFailed'))
    if (result.error === 'Export not available' || result.error === 'Already imported')
      return setNotice(t('checkAgain'))
    setNotice(t('failed'))
  }
  function perform(task: () => Promise<void>) {
    setNotice('')
    run(async () => {
      try {
        await task()
      } catch {
        setNotice(t('failed'))
      }
    })
  }
  return (
    <section
      aria-label={t('title')}
      className="min-w-0 space-y-4 rounded-lg border p-4 break-words sm:p-5"
    >
      <h2 className="text-lg font-semibold">{t('title')}</h2>
      <p className="text-sm text-muted-foreground">{demo ? td('help') : t('help')}</p>
      {!session ? (
        <>
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault()
              perform(async () => {
                const r = await documents(search)
                if (!r.data) return failure(r)
                setResults(r.data)
                if (!r.data.length) setNotice(t('empty'))
              })
            }}
          >
            <Input
              aria-label={t('search')}
              placeholder={t('search')}
              maxLength={80}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <Button disabled={pending} type="submit">
              {t('find')}
            </Button>
          </form>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() =>
              perform(async () => {
                const r = await recentSessions()
                if (!r.data) return failure(r)
                setRecent(r.data)
                if (!r.data.length) setNotice(t('none'))
              })
            }
          >
            {t('recent')}
          </Button>
          {recent.map((d) => (
            <Button
              key={d.remoteId}
              variant="ghost"
              className="h-auto w-full justify-start whitespace-normal break-all text-left"
              type="button"
              disabled={pending}
              onClick={() =>
                perform(async () => {
                  const r = await reviewCatalog(d.remoteId)
                  if (!r.data) return failure(r)
                  setReview(r.data)
                  setSession({
                    url: '',
                    remoteId: d.remoteId,
                    production: d.production,
                    label: t(d.kind) + ' · ' + d.label,
                  })
                })
              }
            >
              {t(d.kind)} · {d.label} · {d.ref.slice(0, 8)}
            </Button>
          ))}
          <div className="max-h-72 overflow-auto">
            {results.map((d) =>
              managed && d.kind === 'work' ? (
                <OrderDialog
                  key={d.kind + d.id}
                  workId={d.id}
                  label={t(d.kind) + ' · ' + d.label}
                />
              ) : (
                <Button
                  className="h-auto w-full justify-start whitespace-normal break-all text-left"
                  variant="ghost"
                  type="button"
                  disabled={pending}
                  key={d.kind + d.id}
                  onClick={() =>
                    perform(async () => {
                      const r = await startCatalog({ kind: d.kind, id: d.id })
                      if (!r.data) return failure(r)
                      setReview(null)
                      setSession({ ...r.data, label: t(d.kind) + ' · ' + d.label })
                    })
                  }
                >
                  {t(d.kind)} · {d.label}
                </Button>
              )
            )}
          </div>
        </>
      ) : (
        <>
          <p className="font-medium">{session.label}</p>
          <p>{demo ? td('session') : session.production ? t('live') : t('qa')}</p>
          <div className="flex flex-wrap gap-2">
            {session.url && (
              <Button asChild>
                <a href={session.url} rel="noopener noreferrer" target="_blank">
                  {t('open')}
                </a>
              </Button>
            )}
            <Button
              type="button"
              disabled={pending}
              variant="outline"
              onClick={() =>
                perform(async () => {
                  const r = await reviewCatalog(session.remoteId)
                  if (!r.data) return failure(r)
                  setReview(r.data)
                  if (!r.data.lines.length && !r.data.order) setNotice(t('waiting'))
                })
              }
            >
              {t('refresh')}
            </Button>
            <Button
              type="button"
              disabled={pending}
              variant="ghost"
              onClick={() => {
                setReview(null)
                setSession(null)
                setNotice('')
                setResults([])
                setRecent([])
              }}
            >
              {t('reset')}
            </Button>
          </div>
          {demo && !review?.hash && (
            <DemoCatalog
              sessionKey={session.remoteId}
              onExported={() =>
                perform(async () => {
                  const r = await reviewCatalog(session.remoteId)
                  if (!r.data) return failure(r)
                  setReview(r.data)
                })
              }
            />
          )}
          {review?.order && (
            <div className="rounded border p-3">
              {t('order')} {review.order.orderID} · {review.order.statusDescription}
              {review.order.orderLines.map((p, i) => (
                <p key={p.productID + String(i)}>
                  {p.quantity} × {p.productID} · {p.statusDescription}
                </p>
              ))}
            </div>
          )}
          {review && review.availability.length > 0 && (
            <div className="rounded-lg bg-muted p-3 text-sm">
              <p className="font-medium">{t('availability')}</p>
              {review.availability.map((p, i) => (
                <div className="flex flex-wrap gap-x-3" key={p.partNumber + String(i)}>
                  <span>{p.partNumber}</span>
                  <span>{t('requested', { quantity: p.quantity })}</span>
                  {p.available != null && (
                    <span
                      className={p.available < p.quantity ? 'font-medium text-destructive' : ''}
                    >
                      {t('available', { quantity: p.available })}
                    </span>
                  )}
                  {p.list != null && (
                    <span>
                      {t('list')} {usd.format(p.list)}
                    </span>
                  )}
                  {p.mismatch && (
                    <p role="alert" className="w-full font-medium text-destructive">
                      {t('mismatch', {
                        supplied: usd.format(p.mismatch.supplied),
                        calculated: usd.format(p.mismatch.calculated),
                      })}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
          {review?.lines.map((p, i) => (
            <div className="border-t py-2" key={p.partNumber + String(i)}>
              <p>
                {p.partNumber} · {p.name}
              </p>
              <p className="text-sm">
                {t('cost')} {usd.format(p.unitCost)} + {p.markupPercent}% · {p.quantity} ×{' '}
                {usd.format(p.unitPrice)} = {usd.format(p.total)}
              </p>
            </div>
          ))}
          {review && review.lines.length > 0 && (
            <p className="font-semibold">
              {t('subtotal')}{' '}
              {usd.format(roundMoney(review.lines.reduce((sum, line) => sum + line.total, 0)))}
            </p>
          )}
          {review?.imported ? (
            <p>{t('done')}</p>
          ) : (
            review?.hash && (
              <Button
                type="button"
                className="h-auto whitespace-normal"
                disabled={pending}
                onClick={async () => {
                  if (
                    demo &&
                    !(await confirm({
                      title: td('confirmTitle'),
                      description: td('confirmText', { document: session.label }),
                      confirmLabel: td('confirm'),
                    }))
                  )
                    return
                  perform(async () => {
                    if (!review.hash) return
                    const r = await importParts(session.remoteId, review.hash)
                    if (!r.success) return failure(r)
                    setReview({ ...review, imported: true })
                  })
                }}
              >
                {t('apply')}
              </Button>
            )
          )}
        </>
      )}
      <p role="status">{pending ? t('busy') : notice}</p>
    </section>
  )
}
