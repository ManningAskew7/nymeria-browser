import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installCdpEventRouter,
  installDetachHandler,
  resetForTests as resetDebugger,
  sendCommand,
} from './debuggerSession'
import {
  awaitDownloadEvent,
  clearTabDownloads,
  downloadsSince,
  installDownloadWatch,
  recentDownloads,
  resetForTests as resetDownloads,
} from './downloads'
import {
  failuresSince,
  installCdpNetworkCapture,
  read,
  resetForTests as resetNetwork,
} from './networkBuffer'

const TAB = 1
const FRAME_SESSION = 'SESSION-DL'
const EXPORT = 'https://nas.example/export?kind=csv'

type CdpListener = (
  source: { tabId: number; sessionId?: string },
  method: string,
  params: unknown,
) => void

/** The real event path: router, network capture and the download watch. */
function wire(): CdpListener {
  installCdpEventRouter()
  installCdpNetworkCapture()
  installDownloadWatch()
  const addListener = chrome.debugger.onEvent.addListener as unknown as ReturnType<typeof vi.fn>
  return addListener.mock.calls.at(-1)?.[0] as CdpListener
}

/** What Chrome emits for a navigation it turns into a download (measured). */
function navigationThatDownloads(
  emit: CdpListener,
  url: string,
  source: { tabId: number; sessionId?: string } = { tabId: TAB },
  status = 200,
): void {
  emit(source, 'Network.requestWillBeSent', {
    requestId: 'nav-1',
    request: { url, method: 'GET' },
    type: 'Document',
  })
  emit(source, 'Network.responseReceived', {
    requestId: 'nav-1',
    response: { status, mimeType: 'text/csv' },
  })
  emit(source, 'Network.loadingFailed', {
    requestId: 'nav-1',
    errorText: 'net::ERR_ABORTED',
    canceled: true,
  })
}

function begin(
  emit: CdpListener,
  guid: string,
  url: string,
  suggestedFilename = 'export.csv',
  source: { tabId: number; sessionId?: string } = { tabId: TAB },
): void {
  emit(source, 'Page.downloadWillBegin', { frameId: 'F', guid, url, suggestedFilename })
}

function progress(
  emit: CdpListener,
  guid: string,
  state: string,
  receivedBytes: number,
  totalBytes: number,
): void {
  emit({ tabId: TAB }, 'Page.downloadProgress', { guid, state, receivedBytes, totalBytes })
}

beforeEach(() => {
  vi.useRealTimers()
  resetDebugger()
  resetNetwork()
  resetDownloads()
})

