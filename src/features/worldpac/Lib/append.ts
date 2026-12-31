import type { TxClient } from '@/lib/db'
import { SETTING_KEYS } from '@/features/settings/Schema/settingsSchema'
import {
  isShopFeeLine,
  readShopFee,
  recalculateShopFeeLines,
  SHOP_FEE_SETTING_KEYS,
} from '@/features/settings/Lib/shopFee'
import { loadTaxApplies } from '@/features/settings/Lib/loadTaxApplies'
import { retotalQuote } from '@/features/fork-records/Lib/retotalQuote.server'
import { retotalServiceRecord } from '@/features/vehicles/Lib/retotalServiceRecord'
import { priceParts } from '@/integrations/worldpac/protocol'
import { importableWork } from './session'

// Match the editor's fee calculation before the fork's reusable totals helper.
// Read the settings and the lines in the same transaction as the export claim.
export async function refreshQuoteFee(tx: TxClient, organizationId: string, quoteId: string) {
  const labor = await tx.quoteLabor.findMany({
    where: { quoteId },
    select: { id: true, pricingType: true, hours: true, rate: true, total: true, excluded: true },
  })
  if (!labor.some(isShopFeeLine)) return
  const settings = await tx.appSetting.findMany({
    where: { organizationId, key: { in: [...SHOP_FEE_SETTING_KEYS] } },
    select: { key: true, value: true },
  })
  const fee = readShopFee(Object.fromEntries(settings.map((r) => [r.key, r.value])))
  if (fee?.mode !== 'percent') return
  const parts = await tx.quotePart.aggregate({
    where: { quoteId, excluded: false },
    _sum: { total: true },
  })
  const lines = recalculateShopFeeLines(labor, parts._sum.total ?? 0, fee)
  if (lines === labor) return
  for (const line of lines) {
    if (isShopFeeLine(line))
      await tx.quoteLabor.update({
        where: { id: line.id, quoteId },
        data: { rate: line.rate, hours: line.hours, total: line.total },
      })
  }
}

// Caller already claimed the export in this serializable transaction. Only append
// unstocked lines, never replace the document or deduct inventory before receipt.
export async function appendParts(
  tx: TxClient,
  current: { id: string; organizationId: string; updatedAt: Date },
  kind: 'work' | 'quote',
  payload: unknown,
  markup: number
) {
  const { id, organizationId } = current
  const currency = await tx.appSetting.findFirst({
    where: { organizationId, key: SETTING_KEYS.CURRENCY_CODE },
    select: { value: true },
  })
  if (currency?.value && currency.value !== 'USD') throw new Error('Worldpac requires USD')
  const taxable = (await loadTaxApplies(organizationId, tx)).parts
  const parts = priceParts(payload, markup)
  const data = { updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)) }
  if (kind === 'quote') {
    const changed = await tx.quote.updateMany({ where: { ...current, status: 'draft' }, data })
    if (changed.count !== 1) throw new Error('Document changed')
    const last = await tx.quotePart.aggregate({ where: { quoteId: id }, _max: { sortOrder: true } })
    const first = (last._max.sortOrder ?? -1) + 1
    await tx.quotePart.createMany({
      data: parts.map((p, i) => ({ ...p, quoteId: id, taxable, sortOrder: first + i })),
    })
    await refreshQuoteFee(tx, organizationId, id)
    await retotalQuote(id, tx)
  } else {
    const changed = await tx.serviceRecord.updateMany({
      where: { ...current, ...importableWork() },
      data,
    })
    if (changed.count !== 1) throw new Error('Document changed')
    await tx.servicePart.createMany({
      data: parts.map((p) => ({ ...p, serviceRecordId: id, taxable })),
    })
    await retotalServiceRecord(id, tx)
  }
  return { kind, id, count: parts.length }
}
