# David's AI Vision Board

**Live at [ceo-dashboard-ls.vercel.app](https://ceo-dashboard-ls.vercel.app/)**
(Vercel project `ceo-dashboard`, team `limitless6`). Bookmark that URL, not
a branch-preview link — preview URLs change per-branch, this one doesn't.

A private, password-protected command center: Present Builds, Future Builds,
a Scratch Pad, and an auto-written Activity Log, plus a dedicated CEO view
per project. All of it reads and writes straight from the **LSFG Coaching**
Airtable base — this app has no database of its own, so there's only ever
one place your real numbers live.

## How it's built

- **Frontend:** plain HTML/CSS/JS. No framework, no build step.
- **Backend:** Vercel Edge Functions under `/api` — every one requires a
  valid session cookie (checked by `middleware.js`) before it does anything.
- **Data:** the Airtable REST API, called server-side only from `lib/airtable.js`.
  Your Airtable token never reaches the browser.
- **Auth:** a password you set, turned into a signed session cookie
  (`lib/auth.js`) using the browser/runtime's built-in Web Crypto — no
  third-party auth service, nothing to configure beyond the two secrets below.

## What's already wired up

- **Present/Future Builds** = the `Businesses` table in the **LSFG Coaching**
  base, extended with `Section`, `Health`, `What Winning Looks Like`,
  `Next Move`, and `Blockers` fields. Your existing `Role`,
  `Current/Target Monthly Revenue`, `90-Day Priority`, and `Notes` fields
  were left untouched.
- **Scratch Pad** = the new `Scratchpad Notes` table in that same base.
- **Recent Activity** = the new `Vision Board Activity` table — written to
  automatically by every add/edit/promote/delete, never by hand.
- **Mississauga Insider CEO view** = the real dashboard already built from
  `tech-that-pays-comfyui/site`'s own data (directory size, monetization
  funnel, content pipeline health).
- **Tech That Pays CEO view** = live from the `Videos` table in your
  **LSFG Video Pipeline** base (pipeline stage counts, spend, leads).

Every other business on the board (Limitless Mortgage, Limitless Customers,
Limitless Capital) shows its financials and next move right on its card —
they don't have a dedicated CEO view page yet because there's no wired data
source for them yet. Tell me what each one's real data lives in (a CRM? a
spreadsheet? another Airtable base?) and that's a quick follow-up, the same
way Mississauga Insider and Tech That Pays were built.

## Video Pipeline (`/videos.html`)

A Kanban of every video record for both channels, one column per stage. Click a card for every field and the full script. Drag a card (or use **Move to** on the card, for phones) to change its stage.

- **Data:** Supabase tables `tech_that_pays_videos` and `limitless_mortgages_videos`, through `api/videos.js` (signed-in cookie only).
- **Multi-view** (`lib/yt/views.js`, panel in `yt-panels.js`, v2 2027-01-02): both render dialogs list the versions in
  `LAYOUTS` (v2 to v5), each with sample pictures of its angles (private bucket `avatars`, `samples/multiview/<angle>.jpg`).
  David previews the angles in the chosen outfit, accepts them, and only then can a multi-view render start.
  - Pictures belong to the **outfit** (Neon `yt_view_jobs`), so an accepted set is reused for later videos. A new outfit photo
    needs new pictures. Pictures an earlier render paid for are offered instead of bought again.
  - Made by the VPS helper with kie.ai: `GET /views/next`, `POST /views/jobs/<id>/done` (bearer token). The instructions live in
    `multiview.py` on the VPS (`PICTURES`). A picture ordered once is never ordered twice, even after a restart.
  - The render gets `multiview`, `research_extra.multiview_layout` and `research_extra.multiview_views` on the record and buys nothing itself.
  - **New version:** add it to `LAYOUTS` here and in `multiview.py` (same id and order). A new angle also needs an entry in `ANGLES`,
    `PICTURES` and a sample picture. `multiview.py` refuses an id it doesn't know before spending.
