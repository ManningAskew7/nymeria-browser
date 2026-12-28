import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  acquire,
  activeTabs,
  BEST_EFFORT_ATTACH_MS,
  DETACH_LINGER_MS,
  domainEnabled,
  installCdpEventRouter,
  installDetachHandler,
  isAttached,
  onSessionEnd,
  registerDetachGate,
  release,
  releaseAllHolds,
  resetForTests,
  sendCommand,
  tryAcquire,
  withBestEffortSession,
} from '../debuggerSession'

beforeEach(() => {
  vi.useFakeTimers()
  resetForTests()
  ;(chrome.debugger.attach as unknown) = vi.fn(async () => undefined)
  ;(chrome.debugger.detach as unknown) = vi.fn(async () => undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('debuggerSession ref counting', () => {
  it('attaches once and detaches after the linger window', async () => {
    await acquire(7)
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)
    expect(isAttached(7)).toBe(true)
    expect(activeTabs()).toEqual([7])

    release(7)
    // detach is delayed by DETACH_LINGER_MS.
    expect(chrome.debugger.detach).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
    expect(isAttached(7)).toBe(false)
  })

  it('shares a single attach across concurrent acquires', async () => {
    await acquire(7)
    await acquire(7)
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)

    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).not.toHaveBeenCalled() // still one outstanding refcount

    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('cancels the detach timer when a new command arrives during the linger', async () => {
    await acquire(7)
    release(7)
    await vi.advanceTimersByTimeAsync(2_000)
    await acquire(7) // re-acquire mid-linger
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 5_000)
    expect(chrome.debugger.detach).not.toHaveBeenCalled()
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1) // no re-attach
  })
})

describe('turn-end release (#191)', () => {
  it('releaseAllHolds detaches an idle held session immediately', async () => {
    // The ordinary detach path now: the backend says the turn ended, and the
    // banner drops NOW instead of riding out the safety-net linger.
    await acquire(7)
    release(7)
    await vi.advanceTimersByTimeAsync(1_000) // well inside the linger
    expect(chrome.debugger.detach).not.toHaveBeenCalled()

    releaseAllHolds()
    await vi.advanceTimersByTimeAsync(0)

    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
    expect(isAttached(7)).toBe(false)
  })

  it('releaseAllHolds leaves an in-flight command attached', async () => {
    // A release arriving while a command still runs (a queued sub-turn, a
    // race) must not detach under it; that command's own release re-arms
    // the safety net, which still detaches on its own.
    await acquire(7)

    releaseAllHolds()
    await vi.advanceTimersByTimeAsync(0)

    expect(chrome.debugger.detach).not.toHaveBeenCalled()
    expect(isAttached(7)).toBe(true)
    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })
})

/**
 * The hold the navigation commands take (#712). They work without a session,
 * so every way an attach fails must come back as "no hold", never as a throw
 * and never as a ref nobody releases (which pins Chrome's debugging banner).
 */
