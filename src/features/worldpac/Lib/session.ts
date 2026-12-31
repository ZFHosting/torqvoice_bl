import { createHash } from 'node:crypto'
import { z } from 'zod'
import { db } from '@/lib/db'
import { getFeatures, isCloudMode } from '@/lib/features'
import { demoGuard } from '@/lib/demo'
import { PermissionAction, PermissionSubject } from '@/lib/permissions'
import { demoConnection, worldpacDemo } from '@/integrations/worldpac/demo'
import { demoMarkup } from '@/features/worldpac-demo/Lib/markup'

export const digest = (s: string) => createHash('sha256').update(s).digest('hex')
export const openWork = {
  status: { in: ['pending', 'scheduled', 'in-progress', 'waiting-parts'] },
  manuallyPaid: false,
}
// The demo also keeps off work a customer has paid towards or been sent, whatever the invoice lock says.
export const importableWork = () =>
  worldpacDemo() ? { ...openWork, sentAt: null, payments: { none: {} } } : openWork
export const source = 'worldpac'
export const target = z.object({ kind: z.enum(['work', 'quote']), id: z.string().min(1).max(128) })
export const ticket = target.extend({
  ref: z.uuid(),
  label: z.string().optional(),
  version: z.iso.datetime(),
  expiresAt: z.number(),
  credentialVersion: z.string(),
  markup: z.number(),
  production: z.boolean(),
  userId: z.string(),
})
export const hours = 12 * 60 * 60 * 1000
export const requiredPermissions = [
  PermissionSubject.SETTINGS,
  PermissionSubject.SERVICES,
  PermissionSubject.QUOTES,
].map((subject) => ({ subject, action: PermissionAction.UPDATE }))
requiredPermissions.push({ subject: PermissionSubject.VEHICLES, action: PermissionAction.READ })

export async function active(organizationId: string) {
  demoGuard()
  if (isCloudMode() || !(await getFeatures(organizationId)).integrations)
    throw new Error('Unavailable')
  if (worldpacDemo())
    return { row: demoConnection, markup: await demoMarkup(organizationId), production: false }
  const row = await db.integrationConnection.findFirst({
    where: { organizationId, connectorId: source, status: 'active' },
  })
  if (!row) throw new Error('Disconnected')
  const settings = z
    .object({
      markup: z.coerce.number().min(0).max(1000).multipleOf(0.01).default(0),
      production: z.boolean().default(false),
    })
    .parse(row.settings)
  return { row, ...settings }
}

export async function getSession(
  org: string,
  connection: { id: string; credentials: string | null },
  key: string
) {
  const row = await db.sourceRecord.findFirst({
    where: {
      organizationId: org,
      connectionId: connection.id,
      source,
      table: 'session',
      remoteId: key,
      createdAt: { gt: new Date(Date.now() - hours) },
    },
  })
  if (!row) throw new Error('Expired')
  const data = ticket.parse(row.payload)
  if (
    data.expiresAt <= Date.now() ||
    !connection.credentials ||
    data.credentialVersion !== digest(connection.credentials)
  )
    throw new Error('Expired')
  return data
}
