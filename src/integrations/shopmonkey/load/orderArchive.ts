import { payloadHash } from '../extract/stage'
import type { LoadContext, Tx } from './context'
import { editedBeforeWrite, findLoaded, markLoaded } from './links'

// A workshop-specific, history-only chip. Do not reuse or rename a shop's
// workflow status, or offer a manual "archive" action that cannot sync back.
export const archiveId = (organizationId: string) =>
  'sm-archive-' + payloadHash({ organizationId }).slice(0, 32)

export async function ensureArchiveStatus(tx: Tx, lc: LoadContext) {
  const { organizationId } = lc.scope
  const id = archiveId(organizationId)
  const where = { id, organizationId }
  const existing = await tx.workOrderStatus.findFirst({ where, select: { id: true } })
  if (existing) return
  await tx.workOrderStatus.create({
    data: { ...where, name: 'Archived', stage: 'completed', color: 'slate', archivedAt: lc.now },
  })
  await markLoaded(tx, lc.scope, {
    table: 'order_archive',
    model: 'WorkOrderStatus',
    remoteId: 'archived',
    localId: id,
    created: true,
    hash: payloadHash({ id }),
  })
}

// Before archive support an already-archived order had exactly this legacy
// checksum. Upgrade only the three status columns, never its jobs or money.
export async function upgradeArchived(
  tx: Tx,
  lc: LoadContext,
  remoteId: string,
  legacyHash: string,
  hash: string
) {
  const found = await findLoaded(tx, lc.scope, 'order', 'ServiceRecord', remoteId)
  if (found?.hash !== legacyHash) return false
  const { organizationId } = lc.scope
  const edited =
    found.syncedAt && (await editedBeforeWrite(tx, lc.scope, 'ServiceRecord', found.localId))
  const result = await tx.serviceRecord.updateMany({
    where: { id: found.localId, organizationId },
    data: {
      status: 'completed',
      customStatusId: archiveId(organizationId),
      customStatusSince: null,
    },
  })
  if (result.count !== 1) throw new Error('Missing archived work order')
  // Preserve delete protection for unrelated local edits.
  if (edited) {
    await tx.integrationLink.updateMany({
      where: {
        connectionId: lc.scope.connectionId,
        entityType: 'ServiceRecord',
        entityId: found.localId,
      },
      data: { checksum: hash },
    })
    await tx.sourceRecord.updateMany({
      where: { organizationId, source: 'shopmonkey', table: 'order', remoteId },
      data: { loadedHash: hash },
    })
  } else
    await markLoaded(tx, lc.scope, {
      table: 'order',
      model: 'ServiceRecord',
      remoteId,
      localId: found.localId,
      created: false,
      hash,
    })
  return true
}
