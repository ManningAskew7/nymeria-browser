import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BEST_EFFORT_ATTACH_MS,
  installCdpEventRouter,
  isAttached,
  releaseAllHolds,
  resetForTests as resetDebugger,
} from '../debuggerSession'
import { raceStandingDialog, holdsNavigation } from '../dialogs'
import { clearTabNav, installNavWatch, resetForTests as resetNavWatch } from '../navWatch'
import { installStatusWatch, resetForTests as resetStatusWatch } from '../statusWatch'
import {
  __test as downloadsTest,
  installDownloadWatch,
  resetForTests as resetDownloads,
} from '../downloads'
import { settle } from '../settle'
import { push as pushNetwork, resetForTests as resetNetwork } from '../networkBuffer'
import { execNavigate } from './navigate'

// The dialogs seam is mocked so a test can INJECT a dialog opening mid-load;
// the event plumbing has its own tests in dialogs.test.ts.
vi.mock('../dialogs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dialogs')>()
  return {
    ...actual,
    raceStandingDialog: vi.fn(actual.raceStandingDialog),
    holdsNavigation: vi.fn(actual.holdsNavigation),
  }
})

// The settle probe runs IN the page over the debugger; its own behaviour is
// covered in settle.test.ts. Here only the seam matters: when it is asked
// for, with what bound, and what the command does with its answer.
vi.mock('../settle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../settle')>()
  return { ...actual, settle: vi.fn(actual.settle) }
})

const TAB = 1
const START = 'https://example.com/'
const TARGET = 'https://example.org/'

type NavListener = (details: { tabId: number; url: string; frameId: number; error?: string }) => void

/** Another extension's debugger holds the tab: Chrome refuses a second one. */
function refuseAttach() {
  const attach = vi.fn(async () => {
    throw new Error('Another debugger is already attached to the tab with id: 1.')
  })
  ;(chrome.debugger.attach as unknown) = attach
  return attach
}

