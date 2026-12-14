/**
 * One call that answers "is this tab healthy" (#188).
 *
 * The QA operator's top ask, verbatim: "Attached or not, buffer size,
 * last-driven timestamp, standing dialog, input suppression. Today that
 * state is inferable only by scattering probes across chrome_network,
 * chrome_console and a throwaway act." This command assembles those facts
 * into one read.
 *
 * LOCAL READS ONLY, deliberately. Health must not attach the tab
 * (`withSession` is forbidden here): an attach would flip the very capture
 * state being reported, start a capture the caller did not ask for, and pay
 * a CDP round trip for facts that are all sitting in worker memory, session
 * storage, or the browser process. For the same reason it is
 * `READS_THE_PAGE: false`: this is the diagnostic an agent reaches for when
 * a tab looks wedged, and gating it on renderer liveness or refusing it
 * under a standing dialog would deadlock the cure on the disease (the
 * console/network/dialog rationale, one further).
 *
 * Shared shapes, not re-derived ones: the tab renders through tabs.ts's
 * `describe`, the standing dialog through `standingDialogPayload`, the
 * resolution through `describeResolution`, the capture gap through
 * `captureGapMs`, and the auth inference through `isAuthChallenge`, so
 * none of those facts can drift from the surfaces that already report them.
 *
 * Absence is honest everywhere: an absent key means unknown or none, never
 * "fine". Ages are reported as `age_ms` rather than absolute clocks so the
 * reader does no clock math. The one cross-cutting caveat is the MV3
 * recycle asymmetry (#179 made refs the ONLY section that survives a worker
 * recycle): `worker_recycled_since_drive` names it when it applies, and the
 * backend renders the honesty note.
 *
 * Input suppression is EVIDENCE, not state: Chrome has no getter for the
 * flag (delivery.ts docstring), so `input_swallowed` reports the last act
 * whose probe PROVED a trusted event was discarded, cleared again when one
 * provably arrives. `auth_prompt_likely` is the one inference: a 401/407
 * last response means Chrome is almost certainly showing an auth prompt and
 * discarding input under it.
 */

import type { CommandResult } from '../../shared/types'
import { count as consoleCount } from '../consoleBuffer'
import { provenDelivery, suppressionEvidence } from '../delivery'
import { everAttached, isAttached } from '../debuggerSession'
import {
  describeResolution,
  lastResolvedDialog,
  recentChooser,
  standingDialog,
  standingDialogPayload,
} from '../dialogs'
import { downloadBeganNear, recentDownloads } from '../downloads'
import { readDriveStamp, WORKER_STARTED_AT } from '../driveStamp'
import { commitSeq, navigationState } from '../navWatch'
import { count as networkCount } from '../networkBuffer'
import { mintedCount, size as heldRefs, snapshotUrl } from '../snapshotRefs'
import { isAuthChallenge, lastStatus } from '../statusWatch'
import { captureGapMs } from './captureFlags'
import { describe as describeTab } from './tabs'

interface HealthArgs {
  tab_id: number
}

/** How many recent downloads a health read lists. */
const HEALTH_DOWNLOADS = 5

function age(now: number, at: number): number {
  return Math.max(0, now - at)
}

/**
 * Which build EXECUTED this command, or nothing.
 *
 * Absence is honest everywhere in this payload, and a version is no
 * exception: the optional-call shape matches `reload_extension.ts`, the only
 * other reader of the manifest, because a worker that cannot answer must say
 * nothing rather than report a placeholder an agent would gate on. The
 * backend has its own weaker answer (the version announced at SSE subscribe)
 * and renders it only when this key is missing, which is what an extension
 * predating this field looks like.
 */
function extensionVersionField(): Record<string, string> {
  const version = chrome.runtime.getManifest?.()?.version
  return typeof version === 'string' && version ? { extension_version: version } : {}
}

