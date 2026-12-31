'use client'
import { useQueryClient } from '@tanstack/react-query'
import { useState, useTransition } from 'react'
import { PackagePlus, Search } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog'
import {
  catalogSchema,
  type Picked,
  type Product,
  skuKey,
  customerPrice,
  ref,
  totals,
  usd,
} from '../Lib/model'
import { searchParts, requestParts } from '../Actions/orders'

type Catalog = NonNullable<Awaited<ReturnType<typeof searchParts>>['data']>
type Props = { workId: string | null; busy?: boolean; label?: string }
export function OrderDialog({ workId, busy, label }: Props) {
  const t = useTranslations('integrations.partsOrders')
  const router = useRouter()
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [pending, run] = useTransition()
  const [catalog, setCatalog] = useState<Catalog>()
  const [term, setTerm] = useState('')
  const [purpose, setPurpose] = useState('')
  const [cart, setCart] = useState<Picked[]>([])
  const [id, setId] = useState('')
  const [error, setError] = useState('')
  const title = workId ? t('add') : t('supplies')
  const demo = catalog?.mode === 'demo'
  const results =
    catalog?.parts.filter(
      (p) =>
        !demo ||
        term
          .toLowerCase()
          .trim()
          .split(/\s+/)
          .every((s) =>
            [p.productDesc, p.productID, p.brandID, p.category].join(' ').toLowerCase().includes(s)
          )
    ) ?? []
  const total = catalog && totals(cart, catalog.pricing)
  function perform(task: () => Promise<void>) {
    setError('')
    run(async () => {
      try {
        await task()
      } catch {
        setError(t('failed'))
      }
    })
  }
  function search(q: string, initial = false) {
    perform(async () => {
      const r = await client.fetchQuery({
        queryKey: ['parts-orders', workId, q, crypto.randomUUID()],
        queryFn: () => searchParts({ workId, term: q }),
        retry: false,
        gcTime: 0,
        staleTime: 0,
      })
      if (!r.data) return setError(r.error || t('failed'))
      if (!initial && catalog?.stamp !== r.data.stamp) {
        setCart([])
        setError(t('changed'))
      }
      setCatalog(catalogSchema.parse(r.data))
    })
  }
  function begin() {
    setId(crypto.randomUUID())
    setOpen(true)
    setCatalog(undefined)
    setCart([])
    setTerm('')
    setPurpose('')
    search('', true)
  }
  function pick(p: Product, quantity: number) {
    const key = skuKey(p)
    setCart((old) => [
      ...old.filter((x) => skuKey(x) !== key),
      ...(quantity ? [{ ...p, quantity }] : []),
    ])
  }
  function submit() {
    if (!catalog || busy || pending) return
    perform(async () => {
      const r = await requestParts({ id, workId, stamp: catalog.stamp, parts: cart, purpose })
      if (!r.data) return setError(r.error || t('failed'))
      setOpen(false)
      toast.success(t('requested', { ref: ref(r.data.id) }))
      router.refresh()
    })
  }
  return (
    <>
      <Button
        type="button"
        variant={workId ? 'outline' : 'default'}
        size="sm"
        disabled={busy}
        onClick={begin}
        aria-label={label || title}
        title={busy ? t('saveFirst') : title}
        className={label ? 'h-auto w-full justify-start whitespace-normal text-left' : ''}
      >
        <PackagePlus className="size-4" />
        <span className={workId && !label ? 'hidden lg:inline' : ''}>{label || title}</span>
      </Button>
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!pending) setOpen(value)
        }}
      >
        <DialogContent className="sm:max-w-3xl" closeDisabled={pending}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {catalog && <strong>{t(catalog.mode)} · </strong>}
              {catalog?.work && (
                <>
                  {catalog.work.label} · {catalog.work.vehicle}
                  <br />
                </>
              )}
              {workId ? t('invoiceHint') : t('supplyHint')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            {catalog && (
              <>
                {catalog.rejected.map((item) => (
                  <p
                    key={item.id}
                    className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive"
                  >
                    <Link
                      className="underline"
                      href={'/parts-orders?workOrder=' + encodeURIComponent(workId ?? '')}
                    >
                      {ref(item.id)} · {t('rejected')}
                    </Link>{' '}
                    · {item.note}
                    <br />
                    {t('retained')}
                  </p>
                ))}
                {!workId && (
                  <label className="block space-y-1 text-sm">
                    {t('purpose')}
                    <Input
                      maxLength={240}
                      value={purpose}
                      onChange={(e) => setPurpose(e.target.value)}
                      disabled={pending}
                    />
                  </label>
                )}
                {workId && (
                  <p className="text-sm text-muted-foreground">
                    {t('pricing')} · {t(catalog.pricing.basis)} · {catalog.pricing.percent}%
                  </p>
                )}
                <div className="flex gap-2">
                  <Input
                    type="search"
                    maxLength={80}
                    aria-label={t('search')}
                    placeholder={demo ? t('search') : t('number')}
                    value={term}
                    disabled={pending}
                    onChange={(e) => setTerm(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (!demo && term.trim()) search(term)
                      }
                    }}
                  />
                  {!demo && (
                    <Button
                      type="button"
                      aria-label={t('search')}
                      disabled={pending || !term.trim()}
                      onClick={() => search(term)}
                    >
                      <Search className="size-4" />
                    </Button>
                  )}
                </div>
                {results.length === 0 && (
                  <p className="py-4 text-center text-sm text-muted-foreground">
                    {demo || term ? t('empty') : t('number')}
                  </p>
                )}
                <ul className="divide-y">
                  {results.map((p) => {
                    const key = skuKey(p)
                    const sell = customerPrice(p, catalog.pricing)
                    const selected = cart.find((x) => skuKey(x) === key)
                    const missing = !!workId && sell === null
                    return (
                      <li
                        key={key}
                        className="flex items-center justify-between gap-3 py-3 text-sm"
                      >
                        <div className="min-w-0 break-words">
                          <p className="font-medium">{p.productDesc}</p>
                          <p className="text-xs text-muted-foreground">
                            {p.brandID} · {p.productID} · {t('stock', { count: p.quantityAvail })}
                          </p>
                          <p className="mt-1 tabular-nums">
                            {t('cost')} {usd(p.price)}
                            {workId && (
                              <>
                                {' '}
                                · {t('list')} {p.listPrice ? usd(p.listPrice) : '—'} ·{' '}
                                <b>{sell === null ? t('missing') : t('sell') + ' ' + usd(sell)}</b>
                              </>
                            )}
                            {!!p.corePrice && (
                              <>
                                {' '}
                                · {t('core')} {usd(p.corePrice)}
                              </>
                            )}
                          </p>
                        </div>
                        <Button
                          type="button"
                          variant={selected ? 'secondary' : 'outline'}
                          size="sm"
                          disabled={
                            pending ||
                            !p.quantityAvail ||
                            missing ||
                            (!selected && cart.length >= 30)
                          }
                          onClick={() => pick(p, selected ? 0 : 1)}
                        >
                          {selected ? t('remove') : t('pick')}
                        </Button>
                      </li>
                    )
                  })}
                </ul>
                {cart.length > 0 && (
                  <div className="space-y-2 rounded-lg bg-muted p-3 text-sm">
                    <h3 className="font-semibold">{t('selected')}</h3>
                    {cart.map((p) => (
                      <div key={skuKey(p)} className="flex flex-wrap items-center gap-2">
                        <span className="flex-1">{p.productID}</span>
                        <Input
                          className="w-20 bg-background"
                          type="number"
                          aria-label={t('qty', { sku: p.productID })}
                          disabled={pending}
                          min={1}
                          max={Math.min(1000, p.quantityAvail)}
                          value={p.quantity || ''}
                          onChange={(e) => {
                            const n = Number(e.target.value)
                            setCart((old) =>
                              old.map((x) => (skuKey(x) === skuKey(p) ? { ...x, quantity: n } : x))
                            )
                          }}
                        />
                        <span className="text-xs">/ {p.quantityAvail}</span>
                        <Button
                          type="button"
                          size="sm"
                          disabled={pending}
                          variant="ghost"
                          onClick={() => pick(p, 0)}
                        >
                          {t('remove')}
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            {pending && !catalog && <p role="status">{t('loading')}</p>}
            <Link
              className="text-sm underline"
              href={
                workId ? '/parts-orders?workOrder=' + encodeURIComponent(workId) : '/parts-orders'
              }
            >
              {t('queue')}
            </Link>
          </DialogBody>
          <DialogFooter className="flex-col sm:flex-col">
            {(error || busy) && (
              <p role="alert" className="text-sm text-destructive">
                {busy ? t('saveFirst') : error}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm tabular-nums">
                {total && cart.length > 0 && (
                  <>
                    {t('cost')} {usd(total.cost)}
                    {workId && (
                      <>
                        {' '}
                        ·{' '}
                        <strong>
                          {t('invoice')} {usd(total.sell)}
                        </strong>
                      </>
                    )}
                  </>
                )}
              </div>
              <Button
                type="button"
                onClick={submit}
                disabled={
                  pending ||
                  busy ||
                  !cart.length ||
                  (!workId && !purpose.trim()) ||
                  cart.some(
                    (p) =>
                      !Number.isInteger(p.quantity) ||
                      p.quantity < 1 ||
                      p.quantity > Math.min(p.quantityAvail, 1000)
                  )
                }
              >
                {workId ? t('request') : t('requestSupply')}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
