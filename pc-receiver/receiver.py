"""
Snap Jewel Stream - Shop PC photo receiver.

Phones running the photo app send every saved photo here; it is written into an
INBOX folder (not the Prime ERP folder). You check the inbox and move photos into the
Prime photos folder yourself.

Two local servers, both bound to this PC only (127.0.0.1):
  * Phone API   127.0.0.1:8765  -> exposed to phones over HTTPS by `tailscale serve`
  * Admin page  127.0.0.1:8766  -> open http://localhost:8766 on this PC only
                                   (add phones / show QR / remove phones / see log)

Run:  python receiver.py          (first run creates config.json next to this file)
"""
from __future__ import annotations

import csv
import hashlib
import html
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote

HERE = Path(__file__).resolve().parent
CONFIG_PATH = HERE / "config.json"
STATE_PATH = HERE / "state.json"   # phones + which file each photo became
LOG_PATH = HERE / "received.csv"

PHONE_PORT = 8765
ADMIN_PORT = 8766
MAX_BYTES = 40 * 1024 * 1024
# Any name Windows can store, ending in .jpg/.jpeg. Blocks path tricks and reserved characters only.
SAFE_NAME = re.compile(r'^[^<>:"/\\|?*\x00-\x1f.][^<>:"/\\|?*\x00-\x1f]{0,180}\.(jpg|jpeg)$', re.IGNORECASE)
PAIRING_PREFIX = "SJPC1"

DEFAULT_CONFIG = {
    "pc_name": "Shop PC",
    # Photos land here. Keep it separate from the Prime ERP photos folder.
    "inbox_folder": str(Path.home() / "Pictures" / "Jewellery Inbox"),
    # Optional: the real Prime ERP photos folder. Only READ, to warn when a filename
    # already exists there (helps catch wrong tag numbers). Leave "" to skip.
    "prime_photos_folder": "",
    # Leave "" to auto-detect from Tailscale (https://<pc>.<tailnet>.ts.net).
    "public_url": "",
    # A photo deleted on the phone is moved out of the inbox into _deleted\ - but only
    # photos taken within this many hours, so clearing old photos off a phone never
    # touches older files. Set 0 to turn delete-mirroring off.
    "mirror_deletes_hours": 48,
}

lock = threading.Lock()
try:
    sys.stdout.reconfigure(line_buffering=True)  # type: ignore[attr-defined]
except Exception:
    pass


# ---------------- config / state ----------------

def load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except json.JSONDecodeError:
        backup = path.with_suffix(f".broken-{int(time.time())}.json")
        shutil.copy2(path, backup)
        print(f"WARNING: {path.name} was unreadable, copied to {backup.name} and starting fresh.")
        return default


def save_json(path: Path, data) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


config = {**DEFAULT_CONFIG, **load_json(CONFIG_PATH, {})}
if not CONFIG_PATH.exists():
    save_json(CONFIG_PATH, config)
state = load_json(STATE_PATH, {"phones": {}, "photos": {}})
state.setdefault("phones", {})
state.setdefault("photos", {})

INBOX = Path(config["inbox_folder"])
INBOX.mkdir(parents=True, exist_ok=True)
PRIME = Path(config["prime_photos_folder"]) if config.get("prime_photos_folder") else None


def detect_public_url() -> str:
    if config.get("public_url"):
        return config["public_url"].rstrip("/")
    try:
        out = subprocess.run(["tailscale", "status", "--json"], capture_output=True, text=True, timeout=8)
        dns = json.loads(out.stdout)["Self"]["DNSName"].rstrip(".")
        if dns:
            return f"https://{dns}"
    except Exception:
        pass
    return ""


PUBLIC_URL = detect_public_url()


LOG_COLUMNS = ["time", "phone", "filename_from_phone", "saved_as", "note"]
recent_rows: list[dict] = []   # in-memory copy for the admin page, so it works even if the CSV is locked
pending_rows: list[list[str]] = []


