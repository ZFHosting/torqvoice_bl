'use client'
import { useState, useTransition } from 'react'
import { useTranslations } from 'next-intl'
import { useConfirm } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { demoDocuments, removeDemoParts } from '../Actions/demoCleanup'

type Documents = NonNullable<Awaited<ReturnType<typeof demoDocuments>>['data']>

/** Finds the documents that hold demo lines and takes those lines off again, one document at a time. */
export function DemoCleanup() {
  const t = useTranslations('integrations.worldpacDemo')
  const confirm = useConfirm()
  const [pending, run] = useTransition()
  const [found, setFound] = useState<Documents | null>(null)
  const [failed, setFailed] = useState(false)
  function perform(task: () => Promise<{ success: boolean }>) {
    setFailed(false)
    run(async () => {
      try {
        const done = await task()
        const r = await demoDocuments()
        if (r.data) setFound(r.data)
        if (!done.success || !r.data) setFailed(true)
      } catch {
        setFailed(true)
      }
    })
  }
  return (
    <section
      aria-label={t('cleanupTitle')}
      className="min-w-0 space-y-3 rounded-lg border p-4 sm:p-5"
    >
      <h2 className="text-lg font-semibold">{t('cleanupTitle')}</h2>
      <p className="text-sm text-muted-foreground">{t('cleanupHelp')}</p>
      <Button
        type="button"
        variant="outline"
        disabled={pending}
        onClick={() => perform(async () => ({ success: true }))}
      >
        {t('find')}
      </Button>
      {found?.length === 0 && <p>{t('clean')}</p>}
      {found?.map((d) => (
        <div key={d.kind + d.id} className="flex flex-wrap items-center gap-3 border-t pt-3">
          <span className="min-w-0 flex-1 break-words">
            {t(d.kind)} · {d.label} · {t('lines', { count: d.count })}
          </span>
          {d.open ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={pending}
              onClick={async () => {
                const ok = await confirm({
                  title: t('removeTitle'),
                  description: t('removeText', { count: d.count, document: d.label }),
                  confirmLabel: t('remove'),
                  destructive: true,
                })
                if (ok) perform(() => removeDemoParts({ kind: d.kind, id: d.id }))
              }}
            >
              {t('remove')}
            </Button>
          ) : (
            <span className="text-sm text-muted-foreground">{t('closed')}</span>
          )}
        </div>
      ))}
      {failed && <p role="alert">{t('cleanupFailed')}</p>}
    </section>
  )
}
