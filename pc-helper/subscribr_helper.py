#!/usr/bin/env python3
"""Subscribr helper for the CEO dashboard's "Write with Subscribr" button (v1, 2027-01-01).

Runs on David's PC. Subscribr has no API on his plan, so a browser does the work:
  * Chrome with its own profile folder, which David signs in to Subscribr once, himself (`signin`).
    No password is stored, typed or read by this program. Only the browser keeps the login, as any browser does.
  * Claude Code (`claude -p`, on David's Claude subscription) drives that browser through the Playwright MCP
    server, so a change in Subscribr's page layout doesn't break a fixed list of clicks.

Each dashboard job has two steps, so no credits are spent without David's yes:
  quote  open Subscribr, read the credit balance and what the script will cost, spend nothing
  write  only after David pressed "Spend N credits" on the dashboard: write it, copy it back, then fact-check it

Usage (from this folder):
  python subscribr_helper.py signin   # opens Chrome with the helper's profile; sign in to Subscribr, then close the window
  python subscribr_helper.py run      # checks the dashboard every 30 s; leave it running
  python subscribr_helper.py check    # one look at the dashboard and the tools, then exits

Needs: Python 3.9+, Google Chrome, Node.js (for npx), Claude Code signed in (`claude` on PATH).
The dashboard token: the same CONTENT_MACHINE_TOKEN the content machine uses, either as an environment variable
or in the file token.txt next to this script (never commit that file; .gitignore covers it).
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DASHBOARD = os.environ.get("DASHBOARD_URL", "https://ceo-dashboard-ls.vercel.app").rstrip("/")
PROFILE = Path(os.environ.get("SUBSCRIBR_PROFILE", Path.home() / ".subscribr-helper" / "chrome-profile"))
SUBSCRIBR_URL = "https://subscribr.ai"
POLL_S = 30
QUOTE_TIMEOUT_S = 10 * 60
WRITE_TIMEOUT_S = 45 * 60
FACTCHECK_TIMEOUT_S = 10 * 60


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def token():
    t = os.environ.get("CONTENT_MACHINE_TOKEN", "").strip()
    f = HERE / "token.txt"
    if not t and f.exists():
        t = f.read_text(encoding="utf-8").strip()
    if not t:
        sys.exit("No dashboard token. Put CONTENT_MACHINE_TOKEN in token.txt next to this script (see README).")
    return t


def api(method, route, body=None):
    url = f"{DASHBOARD}/api/yt?r={route}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {token()}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"dashboard said {e.code}: {e.read()[:300].decode(errors='replace')}") from None


def find_chrome():
    for c in [os.environ.get("CHROME_PATH"),
              r"C:\Program Files\Google\Chrome\Application\chrome.exe",
              r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
              os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
              "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
              shutil.which("google-chrome"), shutil.which("chrome"), shutil.which("chromium")]:
        if c and Path(c).exists():
            return c
    return None


def claude_bin():
    c = shutil.which("claude")
    if not c:
        sys.exit("Claude Code isn't on PATH. Install it and sign in (run `claude` once), then try again.")
    return c


# ------------------------------------------------------------------ signin
def signin():
    chrome = find_chrome()
    if not chrome:
        sys.exit("Couldn't find Google Chrome. Install it, or set CHROME_PATH to chrome.exe.")
    PROFILE.mkdir(parents=True, exist_ok=True)
    print("A Chrome window opens with the helper's own profile.\n"
          "1. Sign in to Subscribr there, the way you normally do.\n"
          "2. Check you can see your projects, then close that Chrome window.\n"
          "The login stays in that profile; this program never sees your password.")
    subprocess.run([chrome, f"--user-data-dir={PROFILE}", "--no-first-run", "--new-window", SUBSCRIBR_URL])
    print("Done. Start the helper with: python subscribr_helper.py run")


# ------------------------------------------------------------------ Claude Code + browser
RULES = """Rules, no exceptions:
- You are driving David's own Subscribr account in a browser he already signed in to. Never type, fill, paste or read
  out a password, code or any login detail. If Subscribr shows a login or sign-up page, stop at once and answer
  {"signed_in": false}.
