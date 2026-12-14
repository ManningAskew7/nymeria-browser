/**
 * Downloads a driven tab started, from the debugger's Page events (#627).
 *
 * A click that starts a download used to leave exactly one trace in an act
 * result, and it was a lie: when a navigation turns into a download Chrome
 * cancels the Document request after its 2xx, so the network buffer held a
 * same-origin `canceled` Document, which `classifiedFailures` ranks first.
 * An agent told to weigh same-origin failures heaviest then retried (a
 * second download) or reported that the export failed. A download that needs
 * no navigation (a link with a `download` attribute, a script-made blob)
 * left no trace at all.
 *
 * Measured 2026-12-14 on Chrome 153, tab session:
 * - `Page.downloadWillBegin` {frameId, guid, url, suggestedFilename} and
 *   `Page.downloadProgress` {guid, totalBytes, receivedBytes, state} fire for
 *   all three kinds. Both are marked deprecated in the protocol in favour of
 *   the `Browser` domain, which `chrome.debugger` does not expose, so these
 *   are the only download events an extension can have without the
 *   `downloads` permission. If a Chrome release drops them, results simply
 *   lose the `downloads` key and the canceled request shows again: degraded,
 *   never wrong.
 * - For a navigation download the event lands a few milliseconds AFTER the
 *   request's `Network.loadingFailed`, so a reader that looks between the
 *   two sees the false failure. `awaitDownloadEvent` is the bounded wait for
 *   exactly that shape.
 * - A download started inside a cross-origin frame reports on THAT frame's
 *   session and nowhere else, which is why frame sessions enable `Page`
 *   (`FRAME_CAPTURE_DOMAINS`).
 * - The file lands in the Downloads folder of the machine the browser runs
 *   on. Neither event carries the saved path.
 *
 * State is in memory per worker, like the other capture buffers. Progress is
 * only reported while the debugger session that saw the start is attached,
 * so a record still in progress when its session ends flips to `unknown`:
 * the download goes on, the watching does not, and a stale "in progress"
 * would read as a claim. "Its session" is the tab's attach, or for a
 * download a cross-origin frame started, that frame's own session.
 *
 * Not seen at all: a link that opens a NEW TAB and downloads there
 * (`target="_blank"`). Chrome closes that tab again and the event fires on
 * a session nobody attached (measured), so the opener's result shows
 * neither a download nor a failure. Only the `downloads` permission would
 * see it (main-repo backlog #713).
 */

import { frameOriginForSession, onCdpEvent, onSessionEnd } from './debuggerSession'
import { downloadShapedSince, markDownload } from './networkBuffer'

export type DownloadState = 'in_progress' | 'completed' | 'canceled' | 'unknown'

interface DownloadRecord {
  guid: string
  url: string
  suggestedFilename: string | null
  state: DownloadState
  receivedBytes: number | null
  totalBytes: number | null
  /** Origin of the cross-origin frame that started it; null for the page. */
  frame: string | null
  /** The frame session that reported it, whose end stops its progress. */
  sessionId: string | null
  at: number
  updatedAt: number
}

/** What a result shows for one download. Absent keys are unknown. */
export interface DownloadPayload {
  url: string
  /** Full length, present only when `url` was cut. */
  url_chars?: number
  suggested_filename?: string
  state: DownloadState
  received_bytes?: number
  total_bytes?: number
  frame?: string
}

const MAX_PER_TAB = 20
/**
 * A download's URL can be a megabyte long (`data:` and nothing else needs
 * to be), and a filename comes from a response header or an attribute, so
 * both are cut: no single result may dump that into the driving agent's
 * context.
 */
const MAX_URL_CHARS = 500
const MAX_FILENAME_CHARS = 200
/** Downloads one result lists; one action rarely starts more than one. */
export const MAX_DOWNLOADS_IN_RESULT = 5
/** How long a download-shaped request waits for its event (measured: ~8 ms). */
export const DOWNLOAD_EVENT_WAIT_MS = 250
const DOWNLOAD_EVENT_POLL_MS = 25

const records = new Map<number, DownloadRecord[]>()

function stateFrom(raw: unknown): DownloadState {
  if (raw === 'inProgress') return 'in_progress'
  if (raw === 'completed' || raw === 'canceled') return raw
  return 'unknown'
}

function bytes(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null
}

function onWillBegin(tabId: number, params: unknown, sessionId: string | undefined): void {
  const p = params as { guid?: unknown; url?: unknown; suggestedFilename?: unknown }
  if (typeof p.guid !== 'string' || typeof p.url !== 'string') return
  const list = records.get(tabId) ?? []
  records.set(tabId, list)
  if (list.some((r) => r.guid === p.guid)) return
  const now = Date.now()
  list.push({
    guid: p.guid,
    url: p.url,
    suggestedFilename:
      typeof p.suggestedFilename === 'string' && p.suggestedFilename ? p.suggestedFilename : null,
    state: 'in_progress',
    receivedBytes: null,
    totalBytes: null,
    frame: sessionId ? frameOriginForSession(tabId, sessionId) : null,
    sessionId: sessionId ?? null,
    at: now,
    updatedAt: now,
  })
  if (list.length > MAX_PER_TAB) list.splice(0, list.length - MAX_PER_TAB)
  // The request that became this download is not a failed request. Marked
  // on the buffer entry itself, so every reader of the buffer agrees.
  markDownload(tabId, p.url)
}