def log_row(phone: str, filename: str, saved_as: str, note: str) -> None:
    row = [datetime.now().strftime("%Y-%m-%d %H:%M:%S"), phone, filename, saved_as, note]
    recent_rows.append(dict(zip(LOG_COLUMNS, row)))
    del recent_rows[:-200]
    pending_rows.append(row)
    try:
        new = not LOG_PATH.exists()
        with LOG_PATH.open("a", newline="", encoding="utf-8-sig") as f:
            w = csv.writer(f)
            if new:
                w.writerow(LOG_COLUMNS)
            w.writerows(pending_rows)
        pending_rows.clear()
    except OSError:
        # Usually received.csv is open in Excel. The photo is already saved; rows are written later.
        say("(log file is open in another program - log rows will be written when it is closed)")


def say(text: str) -> None:
    """Prints without ever crashing on the Windows console (emoji / Hindi names etc.)."""
    try:
        print(text)
    except Exception:
        try:
            print(text.encode("ascii", "replace").decode())
        except Exception:
            pass


def recent_log(limit=60):
    """CSV rows plus any rows still waiting to be written (CSV locked). Falls back to memory."""
    try:
        if LOG_PATH.exists():
            with LOG_PATH.open(encoding="utf-8-sig") as f:
                rows = list(csv.DictReader(f))
        else:
            rows = []
        rows += [dict(zip(LOG_COLUMNS, r)) for r in pending_rows]
    except OSError:
        rows = list(recent_rows)
    return rows[-limit:][::-1]


# ---------------- saving photos ----------------

def unique_path(folder: Path, name: str) -> Path:
    if not (folder / name).exists():
        return folder / name
    stem, ext = os.path.splitext(name)
    n = 2
    while True:
        candidate = folder / f"{stem} ({n}){ext}"
        if not candidate.exists():
            return candidate
        n += 1


def jpeg_complete(data: bytes) -> bool:
    """A whole JPEG starts with FFD8 and ends with FFD9. A cut-off upload has the
    start but not the end - that is the 'top 20% then grey' photo."""
    return len(data) >= 1000 and data[:2] == b"\xff\xd8" and data.rstrip(b"\x00")[-2:] == b"\xff\xd9"


def file_complete(path: Path) -> bool:
    try:
        with path.open("rb") as f:
            head = f.read(2)
            f.seek(max(0, path.stat().st_size - 64))
            tail = f.read()
        return head == b"\xff\xd8" and tail.rstrip(b"\x00")[-2:] == b"\xff\xd9"
    except OSError:
        return True  # can't tell (file locked) - don't cry wolf


_checked: dict[str, tuple[float, bool]] = {}   # path -> (modified time, complete?)


def damaged_photos(folder: Path | None, limit: int = 50) -> list[str]:
    """JPEGs in a folder that were cut off part-way (half grey). Read only; each
    file is opened once and only again if it changes, so a big Prime folder is cheap."""
    if not folder or not folder.is_dir():
        return []
    bad = []
    try:
        entries = sorted(folder.iterdir())
    except OSError:
        return []
    for p in entries:
        if p.suffix.lower() not in (".jpg", ".jpeg"):
            continue
        try:
            mtime = p.stat().st_mtime
        except OSError:
            continue
        seen = _checked.get(str(p))
        if not seen or seen[0] != mtime:
            seen = (mtime, file_complete(p))
            _checked[str(p)] = seen
        if not seen[1]:
            bad.append(p.name)
            if len(bad) >= limit:
                break
    return bad


def park(path: Path, sub: str) -> Path:
    """Move a file out of the inbox into a sub-folder. Never deletes anything."""
    dest_dir = INBOX / sub
    dest_dir.mkdir(exist_ok=True)
    dest = unique_path(dest_dir, path.name)
    shutil.move(str(path), str(dest))
    return dest


def same_bytes(path: Path, data: bytes) -> bool:
    try:
        return path.stat().st_size == len(data) and path.read_bytes() == data
    except OSError:
        return False


class Conflict(Exception):
    """Another photo already owns this name. Shown on the phone, which keeps the photo."""