- Never buy anything, upgrade, change settings, delete or rename projects, or share anything.
- Don't open sites other than subscribr.ai (and its app pages).
- End your answer with exactly one JSON object on its own, and nothing after it."""


def run_claude(prompt, browser, timeout):
    """claude -p with (optionally) the Playwright MCP browser on the helper's profile. Returns the last JSON object."""
    # The prompt goes in on stdin, never on the command line (Windows .cmd quoting).
    args = [claude_bin(), "-p", "--output-format", "json"]
    cfg_path = None
    if browser:
        cfg = {"mcpServers": {"playwright": {"command": "npx", "args": [
            "-y", "@playwright/mcp@latest", "--browser", "chrome", "--user-data-dir", str(PROFILE)]}}}
        fd, cfg_path = tempfile.mkstemp(suffix=".json")
        with os.fdopen(fd, "w") as f:
            json.dump(cfg, f)
        args += ["--mcp-config", cfg_path, "--strict-mcp-config", "--allowedTools", "mcp__playwright"]
    try:
        p = subprocess.run(args, input=prompt, capture_output=True, text=True, timeout=timeout,
                           encoding="utf-8", errors="replace")
    finally:
        if cfg_path:
            os.unlink(cfg_path)
    if p.returncode != 0:
        raise RuntimeError(f"Claude Code stopped ({p.returncode}): {(p.stderr or p.stdout)[-300:]}")
    text = json.loads(p.stdout).get("result", "")
    if "}" not in text:
        raise RuntimeError("Claude Code gave no JSON answer")
    # the last {...} block: try each opening brace from the end until one parses
    for i in [m.start() for m in re.finditer(r"\{", text)][::-1]:
        try:
            return json.loads(text[i:text.rindex("}") + 1])
        except ValueError:
            continue
    raise RuntimeError("Couldn't read Claude Code's JSON answer")


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def do_quote(job):
    prompt = f"""{RULES}

Task: find out what one script costs in Subscribr, WITHOUT spending any credits.
1. Open {SUBSCRIBR_URL} and get to the signed-in app.
2. Read the account's current credit balance.
3. Find what writing one full script (about 10 minutes, long-form) costs in credits. Use the cost Subscribr itself shows
   (pricing, a cost label on the script button, or a help page in the app). Outlines are free; a full script was about
   5 credits on Dec 31, but report what Subscribr shows now. Do NOT press any button that starts writing or spends credits.
   If you can't find the cost without spending, say so.

Video this is for: {job.get('title')}

Answer with: {{"signed_in": true, "balance": <number or null>, "cost": <credits, number, or null if not found>,
"note": "<one short line: where you read the cost>", "project_url": null}}"""
    r = run_claude(prompt, True, QUOTE_TIMEOUT_S)
    if r.get("signed_in") is False:
        return {"signed_in": False}
    return {"signed_in": True, "balance": num(r.get("balance")), "cost": num(r.get("cost")),
            "note": str(r.get("note") or "")[:300], "project_url": r.get("project_url")}


def do_write(job):
    approved = job.get("approved_credits")
    prompt = f"""{RULES}
- David approved at most {approved} credits for this script. If Subscribr shows a higher cost at any point, stop and
  answer {{"signed_in": true, "error": "Subscribr asked for more credits than approved (<cost>)"}}.

Task: write one long-form YouTube script in Subscribr for the video below, and copy the finished script back.
1. Open {SUBSCRIBR_URL} and get to the signed-in app. Read the credit balance first.
2. Create a new script project for this video (use the title and brief below as the topic and notes).
   Use the channel's existing voice/settings in Subscribr; don't change them.
3. Generate the outline, then the full script (about 10 minutes). Wait until it has finished writing.
4. Copy the complete script text: only the words spoken, in order, paragraphs separated by a blank line.
   No headings, no stage directions.
5. Read the credit balance again.

Title: {job.get('title')}

Brief:
{(job.get('brief') or '')[:6000]}

Answer with: {{"signed_in": true, "script": "<the whole script>", "balance_before": <number or null>,
"balance": <number or null, after>, "project_url": "<the project's address in Subscribr>"}}
If something goes wrong after credits were spent, still give project_url and the balances, with "error": "<what happened>"."""
    r = run_claude(prompt, True, WRITE_TIMEOUT_S)
    if r.get("signed_in") is False:
        return {"signed_in": False}
    before, after = num(r.get("balance_before")), num(r.get("balance"))
    used = round(before - after, 2) if before is not None and after is not None else None
    out = {"signed_in": True, "balance": after, "credits_used": used, "project_url": r.get("project_url")}
    if r.get("error"):
        out["error"] = str(r["error"])[:500]
        return out
    out["script"] = str(r.get("script") or "")
    if len(out["script"].split()) >= 50:
        out["fact_check"] = fact_check(job, out["script"])
    return out