describe('download watch (#627)', () => {
  it('records a download with its filename, state and bytes', () => {
    const emit = wire()
    begin(emit, 'g1', EXPORT)
    progress(emit, 'g1', 'inProgress', 10, 23)
    expect(downloadsSince(TAB, 0)).toEqual([
      {
        url: EXPORT,
        suggested_filename: 'export.csv',
        state: 'in_progress',
        received_bytes: 10,
        total_bytes: 23,
      },
    ])

    progress(emit, 'g1', 'completed', 23, 23)
    expect(downloadsSince(TAB, 0)[0]).toMatchObject({ state: 'completed', received_bytes: 23 })
  })

  it('takes the request that became the download out of the failures', () => {
    const emit = wire()
    navigationThatDownloads(emit, EXPORT)
    // Before the event, the canceled Document is all there is: this is the
    // false failure the item was filed for.
    expect(failuresSince(TAB, 0).map((e) => e.url)).toEqual([EXPORT])

    begin(emit, 'g1', EXPORT)
    expect(failuresSince(TAB, 0)).toEqual([])
    // The entry stays readable, and says what it was.
    expect(read(TAB)[0]).toMatchObject({ url: EXPORT, error: 'canceled', download: true })
  })

  it('marks the request whichever of the two events arrives first', () => {
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'nav-1',
      request: { url: EXPORT, method: 'GET' },
      type: 'Document',
    })
    begin(emit, 'g1', EXPORT)
    emit({ tabId: TAB }, 'Network.loadingFailed', { requestId: 'nav-1', canceled: true })
    expect(failuresSince(TAB, 0)).toEqual([])
  })

  it('matches a download URL that carries a fragment the request URL never has', () => {
    // Measured: the event says `/export?kind=frag#page=2`, the request
    // `/export?kind=frag`. Compared whole, the false failure stayed.
    const emit = wire()
    navigationThatDownloads(emit, EXPORT)
    begin(emit, 'g1', `${EXPORT}#page=2`)
    expect(failuresSince(TAB, 0)).toEqual([])
    // The record keeps the address as the browser gave it.
    expect(downloadsSince(TAB, 0)[0].url).toBe(`${EXPORT}#page=2`)
  })

  it('marks the final hop of a redirect, which is the request Chrome cancels', () => {
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'nav-1',
      request: { url: 'https://nas.example/redir?id=7', method: 'GET' },
      type: 'Document',
    })
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'nav-1',
      request: { url: EXPORT, method: 'GET' },
      type: 'Document',
      redirectResponse: { status: 302 },
    })
    emit({ tabId: TAB }, 'Network.responseReceived', { requestId: 'nav-1', response: { status: 200 } })
    emit({ tabId: TAB }, 'Network.loadingFailed', { requestId: 'nav-1', canceled: true })
    begin(emit, 'g1', EXPORT)
    expect(failuresSince(TAB, 0)).toEqual([])
  })

  it("does not call the page's own finished load a download when the same URL downloads later", () => {
    // `<a download href="">` on a page downloads the page's own address.
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'page',
      request: { url: EXPORT, method: 'GET' },
      type: 'Document',
    })
    emit({ tabId: TAB }, 'Network.responseReceived', { requestId: 'page', response: { status: 200 } })
    emit({ tabId: TAB }, 'Network.loadingFinished', { requestId: 'page' })
    begin(emit, 'g1', EXPORT)
    expect(read(TAB)[0].download).toBeUndefined()
  })

  it('does not excuse a load that failed for a reason of its own', () => {
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'page',
      request: { url: EXPORT, method: 'GET' },
      type: 'Document',
    })
    emit({ tabId: TAB }, 'Network.loadingFailed', {
      requestId: 'page',
      errorText: 'net::ERR_CONNECTION_RESET',
    })
    begin(emit, 'g1', EXPORT)
    expect(failuresSince(TAB, 0).map((e) => e.error)).toEqual(['net::ERR_CONNECTION_RESET'])
  })

  it('leaves a failed request for another URL, or another resource type, alone', () => {
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'x1',
      request: { url: EXPORT, method: 'GET' },
      type: 'Fetch',
    })
    emit({ tabId: TAB }, 'Network.loadingFailed', { requestId: 'x1', canceled: true })
    navigationThatDownloads(emit, 'https://nas.example/other')
    begin(emit, 'g1', EXPORT)
    expect(failuresSince(TAB, 0).map((e) => [e.url, e.resource_type])).toEqual([
      [EXPORT, 'Fetch'],
      ['https://nas.example/other', 'Document'],
    ])
  })

  it('never excuses an error status, even when the same URL downloads', () => {
    const emit = wire()
    navigationThatDownloads(emit, EXPORT, { tabId: TAB }, 500)
    begin(emit, 'g1', EXPORT)
    expect(failuresSince(TAB, 0)).toHaveLength(1)
    expect(read(TAB)[0].download).toBeUndefined()
  })

  it('marks only the newest request for the URL', () => {
    const emit = wire()
    navigationThatDownloads(emit, EXPORT)
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'nav-2',
      request: { url: EXPORT, method: 'GET' },
      type: 'Document',
    })
    emit({ tabId: TAB }, 'Network.loadingFailed', { requestId: 'nav-2', canceled: true })
    begin(emit, 'g1', EXPORT)
    // The first attempt was canceled for some other reason and still counts.
    expect(read(TAB).map((e) => e.download)).toEqual([undefined, true])
    expect(failuresSince(TAB, 0)).toHaveLength(1)
  })

  it('records a download that needed no request (a download attribute, a blob)', () => {
    const emit = wire()
    begin(emit, 'g1', 'blob:https://nas.example/1f0c', 'report.csv')
    expect(downloadsSince(TAB, 0)).toEqual([
      { url: 'blob:https://nas.example/1f0c', suggested_filename: 'report.csv', state: 'in_progress' },
    ])
    expect(read(TAB)).toEqual([])
  })

  it('names the frame a download started in', async () => {
    const emit = wire()
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    emit({ tabId: TAB }, 'Target.attachedToTarget', {
      sessionId: FRAME_SESSION,
      targetInfo: { targetId: 'T1', type: 'iframe', url: 'https://files.example/list' },
    })
    const frame = { tabId: TAB, sessionId: FRAME_SESSION }
    navigationThatDownloads(emit, 'https://files.example/get/7', frame)
    begin(emit, 'g1', 'https://files.example/get/7', 'seven.pdf', frame)

    expect(downloadsSince(TAB, 0)[0]).toMatchObject({ frame: 'https://files.example' })
    expect(failuresSince(TAB, 0)).toEqual([])
  })

  it('asks every frame session for Page events, which is where its downloads report', async () => {
    const emit = wire()
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    const send = chrome.debugger.sendCommand as unknown as ReturnType<typeof vi.fn>
    send.mockClear()
    emit({ tabId: TAB }, 'Target.attachedToTarget', {
      sessionId: FRAME_SESSION,
      targetInfo: { targetId: 'T1', type: 'iframe', url: 'https://files.example/list' },
    })
    const enabled = send.mock.calls
      .filter((c) => (c[0] as { sessionId?: string }).sessionId === FRAME_SESSION)
      .map((c) => c[1])
    expect(enabled).toContain('Page.enable')
    // Chooser interception stays a root concern; arming it per frame is a
    // separate decision (backlog #711).
    expect(enabled).not.toContain('Page.setInterceptFileChooserDialog')
  })

  it('reports only downloads that began in the asked window', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const emit = wire()
    begin(emit, 'old', 'https://nas.example/old')
    vi.setSystemTime(5_000)
    begin(emit, 'new', 'https://nas.example/new')
    expect(downloadsSince(TAB, 5_000).map((d) => d.url)).toEqual(['https://nas.example/new'])
    expect(downloadsSince(TAB, 5_001)).toEqual([])
  })

  it('ignores a repeated start for one guid and progress for an unknown one', () => {
    const emit = wire()
    begin(emit, 'g1', EXPORT)
    begin(emit, 'g1', EXPORT)
    progress(emit, 'ghost', 'completed', 1, 1)
    expect(downloadsSince(TAB, 0)).toHaveLength(1)
    expect(downloadsSince(TAB, 0)[0].state).toBe('in_progress')
  })

  it('ignores a start event with no guid or no url', () => {
    const emit = wire()
    emit({ tabId: TAB }, 'Page.downloadWillBegin', { url: EXPORT })
    emit({ tabId: TAB }, 'Page.downloadWillBegin', { guid: 'g' })
    expect(downloadsSince(TAB, 0)).toEqual([])
  })

  it('keeps a known total when a later event reports none', () => {
    const emit = wire()
    begin(emit, 'g1', EXPORT)
    progress(emit, 'g1', 'inProgress', 5, 100)
    progress(emit, 'g1', 'inProgress', 50, 0)
    expect(downloadsSince(TAB, 0)[0]).toMatchObject({ received_bytes: 50, total_bytes: 100 })
  })

  it('reads a state word this build does not know as unknown, never as done', () => {
    const emit = wire()
    begin(emit, 'g1', EXPORT)
    progress(emit, 'g1', 'interrupted', 5, 100)
    expect(downloadsSince(TAB, 0)[0].state).toBe('unknown')
  })

  it('cuts a huge data URL and a long filename, and says how long the URL was', () => {
    const emit = wire()
    const url = 'data:text/csv;base64,' + 'A'.repeat(50_000)
    begin(emit, 'g1', url, 'n'.repeat(900) + '.csv')
    const [d] = downloadsSince(TAB, 0)
    expect(d.url).toHaveLength(500)
    expect(d.url.startsWith('data:text/csv;base64,AAAA')).toBe(true)
    expect(d.url_chars).toBe(url.length)
    expect(d.suggested_filename).toHaveLength(200)
  })

  it('says nothing about length for a URL it did not cut', () => {
    const emit = wire()
    begin(emit, 'g1', EXPORT)
    expect('url_chars' in downloadsSince(TAB, 0)[0]).toBe(false)
  })

  it('stops claiming progress when the session that watched it ends', async () => {
    const emit = wire()
    installDetachHandler()
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    begin(emit, 'running', EXPORT)
    progress(emit, 'running', 'inProgress', 5, 100)
    begin(emit, 'done', 'https://nas.example/b')
    progress(emit, 'done', 'completed', 9, 9)

    const onDetach = (
      chrome.debugger.onDetach.addListener as unknown as ReturnType<typeof vi.fn>
    ).mock.calls.at(-1)?.[0] as (source: { tabId: number }, reason: string) => void
    onDetach({ tabId: TAB }, 'canceled_by_user')

    // The download itself goes on; the watching does not.
    expect(downloadsSince(TAB, 0).map((d) => d.state)).toEqual(['unknown', 'completed'])
    expect(downloadsSince(TAB, 0)[0]).toMatchObject({ received_bytes: 5 })
  })

  it("stops claiming progress for a frame's download when that frame's session ends", async () => {
    // A cross-origin frame's progress is reported on its own session. The
    // frame going away ends the reporting while the tab stays attached.
    const emit = wire()
    await sendCommand(TAB, 'Runtime.evaluate', { expression: '1' })
    emit({ tabId: TAB }, 'Target.attachedToTarget', {
      sessionId: FRAME_SESSION,
      targetInfo: { targetId: 'T1', type: 'iframe', url: 'https://files.example/list' },
    })
    begin(emit, 'in-frame', 'https://files.example/big', 'big.iso', {
      tabId: TAB,
      sessionId: FRAME_SESSION,
    })
    begin(emit, 'in-page', EXPORT)

    emit({ tabId: TAB }, 'Target.detachedFromTarget', { sessionId: 'SOME-OTHER-FRAME' })
    expect(downloadsSince(TAB, 0).map((d) => d.state)).toEqual(['in_progress', 'in_progress'])

    emit({ tabId: TAB }, 'Target.detachedFromTarget', { sessionId: FRAME_SESSION })
    expect(downloadsSince(TAB, 0).map((d) => d.state)).toEqual(['unknown', 'in_progress'])
  })

  it('keeps the newest twenty per tab', () => {
    const emit = wire()
    for (let i = 0; i < 25; i++) begin(emit, `g${i}`, `https://nas.example/f${i}`)
    const all = downloadsSince(TAB, 0)
    expect(all).toHaveLength(20)
    expect(all[0].url).toBe('https://nas.example/f5')
    expect(all.at(-1)?.url).toBe('https://nas.example/f24')
  })

  it('lists the newest few for the health read, with their ages', () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const emit = wire()
    for (let i = 0; i < 4; i++) begin(emit, `g${i}`, `https://nas.example/f${i}`)
    vi.setSystemTime(12_000)
    progress(emit, 'g3', 'completed', 7, 7)
    vi.setSystemTime(13_000)

    const recent = recentDownloads(TAB, 2)
    expect(recent.map((d) => d.url)).toEqual(['https://nas.example/f2', 'https://nas.example/f3'])
    expect(recent[0]).toMatchObject({ age_ms: 3_000, updated_age_ms: 3_000 })
    expect(recent[1]).toMatchObject({ state: 'completed', age_ms: 3_000, updated_age_ms: 1_000 })
  })

  it('forgets a closed tab', () => {
    const emit = wire()
    begin(emit, 'g1', EXPORT)
    clearTabDownloads(TAB)
    expect(downloadsSince(TAB, 0)).toEqual([])
    // And a progress event for the forgotten download changes nothing.
    progress(emit, 'g1', 'completed', 1, 1)
    expect(downloadsSince(TAB, 0)).toEqual([])
  })
})