def store_photo(phone_key: str, photo_id: str, filename: str, data: bytes, taken_at: int | None = None) -> dict:
    """Writes one photo into the inbox. Returns {savedAs, note}."""
    phone = state["phones"][phone_key]["name"]
    notes = []
    with lock:
        prev = state["photos"].get(photo_id)
        prev_path = INBOX / prev["savedAs"] if prev else None

        # An older version arriving late (a slow retry overtaken by a retake) must
        # never replace the newer photo.
        if prev and taken_at is not None and prev.get("takenAt") is not None and taken_at < prev["takenAt"]:
            say(f"[{datetime.now():%H:%M:%S}] {phone}: ignored an older copy of {filename}")
            return {"ok": True, "savedAs": prev["savedAs"], "note": "older copy ignored"}

        target = None
        if prev_path and prev_path.exists():
            if prev.get("filename", prev["savedAs"]) == filename:
                target = prev_path  # same photo again: replace it in place
                notes.append("sent again (same photo)" if same_bytes(prev_path, data) else "retake, replaced")
            else:
                # Same photo renamed on the phone: park the old file instead of leaving two copies.
                park(prev_path, "_replaced")
                notes.append(f"renamed on phone (was {prev_path.name})")

        if target is None:
            target = INBOX / filename
            if target.exists() and same_bytes(target, data):
                notes.append("sent again (same photo)")
            elif target.exists():
                owner_id, owner = next(((k, v) for k, v in state["photos"].items()
                                        if v.get("savedAs") == filename and k != photo_id), (None, None))
                if owner and owner.get("phoneKey") == phone_key and owner_id in deleted_on_phone.get(phone_key, set()):
                    # the phone deleted the old photo and took this one under the same name
                    park(target, "_deleted")
                    notes.append("replaced a photo deleted on the phone")
                elif owner is None and not file_complete(target):
                    park(target, "_damaged")       # a cut-off file from an older receiver
                    notes.append("replaced a damaged (cut-off) file")
                else:
                    # Never a silent "name (2).jpg": keep a copy aside and tell the phone.
                    who = owner.get("phone") if owner else "someone (file was already in the folder)"
                    (INBOX / "_conflicts").mkdir(exist_ok=True)
                    aside = unique_path(INBOX / "_conflicts", filename)
                    tmp = aside.with_name(aside.name + ".part")
                    tmp.write_bytes(data)
                    os.replace(tmp, aside)
                    log_row(phone, filename, f"_conflicts/{aside.name}", f"DUPLICATE NAME - {filename} was already sent by {who}")
                    say(f"[{datetime.now():%H:%M:%S}] {phone}: DUPLICATE {filename} (already from {who}) - kept in _conflicts")
                    raise Conflict(f"{filename} was already sent by {who}. Check the tag number, then rename or delete this photo.")

        if PRIME and (PRIME / filename).exists():
            notes.append("ALREADY IN PRIME FOLDER")

        tmp = target.with_name(target.name + ".part")
        tmp.write_bytes(data)
        os.replace(tmp, target)

        state["photos"][photo_id] = {"savedAs": target.name, "filename": filename, "phone": phone,
                                     "phoneKey": phone_key, "takenAt": taken_at, "at": int(time.time())}
        state["phones"][phone_key]["lastSeen"] = int(time.time())
        state["phones"][phone_key]["count"] = state["phones"][phone_key].get("count", 0) + 1
        save_json(STATE_PATH, state)

    note = "; ".join(notes)
    log_row(phone, filename, target.name, note)
    say(f"[{datetime.now():%H:%M:%S}] {phone}: {target.name} {('- ' + note) if note else ''}")
    return {"ok": True, "savedAs": target.name, "note": note}


# photo ids each phone reported as deleted in its latest list (this run only)
deleted_on_phone: dict[str, set[str]] = {}


def apply_manifest(phone_key: str, since: int, ids: set[str]) -> dict:
    """
    The phone lists every photo it still has that was taken since `since`. Anything
    this receiver got from that phone in that window and is not on the list was
    deleted on the phone (a wrong category, a bad shot), so its file is moved from
    the inbox to _deleted. Moved, never deleted. Without this a fixed mistake left
    an extra photo behind (45 photos for 44 items).
    """
    hours = float(config.get("mirror_deletes_hours", 48) or 0)
    if hours <= 0:
        return {"ok": True, "moved": []}
    floor = int((time.time() - hours * 3600) * 1000)
    since = max(since, floor)
    phone = state["phones"][phone_key]["name"]
    with lock:
        mine = {pid: rec for pid, rec in state["photos"].items()
                if rec.get("phoneKey") == phone_key and isinstance(rec.get("takenAt"), int)
                and rec["takenAt"] >= since and not rec.get("deletedOnPhone")}
        gone = {pid: rec for pid, rec in mine.items() if pid not in ids}
        deleted_on_phone[phone_key] = set(gone)
        # A phone that lost its storage (app reinstalled) would list nothing: don't
        # empty the inbox for that - a person should look.
        if len(gone) > 10 and len(gone) > len(mine) / 2:
            say(f"{phone}: says {len(gone)} of {len(mine)} recent photos are gone - NOT moving them (app reset?)")
            return {"ok": True, "moved": [], "note": "too many to move automatically"}
        moved = []
        for pid, rec in gone.items():
            path = INBOX / rec["savedAs"]
            if path.exists():
                dest = park(path, "_deleted")
                moved.append(rec["savedAs"])
                log_row(phone, rec.get("filename", rec["savedAs"]), f"_deleted/{dest.name}", "deleted on phone - moved out of inbox")
                say(f"[{datetime.now():%H:%M:%S}] {phone}: {rec['savedAs']} deleted on phone -> _deleted")
            rec["deletedOnPhone"] = int(time.time())
            rec["savedAs"] = f"_deleted/{rec['savedAs']}"
        if gone:
            save_json(STATE_PATH, state)
    return {"ok": True, "moved": moved}


