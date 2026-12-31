import { getTranslations } from 'next-intl/server'
import { PageHeader } from '@/components/page-header'
import { partsDesk } from '@/features/parts-orders/Actions/orders'
import { PartsDesk } from '@/features/parts-orders/Components/PartsDesk'

export const dynamic = 'force-dynamic'

export async function generateMetadata() {
  return { title: (await getTranslations('integrations.partsOrders'))('title') }
}

export default async function PartsOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ workOrder?: string }>
}) {
  const [{ workOrder }, result, t] = await Promise.all([
    searchParams,
    partsDesk(),
    getTranslations('integrations.partsOrders'),
  ])
  return (
    <>
      <PageHeader ownHeading />
      <div className="mx-auto w-full max-w-6xl space-y-5 p-4 md:p-6">
        {result.data ? (
          <PartsDesk
            desk={result.data}
            workId={typeof workOrder === 'string' ? workOrder : undefined}
          />
        ) : (
          <p role="alert">{t('unavailable')}</p>
        )}
      </div>
    </>
  )
}
