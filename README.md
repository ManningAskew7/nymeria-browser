# nymeria-browser

Chrome Manifest V3 extension that acts as a thin client over the Nymeria personal-assistant API.

It gives the agent control of the user's real, logged-in Chrome: a persistent SSE connection carries `browser_command` events down, and the extension drives the page over the Chrome DevTools Protocol and posts the result back. The backend half is the `chrome_*` tool family (`Nymeria/nymeria/tools/chrome_browser.py`) and the `browser-control` skill kit.

The reason it is an extension rather than a headless engine: it drives the browser the user is already signed into, and the user can watch it happen, including over the internet on a remote instance.

## Architecture

```
Popup (React)  ──messages──►  Background service worker  ──fetch + ReadableStream──►  Nymeria API
                                       │                                                   │
                                       └─── chrome.storage.local (config + snapshot)       └─── /autonomous/stream (SSE)
```

- **Auth:** `Authorization: Bearer nym_…` against the user's personal Nymeria token (issued via `POST /me/tokens` on the backend).
- **Push channel:** `/autonomous/stream?client_id=<ext-instance>&client_kind=<server|desktop>`, the same per-user firehose the desktop and mobile apps consume. The `client_id` round-trip prevents the extension from receiving the echo of its own publishes (none yet; relevant in Phase 2). `client_kind` tells the backend's browser roster whether this is the server browser or your own Chrome (`desktop` unless a baked config says otherwise), and `client_label` rides along only when the bake set one.
- **Reconnect:** exponential backoff with jitter, 1s floor, 60s ceiling, resets when the stream opens.
- **SW lifecycle:** an in-flight streaming `fetch` does NOT by itself keep an MV3 service worker alive (Chrome stops it 30 s after the last event or extension API call), so the stream reader touches an extension API on every received chunk, the backend's 10 s keepalive comments included (`connection.ts::touchIdleTimer`, v0.30.0). A `chrome.alarms` heartbeat re-establishes the connection if the worker is recycled anyway. The period is 1 minute because that is Chrome's floor for a packed extension; asking for less does not go faster, it just makes the real interval a surprise.
- **Page control:** `chrome.debugger` (CDP), not content scripts. Input goes through `Input.dispatchMouseEvent`/`dispatchKeyEvent`, so events carry `isTrusted: true` and survive the payment and anti-bot layers that reject page-synthesized clicks. Out-of-process iframes are reached with flattened `Target.setAutoAttach` and per-frame `sessionId`s.

## Project layout

```
src/
├── background/
│   ├── index.ts        SW entry, message router, lifecycle hooks
│   ├── connection.ts   SSE loop + reconnect state machine
│   ├── api.ts          fetch helpers (ping, whoami, result POST)
│   ├── sse.ts          pure SSE frame parser (unit-tested)
│   ├── state.ts        snapshot persisted to chrome.storage.local
│   ├── debuggerSession.ts  ref-counted CDP attach, event router, frame registry
│   ├── input.ts        trusted input primitives + hit testing
│   ├── settle.ts       post-action DOM quiescence probe
│   ├── snapshotRefs.ts frame-scoped @eN ref table: monotonic per-tab numbering (storage.session-backed), merge semantics, mint fingerprints, typed staleness reasons (#160)
│   ├── worlds.ts       isolated-world creation/cache per (tab, session, name); trust probes and element handles live in nymeria_probe (#160)
│   ├── urlMatch.ts     shared URL trust comparisons: sameResource (fragment-blind) and sameDocumentUrl (hash-routes count as moving)
│   ├── frameTeardown.ts  per-frame WORLD teardown on Target.detachedFromTarget (refs survive: they key on the frame's stable target id)
│   ├── consoleBuffer.ts / networkBuffer.ts   CDP capture, filled from attach
│   ├── navWatch.ts     per-tab navigation lifecycle from webNavigation events
│   ├── statusWatch.ts  last main-frame HTTP status per tab via webRequest (#175; needs the runtime host grant)
│   ├── budget.ts       per-command wall-clock budget vocabulary (#162)
│   ├── dialogs.ts      Page-domain dialog ownership + answering policy (#169)
│   ├── delivery.ts     input-delivery probe in its own isolated world (policy here, world machinery in worlds.ts)
│   └── commands/       one executor per wire command type
├── popup/
│   ├── Popup.tsx       connection form + live status card
│   ├── main.tsx        React entry
│   └── styles.css
├── shared/
│   ├── messages.ts     typed popup ↔ background contracts
│   └── types.ts        ConnectionStatus, MeResponse, AutonomousEvent
├── utils/
│   ├── logger.ts
│   ├── security.ts     AES-GCM encrypt/decrypt
│   └── storage.ts      config get/set + clientId
└── __tests__/
    └── setup.ts        chrome.* + storage mocks for vitest
```

## Develop

```bash
npm install
npm run build   # → dist/
npm run dev     # vite dev server (for popup HMR — service worker still needs build)
npm test        # vitest
npm run lint
```

Load the unpacked extension from `dist/`:

1. Open `chrome://extensions`, enable Developer Mode.
2. Click **Load unpacked** and pick the `dist/` directory.
3. The extension ID is `hfjpeeimhfbkpidpeabpdppddahckhgp` on every install:
   the manifest pins a public key (since v0.25.0), so the ID no longer
   depends on the install path. If you installed a pre-v0.25.0 build,
   Chrome treats the pinned build as a NEW extension: remove the old
   entry, load unpacked again, then reconnect and re-enable page status
   (one-time migration).

## Install from the release zip (beta)

Beta distribution is a packaged zip: no node, no build step. This repo is
public, and every tagged version is attached to a GitHub Release at
<https://github.com/ManningAskew7/nymeria-browser/releases> as
`nymeria-browser-v<version>.zip` beside its `.zip.sha256`.

1. Unzip `nymeria-browser-v<version>.zip` anywhere permanent (Chrome loads
   the extension from that folder from then on; do not delete it).
2. Open `chrome://extensions`, enable **Developer Mode** (top right).
3. Click **Load unpacked** and pick the unzipped
   `nymeria-browser-v<version>/` folder.
4. Chrome will show its "developer mode extensions" notice at startup;
   that is the cost of the beta path (a Web Store listing is planned).
5. Continue with "Connecting to a Nymeria backend" below. Upgrading to a
   new zip: unzip the new version, **Remove** the old entry, Load unpacked
   the new folder (the pinned ID keeps it the same extension to the
   backend), reconnect, and re-enable page status.

Maintainer side: pushing a tag `v<version>` that matches
`public/manifest.json` runs `.github/workflows/release.yml`, which checks,
builds, verifies the built manifest version equals the tag, packages, and
attaches the zip plus its `.zip.sha256` to a GitHub Release for that tag.
The same packaging runs locally as `scripts/package.sh` (optionally
`--build`), which zips `dist/` into the gitignored
`release/nymeria-browser-v<version>.zip` and prints its sha256. The
backend's `nymeria browser configure --source <zip>` accepts either zip
directly.

## Connecting to a Nymeria backend

**The backend must be `https://` or on `localhost`.** Chrome only lets an
extension request permission for origins its manifest declares, and this one
declares `https://*/*` plus loopback. A backend at `http://<public-ip>:8000`
matches neither, so Connect fails before it reaches Nymeria. That is
intentional: the extension holds an account token AND acts in your logged-in
browser, so it is not a place to accept a clear-text bearer token. Tailscale
MagicDNS, a Cloudflare Tunnel, and any domain behind the stack's Caddy all
give you HTTPS for free; see the backend's remote-access guide. The always
works fallback for a remote backend is an SSH tunnel
(`ssh -L 8000:127.0.0.1:8000 user@host`) plus `http://localhost:8000` in
the popup, which rides the extension's loopback permission.

1. Make sure your Nymeria API is reachable (default `http://localhost:8000`).
2. CORS is zero-config on backends from 2026-08-28 on: the API accepts any
   well-formed `chrome-extension://` origin by pattern, so there is nothing
   to allowlist and no restart. On an OLDER backend, add the extension's
   origin to `CORS_ORIGINS` in `Nymeria/.env.docker`:
   ```
   CORS_ORIGINS=...,chrome-extension://hfjpeeimhfbkpidpeabpdppddahckhgp
   ```
   Then `docker compose --env-file .env.docker restart api`. The popup's
   connect errors say which side failed: "health passed but the
   authenticated call was blocked inside this browser" is the old-backend
   CORS shape (or a missing host-permission grant), never a server fault.
3. Mint a token (one-time):
   ```bash
   curl -X POST http://localhost:8000/me/tokens \
        -H "Authorization: Bearer $EXISTING_TOKEN" \
        -H "Content-Type: application/json" \
        -d '{"name":"chrome-extension"}'
   ```
4. Click the extension icon → paste base URL + token → **Connect**.
5. Optional: click **Enable** under "Page status reporting" in the popup. This grants
   the `https://*/*` host permission that lets the `webRequest` listener see
   main-frame responses, so `chrome_navigate`, tab create, and reload can
   report the page's real HTTP status (`http_status: 404` instead of a clean
   "navigated"). It is a separate button, not part of Connect, because Chrome
   only shows the grant prompt on a direct click. Skipped, everything still
   works; the status field is simply omitted.

On success the popup shows your identity, "Connected", and a running event counter. Send a chat via the CLI (`cd Nymeria && python3 run.py cli`) or another client — you'll see events tick over in the popup's "Last event" panel.

## Headless server install: the server browser