describe('best-effort hold (#712)', () => {
  it('holds an attached session until the caller releases it', async () => {
    expect(await tryAcquire(7, BEST_EFFORT_ATTACH_MS)).toBe(true)
    expect(isAttached(7)).toBe(true)

    // Held: the turn-end release must leave it alone.
    releaseAllHolds()
    await vi.advanceTimersByTimeAsync(0)
    expect(chrome.debugger.detach).not.toHaveBeenCalled()

    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('joins a session that is already attached instead of attaching again', async () => {
    await acquire(7)
    expect(await tryAcquire(7, BEST_EFFORT_ATTACH_MS)).toBe(true)
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)
  })

  it('answers false, and strands no ref, when Chrome refuses the attach', async () => {
    ;(chrome.debugger.attach as unknown) = vi.fn(async () => {
      throw new Error('Another debugger is already attached to the tab with id: 7.')
    })
    expect(await tryAcquire(7, BEST_EFFORT_ATTACH_MS)).toBe(false)
    expect(isAttached(7)).toBe(false)

    // DevTools closes: an ordinary cycle must still reach zero and detach.
    ;(chrome.debugger.attach as unknown) = vi.fn(async () => undefined)
    await acquire(7)
    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('answers false for a discarded tab rather than throwing its reload advice', async () => {
    const tabs = (chrome.tabs as unknown as { _tabs: { id: number; discarded?: boolean }[] })._tabs
    tabs.push({ id: 58, discarded: true })
    expect(await tryAcquire(58, BEST_EFFORT_ATTACH_MS)).toBe(false)
    expect(chrome.debugger.attach).not.toHaveBeenCalled()
  })

  it('gives up on an attach that outlives the wait, and releases it when it lands', async () => {
    let land: () => void = () => {}
    ;(chrome.debugger.attach as unknown) = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          land = resolve
        }),
    )
    const attempt = tryAcquire(7, 500)
    await vi.advanceTimersByTimeAsync(499)
    let answered: boolean | undefined
    void attempt.then((v) => {
      answered = v
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(answered, 'still inside the wait').toBeUndefined()
    await vi.advanceTimersByTimeAsync(2)
    expect(await attempt).toBe(false)

    // The attach lands late. The caller was told it holds nothing, so the
    // helper must let go itself: idle, and gone after the linger.
    land()
    await vi.advanceTimersByTimeAsync(0)
    expect(isAttached(7)).toBe(true)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('withBestEffortSession tells the work whether it holds, and releases after a throw', async () => {
    const seen: boolean[] = []
    await expect(
      withBestEffortSession(7, async (held) => {
        seen.push(held)
        throw new Error('the work failed')
      }),
    ).rejects.toThrow('the work failed')
    expect(seen).toEqual([true])
    releaseAllHolds()
    await vi.advanceTimersByTimeAsync(0)
    expect(chrome.debugger.detach, 'no holder left').toHaveBeenCalledTimes(1)
  })

  it('withBestEffortSession runs the work without a hold when the attach is refused', async () => {
    ;(chrome.debugger.attach as unknown) = vi.fn(async () => {
      throw new Error('Cannot access a chrome:// URL')
    })
    const answer = await withBestEffortSession(7, async (held) => (held ? 'held' : 'bare'))
    expect(answer).toBe('bare')
  })

  it('domainEnabled is true only once that domain answered on an attached tab', async () => {
    let answerPage: () => void = () => {}
    ;(chrome.debugger.sendCommand as unknown) = vi.fn((_t: unknown, method: string) =>
      method === 'Page.enable'
        ? new Promise<object>((resolve) => {
            answerPage = () => resolve({})
          })
        : Promise.resolve({}),
    )
    expect(domainEnabled(7, 'Page'), 'never attached').toBe(false)
    await acquire(7)
    await vi.advanceTimersByTimeAsync(0)
    expect(domainEnabled(7, 'Network')).toBe(true)
    expect(domainEnabled(7, 'Page'), 'sent, not yet answered').toBe(false)
    answerPage()
    await vi.advanceTimersByTimeAsync(0)
    expect(domainEnabled(7, 'Page')).toBe(true)
  })
})

/**
 * `chrome.debugger.sendCommand` has no timeout, and a discarded or frozen tab
 * never answers, so an unbounded await never settled and held the MV3 worker
 * toward its 5-minute kill (backlog #165: C-02, L-01). Every call is bounded
 * now, an external detach fails in-flight calls immediately, and a tab whose
 * renderer is not running is refused before attach with the remedy named.
 */
describe('CDP call deadlines', () => {
  const hangCdp = () => {
    ;(chrome.debugger.sendCommand as unknown) = vi.fn(() => new Promise<never>(() => {}))
  }
  type MutableTab = { id: number; discarded?: boolean; frozen?: boolean; status?: string }
  const mockTabs = () => (chrome.tabs as unknown as { _tabs: MutableTab[] })._tabs

  it('rejects a call Chrome never answers, naming the method, and frees the session', async () => {
    hangCdp()
    const p = sendCommand(1, 'Test.method')
    const seen = p.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(15_100)
    const err = await seen
    expect(String(err)).toMatch(/did not answer Test\.method/)
    // Effect must stay hedged (the call may have landed), and the remedies
    // must match the pre-flight's: reload for discarded/frozen, close for
    // the rest.
    expect(String(err)).toMatch(/whether the call took effect is unknown/i)
    expect(String(err)).toMatch(/reload recovers a discarded or frozen tab/i)
    // The refcount was released at the deadline, so the detach linger runs:
    // an abandoned call must not pin the debugger banner forever.
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
    expect(isAttached(1)).toBe(false)
  })

  it('honours a caller-supplied deadline above the default', async () => {
    hangCdp()
    let settled = false
    const p = sendCommand(1, 'Slow.method', {}, { deadlineMs: 30_000 })
    p.then(
      () => (settled = true),
      () => (settled = true),
    )
    await vi.advanceTimersByTimeAsync(16_000)
    expect(settled, 'must outlive the 15s default').toBe(false)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(settled).toBe(true)
    await expect(p).rejects.toThrow(/within 30s/)
  })

  it('fails in-flight calls the moment Chrome detaches externally', async () => {
    hangCdp()
    installDetachHandler()
    const addListener = chrome.debugger.onDetach.addListener as ReturnType<typeof vi.fn>
    const listener = addListener.mock.calls.at(-1)?.[0] as (
      source: { tabId?: number },
      reason: string,
    ) => void
    const p = sendCommand(1, 'Test.method')
    const seen = p.catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(1_000) // well inside every deadline
    listener({ tabId: 1 }, 'target_closed')
    const err = await seen
    expect(String(err)).toMatch(/detached the debugger/i)
    // Chrome names why; the message must carry that name, not guess.
    expect(String(err)).toMatch(/went away/i)
    expect(isAttached(1)).toBe(false)
  })

  it('refuses a discarded tab before attaching, naming the reload remedy', async () => {
    mockTabs().push({ id: 55, discarded: true })
    await expect(sendCommand(55, 'Runtime.evaluate')).rejects.toThrow(
      /discarded[\s\S]*chrome_tabs\(action="reload", tab_id=55\)/,
    )
    expect(chrome.debugger.attach).not.toHaveBeenCalled()
  })

  it('does NOT refuse a frozen tab: attach may unfreeze it, and a false refusal is the expensive mistake', async () => {
    mockTabs().push({ id: 56, frozen: true, status: 'complete' })
    const result = await sendCommand(56, 'Runtime.evaluate')
    expect(result).toEqual({})
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)
  })

  it('rolls the refcount back on a refusal, so a later session still detaches', async () => {
    const tabs = mockTabs()
    tabs.push({ id: 57, discarded: true })
    await expect(acquire(57)).rejects.toThrow(/discarded/)
    // The tab comes back (the user or a reload restored it): a normal
    // acquire/release cycle must reach zero and detach, which it cannot if
    // the refused acquire stranded a count.
    tabs.find((t) => t.id === 57)!.discarded = false
    await acquire(57)
    release(57)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('shares one attach between concurrent cold acquires', async () => {
    // Two racers used to BOTH call chrome.debugger.attach, and the loser's
    // "already attached" rejection failed a command that should have ridden
    // the winner's session. Concurrent same-tab commands in one assistant
    // turn are routine (a batch), so this is a live path.
    let resolveAttach: () => void = () => {}
    ;(chrome.debugger.attach as unknown) = vi.fn(
      () => new Promise<void>((resolve) => (resolveAttach = resolve)),
    )
    const a = acquire(7)
    const b = acquire(7)
    await vi.advanceTimersByTimeAsync(0)
    resolveAttach()
    await Promise.all([a, b])
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1)
    expect(isAttached(7)).toBe(true)
    release(7)
    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 1_000)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('an acquire during an in-flight detach waits it out and starts a fresh session', async () => {
    // Joining the dying entry left the caller holding a ref to a session
    // deleted underneath it: isAttached() went false while it believed
    // otherwise, and its next command got "Debugger is not attached".
    let resolveDetach: () => void = () => {}
    ;(chrome.debugger.detach as unknown) = vi.fn(
      () => new Promise<void>((resolve) => (resolveDetach = resolve)),
    )
    await acquire(8)
    release(8)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 100) // linger expires, detach starts and hangs
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)

    const late = acquire(8) // must wait the detach out, then cold-attach
    await vi.advanceTimersByTimeAsync(0)
    resolveDetach()
    await late
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2)
    expect(isAttached(8)).toBe(true)
    const result = await sendCommand(8, 'Runtime.evaluate')
    expect(result).toEqual({})
  })

  it('cleans the bookkeeping even when Chrome never answers the detach', async () => {
    ;(chrome.debugger.detach as unknown) = vi.fn(() => new Promise<never>(() => {}))
    await acquire(9)
    release(9)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 100) // linger expires, detach hangs
    await vi.advanceTimersByTimeAsync(5_100) // detach deadline gives up on it
    expect(isAttached(9)).toBe(false)
    // A fresh session must start cold, not ride the dead entry.
    await acquire(9)
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2)
  })
})

