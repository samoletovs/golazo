# golazo

golazo is a mobile-first football-development app for logging training and
matches, following curated exercises, and visualizing progress.

## Solution flow

A player can log a session without waiting for the network. The same saved
activity feeds the progress view. Saving triggers a best-effort upload, not a
guarantee that an offline session will sync later.

```mermaid
flowchart TD
    Player["Log training or a match"] --> State["Update the player's activity log"]
    State --> Local["Save in this browser"]
    State --> Progress["Calculate XP and show progress"]
    State -->|After a save| Cloud["Try uploading to the API"]
```

Follow the [activity store and sync](src/contexts/AppContext.tsx),
[XP rules](src/engine/xp.ts) and [progress view](src/pages/ProgressPage.tsx).

## Research question

golazo tests the NauroLabs question **"What's worth selling?"** It asks whether
a player-first data model and agent-maintained development experience can
become useful football infrastructure in a market where that data source does
not yet exist.

## What it does

- Records training sessions, matches, tournaments, and player reflections.
- Turns activity into XP, levels, streaks, achievements, and skill trends.
- Provides a multilingual exercise library and age-aware football guidance.
- Syncs user data through Azure Functions and supports AI coaching.

## Stack

- React 19, TypeScript, Vite, and Tailwind CSS
- Framer Motion, react-i18next, and Recharts
- Azure Functions, Cosmos DB, and Azure OpenAI
- Azure Static Web Apps

## Run locally

```powershell
npm install
Copy-Item api\local.settings.json.example api\local.settings.json
npm run dev
```

Before submitting a change:

```powershell
npm run lint
npm test
npm run validate:football-terms
npm run build
```

### API runtime

The CommonJS Azure Functions API runs on **Node.js 22** in SWA; CI and deployment
must use Node 22 as well. Node 24 is also allowed for local development, but a
local Node 24 pass does not replace verification on the deployed Node 22 runtime.

The current Cosmos and Identity SDKs require Node 22 or newer. This is an SDK
engine requirement, not a claim that SWA no longer supports Node 20.
[Microsoft lists Node 22 for SWA-managed Functions 4 on Linux](https://learn.microsoft.com/azure/static-web-apps/languages-runtimes).

Restore the committed API lockfile and run the offline API checks separately
from the frontend:

```powershell
npm ci --prefix api --engine-strict
npm test --prefix api
```

The API's `.npmrc` makes incompatible dependency engines an error, not a warning.
Keep `api/package-lock.json` committed when updating dependencies. The Node test
suite loads the real SDKs, validates runtime/lockfile alignment, and checks
function registration and authentication without Cosmos, credentials or network
access. No API build or TypeScript compilation is required.

## Maintenance

`npm run maintain:dry` previews maintenance without writing data; it still reads
configured external sources. Returned task errors fail the command after independent
tasks finish. The scheduled workflow preserves the current-run report as an artifact
even on failure, and does not publish a maintenance PR when the pipeline fails.
Known exercise, video, discovery, team, and content outputs are preserved separately
for 14 days even if another task or report validation fails. Restore/review these
artifacts before rerunning; they are snapshots, not automatically approved changes.
If discoveries cannot be counted, the report retains all collected task errors and
adds a reporting error with an explicitly unknown count, rather than losing the report.

Every run first checks that existing video links still resolve: a video that was
removed, made private or rejected is a broken link, which is an error and fails the run.
Video checks and enrichment need a valid `YOUTUBE_API_KEY`. When YouTube itself is
unavailable (missing or rejected key, quota exhausted, HTTP 400/403, or 429/5xx,
timeout or transport failures after at most three attempts), the first failure stops
further requests and the remaining video checks are skipped. This is reported as one
warning naming the cause and a "skipped: provider unavailable" count in the run log,
as a GitHub Actions annotation, in the job summary and in the Telegram message. It does
not fail the run. Newly generated candidates are still kept, without a video.
Generated exercise files are maintenance candidates, not yet part of the app's
curated exercise export.

Translation coverage and missing club colors remain real data-quality errors; do not
lower the coverage threshold or invent colors to make maintenance green. Notifications
capture the report before PR creation restores the checkout, and validate its run ID,
attempt, and source SHA. No prior report is treated as evidence of a successful run.

The September 20, 2026 run ([35505088773](https://github.com/samoletovs/golazo/actions/runs/35505088773))
reported 221 missing keys in each of Estonian and Lithuanian, 11 clubs without
colors, and one `API_KEY_INVALID` response affecting 59 exercise searches. The
translation gaps are filled, and the 11 club palettes were sampled from their
existing tournament badge images or the club's own logo on September 21.
`colorsSource` records each source; these are display palettes, not certified kit
specifications. Only color values and source URLs are retained, not copied logos
or external training text. AFA Olaine's dead logo URL now points to its own site.

The invalid YouTube credential is a separate operational problem. The repository
cannot repair a rejected GitHub Actions secret. Since December 2026 (owner decision in
[#8](https://github.com/samoletovs/golazo/issues/8)), an unavailable provider is a
warning rather than a failed run, so that the rest of maintenance can run. The
`YOUTUBE_API_KEY` secret is still rejected, so video-link validation and enrichment are
paused until an authorized maintainer replaces it with a valid YouTube Data API v3 key.
Until then, each run shows the `API_KEY_INVALID` warning.

Offline regression tests (no credentials, network calls, or fixture files needed):

```powershell
npm test -- tests/maintenance.test.ts tests/exercises.test.ts
```

## Status

### Academy weekboard

The integrated **Academy A** design was accepted on 2026-09-23. It uses
cobalt blue, warm coral and neutral surfaces across Home, Log, Progress, Learn
and Profile, plus scheduling, settings, onboarding and coach/mentor workspaces.
The same system adapts to phone, tablet and desktop layouts.

See [the canonical brief](.impeccable.md),
[implementation and behavior boundaries](docs/academy-implementation.md), and
[source-bound verification evidence](docs/design-evidence/academy-20260923/).
Owner acceptance and technical checks are separate from full surface verification;
publication and deployment status are recorded with the release evidence.

Home integrates the football week and recorded activity. Log includes a
read-only journal; Progress distinguishes current skill snapshots from recorded
activity; Learn retains articles, programs and the exercise library. Local saves
are explicitly distinguished from server confirmation. Existing account and
managed-team permissions remain unchanged.

The [A/B academy comparison](docs/design-directions/academy-20260922/README.md)
and [earlier Clubhouse training slice](docs/training-clubhouse.md) remain
historical records. The former homepage-only release did not meet the whole-app
design goal and is not used as completion evidence for Academy.

**Active experiment.** Training and match logs, progression, challenges,
exercise content, multilingual UI, backend sync, and coaching foundations are
implemented. The broader agent-managed football data model is still being
evaluated.

## License

MIT
