'use client'
import { useActionState, useState } from 'react'
import { Cpu, Save, ShieldCheck } from 'lucide-react'
import { initialiseZraDevice, saveZraSettings } from '@/lib/admin/zra-actions'
import type { SettingsRow } from '@/db/schema'

const hintStyle = { color: 'var(--ax-faint)' }

function F({ label, name, value, placeholder, hint }: { label: string; name: string; value?: string | null; placeholder?: string; hint?: string }) {
  return (
    <div>
      <label htmlFor={`z-${name}`} className="ax-label">{label}</label>
      <input id={`z-${name}`} name={name} defaultValue={value ?? ''} placeholder={placeholder} className="ax-field" autoComplete="off" />
      {hint && <p className="mt-1.5 text-[12.5px]" style={hintStyle}>{hint}</p>}
    </div>
  )
}

export function ZraPanel({ s, tokenSet }: { s: SettingsRow | null; tokenSet: boolean }) {
  const [state, save, saving] = useActionState(saveZraSettings, null)
  const [init, initialise, initialising] = useActionState(initialiseZraDevice, null)
  const [manual, setManual] = useState(false)
  const device = s?.zraDevice
  const live = !!(s?.zraEnabled && s.zraVsdcUrl && device?.sdcId)

  return (
    <section className="ax-panel p-5 md:p-6" aria-labelledby="zra-h">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-1">
        <h2 id="zra-h" className="ax-spec" style={{ color: 'var(--ax-text)' }}>ZRA Smart Invoice</h2>
        <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] uppercase tracking-wider" style={{ color: live ? 'var(--ax-green)' : 'var(--ax-faint)', borderColor: 'var(--ax-line)' }}>
          <ShieldCheck size={13} aria-hidden /> {live ? 'Connected' : s?.zraEnabled ? 'Not ready' : 'Off'}
        </span>
      </div>
      <p className="text-[13px] mb-4" style={{ color: 'var(--ax-dim)' }}>
        When on, every invoice and credit note is sent to ZRA through your VSDC the moment you issue it. ZRA&apos;s receipt number, signature and QR code are then printed on the document.
        A document ZRA has accepted can&apos;t be voided; correct it with a credit note.
      </p>

      <form action={save} className="space-y-4">
        <label className="flex items-center gap-3 cursor-pointer w-fit">
          <input type="checkbox" name="zraEnabled" defaultChecked={!!s?.zraEnabled} className="h-4 w-4 accent-[var(--ax-copper)]" />
          <span className="text-[14px]" style={{ color: 'var(--ax-text)' }}>Send invoices and credit notes to ZRA</span>
        </label>
        <div className="grid md:grid-cols-2 gap-4">
          <F label="VSDC address" name="zraVsdcUrl" value={s?.zraVsdcUrl} placeholder="https://vsdc.afridyn.world/zrasandboxvsdc" hint={tokenSet ? 'Requests carry the VSDC_TOKEN set in Vercel.' : 'VSDC_TOKEN is not set in Vercel. Set it so only this app can use your VSDC.'} />
          <F label="Branch ID" name="zraBranchId" value={s?.zraBranchId ?? '000'} hint="000 is the head office." />
          <F label="Item classification code" name="zraItemClassCode" value={s?.zraItemClassCode} placeholder="e.g. 72101500" hint="8-digit UNSPSC code from ZRA's list, used for new line items." />
          <div>
            <label htmlFor="z-zraItemType" className="ax-label">Item type</label>
            <select id="z-zraItemType" name="zraItemType" defaultValue={s?.zraItemType ?? '3'} className="ax-field">
              <option value="3">3 — Service</option>
              <option value="2">2 — Finished product</option>
              <option value="1">1 — Raw material</option>
            </select>
          </div>
          <F label="Quantity unit code" name="zraQtyUnitCode" value={s?.zraQtyUnitCode ?? 'U'} hint="U = pieces/items." />
          <F label="Packaging unit code" name="zraPkgUnitCode" value={s?.zraPkgUnitCode ?? 'NT'} hint="NT = no packaging." />
        </div>
        <p className="text-[12.5px]" style={hintStyle}>The tax type follows each document: Turnover tax documents go as TOT, VAT documents as A (16%). The company TPIN is taken from Company details.</p>
        <div className="flex items-center gap-4">
          <button className="ax-btn ax-btn-copper disabled:opacity-60" disabled={saving}><Save size={16} aria-hidden /> {saving ? 'Saving…' : 'Save ZRA settings'}</button>
          {state?.ok && <p role="status" className="text-[14px]" style={{ color: 'var(--ax-green)' }}>Saved.</p>}
          {state?.error && <p role="alert" className="text-[14px]" style={{ color: 'var(--ax-error)' }}>{state.error}</p>}
        </div>
      </form>

      <div className="mt-6 pt-5 border-t" style={{ borderColor: 'var(--ax-line)' }}>
        <h3 className="font-semibold text-[15px] mb-1" style={{ color: 'var(--ax-text)' }}>VSDC device</h3>
        {device?.sdcId ? (
          <dl className="grid grid-cols-2 md:grid-cols-4 gap-3 text-[13px] mb-4">
            {[['SDC ID', device.sdcId], ['MRC', device.mrcNo ?? '—'], ['Serial', device.dvcSrlNo], ['Taxpayer', device.taxprNm ?? '—']].map(([k, v]) => (
              <div key={k}><dt style={hintStyle}>{k}</dt><dd className="font-mono break-all" style={{ color: 'var(--ax-text)' }}>{v}</dd></div>
            ))}
          </dl>
        ) : (
          <p className="text-[13px] mb-4" style={{ color: 'var(--ax-dim)' }}>Save the VSDC address first, then initialise once with the device serial number ZRA issued when it approved your VSDC.</p>
        )}
        <form action={initialise} className="grid md:grid-cols-[1fr_auto] gap-3 items-end">
          <div className="grid md:grid-cols-3 gap-3">
            <F label="Device serial number" name="dvcSrlNo" value={device?.dvcSrlNo} />
            {manual && <F label="SDC ID" name="sdcId" placeholder="SDC0010000…" />}
            {manual && <F label="MRC no." name="mrcNo" placeholder="WIS0000…" />}
          </div>
          <button className="ax-btn ax-btn-ghost disabled:opacity-60" disabled={initialising}><Cpu size={16} aria-hidden /> {initialising ? 'Contacting VSDC…' : manual ? 'Save device' : device?.sdcId ? 'Re-initialise' : 'Initialise device'}</button>
        </form>
        <button type="button" onClick={() => setManual((m) => !m)} className="mt-2 text-[12.5px] underline" style={hintStyle}>
          {manual ? 'Initialise through the VSDC instead' : 'Already initialised elsewhere? Enter the SDC ID by hand'}
        </button>
        {init?.ok && <p role="status" className="mt-2 text-[14px]" style={{ color: 'var(--ax-green)' }}>{init.ok}</p>}
        {init?.error && <p role="alert" className="mt-2 text-[14px]" style={{ color: 'var(--ax-error)' }}>{init.error}</p>}
      </div>
    </section>
  )
}