def fact_check(job, script):
    """The same check the Dec 31 run did: flag claims that need a source. Never rewrites the script."""
    prompt = f"""You fact-check a YouTube script before it is recorded. Don't rewrite it.
List every claim a viewer could hold the creator to: statistics, percentages, dollar figures, dates, study results,
quotes, named people or companies, and results attributed to anyone. For each, say what's wrong or what to check
(made up, unsourced, out of date, wrong, or fine but needs a source). Skip plain opinions and advice.

Title: {job.get('title')}

Script:
{script[:60000]}

Answer with only: {{"summary": "<one line>", "issues": [{{"claim": "<short quote>", "problem": "<what to check>"}}]}}"""
    try:
        r = run_claude(prompt, False, FACTCHECK_TIMEOUT_S)
        return {"summary": str(r.get("summary") or "")[:300],
                "issues": [{"claim": str(i.get("claim", ""))[:300], "problem": str(i.get("problem", ""))[:300]}
                           for i in (r.get("issues") or []) if isinstance(i, dict)][:40]}
    except Exception as e:  # the script is still delivered; the page says "Not fact-checked"
        log("fact-check failed:", e)
        return None


# ------------------------------------------------------------------ loop
def handle(job):
    step = job["step"]
    log(f"job {job['id']}: {step} · {job.get('title')}")
    try:
        res = do_quote(job) if step == "quote" else do_write(job)
    except subprocess.TimeoutExpired:
        res = {"error": f"The {step} step took too long and was stopped" + (
            ". Check Subscribr before running again: credits may have been used." if step == "write" else ".")}
    except Exception as e:
        res = {"error": f"{step} failed: {e}"[:500]}
    if step == "quote" and res.get("signed_in") and res.get("cost") is None and not res.get("error"):
        res["error"] = "Couldn't read the script cost in Subscribr, so nothing was started. " + (res.get("note") or "")
    api("POST", f"/subscribr/{job['id']}/result", res)
    log(f"job {job['id']}: sent", "(sign-in needed)" if res.get("signed_in") is False else res.get("error") or "ok")


def run():
    if not PROFILE.exists():
        sys.exit("Sign in first: python subscribr_helper.py signin")
    claude_bin()
    log(f"Subscribr helper running. Checking {DASHBOARD} every {POLL_S} s. Ctrl+C to stop.")
    while True:
        try:
            job = api("GET", "/subscribr/next").get("job")
            if job:
                handle(job)
                continue
        except Exception as e:
            log("dashboard check failed:", e)
        time.sleep(POLL_S)


def check():
    print("Chrome:", find_chrome() or "NOT FOUND")
    print("Claude Code:", shutil.which("claude") or "NOT FOUND")
    print("npx:", shutil.which("npx") or "NOT FOUND")
    print("Profile:", PROFILE, "(signed in once)" if PROFILE.exists() else "(run signin first)")
    try:   # /state only reads; /subscribr/next would claim a job
        api("GET", "/state")
        print("Dashboard: reachable, token accepted")
    except Exception as e:
        print("Dashboard:", e)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    {"signin": signin, "run": run, "check": check}.get(cmd, lambda: sys.exit(__doc__))()
