import { notFound, redirect } from 'next/navigation'
import { connectorName } from '@/features/integrations/Lib/display-name'
import { getTranslations } from 'next-intl/server'
import { getLayoutData } from '@/lib/get-layout-data'
import { getFeatures, isCloudMode } from '@/lib/features'
import {
  getIntegrationActivity,
  getIntegrationConnection,
} from '@/features/integrations/Actions/integrationActions'
import { getManifest } from '@/integrations/registry'
import { connectorAllowed } from '@/features/integrations/Lib/plan'
import { platformBackupsEnabled } from '@/lib/backup/platform'
import { reauthRequirement } from '@/lib/reauth.server'
import { FeatureLocked } from '../../feature-locked-message'
import { ConnectionSettings } from './connection-settings'
import Link from 'next/link'
import { policyFor } from '@/features/parts-orders/Lib/store'
import { WorldpacPanel } from '@/features/worldpac/Components/WorldpacPanel'
import { worldpacDemo } from '@/integrations/worldpac/demo'
import { DemoNotice } from '@/features/worldpac-demo/Components/DemoNotice'
import { DemoCleanup } from '@/features/worldpac-demo/Components/DemoCleanup'
import { ShopmonkeyImportPanel } from '@/features/shopmonkey-import/Components/ShopmonkeyImportPanel'
import { settingsPageTitle } from '@/lib/page-title'

// The connector's own name, from its manifest: nothing is read from the database.
export async function generateMetadata({ params }: { params: Promise<{ connector: string }> }) {
  const { connector } = await params
  const manifest = getManifest(connector)
  if (!manifest) return settingsPageTitle('integrations')
  return { title: connectorName(await getTranslations('integrations'), manifest) }
}

export default async function IntegrationConnectionPage({
  params,
}: {
  params: Promise<{ connector: string }>
}) {
  const { connector } = await params
  const manifest = getManifest(connector)
  if (!manifest) notFound()

  const data = await getLayoutData()
  if (data.status === 'unauthenticated') redirect('/auth/sign-in')
  if (data.status === 'no-organization') redirect('/onboarding')

  const features = await getFeatures(data.organizationId)
  const locked = !connectorAllowed(manifest, features)

  const [view, activity, reauth] = await Promise.all([
    getIntegrationConnection(connector),
    getIntegrationActivity(connector),
    // What a restore from a backup destination asks this person for.
    reauthRequirement(data.userId),
  ])
  if (!view.success || !view.data) notFound()

  const settings = (
    <ConnectionSettings
      organizationId={data.organizationId}
      view={view.data}
      activity={
        activity.success && activity.data
          ? activity.data
          : { items: [], logs: [], nextCursor: null }
      }
      platformHandlesBackups={manifest.id === 's3' && platformBackupsEnabled()}
      reauth={reauth}
    />
  )
  // fork: the Shopmonkey import's own panels (M8), under its connection once it's live.
  const live = view.data.connection?.status === 'active' || view.data.connection?.status === 'error'
  const managed = manifest.id === 'worldpac' && !!(await policyFor(data.organizationId))
  const content =
    // Worldpac's demo mode replaces the credentials form, so a trial cannot change a stored connection.
    manifest.id === 'worldpac' && worldpacDemo() ? (
      <div className="space-y-4">
        <DemoNotice />
        <WorldpacPanel demo managed={managed} />
        <DemoCleanup />
      </div>
    ) : view.data.connection?.status === 'active' && manifest.id === 'worldpac' ? (
      <>
        {settings}
        {view.data.connection.settings.production === true ? (
          <Link className="underline" href="/parts-orders">
            {(await getTranslations('integrations.partsOrders'))('queue')}
          </Link>
        ) : (
          <WorldpacPanel managed={managed} />
        )}
      </>
    ) : live && manifest.capabilities.includes('import.shopmonkey') ? (
      <>
        {settings}
        <ShopmonkeyImportPanel />
      </>
    ) : (
      settings
    )

  // Said in terms of what this connector does: a payment or AI connector is
  // gated by its own plan feature, and calendars and video calls are not what
  // the workshop is being asked to pay for there.
  const t = await getTranslations('integrations.connection')
  const ti = await getTranslations('integrations')
  const lockedDescription =
    manifest.plan === 'payments'
      ? t('lockedPayments')
      : manifest.plan === 'ai'
        ? t('lockedAi')
        : manifest.plan === 'backups'
          ? t('lockedBackups')
          : t('lockedIntegrations')

  return locked ? (
    <FeatureLocked
      feature={manifest.plan ? connectorName(ti, manifest) : 'Integrations'}
      description={lockedDescription}
      isCloud={isCloudMode()}
    >
      {content}
    </FeatureLocked>
  ) : (
    content
  )
}
