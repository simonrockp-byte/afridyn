'use server'

import { revalidatePath } from 'next/cache'
import { eq, sql } from 'drizzle-orm'
import { getDb } from '@/db/client'
import { auditLog, settings } from '@/db/schema'
import { requireUser } from '@/lib/auth/server'
import { initialiseDevice } from '@/lib/zra/fiscalise'

// Owner-only ZRA Smart Invoice settings.

const str = (v: FormDataEntryValue | null) => (typeof v === 'string' && v.trim() ? v.trim() : null)
const code = (v: FormDataEntryValue | null, re: RegExp, fallback: string) => {
  const x = str(v)?.toUpperCase()
  return x && re.test(x) ? x : fallback
}

export async function saveZraSettings(_prev: unknown, formData: FormData): Promise<{ ok?: boolean; error?: string }> {
  const user = await requireUser({ role: 'owner' }).catch(() => null)
  if (!user) return { error: 'Only the owner can change ZRA settings.' }
  const url = str(formData.get('zraVsdcUrl'))
  if (url && !/^https?:\/\/[^\s]+$/i.test(url)) return { error: 'The VSDC address must start with http:// or https://' }
  const cls = str(formData.get('zraItemClassCode'))
  if (cls && !/^\d{8}$/.test(cls)) return { error: 'The item classification code is an 8-digit UNSPSC code, e.g. 72101500.' }
  const enabled = formData.get('zraEnabled') === 'on'
  if (enabled && (!url || !cls)) return { error: 'Set the VSDC address and the item classification code before switching ZRA on.' }
  const values = {
    zraEnabled: enabled,
    zraVsdcUrl: url?.replace(/\/+$/, '') ?? null,
    zraBranchId: code(formData.get('zraBranchId'), /^\d{3}$/, '000'),
    zraItemClassCode: cls,
    zraItemType: code(formData.get('zraItemType'), /^[123]$/, '3'),
    zraQtyUnitCode: code(formData.get('zraQtyUnitCode'), /^[A-Z0-9]{1,5}$/, 'U'),
    zraPkgUnitCode: code(formData.get('zraPkgUnitCode'), /^[A-Z0-9]{1,5}$/, 'NT'),
  }
  const db = getDb()
  await db.insert(settings).values({ id: 1, businessName: 'Afridyn Engineering Limited', ...values }).onConflictDoUpdate({ target: settings.id, set: { ...values, updatedAt: new Date(), version: sql`${settings.version} + 1` } })
  await db.insert(auditLog).values({ userId: user.id, deviceId: user.deviceId, action: 'update', entity: 'settings', details: { zra: { enabled, url: values.zraVsdcUrl, branch: values.zraBranchId } } })
  revalidatePath('/admin', 'layout')
  return { ok: true }
}

export async function initialiseZraDevice(_prev: unknown, formData: FormData): Promise<{ ok?: string; error?: string }> {
  const user = await requireUser({ role: 'owner' }).catch(() => null)
  if (!user) return { error: 'Only the owner can do that.' }
  const serial = str(formData.get('dvcSrlNo'))
  if (!serial) return { error: 'Enter the device serial number ZRA gave you.' }
  const manualSdc = str(formData.get('sdcId'))
  const db = getDb()
  if (manualSdc) {
    // For a VSDC that was initialised before (ZRA answers 902 and repeats nothing).
    const [s] = await db.select().from(settings).where(eq(settings.id, 1)).limit(1)
    const tpin = (s?.tpin ?? '').replace(/\D/g, '')
    await db.update(settings).set({ zraDevice: { tpin, bhfId: s?.zraBranchId || '000', dvcSrlNo: serial, sdcId: manualSdc, mrcNo: str(formData.get('mrcNo')) ?? undefined, initialisedAt: new Date().toISOString() }, updatedAt: new Date() }).where(eq(settings.id, 1))
    await db.insert(auditLog).values({ userId: user.id, deviceId: user.deviceId, action: 'zra_device_manual', entity: 'settings', details: { serial, sdcId: manualSdc } })
    revalidatePath('/admin/settings')
    return { ok: `Saved device ${manualSdc}.` }
  }
  const r = await initialiseDevice(serial)
  await db.insert(auditLog).values({ userId: user.id, deviceId: user.deviceId, action: r.ok ? 'zra_device_init' : 'zra_device_init_failed', entity: 'settings', details: r.ok ? { serial, sdcId: r.device.sdcId } : { serial, error: r.error } })
  revalidatePath('/admin/settings')
  return r.ok ? { ok: `Device ready: SDC ID ${r.device.sdcId}${r.device.taxprNm ? ` · ${r.device.taxprNm}` : ''}.` } : { error: r.error }
}
