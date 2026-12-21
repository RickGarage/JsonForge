# Changelog

All notable changes to this project are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioned with
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.0] - 2026-12-21

**TokenRouter integration, smart rate-limit management and intelligent
retry/agent reliability.** Every provider request now flows through one
central scheduling + retry layer shared by all conversations and agent
tasks. Crucially, retries always reuse the exact same configured provider,
model, API key and proxy - there is **no provider fallback, no automatic
model switching and no credential/proxy rotation**, anywhere.

### Added

* **TokenRouter preset**. First-class built-in provider for
  [tokenrouter.com](https://www.tokenrouter.com) (`https://api.tokenrouter.com/v1`,
  OpenAI-compatible chat completions, Bearer auth via the existing secure
  credential store - no key is ever hardcoded or exposed). The model field
  is free text with suggestions from the official catalog
  (tokenrouter.com/models); pricing is never invented - optional
  user/catalog $/1M fields drive cost estimates only. Streamed usage is
  requested via `stream_options.include_usage` when supported.
* **Per-model Agent compatibility test**. The basic connection test only
  proves the endpoint answers; the new compatibility test verifies - per
  configured model, through the same provider/proxy - basic chat,
  streaming, tool calling, multi-round tool continuation, usage reporting
  and cancellation, and records a capability profile on the provider
  (`compatible` / `partial` / `incompatible`). TokenRouter's internal
  per-model variation is handled by measurement, not assumption.
* **Central `RateLimitManager`**. One scheduler for all providers, chats,
  tool rounds and tests: per-account queues (duplicated provider entries
  for the same account share one budget via a non-secret credential
  fingerprint), per-priority ordering (agent task > tool continuation >
  user retry > connection test > background), a global concurrency cap,
  queue timeouts and cancellation. Adaptive concurrency (AIMD) starts
  conservative, grows on sustained success, shrinks on throttling, and
  honours `Retry-After` / `X-RateLimit-*` headers when present. Manual
  fixed-limit mode is available. No provider thresholds are hardcoded.
* **`RetryManager` + reliable streaming client**. Bounded automatic retries
  (default 3 total attempts) with exponential backoff + jitter and
  provider `Retry-After` (seconds or HTTP-date) honoured. Errors are
  classified: temporary 429 throttling and 408/425/5xx/network faults retry
  safely *only before anything streamed*; 402/billing/credit exhaustion
  (including quota errors disguised as 429) stops with a clear message;
  401/403/404/400/422 never blind-retry. Over-long provider waits are
  deferred to a manual Retry instead of sleeping. Partial streams and
  streamed tool calls are never replayed, so no tool can execute twice
  from a retry; completed tools and the one-Undo-per-task transaction
  grouping are preserved.
* **Provider health monitor + usage/budgets**. Observed-only metrics per
  account (status Healthy/Throttled/Unavailable, active/queued, effective
  limit, latencies, success/failure/429/retry counts, cooldown countdown,
  provider-reported remaining quota) with a clear-stats control. Usage is
  tracked per task/conversation/provider and per day, keeping
  provider-confirmed tokens separate from labelled local estimates, with
  retry overhead broken out. Optional per-task and daily token budgets
  warn at a configurable ratio and pause cleanly at the hard limit.
* **AI Reliability settings** (Settings → AI Reliability): scheduling
  mode/limits, retry attempts/delays/defer threshold, context compaction
  thresholds, max turns/tool calls per task, and budgets - conservative
  defaults, persisted locally, pushed to the Electron main process when
  running desktop. Reliability events feed the Notification Center
  (throttled/recovered/billing/auth/budget, rate-limited against spam) and
  a redacted "copy safe diagnostics" action (no keys, headers or prompts).
* **Agent optimisation**: deterministic context compaction (system
  instructions and recent work preserved, tool-call pairing intact),
  cached tool schemas and application capability digest (invalidated on
  registry change), bounded parallel execution of consecutive read-only
  tool calls with in-order reporting, per-task de-duplication of identical
  read-only calls, compacted tool results, and a configurable per-task
  tool-call budget.
* **Packaged smoke check** `electron-tokenrouter-reliability`: a
  TokenRouter-shaped local server throttles with 429 + `Retry-After`, then
  streams SSE with a usage chunk; the packaged app must recover through
  the same SOCKS5 proxy session with Bearer auth on both attempts.

### Changed