export async function execHealth(args: unknown): Promise<CommandResult> {
  const a = args as HealthArgs
  if (typeof a.tab_id !== 'number') return { ok: false, status: 'error', error: 'tab_id required' }
  const tabId = a.tab_id

  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab) {
    return {
      ok: false,
      status: 'error',
      error: `tab ${tabId} does not exist (it may have been closed). chrome_tabs lists the live ones.`,
    }
  }

  const now = Date.now()
  const dialog = standingDialog(tabId)
  const resolved = dialog ? null : lastResolvedDialog(tabId)
  const chooser = recentChooser(tabId)
  const downloads = recentDownloads(tabId, HEALTH_DOWNLOADS)
  const nav = navigationState(tabId)
  const status = lastStatus(tabId)
  const gapMs = captureGapMs(tabId)
  const driven = await readDriveStamp(tabId)
  const swallowed = await suppressionEvidence(tabId)
  const inputOk = await provenDelivery(tabId)

  return {
    ok: true,
    status: 'success',
    data: {
      tab: {
        ...describeTab(tab),
        ...(tab.discarded === true ? { discarded: true } : {}),
      },
      // Which build EXECUTED this command. The backend separately knows the
      // version announced at SSE subscribe, which is the fallback when this
      // key is absent, but only the payload proves what actually ran (#216).
      ...extensionVersionField(),
      attached: isAttached(tabId),
      ever_attached_this_worker: everAttached(tabId),
      console_entries: consoleCount(tabId),
      network_entries: networkCount(tabId),
      // The lapse a buffer-reading command would resume from (#183 rule,
      // shared with sampleCaptureFlags).
      ...(gapMs !== null ? { capture_gap_ms: gapMs } : {}),
      ...(dialog
        ? { dialog: { ...standingDialogPayload(tabId, dialog), age_ms: age(now, dialog.openedAt) } }
        : {}),
      ...(resolved
        ? {
            dialog_resolved: {
              type: resolved.type,
              message: resolved.message,
              resolution: describeResolution(resolved),
              age_ms: age(now, resolved.resolvedAt),
            },
          }
        : {}),
      // Downloads this worker saw start on the tab (#627), newest last:
      // the way back to one whose act had already answered, and to whether
      // a long one finished. Read from memory, so no attach.
      ...(downloads.length ? { downloads } : {}),
      ...(chooser ? { file_chooser_intercepted: { mode: chooser.mode, age_ms: age(now, chooser.at) } } : {}),
      ...(nav.pending ? { navigation_pending: { url: nav.pending.url, age_ms: age(now, nav.pending.at) } } : {}),
      ...(nav.lastError
        ? {
            navigation_error: {
              error: nav.lastError.error,
              age_ms: age(now, nav.lastError.at),
              // Chrome aborts a navigation it turns into a download (#627):
              // without this the abort stood here reading as a failure,
              // long after the file had saved (QA operator, round 13).
              ...(downloadBeganNear(tabId, nav.lastError.at) ? { became_download: true } : {}),
            },
          }
        : {}),
      ...(status
        ? {
            http_status: { status: status.status, url: status.url, age_ms: age(now, status.at) },
            ...(isAuthChallenge(status.status) ? { auth_prompt_likely: true } : {}),
          }
        : {}),
      refs: {
        held: heldRefs(tabId),
        minted_total: mintedCount(tabId),
        ...(snapshotUrl(tabId) !== null ? { snapshot_url: snapshotUrl(tabId) } : {}),
      },
      ...(driven
        ? {
            last_driven: { command: driven.command, age_ms: age(now, driven.at) },
            ...(driven.at < WORKER_STARTED_AT ? { worker_recycled_since_drive: true } : {}),
          }
        : {}),
      ...(swallowed ? { input_swallowed: { action: swallowed.action, age_ms: age(now, swallowed.at) } } : {}),
      // The positive twin (#202): the last act whose trusted input was
      // proven delivered (input_delivered's own verdict, context-gone
      // included). Cross-cleared with the store above, so NORMALLY at most
      // one renders (two sequential storage reads mean a verdict landing
      // between them can briefly show both; the smaller age_ms is the
      // newer verdict). `on_current_url` judges DOCUMENT identity, not URL
      // text: true needs the URL to match AND no page load committed since
      // the proof (the stamp's pre-action commit seq against the tab's
      // now), which kills the measured coincidental-return lie (a later
      // navigation BACK to the stamp's URL is a different document). The
      // seq lives in worker memory, so a stamp from before this worker
      // cannot be judged: the key is OMITTED (unknown, never a guess) and
      // the url still shows. false is common and often good news: a
      // navigating click is proven on the page it was sent from.
      ...(inputOk
        ? {
            input_ok: {
              action: inputOk.action,
              age_ms: age(now, inputOk.at),
              ...(inputOk.url !== null ? { url: inputOk.url } : {}),
              ...(inputOk.url !== null &&
              inputOk.navSeq !== null &&
              inputOk.at >= WORKER_STARTED_AT
                ? {
                    on_current_url:
                      inputOk.url === (tab.url ?? null) && commitSeq(tabId) === inputOk.navSeq,
                  }
                : {}),
            },
          }
        : {}),
    },
  }
}
