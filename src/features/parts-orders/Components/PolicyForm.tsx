'use client'
import { useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { type Policy, customerPrice, usd } from '../Lib/model'
import { configureParts, type partsDesk } from '../Actions/orders'
export type Desk = NonNullable<Awaited<ReturnType<typeof partsDesk>>['data']>
export const selectClass = 'rounded-md border bg-background px-3 py-2 text-sm'
export function PolicyForm({ desk }: { desk: Desk }) {
  const t = useTranslations('integrations.partsOrders')
  const router = useRouter()
  const [pending, run] = useTransition()
  const [policy, set] = useState<Policy>(
    desk.policy ?? {
      work: '',
      supplies: '',
      basis: 'msrp',
      percent: desk.percent,
      allowSelfApproval: false,
    }
  )
  const choices = [
    { key: 'owner', name: t('owner') },
    { key: 'admin', name: t('admin') },
    ...desk.choices,
  ]
  const example = customerPrice(
    { brandID: '', productID: '', productDesc: '', quantityAvail: 1, price: 100, listPrice: 150 },
    policy
  )
  return (
    <details open={!desk.policy} className="rounded-lg border p-4 text-sm">
      <summary className="cursor-pointer font-medium">{t('settings')}</summary>
      <p className="mt-2 text-muted-foreground">{t('roleHint')}</p>
      <form
        className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault()
          run(async () => {
            try {
              const r = await configureParts(policy)
              if (!r.success) return void toast.error(r.error || t('failed'))
              toast.success(t('saved'))
              router.refresh()
            } catch {
              toast.error(t('failed'))
            }
          })
        }}
      >
        {(['work', 'supplies'] as const).map((k) => (
          <label key={k} className="grid gap-1">
            {k === 'work' ? t('workRole') : t('supplyRole')}
            <select
              className={selectClass}
              required
              value={policy[k]}
              onChange={(e) => set({ ...policy, [k]: e.target.value })}
            >
              <option value="">{t('choose')}</option>
              {choices.map((r) => (
                <option key={r.key} value={r.key}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
        ))}
        <label className="grid gap-1">
          {t('pricing')}
          <select
            className={selectClass}
            value={policy.basis}
            onChange={(e) => set({ ...policy, basis: e.target.value as Policy['basis'] })}
          >
            {(['msrp', 'cost', 'higher'] as const).map((b) => (
              <option key={b} value={b}>
                {t(b)}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1">
          {t('percent')}
          <Input
            type="number"
            min={0}
            max={1000}
            step="0.01"
            required
            value={Number.isFinite(policy.percent) ? policy.percent : ''}
            onChange={(e) => set({ ...policy, percent: e.target.valueAsNumber })}
          />
        </label>
        <div className="col-span-full flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-2">
            {example !== null && Number.isFinite(example) && (
              <p>{t('example', { amount: usd(example) })}</p>
            )}
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={policy.allowSelfApproval}
                onChange={(e) => set({ ...policy, allowSelfApproval: e.target.checked })}
              />
              {t('self')}
            </label>
          </div>
          <Button type="submit" disabled={pending}>
            {t('save')}
          </Button>
        </div>
      </form>
    </details>
  )
}