describe('waiting for a download-shaped request to be claimed (#627)', () => {
  it('returns at once when nothing is shaped like a download', async () => {
    vi.useFakeTimers()
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'x1',
      request: { url: 'https://nas.example/api', method: 'POST' },
      type: 'Fetch',
    })
    emit({ tabId: TAB }, 'Network.loadingFailed', { requestId: 'x1', canceled: true })
    let done = false
    void awaitDownloadEvent(TAB, 0).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
  })

  it('waits for the event when a navigation got a 2xx and was canceled', async () => {
    vi.useFakeTimers()
    const emit = wire()
    navigationThatDownloads(emit, EXPORT)
    let done = false
    void awaitDownloadEvent(TAB, 0).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(30)
    expect(done).toBe(false)

    begin(emit, 'g1', EXPORT)
    await vi.advanceTimersByTimeAsync(30)
    expect(done).toBe(true)
  })

  it('gives up at its bound when no download ever claims the request', async () => {
    vi.useFakeTimers()
    const emit = wire()
    navigationThatDownloads(emit, EXPORT)
    let done = false
    void awaitDownloadEvent(TAB, 0, 100).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(80)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(60)
    expect(done).toBe(true)
    // Unclaimed, it is still the failure it looks like.
    expect(failuresSince(TAB, 0)).toHaveLength(1)
  })

  it.each([
    ['an error status', 500, 'canceled'],
    ['a load that failed for another reason', 200, 'net::ERR_CONNECTION_RESET'],
  ])('does not wait on %s', async (_label, status, error) => {
    vi.useFakeTimers()
    const emit = wire()
    emit({ tabId: TAB }, 'Network.requestWillBeSent', {
      requestId: 'n',
      request: { url: EXPORT, method: 'GET' },
      type: 'Document',
    })
    emit({ tabId: TAB }, 'Network.responseReceived', { requestId: 'n', response: { status } })
    emit({ tabId: TAB }, 'Network.loadingFailed', {
      requestId: 'n',
      canceled: error === 'canceled',
      errorText: error,
    })
    let done = false
    void awaitDownloadEvent(TAB, 0).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
  })

  it('does not wait on a request older than the window', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    const emit = wire()
    navigationThatDownloads(emit, EXPORT)
    vi.setSystemTime(9_000)
    let done = false
    void awaitDownloadEvent(TAB, 5_000).then(() => (done = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
  })
})
