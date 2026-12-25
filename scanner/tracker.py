#!/usr/bin/env python3
"""Helper for a scheduled agent that reads job portals. Standard library only, see README.md.

The agent reads and judges, this script does everything mechanical.
Data format: docs/api.md.
"""
import argparse
import base64
import difflib
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit

# Exit codes
OK, INTERNAL, USAGE, INVALID, REJECTED, OFFLINE, NO_ACCESS = range(7)

TIMEOUT = 30
RETRY_WAITS = (2, 5)
RUN_HOURS = 12  # a started run older than this belongs to an earlier day
MAX_AGE = timedelta(hours=48)
CLOCK_SLACK = timedelta(minutes=10)
SIMILAR = 0.8

OUTCOMES = ("ok", "partial", "old_copy", "failed", "not_checked")
RESULT_FIELDS = ("started_at", "finished_at", "baseline_site_ids", "checks", "postings")
CHECK_FIELDS = ("site_id", "outcome", "checked_at", "content_as_of", "listed_count", "seen", "message")
NEW_NEEDS = ("external_id", "site_id", "institution", "title", "link")
TEXTS = ("unit", "city", "topic", "starts", "contract", "salary", "language", "degree_note", "duplicate_note",
         "note")
POSTING_FIELDS = NEW_NEEDS + TEXTS + (
    "former_id", "detail_link", "posted_on", "deadline_on", "duplicate_of", "rating")
RATING_FIELDS = ("external_id", "topic", "city", "degree_note", "rating")
NOTE_LENGTH = 1000
A_TIME = "a time with offset like 2026-01-31T18:05:00+01:00"
A_DATE = "a real day as YYYY-MM-DD, or null if not stated"
A_LINK = "an address that starts with https:// or http://"

SECRETS = []


class Stop(Exception):
    def __init__(self, code, message, status=None):
        super().__init__(message)
        self.code, self.status = code, status


# ---------- output, files, time ----------

def say(text):
    text = str(text)
    for secret in SECRETS:
        text = text.replace(secret, "***")
    text = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", " ", text)
    print(text.encode("utf-8", "replace").decode("utf-8"))


def quote(value, limit=None):
    """Foreign text on one line, in quotes. Ids are never shortened."""
    text = json.dumps(value, ensure_ascii=False)
    return text if limit is None or len(text) <= limit else text[:limit] + '…"'


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with open(temporary, "wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    try:
        os.replace(temporary, path)
    except OSError:  # some sandboxes forbid renaming
        path.write_bytes(data)


def encode(value):
    return json.dumps(value, ensure_ascii=True).encode("ascii")


def parse_json(data):
    def refuse(name):
        raise ValueError(name + " is not allowed in JSON")
    return json.loads(data, parse_constant=refuse)


def read_json(path):
    try:
        return parse_json(Path(path).read_bytes())
    except FileNotFoundError:
        raise Stop(USAGE, f"{path} does not exist.") from None
    except (OSError, ValueError) as error:
        raise Stop(INVALID, f"{path} cannot be read as JSON: {error}") from None


def work(args, name):
    return args.dir / "work" / name


def read_work(args, name):
    path = work(args, name)
    return read_json(path) if path.exists() else None


def now():
    return datetime.now().astimezone()


def iso(moment):
    return moment.isoformat(timespec="seconds")


def parse_time(value):
    if not isinstance(value, str) or not re.fullmatch(
            r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3}|\.\d{6})?(Z|[+-]\d\d:\d\d)", value):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def is_date(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d\d-\d\d", value):
        return False
    try:
        return bool(date.fromisoformat(value))
    except ValueError:
        return False


def is_text(value):
    return isinstance(value, str) and value.strip() != ""


def is_link(value):
    if not isinstance(value, str) or re.search(r"\s", value):
        return False
    try:
        parts = urlsplit(value)
        return parts.scheme in ("http", "https") and bool(parts.hostname)
    except ValueError:
        return False


# ---------- server ----------