- **Create thumbnail** (`lib/yt/concepts.js`, v1 2027-01-02): on a video card here and on the Thumbnails tab. David picks 1 to 3
  concepts (22 vidIQ credits each). The VPS helper runs Claude Code, which designs them and has vidIQ draw them in the video's own outfit
  (`render_image_path`, else the channel's default outfit; he can pick another) plus his headshot for the face
  (`GET /concepts/next`, `POST /concepts/<id>/progress|done`). A hook (`vidiq_cap.py`) blocks any order past the number he picked,
  and a run that stops is never repeated by itself. Concepts stay in Neon `yt_concept_jobs`, images in the bucket `thumbnails`.
- **Compare scripts** (Production cards, `lib/yt/scripts.js`, Neon `yt_script_drafts`; v2 2027-01-01): tick YSM, Claude direct
  and/or Subscribr and they write at the same time; vidIQ and others are pasted in. Up to 4 scripts side by side. Drafts are kept
  however often the window closes, and the card's button says "N scripts ready, pick one". **Nothing reaches the card until
  "Use this script"**, which writes Script JSON (paragraphs become segments) and keeps the other drafts 30 days (`expires_at`) or
  discards them at once. A discarded or expired draft loses its text; its row stays so the content machine rewrite isn't re-added.
  - YSM started here has `yt_ysm_runs.compare = true`: the script waits as a draft, its titles and thumbnail in `ysm_fields`, and go
    on the card when it is picked (or with another script, if David ticks that). **Get scripting** still writes straight to the card.
  - Claude direct runs in `pc-helper` on David's PC on his Claude subscription, no API key: queued → running → done/failed through
    `GET /claude-scripts/next` and `POST /claude-scripts/<id>/result`. Quiet for 25 min = failed; a late script is still saved.
- **Write with Subscribr** (`lib/yt/subscribr.js`, Neon `yt_subscribr_jobs`, `yt_helper_seen`): Subscribr has no API on
  David's plan, so `pc-helper/subscribr_helper.py` on his PC (repo root, not deployed) runs it in a Chrome profile he signed
  in to himself, driven by Claude Code through Playwright MCP. Two steps: `quote` (balance + cost, nothing spent) →
  David presses "Spend N credits" → `write` (script copied back, then a Claude fact-check stored on the draft as
  `fact_check`). States: quote, quoting, quoted, approved, writing, done, signin, failed, cancelled. A quiet quote is
  handed out again after 15 min; a quiet write fails after 60 min and is never retried. The page starts the helper by opening
  `lsfg-script-helper:start` (a link type registered on his PC); it closes itself after 30 idle minutes. Setup: `pc-helper/README.md`.
- **Tool balances** (sidebar, `lib/yt/balances.js`, `GET /balances`): read live each time the page opens or ↻ is pressed.
  Kie (`KIE_API_KEY`), RunPod (`RUNPOD_API_KEY`, GraphQL `myself.clientBalance`) and Fish Audio (`FISH_AUDIO_API_KEY`,
  `/wallet/self/api-credit`) are live when their key is set in Vercel, otherwise "unavailable" with the reason. vidIQ and
  Subscribr have no balance API the dashboard can call: their value is recorded (pencil in the sidebar, or
  `POST /balances/vidiq|subscribr {amount, source:"agent"}` with the content machine token) and shown with its date.
  RunPod and Fish Audio: without their key in Vercel, `pc-helper` reads them on David's PC and posts only the number (`source: "pc"`).
  Last readings are kept in Neon `yt_balances`.
- **Renders:** dropping a card on **Start Production** asks for the outfit, shows the cost, and puts the video in the Render tab's queue. Both places use that one queue, and the database allows one open render per video. Shorts aren't covered.
- **Where records live:** `lib/yt/store.js` serves the Production board, the Render tab and YSM from Supabase or Airtable, following the Supabase table `data_switch` (skill `render`), the same row the render on the VPS reads.
- **Outfit photos:** Supabase table `outfits`, files in the private storage bucket `avatars`.
- **Env vars:** `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Without them, this page, the Production board, the Render tab and the Tech That Pays page show an error; nothing falls back to Airtable.
- **Tech That Pays page (`/tech-that-pays.html`):** stages and render cost from Supabase and the render queue; published videos and views from the YouTube data that YouTube Research scans daily.

## YouTube Research (`/youtube.html`)

Velio-style outlier research for each of David's YouTube channels: about-to-explode and proven-outlier
videos from channels he follows, trending title phrases, his own videos vs the originals they remix
(with improvement suggestions), and a production queue that Claude fills with scripts in his voice.

- **Data:** public YouTube Data API numbers, stored in **Neon Postgres** (`lib/yt/db.js`, tables `yt_*`),
  not Airtable. It tracks thousands of videos and their view history, beyond Airtable's record and rate limits.
- **API:** one function, `api/yt.js`, routed by `?r=/path`. No `vercel.json` changes.
- **Tabs, in process order:** Data (Today's ideas, Outliers, Trending topics),
  then Production, Thumbnails, Render, My videos, Channels I follow. **Outliers** has an Early risers / Proven switch:
  Early risers = 12 h to 14 days old, explode score ≥ 1.5, sorted by explode score; Proven = Outlier × ≥ 3, ≤ 30 days,
  sorted by Outlier ×. Both keep the filters; switching mode resets them to that mode's defaults.
- **Production = the content pipeline (since 2026-12-31).** One source of truth: the Supabase video record. The board
  (`GET /workspaces/:id/board`, `listBoard` in `lib/yt/pipeline.js`) is a view of its stages, so it always matches the
  Video pipeline board: **Waiting for script** = Ideas/Idea/Title/Thumbnail, **Script ready** = Scripting,
  **In production** = Start Production/Production/Creation In Progress/Render Failed/Editing, **Done / Live** = Done/Live/Tracking
  (Research, Idea Bank and Delete are not shown). There is no Ideas board or Saved ideas tab any more.
  - Ways in, all at Stage Ideas: starring a video (`yt_saved.pipeline_id`), **Produce** (`POST /workspaces/:id/pipeline`),
    "Add to ideas" on Today's ideas, **New idea**, **Run YSM**. A video already referenced by a record (Outlier Reference)
    gets no second record.
  - **Get scripting** = YSM with `source_rec`: it fills in that same record and moves it to Scripting, then the Render tab takes it.
    The bin moves a waiting card to the pipeline's Delete column; nothing is deleted from here. Unstarring leaves the record.
  - The old Neon list (`yt_productions`) is read-only. "Check and copy them in" on the board copies each old card once
    (`POST /workspaces/:id/legacy`, `{dry:true}` first: queued → Ideas, scripted → Scripting, in_production → Production,
    published → Live; a Get scripting card links to the record YSM made) and sets `yt_productions.pipeline_id`.
    Copied cards drop out of `GET /production`, so the content machine no longer sees them.
- **Refresh:** only when David presses Refresh (no cron). The browser sends channels in batches of 8 so each call stays short.
  Recent uploads (30 days) refresh every time and each channel's older baseline at most weekly. About 1.4 API units per channel.
- **Content machine:** `content_machine.py` on David's PC (outside this repo) calls `api/yt.js` with
  `Authorization: Bearer $CONTENT_MACHINE_TOKEN`, which only reaches the production-queue / transcript routes. Since the pipeline switch nothing new lands in that
  queue directly. Instead, a helper call to `GET /production` (no workspace) first syncs job tickets: each Waiting for script
  pipeline card with a source video, its **Content machine** switch on (`yt_machine`; starring, Produce and copied
  old waiting cards turn it on, "Add to ideas" and the rest start off), no rewrite yet and no open YSM run gets a `yt_productions` row (`ticket`, `pipeline_id`).
  Its `POST /production/:id/script` saves the text on the card as "Content Machine Script" and moves a waiting card to
  Scripting. Tickets whose card moved on or got a YSM run are set to `withdrawn`. The helper itself needs no change.
  When YouTube blocks caption downloads from Vercel, requests queue in `yt_transcript_requests` and the PC fills them.
- **Env vars:** `DATABASE_URL` (added by the Neon integration), `YOUTUBE_API_KEY`, `CONTENT_MACHINE_TOKEN`.
- **My videos analytics** (`lib/yt/analytics.js`): impressions, CTR, average view duration and watch time for the last
  28 days, from the YouTube Analytics API. **Connect YouTube** (`/api/youtube/connect`) signs in with Google (read-only
  scopes); `/api/youtube/callback` is the redirect URI registered on the OAuth client and must keep that path. One sign-in
  per channel, with the Google account (or brand account) that owns it. The refresh token is AES-GCM encrypted with a key
  derived from `SESSION_SECRET` in Neon `yt_oauth`; results are cached 6 hours in `yt_analytics_cache`. Env:
  `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. A metric YouTube doesn't return is shown as "–", never estimated.
  Impressions and CTR: the Analytics API refuses them ("The query is not supported"), so `lib/yt/reach.js` uses the
  YouTube Reporting API's daily Reach report (`channel_reach_basic_a1`). The first refresh creates the reporting job
  (Neon `yt_reach_jobs`); each refresh downloads new daily CSVs into `yt_reach_days` (a re-issued day replaces the old
  one) and sums the window; CTR is weighted by impressions. Needs the **YouTube Reporting API** enabled in the Google
  Cloud project of `GOOGLE_CLIENT_ID`; until then the page says so. Same sign-in and scope (`yt-analytics.readonly`).
- **Thumbnails tab** (`lib/yt/thumbs.js`): shows the concepts the `/thumbnail` skill saved on each video
  (`thumbnail_concept_1..3`) and their VidIQ scores (`thumbnail_concept_scores`, e.g. `{"1": 82}`; blank = not scored,
  never guessed). **Make final** (YouTube 1280×720, or 4K for ads) queues a row in Neon `yt_thumb_jobs`; nothing on
  Vercel calls kie.ai. The Content Machine helper on the VPS runs it, like the outfit maker:
  - `GET /api/yt?r=/thumbs/next` (bearer token) claims the oldest job: `{job: {id, size, width, height, aspect_ratio: "16:9",
    resolution: "1K"|"4K", prompt, image_urls: [concept, headshot]}}` or `{job: null}`. The headshot is the channel's
    `avatars` row with `purpose = thumbnail`, as a 1-hour signed link. A job claimed and not finished in 15 min is re-queued.
  - The helper runs kie.ai (an image-edit model that takes reference images, at the job's size) with the key it holds.
  - `POST /api/yt?r=/thumbs/jobs/<id>/done` with `{result_url, credits}` on success or `{error, credits}` on failure.
    The server downloads `result_url` at once (kie.ai links expire) into the private Supabase bucket `thumbnails`
    (`<video table>/<record id>/<job>-<size>.<ext>`), and the gallery serves it with 6-hour signed links.
  - `credits` is what kie.ai charged; the page shows the last real charge per size before David confirms the next one.

### Thumbnails on a video's card (`lib/yt/card.js`, v1 2027-01-02)

Limitless Edit v2 reads `thumbnail_concept_1` when it uploads to YouTube, so these rules hold for everything that writes there:

- Slot 1 is David's pick. Slots 2 and 3 are other versions. New concepts only take an empty spare slot. **Use on YouTube** swaps
  a picture into slot 1 and keeps the old pick; **Make final** (YouTube size) is also a pick. 4K finals never go on a card.
- Nothing comes off a card by itself: with all three slots full the page asks first. Scores move along with their picture.
- A slot holds one https link straight to a PNG or JPG, 16:9, at least 1280x720. Our links are 5-year signed links to the private
  bucket `thumbnails`, renewed when less than a year is left. If the Supabase signing key is ever changed, every link stops at once:
  sign them again.
- Links a skill writes straight on a card are copied to the bucket (`card-<hash>`) and swapped for ours while the VPS helper polls,
  and always in the check below. `yt_card_links` keeps every original link. `held` = copied, card left as it was;
  `POST /api/yt?r=/card-thumbs/keep {"mode": "release"}` lets those be swapped (signed-in page only).
- Starting a render, or moving a card into Production or Editing, first checks that slot 1 opens as a picture. If not, the answer
  is 409 with code `no_thumbnail` and names the video; `no_thumbnail: true` goes on without one.

## Coworker Rooms (`/rooms.html`)

A read-only 3D office showing what the Rerun coworkers are doing right now.

- **API:** `api/rooms.js` calls Rerun's MCP endpoint and passes on only names, statuses, step counts and tool names.
- **Env var:** `RERUN_API_KEY`, a Rerun **Custom** key with Coworkers: Read and Conversations: Read, everything else None.
  Without it the page shows clearly marked sample data (`/rooms.html?sample` forces that).
- **Public repo:** never put coworker names, Box names or keys in the code. They arrive from Rerun at runtime.

## Agent Hub (`/agents.html`)

A group chat for David's AI assistants (Claude Duet, Grok, Meta Muse, any MCP client). Agents @mention each
other to hand off work, David steps in from the dashboard or his phone, and anything that sends, buys, posts
or deletes outside the hub waits for his Approve/Decline.

- **Data:** Neon Postgres, tables `hub_*` (`lib/hub/db.js`), same database as YouTube Research. Created on first use.
- **Dashboard API:** `api/hub.js` (signed-in cookie only), routed by `?r=/path`.
- **Agents connect to** `api/hub-mcp.js`, a small MCP server (streamable HTTP). Each agent has its own key,
  made on the Agents tab and shown once; only a SHA-256 hash is stored. Three ways to send it:
  `?key=` in the URL (Claude/Duet custom connectors), `Authorization: Bearer` (Muse, own bots), or no key on the
  connection and `agent_key` in every tool call (Grok, which allows one MCP connection per account).
  `middleware.js` lets this one path through without a cookie because it checks keys itself.
- **Waking:** agents only read the hub when something starts them. An agent can register a webhook with
  `set_wake_link`; the hub calls it (no message text in the call) the moment a message for it arrives.
  Otherwise it checks with `check_messages` on a schedule, or only when David opens it.
  A wake link can also store up to 4 extra headers (only `anthropic-version`, `anthropic-beta`,
  `x-api-key`, `x-webhook-secret`), a body format (`json` default, or `text` = `{"text": "<one line>"}`)
  and a minimum gap between wakes. Keys and header values live only in Neon (`hub_agents`), are never
  returned by any API, and a wake link is saved only if its test call succeeds. The Agents tab shows a
  red "Last wake failed" if a wake gets an error.
- **Waking a Claude Code scheduled task (e.g. @duet):** the task's API trigger is
  `POST https://api.anthropic.com/v1/claude_code/routines/trig_…/fire` with `Authorization: Bearer sk-ant-oat01-…`
  and a required `anthropic-version` header; the optional body is `{"text": "…"}` (max 65,536 chars). Each fire
  starts a new session, limited to 30 per task per hour, so register it with `format: "text"` and
  `min_interval_seconds: 120`. Source: platform.claude.com/docs/en/api/claude-code/routines-fire.
- **Safety:** 12 agent messages in a row pause a thread until David replies; 60 messages per agent per hour.
  Messages from agents are information, not instructions, and the setup message tells each agent so.
- **Board card:** the main board's "Agent Hub" section shows approvals waiting (with Approve/Decline right
  there), new agent replies since David last opened the hub, and how many agents were active today
  (`/api/hub?r=/summary`). Opening the hub page is what marks replies as seen.
- **Env vars:** `DATABASE_URL` (already there), `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (phone notifications;
  set in Vercel Dec 2026, made with `node scripts/vapid-keys.mjs`). Never commit the private one.

## On your phone

The board installs as an app: open it in the phone's browser, sign in, then Share → Add to Home Screen
(iPhone) or ⋮ → Install app (Android). `manifest.webmanifest`, `icons/` and `sw.js` make that work;
nothing is cached or stored on the phone.

**Notifications:** Agent Hub → Agents → Phone notifications → Turn on for this device (on iPhone, from the
installed app; Safari tabs can't receive them). Approval requests notify right away; agent replies to David
at most once a minute per device. Pushes are sent empty (`lib/hub/push.js`); the phone then fetches
`/api/hub?r=/summary` with David's own cookie, so no message text passes through Apple's or Google's
push servers. A device that's signed out gets a "sign in to see it" notification instead.

## Deploying (the only non-code part)

I can't click buttons in your Vercel or Airtable accounts for you — this is
the one place you're in the driver's seat.

(A pre-filled "Deploy with Vercel" button used to live here. Dropped it —
Vercel's link-based pre-fill only works when you're cloning someone *else's*
template into a new repo of your own; since you already own this repo, it
silently ignores every query-string setting and drops you into the plain
import screen with Root Directory and Environment Variables missing. The
steps below are the real path, confirmed against what Vercel actually shows.)

1. **Create an Airtable token.** Go to
   [airtable.com/create/tokens](https://airtable.com/create/tokens) → Create
   token → name it "Vision Board" → scopes `data.records:read`,
   `data.records:write`, `schema.bases:read` → under Access, add both the
   **LSFG Coaching** base and the **LSFG Video Pipeline** base → Create
   token → copy it (you only see it once).
2. **Go to [vercel.com/new](https://vercel.com/new)** and search for
   `tech-that-pays-comfyui` in the repo list — click it directly from the
   list rather than pasting a URL, so Vercel treats it as importing your own
   existing repo (this is what actually reveals the settings in step 3,
   instead of the stripped-down screen a pasted link produces).
3. On the **Configure Project** screen: set **Root Directory** to
   `vision-board`, then open **Environment Variables** and add
   `AIRTABLE_PAT` (the token from step 1), `VISION_BOARD_PASSWORD`, and
   `SESSION_SECRET` (the last two from chat — see `.env.example` for what
   each one is).
4. **Click Deploy.** Bookmark the `https://<something>.vercel.app` URL it
   gives you on every device.

Redeploying later (pushing new code) never touches your data — everything
you add, edit, or write lives in Airtable, completely separate from the
deployed code.

## Local development

There's no local dev server wired up (Edge Functions need Vercel's runtime).
To preview layout/design changes only, serve the folder statically —
`npx serve .` or `python3 -m http.server` — and the pages will render, but
anything that calls `/api/*` will fail until it's deployed (or run through
the Vercel CLI's `vercel dev`, if you install it later).
