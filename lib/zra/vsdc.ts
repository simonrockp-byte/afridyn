import 'server-only'

// Thin client for ZRA's Virtual Sales Data Controller (VSDC) REST API.
// The VSDC is ZRA's Java service that Afridyn hosts on its own server; it holds
// the ZRA keys itself, so requests need no ZRA credentials. It has no access
// control of its own, so it must sit behind a proxy that checks VSDC_TOKEN
// (sent as the `x-vsdc-token` header). See docs/zra-smart-invoice.md.

export type VsdcResult<T = unknown> = { resultCd: string; resultMsg: string; resultDt?: string; data?: T }

export class VsdcError extends Error {
  constructor(message: string, readonly code: string | null, readonly retryable: boolean) {
    super(message)
  }
}

/** ZRA response codes that mean "try again later", not "fix the data". */
const RETRYABLE = new Set(['802', '838', '894', '896', '899'])

export const RESULT_TEXT: Record<string, string> = {
  '000': 'Succeeded',
  '001': 'No search result',
  '834': 'Sales type / receipt type combination is not allowed',
  '836': 'Device sequences were altered — re-sync the VSDC with ZRA',
  '838': 'The VSDC cannot reach ZRA — check its internet connection',
  '884': 'Invalid customer TPIN',
  '901': 'This is not a valid device',
  '902': 'This device is already initialised',
  '910': 'Request parameter error',
  '913': 'A code value in the request is not valid',
  '921': 'This sale has already been declared',
  '924': 'This invoice number has already been sent to ZRA',
  '930': 'The original invoice could not be found at ZRA',
  '931': 'The credit note is more than the original invoice',
}

export async function vsdcCall<T = unknown>(baseUrl: string, path: string, body: unknown, timeoutMs = 25_000): Promise<VsdcResult<T>> {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
  if (process.env.VSDC_TOKEN) headers['x-vsdc-token'] = process.env.VSDC_TOKEN
  let res: Response
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' })
  } catch (e) {
    const timedOut = (e as Error)?.name === 'TimeoutError'
    throw new VsdcError(timedOut ? 'The VSDC did not answer in time.' : 'Could not reach the VSDC server.', null, true)
  }
  const text = await res.text()
  let json: VsdcResult<T>
  try {
    json = JSON.parse(text)
  } catch {
    throw new VsdcError(`The VSDC answered HTTP ${res.status} without valid JSON.`, null, res.status >= 500)
  }
  if (!json || typeof json.resultCd !== 'string') throw new VsdcError('Unexpected VSDC response.', null, false)
  return json
}

/** Throws unless resultCd is 000. */
export function expectOk<T>(r: VsdcResult<T>, what: string): VsdcResult<T> {
  if (r.resultCd === '000') return r
  const msg = r.resultMsg || RESULT_TEXT[r.resultCd] || 'Unknown error'
  throw new VsdcError(`${what}: ${msg} (ZRA code ${r.resultCd})`, r.resultCd, RETRYABLE.has(r.resultCd))
}

// ---- Typed calls --------------------------------------------------------------

export type InitInfo = {
  tpin?: string; taxprNm?: string; bhfId?: string; bhfNm?: string
  sdcId?: string; sdicId?: string; mrcNo?: string
}

export async function selectInitInfo(baseUrl: string, tpin: string, bhfId: string, dvcSrlNo: string) {
  return vsdcCall<{ info?: InitInfo } & InitInfo>(baseUrl, '/initializer/selectInitInfo', { tpin, bhfId, dvcSrlNo })
}

export type SaleReceipt = {
  rcptNo: number
  intrlData: string
  rcptSign: string
  vsdcRcptPbctDate: string
  sdcId: string
  mrcNo: string
  qrCodeUrl?: string
}

export async function saveSales(baseUrl: string, payload: unknown) {
  return vsdcCall<SaleReceipt>(baseUrl, '/trnsSales/saveSales', payload)
}

export async function selectInvoice(baseUrl: string, tpin: string, bhfId: string, invcSdcId: string, cisInvcNo: string) {
  return vsdcCall<SaleReceipt & { cisInvcNo?: string }>(baseUrl, '/trnsSales/selectInvoice', { tpin, bhfId, invcSdcId, cisInvcNo })
}

export async function saveItem(baseUrl: string, payload: unknown) {
  return vsdcCall(baseUrl, '/items/saveItem', payload)
}
