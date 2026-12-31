'use client'
import Link from 'next/link'
import { Package } from 'lucide-react'
import { useTranslations } from 'next-intl'

export function MobilePartsLink({ close }: { close: () => void }) {
  const t = useTranslations('integrations.partsOrders')
  return (
    <Link
      href="/parts-orders"
      onClick={close}
      className="mx-4 my-2 flex items-center gap-3 rounded-lg px-4 py-3 text-sm font-medium hover:bg-accent"
    >
      <Package className="size-5" />
      {t('title')}
    </Link>
  )
}