# ---------------- phone API (behind tailscale serve) ----------------

class PhoneAPI(BaseHTTPRequestHandler):
    server_version = "SnapJewelReceiver/1"

    def log_message(self, *args):  # keep the console readable
        pass

    def cors(self):
        origin = self.headers.get("Origin") or "*"
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         "x-api-key, content-type, x-photo-id, x-filename, x-taken-at, x-phone-name, x-size, x-sha256")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")

    def reply(self, code: int, payload: dict):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def phone_key(self):
        key = self.headers.get("x-api-key", "")
        phone = state["phones"].get(key)
        if not key or not phone or phone.get("removed"):
            return None
        return key

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):
        if self.path.split("?")[0] != "/api/ping":
            return self.reply(404, {"error": "Not found"})
        if not self.phone_key():
            return self.reply(401, {"error": "This phone is not paired (or was removed) - scan a new QR code."})
        self.reply(200, {"ok": True, "pcName": config["pc_name"]})

    def do_POST(self):
        path = self.path.split("?")[0]
        key = self.phone_key()
        if not key:
            return self.reply(401, {"error": "This phone is not paired (or was removed) - scan a new QR code."})
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BYTES:
            return self.reply(413, {"error": "Photo is too large."})
        try:
            data = self.rfile.read(length) if length else b""
        except OSError:
            return  # the phone gave up mid-upload; it will send again
        if len(data) != length:
            # Cut off part-way (phone timed out, Wi-Fi dropped). This is what used to
            # be saved as a half-grey photo. Nothing is written; the phone retries.
            say(f"(an upload was cut off after {len(data)} of {length} bytes - not saved, the phone will resend)")
            return self.reply(409, {"error": "Upload was cut off - sending again."})

        if path == "/api/manifest":
            try:
                body = json.loads(data or b"{}")
                ids = {str(x) for x in body.get("ids", [])}
                since = int(body.get("since", 0))
            except Exception:
                return self.reply(400, {"error": "Bad photo list"})
            return self.reply(200, apply_manifest(key, since, ids))

        if path == "/api/pair":
            try:
                name = str(json.loads(data or b"{}").get("phoneName") or "").strip()[:40]
            except Exception:
                name = ""
            with lock:
                if name:
                    state["phones"][key]["name"] = name
                state["phones"][key]["paired"] = int(time.time())
                save_json(STATE_PATH, state)
            say(f"Phone paired: {state['phones'][key]['name']}")
            return self.reply(200, {"ok": True, "pcName": config["pc_name"]})

        if path == "/api/upload":
            filename = os.path.basename(unquote(self.headers.get("x-filename", ""))).strip()
            photo_id = (self.headers.get("x-photo-id") or "").strip()[:80]
            if not SAFE_NAME.match(filename):
                say(f"REFUSED name from {state['phones'][key]['name']}: {filename!r}")
                return self.reply(400, {"error": "Name has characters Windows can't use in a file name"})
            if not photo_id:
                return self.reply(400, {"error": "Missing photo id."})
            if len(data) < 1000 or data[:2] != b"\xff\xd8":
                say(f"REFUSED {filename}: not a JPEG ({len(data)} bytes)")
                return self.reply(400, {"error": "Saved image is not a JPEG"})
            want_size = self.headers.get("x-size")
            want_sha = (self.headers.get("x-sha256") or "").strip().lower()
            if (want_size and want_size.isdigit() and int(want_size) != len(data)) or \
                    (want_sha and hashlib.sha256(data).hexdigest() != want_sha) or not jpeg_complete(data):
                say(f"(incomplete copy of {filename} arrived - not saved, the phone will resend)")
                return self.reply(409, {"error": f"{filename} arrived incomplete - sending again."})
            try:
                taken_at = int(self.headers.get("x-taken-at") or "")
            except ValueError:
                taken_at = None
            try:
                return self.reply(200, store_photo(key, photo_id, filename, data, taken_at))
            except Conflict as c:
                return self.reply(422, {"error": str(c)})
            except Exception as e:  # never drop the connection: tell the phone what went wrong
                say(f"ERROR saving {filename}: {e}")
                return self.reply(500, {"error": f"PC could not save {filename}: {e}"})

        self.reply(404, {"error": "Not found"})


