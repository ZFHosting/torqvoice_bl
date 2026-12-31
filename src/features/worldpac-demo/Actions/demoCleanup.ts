'use server'
import type { z } from 'zod'
import { refreshQuoteFee } from '@/features/worldpac/Lib/append'
import { retotalQuote } from '@/features/fork-records/Lib/retotalQuote.server'
import {
  hours,
  importableWork,
  openWork,
  requiredPermissions,
  source,
  target,
} from '@/features/worldpac/Lib/session'
import { retotalServiceRecord } from '@/features/vehicles/Lib/retotalServiceRecord'
import {
  DEMO_PART_PREFIX,
  DEMO_TAG,
  demoConnection,
  worldpacDemo,
} from '@/integrations/worldpac/demo'
import { db } from '@/lib/db'
import { assertInvoiceEditable, assertQuoteEditable } from '@/lib/document-lock.server'
import { withAuth } from '@/lib/with-auth'

// Both marks, and never a line somebody has since tied to real stock.
const demoLine = {
  partNumber: { startsWith: DEMO_PART_PREFIX },
  name: { contains: DEMO_TAG },
  inventoryPartId: null,
}

/** Every document holding demo lines, a converted quote's work order included. */
export async function demoDocuments() {
  return withAuth(
    async ({ organizationId }) => {
      if (!worldpacDemo()) throw new Error('Unavailable')
      const where = { organizationId, partItems: { some: demoLine } }
      const partItems = { where: demoLine, select: { id: true } }
      const [quotes, work] = await Promise.all([
        db.quote.findMany({
          where,
          select: { id: true, title: true, quoteNumber: true, status: true, partItems },
        }),
        db.serviceRecord.findMany({
          where,
          select: {
            id: true,
            title: true,
            invoiceNumber: true,
            status: true,
            manuallyPaid: true,
            sentAt: true,
            _count: { select: { payments: true } },
            partItems,
          },
        }),
      ])
      return [
        ...work.map((d) => ({
          kind: 'work' as const,
          id: d.id,
          label: (d.invoiceNumber || d.id) + ' · ' + d.title,
          count: d.partItems.length,
          open:
            openWork.status.in.includes(d.status) &&
            !d.manuallyPaid &&
            !d.sentAt &&
            !d._count.payments,
        })),
        ...quotes.map((d) => ({
          kind: 'quote' as const,
          id: d.id,
          label: (d.quoteNumber || d.id) + ' · ' + d.title,
          count: d.partItems.length,
          open: d.status === 'draft',
        })),
      ]
    },
    { requiredPermissions }
  )
}

/** Takes the demo lines off one open document, re-totals it and forgets its demo sessions. */
export async function removeDemoParts(input: z.infer<typeof target>) {
  return withAuth(
    async ({ organizationId }) => {
      if (!worldpacDemo()) throw new Error('Unavailable')
      const { kind, id } = target.parse(input)
      if (kind === 'quote') await assertQuoteEditable(id, organizationId)
      else await assertInvoiceEditable(id, organizationId)
      return db.$transaction(
        async (tx) => {
          const data = { updatedAt: new Date() }
          let count: number
          if (kind === 'quote') {
            const where = { id, organizationId, status: 'draft' }
            if ((await tx.quote.updateMany({ where, data })).count !== 1)
              throw new Error('Unavailable')
            count = (await tx.quotePart.deleteMany({ where: { ...demoLine, quoteId: id } })).count
            await refreshQuoteFee(tx, organizationId, id)
            await retotalQuote(id, tx)
          } else {
            const where = { id, organizationId, ...importableWork() }
            if ((await tx.serviceRecord.updateMany({ where, data })).count !== 1)
              throw new Error('Unavailable')
            count = (
              await tx.servicePart.deleteMany({ where: { ...demoLine, serviceRecordId: id } })
            ).count
            await retotalServiceRecord(id, tx)
          }
          await tx.sourceRecord.deleteMany({
            where: {
              organizationId,
              source,
              connectionId: demoConnection.id,
              OR: [
                { localId: id },
                { table: 'session', payload: { path: ['id'], equals: id } },
                { createdAt: { lt: new Date(Date.now() - hours) } },
              ],
            },
          })
          return { kind, id, count }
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
          source: demoConnection.id,
          removed: result.count,
          ...(result.kind === 'quote' ? { quoteId: result.id } : { serviceRecordId: result.id }),
        },
      }),
    }
  )
}
