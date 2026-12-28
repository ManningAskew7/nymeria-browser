/**
 * Per-tab ring buffer of network requests, fed by CDP Network events.
 *
 * This is the other half of "did that action actually work". The console
 * catches thrown errors; this catches the request that came back 500 without
 * throwing anything, which is the more common silent failure on a real site.
 *
 * Capture starts when the debugger attaches, not when the tool is first
 * called. Anthropic's Claude-in-Chrome starts on first call, which means the
 * first question you ask about the network is always answered "nothing yet"
 * and you have to reload to see anything. Enabling at attach costs one CDP
 * call per tab and removes that whole class of confusion.
 *
 * It is not CONTINUOUS, though, and the reader owns saying so: the session
 * is released after an idle linger (DETACH_LINGER_MS), so anything the page
 * does between commands is never seen. `network.ts` asks the session layer
 * (`isAttached` plus `everAttached`) to tell a never-watched tab from a
 * lapsed one and flags both, because an unqualified empty answer reads as a
 * claim about the page.
 *
 * Requests from cross-origin frame sessions land here too (#177),
 * frame-attributed; one buffer per tab, shared across its frames, so a
 * noisy frame can evict root entries (a diagnosis window, not a recorder).
 */

import { frameOriginForSession, onCdpEvent } from './debuggerSession'

export interface NetworkEntry {
  url: string
  method: string
  status?: number
  mime_type?: string
  /** Set when the request failed outright (DNS, abort, blocked). */
  error?: string
  resource_type?: string
  ts: number
  /**
   * Origin of the cross-origin frame that made the request (#177). Absent
   * for the top document, so root entries keep their pre-#177 shape.
   */
  frame?: string
  /**
   * The request became a file download (#627): Chrome cancels a navigation
   * it turns into a download, so the entry carries `error: "canceled"`
   * after a 2xx and would otherwise read as a failed page load. Set by
   * `markDownload` when the download event names this URL. Such an entry is
   * never a failure, here or for any reader.
   */
  download?: true
}

const MAX_PER_TAB = 200

const buffers = new Map<number, NetworkEntry[]>()
/**
 * Correlation key -> entry, so a response can find the request that opened
 * it. Keys are `<sessionId or root>:<requestId>` (#177): requestIds are
 * only unique WITHIN a CDP session, so two frames (or a frame and the root)
 * can reuse the same id and must not cross-contaminate.
 */
const pending = new Map<number, Map<string, NetworkEntry>>()

function correlationKey(sessionId: string | undefined, requestId: string): string {
  return `${sessionId ?? 'root'}:${requestId}`
}

function bufferFor(tabId: number): NetworkEntry[] {
  const buf = buffers.get(tabId) ?? []
  buffers.set(tabId, buf)
  return buf
}

function pendingFor(tabId: number): Map<string, NetworkEntry> {
  const map = pending.get(tabId) ?? new Map<string, NetworkEntry>()
  pending.set(tabId, map)
  return map
}

export function push(tabId: number, entry: NetworkEntry): void {
  const buf = bufferFor(tabId)
  buf.push(entry)
  if (buf.length > MAX_PER_TAB) buf.splice(0, buf.length - MAX_PER_TAB)
}

/** Entries currently buffered for a tab, unfiltered (the health read). */
export function count(tabId: number): number {
  return buffers.get(tabId)?.length ?? 0
}

/**
 * A request that failed outright or came back with an error status. An
 * entry marked as a download is neither, whatever its `error` says: the
 * cancel is how Chrome hands the response over to the download.
 */
function isFailure(e: NetworkEntry): boolean {
  if (e.download) return false
  return Boolean(e.error) || (typeof e.status === 'number' && e.status >= 400)
}

function isDocument(e: NetworkEntry): boolean {
  return e.resource_type === 'Document'
}

/**
 * Mark the request that became a download (#627), so nothing reports it as
 * failed. The download event carries no request id an extension can join on,
 * so the join is the URL: the newest Document request for it. Measured on
 * Chrome 153: the event's URL KEEPS a `#fragment` that a request URL never
 * has (so it is cut before comparing), and after a redirect it is the FINAL
 * URL, which is the hop Chrome cancels. A download that needed no navigation
 * (a `download` attribute, a blob) has no request here, which is a no-op.
 *
 * Only a request that Chrome canceled, or one still in flight (the two
 * events can arrive in either order), is the download's. A page's own
 * finished load of the same URL is not, nor is a load that failed for
 * another reason, nor one that came back with an error status: those stay
 * what they are even if something later downloads the same address.
 */
export function markDownload(tabId: number, url: string): void {
  const bare = url.split('#', 1)[0]
  const buf = buffers.get(tabId) ?? []
  const inFlight = new Set(pending.get(tabId)?.values() ?? [])
  for (let i = buf.length - 1; i >= 0; i--) {
    const e = buf[i]
    if (e.url !== bare || !isDocument(e)) continue
    if (typeof e.status === 'number' && e.status >= 400) return
    if (e.error ? e.error !== 'canceled' : !inFlight.has(e)) return
    e.download = true
    return
  }
}