/** Re-bind navWatch onto the fresh chrome mock and hand back its listeners. */
function wireNav() {
  installNavWatch()
  const last = (fn: unknown): NavListener =>
    (fn as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as NavListener
  return {
    beforeNavigate: last(chrome.webNavigation!.onBeforeNavigate.addListener),
    committed: last(chrome.webNavigation!.onCommitted.addListener),
    errorOccurred: last(chrome.webNavigation!.onErrorOccurred.addListener),
    fragmentUpdated: last(chrome.webNavigation!.onReferenceFragmentUpdated.addListener),
  }
}

type ResponseListener = (details: {
  tabId: number
  url: string
  statusCode: number
  type: string
  timeStamp?: number
}) => void

/** Re-bind statusWatch onto the fresh chrome mock, handing back its listener. */
function wireStatus(): ResponseListener {
  installStatusWatch()
  const fn = chrome.webRequest!.onResponseStarted.addListener as ReturnType<typeof vi.fn>
  return fn.mock.calls.at(-1)?.[0] as ResponseListener
}

/**
 * `chrome.tabs` as this command uses it. `get` is read by `waitForTabComplete`
 * (committed path only) and by the final re-read; the FIRST call after the
 * navigation was requested answers the starting state, later ones where the
 * tab landed. A read BEFORE `tabs.update` (the attach's discard check, #712)
 * sees the starting state and does not count.
 *
 * `onUpdate` fires inside the `tabs.update` mock: the place a test injects
 * what the navigation DID (started, committed, aborted) via the navWatch
 * listeners, which is the browser-process timeline the executor now reads.
 * The outcome is driven by events, never by url comparison, so `landsOn` only
 * feeds what `tabs.get` reports back.
 */
function installTabsMock(opts: {
  landsOn: string
  status?: string
  startUrl?: string
  onUpdate?: () => void
  discarded?: boolean
}) {
  const { landsOn, status = 'complete', startUrl = START, onUpdate, discarded } = opts
  const title = 'Example Domain'
  let updated = false
  let asked = false
  const get = vi.fn(async () => {
    if (!updated) return { id: TAB, url: startUrl, title, status, discarded }
    const url = asked ? landsOn : startUrl
    asked = true
    return { id: TAB, url, title, status }
  })
  const update = vi.fn(async (_id: number, props: { url: string }) => {
    updated = true
    onUpdate?.()
    return { id: TAB, url: landsOn, title, status, pendingUrl: props.url }
  })
  ;(chrome.tabs.get as unknown) = get
  ;(chrome.tabs.update as unknown) = update
  return { get, update }
}

beforeEach(() => {
  vi.restoreAllMocks()
  resetNavWatch()
  resetStatusWatch()
  resetDownloads()
  resetNetwork()
  // The command attaches now (#712): drop the last test's session and its
  // linger timer with it.
  resetDebugger()
  // Restored to no-op above; the default must be "no dialog ever opens",
  // i.e. the raced work simply resolves.
  // Reset, not just re-implemented: a queued `mockImplementationOnce` a test
  // did not consume would otherwise answer the NEXT test's first race.
  vi.mocked(raceStandingDialog).mockReset()
  vi.mocked(settle).mockReset()
  vi.mocked(raceStandingDialog).mockImplementation(async (_tabId, work) => ({
    kind: 'work' as const,
    value: await work,
  }))
  vi.mocked(holdsNavigation).mockReturnValue(null)
  vi.mocked(settle).mockResolvedValue({ settled: true, reason: 'quiet', ms: 260 })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('execNavigate', () => {
  it('rejects a scheme that is not http or https', async () => {
    // file: and javascript: would turn a navigation into a local-file read or
    // script injection on whatever origin the tab is sitting on.
    const result = await execNavigate({ tab_id: TAB, url: 'javascript:alert(1)' })

    expect(result.ok).toBe(false)
  })

  it('reports success when the navigation commits and the load completes', async () => {
    const nav = wireNav()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
    const data = result.data as { url?: string; complete?: boolean }
    expect(data.url).toBe(TARGET)
    expect(data.complete).toBe(true)
  })

  it('does not fail a redirect, where the landing url legitimately differs', async () => {
    // The commit record is what the outcome reads; no url comparison against
    // the requested url exists, so a shortened link or login bounce stays a
    // success by construction.
    const nav = wireNav()
    installTabsMock({
      landsOn: 'https://example.org/landing',
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: 'https://example.org/landing', frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
  })

  it('reports an honest incomplete when the commit lands but the load does not finish', async () => {
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: TARGET,
      status: 'loading',
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(25_100)
    const result = await pending

    expect(result.ok).toBe(true)
    const data = result.data as { url?: string; complete?: boolean }
    expect(data.url).toBe(TARGET)
    expect(data.complete).toBe(false)
  })
})

describe('same-document navigation (finding F1)', () => {
  it('a fragment move is an arrival, never a never-started failure', async () => {
    // A hash-router SPA or a doc anchor fires NO commit at all
    // (onReferenceFragmentUpdated instead); a commit-only watcher read this
    // as "Chrome refused or swallowed the navigation", false on every
    // clause, and it aborted the rest of a batch.
    const nav = wireNav()
    const target = 'https://docs.example/guide#install'
    // A fragment move commits its url synchronously, so every tabs.get after
    // the update already reads the new url (the first-get-is-the-start
    // convention models a document LOAD, which this path never does).
    installTabsMock({
      landsOn: target,
      startUrl: target,
      onUpdate: () => {
        nav.fragmentUpdated({ tabId: TAB, url: target, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: target })

    expect(result.ok).toBe(true)
    const data = result.data as { url?: string; complete?: boolean; same_document?: boolean }
    expect(data.url).toBe(target)
    expect(data.same_document).toBe(true)
  })

  /** A route change inside one document: the url moved, nothing loaded. */
  function routeMove(target: string, titles: { before: string; after: string }) {
    const nav = wireNav()
    let settledYet = false
    vi.mocked(settle).mockImplementation(async () => {
      settledYet = true
      return { settled: true, reason: 'quiet', ms: 310 }
    })
    const get = vi.fn(async () => ({
      id: TAB,
      url: target,
      title: settledYet ? titles.after : titles.before,
      status: 'complete',
    }))
    ;(chrome.tabs.get as unknown) = get
    ;(chrome.tabs.update as unknown) = vi.fn(async () => {
      nav.fragmentUpdated({ tabId: TAB, url: target, frameId: 0 })
      return { id: TAB, url: target, title: titles.before, status: 'complete' }
    })
  }

  it('does not claim a load completed: nothing loaded (#619)', async () => {
    // `complete: true` was hard-coded here. On a hash route the app has not
    // even started redrawing when the signal fires, so the one field that
    // reads as "the page is ready" was asserted about the OLD screen.
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect(result.ok).toBe(true)
    expect(result.data).not.toHaveProperty('complete')
    expect((result.data as { same_document?: boolean }).same_document).toBe(true)
  })

  it('waits a bounded moment for the app to redraw, and says how that went (#619)', async () => {
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect(settle).toHaveBeenCalledTimes(1)
    const [tabId, opts] = vi.mocked(settle).mock.calls[0]
    expect(tabId).toBe(TAB)
    // Bounded well under the load wait: this is a courtesy pause, not a load.
    expect(opts?.maxMs).toBeGreaterThan(0)
    expect(opts?.maxMs).toBeLessThanOrEqual(3_000)
    expect((result.data as { settled?: unknown }).settled).toEqual({
      settled: true,
      reason: 'quiet',
      ms: 310,
    })
  })

  it('reads the title AFTER the redraw pause, not the old screen\'s (#619)', async () => {
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect((result.data as { title?: string }).title).toBe('Users')
  })

  it('names a dialog that opens during the redraw pause instead of riding it out (#619)', async () => {
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })
    const dialog = { type: 'confirm', message: 'Discard changes?', url: 'https://portal.example/' }
    vi.mocked(raceStandingDialog)
      .mockImplementationOnce(async (_tabId, work) => ({ kind: 'work' as const, value: await work }))
      .mockImplementationOnce(async () => ({ kind: 'dialog' as const, dialog }) as never)

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect(result.ok).toBe(false)
    expect(result.data).toHaveProperty('dialog')
  })

  it('does not wait out the pause when a dialog opens during it (#619 review)', async () => {
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })
    // A settle that never comes back: a route guard's confirm() suspends the
    // page, so the probe would ride its whole deadline. The race has to win.
    vi.mocked(settle).mockImplementation(() => new Promise(() => undefined))
    const dialog = { type: 'confirm', message: 'Discard changes?', url: 'https://portal.example/' }
    vi.mocked(raceStandingDialog)
      .mockImplementationOnce(async (_tabId, work) => ({ kind: 'work' as const, value: await work }))
      .mockImplementationOnce(async () => ({ kind: 'dialog' as const, dialog }) as never)

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect(result.ok).toBe(false)
    expect(result.data).toHaveProperty('dialog')
  })

  it('names a dialog that is standing when the pause ends, even if the race missed it (#619 review)', async () => {
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })
    const dialog = { type: 'confirm', message: 'Discard changes?', url: 'https://portal.example/' }
    // Clear at the belt check after the load wait, standing after the pause.
    vi.mocked(holdsNavigation).mockReturnValueOnce(null).mockReturnValue(dialog as never)

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect(result.ok).toBe(false)
    expect(result.data).toHaveProperty('dialog')
    expect(result.data).not.toHaveProperty('same_document')
  })

  it('reports a route that turned into a real load as a load, not a same-document move (#619 review)', async () => {
    // A guard that answers the hash change with `location.href = login`: the
    // settle probe dies with the old document and says so.
    const nav = wireNav()
    const target = 'https://portal.example/#/users'
    const login = 'https://login.example/'
    let moved = false
    vi.mocked(settle).mockImplementation(async () => {
      moved = true
      nav.beforeNavigate({ tabId: TAB, url: login, frameId: 0 })
      nav.committed({ tabId: TAB, url: login, frameId: 0 })
      return { settled: true, reason: 'navigated', ms: 900 }
    })
    ;(chrome.tabs.get as unknown) = vi.fn(async () => ({
      id: TAB,
      url: moved ? login : target,
      title: moved ? 'Sign in' : 'Home',
      status: 'complete',
    }))
    ;(chrome.tabs.update as unknown) = vi.fn(async () => {
      nav.fragmentUpdated({ tabId: TAB, url: target, frameId: 0 })
      return { id: TAB, url: target, title: 'Home', status: 'complete' }
    })

    const result = await execNavigate({ tab_id: TAB, url: target })

    expect(result.ok).toBe(true)
    const data = result.data as Record<string, unknown>
    expect(data.url).toBe(login)
    expect(data.title).toBe('Sign in')
    expect(data.complete).toBe(true)
    // "No page loaded" would be false here, so the flag that says it is gone.
    expect(data).not.toHaveProperty('same_document')
  })

  it('keeps a move whose pause could not be measured as a same-document success (#619 review)', async () => {
    routeMove('https://portal.example/#/users', { before: 'Home', after: 'Users' })
    vi.mocked(settle).mockResolvedValue({ settled: false, reason: 'unavailable', ms: 3 })

    const result = await execNavigate({ tab_id: TAB, url: 'https://portal.example/#/users' })

    expect(result.ok).toBe(true)
    const data = result.data as Record<string, unknown>
    expect(data.same_document).toBe(true)
    expect(data.settled).toEqual({ settled: false, reason: 'unavailable', ms: 3 })
  })

  it('fails when the tab closes during the pause instead of reporting an arrival (#619 review)', async () => {
    const nav = wireNav()
    const target = 'https://portal.example/#/users'
    let closed = false
    vi.mocked(settle).mockImplementation(async () => {
      closed = true
      return { settled: false, reason: 'unavailable', ms: 5 }
    })
    ;(chrome.tabs.get as unknown) = vi.fn(async () => {
      if (closed) throw new Error('No tab with id: 1')
      return { id: TAB, url: target, title: 'Home', status: 'complete' }
    })
    ;(chrome.tabs.update as unknown) = vi.fn(async () => {
      nav.fragmentUpdated({ tabId: TAB, url: target, frameId: 0 })
      return { id: TAB, url: target, title: 'Home', status: 'complete' }
    })

    const result = await execNavigate({ tab_id: TAB, url: target })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/tab was closed/)
  })

  it('pays the redraw pause only on a same-document move, never on a real load (#619)', async () => {
    const nav = wireNav()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
    expect(settle).not.toHaveBeenCalled()
    expect(result.data).not.toHaveProperty('settled')
  })
})

describe('HTTP status on the committed document (#175)', () => {
  it('carries the status when the recorder saw the main-frame response', async () => {
    // The lie-by-omission this closes, measured 2026-08-12: an error page
    // COMMITS like any other page, so a 404 returned ok:true with the error
    // page's title and no status anywhere.
    const nav = wireNav()
    const status = wireStatus()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        status({ tabId: TAB, url: TARGET, statusCode: 404, type: 'main_frame' })
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
    const data = result.data as { http_status?: number; http_status_hint?: string }
    expect(data.http_status).toBe(404)
    expect('http_status_hint' in data, 'only the auth pair carries a hint').toBe(false)
  })

  it('a 401 carries the auth hint: input to this tab is about to be dead', async () => {
    // The original incident: a navigate onto a Basic-auth 401 returned
    // ok:true, complete:true while Chrome was already discarding every input
    // event sent to the tab.
    const nav = wireNav()
    const status = wireStatus()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        status({ tabId: TAB, url: TARGET, statusCode: 401, type: 'main_frame' })
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    const data = result.data as { http_status?: number; http_status_hint?: string }
    expect(data.http_status).toBe(401)
    expect(String(data.http_status_hint)).toMatch(/suppress/i)
  })

  it('omits status entirely when no record exists (grant absent)', async () => {
    // The graceful-degradation contract: without the webRequest host grant
    // the listener never fires, and an absent field is the honest shape.
    // Claiming 200 here would be inventing data.
    const nav = wireNav()
    wireStatus()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
    const data = result.data as Record<string, unknown>
    expect('http_status' in data).toBe(false)
    expect('http_status_hint' in data).toBe(false)
  })

  it('does not claim a status recorded for some other load', async () => {
    const nav = wireNav()
    const status = wireStatus()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        status({ tabId: TAB, url: 'https://unrelated.example/x', statusCode: 500, type: 'main_frame' })
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect('http_status' in (result.data as Record<string, unknown>)).toBe(false)
  })

  it('never claims a status on a same-document move: no request happened', async () => {
    const nav = wireNav()
    const status = wireStatus()
    const target = 'https://docs.example/guide#install'
    installTabsMock({
      landsOn: target,
      startUrl: target,
      onUpdate: () => {
        // Even with a fresh matching record standing (say, from the load
        // moments earlier), a fragment move fetched nothing.
        status({ tabId: TAB, url: 'https://docs.example/guide', statusCode: 200, type: 'main_frame' })
        nav.fragmentUpdated({ tabId: TAB, url: target, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: target })

    const data = result.data as Record<string, unknown>
    expect(data.same_document).toBe(true)
    expect('http_status' in data).toBe(false)
  })
})

describe('the tab never leaves (no dialog)', () => {
  it('fails fast and honestly when no navigation ever starts', async () => {
    // The old shape here was the measured lie: ride the full 25s load wait,
    // then ok:true with the starting url sitting quietly in the payload.
    vi.useFakeTimers()
    wireNav()
    installTabsMock({ landsOn: START })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    // The start deadline is 2s; well under the old 25s ride.
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/never started/)
    const data = result.data as { url?: string; requested_url?: string }
    expect(data.url, 'the tab has NOT moved and the payload must say so').toBe(START)
    expect(data.requested_url).toBe(TARGET)
  })

  it('fails naming the abort when the navigation starts and dies (download class)', async () => {
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(false)
    const error = String(result.error)
    expect(error).toMatch(/started but never arrived/)
    expect(error).toMatch(/net::ERR_ABORTED/)
    expect(error, 'the download candidate is the useful hint').toMatch(/download/)
    expect((result.data as { url?: string }).url).toBe(START)
  })

  it('a URL that downloads is the request done, not a failed navigation (#627)', async () => {
    // Chrome aborts a navigation it turns into a download. Reported as a
    // failure, the caller navigates again and downloads the file twice.
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' })
        downloadsTest.begin(TAB, { guid: 'g1', url: TARGET, suggestedFilename: 'report.pdf' }, undefined)
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(true)
    const data = result.data as Record<string, unknown>
    expect(data.downloads).toEqual([
      { url: TARGET, suggested_filename: 'report.pdf', state: 'in_progress' },
    ])
    expect(data.navigated, 'the tab did not move, and the payload says so').toBe(false)
    expect(data.url).toBe(START)
    expect(data.requested_url).toBe(TARGET)
    expect('complete' in data, 'no page load is claimed').toBe(false)
  })

  it('a download from before this navigation does not excuse its abort (#627)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    downloadsTest.begin(TAB, { guid: 'old', url: TARGET, suggestedFilename: 'old.pdf' }, undefined)
    vi.setSystemTime(105_000)
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(false)
    expect('downloads' in (result.data as Record<string, unknown>)).toBe(false)
  })

  it('an abort after a 2xx is named as the likely download it is, and warns off a retry (#627)', async () => {
    // No debugger session (the attach was refused), so no download event:
    // the status recorder is the only witness. It cannot confirm a download,
    // so this stays a failure, but the copy must not send the caller round
    // again.
    vi.useFakeTimers()
    refuseAttach()
    const nav = wireNav()
    const status = wireStatus()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        status({ tabId: TAB, url: TARGET, statusCode: 200, type: 'main_frame' })
        nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(false)
    const error = String(result.error)
    expect(error).toMatch(/after the server answered 200/)
    expect(error).toMatch(/do not navigate again/)
    expect(error).toMatch(/net::ERR_ABORTED/)
    expect((result.data as { http_status?: number }).http_status).toBe(200)
  })

  it.each([204, 205, 404])(
    'an abort after a %i keeps the generic copy: that answer is not a download (#627)',
    async (code) => {
      vi.useFakeTimers()
      const nav = wireNav()
      const status = wireStatus()
      installTabsMock({
        landsOn: START,
        onUpdate: () => {
          nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
          status({ tabId: TAB, url: TARGET, statusCode: code, type: 'main_frame' })
          nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' })
        },
      })

      const pending = execNavigate({ tab_id: TAB, url: TARGET })
      await vi.advanceTimersByTimeAsync(2_100)
      const result = await pending

      expect(result.ok).toBe(false)
      expect(String(result.error)).not.toMatch(/do not navigate again/)
      expect(String(result.error)).toMatch(/started but never arrived/)
      expect((result.data as { http_status?: number }).http_status).toBe(code)
    },
  )

  it('a cancelled login challenge is named as one, with the fresh-tab warning (#166)', async () => {
    // Measured 2026-08-15: a driven navigate onto a Basic-auth 401 dies as
    // ERR_INVALID_AUTH_CREDENTIALS when Chrome cannot show the credential
    // prompt (window hidden or occluded). The generic download/canceled/
    // blocked triple sent the agent hunting everywhere but at the login, and
    // a cancelled challenge can leave the tab's input suppressed (#173).
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.errorOccurred({
          tabId: TAB,
          url: TARGET,
          frameId: 0,
          error: 'net::ERR_INVALID_AUTH_CREDENTIALS',
        })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(false)
    const error = String(result.error)
    expect(error).toMatch(/demanded a login/)
    expect(error).toMatch(/net::ERR_INVALID_AUTH_CREDENTIALS/)
    expect(error, 'the occlusion cause is the measured one').toMatch(/hidden or covered/)
    expect(error, 'the #173 suppression warning').toMatch(/input to this tab may be silently suppressed/)
    expect(error, 'the taught recovery').toMatch(/FRESH tab/)
    expect(error, 'the generic triple must NOT dilute the named cause').not.toMatch(/download/)
  })

  it('a late abort fails at the abort, not at the 25s deadline (finding F2)', async () => {
    // A download URL whose ERR_ABORTED arrives only after headers (slow
    // TTFB): the browser hands us the verdict at t=3s and the old wait
    // slept on it until t=25s.
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        setTimeout(
          () => nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' }),
          3_000,
        )
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    // Enough for the abort (3s) plus the replacement-settle beat (300ms),
    // nowhere near the 25s deadline: awaiting the result here proves the
    // wake happened.
    await vi.advanceTimersByTimeAsync(3_400)
    const result = await pending

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/net::ERR_ABORTED/)
  })

  it('an abort followed by a replacement navigation is judged by the replacement', async () => {
    // The page redirecting the navigation we started aborts ours and starts
    // its own moments later; failing at the abort instant would false-fail
    // the ordinary redirect-after-cancel shape.
    vi.useFakeTimers()
    const nav = wireNav()
    const replacement = 'https://example.org/replacement'
    installTabsMock({
      landsOn: replacement,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        setTimeout(() => {
          nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error: 'net::ERR_ABORTED' })
          nav.beforeNavigate({ tabId: TAB, url: replacement, frameId: 0 })
        }, 500)
        setTimeout(() => nav.committed({ tabId: TAB, url: replacement, frameId: 0 }), 1_200)
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(1_500)
    const result = await pending

    expect(result.ok).toBe(true)
    expect((result.data as { url?: string }).url).toBe(replacement)
  })

  it('a tab closed mid-navigation fails fast and says so', async () => {
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        setTimeout(() => clearTabNav(TAB), 1_000)
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(1_100)
    const result = await pending

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/tab was closed/)
  })

  it('stays a success with navigation_pending when a slow site has not committed', async () => {
    // A false failure aborts the rest of a batch, so slow-but-started must
    // never fail; it reports what is still pending instead.
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: START,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(25_100)
    const result = await pending

    expect(result.ok).toBe(true)
    const data = result.data as {
      url?: string
      complete?: boolean
      navigation_pending?: string
      requested_url?: string
    }
    expect(data.complete).toBe(false)
    expect(data.navigation_pending).toBe(TARGET)
    expect(data.url, 'nothing asserted as arrived').toBe(START)
    expect(data.requested_url).toBe(TARGET)
  })
})

