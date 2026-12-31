import { SETTING_KEYS } from '@/features/settings/Schema/settingsSchema'
import { db } from '@/lib/db'

/** The workshop's own default parts markup, or 40% so a trial shows a selling price above cost. */
export async function demoMarkup(organizationId: string): Promise<number> {
  const setting = await db.appSetting.findFirst({
    where: { organizationId, key: SETTING_KEYS.PARTS_DEFAULT_MARKUP_PERCENT },
    select: { value: true },
  })
  const percent = Math.round(Number(setting?.value || 40) * 100) / 100
  return percent >= 0 && percent <= 1000 ? percent : 40
}