describe('detach single-flight and session end (#169 review)', () => {
  it('a linger expiring during an open gate does not start a second detach or double-fire session end', async () => {
    // A mid-gate command (console/network ride acquire+release without the
    // dispatch dialog gate) re-arms the linger, whose expiry used to enter a
    // SECOND detachNow and a second gate; when the dialog resolved, one
    // attach produced two detaches and two session-end fires (review probe).
    const gateResolvers: Array<() => void> = []
    registerDetachGate(() => new Promise<void>((resolve) => gateResolvers.push(resolve)))
    const ends: number[] = []
    const off = onSessionEnd((tabId) => ends.push(tabId))

    await acquire(7)
    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 100) // detachNow #1 blocks in the gate
    expect(gateResolvers.length).toBe(1)

    await acquire(7) // a mid-gate command bumps and releases the refcount
    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 100) // its linger expires mid-gate

    expect(gateResolvers.length, 'one detach drives the session; the second linger yields').toBe(1)
    for (const resolve of gateResolvers) resolve()
    await vi.advanceTimersByTimeAsync(100)
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
    expect(ends, 'ownership ends once, not once per linger').toEqual([7])
    off()
  })

  it('a detach Chrome answered late does not fire session end into the replacement session', async () => {
    // Sequence: voluntary detach hangs -> Chrome detaches externally (session
    // end fires, honestly) -> the agent re-attaches and is driving again ->
    // the old detach finally answers. Unguarded, that stale completion fired
    // session end AGAIN, wiping the live session's dialog ownership state.
    registerDetachGate(async () => undefined) // pass-through; the gate is not under test here
    const ends: number[] = []
    const off = onSessionEnd((tabId) => ends.push(tabId))
    installDetachHandler()
    const addListener = chrome.debugger.onDetach.addListener as ReturnType<typeof vi.fn>
    const onDetach = addListener.mock.calls.at(-1)?.[0] as (
      source: { tabId?: number },
      reason: string,
    ) => void
    let resolveDetach: () => void = () => {}
    ;(chrome.debugger.detach as unknown) = vi.fn(
      () => new Promise<void>((resolve) => (resolveDetach = resolve)),
    )

    await acquire(7)
    release(7)
    await vi.advanceTimersByTimeAsync(DETACH_LINGER_MS + 100) // voluntary detach starts and hangs
    onDetach({ tabId: 7 }, 'target_closed')
    expect(ends).toEqual([7])

    await acquire(7) // fresh session, driving again
    resolveDetach() // the stale detach finally answers
    await vi.advanceTimersByTimeAsync(0)

    expect(ends, 'the stale detach must not end the LIVE session').toEqual([7])
    expect(isAttached(7)).toBe(true)
    release(7)
    off()
  })
})