* Provider streams now emit reliability metadata (`meta` response headers,
  `usage` chunks, `retry-status` countdowns); the agent chat shows the
  retry countdown, failure category, provider/model, context-size estimate
  and safe-diagnostics copy on errors.
* Proxy behaviour is unchanged: retries reuse the exact same per-provider
  Electron session/proxy; a failed proxy still fails loudly, never
  silently direct.

### Migration

0.4.x configurations, credentials and proxies are preserved untouched.
Reliability settings are additive (new local key, conservative defaults);
existing providers gain optional capability/pricing fields only when you
run the compatibility test or enter pricing. TokenRouter model IDs remain
free text - pick any current ID from tokenrouter.com/models.

### Tests

269 tests (28 files), all deterministic/local - no live TokenRouter
account or paid key in CI: retry classification/backoff/deferral, header
parsing, scheduler isolation/priorities/AIMD/cooldowns/cancellation, the
reliable client (429 recovery, billing-vs-throttle, partial-stream and
tool-call no-replay, budget blocking, usage accounting), a throttled
Score-HUD agent task end-to-end (single mutation, single transaction,
identical destination on every attempt), TokenRouter wire protocol and
compatibility verdicts, health-panel UI, plus the existing proxy
transport suite.


## [0.4.0] - 2026-12-21

JsonForge is now **AI-first**: the app opens on an Agent Workspace where the
chat is the primary surface - with or without a project open. The agent gained
full, typed control of the application (project lifecycle, templates, presets,
bindings, textures, file import/export via native dialogs, world installs,
canvas control) on top of the existing element tools.

### Added

* **Agent Workspace startup screen**. On launch (fresh install, no project, or
  returning user) the user lands in the AI Workspace: "What are we building
  today?" hero, working chat with streaming, provider/model selector, proxy and
  connection indicators, conversation history with session switching, stop
  generation, collapsible execution timeline (real tool steps, no fake
  percentages), recent projects, shared-template project creation, the classic
  welcome screen one click away, and AI settings. Creating/opening a project
  switches to the editor automatically; the conversation stays docked beside
  the Canvas and project close returns to the workspace.
* **Full application control for the agent**. A unified capability registry
  (`get_app_capabilities`) discovered from the real app metadata (element
  schemas, templates, presets, textures, bindings, export formats, tool list),
  ~25 new typed tools: project create/open/save/save-as/rename/close/recent,
  JSON UI + `.jfproject` import through native file dialogs, exports to disk
  (JSON UI, `.jfproject`, `.mcaddon`, `.mcpack`), world listing and addon
  install, preset apply, binding create/modify/remove, texture
  import/assign/remove, canvas zoom/grid/selection/alignment, project
  validation, and controlled user notification. No shell/eval/unrestricted
  filesystem tools; destructive operations keep approval prompts, and one user
  task remains one Undo transaction.
* **Shared template registry**. `TemplateRegistry` is now the single source for
  the welcome screen and the agent (blank, server form, dialog, list,
  scoreboard sidebar, stats menu, HUD overlay). The agent can instantiate the
  real Scoreboard Sidebar/HUD templates, then inspect, edit, bind, validate and
  export them like any human-built project.
* **Application-aware agent**. The system prompt and a compact application
  digest are built from the live registries (templates, element types,
  tools), so vague requests are planned and executed autonomously with real
  tools instead of manual steps.
