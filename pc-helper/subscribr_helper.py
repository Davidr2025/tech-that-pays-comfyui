#!/usr/bin/env python3
"""Script helper for the CEO dashboard's Compare scripts screen (v2, 2027-01-01). Runs on David's PC.

  * Write with Subscribr: Subscribr has no API on his plan, so a browser does the work. Chrome with its own profile
    folder, which David signs in to once, himself (`signin`), driven by Claude Code through the Playwright MCP server.
    No password is stored, typed or read by this program. Two steps, so no credits are spent without his yes:
      quote  open Subscribr, read the credit balance and what the script will cost, spend nothing
      write  only after David pressed "Spend N credits" on the dashboard: write it, copy it back, then fact-check it
  * Claude direct: Claude Code writes the script on his Claude subscription. No API key, no tools.
  * Balances: reads what's left on RunPod and Fish Audio with the keys already on this PC, and sends the dashboard only
    the two numbers. The keys are never logged, copied or sent anywhere but to RunPod and Fish Audio themselves.

Nothing runs while it isn't needed. `install` registers a link type (lsfg-script-helper:) with Windows; the dashboard opens
that link when David asks for a script, Windows starts `start` (no window), and it closes itself after 30 quiet minutes.
Anything a link adds after the colon is ignored: it can only start this program, which only takes work from the dashboard.

Usage (from this folder):
  python subscribr_helper.py signin     # opens Chrome with the helper's profile; sign in to Subscribr, then close the window
  python subscribr_helper.py install    # let the dashboard start the helper (once); `uninstall` undoes it
  python subscribr_helper.py run        # start it by hand in this window; it stays until you close it
  python subscribr_helper.py check      # one look at the dashboard and the tools, then exits

Needs: Python 3.9+, Google Chrome, Node.js (for npx), Claude Code signed in (`claude` on PATH).
The dashboard token: the same CONTENT_MACHINE_TOKEN the content machine uses, either as an environment variable
or in the file token.txt next to this script (never commit that file; .gitignore covers it). Log: logs/helper.log
"""
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DASHBOARD = os.environ.get("DASHBOARD_URL", "https://ceo-dashboard-ls.vercel.app").rstrip("/")
PROFILE = Path(os.environ.get("SUBSCRIBR_PROFILE", Path.home() / ".subscribr-helper" / "chrome-profile"))
SUBSCRIBR_URL = "https://subscribr.ai"
POLL_S = 15
IDLE_EXIT_S = 30 * 60      # `start` closes itself after this long with nothing to do
PORT = 47613               # on this PC only: makes sure one helper runs, and a second start keeps it awake
SCHEME = "lsfg-script-helper"
BALANCE_EVERY_S = 10 * 60
KEYS_FILE = HERE / "keys-file.txt"   # one line: the path of the .env file that holds the two keys (the path, not the keys)
CLAUDE_MODEL = os.environ.get("SCRIPT_MODEL", "opus")
CLAUDE_TIMEOUT_S = 20 * 60
NO_WINDOW = 0x08000000 if os.name == "nt" else 0
LOGS = HERE / "logs"
QUOTE_TIMEOUT_S = 10 * 60
WRITE_TIMEOUT_S = 45 * 60
FACTCHECK_TIMEOUT_S = 10 * 60


_log_lock = threading.Lock()


def log(*a):
    line = " ".join([time.strftime("%Y-%m-%d %H:%M:%S"), *map(str, a)])
    with _log_lock:
        if sys.stdout:             # None when started without a window
            print(line, flush=True)
        try:
            LOGS.mkdir(exist_ok=True)
            f = LOGS / "helper.log"
            if f.exists() and f.stat().st_size > 1_000_000:
                f.replace(LOGS / "helper.old.log")
            with open(f, "a", encoding="utf-8") as h:
                h.write(line + "\n")
        except OSError:
            pass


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


def claude_env():
    """Without API keys or another Claude session's settings, so Claude Code always uses David's own subscription."""
    return {k: v for k, v in os.environ.items() if not k.upper().startswith(("ANTHROPIC_", "CLAUDE_CODE_", "CLAUDECODE"))}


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
                           encoding="utf-8", errors="replace", env=claude_env(), creationflags=NO_WINDOW)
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


