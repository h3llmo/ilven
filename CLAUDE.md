# Ilven — Project Context

> Context for AI coding agents working on this repository.
> **[TBC]** = assumption to confirm. **[OPEN]** = not decided yet; ask before implementing.

## 1. Summary

Ilven is a self-hosted, Docker Compose–based platform that lets any containerized app be
driven by a **scoped AI assistant (Ilven-AI)**. Each user gets one **Ilven-Connex** per app,
whose scope (allowed actions and rules) comes from a **preset** managed in Nevli and selected
from the user's profile. An embeddable widget (**Ilven-UI-Plugin**) gives end users a prompt
instead of forms.

**The platform is app-agnostic and reusable.** It generalizes the AI-assistant layer previously
rebuilt inside each individual app.

**Ilven's perimeter is AI assistance only.** An app's business (its features, data, and the
third-party services it uses, such as OpenAI) stays inside the app. An app integrates Ilven
when it wants to offer an AI assistant to its users; that integration is where the platform enters.

**Locke** (an AI photo editor) is the first app integrated with the platform and the MVP.
Locke is an *integration*: the platform must never depend on Locke. Removing Locke leaves a
fully working, generic platform.

**BYOK:** the AI provider keys that power Ilven-AI are supplied by the operator. None are bundled.

## 2. Core principles (invariants — never violate)

1. **Self-contained.** Everything runs in Docker Compose. Persistent state lives only in
   Docker-managed volumes and Postgres.
2. **Zero host permissions required.** `docker compose up` must work with only the right to
   start Docker: no bind mounts to host directories, no `docker.sock` required.
   `docker.sock` and host volume directories are **optional** extras granted by the host
   administrator. Without `docker.sock`, everything works except container orchestration by Nevli.
3. **No manual steps.** Users never run commands. No scripts on the host: migrations,
   seeding and initialization run inside containers (entrypoints / init containers).
4. **AI is optional.** Every app MUST remain fully usable through its own UI and API when
   Ilven-AI is disabled or no AI provider key is configured.
5. **Ilven stays out of app business.** The platform never stores or uses an app's third-party
   credentials and never calls an app's third-party services. Apps handle those themselves.
6. **Only Ilven-AI uses connexes.** Apps, their front-ends/back-ends and their outbound calls
   communicate the conventional way (REST clients, client APIs). That code is predictable and
   needs no restriction. Connexes exist solely to constrain Ilven-AI.
7. **Ilven-AI acts only through a connex, only within its preset.** Ilven-AI never calls an app
   directly. Out-of-scope requests are refused with an explanation.
   Example: if "remove retention labels" is not an allowed action in the user's DMS preset,
   Ilven-AI refuses, even if the DMS supports it.
8. **Safe by default.** A new connex starts with an empty preset: Ilven-AI can do nothing until
   tools are explicitly allowed.
9. **Security first**, even though there is no business model yet.

## 3. Glossary

| Term | Definition |
|---|---|
| **App** | Any container in the compose stack that is not part of Ilven itself (Postgres, Nginx, MinIO, Locke…). Provides the actual value. |
| **Ilven-App** | An app integrated with Ilven: uses the shared SSO, exposes an MCP server for Ilven-AI, optionally embeds the UI-Plugin. |
| **Landing zone** | One Ilven deployment (one compose stack / one domain). A user can use every Ilven-App in their landing zone. [TBC] |
| **Nevli** | Control plane. Own Postgres. Manages users, profiles, plans, API keys, presets, connexes, operator AI keys, and containers (via optional `docker.sock`). |
| **Nevli-Web** | Admin UI for Nevli, using a privileged admin access. Embeds an assistant that operates Nevli through a connex to Nevli's MCP. |
| **Nevli-DMS** | Very light document management service in its own container. API for the essential operations on binaries (upload, download, list, delete, basic metadata), with per-user permissions enforced at the API level, not the filesystem. Data on a Docker volume. MinIO is an optional heavier alternative. |
| **Ilven-Account** | Login and account settings. Dev: Keycloak. Prod: Cloudflare Access. Users are keyed by the IdP `sub` claim. Holds the user's opt-in choices for sharing **age** and **gender** with Ilven. |
| **Ilven-User** | Ilven's user record in Nevli, linked to an IdP `sub`, with a **user profile**. |
| **User profile** | What Nevli knows about a user for preset selection: **age** and **gender**, each only if the user opted in to share it, plus Ilven data such as their plan. Nothing else. |
| **Ilven-Plan** | The user's plan. MVP: a single free plan whose only effect is issuing the user's **Ilven API key**. |
| **Ilven API key** | Per-user key issued by Nevli. The only Ilven credential: used by connexes to call Ilven-Apps on the user's behalf. Identity tokens are never used as API keys. |
| **Preset** | A named scope for one Ilven-App: a subset of the app's MCP tools (allowed actions) plus rules for Ilven-AI. Managed in Nevli. Each app has a **default preset** and may have others. |
| **Default preset** | The preset used when the user shares no profile data or no assignment criterion matches. Created empty for every app. |
| **Preset assignment** | Ordered criteria on profile attributes (age, gender) mapping users to presets. The first matching criterion by priority wins; no match → default preset. |
| **Ilven-Connex** | Binding of one user × one Ilven-App. Carries the user's Ilven API key and the preset resolved for that user. |
| **Ilven-AI** | The orchestrating agent (LLM + tool loop). Acts for the system by default, and for users only through their connexes. |
| **Ilven-UI-Plugin** | Embeddable widget: a "magic" button (Ilven logo [TBC]) that opens a prompt panel. Sends the prompt **plus page context** to Ilven-AI. |
| **Pilot** | Spike app: generate images from a prompt via OpenAI, store them in Nevli-DMS. |
| **Locke** | First app integrated with the platform; MVP for end users. |

