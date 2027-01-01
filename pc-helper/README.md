# Script helper (David's PC)

Writes scripts for the dashboard's **Compare scripts** screen, for the two writers that need David's own PC:

- **Claude direct:** Claude Code writes the script on his Claude subscription (no API key, no tools).
- **Subscribr:** it has no API on David's plan, so this program runs a browser:

  - Chrome, with a profile folder of its own, signed in to Subscribr **once, by David himself**. Nothing stores,
  types or reads his password; only that browser profile keeps the login, as any browser does.
  - Claude Code (`claude -p`, on David's Claude subscription) drives that browser through the Playwright MCP server,
  so a change to Subscribr's page layout doesn't break a fixed list of clicks.

This is separate from the Content Machine helper on the VPS (YSM, renders, thumbnails). A VPS has no screen to sign
in on, so the Subscribr part runs here.

## When it runs

Only when it's needed. Asking for a script on the dashboard opens the link `lsfg-script-helper:start`; Windows starts the helper with
no window, and it closes itself after 30 minutes with nothing to do. It can't be started from a phone or another PC: the job waits
until **Start it** is pressed on this PC. Log: `logs/helper.log`. `logs/` also keeps a copy of each script it wrote.

## Balances

While it runs, the helper reads the RunPod and Fish Audio balances every 10 minutes and sends the dashboard only the numbers. It uses
keys already on this PC: put the path of the `.env` file that holds `RUNPOD_API_KEY` and `FISH_AUDIO_API_KEY` in `keys-file.txt`
next to the script (the path, never the keys). Pressing refresh on the dashboard's Tool balances starts the helper for a fresh reading.

## How a Subscribr run goes

1. David ticks **Subscribr** in Compare scripts. The dashboard queues a job (Neon `yt_subscribr_jobs`).
2. **Cost check:** the helper opens Subscribr, reads the credit balance and the cost of a script, and spends nothing.
3. The dashboard shows "This uses about N credits (you have M)". Nothing happens until David presses **Spend N credits**.
4. **Write:** the helper writes the script in Subscribr, copies it back, then runs a separate Claude fact-check
   (claims, numbers, quotes that need a source). The script lands on Compare scripts with the fact-check notes.
5. **Keep this one** stays David's choice.

If Subscribr shows its login page, the job stops with "sign in again" and spends nothing. If a write stops answering
for an hour it is marked failed and never re-run on its own, because credits may already be used.

## One-time setup

1. Install, if not already there: Python 3.9+, Google Chrome, Node.js (for `npx`), and Claude Code (run `claude` once and sign in).
2. Copy this `pc-helper` folder to the PC (for example `C:\subscribr-helper`).
3. Put the dashboard token in a file called `token.txt` in that folder: the same `CONTENT_MACHINE_TOKEN`
   the content machine uses. It is never committed (`.gitignore`).
4. Double-click `signin-subscribr.bat` (or run `python subscribr_helper.py signin`). Sign in to Subscribr in the
   Chrome window that opens, check you can see your projects, then close that window.
5. Double-click `install-auto-start.bat`, so the dashboard can start the helper (`python subscribr_helper.py uninstall` undoes it).
   To run it by hand instead, double-click `start-subscribr-helper.bat` and leave the window open. `python subscribr_helper.py check` tests the setup.

## Dashboard routes (bearer `CONTENT_MACHINE_TOKEN`)

- `GET /api/yt?r=/subscribr/next` claims the next step and is the helper's heartbeat:
  `{job: {id, step: "quote"|"write", title, brief, approved_credits, project_url}}` or `{job: null}`.
- `POST /api/yt?r=/subscribr/<id>/result`:
  quote `{signed_in, balance, cost, note}`; write `{signed_in, script, credits_used, balance, project_url, fact_check}`;
  `{signed_in: false}` at a login page; `{error, credits_used?}` on failure.
- `GET /api/yt?r=/claude-scripts/next`: `{job: {id, title, system, prompt}}` or `{job: null}`;
  `POST /api/yt?r=/claude-scripts/<id>/result`: `{script, model}` or `{error}`.
