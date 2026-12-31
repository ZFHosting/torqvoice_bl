import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { ArrowLeft, FlaskConical } from 'lucide-react'

export function DemoNotice() {
  const t = useTranslations('integrations')
  return (
    <>
      <Link
        href="/settings/integrations"
        className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" />
        {t('connection.back')}
      </Link>
      <div role="note" className="flex gap-3 rounded-lg border-2 border-dashed border-primary p-4">
        <FlaskConical aria-hidden className="mt-0.5 h-5 w-5 shrink-0" />
        <div className="min-w-0">
          <p className="font-semibold">{t('worldpacDemo.title')}</p>
          <p className="text-sm">{t('worldpacDemo.notice')}</p>
        </div>
      </div>
    </>
  )
}