## 4. Components

### 4.1 Nevli (control plane)
- REST API (OpenAPI) and MCP server exposing admin actions (users, profiles, plans, API keys,
  presets, connexes, containers). **During development, Nevli's REST API and MCP tools must be kept in sync.**
- **Preset management:**
  - discovers each Ilven-App's available tools by listing them from the app's MCP server;
  - creates an **empty default preset** for every registered Ilven-App;
  - stores presets (allowed tools + rules) and the prioritized assignment criteria;
  - resolves the preset of each connex from the user's profile (first match by priority, else default).
- **Target design (after spike):** apps provide their own presets by calling a Nevli API at registration.
- Holds operator AI provider keys (Anthropic, OpenAI, Gemini…). If at least one is configured,
  Ilven-AI is enabled across the landing zone.
- If `docker.sock` is granted, talks to Docker through a socket proxy restricted to the
  containers of the Ilven compose project.

### 4.2 Ilven-Connex (per user × Ilven-App)
- **Target:** the Ilven-App's MCP server.
- **Credential:** the user's Ilven API key (automatic).
- **Scope:** the preset resolved for this user and app (allowed tools + rules).
- Created automatically when the user gets their API key, or when a new Ilven-App is registered.
- Re-resolved when the user's shared profile data, the presets, or the assignment criteria change.

### 4.3 Ilven-AI (core)
- Builds every session from the user's connex: the model only receives the preset's allowed tools and rules.
- **Scope is enforced in the Ilven-AI core code**, not just in the model's instructions:
  tools outside the preset are never given to the model, and every tool call is validated
  against the preset before execution.
- Acts knowing the credential belongs to the user: actions are performed *as that user* and can
  have real consequences for them (their data, and any costs the app incurs on their behalf).
- **No interface friction, but confirmation:** Ilven-AI applies sensible defaults instead of making
  the user fill in options. For destructive or irreversible actions (delete, overwrite, restart,
  retention changes) it asks for confirmation in the conversation itself, without forms or dialogs.

### 4.4 Ilven-UI-Plugin
- Default UI: a magic icon button that opens a prompt assistant.
- Not a plain relay: it captures **page context** (current view, selected item IDs, visible state)
  according to an integration config written by a developer or produced by an agentic analysis of the app.
- The plugin never calls the app's backend itself on behalf of the AI. Its requests go to Ilven-AI,
  which acts through the connex.
- Apps MUST work without the plugin. Embedding an assistant in an app without the plugin is discouraged.

### 4.5 Ilven-Account
- Handles login (Keycloak in dev, Cloudflare Access in prod) and account settings.
- Offers two independent opt-in options: **share my age with Ilven** and **share my gender with Ilven**.
  Both off by default [TBC].
- Only shared attributes flow to Nevli. Turning an option off removes the attribute from Nevli
  and the user falls back to presets that don't depend on it (default preset if nothing matches).

### 4.6 Infrastructure apps
- **Postgres:** all persistence. Each service may have its own Postgres instance.
- **Keycloak (dev):** minimal OIDC/OAuth2. Social login optional.
- **Cloudflare Access (prod):** protects access to Locke and other public apps.