def settings(args):
    names = ("TRACKER_URL", "TRACKER_USER", "TRACKER_PASSWORD", "TRACKER_API_KEY")
    path = Path(args.env) if args.env else Path(__file__).resolve().parent / "tracker.env"
    values = {}
    if path.exists():
        if path.stat().st_mode & 0o077:
            say(f"Warning: other users of this computer can read {path}. Run: chmod 600 {path}")
        for number, line in enumerate(path.read_text("utf-8").splitlines(), 1):
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            name, equals, value = line.partition("=")
            if not equals:
                raise Stop(USAGE, f"{path}, line {number}: expected NAME=value.")
            value = value.strip()
            if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            values[name.strip()] = value
    elif args.env:
        raise Stop(USAGE, f"{path} does not exist.")
    values = {name: os.environ.get(name) or values.get(name, "") for name in names}
    missing = [name for name in names if not values[name]]
    if missing:
        raise Stop(USAGE, f"Missing settings: {', '.join(missing)}. Set them in the environment or in {path}.")

    url, user, password, key = (values[name] for name in names)
    token = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    SECRETS[:] = [token, key, password]
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        host = None
    local = host in ("127.0.0.1", "localhost")
    if not host or not (parts.scheme == "https" or parts.scheme == "http" and local) \
            or "@" in parts.netloc or parts.query or parts.fragment:
        raise Stop(USAGE, "TRACKER_URL must look like https://tracker.example.org. "
                          "http is only allowed for localhost, a user name inside the address is not.")
    if ":" in user:
        raise Stop(USAGE, "TRACKER_USER must not contain a colon.")
    if not re.fullmatch(r"[\x21-\x7e]{32,}", key):
        raise Stop(USAGE, "TRACKER_API_KEY must have at least 32 characters, without spaces.")
    return {"url": url.rstrip("/"), "local": local, "headers": {
        "Authorization": "Basic " + token, "X-API-Key": key,
        "Accept": "application/json", "User-Agent": "tracker.py"}}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect could carry the credentials to another server."""
    def redirect_request(self, *args, **kwargs):
        return None


def request(config, method, path, body=None):
    """Returns the JSON answer (None if it is not JSON). Raises Stop for everything that is not 2xx."""
    headers = dict(config["headers"])
    if body is not None:
        headers["Content-Type"] = "application/json"
    handlers = [NoRedirect()] + ([urllib.request.ProxyHandler({})] if config["local"] else [])
    opener = urllib.request.build_opener(*handlers)
    status, data, problem = None, b"", ""
    for wait in (0,) + RETRY_WAITS:
        time.sleep(wait)
        try:
            sent = urllib.request.Request(config["url"] + path, data=body, headers=headers, method=method)
            try:
                with opener.open(sent, timeout=TIMEOUT) as answer:
                    status, data = answer.status, answer.read()
            except urllib.error.HTTPError as error:
                status, data = error.code, error.read()
        except (OSError, http.client.HTTPException) as error:
            status, problem = None, getattr(error, "reason", None) or error
            continue
        if status not in (502, 503, 504):
            break
    try:
        answer = parse_json(data)
    except ValueError:
        answer = None
    if status is None:
        raise Stop(OFFLINE, f"The server could not be reached: {problem}")
    if 200 <= status < 300:
        return answer

    lines = [f"The server answered {status}."]
    error = answer.get("error") if isinstance(answer, dict) else None
    if isinstance(error, dict):
        lines[0] += f" {error.get('message')}"
        lines += [f"  {d.get('path')}: {d.get('problem')}" for d in error.get("details") or [] if isinstance(d, dict)]
    if 300 <= status < 400:
        lines[0] += " This is a redirect, it was not followed. Check TRACKER_URL."
    if status in (401, 403):
        lines[0] += " Check TRACKER_USER, TRACKER_PASSWORD and TRACKER_API_KEY."
    if status in (400, 409, 413, 415, 422):
        code = REJECTED
    elif status in (401, 403, 404) or status < 400:
        code = NO_ACCESS
    else:
        code = OFFLINE
    raise Stop(code, "\n".join(lines), status)


# ---------- state, start, compare ----------

def load_state(args, needed=True):
    state = read_work(args, "state.json")
    if state is None and needed:
        raise Stop(USAGE, "work/state.json is missing. Run `state` first.")
    return state


def by_id(state):
    """Every current and former id -> posting."""
    return {i: p for p in state["postings"] for i in [p["external_id"], *(p.get("former_ids") or [])]}


def cmd_state(args):
    try:
        state = request(settings(args), "GET", "/api/scanner/state")
        if not isinstance(state, dict) or not all(k in state for k in ("rubric", "sites", "postings")):
            raise Stop(NO_ACCESS, "The answer does not come from the tracker. Check TRACKER_URL.")
    except Stop:
        old = read_work(args, "state.json")
        if old:
            say(f"No new state. work/state.json of {old.get('today')} is still there, go on with it.")
        raise
    write(work(args, "state.json"), encode(state))
    say(f"State of {state.get('today')} saved to work/state.json.")
    say(f"Active sites: {len(state['sites'])}")
    for site in state["sites"]:
        read = f"last read {site['last_ok_on']}, {site.get('last_count')} listed" if site.get("last_ok_on") \
            else "never read"
        notes = " | has scanner_notes" if site.get("scanner_notes") else ""
        say(f"  {site['id']}  {site['name']} | {' '.join(site['urls'])} | {read}{notes}")
    waiting = sum(bool(p.get("needs_rating")) for p in state["postings"])
    say(f"Tracked postings: {len(state['postings'])}. Need a rating: {waiting}.")
    return OK


def cmd_start(args):
    run = {"id": str(uuid.uuid4()), "started_at": iso(now())}
    write(work(args, "run.json"), encode(run))
    say(f"Run {run['id']} started.")
    try:
        request(settings(args), "PUT", f"/api/scanner/runs/{run['id']}", encode({"started_at": run["started_at"]}))
    except Stop as stop:
        say(stop)
        say("The server does not know about this run yet. Go on with the scan, "
            "`send` keeps the result until it can be delivered.")
    return OK


def current_run(args):
    run = read_work(args, "run.json")
    if run and now() - parse_time(run["started_at"]) < timedelta(hours=RUN_HOURS):
        return run
    return None


def similar(a, b):
    """0 to 1. Word order and an added second gender form do not matter."""
    a, b = (sorted(set(re.findall(r"\w+", title.casefold()))) for title in (a, b))
    if a and b and (set(a) <= set(b) or set(b) <= set(a)):
        return 1.0
    return difflib.SequenceMatcher(None, " ".join(a), " ".join(b), autojunk=False).ratio()


def compare(state, site_id, rows):
    """Pure comparison of the rows on the page with the tracked postings of the site."""
    ids, page, found = by_id(state), set(), {"new": [], "renamed": [], "changed": [], "gone": []}
    unknown = []
    for row in rows:
        posting = ids.get(row["external_id"])
        if posting is None:
            unknown.append(row)
            continue
        page.add(posting["external_id"])
        deadline = posting.get("deadline_on")
        if row.get("deadline_on", deadline) != deadline:
            found["changed"].append((posting["external_id"], "deadline_on", deadline, row["deadline_on"]))
        if row["title"].split() != posting["title"].split():
            found["changed"].append((posting["external_id"], "title", posting["title"], row["title"]))
    gone = [p for p in state["postings"]
            if p["site_id"] == site_id and p.get("listed") and p["external_id"] not in page]
    for row in unknown:
        scored = [(similar(row["title"], p["title"]), p) for p in gone]
        candidates = [p for score, p in sorted(scored, key=lambda pair: -pair[0]) if score >= SIMILAR]
        if candidates:
            found["renamed"].append((row, candidates[:3]))
        else:
            found["new"].append(row)
    maybe = [p for _, candidates in found["renamed"] for p in candidates]
    found["gone"] = [p for p in gone if p not in maybe]
    found["seen"] = sorted(page)
    return found


def cmd_compare(args):
    state = load_state(args)
    site = next((s for s in state["sites"] if s["id"] == args.site_id), None)
    if site is None:
        raise Stop(USAGE, f"{args.site_id} is not an active site. "
                          f"Active: {', '.join(str(s['id']) for s in state['sites'])}.")
    rows = read_json(args.rows)
    if not isinstance(rows, list):
        raise Stop(INVALID, f"{args.rows}: expected a list of objects with external_id and title.")
    ids, first, problems = by_id(state), {}, []
    for number, row in enumerate(rows):
        if not isinstance(row, dict) or not is_text(row.get("external_id")) or not is_text(row.get("title")):
            problems.append(f"{number}: expected an object with external_id and title, both not empty.")
            continue
        if row.get("deadline_on") is not None and not is_date(row["deadline_on"]):
            problems.append(f"{number}.deadline_on: {quote(row['deadline_on'], 60)}. Expected: {A_DATE}.")
        if row["external_id"] in first:
            problems.append(f"{number}.external_id: same id as row {first[row['external_id']]}. "
                            "Expected: one row per position, add #2 to the id of the second one.")
        first.setdefault(row["external_id"], number)
        owner = ids.get(row["external_id"])
        if owner and owner["site_id"] != args.site_id:
            problems.append(f"{number}.external_id: this id belongs to site {owner['site_id']}.")
    if problems:
        raise Stop(INVALID, "\n".join(problems))

    found = compare(state, args.site_id, rows)
    run = current_run(args)
    if run:
        write(work(args, f"seen-{args.site_id}.json"),
              encode({"run_id": run["id"], "rows": len(rows), "seen": found["seen"]}))
    say(f"Site {site['id']} {site['name']}: {len(rows)} on the page, {len(found['seen'])} known, "
        f"{len(found['new'])} new, {len(found['renamed'])} perhaps renamed, {len(found['gone'])} no longer there.")
    if not rows and (site.get("last_count") or 0) >= 5:
        say(f"Careful: the last good check had {site['last_count']}. Read the page again, or do not report it as ok.")

    def line(p):
        deadline = f" | deadline {p['deadline_on']}" if p.get("deadline_on") else ""
        unit = f" | {quote(p['unit'], 80)}" if p.get("unit") else ""
        return f"{quote(p['external_id'])} | {quote(p['title'], 160)}{unit}{deadline}"
    if found["new"]:
        say("New, read these ads:")
        for row in found["new"]:
            say(f"  {line(row)}")
    if found["renamed"]:
        say("Perhaps renamed. Same position: send the new id with former_id. Another position: it is new.")
        for row, candidates in found["renamed"]:
            say(f"  {line(row)}")
            for posting in candidates:
                say(f"    was {line(posting)}")
    if found["changed"]:
        say("Changed, send the new value:")
        for external_id, field, old, new in found["changed"]:
            say(f"  {quote(external_id)} | {field}: {quote(old, 160)} -> {quote(new, 160)}")
    if found["gone"]:
        say("No longer on the page, nothing to send:")
        for posting in found["gone"][:20]:
            say(f"  {line(posting)}")
        if len(found["gone"]) > 20:
            say(f"  and {len(found['gone']) - 20} more. Was the whole page read?")
    if not run:
        say("No run is started, so the seen list was not saved. Run `start`, then compare again.")
    return OK


# ---------- check ----------

class Problems(list):
    def bad(self, path, problem, expected):
        self.append(f"{path}: {problem}. Expected: {expected}.")

    def fields(self, path, value, allowed):
        for field in value:
            if field not in allowed:
                self.bad(f"{path}{field}", "unknown field", f"remove it, allowed are {', '.join(allowed)}")

    def texts(self, path, value, names):
        for field in names:
            if value.get(field) is None:
                continue
            if not is_text(value[field]):
                self.bad(f"{path}.{field}", quote(value[field], 60), "a text, or null if not stated")
            elif field == "note" and len(value[field]) > NOTE_LENGTH:
                self.bad(f"{path}.note", f"{len(value[field])} characters", f"at most {NOTE_LENGTH}")


def check_rating(path, rating, rubric, bad):
    if not isinstance(rating, dict):
        return bad(path, "not a rating", "an object with rubric_version, parts, exclusions and basis")
    for field in rating:
        if field not in ("rubric_version", "parts", "exclusions", "basis"):
            bad(f"{path}.{field}", "unknown field", "remove it")
    if rating.get("basis") not in ("ad_read", "title_only"):
        bad(f"{path}.basis", quote(rating.get("basis"), 60), "ad_read or title_only")
    if type(rating.get("rubric_version")) is not int:
        bad(f"{path}.rubric_version", quote(rating.get("rubric_version"), 60), "a number")
    elif rubric and rating["rubric_version"] != rubric.get("version"):
        bad(f"{path}.rubric_version", str(rating["rubric_version"]), str(rubric.get("version")))
    parts = rating.get("parts")
    if not isinstance(parts, dict):
        bad(f"{path}.parts", "missing or not an object", "one entry per part of the rubric")
        parts = {}
    levels = {p["key"]: [x["key"] for x in p["levels"]] for p in rubric["parts"]} if rubric else {}
    for key in levels:
        if key not in parts and isinstance(rating.get("parts"), dict):
            bad(f"{path}.parts.{key}", "missing", f"level (one of {', '.join(levels[key])}) and reason")
    for key, part in parts.items():
        if rubric and key not in levels:
            bad(f"{path}.parts.{key}", "not in the rubric", f"only {', '.join(levels)}")
            continue
        if not isinstance(part, dict) or set(part) != {"level", "reason"}:
            bad(f"{path}.parts.{key}", "wrong fields", "exactly level and reason")
            continue
        if rubric and part["level"] not in levels[key]:
            bad(f"{path}.parts.{key}.level", quote(part["level"], 60), f"one of {', '.join(levels[key])}")
        if not is_text(part["reason"]):
            bad(f"{path}.parts.{key}.reason", "empty", "one short sentence")
    exclusions = rating.get("exclusions")
    if not isinstance(exclusions, list):
        return bad(f"{path}.exclusions", "missing or not a list", "a list, [] if none applies")
    allowed = [e["key"] for e in rubric["exclusions"]] if rubric else None
    for i, key in enumerate(exclusions):
        if allowed is not None and key not in allowed or key in exclusions[:i]:
            bad(f"{path}.exclusions.{i}", quote(key, 60), f"each at most once, from {', '.join(allowed or [])}")


def check_result(result, state):
    """Returns (problems, warnings). Without a state the ids, sites and rubric keys cannot be checked."""
    problems, warnings = Problems(), []
    bad, fields = problems.bad, problems.fields
    fields("", result, RESULT_FIELDS)
    started, finished = parse_time(result["started_at"]), parse_time(result["finished_at"])
    for field in ("baseline_site_ids", "checks", "postings"):
        if not isinstance(result.get(field), list):
            bad(field, "missing or not a list", "a list")
    checks, postings, baseline = ([] if not isinstance(result.get(f), list) else result[f]
                                  for f in ("checks", "postings", "baseline_site_ids"))
    sites = {s["id"]: s for s in state["sites"]} if state else None
    known = by_id(state) if state else {}
    rubric = state["rubric"] if state else None

    def check_site(path, site_id):
        if type(site_id) is not int:
            bad(path, quote(site_id, 60), "the number of a site")
        elif sites is not None and site_id not in sites:
            bad(path, f"{site_id} is not an active site", f"one of {', '.join(map(str, sites))}")
        else:
            return True

    for i, site_id in enumerate(baseline):
        if check_site(f"baseline_site_ids.{i}", site_id) and sites and sites[site_id].get("last_ok_on"):
            warnings.append(f"baseline_site_ids.{i}: site {site_id} was read before. "
                            "Its new postings will not be shown as new.")

    sent = {}  # postings of this result by id
    for i, posting in enumerate(postings):
        if not isinstance(posting, dict) or not is_text(posting.get("external_id")):
            bad(f"postings.{i}.external_id", "missing or empty", "the id of the posting")
        elif posting["external_id"] in sent:
            bad(f"postings.{i}.external_id", "the same id twice", "one entry per posting")
        else:
            sent[posting["external_id"]] = (i, posting)

    seen_at = {}  # site -> ids, only for sites that were read
    renamed = {p["former_id"] for _, p in sent.values() if is_text(p.get("former_id"))}
    for i, check in enumerate(checks):
        path = f"checks.{i}"
        if not isinstance(check, dict):
            bad(path, "not an object", "an object per site")
            continue
        fields(path + ".", check, CHECK_FIELDS)
        site_id, outcome = check.get("site_id"), check.get("outcome")
        if not check_site(f"{path}.site_id", site_id):
            continue
        if site_id in seen_at:
            bad(f"{path}.site_id", f"site {site_id} twice", "one check per site")
        seen_at[site_id] = None
        if outcome not in OUTCOMES:
            bad(f"{path}.outcome", quote(outcome, 60), f"one of {', '.join(OUTCOMES)}")
        checked, content = (parse_time(check.get(f)) for f in ("checked_at", "content_as_of"))
        if checked is None and (outcome != "not_checked" or check.get("checked_at") is not None):
            bad(f"{path}.checked_at", quote(check.get("checked_at"), 60), A_TIME)
        if content is None and check.get("content_as_of") is not None:
            bad(f"{path}.content_as_of", quote(check["content_as_of"], 60), A_TIME + ", or null if unknown")
        if checked and started - checked > timedelta(hours=RUN_HOURS):
            bad(f"{path}.checked_at", "long before this run", "a check of this run, is this an old result file?")
        if checked and checked - finished > CLOCK_SLACK:
            bad(f"{path}.checked_at", "after finished_at", "a time during the run")
        if content and content - min(checked or finished, finished) > CLOCK_SLACK:
            bad(f"{path}.content_as_of", "after checked_at", "the time the content is from")
        if outcome == "ok":
            advice = "read the page again in the browser, or use outcome old_copy"
            if check.get("content_as_of") is None:
                bad(f"{path}.content_as_of", "missing, so ok is not proven", advice)
            elif checked and content and checked - content > MAX_AGE:
                bad(f"{path}.content_as_of", "more than 48 hours before checked_at", advice)
        count, seen = check.get("listed_count"), check.get("seen")
        if count is None and outcome in ("ok", "partial") or \
                count is not None and (type(count) is not int or count < 0):
            bad(f"{path}.listed_count", quote(count, 60), "how many positions are on the page")
        elif outcome == "ok" and count == 0 and sites and (sites[site_id].get("last_count") or 0) >= 5:
            bad(f"{path}.listed_count", f"0, but the last good check had {sites[site_id]['last_count']}",
                "read the page again, or use outcome partial")
        if check.get("message") is not None and not is_text(check["message"]):
            bad(f"{path}.message", quote(check["message"], 60), "a short text or null")
        if not isinstance(seen, list) or not all(is_text(s) for s in seen):
            bad(f"{path}.seen", "missing or not a list of ids", "run `compare` for this site, or list the ids")
            continue
        if type(count) is int and 0 <= count < len(seen):
            bad(f"{path}.listed_count", f"{count} is less than the {len(seen)} ids in seen", "at least that many")
        if outcome in ("ok", "partial"):
            seen_at[site_id] = set(seen)
        for j, external_id in enumerate(seen):
            where, owner = f"{path}.seen.{j}", known.get(external_id)
            if external_id in seen[:j]:
                bad(where, "the same id twice", "each id once")
            elif external_id in renamed:
                bad(where, "this posting gets a new id in postings", "the new id")
            elif external_id in sent:
                entry = sent[external_id][1]
                owner = owner or known.get(str(entry.get("former_id")))
                site = entry.get("site_id", owner and owner["site_id"])
                if site != site_id:
                    bad(where, f"this posting belongs to site {site}", "only ids of this site")
            elif owner is None:
                if state:
                    bad(where, f"nobody knows {quote(external_id)}",
                        "an id from work/state.json, or a new posting in postings")
            elif owner["external_id"] != external_id:
                bad(where, "this is a former id", quote(owner["external_id"]))
            elif owner["site_id"] != site_id:
                bad(where, f"this posting belongs to site {owner['site_id']}", "only ids of this site")
    for site_id in sites or ():
        if site_id not in seen_at:
            bad("checks", f"site {site_id} ({sites[site_id]['name']}) is missing",
                "one check for every active site, outcome not_checked if it was not read")

    institutions = {p.get("institution") for p in state["postings"]} if state else set()
    for external_id, (i, posting) in sent.items():
        path = f"postings.{i}"
        fields(path + ".", posting, POSTING_FIELDS)
        owner, former = known.get(external_id), posting.get("former_id")
        if former is not None:
            source = known.get(former) if isinstance(former, str) else None
            if former == external_id or not is_text(former) or state and source is None:
                bad(f"{path}.former_id", quote(former), "the old id of a tracked posting, or null")
            elif owner and owner is not source:
                bad(f"{path}.external_id", "already belongs to another tracked posting", "an unused id")
            owner = owner or source
        elif owner and owner["external_id"] != external_id:
            bad(f"{path}.external_id", "this is a former id", quote(owner["external_id"]))
        is_new = bool(state) and owner is None and former is None
        for field in NEW_NEEDS:
            if field not in posting and is_new:
                bad(f"{path}.{field}", "missing", "needed for a new posting")
        for field in ("institution", "title"):
            if field in posting and not is_text(posting[field]):
                bad(f"{path}.{field}", quote(posting[field], 60), "a text that is not empty")
        problems.texts(path, posting, TEXTS)
        for field in ("link", "detail_link"):
            if field in posting and not is_link(posting[field]) and not (
                    field == "detail_link" and posting[field] is None):
                bad(f"{path}.{field}", quote(posting[field], 60), A_LINK)
        for field in ("posted_on", "deadline_on"):
            if posting.get(field) is not None and not is_date(posting[field]):
                bad(f"{path}.{field}", quote(posting[field], 60), A_DATE)
        site_id = posting.get("site_id", owner and owner["site_id"])
        if "site_id" in posting and check_site(f"{path}.site_id", site_id) and owner and owner["site_id"] != site_id:
            bad(f"{path}.site_id", f"this posting belongs to site {owner['site_id']}", "leave it out")
        if (is_new or former) and type(site_id) is int and seen_at.get(site_id) is not None \
                and external_id not in seen_at[site_id]:
            bad(f"{path}.external_id", f"not in seen of site {site_id}", "add it there, seen includes the new ones")

        target = posting.get("duplicate_of")
        if target is not None:
            other = known.get(target) if isinstance(target, str) else None
            entry = sent.get(target, (0, {}))[1] if isinstance(target, str) else {}
            if not is_text(target) or target == external_id or state and not other and not entry:
                bad(f"{path}.duplicate_of", quote(target), "the id of another tracked or new posting, or null")
            elif other and not entry and other["external_id"] != target:
                bad(f"{path}.duplicate_of", "this is a former id", quote(other["external_id"]))
            elif entry.get("duplicate_of", other and other.get("duplicate_of")):
                bad(f"{path}.duplicate_of", "this posting is a duplicate itself",
                    quote(entry.get("duplicate_of", other and other.get("duplicate_of"))))
            if owner and any(p.get("duplicate_of") == owner["external_id"] for p in state["postings"]
                             if "duplicate_of" not in sent.get(p["external_id"], (0, {}))[1]):
                bad(f"{path}.duplicate_of", "other postings are duplicates of this one", "null")
        if posting.get("rating") is not None:
            check_rating(f"{path}.rating", posting["rating"], rubric, bad)
        elif is_new and target is None:
            warnings.append(f"{path}: new without a rating.")
        if state and is_text(posting.get("institution")) and posting["institution"] not in institutions:
            warnings.append(f"{path}.institution: {quote(posting['institution'], 80)} is not used yet. "
                            "Check the spelling, it will be created.")
    if not state:
        warnings.append("work/state.json is missing: sites, ids and rating keys were not checked.")
    return problems, warnings


def check_ratings(data, state):
    problems, known, rated = Problems(), by_id(state), set()
    if not isinstance(data, dict) or not isinstance(data.get("ratings"), list) or not data["ratings"]:
        problems.bad("ratings", "missing or empty", 'an object like {"ratings": [{"external_id": "", "rating": {}}]}')
        return problems
    problems.fields("", data, ("ratings",))
    for i, entry in enumerate(data["ratings"]):
        path = f"ratings.{i}"
        if not isinstance(entry, dict) or not is_text(entry.get("external_id")):
            problems.bad(f"{path}.external_id", "missing or empty", "the id of a tracked posting")
            continue
        problems.fields(path + ".", entry, RATING_FIELDS)
        posting = known.get(entry["external_id"])
        if posting is None:
            problems.bad(f"{path}.external_id", f"nobody knows {quote(entry['external_id'])}",
                         "an id from work/state.json")
        elif posting["external_id"] in rated:
            problems.bad(f"{path}.external_id", "the same posting twice", "one entry per posting")
        else:
            rated.add(posting["external_id"])
        problems.texts(path, entry, ("topic", "city", "degree_note"))
        check_rating(f"{path}.rating", entry.get("rating"), state["rubric"], problems.bad)
    return problems


def cmd_rate(args):
    state = load_state(args)
    if not state["rubric"]:
        raise Stop(USAGE, "work/state.json has no rubric. Set one up in the app, then run `state` again.")
    data = read_json(args.ratings)
    if show_check(check_ratings(data, state), []) != OK:
        return INVALID
    try:
        answer = request(settings(args), "PUT", "/api/scanner/ratings", encode(data))
        if not isinstance(answer, dict) or "updated" not in answer:
            raise Stop(NO_ACCESS, "The answer does not come from the tracker. Check TRACKER_URL.")
    except Stop:
        say(f"Do not count on these ratings being stored. Run `rate {args.ratings}` again, it is safe to repeat.")
        raise
    say(f"{answer['updated']} postings rated.")
    return OK


def load_result(args):
    """The result file, completed with everything the script knows better than the agent:
    the two times of the run, and seen and listed_count from `compare`."""
    result = read_json(args.result)
    if not isinstance(result, dict):
        raise Stop(INVALID, f"{args.result}: expected an object with {', '.join(RESULT_FIELDS)}.")
    run = current_run(args)
    if not run:
        raise Stop(USAGE, f"No run was started in the last {RUN_HOURS} hours. Run `start`, then try again.")
    result["started_at"] = run["started_at"]
    result["finished_at"] = iso(now())
    result.setdefault("baseline_site_ids", [])
    result.setdefault("postings", [])
    state = load_state(args, needed=False)
    site_of = {p["external_id"]: p["site_id"] for p in state["postings"]} if state else {}
    postings = [p for p in result["postings"] if isinstance(p, dict) and is_text(p.get("external_id"))] \
        if isinstance(result["postings"], list) else []
    for check in result["checks"] if isinstance(result.get("checks"), list) else []:
        if not isinstance(check, dict):
            continue
        for field in ("checked_at", "content_as_of", "message"):
            check.setdefault(field, None)
        site_id = check.get("site_id")
        page = read_work(args, f"seen-{site_id}.json") if type(site_id) is int else None
        if page and page["run_id"] == run["id"]:
            check.setdefault("listed_count", page["rows"])
            if "seen" not in check:
                check["seen"] = page["seen"] + [
                    p["external_id"] for p in postings if p["external_id"] not in site_of
                    and p.get("site_id", site_of.get(str(p.get("former_id")))) == site_id]
        elif check.get("outcome") not in ("ok", "partial"):
            check.setdefault("seen", [])
        check.setdefault("listed_count", None)
    return run, result, state


def show_check(problems, warnings):
    for warning in warnings:
        say(f"Warning: {warning}")
    for problem in problems:
        say(problem)
    if problems:
        say(f"Problems: {len(problems)}. Fix the file and try again, nothing was sent.")
        return INVALID
    return OK


def cmd_check(args):
    _, result, state = load_result(args)
    code = show_check(*check_result(result, state))
    if code == OK:
        say(f"The result is valid: {len(result['checks'])} sites, {len(result['postings'])} new or changed postings.")
    return code


# ---------- outbox ----------

def is_done(path):
    """True if a .sent or .rejected file next to it belongs to exactly this content."""
    body = path.read_bytes()
    marks = {body, hashlib.sha256(body).hexdigest().encode("ascii")}
    return any(p.exists() and p.read_bytes() in marks
               for p in (path.with_suffix(".sent"), path.with_suffix(".rejected")))


def mark(path, suffix):
    try:
        os.replace(path, path.with_suffix(suffix))
    except OSError:  # renaming can be forbidden, then a marker with the checksum has to do
        path.with_suffix(suffix).write_text(hashlib.sha256(path.read_bytes()).hexdigest(), "ascii")


def deliver(config, path):
    try:
        answer = request(config, "PUT", f"/api/scanner/runs/{path.stem}/result", path.read_bytes())
    except Stop as stop:
        if stop.code == REJECTED:
            mark(path, ".rejected")
        raise
    if not isinstance(answer, dict) or "replayed" not in answer:
        raise Stop(NO_ACCESS, "The answer does not come from the tracker. Check TRACKER_URL.")
    mark(path, ".sent")
    return answer


def remember(args, run_id, result, answer=None, code=OK):
    """Keeps what `report` needs."""
    outcomes = {str(c["site_id"]): c["outcome"] for c in result["checks"]}
    for site in (answer or {}).get("sites") or []:
        if outcomes.get(str(site["id"]), site["outcome"]) != site["outcome"]:
            say(f"The server changed site {site['id']} from {outcomes[str(site['id'])]} "
                f"to {site['outcome']}: {site.get('why')}")
        outcomes[str(site["id"])] = site["outcome"]
    write(work(args, "last.json"), encode(
        {"run_id": run_id, "code": code, "outcomes": outcomes, "new": (answer or {}).get("new", 0)}))


def cmd_send(args):
    run, result, state = load_result(args)
    if show_check(*check_result(result, state)) != OK:
        return INVALID
    path = args.dir / "outbox" / f"{run['id']}.json"
    body = encode(result)
    for old in (path, path.with_suffix(".sent")):
        try:  # sending the same result again must send the same bytes, so keep the first finished_at
            before = parse_json(old.read_bytes())
            if {**before, "finished_at": None} == {**result, "finished_at": None}:
                body, result = old.read_bytes(), before
                break
        except (OSError, ValueError, TypeError):
            pass
    write(path, body)
    try:
        answer = deliver(settings(args), path)
    except Stop as stop:
        say(stop)
        if stop.status != 409:  # then an earlier result of this run is stored, and its report stays right
            remember(args, run["id"], result, code=stop.code)
        if stop.code == REJECTED:
            say("Nothing was stored. " + ("This run was already sent with other content. Run `start`, then send again."
                                          if stop.status == 409 else "Fix the file and run `send` again."))
            return REJECTED
        say(f"The result is kept in {path}.")
        cmd_report(args)
        return stop.code
    remember(args, run["id"], result, answer)
    cmd_report(args)
    return OK


def cmd_flush(args):
    waiting = []
    for path in (args.dir / "outbox").glob("*.json"):
        if not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", path.stem) or is_done(path):
            continue
        try:
            waiting.append((parse_time(parse_json(path.read_bytes())["started_at"]).timestamp(), path))
        except (ValueError, KeyError, TypeError, AttributeError):
            say(f"{path} is damaged and was skipped.")
    if not waiting:
        say("Nothing is waiting in the outbox.")
        return OK
    config, code = settings(args), OK
    for number, (_, path) in enumerate(sorted(waiting)):
        result = parse_json(path.read_bytes())
        try:
            answer = deliver(config, path)
        except Stop as stop:
            say(f"{path.stem}: {stop}")
            if stop.code == REJECTED:
                code = REJECTED
                continue
            say(f"{len(waiting) - number} still waiting.")
            return stop.code
        say(f"{path.stem}: sent.")
        last = read_work(args, "last.json")
        if last and last["run_id"] == path.stem:
            remember(args, path.stem, result, answer)
    return code


# ---------- report ----------

def report_lines(run, last, names):
    if not run:
        return ["Scan skipped", "No scan was started today."]
    if not last or last["run_id"] != run["id"]:
        return ["Scan failed", "The scan started but there is no result.",
                "To do: look at the messages of this run, then start it again."]
    outcomes = last["outcomes"]
    groups = {o: [names.get(i, f"site {i}") for i in outcomes if outcomes[i] == o] for o in OUTCOMES}
    if len(groups["not_checked"]) == len(outcomes):
        return ["Scan skipped", "No site was read.", "To do: make sure the browser is open and connected."]
    if last["code"] == REJECTED:
        return ["Scan failed", "The server did not accept the result. It is kept in the outbox.",
                "To do: look at the messages of this run, then send it again."]
    lines = [f"{text}: {', '.join(groups[outcome])}" for outcome, text in (
        ("failed", "Not readable"), ("old_copy", "Only an old copy"),
        ("partial", "Only partly read"), ("not_checked", "Not checked")) if groups[outcome]]
    todo = []
    if groups["failed"] or groups["partial"]:
        todo.append("open these pages and check if the address changed or a login is needed")
    if groups["old_copy"] or groups["not_checked"]:
        todo.append("make sure the browser is open and connected")
    if last["code"] != OK:
        # 6 lines at most: the headline, this one, the to-do and three for the sites
        lines = lines if len(lines) < 4 else ["Problems: " + "; ".join(lines)]
        lines.insert(0, "The result was not delivered. It is kept and sent with the next `flush`.")
        todo.insert(0, "check that the tracker is running" if last["code"] == OFFLINE
                    else "check the address, login and key in the tracker settings")
    if not lines:
        new = last["new"]
        return ["Scan succeeded", f"{new or 'No'} new position{'' if new == 1 else 's'}."]
    headline = "Scan partly failed" if groups["ok"] or groups["partial"] else "Scan failed"
    return [headline, *lines, f"To do: {'; '.join(todo)}."]


def cmd_report(args):
    state = load_state(args, needed=False)
    names = {str(s["id"]): s["name"] for s in state["sites"]} if state else {}
    for line in report_lines(current_run(args), read_work(args, "last.json"), names):
        say(line)
    return OK


# ---------- command line ----------

def main(argv=None):
    os.umask(0o077)  # the files are private, also on a shared computer
    here = Path(__file__).resolve().parent
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--env", help="file with the settings (default: tracker.env next to this script)")
    shared.add_argument("--dir", type=Path, default=here,
                        help="folder for work/ and outbox/ (default: next to this script)")
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    for name, run, text in (
            ("state", cmd_state, "get the sites, rubric and tracked postings"),
            ("start", cmd_start, "start a run"),
            ("compare", cmd_compare, "compare the rows of a page with the tracked postings"),
            ("check", cmd_check, "check a result file"),
            ("send", cmd_send, "check, save and send a result file"),
            ("rate", cmd_rate, "check and send ratings for tracked postings, without a scan"),
            ("flush", cmd_flush, "send everything that is still waiting"),
            ("report", cmd_report, "print the short technical report")):
        command = commands.add_parser(name, help=text, parents=[shared])
        command.set_defaults(run=run)
        if name == "compare":
            command.add_argument("site_id", type=int)
            command.add_argument("rows")
        if name in ("check", "send"):
            command.add_argument("result")
        if name == "rate":
            command.add_argument("ratings")
    args = parser.parse_args(argv)
    try:
        return args.run(args)
    except Stop as stop:
        say(stop)
        return stop.code
    except Exception as error:  # no traceback: it could show a secret
        place = error.__traceback__
        while place.tb_next:
            place = place.tb_next
        file = Path(place.tb_frame.f_code.co_filename).name
        say(f"Internal error in {file}, line {place.tb_lineno}: {type(error).__name__}: {error}")
        return INTERNAL


if __name__ == "__main__":
    sys.exit(main())