# ---------------- admin page (this PC only) ----------------

def qr_svg(text: str) -> str:
    try:
        import qrcode
        import qrcode.image.svg
    except ImportError:
        return "<p><b>Install the QR library:</b> <code>pip install qrcode</code> - or paste the code below on the phone.</p>"
    img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=12, border=2)
    return img.to_string(encoding="unicode")


PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>Shop PC photo receiver</title>
<style>body{{font-family:system-ui,Segoe UI,sans-serif;max-width:980px;margin:24px auto;padding:0 16px;color:#222}}
h1{{font-size:22px}} table{{border-collapse:collapse;width:100%;font-size:14px}} td,th{{border-bottom:1px solid #eee;padding:6px;text-align:left}}
.warn{{color:#b00020;font-weight:600}} .box{{border:1px solid #ddd;border-radius:10px;padding:16px;margin:16px 0}}
button{{font-size:15px;padding:8px 14px;border-radius:8px;border:1px solid #888;background:#fff;cursor:pointer}}
.primary{{background:#1a56db;color:#fff;border-color:#1a56db}} code{{word-break:break-all;background:#f4f4f4;padding:2px 4px}}
.qr svg{{width:300px;height:300px}}</style></head><body>
<h1>{pc_name} - photo receiver</h1>
<p>Inbox folder: <code>{inbox}</code> &nbsp; <a href="/open-inbox">Open folder</a></p>
{url_warning}
{damaged}
{qr_block}
<div class="box"><h3>Phones</h3>
<form method="post" action="/add" style="margin-bottom:12px"><input name="name" placeholder="Phone name (optional)">
<button class="primary">Add phone (show QR)</button></form>
<table><tr><th>Name</th><th>Photos</th><th>Last photo</th><th></th></tr>{phones}</table></div>
<div class="box"><h3>Last received</h3>
<table><tr><th>Time</th><th>Phone</th><th>Saved as</th><th>Note</th></tr>{log}</table>
<p><small>Full log: <code>{logpath}</code></small></p></div>
<script>setTimeout(()=>{{if(!document.querySelector('.qr'))location.reload()}},15000)</script>
</body></html>"""


def fmt_time(ts):
    return datetime.fromtimestamp(ts).strftime("%d %b %H:%M") if ts else "-"


def render_admin(new_key: str | None = None) -> str:
    phones = "".join(
        f"<tr><td>{html.escape(p['name'])}</td><td>{p.get('count', 0)}</td><td>{fmt_time(p.get('lastSeen'))}</td>"
        f"<td><form method='post' action='/remove' onsubmit=\"return confirm('Remove this phone? It will stop sending.')\">"
        f"<input type='hidden' name='key' value='{html.escape(k)}'><button>Remove</button></form></td></tr>"
        for k, p in state["phones"].items() if not p.get("removed")
    ) or "<tr><td colspan=4>No phones yet - click Add phone.</td></tr>"
    log = "".join(
        f"<tr><td>{html.escape(r.get('time') or '')}</td><td>{html.escape(r.get('phone') or '')}</td><td>{html.escape(r.get('saved_as') or '')}</td>"
        f"<td class='{'warn' if r.get('note') and r.get('note') not in ('retake, replaced', 'sent again (same photo)') else ''}'>{html.escape(r.get('note') or '')}</td></tr>"
        for r in recent_log() if isinstance(r, dict)
    ) or "<tr><td colspan=4>Nothing yet.</td></tr>"
    url_warning = "" if PUBLIC_URL else (
        "<p class='warn'>Tailscale HTTPS address not found. Install Tailscale, then run "
        "<code>tailscale serve --bg 8765</code>, or set public_url in config.json. Restart this program after.</p>")
    qr_block = ""
    if new_key and PUBLIC_URL:
        code = f"{PAIRING_PREFIX}|{PUBLIC_URL}|{new_key}|{config['pc_name']}"
        qr_block = (f"<div class='box'><h3>Scan with the phone: {html.escape(state['phones'][new_key]['name'])}</h3>"
                    f"<p>In the app: Settings &rarr; Send to shop PC &rarr; Scan QR code.</p>"
                    f"<div class='qr'>{qr_svg(code)}</div><p>Or paste this code:<br><code>{html.escape(code)}</code></p>"
                    f"<p><a href='/'>Done</a></p></div>")
    damaged = ""
    for label, folder in (("inbox", INBOX), ("Prime photos folder", PRIME)):
        bad = damaged_photos(folder)
        if bad:
            damaged += (f"<div class='box warn'>{len(bad)} damaged (cut-off, half grey) photo(s) in the {label}: "
                        f"{html.escape(', '.join(bad))}<br><small>Re-send them from the phone (All Photos &rarr; select "
                        f"&rarr; Send to PC) or retake. In the inbox, a re-sent copy replaces a damaged file by itself.</small></div>")
    return PAGE.format(pc_name=html.escape(config["pc_name"]), inbox=html.escape(str(INBOX)), url_warning=url_warning, damaged=damaged,
                       qr_block=qr_block, phones=phones, log=log, logpath=html.escape(str(LOG_PATH)))


class Admin(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def page(self, body: str, code=200):
        b = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def redirect(self, to="/"):
        self.send_response(303)
        self.send_header("Location", to)
        self.end_headers()

    def same_origin(self):
        origin = self.headers.get("Origin")
        return origin in (None, f"http://localhost:{ADMIN_PORT}", f"http://127.0.0.1:{ADMIN_PORT}")

    def do_GET(self):
        path, _, query = self.path.partition("?")
        if path == "/":
            key = parse_qs(query).get("new", [None])[0]
            return self.page(render_admin(key if key in state["phones"] else None))
        if path == "/open-inbox":
            if sys.platform == "win32":
                os.startfile(INBOX)  # type: ignore[attr-defined]
            return self.redirect()
        self.page("Not found", 404)

    def do_POST(self):
        if not self.same_origin():
            return self.page("Forbidden", 403)
        length = int(self.headers.get("Content-Length") or 0)
        form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode()).items()}
        if self.path == "/add":
            key = secrets.token_urlsafe(24)
            with lock:
                n = sum(1 for p in state["phones"].values() if not p.get("removed")) + 1
                state["phones"][key] = {"name": form.get("name", "").strip()[:40] or f"Phone {n}",
                                        "created": int(time.time()), "count": 0}
                save_json(STATE_PATH, state)
            return self.redirect(f"/?new={key}")
        if self.path == "/remove":
            with lock:
                if form.get("key") in state["phones"]:
                    state["phones"][form["key"]]["removed"] = int(time.time())
                    save_json(STATE_PATH, state)
            return self.redirect()
        self.page("Not found", 404)


def main():
    phone_srv = ThreadingHTTPServer(("127.0.0.1", PHONE_PORT), PhoneAPI)
    admin_srv = ThreadingHTTPServer(("127.0.0.1", ADMIN_PORT), Admin)
    threading.Thread(target=phone_srv.serve_forever, daemon=True).start()
    print(f"Receiver running. Photos go to: {INBOX}")
    print(f"Phone address: {PUBLIC_URL or '(Tailscale HTTPS not detected - see README)'}")
    print(f"Admin page:    http://localhost:{ADMIN_PORT}   (add phones here)")
    if "--no-browser" not in sys.argv:
        threading.Timer(1.0, lambda: webbrowser.open(f"http://localhost:{ADMIN_PORT}")).start()
    try:
        admin_srv.serve_forever()
    except KeyboardInterrupt:
        print("Stopped.")


if __name__ == "__main__":
    main()