describe('beforeunload holds the navigation (#169)', () => {
  it('fails fast, names the dialog, and stays honest about where the tab is', async () => {
    // Before ownership this was the documented lie: ok:true with the tab
    // still on its old page. The dialog signal now wins the race against the
    // load wait, and the answer route is real.
    installTabsMock({ landsOn: START, status: 'loading' })
    vi.mocked(raceStandingDialog).mockResolvedValue({
      kind: 'dialog',
      dialog: {
        type: 'beforeunload' as const,
        message: '',
        url: START,
        openedAt: Date.now(),
        deadlineAt: Date.now() + 60_000,
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(false)
    const error = String(result.error)
    expect(error).toMatch(/asked to confirm leaving/)
    expect(error).toMatch(/chrome_dialog\(tab_id=1, action="accept"\)/)
    expect(error, 'unsaved state is the user cue').toMatch(/unsaved/)
    const data = result.data as { url?: string; requested_url?: string; dialog?: unknown }
    expect(data.url, 'the tab has NOT moved and the payload must say so').toBe(START)
    expect(data.requested_url).toBe(TARGET)
    expect(data.dialog).toBeDefined()
  })

  it('catches a dialog even when a stale complete-read wins the race', async () => {
    // waitForTabComplete can win by reading the OLD page's status:"complete"
    // before the load it just triggered starts (settle.ts documents exactly
    // this trap), and a beforeunload standing at that instant would ride the
    // early-out back to the pre-#169 dishonest success. Whichever way the
    // race goes, a dialog standing NOW is the story.
    installTabsMock({ landsOn: START })
    vi.mocked(holdsNavigation).mockReturnValue({
      type: 'beforeunload' as const,
      message: '',
      url: START,
      openedAt: Date.now(),
      deadlineAt: Date.now() + 60_000,
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/asked to confirm leaving/)
    expect((result.data as { url?: string }).url).toBe(START)
  })
})

describe('the navigation is watched from its start (#712)', () => {
  type Emit = (source: { tabId: number }, method: string, params: unknown) => void

  /** The real CDP event path into the download watch. */
  function wireCdp(): Emit {
    installCdpEventRouter()
    installDownloadWatch()
    const addListener = chrome.debugger.onEvent.addListener as unknown as ReturnType<typeof vi.fn>
    return addListener.mock.calls.at(-1)?.[0] as Emit
  }

  const sent = () =>
    (chrome.debugger.sendCommand as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[1] as string,
    )

  /** A navigation Chrome turns into a file: it starts, then aborts. */
  function abortsOnUpdate(
    nav: ReturnType<typeof wireNav>,
    extra?: () => void,
    error = 'net::ERR_ABORTED',
  ) {
    return () => {
      nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
      extra?.()
      nav.errorOccurred({ tabId: TAB, url: TARGET, frameId: 0, error })
    }
  }

  it('attaches and enables Page BEFORE asking Chrome to navigate', async () => {
    // After would be too late for the two things the attach is for: the
    // request that starts the load, and a download decided by its answer.
    const nav = wireNav()
    const seen: { attached: boolean; page: boolean }[] = []
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        seen.push({ attached: isAttached(TAB), page: sent().includes('Page.enable') })
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
    expect(seen).toEqual([{ attached: true, page: true }])
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)
  })

  it('holds the tab until the outcome is known, whatever the turn does meanwhile', async () => {
    // The download is decided by the ANSWER, well after the request went
    // out: a hold dropped once the navigation had started would be gone by
    // the time there was anything to see.
    vi.useFakeTimers()
    const nav = wireNav()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 }),
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(500)
    expect(isAttached(TAB)).toBe(true)
    releaseAllHolds()
    await vi.advanceTimersByTimeAsync(0)
    expect(chrome.debugger.detach, 'held while the navigation is in flight').not.toHaveBeenCalled()

    nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
    await vi.advanceTimersByTimeAsync(100)
    expect((await pending).ok).toBe(true)
    releaseAllHolds()
    await vi.advanceTimersByTimeAsync(0)
    expect(chrome.debugger.detach, 'let go once it returned').toHaveBeenCalledTimes(1)
  })

  it('says the tab closed when it closes after the navigation committed', async () => {
    // The commit record would still answer: `ok`, `complete: false`, and the
    // url of the page the tab was on BEFORE, about a tab that is gone.
    vi.useFakeTimers()
    const nav = wireNav()
    const { get } = installTabsMock({
      landsOn: TARGET,
      status: 'loading',
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
        get.mockImplementation(async () => {
          throw new Error('No tab with id: 1.')
        })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(500)
    const result = await pending

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/the tab was closed while the navigation to .* was in flight/)
  })

  it('asks only about a dialog that holds THIS navigation', async () => {
    // A confirm already up when the navigation began is closed by Chrome as
    // it starts; `holdsNavigation` (dialogs.test.ts) owns the rule, and both
    // reads here must be given the moment the navigation began.
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const nav = wireNav()
    installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(100)

    expect((await pending).ok).toBe(true)
    expect(vi.mocked(raceStandingDialog).mock.calls.at(-1)?.[2]).toBe(1_700_000_000_000)
    expect(vi.mocked(holdsNavigation)).toHaveBeenLastCalledWith(TAB, 1_700_000_000_000)
  })

  it('confirms a download on a tab nothing had touched before this navigate', async () => {
    // The whole point of the item. Chrome reports a download only to a
    // session that is attached with Page enabled when it begins, so the
    // event below is emitted only if the command had done both by the time
    // it asked for the navigation. Before #712 this was "started but never
    // arrived", and the agent's retry downloaded the file twice.
    vi.useFakeTimers()
    const nav = wireNav()
    const emit = wireCdp()
    installTabsMock({
      landsOn: START,
      onUpdate: abortsOnUpdate(nav, () => {
        if (isAttached(TAB) && sent().includes('Page.enable')) {
          emit({ tabId: TAB }, 'Page.downloadWillBegin', {
            frameId: 'F',
            guid: 'g-first',
            url: TARGET,
            suggestedFilename: 'report.pdf',
          })
        }
      }),
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(2_100)
    const result = await pending

    expect(result.ok).toBe(true)
    const data = result.data as { navigated?: boolean; downloads?: { suggested_filename?: string }[] }
    expect(data.navigated).toBe(false)
    expect(data.downloads?.map((d) => d.suggested_filename)).toEqual(['report.pdf'])
  })

  it('still navigates, with the same payload, when the attach is refused', async () => {
    // Another debugger on the tab, a page the debugger may not touch: none of
    // them is a reason a navigation driven from the browser process fails.
    const attach = refuseAttach()
    const nav = wireNav()
    const tabs = installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(attach).toHaveBeenCalledTimes(1)
    expect(tabs.update).toHaveBeenCalledWith(TAB, { url: TARGET })
    expect(result).toMatchObject({
      ok: true,
      data: { tab_id: TAB, url: TARGET, title: 'Example Domain', complete: true },
    })
    expect(isAttached(TAB)).toBe(false)
  })

  it('navigates a discarded tab without attaching: the navigation is its recovery', async () => {
    const nav = wireNav()
    const tabs = installTabsMock({
      landsOn: TARGET,
      discarded: true,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const result = await execNavigate({ tab_id: TAB, url: TARGET })

    expect(result.ok).toBe(true)
    expect(tabs.update).toHaveBeenCalledTimes(1)
    expect(chrome.debugger.attach, 'a discarded tab is refused before the attach').not.toHaveBeenCalled()
  })

  it('does not ride an attach Chrome never answers: it navigates without it', async () => {
    // Navigating away is the recovery for a wedged tab, so the attach gets a
    // short bound of its own, far below the 15 s every CDP call gets.
    vi.useFakeTimers()
    ;(chrome.debugger.attach as unknown) = vi.fn(() => new Promise<never>(() => {}))
    const nav = wireNav()
    const tabs = installTabsMock({
      landsOn: TARGET,
      onUpdate: () => {
        nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
        nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
      },
    })

    const pending = execNavigate({ tab_id: TAB, url: TARGET })
    await vi.advanceTimersByTimeAsync(BEST_EFFORT_ATTACH_MS - 1)
    expect(tabs.update, 'still waiting for the attach').not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    const result = await pending

    expect(tabs.update).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(true)
  })

  it('attaches nothing for a request it refuses outright', async () => {
    await execNavigate({ tab_id: TAB, url: 'javascript:alert(1)' })
    await execNavigate({ url: TARGET })

    expect(chrome.debugger.attach).not.toHaveBeenCalled()
  })

  describe('the hold is released on every way out', () => {
    // A ref nobody releases pins Chrome's "being debugged" banner for the
    // life of the worker. `releaseAllHolds` (the turn-end release) detaches
    // only a session with NO holder, so one detach here proves the release.
    const expectReleased = () => {
      expect(isAttached(TAB), 'attached while it ran').toBe(true)
      releaseAllHolds()
      expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
    }

    it('a load that commits', async () => {
      const nav = wireNav()
      installTabsMock({
        landsOn: TARGET,
        onUpdate: () => {
          nav.beforeNavigate({ tabId: TAB, url: TARGET, frameId: 0 })
          nav.committed({ tabId: TAB, url: TARGET, frameId: 0 })
        },
      })
      await execNavigate({ tab_id: TAB, url: TARGET })
      expectReleased()
    })

    it('a same-document move', async () => {
      const nav = wireNav()
      installTabsMock({
        landsOn: `${START}#b`,
        onUpdate: () => nav.fragmentUpdated({ tabId: TAB, url: `${START}#b`, frameId: 0 }),
      })
      const result = await execNavigate({ tab_id: TAB, url: `${START}#b` })
      expect((result.data as { same_document?: boolean }).same_document).toBe(true)
      expectReleased()
    })

    it('a navigation that never starts', async () => {
      vi.useFakeTimers()
      wireNav()
      installTabsMock({ landsOn: START })
      const pending = execNavigate({ tab_id: TAB, url: TARGET })
      await vi.advanceTimersByTimeAsync(2_100)
      expect((await pending).ok).toBe(false)
      expectReleased()
    })

    it('a navigation that starts and dies', async () => {
      vi.useFakeTimers()
      const nav = wireNav()
      installTabsMock({ landsOn: START, onUpdate: abortsOnUpdate(nav) })
      const pending = execNavigate({ tab_id: TAB, url: TARGET })
      await vi.advanceTimersByTimeAsync(2_100)
      expect((await pending).ok).toBe(false)
      expectReleased()
    })

    it('a dialog that holds the tab', async () => {
      wireNav()
      installTabsMock({ landsOn: START })
      vi.mocked(raceStandingDialog).mockResolvedValueOnce({
        kind: 'dialog',
        dialog: { type: 'beforeunload', message: '', openedAt: Date.now() },
      } as never)
      expect((await execNavigate({ tab_id: TAB, url: TARGET })).ok).toBe(false)
      expectReleased()
    })

    it('a tab Chrome refuses to navigate (the command throws)', async () => {
      wireNav()
      installTabsMock({ landsOn: START })
      ;(chrome.tabs.update as unknown) = vi.fn(async () => {
        throw new Error('No tab with id: 1.')
      })
      await expect(execNavigate({ tab_id: TAB, url: TARGET })).rejects.toThrow(/No tab with id/)
      expectReleased()
    })
  })

  describe('an abort the session watched', () => {
    async function abortedWith(statusCode?: number, chromeError?: string) {
      vi.useFakeTimers()
      const nav = wireNav()
      const status = wireStatus()
      installTabsMock({
        landsOn: START,
        onUpdate: abortsOnUpdate(
          nav,
          () => {
            if (statusCode !== undefined) {
              status({ tabId: TAB, url: TARGET, statusCode, type: 'main_frame' })
            }
          },
          chromeError,
        ),
      })
      const pending = execNavigate({ tab_id: TAB, url: TARGET })
      await vi.advanceTimersByTimeAsync(2_100)
      return pending
    }

    it('after a 2xx says no download was reported, without calling a retry safe', async () => {
      // The unwatched copy ("the file is most likely saving, do not navigate
      // again") is a guess made for want of a witness. Here there was one,
      // and it saw no download: repeating the guess would stop the agent
      // from retrying a load that was simply canceled. But the witness is a
      // pair of deprecated events, and a 2xx that never arrives is exactly
      // how a download reads, so the copy says what a retry risks: told
      // flatly that nothing downloaded, an agent on a Chrome that had dropped
      // those events would fetch every file twice. It must not point at
      // chrome_health, whose download list is filled by the same events.
      const result = await abortedWith(200)

      expect(result.ok).toBe(false)
      const error = String(result.error)
      expect(error).toMatch(/started but never arrived/)
      expect(error).toMatch(/after the server answered 200/)
      expect(error).toMatch(/was watching and reported no download/)
      expect(error).not.toMatch(/do not navigate again/)
      expect(error).not.toMatch(/most likely saving/)
      expect(error).toMatch(/net::ERR_ABORTED/)
      expect(error).toMatch(/most likely canceled the load/)
      expect(error).toMatch(/is also exactly how a download looks/)
      expect(error).toMatch(/navigating again may download it a second time/)
      expect(error).not.toMatch(/chrome_health/)
      expect((result.data as { http_status?: number }).http_status).toBe(200)
    })

    it('hedges from its own network record when no status grant shows the 2xx', async () => {
      // The page-status grant is opt-in, and most desktops have not given
      // it. The session that watched the navigation recorded the answer
      // itself: a Document that got a 2xx and was then canceled, which no
      // download claimed. Without this, the commonest configuration was told
      // flatly that the load had been canceled.
      vi.useFakeTimers()
      const nav = wireNav()
      installTabsMock({
        landsOn: START,
        onUpdate: abortsOnUpdate(nav, () => {
          pushNetwork(TAB, {
            url: TARGET,
            method: 'GET',
            status: 200,
            error: 'canceled',
            resource_type: 'Document',
            ts: Date.now(),
          })
        }),
      })
      const pending = execNavigate({ tab_id: TAB, url: TARGET })
      await vi.advanceTimersByTimeAsync(2_100)
      const result = await pending
      const error = String(result.error)

      expect((result.data as { http_status?: number }).http_status).toBeUndefined()
      expect(error).toMatch(/reported no download/)
      expect(error).toMatch(/is also exactly how a download looks/)
      expect(error).toMatch(/navigating again may download it a second time/)
    })

    it('does not hedge over a 2xx request from before this navigation', async () => {
      vi.useFakeTimers()
      pushNetwork(TAB, {
        url: 'https://example.com/earlier.zip',
        method: 'GET',
        status: 200,
        error: 'canceled',
        resource_type: 'Document',
        ts: Date.now() - 5_000,
      })
      const error = String((await abortedWith()).error)

      expect(error).toMatch(/reported no download, so the site or an extension canceled the load/)
      expect(error).not.toMatch(/how a download looks/)
    })

    it('after a 204 has no download to hedge about', async () => {
      // 204 and 205 end a navigation with nothing to load and nothing to
      // save: the hedge would only send the agent looking for a file.
      const error = String((await abortedWith(204)).error)

      expect(error).toMatch(/after the server answered 204/)
      expect(error).toMatch(/reported no download, so the site or an extension canceled the load/)
      expect(error).not.toMatch(/how a download looks/)
    })

    it('leaves a connection error to speak for itself', async () => {
      // "The site or an extension canceled the load" is a reading of
      // ERR_ABORTED. Said about a refused connection it names the wrong
      // cause beside the right one.
      const error = String((await abortedWith(undefined, 'net::ERR_CONNECTION_REFUSED')).error)

      expect(error).toMatch(/net::ERR_CONNECTION_REFUSED/)
      expect(error).toMatch(/reported no download; the error Chrome reported is the cause/)
      expect(error).not.toMatch(/canceled the load/)
      expect(error).toMatch(/The tab is still on/)
    })

    it('with no status drops the download from the list of causes', async () => {
      const error = String((await abortedWith()).error)

      expect(error).toMatch(/reported no download/)
      expect(error).not.toMatch(/triggered a download/)
      expect(error).not.toMatch(/after the server answered/)
    })

    it('keeps the unwatched copy when the attach landed only after the navigation began', async () => {
      // The attach outlived its wait, so the navigation went ahead without
      // it; it then landed mid-flight, Page answering and all. A session that
      // arrived late did not see the start, and cannot vouch for "no
      // download".
      vi.useFakeTimers()
      let land: () => void = () => {}
      ;(chrome.debugger.attach as unknown) = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            land = resolve
          }),
      )
      const nav = wireNav()
      const status = wireStatus()
      installTabsMock({
        landsOn: START,
        onUpdate: abortsOnUpdate(nav, () => {
          status({ tabId: TAB, url: TARGET, statusCode: 200, type: 'main_frame' })
          land()
        }),
      })

      const pending = execNavigate({ tab_id: TAB, url: TARGET })
      await vi.advanceTimersByTimeAsync(BEST_EFFORT_ATTACH_MS + 2_100)
      const error = String((await pending).error)

      expect(isAttached(TAB), 'the late attach did land').toBe(true)
      expect(error).toMatch(/do not navigate again/)
      expect(error).not.toMatch(/reported no download/)
    })

    it('keeps the unwatched copy when Page never answered its enable', async () => {
      // Attached is not watching: the enables are fire and forget, and a
      // session whose Page domain is not answering cannot see a download.
      ;(chrome.debugger.sendCommand as unknown) = vi.fn(async (_t: unknown, method: string) => {
        if (method === 'Page.enable') throw new Error('Page.enable refused')
        return {}
      })
      const error = String((await abortedWith(200)).error)

      expect(error).toMatch(/do not navigate again/)
      expect(error).not.toMatch(/reported no download/)
    })
  })
})
