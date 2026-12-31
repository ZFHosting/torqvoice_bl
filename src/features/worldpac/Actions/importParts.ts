'use server'
import { z } from 'zod'
import { db } from '@/lib/db'
import { withAuth } from '@/lib/with-auth'
import { assertInvoiceEditable, assertQuoteEditable } from '@/lib/document-lock.server'
import { loadTaxApplies } from '@/features/settings/Lib/loadTaxApplies'
import { retotalQuote } from '@/features/fork-records/Lib/retotalQuote.server'
import { retotalServiceRecord } from '@/features/vehicles/Lib/retotalServiceRecord'
import { priceParts } from '@/integrations/worldpac/protocol'
import { active, getSession, requiredPermissions, source } from '../Lib/session'

export async function importParts(key: string, hash: string) {
  return withAuth<{ kind: 'quote' | 'work'; id: string; count: number }>(
    async ({ organizationId, userId }) => {
      const hex = z.string().regex(/^[0-9a-f]{64}$/)
      const remoteId = hex.parse(key)
      const payloadHash = hex.parse(hash)
      const { row, production } = await active(organizationId)
      const s = await getSession(organizationId, row.id, remoteId)
      if (s.userId !== userId || s.production !== production) throw new Error('Unavailable')
      const { kind, id } = s
      if (kind === 'quote') await assertQuoteEditable(id, organizationId)
      else await assertInvoiceEditable(id, organizationId)
      return db.$transaction(
        async (tx) => {
          const where = {
            organizationId,
            connectionId: row.id,
            source,
            table: 'quote',
            remoteId,
            payloadHash,
            loadedHash: null,
          }
          const record = await tx.sourceRecord.findFirst({ where })
          if (!record) throw new Error('Export not available')
          const claim = await tx.sourceRecord.updateMany({
            where,
            data: {
              loadedHash: payloadHash,
              localId: id,
              localEntity: kind === 'quote' ? 'Quote' : 'ServiceRecord',
            },
          })
          if (claim.count !== 1) throw new Error('Already imported')
          const current = { id, organizationId, updatedAt: new Date(s.version) }
          const taxable = (await loadTaxApplies(organizationId, tx)).parts
          // Supplier lines are unstocked. Never deduct on-hand inventory for a catalog selection.
          const parts = priceParts(record.payload, s.markup)
          if (kind === 'quote') {
            const changed = await tx.quote.updateMany({
              where: { ...current, status: 'draft' },
              data: { updatedAt: new Date() },
            })
            if (changed.count !== 1) throw new Error('Document changed')
            await tx.quotePart.createMany({
              data: parts.map((p) => ({ ...p, quoteId: id, taxable })),
            })
            await retotalQuote(id, tx)
          } else {
            const changed = await tx.serviceRecord.updateMany({
              where: { ...current, status: { not: 'completed' } },
              data: { updatedAt: new Date() },
            })
            if (changed.count !== 1) throw new Error('Document changed')
            await tx.servicePart.createMany({
              data: parts.map((p) => ({
                name: p.name,
                quantity: p.quantity,
                unitCost: p.unitCost,
                unitPrice: p.unitPrice,
                total: p.total,
                partNumber: p.partNumber,
                serviceRecordId: id,
                taxable,
              })),
            })
            await retotalServiceRecord(id, tx)
          }
          return { kind, id, count: parts.length }
        },
        { isolationLevel: 'Serializable' }
      )
    },
    {
      requiredPermissions,
      audit: ({ result }) => ({
        action: result.kind === 'quote' ? 'quote.update' : 'service.update',
        entity: result.kind === 'quote' ? 'Quote' : 'ServiceRecord',
        entityId: result.id,
        details: {
          key: result.kind === 'quote' ? 'quote_update' : 'service_update',
          params: { ref: result.id },
        },
        metadata: {
          source,
          count: result.count,
          ...(result.kind === 'quote' ? { quoteId: result.id } : { serviceRecordId: result.id }),
        },
      }),
    }
  )
}