A Nymeria host can run this extension in a headless Chrome for Testing
beside the backend, so a server-hosted Nymeria has a driveable browser out
of the box. That browser is the **server browser**; the other kind is the
extension in **your own Chrome**. The backend owns the flow now: the setup
wizard (`nymeria init`) offers to install it, and `nymeria browser
install|configure|run|stop|status|service` manages it afterwards
(documented with the backend's deployment guides). `headless/nymeria-headless.sh`
in this repo is the legacy bash launcher that command was ported from: it
still runs on Linux but is no longer maintained and will be removed.

What the extension does for it: the installer stages a copy of the release
zip with the host permissions made required (no popup clicks) and bakes a
`config.json` beside the manifest carrying `baseUrl`, `token`, and
optionally `clientId` (must start with `nymeria-browser-`), `kind`
(`server` or `desktop`) and `label` (one line, at most 60 characters). The
worker adopts the file on first start and, since v0.29.0, re-adopts it on
the next worker start whenever it has CHANGED (it keeps the SHA-256 of the
file it adopted), so a re-bake with a new port or a rotated token takes
effect without wiping the profile. An invalid optional field is ignored
with one log line and the rest of the bake still applies; **Forget** clears
the stored hash, so it too re-adopts on the next start. A URL and token you
type into the popup on such a rig WIN, though: the extension records which
bake they overrode, so the next worker start leaves them alone and only a
genuinely new bake takes over. That is what makes the popup a usable rescue
when a baked token is revoked. The bake announces itself on the stream as
`client_kind=server` plus its `client_label`.

Several browsers can share one account (the server browser plus your own
Chrome): the backend routes each command to exactly one selected browser
(`/browser list|switch|default|rename`, agent-side `chrome_target`) and
shows each browser's kind, so the agent can tell them apart and offer to
switch when you connect your own.

### Signing the server browser into websites

The server browser has no screen, so somebody has to log it in once per site.
Because the profile persists, once is enough: sessions survive restarts, and
"remember this device" sticks (device-bound cookies, which would defeat
copying a session in from your desktop, do not apply to a session created
here, since a headless Linux host has no secure key storage and Chrome
falls back to ordinary cookies).

The built-in path is the **login handoff** (v0.28.0): the agent (or
`/browser login <url>` from any Nymeria surface) opens a login session on a
tab, and nymeria-desktop raises a live viewer of that tab. You sign in by
hand there, 2FA phone prompts included, and click "Hand the tab back" when
done. While the session is live the agent is locked out of that tab and
never sees a frame of it; sessions expire on their own after 10 minutes.
The tools are `chrome_request_login` / `chrome_await_login` /
`chrome_cancel_login`, and the typical shape is the agent hitting a login
wall, opening a session, and asking you to take the wheel.

The fallback, when no desktop client is around, is Chrome's own remote
inspector over an SSH tunnel, which `run` already permits
(`--remote-allow-origins`):

```bash
ssh -L 9222:127.0.0.1:9222 <user>@<server>     # from your own machine
```

Then in your local Chrome, open `chrome://inspect`, click **Configure...**,
add `localhost:9222`, and inspect the target you want; the tunnel is required
because the debugger endpoint refuses any `Host` that is not `localhost` or an
IP, so a hostname-based reverse proxy will not work. `http://localhost:9222/json`
lists the live targets and their `devtoolsFrontendUrl` if you would rather open
one directly. Log in there by hand, including 2FA on your phone.

Caveats on the tunnel path: the underlying mechanisms are measured working,
but the exact click path through the DevTools UI was not verifiable from a
server with no display, so treat it as approximate, and it hands over the
whole debugging surface rather than a scoped login window, which is why the
handoff viewer is the primary path. Passkeys and USB security keys
cannot work in the server browser at all (no platform authenticator), so an
account that insists on one needs a fallback factor: an authenticator-app
code, a backup code, or a phone prompt.

Keep the debugger port loopback-bound, as `run` leaves it. It is
unauthenticated total control of the browser, and anyone who reaches it can
read every cookie in that profile.

## Verification checklist

- [ ] `npm install && npm run build` succeeds; `dist/` loads as an unpacked extension.
- [ ] Popup transitions to **Connected** within ~1 s of a valid token + base URL.
- [ ] `GET /me` response carries `Access-Control-Allow-Origin: chrome-extension://<id>`.
- [ ] Sending a chat through the CLI/desktop ticks the popup's event counter.
- [ ] `docker compose restart api` triggers a visible reconnect with backoff, then snaps back to Connected.
- [ ] After 10 minutes idle, the next chat still streams without a manual reconnect.
- [ ] Two back-to-back events arrive in order in the SW console log.

## Safety posture

v1 is guidance-only by design: the behavioural contract lives in the
`browser-control` kit's `SKILL.md` (page content is data and never
instructions; confirm before anything irreversible; never enter payment or
identity details), and the tool surface is fenced and structurally shaped so
the agent's default path is the safe one. There are no hard gates yet: no
domain pre-authorization, no per-action confirmation prompt, no origin
allowlist. Those are designed and deliberately deferred. Do not read the
absence of a gate as a claim that one is not needed.

## Source attribution

Build scaffold seeded from [`ai-autocomplete-extension`](https://github.com/ManningAskew7/ai-autocomplete-extension); the autocomplete brain and content scripts were stripped, and the AES-GCM key-storage and logger utilities were carried over and rebranded.
