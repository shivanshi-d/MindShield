"""
MindShield Companion server.

Stores only two things:
  pairings: a random code the student's extension made (no name, no email)
  shares:   { code, category, period_start, period_end } that the student approved

Routes
  POST /api/pairings   extension registers a new code            -> 201, or 409 if taken
  POST /api/shares     extension sends one approved share        -> 201
  GET  /               parent page: form to enter the code
  POST /view           parent page: shows shares for that code
  POST /forget         parent page: deletes the code and its shares
  GET  /api/health     for checking the deploy

Storage: Postgres if DATABASE_URL is set (use this on Render), otherwise a
local SQLite file (companion.db) for running on your laptop.
"""

import os
import re
import sqlite3
import time
from datetime import date, datetime, timezone
from html import escape

from flask import Flask, jsonify, request

app = Flask(__name__)

# Must match DARK_PATTERN_SEVERITY in companion.js exactly.
CATEGORIES = {
    "Sneaking":      "Hides costs or adds things to an order without asking.",
    "Forced Action": "Makes you do something (sign up, watch, agree) before you can continue.",
    "Obstruction":   "Makes cancelling, leaving, or saying no harder than saying yes.",
    "Preselection":  "Opts you in by default, so you have to notice and uncheck it.",
    "Misdirection":  "Uses size, color, or placement to steer you toward one choice.",
    "Urgency":       "Countdowns and deadlines that pressure a quick decision.",
    "Scarcity":      "Claims like \"only 2 left\" that pressure a quick decision.",
    "Social Proof":  "Claims like \"243 people bought this\" to make a choice feel safe.",
}