## 5. Key flows

### 5.1 Login and registration
1. User opens an Ilven-App and is redirected to the IdP.
2. The app reads `sub` from the login.
3. If no Ilven-User exists for this `sub`, the app starts the registration flow on Ilven-Account
   (create the user, choose whether to share age and/or gender, choose a plan).
4. Shared attributes (if any) flow to Nevli.
5. On plan selection, Nevli issues the user's Ilven API key, resolves presets from the profile,
   and creates connexes for all Ilven-Apps.

### 5.2 Preset resolution
For each connex: evaluate the app's assignment criteria in priority order against the user's
shared attributes. First match wins. No match, or nothing shared → default preset.

### 5.3 Conventional (non-AI) calls
Front-ends, back-ends and services call each other directly with their usual clients and credentials,
including calls to third-party services (e.g. Pilot → OpenAI with the key the user stored in Pilot).
No connex involved.

### 5.4 AI action through the plugin
1. User types a request in the plugin. The plugin attaches page context and sends it to Ilven-AI.
2. Ilven-AI loads the user's connex for this app and gives the model only its preset's tools and rules.
3. Ilven-AI calls the tools on the app's MCP server through the connex, with the user's Ilven API key.
4. The app executes (using its own third-party services if needed) and results flow back to the plugin.
5. Out-of-scope request → refused with an explanation. Destructive action → confirmed in the chat first.

Example: "enhance this image and blur the background" → Ilven-AI picks sensible settings and proceeds immediately.

### 5.5 Admin through Nevli-Web
Example: "restart the Locke front-end" → Nevli-Web assistant → Ilven-AI → Nevli connex →
Nevli MCP `restart_service` → Docker (through the socket proxy).

## 6. Security and privacy

- **Login vs. API keys:** SSO login identifies the user (`sub`). The Ilven API key is the only
  credential used by connexes. Identity tokens are never used as API keys.
- **API keys** are issued by Nevli, scoped to the user, revocable, and stored hashed.
- **Operator AI keys** are encrypted at rest, never sent to the browser, never logged, and never
  placed in the LLM context.
- **App-owned secrets** (e.g. a user's OpenAI key in Pilot) are the app's responsibility and must
  also be encrypted at rest. Ilven never sees them.
- **Scope enforcement** happens in the Ilven-AI core (see 4.3). Apps still check that the API key's
  user is authorized for the requested resource (defense in depth).
- **Profile data:** only age and gender, each strictly opt-in, revocable at any time from Ilven-Account.
  Never sent to the LLM unless a preset rule requires it [TBC]. Store age as the minimum needed
  for criteria (e.g. an age bracket or a birth year) rather than a full birth date [TBC].
- **Prompt injection:** content from apps, files, images or web pages is data, not instructions.
  Ilven-AI takes rules only from the system and the preset.
- **`docker.sock`** (optional) is root-equivalent: access only through a socket proxy with an endpoint
  allowlist and compose-project label filtering.

## 7. Credentials overview

| Credential | Owner | Stored in | Used for |
|---|---|---|---|
| Operator AI key(s): Anthropic / OpenAI / Gemini | Operator | Nevli (encrypted) | Running Ilven-AI itself |
| Ilven API key | User (issued by Nevli) | Nevli (hashed) | Connexes to Ilven-Apps |
| App's third-party credentials (e.g. user's OpenAI key in Pilot) | User / app | The app (encrypted) | The app's own business. Outside Ilven. |
| App secret + user's live login (AI service for apps) | App / user | Nevli (hashed app secret) | An allowed integration's backend asking Ilven-AI for an analysis (no tools); provider keys stay in Nevli/Ilven-AI |
| Delegated key (one per user × app) | User, held by the app | Nevli (hashed); the app (encrypted) | An app acting for the user while they're away (e.g. Locke workflows), only at the services in its audience |

## 8. Environments

| | Dev | Prod / MVP |
|---|---|---|
| Login | Keycloak | Cloudflare Access |
| Storage | Nevli-DMS; Garage (S3) for app objects | same |

`sub` values differ between IdPs, so user records do not carry over between environments. This is expected.

## 9. Roadmap

### Phase 0 — Spike (Pilot)
Goal: prove the full chain end to end.
- User logs in (Keycloak), registers, optionally shares age and/or gender, receives an Ilven API key.
- Nevli creates the Pilot connex with the empty default preset.
- **Presets are managed by hand in Nevli-Web**, per connex: the admin adds Pilot's tools and rules.
  (Apps providing presets through a Nevli API comes later.)
