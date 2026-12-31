'use server'
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { policyFor } from '@/features/parts-orders/Lib/store'
import { assertInvoiceEditable, assertQuoteEditable } from '@/lib/document-lock.server'
import { db } from '@/lib/db'
import { withAuth } from '@/lib/with-auth'
import { openCredentials } from '@/features/integrations/Lib/vault'
import { demoSecret, worldpacDemo } from '@/integrations/worldpac/demo'
import { costMismatch, launch, priceParts, parseExport } from '@/integrations/worldpac/protocol'
import {
  active,
  digest,
  getSession,
  requiredPermissions,
  source,
  target,
  ticket,
  hours,
  importableWork,
} from '../Lib/session'

export async function documents(search: string) {
  return withAuth(
    async ({ organizationId }) => {
      const q = z.string().trim().max(80).parse(search)
      await active(organizationId)
      const filter = { contains: q, mode: 'insensitive' as const }
      const common = { take: 30, orderBy: { updatedAt: 'desc' as const } }
      const [work, quotes] = await Promise.all([
        db.serviceRecord.findMany({
          ...common,
          where: {
            organizationId,
            ...importableWork(),
            ...(q ? { OR: [{ title: filter }, { invoiceNumber: filter }] } : {}),
          },
          select: { id: true, title: true, invoiceNumber: true },
        }),
        db.quote.findMany({
          ...common,
          where: {
            organizationId,
            status: 'draft',
            ...(q ? { OR: [{ title: filter }, { quoteNumber: filter }] } : {}),
          },
          select: { id: true, title: true, quoteNumber: true },
        }),
      ])
      return [
        ...work.map((d) => ({
          kind: 'work' as const,
          id: d.id,
          label: (d.invoiceNumber || d.id) + ' · ' + d.title,
        })),
        ...quotes.map((d) => ({
          kind: 'quote' as const,
          id: d.id,
          label: (d.quoteNumber || d.id) + ' · ' + d.title,
        })),
      ]
    },
    { requiredPermissions }
  )
}

export async function startCatalog(input: z.infer<typeof target>) {
  return withAuth(
    async ({ organizationId, userId }) => {
      const { kind, id } = target.parse(input)
      const { row, markup, production } = await active(organizationId)
      // Browser punchout includes checkout. Only the approved server path may buy.
      if (production || (kind === 'work' && (await policyFor(organizationId))))
        throw new Error('Use Parts Orders')
      const select = { title: true, updatedAt: true, vehicleId: true }
      const doc =
        kind === 'quote'
          ? await db.quote.findFirst({ where: { id, organizationId, status: 'draft' }, select })
          : await db.serviceRecord.findFirst({
              where: { id, organizationId, ...importableWork() },
              select,
            })
      if (!doc) throw new Error('Unavailable')
      if (kind === 'quote') await assertQuoteEditable(id, organizationId)
      else await assertInvoiceEditable(id, organizationId)
      const vehicle = doc.vehicleId
        ? await db.vehicle.findFirst({
            where: { id: doc.vehicleId, organizationId },
            select: { vin: true },
          })
        : null
      const ref = randomUUID()
      const demo = worldpacDemo()
      const secret = demo ? demoSecret(ref) : randomBytes(32).toString('hex')
      const remoteId = digest(secret)
      if (!row.credentials) throw new Error('Disconnected')
      const payload = {
        credentialVersion: digest(row.credentials),
        kind,
        id,
        ref,
        markup,
        production,
        userId,
        label: doc.title,
        version: doc.updatedAt.toISOString(),
      }
      let catalog: Awaited<ReturnType<typeof launch>>
      try {
        catalog = demo
          ? { url: '', expiresAt: Date.now() + hours }
          : await launch(
              openCredentials(row.credentials),
              production,
              process.env.NEXT_PUBLIC_APP_URL || '',
              organizationId,
              ref,
              secret,
              vehicle?.vin
            )
      } catch {
        throw new Error('Worldpac session failed')
      }
      const stored = { ...payload, expiresAt: catalog.expiresAt }
      await db.sourceRecord.create({
        data: {
          organizationId,
          connectionId: row.id,
          source,
          table: 'session',
          remoteId,
          payload: stored,
          payloadHash: digest(JSON.stringify(stored)),
        },
      })
      return { url: catalog.url, remoteId, production }
    },
    { requiredPermissions, audit: { action: 'worldpac.launch', entity: 'IntegrationConnection' } }
  )
}

export async function reviewCatalog(key: string) {
  return withAuth(
    async ({ organizationId, userId }) => {
      const remoteId = z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .parse(key)
      const { row, production } = await active(organizationId)
      const s = await getSession(organizationId, row, remoteId)
      if (s.userId !== userId || s.production !== production) throw new Error('Unavailable')
      const rows = await db.sourceRecord.findMany({
        where: {
          organizationId,
          source,
          connectionId: row.id,
          remoteId,
          table: { in: ['quote', 'order'] },
        },
      })
      const quote = rows.find((r) => r.table === 'quote')
      const order = rows.find((r) => r.table === 'order')
      const offered = quote ? parseExport('quote', quote.payload, s.ref) : null
      const receipt = order ? parseExport('order', order.payload, s.ref) : null
      return {
        availability:
          offered && 'quotes' in offered
            ? offered.quotes.map((p) => ({
                partNumber: p.productID,
                quantity: p.quantityReq,
                available: p.quantityAvail,
                list: p.listPrice,
                mismatch: costMismatch(p),
              }))
            : [],
        lines: quote ? priceParts(quote.payload, s.markup) : [],
        hash: quote?.payloadHash,
        imported: Boolean(quote?.loadedHash),
        order: receipt && 'order' in receipt ? receipt.order : null,
      }
    },
    { requiredPermissions }
  )
}

export async function recentSessions() {
  return withAuth(
    async ({ organizationId, userId }) => {
      const { row, production } = await active(organizationId)
      const where = {
        organizationId,
        source,
        connectionId: row.id,
        createdAt: { gt: new Date(Date.now() - hours) },
      }
      const sessions = await db.sourceRecord.findMany({
        where: { ...where, table: 'session', payload: { path: ['userId'], equals: userId } },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { remoteId: true, payload: true },
      })
      const exports = await db.sourceRecord.findMany({
        where: {
          ...where,
          table: { in: ['order', 'quote'] },
          remoteId: { in: sessions.map((s) => s.remoteId) },
        },
        select: { remoteId: true },
      })
      const received = new Set(exports.map((r) => r.remoteId))
      return sessions
        .filter((s) => received.has(s.remoteId))
        .flatMap((s) => {
          const info = ticket.parse(s.payload)
          return info.production === production &&
            info.userId === userId &&
            info.expiresAt > Date.now() &&
            row.credentials &&
            info.credentialVersion === digest(row.credentials)
            ? [
                {
                  remoteId: s.remoteId,
                  kind: info.kind,
                  label: info.label || info.id,
                  production,
                  ref: info.ref,
                },
              ]
            : []
        })
    },
    { requiredPermissions }
  )
}