# ------------------------------------------------------------------ Claude direct
def write_script(job):
    """One script from Claude Code on David's subscription: no tools, no connectors, just the text."""
    fd, sys_path = tempfile.mkstemp(suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(job["system"])
    args = [claude_bin(), "-p", "--output-format", "json", "--model", CLAUDE_MODEL, "--tools", "", "--strict-mcp-config",
            "--setting-sources", "", "--no-session-persistence", "--system-prompt-file", sys_path]
    try:
        p = subprocess.run(args, input=job["prompt"], capture_output=True, text=True, timeout=CLAUDE_TIMEOUT_S, encoding="utf-8",
                           errors="replace", env=claude_env(), cwd=tempfile.gettempdir(), creationflags=NO_WINDOW)
    finally:
        os.unlink(sys_path)
    try:
        out = json.loads(p.stdout)
    except ValueError:
        raise RuntimeError(f"Claude Code stopped ({p.returncode}): {(p.stderr or p.stdout)[-300:]}") from None
    if p.returncode != 0 or out.get("is_error"):
        raise RuntimeError(f"Claude Code: {str(out.get('result') or p.stderr)[:300]}")
    used = out.get("modelUsage") or {}
    model = max(used, key=lambda m: (used[m] or {}).get("outputTokens", 0)) if used else CLAUDE_MODEL
    return {"script": str(out.get("result") or "").strip(), "model": model}


# ------------------------------------------------------------------ jobs
def send_result(route, res, name):
    """Hand a result in. A copy is kept first: a finished script must not be lost to a dropped connection."""
    if res.get("script"):
        LOGS.mkdir(exist_ok=True)
        (LOGS / f"{name}.json").write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf-8")
    for wait in (5, 20, 60, 0):
        try:
            return api("POST", route, res)
        except Exception as e:
            log(f"{name}: couldn't send the result:", e)
            if not wait:
                raise
            time.sleep(wait)


def handle(job):
    step = job["step"]
    log(f"Subscribr job {job['id']}: {step} · {job.get('title')}")
    try:
        res = do_quote(job) if step == "quote" else do_write(job)
    except subprocess.TimeoutExpired:
        res = {"error": f"The {step} step took too long and was stopped" + (
            ". Check Subscribr before running again: credits may have been used." if step == "write" else ".")}
    except (Exception, SystemExit) as e:
        res = {"error": f"{step} failed: {e}"[:500]}
    if step == "quote" and res.get("signed_in") and res.get("cost") is None and not res.get("error"):
        res["error"] = "Couldn't read the script cost in Subscribr, so nothing was started. " + (res.get("note") or "")
    send_result(f"/subscribr/{job['id']}/result", res, f"subscribr-{job['id']}")
    log(f"Subscribr job {job['id']}: sent", "(sign-in needed)" if res.get("signed_in") is False else res.get("error") or "ok")


def handle_claude(job):
    log(f"Claude script {job['id']} · {job.get('title')}")
    try:
        res = write_script(job)
    except subprocess.TimeoutExpired:
        res = {"error": f"Claude took longer than {CLAUDE_TIMEOUT_S // 60} minutes and was stopped"}
    except (Exception, SystemExit) as e:
        res = {"error": str(e)[:500]}
    send_result(f"/claude-scripts/{job['id']}/result", res, f"claude-{job['id']}")
    log(f"Claude script {job['id']}: sent", res.get("error") or f"ok ({len(res['script'].split())} words, {res['model']})")


# ------------------------------------------------------------------ balances
def provider_keys():
    """RUNPOD_API_KEY and FISH_AUDIO_API_KEY from the .env file named in keys-file.txt."""
    names = ("RUNPOD_API_KEY", "FISH_AUDIO_API_KEY")
    if not KEYS_FILE.exists():
        return {}
    keys = {}
    for line in Path(KEYS_FILE.read_text(encoding="utf-8-sig").strip()).read_text(encoding="utf-8-sig", errors="replace").splitlines():
        m = re.match(r"\s*(?:export\s+)?(\w+)\s*=\s*(.*?)\s*$", line)
        if m and m[1] in names and m[2].strip("\"'"):
            keys[m[1]] = m[2].strip("\"'")
    return keys


def ask(url, key, body=None):
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None, headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": "script-helper"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read())


def runpod_balance(key):
    # GraphQL; Runpod says it retires in early 2027 and REST replaces it. If this stops working, look there first.
    d = ask("https://api.runpod.io/graphql", key, {"query": "query { myself { clientBalance currentSpendPerHr } }"})
    me = (d.get("data") or {}).get("myself") or {}
    spend = num(me.get("currentSpendPerHr"))
    return num(me.get("clientBalance")), f"spending ${spend:.2f}/hr now" if spend and spend >= 0.01 else None


def fish_balance(key):
    d = ask("https://api.fish.audio/wallet/self/api-credit", key)
    return num(d.get("credit")), "no credit left" if d.get("has_credit") is False else None


def send_balances():
    try:
        keys = provider_keys()
    except OSError as e:
        return log("balances: can't read the keys file:", type(e).__name__)
    for service, name, read in (("runpod", "RUNPOD_API_KEY", runpod_balance), ("fish", "FISH_AUDIO_API_KEY", fish_balance)):
        if name not in keys:
            continue
        try:
            amount, note = read(keys[name])
            if amount is None:
                raise RuntimeError("the answer had no balance in it")
            api("POST", f"/balances/{service}", {"amount": amount, "note": note, "source": "pc"})
        except Exception as e:      # the dashboard keeps the last reading, with its date
            log(f"balances: {service} failed:", e)


def balance_worker(asked):
    """At the start, every 10 minutes, and when the dashboard's refresh opens the helper again. Doesn't keep it awake."""
    while True:
        asked.clear()
        send_balances()
        time.sleep(5)
        asked.wait(BALANCE_EVERY_S)


# ------------------------------------------------------------------ loop
class Activity:
    """When something last happened, and how many jobs are going: decides when a hidden helper closes."""
    def __init__(self):
        self.lock, self.last, self.busy = threading.Lock(), time.time(), 0

    def touch(self):
        with self.lock:
            self.last = time.time()

    def working(self, on):
        with self.lock:
            self.busy += 1 if on else -1
            self.last = time.time()

    def idle_for(self):
        with self.lock:
            return 0 if self.busy else time.time() - self.last


def worker(route, do, act):
    """Ask for one kind of work, do it, ask again. Subscribr and Claude each have one, so they run side by side."""
    while True:
        try:
            job = api("GET", route).get("job")
            if job:
                act.working(True)
                try:
                    do(job)
                finally:
                    act.working(False)
                continue
        except Exception as e:
            log(f"{route}: dashboard check failed:", e)
        time.sleep(POLL_S)


def claim_port():
    """The lock that keeps it to one helper. None = one is running already (and has just been told to stay awake)."""
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if os.name == "nt":
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        srv.bind(("127.0.0.1", PORT))
        srv.listen(5)
        return srv
    except OSError:
        srv.close()
    try:
        socket.create_connection(("127.0.0.1", PORT), timeout=3).close()
    except OSError:
        pass
    return None


def serve(hidden):
    srv = claim_port()
    if not srv:
        log("The helper is already running.")
        return
    token()
    claude_bin()
    act, asked = Activity(), threading.Event()

    def listen():
        while True:
            srv.accept()[0].close()
            act.touch()
            asked.set()
    threading.Thread(target=listen, daemon=True).start()
    log(f"Script helper v2 running for {DASHBOARD}." + (f" Closes after {IDLE_EXIT_S // 60} quiet minutes." if hidden else " Ctrl+C to stop."))
    threading.Thread(target=worker, args=("/subscribr/next", handle, act), daemon=True).start()
    threading.Thread(target=worker, args=("/claude-scripts/next", handle_claude, act), daemon=True).start()
    threading.Thread(target=balance_worker, args=(asked,), daemon=True).start()
    while not (hidden and act.idle_for() > IDLE_EXIT_S):
        time.sleep(2)
    log("Nothing to do, closing.")


def run():
    serve(hidden=False)


def start():
    try:
        serve(hidden=True)
    except SystemExit as e:     # no window to show it in
        log("Couldn't start:", e)
        raise


# ------------------------------------------------------------------ let the dashboard start it (Windows link type)
def install():
    import winreg
    pyw = Path(sys.executable).with_name("pythonw.exe")
    if not pyw.exists():
        sys.exit(f"Couldn't find {pyw}")
    command = f'"{pyw}" "{HERE / Path(__file__).name}" start'      # no %1: what follows the colon is never passed on
    key = rf"Software\Classes\{SCHEME}"
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, "URL:Script helper for the CEO dashboard")
        winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key + r"\shell\open\command") as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, command)
    log("Installed: the dashboard can start the helper now.")


def uninstall():
    import winreg
    for sub in (r"\shell\open\command", r"\shell\open", r"\shell", ""):
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, rf"Software\Classes\{SCHEME}" + sub)
        except FileNotFoundError:
            pass
    log("Removed: the dashboard can't start the helper any more.")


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
    {"signin": signin, "run": run, "start": start, "install": install, "uninstall": uninstall, "check": check}.get(cmd, lambda: sys.exit(__doc__))()
