import { frameSessions, localFrames, type CdpTarget } from './debuggerSession'

/**
 * A frame named by its URL instead of by a ref (`frame=` on a read and on a
 * selector act).
 *
 * Every other route into a frame starts from a ref, and a ref needs a prior
 * read of the frame: on a hash-routed app each route change kills the refs,
 * so each blade cost one whole-page read just to mint a handle on a frame
 * whose address the agent already knew. This resolves the address itself to
 * the same addressee a frame ref resolves to (`locateFrame`'s shape: a
 * session for a cross-origin frame, the shared session plus a `frameId` for
 * a same-process one), so everything downstream of it (probe worlds, input
 * dispatch, delivery probes, frame attribution) is the code refs already
 * exercise.
 *
 * The text is matched against the URL a page read PRINTS on that frame's
 * `- iframe "<url>"` line, so what the agent can see is exactly what it can
 * pass: the cached target URL for a cross-origin frame, `Page.Frame.url`
 * (no fragment) for a same-process one. The page's own top document is never
 * a candidate: it needs no scope.
 */

/** One frame on the page, as a frame scope can address it. */
export interface FrameCandidate {
  /** The stable frame token (target id == `Page.FrameId`). */
  token: string
  url: string
  session: CdpTarget
}

export type FrameScopeResolution =
  | { ok: true; token: string; url: string; session: CdpTarget }
  | { ok: false; reason: 'no-match' | 'ambiguous'; error: string }

/** How many candidate URLs a refusal lists, and how much of each. A frame
 *  URL is page-chosen and can run to kilobytes of query string; the list is
 *  there to let the agent pick a distinguishing piece, not to dump them. */
const MAX_LISTED = 8
const MAX_URL_CHARS = 160
/** A cold attach announces existing cross-origin frames moments after the
 *  attach the caller already holds, so a miss on the first look is retried
 *  inside this bound before it is believed (same bound and cadence as
 *  `frameSessionByTargetId`). */
const ANNOUNCE_WAIT_MS = 1_500
const ANNOUNCE_POLL_MS = 100

/**
 * Every frame document on the page: same-process frames of the root, each
 * cross-origin frame, and each cross-origin frame's own same-process
 * children. The same discovery pass a full page read makes.
 */
export async function listFrames(tabId: number): Promise<FrameCandidate[]> {
  // Listed again when a cross-origin frame announced itself during the walk
  // (each `getFrameTree` is a round trip, and a cold attach announces a
  // nested frame moments after its parent): a frame missing from the list
  // could make an ambiguous text look unique. Bounded, because a page that
  // keeps adding frames must not hold a command here.
  for (let attempt = 0; ; attempt += 1) {
    const before = frameSessions(tabId).length
    const frames = await listFramesOnce(tabId)
    if (frameSessions(tabId).length === before || attempt >= 2) return frames
  }
}

async function listFramesOnce(tabId: number): Promise<FrameCandidate[]> {
  const out: FrameCandidate[] = []
  for (const f of await localFrames(tabId)) {
    out.push({ token: f.frameId, url: f.url, session: { tabId, frameId: f.frameId } })
  }
  for (const frame of frameSessions(tabId)) {
    out.push({
      token: frame.targetId,
      url: frame.url,
      session: { tabId, sessionId: frame.sessionId },
    })
    for (const f of await localFrames({ tabId, sessionId: frame.sessionId })) {
      out.push({
        token: f.frameId,
        url: f.url,
        session: { tabId, sessionId: frame.sessionId, frameId: f.frameId },
      })
    }
  }
  return out
}

/**
 * A frame URL as an error names it: cut, then quoted AS A STRING LITERAL.
 *
 * The URL is page-chosen, and not only its length: a `data:` frame keeps
 * raw quotes and spaces in its URL (measured on Chrome 152), so a bare
 * pair of quotes around it lets the page close ours early and write the
 * rest of the sentence. The escaping is what keeps one URL one token.
 */
export function frameLabel(url: string): string {
  const clean = url || '(no URL)'
  return JSON.stringify(clean.length > MAX_URL_CHARS ? `${clean.slice(0, MAX_URL_CHARS)}...` : clean)
}

function listed(frames: FrameCandidate[]): string {
  const head = frames
    .slice(0, MAX_LISTED)
    .map((f) => frameLabel(f.url))
    .join(', ')
  const more = frames.length - MAX_LISTED
  return more > 0 ? `${head}, and ${more} more` : head
}

/** The unique frame the text names, or null with why not. An exact URL
 *  wins over substring matches, so a frame whose whole URL is a prefix of
 *  another's stays addressable. */
function pick(frames: FrameCandidate[], needle: string): FrameCandidate[] {
  const exact = frames.filter((f) => f.url === needle)
  if (exact.length === 1) return exact
  return frames.filter((f) => f.url.includes(needle))
}

/**
 * Resolve the text of a frame scope to the one frame whose URL contains it.
 *
 * Refuses rather than guesses: no match and several matches both come back
 * as errors that list what IS on the page, because acting in the wrong
 * frame is the wrong-click class the ref fingerprint exists to prevent, and
 * a selector carries no fingerprint to catch it afterwards.
 *
 * `waitMs: 0` is for a poll loop, which is its own retry.
 */
export async function resolveFrameScope(
  tabId: number,
  needle: string,
  opts: { waitMs?: number } = {},
): Promise<FrameScopeResolution> {
  const deadline = Date.now() + (opts.waitMs ?? ANNOUNCE_WAIT_MS)
  let frames: FrameCandidate[]
  let hits: FrameCandidate[]
  for (;;) {
    frames = await listFrames(tabId)
    hits = pick(frames, needle)
    if (hits.length > 0 || Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, ANNOUNCE_POLL_MS))
  }
  if (hits.length === 1) {
    const hit = hits[0]
    return { ok: true, token: hit.token, url: hit.url, session: hit.session }
  }
  const quoted = frameLabel(needle)
  if (hits.length === 0) {
    const inventory = frames.length
      ? `The frames on this page: ${listed(frames)}. Pass text that one of those URLs contains ` +
        '(matching is case-sensitive)'
      : 'This page has no frames right now, so there is nothing to scope into: drop frame, ' +
        'or wait for the frame to load'
    return {
      ok: false,
      reason: 'no-match',
      error: `no frame on this page has a URL containing ${quoted}. ${inventory}.`,
    }
  }
  return {
    ok: false,
    reason: 'ambiguous',
    error:
      `${hits.length} frames have a URL containing ${quoted}: ${listed(hits)}. A frame scope ` +
      'must name exactly one frame: pass a longer piece of the URL (a whole URL always wins ' +
      'over a partial match). Frames that share one URL cannot be told apart this way; read ' +
      "the page and use the ref on that frame's own RootWebArea line instead.",
  }
}

/** The `frame` argument as the executors read it: a non-blank string, or
 *  absent. Anything else (a number, an empty string) is treated as not
 *  given rather than matched against. */
export function frameArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text ? text : undefined
}
