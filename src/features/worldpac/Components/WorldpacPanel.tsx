'use client'
import { useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { recentSessions, documents, reviewCatalog, startCatalog } from '../Actions/catalog'
import { importParts } from '../Actions/importParts'

type Data<T extends (...args: never[]) => Promise<{ data?: unknown }>> = NonNullable<
  Awaited<ReturnType<T>>['data']
>
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export function WorldpacPanel() {
  const t = useTranslations('integrations.worldpacPanel')
  const [pending, run] = useTransition()
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<Data<typeof documents>>([])
  const [session, setSession] = useState<(Data<typeof startCatalog> & { label: string }) | null>(
    null
  )
  const [review, setReview] = useState<Data<typeof reviewCatalog> | null>(null)
  const [recent, setRecent] = useState<Data<typeof recentSessions>>([])
  const [notice, setNotice] = useState('')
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
    <section className="space-y-4 rounded-lg border p-5">
      <h2 className="text-lg font-semibold">{t('title')}</h2>
      <p className="text-sm text-muted-foreground">{t('help')}</p>
      {!session ? (
        <>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              perform(async () => {
                const r = await documents(search)
                if (!r.data) throw new Error()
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
                if (!r.data) throw new Error()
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
              className="block w-full truncate text-left"
              type="button"
              disabled={pending}
              onClick={() =>
                perform(async () => {
                  const r = await reviewCatalog(d.remoteId)
                  if (!r.data) throw new Error()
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
            {results.map((d) => (
              <Button
                className="block w-full truncate text-left"
                variant="ghost"
                type="button"
                disabled={pending}
                key={d.kind + d.id}
                onClick={() =>
                  perform(async () => {
                    const r = await startCatalog({ kind: d.kind, id: d.id })
                    if (!r.data) throw new Error()
                    setSession({ ...r.data, label: t(d.kind) + ' · ' + d.label })
                  })
                }
              >
                {t(d.kind)} · {d.label}
              </Button>
            ))}
          </div>
        </>
      ) : (
        <>
          <p className="font-medium">{session.label}</p>
          <p>{session.production ? t('live') : t('qa')}</p>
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
                  if (!r.data) throw new Error()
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
          {review?.imported ? (
            <p>{t('done')}</p>
          ) : (
            review?.hash && (
              <Button
                type="button"
                disabled={pending}
                onClick={() =>
                  perform(async () => {
                    if (!review.hash) return
                    const r = await importParts(session.remoteId, review.hash)
                    if (!r.success) throw new Error()
                    setReview({ ...review, imported: true })
                  })
                }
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
