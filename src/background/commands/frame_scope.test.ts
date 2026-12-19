import { beforeEach, describe, expect, it, vi } from 'vitest'
import { execAct } from './act'
import { dispatchBrowserCommand, EXECUTORS, setDispatchHooks } from './index'
import { execSnapshot } from './snapshot'
import { standingDialog } from '../dialogs'
import { setConfig } from '../../utils/storage'
import type { BrowserCommandEvent, CommandResult } from '../../shared/types'
import {
  installCdpEventRouter,
  resetForTests as resetDebugger,
  sendCommand,
} from '../debuggerSession'
import { resetForTests as resetConsole } from '../consoleBuffer'
import { resetForTests as resetRefs, resolve as resolveRef, set as setRefs } from '../snapshotRefs'
import { resetForTests as resetWorlds } from '../worlds'

/**
 * A frame named by its URL (#623): `frame` on a read and on a selector act.
 *
 * Before it, the only handle on a frame was a ref, and a ref needs a prior
 * read of that frame. On a hash-routed app every route change kills the
 * refs, so each screen cost a whole-page read just to mint a handle on a
 * frame whose address was already known, and a `css=` target could not
 * reach into a frame at all.
 */

// Stubbed so a test can INJECT an owned standing dialog (the dispatcher's
// pre-read refusal); every other test gets the real implementation.
vi.mock('../dialogs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dialogs')>()
  return { ...actual, standingDialog: vi.fn(actual.standingDialog) }
})

const TAB = 1
// Must match the tab url in the chrome mock, or refs read as stale.
const TAB_URL = 'https://example.com'
const PAY_SESSION = 'SESSION-PAY'
const PAY_TARGET = 'TARGET-PAY'
const PAY_URL = 'https://pay.example/card'
const LOCAL_FRAME = 'LOCAL-1'
const LOCAL_URL = 'https://example.com/widget'

/** Execution context ids, one per document, so a test can say WHICH
 *  document a lookup ran in. */
const CTX_ROOT = 88
const CTX_PAY = 99
const CTX_LOCAL = 55

type CdpListener = (source: { tabId: number }, method: string, params: unknown) => void

function cdpEmitter(): CdpListener {
  installCdpEventRouter()
  const addListener = chrome.debugger.onEvent.addListener as unknown as ReturnType<typeof vi.fn>
  return addListener.mock.calls.at(-1)?.[0] as CdpListener
}

interface MockOpts {
  /** Same-process frames of the top document. */
  localFrames?: { id: string; url: string }[]
  /** Which selectors exist in which document, by context id. */
  present?: Record<number, string[]>
  /** How many elements each selector matches there (default 1). */
  counts?: Record<string, number>
}

type Call = [unknown, string, Record<string, unknown>]