CODE_RE = re.compile(r"^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SHARE_FIELDS = {"code", "category", "period_start", "period_end"}
MAX_SHARE_DAYS = 31

# ── Database ──────────────────────────────────────────────────────────────────

DATABASE_URL = os.environ.get("DATABASE_URL")
USE_PG = bool(DATABASE_URL)
SQLITE_PATH = os.environ.get("SQLITE_PATH", os.path.join(os.path.dirname(__file__), "companion.db"))
P = "%s" if USE_PG else "?"   # SQL placeholder


def connect():
    if USE_PG:
        import psycopg
        return psycopg.connect(DATABASE_URL)
    conn = sqlite3.connect(SQLITE_PATH)
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def run(sql, params=(), fetch=False):
    conn = connect()
    try:
        cur = conn.cursor()
        cur.execute(sql, params)
        rows = cur.fetchall() if fetch else None
        conn.commit()
        return rows
    finally:
        conn.close()


def init_db():
    id_col = "SERIAL PRIMARY KEY" if USE_PG else "INTEGER PRIMARY KEY AUTOINCREMENT"
    run("""CREATE TABLE IF NOT EXISTS pairings (
             code       TEXT PRIMARY KEY,
             created_at TEXT NOT NULL)""")
    run(f"""CREATE TABLE IF NOT EXISTS shares (
             id           {id_col},
             code         TEXT NOT NULL REFERENCES pairings(code) ON DELETE CASCADE,
             category     TEXT NOT NULL,
             period_start TEXT NOT NULL,
             period_end   TEXT NOT NULL,
             received_on  TEXT NOT NULL)""")


def now_utc():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ── Guessing limit for the parent page ────────────────────────────────────────
# A code is 8 characters from 32 letters (about 1 trillion possibilities).
# This also limits each IP to 10 wrong codes per 10 minutes.
# Kept in memory: it resets if the server restarts, which is fine for this.

FAILED = {}
FAIL_LIMIT = 10
FAIL_WINDOW = 600


def client_ip():
    fwd = request.headers.get("X-Forwarded-For", "")
    return fwd.split(",")[0].strip() if fwd else (request.remote_addr or "?")


def too_many_failures(ip):
    cutoff = time.time() - FAIL_WINDOW
    FAILED[ip] = [t for t in FAILED.get(ip, []) if t > cutoff]
    return len(FAILED[ip]) >= FAIL_LIMIT


def record_failure(ip):
    FAILED.setdefault(ip, []).append(time.time())


# ── API used by the extension ─────────────────────────────────────────────────

def error(msg, status):
    return jsonify({"error": msg}), status


@app.post("/api/pairings")
def create_pairing():
    data = request.get_json(silent=True) or {}
    code = data.get("code")
    if set(data) != {"code"} or not isinstance(code, str) or not CODE_RE.match(code):
        return error("Invalid pairing code.", 400)
    if run(f"SELECT 1 FROM pairings WHERE code = {P}", (code,), fetch=True):
        return error("Code already in use.", 409)
    run(f"INSERT INTO pairings (code, created_at) VALUES ({P}, {P})", (code, now_utc()))
    return jsonify({"code": code}), 201


def parse_day(s):
    if not isinstance(s, str) or not DATE_RE.match(s):
        return None
    try:
        return date.fromisoformat(s)
    except ValueError:
        return None


@app.post("/api/shares")
def create_share():
    data = request.get_json(silent=True) or {}

    # Reject anything beyond the four approved fields, so the server cannot
    # quietly start receiving more than the student was shown.
    if set(data) != SHARE_FIELDS:
        return error("A share must contain exactly: code, category, period_start, period_end.", 400)

    code, category = data["code"], data["category"]
    if not isinstance(code, str) or not CODE_RE.match(code):
        return error("Invalid pairing code.", 400)
    if category not in CATEGORIES:
        return error("Unknown category.", 400)

    start, end = parse_day(data["period_start"]), parse_day(data["period_end"])
    if not start or not end or start > end or (end - start).days > MAX_SHARE_DAYS:
        return error("Invalid date range.", 400)

    if not run(f"SELECT 1 FROM pairings WHERE code = {P}", (code,), fetch=True):
        return error("This pairing code isn't registered. Create a new one.", 404)

    if run(f"""SELECT 1 FROM shares WHERE code = {P} AND category = {P}
            AND period_start = {P} AND period_end = {P}""",
        (code, category, start.isoformat(), end.isoformat()), fetch=True):
        return jsonify({"status": "already shared"}), 200

    run(f"""INSERT INTO shares (code, category, period_start, period_end, received_on)
            VALUES ({P}, {P}, {P}, {P}, {P})""",
        (code, category, start.isoformat(), end.isoformat(), now_utc()))
    return jsonify({"status": "saved"}), 201


@app.get("/api/health")
def health():
    try:
        run("SELECT 1")
        return jsonify({"status": "online", "storage": "postgres" if USE_PG else "sqlite"})
    except Exception as e:
        return jsonify({"status": "error", "detail": str(e)}), 500


# ── Parent pages ──────────────────────────────────────────────────────────────

STYLE = """
body{font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 20px;color:#1f2937;line-height:1.5}
h1{font-size:1.5rem;margin-bottom:4px} .sub{color:#6b7280;margin-top:0}
form{margin:20px 0} input[type=text]{font-size:1.2rem;letter-spacing:.15em;text-transform:uppercase;padding:10px;width:220px;border:1px solid #d1d5db;border-radius:6px}
button{font-size:1rem;padding:10px 16px;border:0;border-radius:6px;background:#1f2937;color:#fff;cursor:pointer}
button.ghost{background:none;color:#b91c1c;border:1px solid #b91c1c}
.card{border:1px solid #e5e7eb;border-radius:8px;padding:14px 16px;margin:12px 0}
.cat{font-weight:700;font-size:1.1rem} .meta{color:#6b7280;font-size:.9rem}
.err{color:#b91c1c} .note{background:#f3f4f6;border-radius:8px;padding:12px 16px;font-size:.9rem}
"""


def page(body, status=200):
    html = f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MindShield for Parents</title><style>{STYLE}</style></head>
<body><h1>MindShield for Parents</h1>
<p class="sub">See the dark-pattern category your student chose to share with you.</p>
{body}</body></html>"""
    return html, status, {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}


def code_form(message=""):
    msg = f'<p class="err">{escape(message)}</p>' if message else ""
    return f"""
<form method="post" action="/view">
  <label for="code">Pairing code from your student's MindShield extension</label><br>
  <input id="code" name="code" type="text" maxlength="8" autocomplete="off" required>
  <button type="submit">View</button>
</form>{msg}
<div class="note">This page only ever receives one thing: the most serious type of
dark pattern your student ran into over a week, and only after they press
"Approve and send". It never receives which websites they visited, what was on
those pages, or how often.</div>"""


def fmt_day(s):
    d = date.fromisoformat(s)
    return f"{d:%b} {d.day}, {d.year}"   # works on Windows too, unlike %-d


@app.get("/")
def home():
    return page(code_form())


@app.post("/view")
def view():
    ip = client_ip()
    if too_many_failures(ip):
        return page(code_form("Too many incorrect codes. Try again in 10 minutes."), 429)

    code = (request.form.get("code") or "").strip().upper()
    if not CODE_RE.match(code) or not run(f"SELECT 1 FROM pairings WHERE code = {P}", (code,), fetch=True):
        record_failure(ip)
        return page(code_form("That code wasn't found. Check it with your student."), 404)

    rows = run(f"""SELECT category, period_start, period_end, received_on FROM shares
                   WHERE code = {P} ORDER BY received_on DESC LIMIT 20""", (code,), fetch=True)

    if rows:
        cards = "".join(f"""
<div class="card">
  <div class="cat">{escape(cat)}</div>
  <div>{escape(CATEGORIES.get(cat, ""))}</div>
  <div class="meta">Week of {fmt_day(s)} – {fmt_day(e)} · shared {escape(recv[:10])}</div>
</div>""" for cat, s, e, recv in rows)
        body = f"<h2>Shared with you</h2>{cards}"
    else:
        body = "<p>Paired. Nothing has been shared yet. Shares appear here after your student approves one.</p>"

    forget = f"""
<form method="post" action="/forget" onsubmit="return confirm('Delete this code and everything shared under it?')">
  <input type="hidden" name="code" value="{escape(code)}">
  <button class="ghost" type="submit">Delete this code and all its shares</button>
</form>"""
    return page(body + forget + '<p><a href="/">Enter a different code</a></p>')


@app.post("/forget")
def forget():
    code = (request.form.get("code") or "").strip().upper()
    if CODE_RE.match(code):
        run(f"DELETE FROM shares WHERE code = {P}", (code,))
        run(f"DELETE FROM pairings WHERE code = {P}", (code,))
    return page("<p>Deleted. The extension will need a new pairing code to share again.</p>"
                '<p><a href="/">Back</a></p>')


init_db()

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5001)), debug=False)
