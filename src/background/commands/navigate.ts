import type { CommandResult } from '../../shared/types'
import {
  blockedByDialogError,
  holdsNavigation,
  raceStandingDialog,
  standingDialogPayload,
} from '../dialogs'
import type { StandingDialog } from '../dialogs'
import {
  commitSeq,
  commitSince,
  navigationError,
  navigationPending,
  sameDocumentSince,
  waitForNavSignal,
} from '../navWatch'
import { domainEnabled, withBestEffortSession } from '../debuggerSession'
import { clear as clearRefs } from '../snapshotRefs'
import { downloadsSince, MAX_DOWNLOADS_IN_RESULT } from '../downloads'
import { downloadShapedSince } from '../networkBuffer'
import { statusPayload } from '../statusWatch'
import { DEFAULT_QUIET_MS, TAB_LOAD_WAIT_MS, settle, waitForTabComplete } from '../settle'

// NB `history.ts` (back/forward) still determines its outcome the OLD way
// (`waitForTabComplete` + url comparison): upgrading it to this module's
// commit-signal shape needs a live BFCache measurement first (a cached
// back/forward restore may not fire the same webNavigation events), recorded
// on backlog #160. The docstrings scope the honest contract accordingly; do
// not extend them to back/forward without doing the code first.

interface NavigateArgs {
  tab_id: number
  url: string
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:'])

/**
 * How long after `tabs.update` a navigation gets to START (onBeforeNavigate)
 * before the never-left verdict. Starting is browser-process work and takes
 * milliseconds; this deadline is generous slack, not an expected wait. It is
 * what replaces the old shape, which rode the full 25s load wait and then
 * reported `ok: true` with the starting url sitting quietly in the payload.
 */
const NAV_START_DEADLINE_MS = 2_000

/**
 * The beat a dead navigation gets before the aborted verdict. An abort is
 * often a REPLACEMENT (the page redirecting the navigation we started aborts
 * ours and starts its own moments later); judging at the abort instant would
 * false-fail those, and a false failure aborts the rest of a batch.
 */
const ERROR_SETTLE_MS = 300

/**
 * The longest a same-document move waits for the app to redraw (#619). A
 * synchronous router finishes in a frame or two and pays the quiet window
 * only; this bound is for a page that never goes quiet (a ticker, a
 * spinner), where waiting longer would buy nothing. Far below the load wait
 * on purpose: nothing is loading.
 */
const SAME_DOCUMENT_SETTLE_MAX_MS = 2_000

function isAllowedUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return ALLOWED_SCHEMES.has(u.protocol)
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type NavProgress =
  | { kind: 'committed'; url: string; complete: boolean }
  | { kind: 'same-document'; url: string }
  | { kind: 'pending'; url: string }
  | { kind: 'aborted'; error: string | null }
  | { kind: 'never-started' }
  | { kind: 'tab-gone' }

/**
 * Determine what actually happened to the navigation, from the
 * browser-process record (navWatch) rather than from comparing url strings.
 *
 * String comparison is the shape that was built and REVERTED 2026-08-11: it
 * false-failed slow-TTFB navigations, tripped on url normalization, failed
 * open when the OLD document read complete, and could never see a same-url
 * navigation. Navigation signals have none of those failure modes, and the
 * same-document signal covers the one case string comparison got right
 * (a fragment or pushState move fires no commit at all).
 */
async function navigationOutcome(
  tabId: number,
  seqBefore: number,
  t0: number,
): Promise<NavProgress> {
  const deadline = t0 + TAB_LOAD_WAIT_MS
  // Advanced past a handled abort so a consumed error cannot re-trigger the
  // pre-check on the next lap; commits use seq and are unaffected.
  let signalSince = t0
  let inStartWindow = true
  for (;;) {
    const windowEnd = inStartWindow ? Math.min(t0 + NAV_START_DEADLINE_MS, deadline) : deadline
    const signal = await waitForNavSignal(
      tabId,
      seqBefore,
      signalSince,
      Math.max(0, windowEnd - Date.now()),
    )
    if (signal?.kind === 'commit') {
      const complete = await waitForTabComplete(tabId, Math.max(0, deadline - Date.now()))
      return { kind: 'committed', url: signal.url, complete }
    }
    if (signal?.kind === 'same-document') return { kind: 'same-document', url: signal.url }
    if (signal?.kind === 'removed') return { kind: 'tab-gone' }
    if (signal?.kind === 'error') {
      await sleep(ERROR_SETTLE_MS)
      const followedBy =
        commitSince(tabId, seqBefore) ??
        navigationPending(tabId, t0) ??
        sameDocumentSince(tabId, signalSince)
      if (followedBy) {
        signalSince = Date.now()
        inStartWindow = false
        continue
      }
      return { kind: 'aborted', error: signal.error }
    }
    // null: this window's deadline passed with no signal.
    if (inStartWindow) {
      if (!navigationPending(tabId, t0)) return { kind: 'never-started' }
      inStartWindow = false
      continue
    }
    const stillPending = navigationPending(tabId, t0)
    if (stillPending) return { kind: 'pending', url: stillPending.url }
    // Pending evaporated with neither commit nor error record: aborted,
    // cause unrecorded (safety net; the events should always say which).
    return { kind: 'aborted', error: navigationError(tabId, t0)?.error ?? null }
  }
}

function neverStartedError(stayedOn: string | undefined, requested: string): string {
  return (
    `the navigation to ${requested} never started: the tab is still on ` +
    `${stayedOn ?? 'its previous page'}. Chrome may have refused the URL, or ` +
    'the tab may be held by something this session cannot see (a dialog ' +
    'raised before any attach). Re-check the URL, or read the page to see ' +
    'where you are.'
  )
}

/**
 * A 2xx answer to a navigation that then never arrived: how a download reads
 * from here. 204 and 205 are the 2xx answers that end a navigation with no
 * download.
 */
function couldBeDownload(httpStatus: number | undefined): boolean {
  return (
    typeof httpStatus === 'number' &&
    httpStatus >= 200 &&
    httpStatus < 300 &&
    httpStatus !== 204 &&
    httpStatus !== 205
  )
}

function abortedError(
  stayedOn: string | undefined,
  requested: string,
  reason: string | null,
  httpStatus: number | undefined,
  watched: boolean,
  downloadShaped: boolean,
): string {
  // The auth class gets its own copy (#166, measured 2026-08-15): the site
  // demanded an HTTP login and Chrome cancelled the prompt instead of
  // showing it, which it does when the window is hidden or occluded (a
  // fullscreen app over the browser was the measured trigger). Two things
  // the generic triple cannot tell the agent: credentials are the actual
  // blocker, and a cancelled challenge can leave the TAB's input silently
  // suppressed afterwards (#173), so retrying here compounds the problem.
  if (reason?.includes('ERR_INVALID_AUTH_CREDENTIALS')) {
    return (
      `the navigation to ${requested} reached the site, but it demanded a login ` +
      `(HTTP authentication) and Chrome cancelled the prompt (${reason}). Chrome does ` +
      'this when its window is hidden or covered by another application, so the user ' +
      'may not have seen anything. The tab is still on ' +
      `${stayedOn ?? 'its previous page'}, and after a cancelled login challenge ` +
      'input to this tab may be silently suppressed: prefer a FRESH tab for further ' +
      'work, and ask the user for credentials or to bring Chrome to the front.'
    )
  }
  const named = reason ? ` (Chrome reported ${reason})` : ''
  // WATCHED (#712): the debugger session was attached, with its Page domain
  // answering, from before the navigation began, and it reported no
  // download. The unwatched copies below would then send the agent the wrong
  // way ("the file is most likely saving, do not navigate again" about a
  // load that was simply canceled). Stated as what was observed ("reported
  // no download"), never as what happened: the events are Chrome's, and
  // deprecated (`downloads.ts`: degraded, never wrong). So after a 2xx
  // answer, which is exactly how a download reads, the copy still stops
  // short of calling a retry safe. The 2xx is known two ways: the
  // page-status grant's `httpStatus`, and `downloadShaped`, the session's
  // own network record of a Document that got a 2xx and was then canceled,
  // which needs no grant (most desktops have not given it). It does not send
  // the reader to chrome_health: that list is filled by the same events
  // whose loss this hedges. And only Chrome's own ERR_ABORTED gets the
  // "something canceled it" reading: any other error names its cause.
  if (watched) {
    const answered = typeof httpStatus === 'number' ? `, after the server answered ${httpStatus}` : ''
    const head =
      `the navigation to ${requested} started but never arrived${named}${answered}. ` +
      'The browser session was watching and reported no download'
    const tail = ` The tab is still on ${stayedOn ?? 'its previous page'}.`
    if (reason && reason !== 'net::ERR_ABORTED') {
      return `${head}; the error Chrome reported is the cause.${tail}`
    }
    if (downloadShaped || couldBeDownload(httpStatus)) {
      return (
        `${head}, so the site or an extension most likely canceled the load, or ` +
        'Chrome blocked it. But the server answered 2xx before the load was dropped, ' +
        'which is also exactly how a download looks: if this URL should be a file, ' +
        `navigating again may download it a second time.${tail}`
      )
    }
    return (
      `${head}, so the site or an extension canceled the load, or Chrome blocked it.${tail}`
    )
  }
  // A 2xx and then an abort is how a download reads from here (#627): the
  // server answered, and Chrome handed the response to the download instead
  // of loading it. With no debugger session (the attach was refused: the tab
  // sat on a page the debugger may not touch, or was discarded) there is no
  // download event to confirm it, so this stays a failure, but the copy must
  // stop an agent from navigating again to "retry", which downloads the file
  // twice.
  if (couldBeDownload(httpStatus)) {
    return (
      `the navigation to ${requested} started but never arrived${named}, after the ` +
      `server answered ${httpStatus}. That is what a download looks like: the file is ` +
      'most likely saving to the Downloads folder of the machine the browser runs on, ' +
      'so do not navigate again to retry (that downloads it a second time). The site ' +
      'or an extension canceling the load is the other cause. The tab is still on ' +
      `${stayedOn ?? 'its previous page'}.`
    )
  }
  return (
    `the navigation to ${requested} started but never arrived${named}. ` +
    'This happens when the URL triggered a download, the site or an ' +
    'extension canceled it, or Chrome blocked it. The tab is still on ' +
    `${stayedOn ?? 'its previous page'}.`
  )
}

export async function execNavigate(args: unknown): Promise<CommandResult> {
  const a = args as NavigateArgs
  if (typeof a.tab_id !== 'number') {
    return { ok: false, status: 'error', error: 'tab_id required' }
  }
  if (!isAllowedUrl(a.url)) {
    return { ok: false, status: 'error', error: 'url must be http:// or https://' }
  }
  // Attached BEFORE the navigation starts, and held until its outcome is
  // known (#712). The navigation itself never needs the session (it is
  // driven from the browser process, which is why it works on a wedged tab),
  // so the attach is best effort and a refusal changes nothing below. What
  // it buys when it lands: the download event that turns "started but never
  // arrived" into "the file is downloading" on a tab nothing had touched
  // yet, console and network capture of the load itself, and ownership of a
  // beforeunload the page being left raises. The enables are not awaited:
  // they are dispatched before `tabs.update` is, and the browser-side half
  // of each (which is what sees a navigation request and a download) runs
  // when its message is processed.
  return withBestEffortSession(a.tab_id, (held) => navigate(a, held))
}

async function navigate(a: NavigateArgs, held: boolean): Promise<CommandResult> {
  const seqBefore = commitSeq(a.tab_id)
  const t0 = Date.now()
  const tab = await chrome.tabs.update(a.tab_id, { url: a.url })
  clearRefs(a.tab_id)

  // Raced against a dialog opening (#169): a beforeunload holds the tab on
  // its old page, and riding the wait out against a known, named cause would
  // be the old dishonest shape with the answer standing right there.
  // Only a dialog that HOLDS this navigation (`holdsNavigation`): a page
  // dialog already up when it began is closed by Chrome as it starts.
  const outcome = await raceStandingDialog(
    a.tab_id,
    navigationOutcome(a.tab_id, seqBefore, t0),
    t0,
  )
  const finalTab = await chrome.tabs.get(a.tab_id).catch(() => null)

  const dialogResult = (d: StandingDialog): CommandResult => ({
    ok: false,
    status: 'error',
    error: blockedByDialogError(a.tab_id, d),
    data: {
      tab_id: a.tab_id,
      // Honest: the tab is still where it was.
      url: (finalTab ?? tab)?.url,
      requested_url: a.url,
      dialog: standingDialogPayload(a.tab_id, d),
    },
  })
  const tabGone = (): CommandResult => ({
    ok: false,
    status: 'error',
    error: `the tab was closed while the navigation to ${a.url} was in flight.`,
    data: { tab_id: a.tab_id, requested_url: a.url },
  })
  if (outcome.kind === 'dialog') return dialogResult(outcome.dialog)
  // Belt over the race: whichever branch won, a dialog standing NOW is the
  // story (the outcome work can finish off the OLD document's state in the
  // same instant a beforeunload opens).
  const belt = holdsNavigation(a.tab_id, t0)
  if (belt) return dialogResult(belt)
  // Closed under the navigation, whatever the signals said first: a commit
  // followed by the tab closing used to answer `ok` with `complete: false`
  // and the OLD page's url, about a tab that no longer exists.
  if (!finalTab) return tabGone()

  const nav = outcome.value
  switch (nav.kind) {
    case 'committed':
      return {
        ok: true,
        status: 'success',
        data: {
          tab_id: a.tab_id,
          // The re-read wins over the commit record: a redirect chain can
          // move the url again after the first commit.
          url: (finalTab ?? tab)?.url ?? nav.url,
          title: (finalTab ?? tab)?.title,
          complete: nav.complete,
          // #175: the HTTP status behind the committed document, when the
          // webRequest grant lets it be seen. An error page commits like any
          // other, so without this a 404/500/401 reads as a clean success;
          // absent means UNKNOWN (no grant, or no matching record), never OK.
          // A same-document move has no request, so it claims none; an
          // aborted navigation reports the status of the answer it got
          // before Chrome dropped it (the download case, #627).
          ...statusPayload(a.tab_id, t0, [nav.url, (finalTab ?? tab)?.url]),
        },
      }
    case 'same-document': {
      // A fragment or history-API move: no document load, so there is no
      // load to wait for. But on a hash or pushState ROUTE the app redraws
      // after this signal, and returning at once reported the OLD screen:
      // its title, under a hard-coded `complete: true`, with the previous
      // blade still fully rendered for the next read to match (#619).
      //
      // So the move gets one bounded settle (DOM quiet), and the title is
      // read after it. This is a courtesy pause, not a guarantee: an app
      // that fetches before it redraws is quiet while the request is in
      // flight, so `settled` can read true on the old screen. `complete` is
      // therefore not asserted at all here, and the backend tells the reader
      // to confirm arrival with a destination-only condition.
      //
      // Raced against a dialog like the load wait above: a route guard's
      // "discard changes?" suspends the page, and the settle probe would ride
      // its whole deadline against a cause standing right there.
      const settled = await raceStandingDialog(
        a.tab_id,
        settle(a.tab_id, { quietMs: DEFAULT_QUIET_MS, maxMs: SAME_DOCUMENT_SETTLE_MAX_MS }),
        t0,
      )
      if (settled.kind === 'dialog') return dialogResult(settled.dialog)
      const settledDialog = holdsNavigation(a.tab_id, t0)
      if (settledDialog) return dialogResult(settledDialog)
      const after = await chrome.tabs.get(a.tab_id).catch(() => null)
      // The tab can close inside the pause. The pre-pause record would still
      // answer, and report an arrival in a tab that no longer exists.
      if (!after) return tabGone()
      // A route that turns into a real LOAD (a guard that sends the browser
      // to a login page) is no longer a same-document move: the settle probe
      // died with the document (`navigated`), or a commit landed. Reported
      // under `same_document` it would tell the reader "no page loaded" about
      // a page that did, and withhold the HTTP status behind it.
      const commit = commitSince(a.tab_id, seqBefore)
      if (commit || settled.value.reason === 'navigated') {
        const complete =
          settled.value.reason === 'navigated'
            ? settled.value.settled
            : await waitForTabComplete(
                a.tab_id,
                Math.max(0, t0 + TAB_LOAD_WAIT_MS - Date.now()),
              )
        const landed = await chrome.tabs.get(a.tab_id).catch(() => null)
        if (!landed) return tabGone()
        return {
          ok: true,
          status: 'success',
          data: {
            tab_id: a.tab_id,
            url: landed.url ?? commit?.url ?? nav.url,
            title: landed.title,
            complete,
            ...statusPayload(a.tab_id, t0, [commit?.url, landed.url]),
          },
        }
      }
      return {
        ok: true,
        status: 'success',
        data: {
          tab_id: a.tab_id,
          url: after.url ?? nav.url,
          title: after.title,
          same_document: true,
          settled: settled.value,
        },
      }
    }
    case 'pending':
      // Started and still in flight at the deadline: a slow site, not a
      // failure (a false failure aborts the rest of a batch). Nothing is
      // asserted as arrived; the payload names what is still pending.
      return {
        ok: true,
        status: 'success',
        data: {
          tab_id: a.tab_id,
          url: (finalTab ?? tab)?.url,
          title: (finalTab ?? tab)?.title,
          complete: false,
          navigation_pending: nav.url,
          requested_url: a.url,
        },
      }
    case 'aborted': {
      // The URL was a file, not a page (#627): Chrome aborts the navigation
      // and downloads instead, and the debugger's download event says so
      // when a session is attached. That is the request DONE, not failed:
      // reported as a failure, an agent navigates again and downloads the
      // file twice. `navigated: false` keeps the other half honest, since
      // the tab is still where it was. The abort signal already waited
      // ERROR_SETTLE_MS, far longer than the event takes to arrive. Since
      // #712 the session is attached by this command itself, so a first
      // navigation on a tab nothing had touched is confirmed too.
      const downloads = downloadsSince(a.tab_id, t0)
      if (downloads.length) {
        return {
          ok: true,
          status: 'success',
          data: {
            tab_id: a.tab_id,
            url: (finalTab ?? tab)?.url,
            title: (finalTab ?? tab)?.title,
            requested_url: a.url,
            navigated: false,
            downloads: downloads.slice(-MAX_DOWNLOADS_IN_RESULT),
          },
        }
      }
      const status = statusPayload(a.tab_id, t0, [a.url])
      const httpStatus = typeof status.http_status === 'number' ? status.http_status : undefined
      return {
        ok: false,
        status: 'error',
        error: abortedError(
          (finalTab ?? tab)?.url,
          a.url,
          nav.error,
          httpStatus,
          // Read at the verdict: `held` says a session was attached before
          // the navigation, the domain check that its Page events (where a
          // download reports) were actually flowing.
          held && domainEnabled(a.tab_id, 'Page'),
          downloadShapedSince(a.tab_id, t0),
        ),
        data: {
          tab_id: a.tab_id,
          url: (finalTab ?? tab)?.url,
          requested_url: a.url,
          ...status,
        },
      }
    }
    case 'never-started':
      return {
        ok: false,
        status: 'error',
        error: neverStartedError((finalTab ?? tab)?.url, a.url),
        data: { tab_id: a.tab_id, url: (finalTab ?? tab)?.url, requested_url: a.url },
      }
    case 'tab-gone':
      return tabGone()
  }
}