function installCdpMock(opts: MockOpts = {}) {
  const present = opts.present ?? {}
  const has = (contextId: unknown, expression: string): string | undefined =>
    (present[Number(contextId)] ?? []).find((sel) => expression.includes(JSON.stringify(sel)))

  const send = vi.fn(async (target: unknown, method: string, params: Record<string, unknown> = {}) => {
    const sessionId = (target as { sessionId?: string }).sessionId
    if (method === 'Page.getFrameTree') {
      if (sessionId) return { frameTree: { frame: { id: `root-of-${sessionId}` } } }
      return {
        frameTree: {
          frame: { id: 'frame-root' },
          childFrames: (opts.localFrames ?? []).map((frame) => ({ frame })),
        },
      }
    }
    if (method === 'Page.createIsolatedWorld') {
      if (sessionId) return { executionContextId: CTX_PAY }
      return { executionContextId: params.frameId === LOCAL_FRAME ? CTX_LOCAL : CTX_ROOT }
    }
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 7 } }
    if (method === 'DOM.getContentQuads') {
      return { quads: [[230, 340, 330, 340, 330, 360, 230, 360]] }
    }
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 555 }
    if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${sessionId ?? 'root'}` } }
    if (method === 'Accessibility.getFullAXTree') {
      const doc = sessionId ? 'pay' : params.frameId === LOCAL_FRAME ? 'widget' : 'main'
      return {
        nodes: [
          {
            nodeId: 'doc',
            backendDOMNodeId: 1,
            role: { value: 'RootWebArea' },
            name: { value: `${doc} document` },
            properties: [{ name: 'focusable', value: { value: true } }],
            childIds: ['form', 'btn'],
          },
          {
            nodeId: 'form',
            backendDOMNodeId: 7,
            role: { value: 'form' },
            name: { value: `${doc} form` },
            parentId: 'doc',
            childIds: ['field'],
          },
          {
            nodeId: 'field',
            backendDOMNodeId: 8,
            role: { value: 'textbox' },
            name: { value: `${doc} field` },
            parentId: 'form',
            childIds: [],
          },
          {
            nodeId: 'btn',
            backendDOMNodeId: 9,
            role: { value: 'button' },
            name: { value: `${doc} button` },
            parentId: 'doc',
            childIds: [],
          },
        ],
      }
    }
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params.functionDeclaration ?? '')
      // The pre-dispatch probe, matched first and on its unique marker (its
      // body also contains the markers the branches below key on).
      if (fn.includes('checkVisibility')) {
        return { result: { value: { connected: true, textEntry: false, visible: true } } }
      }
      if (fn.includes('getBoundingClientRect')) {
        return { result: { value: { x: 30, y: 40, w: 100, h: 20 } } }
      }
      if (fn.includes('elementFromPoint')) return { result: { value: { hit: true } } }
      if (fn.includes('isConnected')) return { result: { value: true } }
      return { result: { value: undefined } }
    }
    if (method === 'Runtime.evaluate') {
      const expression = String(params.expression ?? '')
      if (expression.includes('readyState')) return { result: { value: 'quiet' } }
      // A read's scope selector: counted, by value.
      if (expression.includes('nymSelectorIdentity')) {
        const sel = has(params.contextId, expression)
        const count = sel ? (opts.counts?.[sel] ?? 1) : 0
        return { result: { value: { count, matched: sel ? `<form${sel}>` : null } } }
      }
      const isLookup =
        expression.includes('querySelector') || expression.includes('document.evaluate(')
      if (isLookup && !expression.includes('activeElement')) {
        if (has(params.contextId, expression)) {
          return {
            result: { type: 'object', subtype: 'node', objectId: `el-${String(params.contextId)}` },
          }
        }
        // The css walk answers a miss as a by-value marker; the plain
        // document query and xpath answer null.
        if (expression.includes('nym-miss')) {
          return { result: { type: 'string', value: 'nym-miss:0,0,0' } }
        }
        return { result: { type: 'object', subtype: 'null', value: null } }
      }
      if (expression.includes('activeElement')) return { result: { value: null } }
      return { result: { value: undefined } }
    }
    return {}
  })
  ;(chrome.debugger.sendCommand as unknown) = send
  return send
}

/** Attach the tab, then announce the cross-origin frame the way Chrome does. */
async function attachWithPayFrame(): Promise<void> {
  await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
  announcePayFrame()
}

function announcePayFrame(): void {
  cdpEmitter()({ tabId: TAB }, 'Target.attachedToTarget', {
    sessionId: PAY_SESSION,
    targetInfo: { targetId: PAY_TARGET, type: 'iframe', url: PAY_URL },
  })
}

function calls(send: ReturnType<typeof vi.fn>, method: string): Call[] {
  return (send.mock.calls as Call[]).filter((c) => c[1] === method)
}

/** The lookups that carried one selector, as [addressee, contextId]. */
function lookups(send: ReturnType<typeof vi.fn>, selector: string): [unknown, unknown][] {
  return calls(send, 'Runtime.evaluate')
    .filter((c) => String(c[2]?.expression ?? '').includes(JSON.stringify(selector)))
    .map((c) => [c[0], c[2]?.contextId])
}

function dispatched(send: ReturnType<typeof vi.fn>): Call[] {
  return (send.mock.calls as Call[]).filter((c) => c[1].startsWith('Input.'))
}

type Data = Record<string, unknown>

beforeEach(() => {
  resetRefs()
  resetDebugger()
  resetConsole()
  resetWorlds()
})

describe('a read scoped to a frame by its URL', () => {
  it("reads a cross-origin frame's own document and nothing else", async () => {
    const send = installCdpMock({ localFrames: [{ id: LOCAL_FRAME, url: LOCAL_URL }] })
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB, frame: 'pay.example' })

    expect(result.ok).toBe(true)
    const data = result.data as Data
    expect(String(data.tree)).toContain('pay button')
    // Not the top document, and not the page's other frame.
    expect(String(data.tree)).not.toContain('main')
    expect(String(data.tree)).not.toContain('widget')
    // Every tree read went to the frame's own session.
    const reads = calls(send, 'Accessibility.getFullAXTree')
    expect(reads.length).toBe(1)
    expect(reads[0][0]).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
    expect(data.frame_scope).toBe(PAY_URL)
    // A scoped read makes no claim about the page's frame inventory.
    expect('frames_oopif' in data).toBe(false)
    expect('frames_same_process' in data).toBe(false)
  })

  it('mints refs that belong to the frame, so acting on them goes into it', async () => {
    installCdpMock()
    await attachWithPayFrame()

    await execSnapshot({ tab_id: TAB, frame: 'pay.example' })

    const minted = resolveRef(TAB, '@e1', TAB_URL)
    expect(minted.ok && minted.frameTargetId).toBe(PAY_TARGET)
    expect(minted.ok && minted.frameUrl).toBe(PAY_URL)
  })

  it('reads a same-origin frame through the session it shares', async () => {
    const send = installCdpMock({ localFrames: [{ id: LOCAL_FRAME, url: LOCAL_URL }] })
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB, frame: '/widget' })

    expect(result.ok).toBe(true)
    const data = result.data as Data
    expect(String(data.tree)).toContain('widget button')
    expect(String(data.tree)).not.toContain('pay')
    const reads = calls(send, 'Accessibility.getFullAXTree')
    expect(reads.length).toBe(1)
    expect((reads[0][0] as { sessionId?: string }).sessionId).toBeUndefined()
    expect(reads[0][2]).toMatchObject({ frameId: LOCAL_FRAME })
    expect(data.frame_scope).toBe(LOCAL_URL)
    const minted = resolveRef(TAB, '@e1', TAB_URL)
    expect(minted.ok && minted.frameTargetId).toBe(LOCAL_FRAME)
  })

  it('resolves a selector INSIDE the frame when both are given', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#card-form'] } })
    await attachWithPayFrame()

    const result = await execSnapshot({
      tab_id: TAB,
      frame: 'pay.example',
      scope_selector: '#card-form',
    })

    expect(result.ok).toBe(true)
    const data = result.data as Data
    // Rooted at the form: its field is there, the button beside it is not.
    expect(String(data.tree)).toContain('pay field')
    expect(String(data.tree)).not.toContain('pay button')
    // The selector ran in the frame's world, on the frame's session, and
    // never in the top document.
    const ran = lookups(send, '#card-form')
    expect(ran.length).toBeGreaterThan(0)
    for (const [addressee, contextId] of ran) {
      expect(addressee).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
      expect(contextId).toBe(CTX_PAY)
    }
    // The node id was asked of the frame's process, where it means something.
    const described = calls(send, 'DOM.describeNode')
    expect(described.length).toBe(1)
    expect(described[0][0]).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
    expect(data.frame_scope).toBe(PAY_URL)
    expect(data.scope_match_count).toBe(1)
  })

  it('says which frame a selector missed in, not that scopes stop at the top document', async () => {
    installCdpMock({ present: { [CTX_ROOT]: ['#card-form'] } })
    await attachWithPayFrame()

    const result = await execSnapshot({
      tab_id: TAB,
      frame: 'pay.example',
      scope_selector: '#card-form',
    })

    expect(result.ok).toBe(false)
    expect(result.error).toContain(`in the frame "${PAY_URL}"`)
    expect(result.error).not.toMatch(/TOP document/)
    // The frame did match, and the echo says so.
    expect((result.data as Data).frame_scope).toBe(PAY_URL)
  })

  it('refuses a frame scope combined with a ref, before reading anything', async () => {
    const send = installCdpMock()
    await attachWithPayFrame()
    setRefs(TAB, new Map([['e1', { backendNodeId: 7, role: 'button', name: 'Pay' }]]), TAB_URL, 1)

    const result = await execSnapshot({ tab_id: TAB, frame: 'pay.example', scope_ref: '@e1' })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/frame and ref cannot be combined/)
    expect(calls(send, 'Accessibility.getFullAXTree').length).toBe(0)
    expect((result.data as Data).frame_scope).toBeNull()
  })

  it('refuses when no frame matches, and names the frames there are', async () => {
    const send = installCdpMock()
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB, frame: 'checkout.example' })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('no frame on this page has a URL containing "checkout.example"')
    expect(result.error).toContain(`"${PAY_URL}"`)
    expect(calls(send, 'Accessibility.getFullAXTree').length).toBe(0)
    expect((result.data as Data).frame_scope).toBeNull()
  })

  it('refuses when several frames match, instead of reading the first', async () => {
    const send = installCdpMock({
      localFrames: [
        { id: 'A', url: 'https://example.com/pane/one' },
        { id: 'B', url: 'https://example.com/pane/two' },
      ],
    })
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB, frame: '/pane/' })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/2 frames have a URL containing/)
    expect(calls(send, 'Accessibility.getFullAXTree').length).toBe(0)
  })

  it('leaves an unscoped read exactly as it was: every frame, no echo', async () => {
    installCdpMock({ localFrames: [{ id: LOCAL_FRAME, url: LOCAL_URL }] })
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB })

    expect(result.ok).toBe(true)
    const data = result.data as Data
    expect('frame_scope' in data).toBe(false)
    expect(data.frames_oopif).toBe(1)
    expect(data.frames_same_process).toBe(1)
    expect(String(data.tree)).toContain('main button')
    expect(String(data.tree)).toContain(`- iframe "${PAY_URL}"`)
  })

  it('treats a blank frame as not given', async () => {
    installCdpMock()
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB, frame: '   ' })

    expect(result.ok).toBe(true)
    expect('frame_scope' in (result.data as Data)).toBe(false)
    expect(String((result.data as Data).tree)).toContain('main button')
  })

  it('tells a selector that missed the top document how to look inside a frame', async () => {
    installCdpMock()
    await attachWithPayFrame()

    const result = await execSnapshot({ tab_id: TAB, scope_selector: '#card-form' })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/add frame="/)
  })
})

describe('a selector act scoped to a frame by its URL', () => {
  it("resolves css= in a cross-origin frame's own world and clicks on its session", async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#pay'], [CTX_ROOT]: ['#pay'] } })
    await attachWithPayFrame()

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: 'css=#pay',
      frame: 'pay.example',
    })

    expect(result.ok).toBe(true)
    // The same selector exists in the top document too: it was never asked.
    const ran = lookups(send, '#pay')
    expect(ran.length).toBeGreaterThan(0)
    for (const [addressee, contextId] of ran) {
      expect(addressee).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
      expect(contextId).toBe(CTX_PAY)
    }
    // Trusted input, sent into the frame, at the frame-local point.
    const mouse = calls(send, 'Input.dispatchMouseEvent')
    expect(mouse.length).toBeGreaterThan(0)
    for (const call of mouse) expect(call[0]).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
    expect(mouse[0][2]).toMatchObject({ x: 30, y: 40 })
    const data = result.data as Data
    expect(data.input).toBe('trusted')
    expect(data.resolved_frame).toBe(PAY_URL)
    expect(data.frame_scope).toBe(PAY_URL)
  })

  it('gives a same-origin frame target a real click, at the point the shared session speaks', async () => {
    const send = installCdpMock({
      localFrames: [{ id: LOCAL_FRAME, url: LOCAL_URL }],
      present: { [CTX_LOCAL]: ['#widget-btn'] },
    })
    await attachWithPayFrame()

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: 'css=#widget-btn',
      frame: '/widget',
    })

    expect(result.ok).toBe(true)
    const ran = lookups(send, '#widget-btn')
    expect(ran.length).toBeGreaterThan(0)
    for (const [addressee, contextId] of ran) {
      expect((addressee as { sessionId?: string }).sessionId).toBeUndefined()
      expect(contextId).toBe(CTX_LOCAL)
    }
    // Without the node id a same-origin frame target has no dispatch point
    // and the click degrades to a synthetic one: the id was asked for, and
    // the quads read by it are where the click went.
    expect(calls(send, 'DOM.describeNode').length).toBe(1)
    const quads = calls(send, 'DOM.getContentQuads')
    expect(quads.length).toBeGreaterThan(0)
    expect(quads[0][2]).toMatchObject({ backendNodeId: 7 })
    const mouse = calls(send, 'Input.dispatchMouseEvent')
    expect(mouse.length).toBeGreaterThan(0)
    expect((mouse[0][0] as { sessionId?: string }).sessionId).toBeUndefined()
    expect(mouse[0][2]).toMatchObject({ x: 280, y: 350 })
    const data = result.data as Data
    expect(data.input).toBe('trusted')
    expect(data.resolved_frame).toBe(LOCAL_URL)
    expect(data.frame_scope).toBe(LOCAL_URL)
  })

  it('does not ask for a node id in a cross-origin frame, which dispatches frame-locally', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#pay'] } })
    await attachWithPayFrame()

    await execAct({ tab_id: TAB, action: 'click', ref: 'css=#pay', frame: 'pay.example' })

    expect(calls(send, 'DOM.describeNode').length).toBe(0)
  })

  it('resolves xpath= inside the frame too', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['//button[@id="pay"]'] } })
    await attachWithPayFrame()

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: 'xpath=//button[@id="pay"]',
      frame: 'pay.example',
    })

    expect(result.ok).toBe(true)
    const ran = lookups(send, '//button[@id="pay"]')
    expect(ran.length).toBeGreaterThan(0)
    for (const [addressee] of ran) expect(addressee).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
    expect((result.data as Data).resolved_frame).toBe(PAY_URL)
  })

  it('refuses a frame scope on a call with no selector, and sends nothing', async () => {
    const send = installCdpMock()
    await attachWithPayFrame()
    setRefs(TAB, new Map([['e1', { backendNodeId: 7, role: 'button', name: 'Pay' }]]), TAB_URL, 1)

    for (const args of [
      { action: 'click', ref: '@e1' },
      { action: 'click', coordinate: [10, 10] },
      { action: 'key', value: 'Enter' },
      { action: 'wait', wait_for: { text: 'Done' } },
    ]) {
      const result = await execAct({ tab_id: TAB, frame: 'pay.example', ...args })
      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/frame scopes css= and xpath= targets, and this call has none/)
      expect((result.data as Data).frame_scope).toBeNull()
      expect((result.data as Data).input).toBe('none')
    }
    expect(dispatched(send).length).toBe(0)
  })

  it('refuses before dispatch when the frame does not match, naming the frames there are', async () => {
    const send = installCdpMock({ present: { [CTX_ROOT]: ['#pay'] } })
    await attachWithPayFrame()

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: 'css=#pay',
      frame: 'checkout.example',
    })

    expect(result.ok).toBe(false)
    expect(result.error).toContain('no frame on this page has a URL containing "checkout.example"')
    expect(result.error).toContain(`"${PAY_URL}"`)
    // The top document HAS a match; it must not have been clicked instead.
    expect(dispatched(send).length).toBe(0)
    expect(lookups(send, '#pay').length).toBe(0)
    expect((result.data as Data).frame_scope).toBeNull()
  })

  it('says which frame was searched when the selector matches nothing in it', async () => {
    const send = installCdpMock({ present: { [CTX_ROOT]: ['#pay'] } })
    await attachWithPayFrame()

    for (const ref of ['css=#pay', 'xpath=//x[@id="#pay"]']) {
      const result = await execAct({ tab_id: TAB, action: 'click', ref, frame: 'pay.example' })
      expect(result.ok).toBe(false)
      expect(result.error).toMatch(/matched no element/)
      expect(result.error).toContain(`searched inside the frame "${PAY_URL}"`)
      // A scoped miss names its frame; it does not also suggest adding one.
      expect(result.error).not.toMatch(/add frame=/)
    }
    expect(dispatched(send).length).toBe(0)
  })

  it('scopes both ends of a drag, and still refuses one that crosses out of the frame', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#card', '#slot'], [CTX_ROOT]: ['#slot'] } })
    await attachWithPayFrame()
    setRefs(TAB, new Map([['e1', { backendNodeId: 7, role: 'button', name: 'Bin' }]]), TAB_URL, 1)

    const inside = await execAct({
      tab_id: TAB,
      action: 'drag',
      ref: 'css=#card',
      to_ref: 'css=#slot',
      frame: 'pay.example',
    })
    expect(inside.ok).toBe(true)
    // The destination resolved in the frame, not at the top-document twin.
    for (const [addressee] of lookups(send, '#slot')) {
      expect(addressee).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
    }
    for (const call of calls(send, 'Input.dispatchMouseEvent')) {
      expect(call[0]).toEqual({ tabId: TAB, sessionId: PAY_SESSION })
    }

    send.mockClear()
    const across = await execAct({
      tab_id: TAB,
      action: 'drag',
      ref: 'css=#card',
      to_ref: '@e1',
      frame: 'pay.example',
    })
    expect(across.ok).toBe(false)
    expect((across.data as Data).cross_frame).toBe(true)
    expect(dispatched(send).length).toBe(0)
  })

  it('waits for an element in a frame that only appears after the wait began', async () => {
    installCdpMock({ present: { [CTX_PAY]: ['#receipt'] } })
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    setTimeout(announcePayFrame, 250)

    const result = await execAct({
      tab_id: TAB,
      action: 'wait',
      wait_for: { ref: 'css=#receipt' },
      frame: 'pay.example',
      timeout_ms: 3_000,
    })

    expect(result.ok).toBe(true)
    const data = result.data as Data
    expect(data.found).toBe(true)
    expect(data.condition).toBe('ref:css=#receipt in frame "pay.example"')
    // It was not there at the first look: the frame had not arrived.
    expect('condition_met_before_wait' in data).toBe(false)
    expect(data.frame_scope).toBe(PAY_URL)
  })

  it('says the frame never appeared when a framed wait times out on it', async () => {
    installCdpMock({ present: { [CTX_ROOT]: ['#receipt'] } })
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })

    const started = Date.now()
    const result = await execAct({
      tab_id: TAB,
      action: 'wait',
      wait_for: { ref: 'css=#receipt' },
      frame: 'pay.example',
      timeout_ms: 300,
    })

    // The wait is the retry: a poll must not also sit out the frame
    // lookup's own announce wait, or a 300 ms window runs for seconds.
    expect(Date.now() - started).toBeLessThan(1_000)
    // The top document has the element; a framed condition must not see it.
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/wait timed out on ref:css=#receipt in frame "pay.example"/)
    expect(result.error).toMatch(/This page has no frames right now/)
    const data = result.data as Data
    expect(String(data.frame_miss)).toMatch(/no frame on this page has a URL containing/)
    expect(data.frame_scope).toBeNull()
  })

  it('does not blame a missing frame for a wait whose frame arrived and then would not answer', async () => {
    // The first polls find no frame. Then it arrives, and every lookup in it
    // throws (its document is still loading). The last word must not be the
    // stale "no frame matched" from before it arrived.
    const send = installCdpMock({ present: { [CTX_PAY]: ['#receipt'] } }) as unknown as ReturnType<
      typeof vi.fn
    >
    const original = send.getMockImplementation() as (...a: unknown[]) => Promise<unknown>
    send.mockImplementation(async (...args: unknown[]) => {
      const target = args[0] as { sessionId?: string }
      const expression = String((args[2] as { expression?: string } | undefined)?.expression ?? '')
      if (target.sessionId === PAY_SESSION && expression.includes('"#receipt"')) {
        throw new Error('Cannot find context with specified id')
      }
      return original(...args)
    })
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    setTimeout(announcePayFrame, 150)

    const result = await execAct({
      tab_id: TAB,
      action: 'wait',
      wait_for: { ref: 'css=#receipt' },
      frame: 'pay.example',
      timeout_ms: 600,
    })

    expect(result.ok).toBe(false)
    expect(result.error).toBe('wait timed out on ref:css=#receipt in frame "pay.example"')
    expect('frame_miss' in (result.data as Data)).toBe(false)
  })

  it('times out plainly when the frame is there and the element is not', async () => {
    installCdpMock()
    await attachWithPayFrame()

    const result = await execAct({
      tab_id: TAB,
      action: 'wait',
      wait_for: { ref: 'css=#receipt' },
      frame: 'pay.example',
      timeout_ms: 300,
    })

    expect(result.ok).toBe(false)
    expect(result.error).toBe('wait timed out on ref:css=#receipt in frame "pay.example"')
    expect('frame_miss' in (result.data as Data)).toBe(false)
  })

  it('confirms a click with a framed condition and reports the frame it met it in', async () => {
    installCdpMock({ present: { [CTX_PAY]: ['#receipt'] } })
    await attachWithPayFrame()
    setRefs(TAB, new Map([['e1', { backendNodeId: 7, role: 'button', name: 'Pay' }]]), TAB_URL, 1)

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: '@e1',
      wait_for: { ref: 'css=#receipt' },
      frame: 'pay.example',
    })

    expect(result.ok).toBe(true)
    const data = result.data as Data
    expect(data.found).toBe(true)
    expect(data.condition).toBe('ref:css=#receipt in frame "pay.example"')
    // The ref was a top-document one and stayed there: the scope moved the
    // condition only.
    expect('resolved_frame' in data).toBe(false)
    expect(data.frame_scope).toBe(PAY_URL)
  })

  it('reports why a framed condition on a click was never met: its frame never appeared', async () => {
    installCdpMock({ present: { [CTX_ROOT]: ['#receipt'] } })
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    setRefs(TAB, new Map([['e1', { backendNodeId: 7, role: 'button', name: 'Pay' }]]), TAB_URL, 1)

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: '@e1',
      wait_for: { ref: 'css=#receipt' },
      frame: 'pay.example',
      timeout_ms: 300,
    })

    // The click itself went in; the condition is what was not met, and the
    // payload says the frame is why.
    const data = result.data as Data
    expect(data.input).toBe('trusted')
    expect(data.found).toBe(false)
    expect(String(data.frame_miss)).toMatch(/no frame on this page has a URL containing "pay.example"/)
    expect(data.frame_scope).toBeNull()
  })
})

describe('a selector act with no frame scope', () => {
  it('still resolves in the top document and carries no echo', async () => {
    const send = installCdpMock({ present: { [CTX_ROOT]: ['#pay'], [CTX_PAY]: ['#pay'] } })
    await attachWithPayFrame()

    const result = await execAct({ tab_id: TAB, action: 'click', ref: 'css=#pay' })

    expect(result.ok).toBe(true)
    for (const [addressee, contextId] of lookups(send, '#pay')) {
      expect(addressee).toEqual({ tabId: TAB })
      expect(contextId).toBe(CTX_ROOT)
    }
    const data = result.data as Data
    expect('frame_scope' in data).toBe(false)
    expect('resolved_frame' in data).toBe(false)
  })

  it('points a miss at the frame scope when the page has frames', async () => {
    installCdpMock({ localFrames: [{ id: LOCAL_FRAME, url: LOCAL_URL }] })
    await attachWithPayFrame()

    const css = await execAct({ tab_id: TAB, action: 'click', ref: 'css=#pay' })
    expect(css.ok).toBe(false)
    expect(css.error).toMatch(/^css selector matched no element: #pay\. This page has 2 frames/)
    expect(css.error).toMatch(/add frame="/)

    const xpath = await execAct({ tab_id: TAB, action: 'click', ref: 'xpath=//nope' })
    expect(xpath.error).toMatch(/^xpath matched no element: \/\/nope\. This page has 2 frames/)
  })

  it('says nothing about frames on a page that has none', async () => {
    installCdpMock()
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })

    const result = await execAct({ tab_id: TAB, action: 'click', ref: 'css=#pay' })

    expect(result.ok).toBe(false)
    expect(result.error).toBe('css selector matched no element: #pay')
  })
})

describe('the frame-scope echo on exits that never reach the executor', () => {
  // The backend reads a MISSING `frame_scope` as "this extension is too old
  // to know the argument" and tells the user to update. So a current build
  // must answer with the key even when the command throws or is refused
  // before it starts.

  /** Run one command the way the stream does, and hand back what was posted. */
  async function dispatched1(command_type: string, args: Record<string, unknown>): Promise<CommandResult> {
    await setConfig({ baseUrl: 'http://api.test', token: 'nym_unit' })
    ;(globalThis as unknown as { fetch: typeof fetch }).fetch = vi.fn(
      async () => new Response(JSON.stringify({ received: true, delivered: true }), { status: 200 }),
    ) as unknown as typeof fetch
    let posted: CommandResult | undefined
    setDispatchHooks({ onResult: (_event, result) => (posted = result) })
    try {
      await dispatchBrowserCommand({
        type: 'browser_command',
        command_id: 'bcmd_frame_1',
        command_type,
        args,
        timeout_seconds: 20,
      } as BrowserCommandEvent)
    } finally {
      setDispatchHooks({})
    }
    if (!posted) throw new Error('nothing was posted')
    return posted
  }

  /** The frame's session vanishes under the lookup: what a removed iframe
   *  answers on real Chrome, and not an error the world retry recognises. */
  function frameSessionGone(send: ReturnType<typeof vi.fn>): void {
    const original = send.getMockImplementation() as (...a: unknown[]) => Promise<unknown>
    send.mockImplementation(async (...args: unknown[]) => {
      const target = args[0] as { sessionId?: string }
      const expression = String((args[2] as { expression?: string } | undefined)?.expression ?? '')
      if (target.sessionId === PAY_SESSION && args[1] === 'Runtime.evaluate' && expression.includes('"#pay"')) {
        throw new Error('Session with given id not found.')
      }
      return original(...args)
    })
  }

  it('answers null when a framed act throws before dispatch', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#pay'] } })
    await attachWithPayFrame()
    frameSessionGone(send)

    const result = await dispatched1('act', {
      tab_id: TAB,
      action: 'click',
      ref: 'css=#pay',
      frame: 'pay.example',
    })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/Session with given id not found/)
    expect(result.data).toEqual({ frame_scope: null })
    expect(dispatched(send).length).toBe(0)
  })

  it('answers null for a framed batch step that throws, and leaves the other steps alone', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#pay'], [CTX_ROOT]: ['#top'] } })
    await attachWithPayFrame()
    frameSessionGone(send)

    const result = await EXECUTORS.batch({
      tab_id: TAB,
      actions: [
        { type: 'act', args: { action: 'hover', ref: 'css=#top' } },
        { type: 'act', args: { action: 'click', ref: 'css=#pay', frame: 'pay.example' } },
      ],
    })

    const steps = (result.data as { results: { ok: boolean; data?: Data }[] }).results
    expect(steps).toHaveLength(2)
    expect(steps[0].ok).toBe(true)
    expect('frame_scope' in (steps[0].data ?? {})).toBe(false)
    expect(steps[1].ok).toBe(false)
    expect(steps[1].data).toEqual({ frame_scope: null })
  })

  it('answers null when a framed read is refused for a standing dialog', async () => {
    installCdpMock()
    await attachWithPayFrame()
    vi.mocked(standingDialog).mockReturnValue({
      type: 'confirm',
      message: 'Leave?',
      url: TAB_URL,
      openedAt: Date.now(),
      autoDismissAt: Date.now() + 60_000,
    } as unknown as ReturnType<typeof standingDialog>)
    try {
      const result = await dispatched1('snapshot', { tab_id: TAB, frame: 'pay.example' })

      expect(result.ok).toBe(false)
      expect(result.data).toEqual({ frame_scope: null })

      // The same refusal with no frame asked carries no echo.
      const plain = await dispatched1('snapshot', { tab_id: TAB })
      expect(plain.ok).toBe(false)
      expect(plain.data).toBeUndefined()
    } finally {
      vi.mocked(standingDialog).mockReset()
    }
  })

  it('puts the echo first in the data, where a capped payload still shows it', async () => {
    installCdpMock({ present: { [CTX_PAY]: ['#pay'] } })
    await attachWithPayFrame()

    const act = await dispatched1('act', {
      tab_id: TAB,
      action: 'click',
      ref: 'css=#pay',
      frame: 'pay.example',
    })
    expect(Object.keys(act.data as object)[0]).toBe('frame_scope')
    expect((act.data as Data).frame_scope).toBe(PAY_URL)

    const read = await dispatched1('snapshot', { tab_id: TAB, frame: 'pay.example' })
    expect(Object.keys(read.data as object)[0]).toBe('frame_scope')
    expect((read.data as Data).frame_scope).toBe(PAY_URL)
  })

  it('never stamps a command that takes no frame scope', async () => {
    installCdpMock()
    await attachWithPayFrame()

    const result = await dispatched1('tabs', { action: 'list', frame: 'pay.example' })

    expect('frame_scope' in ((result.data as Data | undefined) ?? {})).toBe(false)
  })
})

describe('a frame scope with nothing to scope', () => {
  it('does not count to_ref on an action that is not a drag', async () => {
    const send = installCdpMock({ present: { [CTX_PAY]: ['#slot'] } })
    await attachWithPayFrame()
    setRefs(TAB, new Map([['e1', { backendNodeId: 7, role: 'button', name: 'Pay' }]]), TAB_URL, 1)

    const result = await execAct({
      tab_id: TAB,
      action: 'click',
      ref: '@e1',
      to_ref: 'css=#slot',
      frame: 'pay.example',
    })

    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/frame scopes css= and xpath= targets, and this call has none/)
    expect(dispatched(send).length).toBe(0)
  })
})