describe('capture domains at attach (#169)', () => {
  it('enables Page with the capture domains and arms chooser interception', async () => {
    // The inverse of the pre-#169 posture, which deliberately excluded Page.
    // Ownership is taken eagerly so a dialog raised by the agent's own
    // action is always owned, and interception must chain AFTER Page.enable
    // (it is a silent no-op for a client without Page enabled).
    const send = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
    ;(chrome.debugger.sendCommand as unknown) = send

    await acquire(7)
    await vi.advanceTimersByTimeAsync(0)

    const methods = send.mock.calls.map((c) => c[1] as string)
    expect(methods).toEqual(
      expect.arrayContaining([
        'Runtime.enable',
        'Network.enable',
        'Page.enable',
        'Page.setInterceptFileChooserDialog',
      ]),
    )
    expect(
      methods.indexOf('Page.setInterceptFileChooserDialog'),
      'interception must follow its enable, not race it',
    ).toBeGreaterThan(methods.indexOf('Page.enable'))
    const arm = send.mock.calls.find((c) => c[1] === 'Page.setInterceptFileChooserDialog')
    expect(arm?.[2]).toEqual({ enabled: true })
  })

  it('bounds what Network.enable makes the browser hold, and only for Network (C-09)', async () => {
    // The attach lives in the USER'S Chrome for the whole burst plus its
    // linger, on tabs they are also using: unbounded response-body
    // buffering there grows their browser's memory for a diagnostic
    // nobody asked for. The other domains take no params, and passing
    // Network's to them would be a protocol error.
    const send = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
    ;(chrome.debugger.sendCommand as unknown) = send

    await acquire(7)
    await vi.advanceTimersByTimeAsync(0)

    const network = send.mock.calls.find((c) => c[1] === 'Network.enable')
    expect(network?.[2]).toEqual({
      maxTotalBufferSize: 10_000_000,
      maxResourceBufferSize: 5_000_000,
    })
    for (const domain of ['Runtime.enable', 'Page.enable', 'Log.enable']) {
      expect(send.mock.calls.find((c) => c[1] === domain)?.[2], `${domain} takes no params`).toEqual(
        {},
      )
    }
  })

  it('arms chooser interception on every cross-origin frame session, after its own Page.enable (#711)', async () => {
    // Interception is per session: with the root alone armed, a chooser
    // opened inside a cross-origin frame fired nothing anywhere and the OS
    // picker opened (measured, Chrome 153). A frame nested inside a frame
    // announces on its parent's session and must be armed the same way.
    const send = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
    ;(chrome.debugger.sendCommand as unknown) = send
    installCdpEventRouter()
    const addListener = chrome.debugger.onEvent.addListener as unknown as ReturnType<typeof vi.fn>
    const emit = addListener.mock.calls.at(-1)?.[0] as (
      source: { tabId: number; sessionId?: string },
      method: string,
      params: unknown,
    ) => void

    await acquire(7)
    await vi.advanceTimersByTimeAsync(0)
    send.mockClear()
    emit({ tabId: 7 }, 'Target.attachedToTarget', {
      sessionId: 'FRAME-OUTER',
      targetInfo: { targetId: 'F-OUTER', type: 'iframe', url: 'https://embed.example/outer' },
    })
    emit({ tabId: 7, sessionId: 'FRAME-OUTER' }, 'Target.attachedToTarget', {
      sessionId: 'FRAME-INNER',
      targetInfo: { targetId: 'F-INNER', type: 'iframe', url: 'https://upload.example/inner' },
    })
    await vi.advanceTimersByTimeAsync(0)

    for (const sessionId of ['FRAME-OUTER', 'FRAME-INNER']) {
      const sent = send.mock.calls.filter(
        (c) => (c[0] as { sessionId?: string }).sessionId === sessionId,
      )
      const methods = sent.map((c) => c[1] as string)
      const arm = methods.indexOf('Page.setInterceptFileChooserDialog')
      expect(arm, `${sessionId} is armed`).toBeGreaterThan(-1)
      expect(arm, 'a silent no-op unless it follows Page.enable on the SAME session').toBeGreaterThan(
        methods.indexOf('Page.enable'),
      )
      expect(methods.indexOf('Page.enable')).toBeGreaterThan(-1)
      expect(sent[arm]?.[2]).toEqual({ enabled: true })
    }
    // The root was armed at attach and is not armed again per frame.
    expect(
      send.mock.calls.filter(
        (c) =>
          c[1] === 'Page.setInterceptFileChooserDialog' &&
          (c[0] as { sessionId?: string }).sessionId === undefined,
      ),
    ).toHaveLength(0)
  })

  it('a worker or other non-frame target is not armed', async () => {
    const send = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
    ;(chrome.debugger.sendCommand as unknown) = send
    installCdpEventRouter()
    const addListener = chrome.debugger.onEvent.addListener as unknown as ReturnType<typeof vi.fn>
    const emit = addListener.mock.calls.at(-1)?.[0] as (
      source: { tabId: number },
      method: string,
      params: unknown,
    ) => void

    await acquire(7)
    await vi.advanceTimersByTimeAsync(0)
    send.mockClear()
    emit({ tabId: 7 }, 'Target.attachedToTarget', {
      sessionId: 'WORKER-1',
      targetInfo: { targetId: 'W-1', type: 'worker', url: 'https://example.com/w.js' },
    })
    await vi.advanceTimersByTimeAsync(0)

    expect(send.mock.calls.map((c) => c[1])).not.toContain('Page.setInterceptFileChooserDialog')
  })

  it('bounds the same buffers on an auto-attached FRAME session', async () => {
    // A cross-origin frame is its own target with its own Network domain,
    // so a capped root and an uncapped frame would leave the hole open on
    // exactly the documents most likely to stream (embedded players, ad
    // frames).
    const send = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
    ;(chrome.debugger.sendCommand as unknown) = send
    installCdpEventRouter()
    const addListener = chrome.debugger.onEvent.addListener as unknown as ReturnType<typeof vi.fn>
    const emit = addListener.mock.calls.at(-1)?.[0] as (
      source: { tabId: number },
      method: string,
      params: unknown,
    ) => void

    await acquire(7)
    emit({ tabId: 7 }, 'Target.attachedToTarget', {
      sessionId: 'FRAME-SESSION-1',
      targetInfo: { targetId: 'FRAME-1', type: 'iframe', url: 'https://pay.example/card' },
    })
    await vi.advanceTimersByTimeAsync(0)

    const frameEnable = send.mock.calls.find(
      (c) =>
        c[1] === 'Network.enable' &&
        (c[0] as { sessionId?: string }).sessionId === 'FRAME-SESSION-1',
    )
    expect(frameEnable?.[2]).toEqual({
      maxTotalBufferSize: 10_000_000,
      maxResourceBufferSize: 5_000_000,
    })
  })
})
