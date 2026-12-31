'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { roundMoney } from '@/lib/money'
import { demoCatalog, exportDemoParts } from '../Actions/demoCatalog'

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

/** Stands where the speedDIAL link would be: pick parts from the local file, then export them for review. */
export function DemoCatalog({
  sessionKey,
  onExported,
}: {
  sessionKey: string
  onExported: () => void
}) {
  const t = useTranslations('integrations.worldpacDemo')
  const [pending, run] = useTransition()
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<Record<string, number>>({})
  const [error, setError] = useState('')
  // Leaving the session mid-export must not open its review over the next document.
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])
  const { data, isPending } = useQuery({
    queryKey: ['worldpac-demo', sessionKey],
    queryFn: () => demoCatalog(sessionKey),
    refetchOnWindowFocus: false,
  })
  if (isPending) return <p role="status">{t('loading')}</p>
  const catalog = data?.data
  if (!catalog)
    return <p role="alert">{data?.error === 'Expired' ? t('expired') : t('unavailable')}</p>
  if (!catalog.generated) return <p role="alert">{t('missing')}</p>
  if (!catalog.vin) return <p role="alert">{t('noVin')}</p>
  if (!catalog.parts.length) return <p role="alert">{t('noParts', { vin: catalog.vin })}</p>

  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  const shown = catalog.parts.filter((p) => {
    const text = [p.productDesc, p.brandID, p.category, p.productID].join(' ').toLowerCase()
    return words.every((w) => text.includes(w))
  })
  const chosen = catalog.parts.filter((p) => p.productID in picked)
  const total = roundMoney(
    chosen.reduce((sum, p) => sum + (p.sellPrice + p.corePrice) * (picked[p.productID] || 0), 0)
  )
  const valid = chosen.every((p) => {
    const n = picked[p.productID]
    return Number.isInteger(n) && n >= 1 && n <= 1000
  })

  return (
    <div className="space-y-3">
      <p className="text-sm">
        {t('vehicle', { vehicle: catalog.vehicle ?? '', vin: catalog.vin, markup: catalog.markup })}
      </p>
      <Input
        type="search"
        aria-label={t('search')}
        placeholder={t('search')}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <ul className="max-h-[60vh] divide-y overflow-auto rounded-lg border">
        {shown.map((p) => {
          const out = p.quantityAvail < 1
          const on = p.productID in picked
          return (
            <li key={p.productID} className="flex items-start gap-3 p-3">
              <Checkbox
                className="mt-1"
                aria-label={t('select', { part: p.brandID + ' ' + p.productDesc })}
                disabled={out || pending}
                checked={on}
                onCheckedChange={(checked) =>
                  setPicked(({ [p.productID]: _dropped, ...rest }) =>
                    checked ? { ...rest, [p.productID]: p.quantityReq } : rest
                  )
                }
              />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium">
                  {p.brandID} {p.productDesc}
                </p>
                <p className="text-xs text-muted-foreground">
                  {p.productID} · {p.category}
                </p>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                  <span>
                    {t('cost')} {usd.format(p.price)}
                  </span>
                  <span>
                    {t('list')} {usd.format(p.listPrice)}
                  </span>
                  <span className="font-medium">
                    {t('sell')} {usd.format(p.sellPrice)}
                  </span>
                  {p.corePrice > 0 && (
                    <span>
                      {t('core')} {usd.format(p.corePrice)}
                    </span>
                  )}
                  <Badge
                    variant={out ? 'destructive' : p.quantityAvail < 4 ? 'outline' : 'secondary'}
                  >
                    {out ? t('out') : t('stock', { quantity: p.quantityAvail })}
                  </Badge>
                </div>
              </div>
              <Input
                type="number"
                inputMode="numeric"
                min={1}
                max={1000}
                className="w-20 shrink-0"
                aria-label={t('quantity', { part: p.productID })}
                disabled={!on || pending}
                value={on ? picked[p.productID] || '' : p.quantityReq}
                onChange={(e) =>
                  setPicked({ ...picked, [p.productID]: Number(e.target.value) || 0 })
                }
              />
            </li>
          )
        })}
      </ul>
      {!shown.length && <p>{t('noMatch')}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          disabled={pending || !chosen.length || !valid}
          onClick={() => {
            setError('')
            run(async () => {
              try {
                const r = await exportDemoParts(
                  sessionKey,
                  chosen.map((p) => ({ productID: p.productID, quantity: picked[p.productID] }))
                )
                if (!here.current) return
                // Already exported: the review shows what the first export held.
                if (r.success || r.error === 'Already exported') return onExported()
                setError(r.error === 'Expired' ? t('expired') : t('failed'))
              } catch {
                setError(t('failed'))
              }
            })
          }}
        >
          {t('export')}
        </Button>
        <span className="text-sm">
          {t('selected', { count: chosen.length, total: usd.format(total) })}
        </span>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
