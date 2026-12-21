# tech-that-pays-comfyui — context for any Claude session working here

This repo is the technical home for **David's LSFG (Limitless Solutions
Freedom Group) portfolio**. Read this before re-deriving anything below —
it was expensive to figure out once.

## David's real businesses (source of truth: Airtable, not this file)

The actual portfolio — names, revenue, priorities, health — lives in the
**LSFG Coaching** Airtable base (`appnQS8Fuxs1Kyjjh`), table **Businesses**
(`tblzcueShApXTI31K`). Don't hardcode business facts here; they go stale.
Query that table for current state. As of writing, the real businesses are:
Limitless Mortgage (his 14-year cash engine), Limitless Customers (the
recurring-revenue growth bet), Tech That Pays / YouTube (content
infrastructure feeding every other business), Limitless Capital (paused
private-lending business), Mississauga Insider (this repo's `site/`), plus
several parked ideas (Kingdom Keys, Limitless Automated Systems, Realtor
Mastermind, Limitless Wealth Community).

## What's in this repo

- **`site/`** — Mississauga Insider: a self-updating local news/directory
  Astro site (see `site/README.md`). Deployed via GitHub Pages
  (`update-content.yml`, triggers on push to `main` touching `site/**`) —
  confirmed by live DNS lookup, **not** Vercel, despite `site/vercel.json`
  existing as dormant optional config.
  - `site/scripts/build-dashboard.mjs` (`npm run build-dashboard`) composes
    a real-data CEO dashboard from this site's own data files, but its
    output isn't in `site/` at all — it writes straight to
    `vision-board/mississauga-insider.html` (see below). Runs
    automatically 3x/day via `update-content.yml`.
- **`vision-board/`** — David's private, password-protected personal
  command center (Present/Future Builds, Scratch Pad, auto-written
  Activity Log, per-project CEO views). Live at
  **ceo-dashboard-ls.vercel.app** (Vercel project `ceo-dashboard`, team
  `limitless6`, root directory `vision-board`) — see
  `vision-board/README.md` for the real deploy flow. Its data model *is*
  the LSFG Coaching Businesses table above, extended with `Section`,
  `Health`, `What Winning Looks Like`, `Next Move`, `Blockers` fields —
  not a duplicate tracker. Also owns more tables in that same base:
  `Scratchpad Notes`, `Vision Board Activity`, `Sessions Inbox`.
  - Tech That Pays' CEO view reads (read-only) from the separate
    **LSFG Video Pipeline** base (`appKvNW8liQGtejmQ`), table `Videos`.
  - `agents.html` is the **Agent Hub**: a group chat where David's AI assistants (Duet, Grok, Muse...)
    hand work to each other through an MCP server at `api/hub-mcp.js`, with Neon `hub_*` tables.
    Extend it rather than building another agent-messaging app.
  - `mississauga-insider.html` is Mississauga Insider's CEO view —
    generated (not hand-written) by `site/scripts/build-dashboard.mjs`,
    which lives in the `site/` project even though its output lands
    here. Don't hand-edit this file; it gets overwritten on the next
    pipeline run.

## Conventions worth not re-litigating

- **Generated/output files stay outside a framework's build inputs.**
  (`site/newsletter/*`, this pattern generally.) Keeps internal tooling from
  accidentally becoming public-facing.
- **Real data over mocks, always.** Every dashboard/board built here reads
  live from Airtable or the repo's own data files — no fabricated numbers,
  and empty states say plainly when something isn't tracked yet rather than
  inventing a plausible-looking value.
- **Secrets never get committed**, not even to this repo's history, not
  even "temporarily." Generate them, hand them to David in chat, verify the
  actual diff before every commit that touches a README or config file.
- **Airtable rate limits are per-base, not per-account.** LSFG Coaching and
  LSFG Video Pipeline don't compete with each other. `vision-board/lib/airtable.js`
  already retries on 429 with backoff.
- **This repo is public on GitHub.** Treat anything committed here as
  world-readable.

## David's other Claude Code sessions

David runs many parallel Claude Code sessions against this repo (and some
local/bridge sessions on his own device that aren't visible to cloud
sessions). Before starting greenfield work on something that sounds like
"a personal dashboard / second brain / AI agent," check whether it
overlaps with the Vision Board first — several earlier sessions (Voice-first
AI agent core, Preview start brain-map, Build Product Intelligence and
Launch Machine, Zenmillionaire, Local voice dictation journal) were all
independent attempts at the same underlying idea, none of which shipped.
The Vision Board is the one that's actually deployed — extend it rather
than starting a seventh attempt.
