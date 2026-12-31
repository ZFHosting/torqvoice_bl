'use server'
import { z } from 'zod'
import { policyFor } from '@/features/parts-orders/Lib/store'
import { db } from '@/lib/db'
import { withAuth } from '@/lib/with-auth'
import { assertInvoiceEditable, assertQuoteEditable } from '@/lib/document-lock.server'
import { appendParts } from '../Lib/append'
import { active, getSession, requiredPermissions, source } from '../Lib/session'

export async function importParts(key: string, hash: string) {
  return withAuth<{ kind: 'quote' | 'work'; id: string; count: number }>(
    async ({ organizationId, userId }) => {
      const hex = z.string().regex(/^[0-9a-f]{64}$/)
      const remoteId = hex.parse(key)
      const payloadHash = hex.parse(hash)
      const { row, production } = await active(organizationId)
      const s = await getSession(organizationId, row, remoteId)
      if (s.userId !== userId || s.production !== production) throw new Error('Unavailable')
      const { kind, id } = s
      // Browser punchout includes checkout. Only the approved server path may buy.
      if (production || (kind === 'work' && (await policyFor(organizationId))))
        throw new Error('Use Parts Orders')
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
              // A supplier export is not the document's original Shopmonkey source.
              localEntity: kind === 'quote' ? 'WorldpacQuote' : 'WorldpacWorkOrder',
            },
          })
          if (claim.count !== 1) throw new Error('Already imported')
          const current = { id, organizationId, updatedAt: new Date(s.version) }
          return appendParts(tx, current, kind, record.payload, s.markup)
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