function onProgress(tabId: number, params: unknown): void {
  const p = params as {
    guid?: unknown
    state?: unknown
    receivedBytes?: unknown
    totalBytes?: unknown
  }
  const record = records.get(tabId)?.find((r) => r.guid === p.guid)
  if (!record) return
  record.state = stateFrom(p.state)
  record.receivedBytes = bytes(p.receivedBytes) ?? record.receivedBytes
  // Chrome reports 0 for a length it does not know (chunked responses).
  const total = bytes(p.totalBytes)
  if (total !== null && total > 0) record.totalBytes = total
  record.updatedAt = Date.now()
}

/**
 * The session watching these downloads ended: the tab's whole attach, or
 * (given `sessionId`) one cross-origin frame's session, which is where that
 * frame's progress was being reported.
 */
function onEnd(tabId: number, sessionId?: string): void {
  for (const record of records.get(tabId) ?? []) {
    if (record.state !== 'in_progress') continue
    if (sessionId === undefined || record.sessionId === sessionId) record.state = 'unknown'
  }
}

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function payloadFor(r: DownloadRecord): DownloadPayload {
  return {
    url: cut(r.url, MAX_URL_CHARS),
    ...(r.url.length > MAX_URL_CHARS ? { url_chars: r.url.length } : {}),
    ...(r.suggestedFilename !== null
      ? { suggested_filename: cut(r.suggestedFilename, MAX_FILENAME_CHARS) }
      : {}),
    state: r.state,
    ...(r.receivedBytes !== null ? { received_bytes: r.receivedBytes } : {}),
    ...(r.totalBytes !== null ? { total_bytes: r.totalBytes } : {}),
    ...(r.frame !== null ? { frame: r.frame } : {}),
  }
}

/** Downloads that began at or after `since`, oldest first. */
export function downloadsSince(tabId: number, since: number): DownloadPayload[] {
  return (records.get(tabId) ?? []).filter((r) => r.at >= since).map(payloadFor)
}

/**
 * The newest `limit` downloads this worker saw on the tab, oldest first,
 * each with how long ago it began and was last heard from. The health read:
 * the way back to a download whose act had already answered (a slow export
 * begins after its click returned).
 */
export function recentDownloads(
  tabId: number,
  limit: number,
): Array<DownloadPayload & { age_ms: number; updated_age_ms: number }> {
  const now = Date.now()
  return (records.get(tabId) ?? []).slice(-limit).map((r) => ({
    ...payloadFor(r),
    age_ms: Math.max(0, now - r.at),
    updated_age_ms: Math.max(0, now - r.updatedAt),
  }))
}

/**
 * How close a download's start must be to a navigation's abort for the two
 * to be one event. Measured a few milliseconds apart; a second is slack for
 * a busy worker, and far short of a person's next click.
 */
const SAME_EVENT_MS = 1_000

/**
 * Did a download begin at the moment a navigation died? Chrome aborts a
 * navigation it turns into a download, so the health read's
 * `navigation_error` (net::ERR_ABORTED) stood there afterwards looking like
 * a failure. This lets it say what the abort was.
 */
export function downloadBeganNear(tabId: number, at: number): boolean {
  return (records.get(tabId) ?? []).some((r) => Math.abs(r.at - at) <= SAME_EVENT_MS)
}

/**
 * Give a download-shaped request its event before anyone reads it as a
 * failure. Returns at once unless the buffer holds, since `since`, a
 * Document request that got a 2xx and was then canceled with no download
 * claiming it: the one shape where the answer is a few milliseconds away.
 * Anything else with that shape pays the whole wait once (a navigation the
 * site itself canceled, an embedded frame torn down after its headers
 * arrived); a page with no such request pays nothing.
 */
export async function awaitDownloadEvent(
  tabId: number,
  since: number,
  maxMs: number = DOWNLOAD_EVENT_WAIT_MS,
): Promise<void> {
  const deadline = Date.now() + maxMs
  while (downloadShapedSince(tabId, since) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_EVENT_POLL_MS))
  }
}

export function clearTabDownloads(tabId: number): void {
  records.delete(tabId)
}

let installed = false

export function installDownloadWatch(): () => void {
  if (installed) return () => undefined
  installed = true
  const offEvents = onCdpEvent((tabId, method, params, sessionId) => {
    if (method === 'Page.downloadWillBegin') onWillBegin(tabId, params, sessionId)
    else if (method === 'Page.downloadProgress') onProgress(tabId, params)
    else if (method === 'Target.detachedFromTarget') {
      const gone = (params as { sessionId?: unknown }).sessionId
      if (typeof gone === 'string') onEnd(tabId, gone)
    }
  })
  const offEnd = onSessionEnd((tabId) => onEnd(tabId))
  return () => {
    offEvents()
    offEnd()
    installed = false
  }
}

export function resetForTests(): void {
  records.clear()
  installed = false
}

/** Stage a download without the CDP router, for the commands' own tests. */
export const __test = { begin: onWillBegin, progress: onProgress }
