import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isAttached,
  releaseAllHolds,
  resetForTests as resetDebugger,
} from '../debuggerSession'
import { raceStandingDialog, holdsNavigation } from '../dialogs'
import { TAB_LOAD_WAIT_MS } from '../settle'
import { execHistory } from './history'

const TAB = 1
const START = 'https://example.com/page2'

vi.mock('../dialogs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../dialogs')>()
  return {
    ...actual,
    raceStandingDialog: vi.fn(actual.raceStandingDialog),
    holdsNavigation: vi.fn(actual.holdsNavigation),
  }
})

function installTabsMock(opts: { status?: string } = {}) {
  const { status = 'complete' } = opts
  ;(chrome.tabs.get as unknown) = vi.fn(async () => ({
    id: TAB,
    url: START,
    title: 'Example',
    status,
  }))
  ;(chrome.tabs.goBack as unknown) = vi.fn(async () => undefined)
  ;(chrome.tabs.goForward as unknown) = vi.fn(async () => undefined)
}

beforeEach(() => {
  vi.restoreAllMocks()
  resetDebugger()
  vi.mocked(raceStandingDialog).mockImplementation(async (_tabId, work) => ({
    kind: 'work' as const,
    value: await work,
  }))
  vi.mocked(holdsNavigation).mockReturnValue(null)
})

describe('execHistory', () => {
  it('reports an honest back on a loaded destination', async () => {
    installTabsMock()

    const result = await execHistory({ tab_id: TAB, direction: 'back' })

    expect(result.ok).toBe(true)
    expect((result.data as { complete?: boolean }).complete).toBe(true)
  })

  it('names a beforeunload that holds the back navigation (#169)', async () => {
    installTabsMock({ status: 'loading' })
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

    const result = await execHistory({ tab_id: TAB, direction: 'back' })

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/asked to confirm leaving/)
    expect(String(result.error)).toMatch(/chrome_dialog\(tab_id=1/)
    expect((result.data as { dialog?: unknown }).dialog).toBeDefined()
  })

  it('catches a dialog even when a stale complete-read wins the race', async () => {
    // Same trap as navigate: the OLD page still reads status:"complete" when
    // waitForTabComplete early-outs, so the race can be won by a stale read
    // while a beforeunload stands. The post-race re-check is the belt.
    installTabsMock()
    vi.mocked(holdsNavigation).mockReturnValue({
      type: 'beforeunload' as const,
      message: '',
      url: START,
      openedAt: Date.now(),
      deadlineAt: Date.now() + 60_000,
    })

    const result = await execHistory({ tab_id: TAB, direction: 'back' })

    expect(result.ok).toBe(false)
    expect(String(result.error)).toMatch(/asked to confirm leaving/)
  })
})

describe('what holds a move, and a tab that closes under it', () => {
  it('asks only about a dialog that holds THIS move', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_700_000_000_000)
      installTabsMock()

      const result = await execHistory({ tab_id: TAB, direction: 'back' })

      expect(result.ok).toBe(true)
      expect(vi.mocked(raceStandingDialog).mock.calls.at(-1)?.[2]).toBe(1_700_000_000_000)
      expect(vi.mocked(holdsNavigation)).toHaveBeenLastCalledWith(TAB, 1_700_000_000_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('says the tab closed when it closes under the move', async () => {
    installTabsMock()
    const get = chrome.tabs.get as unknown as ReturnType<typeof vi.fn>
    ;(chrome.tabs.goBack as unknown) = vi.fn(async () => {
      get.mockImplementation(async () => {
        throw new Error('No tab with id: 1.')
      })
    })

    const result = await execHistory({ tab_id: TAB, direction: 'back' })

    expect(result.ok, 'not a success with no url about a tab that is gone').toBe(false)
    expect(String(result.error)).toMatch(/the tab was closed while it was going back \(tab_id 1\)/)
  })
})

describe('the move is watched from its start (#712)', () => {
  it('attaches before asking Chrome to go back, and lets go when it returns', async () => {
    // The dialog race can only see a beforeunload the session owns, so the
    // attach has to precede the move that raises it.
    installTabsMock()
    const attachedAtMove: boolean[] = []
    const goBack = vi.fn(async () => {
      attachedAtMove.push(isAttached(TAB))
    })
    ;(chrome.tabs.goBack as unknown) = goBack

    const result = await execHistory({ tab_id: TAB, direction: 'back' })

    expect(result.ok).toBe(true)
    expect(attachedAtMove).toEqual([true])
    releaseAllHolds()
    expect(chrome.debugger.detach, 'released: nothing holds the session').toHaveBeenCalledTimes(1)
  })

  it('holds the tab until the move returns, whatever the turn does meanwhile', async () => {
    // Let go early, the destination's load goes unwatched again and a
    // beforeunload raised a moment later is nobody's.
    vi.useFakeTimers()
    try {
      installTabsMock({ status: 'loading' })

      const pending = execHistory({ tab_id: TAB, direction: 'back' })
      await vi.advanceTimersByTimeAsync(100)
      expect(isAttached(TAB)).toBe(true)
      releaseAllHolds()
      await vi.advanceTimersByTimeAsync(0)
      expect(chrome.debugger.detach, 'held while the load is in flight').not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(TAB_LOAD_WAIT_MS)
      expect((await pending).ok).toBe(true)
      releaseAllHolds()
      await vi.advanceTimersByTimeAsync(0)
      expect(chrome.debugger.detach, 'let go once it returned').toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('still moves when the attach is refused', async () => {
    installTabsMock()
    ;(chrome.debugger.attach as unknown) = vi.fn(async () => {
      throw new Error('Another debugger is already attached to the tab with id: 1.')
    })

    const result = await execHistory({ tab_id: TAB, direction: 'forward' })

    expect(result.ok).toBe(true)
    expect(chrome.tabs.goForward).toHaveBeenCalledTimes(1)
  })

  it('releases the hold when there is no entry to move to', async () => {
    installTabsMock()
    ;(chrome.tabs.goBack as unknown) = vi.fn(async () => {
      throw new Error('Cannot find a next page in history.')
    })

    const result = await execHistory({ tab_id: TAB, direction: 'back' })

    expect(result.ok).toBe(false)
    releaseAllHolds()
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1)
  })

  it('attaches nothing for a direction it refuses', async () => {
    await execHistory({ tab_id: TAB, direction: 'sideways' })
    expect(chrome.debugger.attach).not.toHaveBeenCalled()
  })
})