/**
 * Is there, since `since`, a request shaped like a download that no
 * download has claimed: a Document that got a 2xx and was then canceled?
 * That is what a navigation download looks like in the instant between its
 * `loadingFailed` and its download event (#627), and the only case worth a
 * short wait before the entry is read as a failure.
 */
export function downloadShapedSince(tabId: number, since: number): boolean {
  return (buffers.get(tabId) ?? []).some(
    (e) =>
      e.ts >= since &&
      !e.download &&
      isDocument(e) &&
      e.error === 'canceled' &&
      typeof e.status === 'number' &&
      e.status >= 200 &&
      e.status < 300 &&
      // The two 2xx answers that end a navigation with nothing to load and
      // nothing to save.
      e.status !== 204 &&
      e.status !== 205,
  )
}

export interface ReadOptions {
  url_pattern?: string
  only_failures?: boolean
  /** Newest N entries. OMIT for everything buffered; 0 returns none. */
  limit?: number
  since?: number
}

export function read(tabId: number, opts: ReadOptions = {}): NetworkEntry[] {
  let out = (buffers.get(tabId) ?? []).slice()
  if (opts.since != null) out = out.filter((e) => e.ts >= (opts.since as number))
  if (opts.url_pattern) {
    const needle = opts.url_pattern
    out = out.filter((e) => e.url.includes(needle))
  }
  if (opts.only_failures) out = out.filter(isFailure)
  // `limit: 0` means ZERO. It used to fall through a `> 0` guard and return
  // the WHOLE buffer, so the one spelling that unambiguously asks for nothing
  // returned the most this can give (up to MAX_PER_TAB). Unlimited is spelled
  // by omitting the option.
  if (typeof opts.limit === 'number') {
    const limit = Math.max(0, Math.trunc(opts.limit))
    if (out.length > limit) out = out.slice(out.length - limit)
  }
  return out
}

/**
 * Failures only: what the post-action verification payload reports.
 *
 * `limit` follows `read`'s convention, so OMITTING it means everything
 * buffered in the window. The act payload does omit it: its own ranking and
 * cap decide what is shown, and a pre-truncation to the newest N happens
 * BEFORE any of that, which silently starves an older real failure out of the
 * ranking whenever a burst of noise follows it. The buffer is already bounded
 * at MAX_PER_TAB, so unbounded here is O(200) at worst.
 */
export function failuresSince(tabId: number, since: number, limit?: number): NetworkEntry[] {
  return read(tabId, { since, only_failures: true, ...(limit === undefined ? {} : { limit }) })
}

export function clear(tabId: number): void {
  buffers.delete(tabId)
  pending.delete(tabId)
}

let captureInstalled = false

export function installCdpNetworkCapture(): () => void {
  if (captureInstalled) return () => undefined
  captureInstalled = true
  const unsubscribe = onCdpEvent((tabId, method, params, sessionId) => {
    if (method === 'Network.requestWillBeSent') {
      const p = params as {
        requestId?: string
        request?: { url?: string; method?: string }
        type?: string
      }
      if (!p.requestId || !p.request?.url) return
      const entry: NetworkEntry = {
        url: p.request.url,
        method: p.request.method ?? 'GET',
        resource_type: p.type,
        ts: Date.now(),
        ...(sessionId ? { frame: frameOriginForSession(tabId, sessionId) } : {}),
      }
      pendingFor(tabId).set(correlationKey(sessionId, p.requestId), entry)
      push(tabId, entry)
      return
    }
    if (method === 'Network.responseReceived') {
      const p = params as {
        requestId?: string
        response?: { status?: number; mimeType?: string }
      }
      if (!p.requestId) return
      const entry = pendingFor(tabId).get(correlationKey(sessionId, p.requestId))
      if (!entry) return
      // Mutating the entry already in the buffer keeps request order intact.
      entry.status = p.response?.status
      entry.mime_type = p.response?.mimeType
      return
    }
    if (method === 'Network.loadingFailed') {
      const p = params as { requestId?: string; errorText?: string; canceled?: boolean }
      if (!p.requestId) return
      const key = correlationKey(sessionId, p.requestId)
      const entry = pendingFor(tabId).get(key)
      if (!entry) return
      entry.error = p.canceled ? 'canceled' : (p.errorText ?? 'failed')
      pendingFor(tabId).delete(key)
      return
    }
    if (method === 'Network.loadingFinished') {
      const p = params as { requestId?: string }
      if (p.requestId) pendingFor(tabId).delete(correlationKey(sessionId, p.requestId))
    }
  })
  return () => {
    unsubscribe()
    captureInstalled = false
  }
}

export function resetForTests(): void {
  buffers.clear()
  pending.clear()
  captureInstalled = false
}
