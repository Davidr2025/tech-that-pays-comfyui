# Subscribr helper (David's PC)

Makes the **Write with Subscribr** button on the dashboard's Compare scripts screen work. Subscribr has no API on
David's plan, so this program runs a browser on his PC:

- Chrome, with a profile folder of its own, signed in to Subscribr **once, by David himself**. Nothing stores,
  types or reads his password; only that browser profile keeps the login, as any browser does.
- Claude Code (`claude -p`, on David's Claude subscription) drives that browser through the Playwright MCP server,
  so a change to Subscribr's page layout doesn't break a fixed list of clicks.

This is separate from the Content Machine helper on the VPS (YSM, renders, thumbnails). A VPS has no screen to sign
in on, so the Subscribr part runs here.

## How a run goes

1. David presses **Write with Subscribr** on a card. The dashboard queues a job (Neon `yt_subscribr_jobs`).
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
5. Double-click `start-subscribr-helper.bat` and leave the window open. `python subscribr_helper.py check` tests the setup.

## Dashboard routes (bearer `CONTENT_MACHINE_TOKEN`)

- `GET /api/yt?r=/subscribr/next` claims the next step and is the helper's heartbeat:
  `{job: {id, step: "quote"|"write", title, brief, approved_credits, project_url}}` or `{job: null}`.
- `POST /api/yt?r=/subscribr/<id>/result`:
  quote `{signed_in, balance, cost, note}`; write `{signed_in, script, credits_used, balance, project_url, fact_check}`;
  `{signed_in: false}` at a login page; `{error, credits_used?}` on failure.