* **Per-provider proxy support** (direct/system/HTTP/HTTPS/SOCKS5, e.g.
  `socks5://127.0.0.1:20170`). Each provider gets an isolated Electron session
  in the main process; `setProxy()` is awaited before any request is issued
  (configuration failures reject loudly and no traffic is sent), changes are
  serialised per provider with pooled connections closed, and chat streaming,
  tool loops, connection tests and cancellation all run through that session.
  `session.fetch()` proxying is verified in the packaged-app smoke tests
  against a real local SOCKS5 server (streaming, tool calls, cancellation,
  config change, provider isolation, dead-proxy = zero direct requests).
  Chromium's SOCKS stack is unauthenticated, so authenticated SOCKS URLs are
  rejected with a clear message instead of being silently downgraded; HTTP/
  HTTPS proxy credentials are handled by a per-provider loopback auth
  bridge in the main process (Chromium cannot authenticate main-process
  `session.fetch()` requests - credentials in proxy rules are rejected
  and Electron's `login` event does not answer those challenges), with
  per-provider conflict detection (two providers sharing an endpoint with
  different credentials are refused rather than risking mixed-up secrets).
  Explicitly configured proxies also carry loopback targets
  (`<-loopback>` removes Chromium's implicit loopback bypass).
  Proxy passwords are encrypted with `safeStorage` like API keys and never
  shown unredacted. A failed proxy produces a clear error - never a silent
  direct fallback. The web build cannot route through a proxy (the browser
  controls networking) and explains this in settings while keeping the
  configuration.
* **Notification center**. In-app bell with unread badge, history with
  timestamps and categories, mark read/all-read/clear, and preferences
  (native notifications on/off, all vs important-only). Agent lifecycle events
  (started, progress milestones, approval needed, completed, failed, export
  and provider failures) notify without per-tool spam (rate-limited and
  de-duplicated). Electron shows real desktop notifications (Linux Mint/XFCE,
  Windows, macOS) via the main process; clicking one foregrounds JsonForge and
  opens the related conversation/task. The web build falls back to browser
  notifications or silently to the in-app center.
* Tests: 203 tests (up from 127) including generic injectable-transport
  SOCKS5 tests (a Node test double, clearly labelled as not the Electron
  stack), Electron session-pool unit tests with a mocked session, and
  packaged-app smoke checks that drive the real Chromium SOCKS5/HTTP-proxy
  path, plus the mandatory
  fresh-start Score HUD end-to-end scenario, capability/template registry
  checks, lifecycle/preset/canvas/file/world/notification coverage, and
  React workspace/notification-center UI tests. No paid credentials needed.

### Changed

* The classic welcome screen is integrated into the Agent Workspace instead of
  being the no-project landing page; `AgentPanel` is now a thin docked wrapper
  around the shared `AgentChat` component used by both surfaces.
* jsdom test environments are now selected per file (`@vitest-environment`),
  fixing the previously non-matching environment globs.

## [0.3.0] - 2026-12-21

### Added

* **AI Agent panel**. A dockable assistant (default layout right column, also
  under the **AI** menu) that edits the open project through 29 schema-validated
  tools backed by the existing services: project metadata, element tree,
  properties, anchors/size/offset, selections, textures, undo/redo, JSON UI
  rendering, `.jfproject` serialisation and addon builds. Each mutating call
  goes through `HistoryService`, so it is one undo step. No shell, JS eval or
  filesystem tools.
* **OpenAI-compatible streaming client** (SSE, tool-call deltas, cancellation)
  with per-provider settings (base URL, model, API key, active provider) and a
  **Test connection** action. No provider is hardcoded.
* **Credential bridge**. In Electron the API key is encrypted in the main
  process with `safeStorage` (`ai-providers.json` under `userData`); the
  renderer only sees `hasApiKey`. With no keychain (or in the web build) the
  key stays in memory for the session only and is never written to disk.
* Linux packaging polish: `executableName: jsonforge`, freedesktop `.desktop`
  entry with `StartupWMClass=JsonForge`, `.jfproject` MIME type
  `application/x-jsonforge-project` + file association, explicit deb depends
  (GTK 3 / NSS / X11 / secret-service, no GNOME or KDE requirement) and x64
  artifact names.
* Repository links and publish target now point to `RickGarage/JsonForge`.
* Vitest suite: 101 tests across node and jsdom environments covering SSE
  parsing, tool schema validation, controller mutations/undo, agent run loop
  and cancellation, credential bridge, main-process encrypted store and an
  end-to-end run against a real local OpenAI-compatible SSE server.

* **Per-task Undo/Redo grouping**. One user request to the AI agent is one
  stable run id and one composite history transaction: every tool call made
  while answering it (across all model iterations) is recorded into the same
  transaction, so one Undo reverts the whole task and one Redo restores it.
  Independent requests and manual edits stay separate undo steps.
* **Destructive approval policy**. The agent asks for confirmation before
  destructive tools (e.g. `delete_element`) run. The policy is configurable
  (`destructive` default, `all-mutations`, or `never` for explicit opt-out),
  persisted per user, and shown in the agent panel and AI settings with
  human-readable target summaries (element names instead of opaque ids).
* **Linux `safeStorage` backend detection**. The credential store now reports
  the actual OS keychain backend (`gnome_libsecret`, `kwallet*`, ...). When
  no secure backend is available (`basic_text` or unavailable), keys stay in
  memory for the session only and the UI says so.
* **Packaged-app smoke test** (`--smoke-test`). The packaged app can boot
  headless, verify the preload bridge, AI store and icons, and drive a full
  AI agent task against a mock OpenAI-compatible server - streamed tool
  calls over IPC, project mutations, and per-task undo/redo - printing a
  machine-readable `JF_SMOKE_RESULT` line. CI runs it under xvfb against
  both the AppImage and the DEB payload.
* Linux CI now builds real installers (DEB + AppImage) and verifies them:
  DEB control metadata, desktop entry, AppImage extraction, packaged-app
  smoke tests, and dependency resolution on Debian 12, Debian 13,
  Ubuntu 24.04 and Linux Mint 22.

### Fixed

* Debian dependency compatibility across the t64 transition. The DEB now
  depends on `libgtk-3-0t64 | libgtk-3-0`, `libatspi2.0-0t64 | libatspi2.0-0`
  and `libasound2t64 | libasound2`, so the package installs on both Debian
  bookworm (old names) and trixie (t64 names). No GNOME or KDE requirement.
* CI and release workflows run on Node 22 (the vitest 5 / jsdom 31 toolchain
  requires Node >= 22.22); `engines` in `package.json` now says so.
* GitHub Pages workflow: added the `actions/configure-pages` setup step so
  deployment uses the "GitHub Actions" build type once Pages is enabled in
  the repository settings.

## [0.2.1] - 2026-08-27

### Fixed

* Exported forms cover the whole screen. The vanilla `long_form` inherits a
  fixed 260x210 dialog and the screen kept instantiating it through its own
  factory, so a drawn layout measured its percentages against that box instead
  of the display and came out a fraction of its intended size. The pack now
  ships a full-screen screen content of its own.
* Preset textures are stored as 8-bit RGBA. Forty-four of them were RGB or
  palette PNGs, which Bedrock's UI loader rejects - they were drawn as the
  missing-texture pattern.
* Labels are drawn where the canvas puts them. JSON UI draws label text from
  the top of the control while the editor centres it in the drawn box, so
  every label sat high in game.
* A button with an icon drops its caption, and the icon covers the button edge
  to edge instead of leaving the background showing as a border.

### Added

* Form buttons are filled by the script. Buttons drawn under one parent are
  read as a table and exported as a single grid over the `form_buttons`
  collection, so `form.button(...)` decides how many there are - draw a 2x2 and
  send three, and the fourth place is never built.
* Labels can be wired to `form_title`. The generated script sends a display
  title after the routing flag and the label subtracts the flag back out.
* Exported forms get a close button in the top right corner of the drawn body.
* **Install to World**. The desktop app lists the Minecraft worlds on this
  machine and writes the built pack straight into one of them, replacing the
  pack folder and updating the world's pack lists - no file to import by hand.

## [0.2.0] - 2026-08-26

### Added

* Minecraft addon export (`File > Export Addon`). Builds a `.mcaddon` or
  `.mcpack` containing the JSON UI, the textures with their nine-slice
  sidecars, the manifests with stable UUIDs, and - for form screens - a
  behavior pack script. Three targets: a form routed through
  `server_form.json`, a HUD overlay appended to `hud_screen.json` through
  `modifications`, or a restyled vanilla sidebar in `scoreboards.json` that
  keeps the engine bindings so real names and scores keep flowing.
* Scoreboard-aware labels. A label can read `objective_title`, `player_name`
  or `player_score` at a given row index, so a design can put row 0 and row 1
  anywhere instead of stacking them in a list.
* Form button actions: message, command, open another screen, or a scoreboard
  operation (add / remove / set / reset). Button text supports a
  `{score:objective}` placeholder filled in when the form opens.
* Bundled asset library: five ore-UI preset texture styles with their
  nine-slice data, plus the Minecraft fonts. A new texture picker with search,
  grouping and PNG (+ nine-slice JSON) upload.
* Canvas rendering that matches the game: textures are drawn through the same
  nine-slice algorithm at the game's scale, with the sidecar `base_size`
  honoured, and labels use the Minecraft fonts.
* Alignment tools (left / centre / right, top / middle / bottom), arrow-key
  nudging, and a "Scale with children" action that resizes a subtree
  proportionally in one undo step.
* Scoreboard Sidebar and Stats Menu project templates.
* Getting started guide in `docs/usage.md`.

### Changed

* The canvas works in JSON UI units and draws them scaled (Settings > Canvas
  Scale, default 3), so an element covers the same share of the screen as it
  does in game. Project templates were rescaled to a 384x216 screen.
* Dragging is driven by pointer capture and coalesced per frame, and the
  gesture is painted straight onto the DOM, committing one history entry at
  the end. The JSON preview is debounced.
* The History panel was removed; Undo / Redo moved to the canvas toolbar.
* Welcome screen redesign - hero with quick actions, template gallery,
  recent projects, and a reworked sidebar.
* Dependencies upgraded to React 19, Vite 8, Electron 42, TypeScript 6,
  zustand 5, immer 11, lucide 1.x, monaco 0.55 and react-mosaic-component 7.

### Fixed

* Textures were missing from exported packs: the exporter fetched `blob:`
  URLs, which the page's `connect-src` policy blocked. Bytes now come
  straight from storage.
* Exported JSON UI carried values the game rejects (`color` as hex, `tiled`
  as a word, zero `uv_size`), which made controls silently disappear.
* Wheel zoom never worked - the listener was attached before the canvas
  existed - and Firefox line-based wheel deltas are now normalised.
* Saving in Firefox failed because there is no File System Access API; text
  exports fall back to a download like the binary ones already did.
* Drags could stick when the pointer was released outside the window.
* Resize and move results were discarded by the next render.
* Zoomed canvas is centred correctly, and `layer` is honoured in the preview.

## [0.1.1] - 2026-05-26

### Added

* Hierarchy clipboard: copy / cut / paste (`Ctrl+C` / `Ctrl+X` / `Ctrl+V`) with
  fresh ids assigned to pasted subtrees, plus a right-click context menu in the
  Hierarchy panel exposing Copy / Cut / Paste / Duplicate / Delete.
* Sibling reordering in the Hierarchy panel: dragging a row now exposes three
  drop zones (before / into / after) with visual indicators, so children can
  be reordered inside the same parent in addition to reparenting.
* Default and vanilla `server_form` template. New projects default to that template.
* Discord Rich Presence integration via `electron-rpc` running in the main
  process (`DiscordRpcManager`). Client id and defaults live in
  `electron/discordConfig.ts`. Renderer pushes activity (`Editing <name>` /
  element count / namespace / project creation timestamp) on project changes
  and switches to an Idle presence when no project is open.
* Auto-updater via `electron-updater` (`AutoUpdaterManager`). On startup the
  packaged app checks the configured GitHub release feed
  (`RickGarage/JsonForge`), shows an confirmation dialog when a newer
  version is available, downloads with a taskbar progress bar, then prompts
  for an immediate restart-and-install.
* Local ambient type declarations for `discord-rpc` and `electron-updater`
  so `tsc --noEmit` passes before the runtime packages are installed.

### Changed

* Drag and resize on the canvas no longer push one history entry per pixel.
  `SelectionOverlay` mutates the node live during the gesture (throttled by
  `requestAnimationFrame`) and commits a single `Move` / `Resize` undo entry
  on mouseup, removing the per-pixel CPU load and the per-pixel undo grain.
* `projectStore` gains `setPropertyLive`, `commitProperty`, and
  `commitPropertyBatch` for history-aware live editing, plus
  `moveNode(elementId, newParentId, index)` which collapses the same-parent
  reorder and cross-parent reparent paths into a single action.
* `ProjectService.createNew(name, namespace, template?)` accepts a template
  id; existing call sites default to `server_form`.
* `discord-rpc` and `electron-updater` are marked external in the Electron
  Vite build so the main process resolves them from `node_modules` at
  runtime.
* Updated electron-builder `publish` block to point at the
  `RickGarage/JsonForge` GitHub repository.

## [0.1.0] - 2026-05-25

### Added

* Initial release: editor with 10 element types
  (panel, stack_panel, collection_panel, scrolling_panel, image, label,
  button, input_panel, toggle, custom), per-element property schema,
  bindings, undo/redo, JSON UI import/export, presets, Electron + web build.

[Unreleased]: https://github.com/RickGarage/JsonForge/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/RickGarage/JsonForge/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/RickGarage/JsonForge/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/RickGarage/JsonForge/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/RickGarage/JsonForge/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/RickGarage/JsonForge/releases/tag/v0.1.0