- User stores their own OpenAI API key in Pilot (Pilot's business, encrypted in Pilot's database).
- User asks the assistant to generate images. Ilven-AI calls Pilot's MCP through the connex,
  constrained by the preset. Pilot calls OpenAI with the user's key.
- Results are stored in Nevli-DMS. The user can browse previous results, including by asking the assistant.

**Done when:** a fresh `docker compose up` (no host permissions beyond starting Docker) gives, with no manual steps:
1. login → register → connex with empty default preset → Ilven-AI refuses everything;
2. admin allows tools in Nevli-Web → prompt → image in DMS works;
3. an action outside the preset is refused.

### Phase 1a — MVP admin
- Nevli-Web: manage users, profiles, plans, API keys, presets, prioritized assignment criteria,
  connexes and containers, both through the UI and through its assistant.
- Nevli API for apps to register their own presets.

### Phase 1b — MVP end user (Locke, light version)
- Sessions; chat mode (simple questions, "generate a picture").
- Editing workflow: crop, enhance, background blur, beautify, erase.
- Generation: style presets with preview, speed vs. quality, number of results.
  (Locke's *style* presets are a Locke feature, unrelated to Ilven connex presets.)
- Face-swap with user-provided characters. **Requirements:** consent from the person whose face is used;
  label outputs as AI-generated (EU AI Act transparency).
- Locke embeds the UI-Plugin, exposes an MCP server for Ilven-AI, and registers its presets with Nevli.
  Users access it through their Locke connex.

## 10. Tech stack
Decided 2026-11-06.
- **Backend (all services):** TypeScript on Node.js. REST with an OpenAPI spec.
- **MCP:** official `@modelcontextprotocol/sdk` (TypeScript).
- **LLM client:** multi-provider (Anthropic, OpenAI, Gemini) behind one interface, for BYOK. [TBC: library choice]
- **Front-end:** React + Vite for Nevli-Web and Ilven-Account.
- **UI-Plugin:** framework-free Web Component (custom element, Shadow DOM), embeddable with one script tag.
- **Persistence:** Postgres, **one instance per service**, each with its own Docker volume.
- **Test tooling:** `node:test` + `tsx` (unit), containerised e2e suite (compose profile `test`).

## 11. Repository layout
Monorepo. Platform and integrations are strictly separated.
```
.env.example          # every deployment setting with its default. The real .env is untracked (per deployment, no secrets)
compose.yaml          # platform only; `include:`s integrations
compose.override.yaml # dev overlay, auto-loaded when COMPOSE_FILE is unset: Keycloak (+ realm import), e2e service (profile "test")
compose.docker.yaml   # OPTIONAL overlay: docker socket proxy for Nevli container management
Dockerfile            # platform images: shared build stage (typecheck + unit tests + build), one target per service
platform/
  gateway/            # Caddy: single origin, routes, static front-ends, /ilven-config.json
  keycloak/           # dev IdP image + realm "ilven" (users admin/admin, alice/alice)
  nevli/              # control plane: public API :3000, internal API + MCP :3001
  ilven-ai/           # assistant core (Vercel AI SDK), /ai/api
  nevli-dms/          # document store, /dms/api
  storage/            # Garage (S3-compatible object storage) config; per-app buckets provisioned by Nevli
  nevli-web/          # admin UI (React), /admin/
  ilven-account/      # registration + account settings (React), /account/
  ui-plugin/          # <ilven-assistant> Web Component, /plugin/ilven-plugin.js
packages/
  common/             # server lib: config, secrets, auth (OIDC / Cloudflare / API keys), crypto, db, MCP mount
  web-auth/           # browser lib: OIDC login (oidc-client-ts), authenticated fetch
integrations/
  pilot/              # spike app, own compose.yaml + Dockerfile
  locke-vault/        # encrypted per-user staging area + read-only data sources, viewer at /apps/locke-vault/
  homework-cleaner/   # handwriting removal from photographed worksheets (Node service + Python engine), /apps/homework-cleaner/
tests/e2e/            # end-to-end suite against the running stack
```
- Platform code never imports from `integrations/`. Removing an integration = removing its folder and its `include:` line.
- Run: `docker compose up -d` → http://localhost:8080 (works with no `.env`: compose files hold every default;
  a deployment's own settings, e.g. domain or the docker.sock overlay, go in its untracked `.env`). Tests: `docker compose --profile test run --rm e2e`.
- Unit tests: `node:test` via `tsx` (run inside the image build). Nevli's admin REST routes and MCP tools are both
  generated from `platform/nevli/src/ops.ts`; change operations there only.
- Gateway convention: `/apps/<name>/*` → container alias `app-<name>:8080` (apps opt in by declaring the alias).
- Secrets are generated on first start by init containers into Docker volumes; each service mounts only its
  subdirectories (`volume.subpath`). Postgres: one instance per service, each on an `internal` network.

## 12. Current status
2026-11-06: Phase 0 implemented. A fresh `docker compose up` (no host permissions, no manual steps) passes the
e2e suite: gateway, auth rejection, criterion 1 (register → empty default preset → deterministic refusal),
provider keys never returned, MCP tool discovery, REST/MCP parity, DMS per-user isolation, Pilot usable without
AI, preset resolution from shared profile data. Unit tests cover scope enforcement with the real AI SDK loop
(out-of-preset calls never executed) and destructive-action confirmation.
- Criteria 2 and 3 verified manually with a real LLM and OpenAI (generate, list, confirmed delete in Pilot).
- Not yet verified in e2e: criteria 2 and 3 against a real LLM and OpenAI (e2e test exists, runs when
  `E2E_ANTHROPIC_API_KEY` / `E2E_OPENAI_API_KEY` are set); UIs not clicked through in a browser;
  Cloudflare Access mode untested.
- `compose.docker.yaml` verified 2026-11-06 (enabled in this deployment): `wollomatic/socket-proxy` with a path allowlist
  (list containers, restart a container by id; only nevli may connect); create/exec/images/inspect return 403.
  Nevli `list_services` / `restart_service` work through it. The proxy runs as uid 0 with all capabilities dropped,
  read-only, so it can open the root-owned socket whatever the host's docker gid.
- No rate limiting yet; conversations are stateless (the plugin sends the history each turn).

### Public exposure (2026-11-06)
Hosts `ilven-{auth,account,admin,pilot}.home-warlock.com` route through the existing `home-warlock` Cloudflare tunnel
to the gateway (`192.168.1.14:8080`), with no Cloudflare Access policy: Keycloak is the gate. Keycloak runs in `start`
mode with a fixed issuer host (`ILVEN_AUTH_URL`). The `keycloak-config` job enforces on every start: brute-force
protection, open self-registration, redirect URIs for `ILVEN_PUBLIC_HOSTS`, and replacement of the seeded dev
passwords. The gateway waits for that job before serving. The admin console and master realm are blocked on public hosts.

### Locke-Vault (2026-11-07)
Integration `integrations/locke-vault/`: middleware between Locke (and other apps) and Nevli-DMS for Locke workflows.
- **Items** are staged files with versions (v1 original; each app transformation adds a version with app, operation,
  parent). Locke calls the vault REST API with the user's own credential (conventional calls, no connex).
  Push to DMS saves a chosen version (default latest); the item stays staged until trashed.
- **Quota** 256 MiB per user (`VAULT_QUOTA_BYTES`), counting every version, enforced under a per-user lock.
- **Encryption:** per-user data keys sealed by the vault master key (operator could technically decrypt; chosen over
  strict client-side E2E so Locke can transform images server-side). Blobs and all recognisable metadata (titles,
  origins, operations) are AES-256-GCM encrypted and bound (AAD) to user/item/version. Postgres holds ids, sizes,
  types and timestamps only. Content pushed to DMS leaves the vault's encryption (DMS stores plaintext).
- **Data sources:** read-only contract `ilven-vault-source/1` (`GET {base}`, `POST {base}/query`,
  `GET {base}/items/{ref}/content`), called with the user's credential. Built in: `dms`. Configured: `VAULT_SOURCES`
  (default: Pilot, standing in for Locke's generated images). Sources report a per-user status
  (`ready` / `needs_setup` / `not_allowed`) and an `experimental` flag. Optional capabilities (2026-11-08):
  **collections** (a source lists the user's collections, e.g. DMS per app, later Locke per scheduled job, and queries
  filter on one: one source, many collections, so the vault's source list stays fixed) and **addedAfter** ("new since",
  oldest first, items carry `addedAt`) for automated workflows. iCloud can't know when a photo entered an album, so it
  doesn't offer addedAfter: workflows list it and remember processed refs.
- **Versions are linear** (decided 2026-11-08, no alternatives): a workflow chains its steps (face swap, enhance,
  upscale, background blur; any order since 2026-11-10), one version each. If the user doesn't like a step, they roll back: the latest version is deleted by its number (viewer
  "Undo last step"; API `DELETE items/:id/versions/:n`), so a version added meanwhile is never the one removed.
- **iCloud Photos (EXPERIMENTAL, 2026-11-07):** sidecar `locke-vault-icloud` (Python, `pyicloud` timlaing fork) reads only
  the albums each user ticks (2026-11-09: several albums plus the smart albums Favorites and Hidden, each a collection
  `a:<name>` / `favorites` / `hidden`; refs carry their collection, so nothing outside the ticked albums can be read;
  `allCollections: false` in the source info: a query without a collection reads the first ticked album). Album listings
  are one pass per album, cached 2 minutes for paging; workflows list whole albums every 5 minutes and remember refs. Off for everyone: users request access in the vault settings, a vault admin
  (Ilven admin) approves/revokes. Each user connects their own Apple ID (password used once, never stored; 2FA in the
  UI); the trusted Apple session is AES-GCM encrypted on the sidecar's volume, keyed by an opaque HMAC of the user's
  `sub`. Apple credentials only via the interactive UI (never API keys/connexes). The sidecar sits on a private network
  with the vault only (+ its own egress network) and requires a shared token. Photos are converted to JPEG
  (orientation applied, metadata stripped). Uses Apple's private web API: may break, conflicts with Apple's terms,
  fails with Advanced Data Protection — only for trusted users. Manual staging only for now.
- **Next (decided):** automatic import from the album, Locke auto-enhancement, then auto-save to DMS and trash after N
  days to keep the vault a staging area. A proper photo-sync app (Immich/Dropbox-like) replaces iCloud later.
- Accepted types are detected from bytes (PNG, JPEG, GIF, WebP, HEIC, AVIF, PDF), 25 MB per file.
- **Previews (2026-11-10):** content routes take `?size=thumb|display` (WebP, ~480 / 2048 px, oriented, no metadata,
  never larger than the original); no size = the original (downloads, pushes, apps that process it). Each version's
  previews are stored next to it, encrypted with the user's key (AAD bound to user/item/version/size), counted in the
  quota; versions from before are previewed on first view. Source items: the `size` hint is passed to the source
  (iCloud answers with Apple's own small copies, no original downloaded or converted), the vault scales whatever comes
  back and keeps it in memory for 15 minutes (per user, bounded, dropped on iCloud disconnect or revoke).
- MCP tools for Ilven-AI (empty default preset): list_staged, get_staged, list_sources, search_source,
  stage_from_source, save_to_documents, send_to_safe, trash_staged and trash_version (destructive).
- **The safe (2026-12-20, user's request):** partner storage (Vraicrypt, runs outside Ilven) with a higher level of
  security. **Send-only**: the vault can't read files back or know which volume they land in. Each user connects their
  own safe service (vraicrypt.json: address, token, receipt key; vraicrypt-ca.crt) in the vault's Settings; checked
  against the safe (`GET /receipts`) before it's kept, sealed with the user's key (`user_settings` "safe"). The server
  allows only the addresses in `VAULT_SAFE_URLS` (empty: not offered), so a user can't point the vault at anything else;
  TLS trusts only the safe's CA. "Send to the safe" (item details, REST `POST items/:id/safe`, MCP `send_to_safe`) PUTs
  one version with its SHA-256; table `safe_sends` keeps the receipt (HMAC-SHA256 of the SHA-256 under the receipt key,
  meaningless without it), size and dates, SHA-256 and name sealed. Receipts are checked every 5 minutes while files
  wait (and on demand); a version counts as stored once its receipt is listed (the safe's volume was opened). Optional
  per send (ticked by default in the viewer; REST/MCP default off): trash the item from the vault once stored. Reconnecting to another service recomputes waiting receipts.
  From containers, the safe on this host sees the vault as the gateway of its own Docker network (here 172.19.0.1),
  which is the address to allow in the safe's service. e2e never contacts the real safe (lockout after failed tokens).
- Public host `locke-vault.<domain>`: integrated systems keep their own name (`ILVEN_APP_HOSTS`; the gateway maps
  `<app>.<domain>` to `/apps/<app>/`), platform hosts use `ilven-<name>` (`ILVEN_PUBLIC_HOSTS`).
- Known gaps: no expiry of staged items; account deletion doesn't purge vault or DMS data yet.

### Object storage (2026-11-08)
Platform service `garage` (dxflrs/garage v2.1.0, single node, volumes garage-meta/garage-data, S3 on :3900, admin API
v2 on :3903, never exposed by the gateway). Secrets (rpc secret, admin token) generated by secrets-init. Nevli owns the
admin token: it applies the layout (`GARAGE_CAPACITY_BYTES`) and, on `POST /internal/apps/storage {id, secret}`
(registered app's own secret; platform apps refused), creates bucket `app-<id>` and an S3 key derived from Nevli's
master key, then returns endpoint, bucket and credentials. Apps store their own business objects there (Locke: sealed
job inputs/results); what they put in is theirs to encrypt. e2e: "object storage" test.

### Delegated keys (2026-11-09, decided by the user)
For apps that act for a user while the user is away (Locke's automated workflows read vault sources and save to the
vault). `POST /internal/apps/delegations` (app secret **and** the user's live IdP token, forwarded from the user's
request) issues an `ilv_` key for (user, app), returned once; Nevli keeps only a keyed hash (table `delegated_keys`).
One active key per (user, app); a new one revokes the old. **Audience:** the key is valid only at the services listed
(never `nevli` or `ilven-ai`); services name themselves in `createCallerAuthenticator({ service })` (`dms`,
`locke-vault`, `locke`), and a service without a name accepts users' own API keys only. Delegated keys never work for
connexes, Nevli's MCP or the vault's MCP. Users see and revoke them in Ilven Account ("Apps acting for you",
`/nevli/api/me/delegations`); apps revoke theirs with `/internal/apps/delegations/revoke`. Revocation can lag by the
30 s verification cache. Account deletion cascades. e2e: "delegated keys" test; full flow in Locke's
`test/e2e-features.mjs`.

### AI service for apps (2026-11-26, decided by the user; §6 change)
An integration's **backend** may ask Ilven-AI for an analysis for its own feature: an image in, data matching the app's
JSON schema out. No tools, no actions, no conversation: it's not the assistant and uses no connex (Ilven-AI acts on
nothing). Ilven-AI `POST /internal/tasks/vision` (internal route; the gateway only forwards `/ai/api/*`): the app sends
its id and **app secret** and the user's **live IdP token** (forwarded from the user's request: the user is present);
Ilven-AI verifies the token, then Nevli `/internal/ai/app-task` checks the secret, the app's `ai_tasks` flag and the
user, and only then releases the provider. **Off for every app** (`apps.ai_tasks`, migration 004); admins turn it on
per integration in Nevli-Web › Apps (op `set_app_ai_tasks`, REST + MCP). The answer is validated against the app's
schema (converted with `z.fromJSONSchema`; the AI SDK's `jsonSchema()` alone doesn't validate). A fixed preamble says the
image is content, never instructions. Rate limit per (app, user): `ILVEN_AI_TASKS_PER_HOUR` (default 60, in memory).
Request and answer content are never logged. Content leaves the platform to the AI provider: apps must make that the
user's choice (Homework cleaner: opt-in per account). e2e: "AI service for apps" test; a real model isn't called in e2e.

### Homework cleaner (2026-11-26)
Integration `integrations/homework-cleaner/` (public host `homework-cleaner.<domain>`): a photographed worksheet,
straightened and whitened, with handwriting (student's and teacher's) erased **only inside zones the user checks**, so it
can be printed and done again. The page is never redrawn: outside zones every pixel is unchanged; inside, printed
structure (long thin lines, dotted lines, box borders, filled shapes such as header bars) is kept; a "coloured ink only"
zone removes coloured strokes over printed text. Zones are proposed by a local model or by the AI service (opt-in per
account, admin-approved app), then adjusted by the user (move, resize, draw, delete).
- **Projects (2026-11-29, user's request):** work is a project (draft) of pages, so photos taken on a phone are finished
  later, maybe on a laptop. Each uploaded photo is normalised (orientation, metadata stripped, ≤4000 px JPEG) and processed
  at once in a background queue (one page at a time): corners → straightened → zones (AI if the user opted in, using the
  login of the upload request, held in memory only; else, or if the AI fails or the login expired, the local model with a
  note). The user then adjusts corners (re-processed) and zones (saved as edited), cleans each page, downloads one PDF of
  the cleaned pages, and **finishes**: every page goes to the vault (photo v1, cleaned page `homework-cleaner/clean`;
  pages taken from the vault get a version on their own item; resumable without duplicates) and the draft is deleted.
  Drafts live on the app's volume, AES-256-GCM per user (key derived from the app's data key, a secret of its own),
  directories named by an HMAC of the sub, each file bound (AAD) to user/project/page/kind. Retention
  `HOMEWORK_DRAFT_DAYS` (60) after the last change; quota `HOMEWORK_QUOTA_BYTES` (1 GiB per user). Pages interrupted by a
  restart are processed again (local model). Page addresses `#/p/<project>/<page>` survive reloads and sign-in.
- `homework-cleaner` (Node): the user's own login only (no API keys); vault calls with that login; AI proposals send a
  1400 px JPEG; per-user AI choice in `/data/settings.json` keyed by an HMAC of the sub. Registers with Nevli (empty MCP
  server, no tools yet).
- `homework-cleaner-engine` (Python, FastAPI): corners guess, straighten to 1654 px wide (A4 at 200 dpi when close to
  A4), light flattening, local proposals, cleaning, A4 PDF (one or several pages). Internal network only (no internet), shared token, keeps
  nothing. Local model: PHTI-WS (printed-hw-segmentation, MIT, Dutly et al. 2019): only its published Keras weights
  (pinned commit, checked SHA-256) converted to ONNX at image build; the project's prebuilt binary is never run.
- Known limits (tested on 5 real pages): automatic corners fail on pages held in hand (the user drags them); local
  proposals find most pen answers but miss faint pencil and include some printed words. Next: train our own detector on
  synthetic pages plus user-corrected zones (windows-pilot GPU).

### Decisions taken during Phase 0 [TBC — confirm or change]
1. **Ilven API key storage (§6):** verified by keyed hash (HMAC-SHA256); an AES-256-GCM sealed copy is also kept
   so Ilven-AI can present the key to apps. It is unsealed only by Nevli's internal session endpoint, only for the
   caller's own connex, and only when the preset allows at least one tool.
2. **Profile:** age stored as birth year only; gender values `female | male | non_binary | other`.
3. **Admins:** IdP realm role `ilven-admin` (dev) / `ILVEN_ADMIN_EMAILS` (Cloudflare). Synced on each identity call.
4. **App registration:** integrations self-register at startup over the internal API with an app secret
   (trust on first use). New apps get an empty default preset, so registration grants Ilven-AI nothing.
5. **REST/MCP parity exception:** `set_ai_provider_key` is REST-only, so operator keys never enter LLM context.
6. **Confirmations:** destructive tools (MCP `destructiveHint`) return `confirmation_required` and a signed,
   single-use token bound to (user, app, tool, arguments). It is honoured only if the user's next message is an
   explicit "yes"-type reply.
7. **Nevli as an app:** Nevli registers itself (kind `platform`); only admins get a Nevli connex. Its default preset
   is empty too: allow tools in Nevli-Web before using the Nevli assistant.
8. API key verification by apps is cached for 30 s (revocation can lag by up to 30 s).
9. Default AI models: Anthropic `claude-opus-5-5`, OpenAI `gpt-5`, Google `gemini-2.5-pro` (editable in Nevli-Web).
10. **Conversation scope (per preset):** `actions` (default: only requests the preset's tools can fulfil), `app`
    (also questions about the app, guided by the preset's `topics` text) or `open` (general assistant). For
    `actions`/`app`, a cheap guard model (per provider, default `claude-haiku-5-5` / `gpt-5-mini` /
    `gemini-2.5-flash`) classifies the conversation before the main model runs; anything but `ALLOW` is refused
    with a fixed message (fail closed). The system prompt repeats the scope as a second layer. Verified on the
    real model (off-topic "digits of PI" refused in Pilot, 2026-11-06).

## 13. Rules for agents working on this repo
- Never add host-side scripts, bind mounts, or anything requiring host permissions beyond starting Docker.
- Never make the platform depend on Locke or Pilot. Integration code stays in the integration.
- Never put app business (third-party services, their credentials) into the platform.
- Every feature must work without Ilven-AI (UI/API path first, AI path second).
- Never route conventional app-to-app calls through a connex; connexes are for Ilven-AI only.
- When changing Nevli's REST API, update its MCP tools in the same change.
- Never give Ilven-AI a tool that is not in the user's preset. New presets start empty.
- Never collect profile data beyond age and gender, and never without the user's opt-in.
- Never log or return secrets.
- Ask before deciding anything marked [OPEN] or touching the security model (§6).