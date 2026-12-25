"""Run with: python3 -m unittest scanner/test_tracker.py"""
import base64
import contextlib
import copy
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import tracker  # noqa: E402

PASSWORD, KEY = "pass-word-secret", "k" * 20 + "-secret-api-key-" + "9" * 10
TOKEN = base64.b64encode(f"agent:{PASSWORD}".encode()).decode()

RUBRIC = {"version": 1, "strong": 7, "possible": 3.5, "excluded_cap": 3,
          "parts": [{"key": "topic", "name": "Topic", "levels": [
              {"key": "core", "label": "Core", "points": 5}, {"key": "none", "label": "None", "points": 0}]}],
          "exclusions": [{"key": "doctorate_required", "label": "Needs a finished doctorate"}]}


def tracked(external_id, title, site_id=1, **more):
    return {"external_id": external_id, "former_ids": [], "site_id": site_id, "institution": "Example University",
            "unit": None, "title": title, "deadline_on": None, "listed": True, "duplicate_of": None,
            "needs_rating": False, **more}


STATE = {"today": "2026-01-31", "rubric": RUBRIC, "sites": [
    {"id": 1, "name": "Portal A", "urls": ["https://jobs.example.org"], "scanner_notes": "",
     "last_ok_on": "2026-01-30", "last_count": 6},
    {"id": 2, "name": "Portal B", "urls": ["https://b.example.org"], "scanner_notes": "Two pages.", "last_ok_on": None,
     "last_count": None}],
    "postings": [
        tracked("a1", "Doctoral researcher in marine botany (m/f/d)", former_ids=["a0"], deadline_on="2026-02-01"),
        tracked("a2", "Assistant in medieval history (m/f/d)", needs_rating=True),
        tracked("a3", "Lecturer for organic chemistry"),
        tracked("b1", "Doctoral researcher in marine botany", site_id=2, duplicate_of="a1")]}


class Server(BaseHTTPRequestHandler):
    def handle_any(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.server.seen.append((self.command, self.path, dict(self.headers), body))
        answers = self.server.answers
        status, answer, headers = (answers.pop(0) if len(answers) > 1 else answers[0]) if answers else (200, {}, {})
        data = answer if isinstance(answer, bytes) else json.dumps(answer).encode()
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_PUT = do_POST = handle_any

    def log_message(self, *args):
        pass


class Case(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.server = self.new_server()
        patch = mock.patch.multiple(tracker, RETRY_WAITS=(0, 0), TIMEOUT=5)
        patch.start()
        self.addCleanup(patch.stop)
        clean = {k: v for k, v in os.environ.items() if not k.startswith("TRACKER_")}
        environment = mock.patch.dict(os.environ, clean, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.env = self.dir / "tracker.env"
        self.settings(f"http://127.0.0.1:{self.server.server_port}")

    def new_server(self):
        server = HTTPServer(("127.0.0.1", 0), Server)
        server.seen, server.answers = [], []
        threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    def settings(self, url, key=KEY):
        self.env.write_text(f"# test\nTRACKER_URL={url}\nTRACKER_USER=agent\n"
                            f"TRACKER_PASSWORD='{PASSWORD}'\nTRACKER_API_KEY={key}\n")
        self.env.chmod(0o600)

    def offline(self):
        self.settings("http://127.0.0.1:9")

    def online(self):
        self.settings(f"http://127.0.0.1:{self.server.server_port}")

    def run_it(self, *args, code=0):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            result = tracker.main([*map(str, args), "--env", str(self.env), "--dir", str(self.dir)])
        text = output.getvalue()
        for secret in (PASSWORD, KEY, TOKEN):
            self.assertNotIn(secret, text)
        self.assertEqual(result, code, text)
        return text

    def file(self, name, value):
        path = self.dir / name
        path.write_text(json.dumps(value))
        return path

    def ready(self, state=STATE):
        """State saved and run started, without talking to the server."""
        tracker.write(self.dir / "work/state.json", tracker.encode(state))
        self.server.answers = [(201, {}, {})]
        self.run_it("start")
        self.server.seen.clear()
        return json.loads((self.dir / "work/run.json").read_text())["id"]

    def result(self, **more):
        at = tracker.iso(tracker.now())
        return {"checks": [
            {"site_id": 1, "outcome": "ok", "checked_at": at, "content_as_of": at, "listed_count": 3,
             "seen": ["a1", "a2", "a3"], "message": None},
            {"site_id": 2, "outcome": "ok", "checked_at": at, "content_as_of": at, "listed_count": 1,
             "seen": ["b1"], "message": None}], "postings": [], **more}

    def answer(self, new=0, one="ok", two="ok", replayed=False):
        return 200, {"replayed": replayed, "new": new, "changed": 0, "sites": [
            {"id": 1, "outcome": one, "why": None}, {"id": 2, "outcome": two, "why": "content is too old"}]}, {}


NEW = {"external_id": "n1", "site_id": 1, "institution": "Example University",
       "title": "Doctoral researcher in geology", "link": "https://jobs.example.org/n1", "rating": {
           "rubric_version": 1, "parts": {"topic": {"level": "core", "reason": "Fits."}},
           "exclusions": [], "basis": "ad_read"}}


class ServerTest(Case):
    def test_state_sends_both_credentials_and_prints_a_summary(self):
        self.server.answers = [(200, STATE, {})]
        text = self.run_it("state")
        method, path, headers, _ = self.server.seen[0]
        self.assertEqual((method, path), ("GET", "/api/scanner/state"))
        self.assertEqual(headers["Authorization"], "Basic " + TOKEN)
        self.assertEqual(headers["X-Api-Key"], KEY)
        self.assertIn("1  Portal A | https://jobs.example.org | last read 2026-01-30, 6 listed", text)
        self.assertIn("Tracked postings: 4. Need a rating: 1.", text)
        self.assertNotIn("botany", text)
        self.assertEqual(json.loads((self.dir / "work/state.json").read_text()), STATE)

    def test_redirects_are_not_followed(self):
        other = self.new_server()
        for status in (301, 302, 303, 307, 308):
            self.server.answers = [(status, {}, {"Location": f"http://127.0.0.1:{other.server_port}/"})]
            self.assertIn("redirect", self.run_it("state", code=tracker.NO_ACCESS))
        self.assertEqual(other.seen, [])

    def test_only_https_except_localhost(self):
        for url in ("http://tracker.example.org", "ftp://127.0.0.1", "https://agent:x@tracker.example.org",
                    "http://127.0.0.1.example.org", "http://127.0.0.1@example.org", "tracker.example.org"):
            self.settings(url)
            self.assertIn("TRACKER_URL must look like", self.run_it("state", code=tracker.USAGE))

    def test_secrets_stay_out_of_errors(self):
        self.server.answers = [(401, {"error": {"message": f"bad {PASSWORD} {KEY} Basic {TOKEN}"}}, {})]
        self.assertIn("bad *** *** Basic ***", self.run_it("state", code=tracker.NO_ACCESS))
        with mock.patch.object(tracker, "request", side_effect=RuntimeError(f"boom {KEY}")):
            text = self.run_it("state", code=tracker.INTERNAL)
        self.assertIn("RuntimeError: boom ***", text)
        self.assertNotIn("Traceback", text)
        self.settings("https://tracker.example.org", key="short")
        self.assertIn("at least 32", self.run_it("state", code=tracker.USAGE))

    def test_warns_if_others_can_read_the_settings(self):
        self.server.answers = [(200, STATE, {})]
        self.assertNotIn("chmod", self.run_it("state"))
        self.env.chmod(0o644)
        self.assertIn("chmod 600", self.run_it("state"))

    def test_retries_twice_then_gives_up(self):
        self.server.answers = [(503, {}, {}), (502, {}, {}), (200, STATE, {})]
        self.run_it("state")
        self.server.answers = [(504, {}, {})]
        self.server.seen.clear()
        self.run_it("state", code=tracker.OFFLINE)
        self.assertEqual(len(self.server.seen), 3)

    def test_a_foreign_page_is_not_the_tracker(self):
        self.server.answers = [(200, b"<html>Log in</html>", {})]
        self.run_it("state", code=tracker.NO_ACCESS)
        run = self.ready()
        self.server.answers = [(200, b"<html>Log in</html>", {})]
        self.run_it("send", self.file("result.json", self.result()), code=tracker.NO_ACCESS)
        self.assertTrue((self.dir / f"outbox/{run}.json").exists())

    def test_start_goes_on_without_the_server(self):
        self.offline()
        self.assertIn("Go on with the scan", self.run_it("start"))
        self.assertTrue((self.dir / "work/run.json").exists())


class OutboxTest(Case):
    def test_send(self):
        run = self.ready()
        self.server.answers = [self.answer(new=2)]
        text = self.run_it("send", self.file("result.json", self.result()))
        self.assertEqual(text, "Scan succeeded\n2 new positions.\n")
        method, path, headers, body = self.server.seen[0]
        self.assertEqual((method, path, headers["Content-Type"]),
                         ("PUT", f"/api/scanner/runs/{run}/result", "application/json"))
        self.assertEqual(set(json.loads(body)), set(tracker.RESULT_FIELDS))
        self.assertEqual([p.name for p in (self.dir / "outbox").iterdir()], [f"{run}.sent"])

    def test_offline_then_flush_oldest_first_then_repeat(self):
        runs = []
        for hours in (3, 5, 1):  # started this many hours ago
            run = self.ready()
            at = tracker.iso(tracker.now() - timedelta(hours=hours))
            self.file("work/run.json", {"id": run, "started_at": at})
            self.offline()
            text = self.run_it("send", self.file("result.json", self.result()), code=tracker.OFFLINE)
            self.assertIn("The result was not delivered", text)
            self.online()
            runs.append(run)
        self.server.seen.clear()
        self.server.answers = [self.answer(new=1)]
        self.run_it("flush")
        order = [path.split("/")[4] for _, path, _, _ in self.server.seen]
        self.assertEqual(order, [runs[1], runs[0], runs[2]])
        self.assertEqual(self.run_it("report"), "Scan succeeded\n1 new position.\n")
        self.server.seen.clear()
        self.assertIn("Nothing is waiting", self.run_it("flush"))
        self.assertEqual(self.server.seen, [])

    def test_the_same_result_is_sent_with_the_same_bytes(self):
        self.ready()
        result = self.file("result.json", self.result())
        self.offline()
        with mock.patch.object(tracker, "now", return_value=tracker.now() + timedelta(minutes=5)):
            self.run_it("send", result, code=tracker.OFFLINE)
        self.online()
        self.server.answers = [self.answer(replayed=True)]
        for _ in range(2):
            self.run_it("send", result)
        self.assertEqual(self.server.seen[0][3], self.server.seen[1][3])

    def test_marker_if_renaming_is_forbidden(self):
        run = self.ready()
        self.server.answers = [self.answer()]
        with mock.patch.object(tracker.os, "replace", side_effect=PermissionError):
            self.run_it("send", self.file("result.json", self.result()))
        self.assertTrue((self.dir / f"outbox/{run}.json").exists())
        self.assertTrue((self.dir / f"outbox/{run}.sent").exists())
        self.assertIn("Nothing is waiting", self.run_it("flush"))

    def test_422_prints_details_and_a_fixed_file_can_be_sent(self):
        run = self.ready()
        self.server.answers = [(422, {"error": {"code": "invalid", "message": "Not valid", "details": [
            {"path": "postings.0.link", "problem": "host is not allowed"}]}}, {})]
        text = self.run_it("send", self.file("result.json", self.result(postings=[
            {"external_id": "a1", "title": "Changed"}])), code=tracker.REJECTED)
        self.assertIn("postings.0.link: host is not allowed", text)
        self.assertIn("Nothing was stored", text)
        self.assertIn("Scan failed", self.run_it("report"))
        self.assertIn("Nothing is waiting", self.run_it("flush"))
        self.server.answers = [self.answer()]
        self.run_it("send", self.file("result.json", self.result()))
        self.assertTrue((self.dir / f"outbox/{run}.sent").exists())

    def test_invalid_results_are_not_sent(self):
        self.ready()
        text = self.run_it("send", self.file("result.json", {"checks": []}), code=tracker.INVALID)
        self.assertIn("site 1 (Portal A) is missing", text)
        self.assertEqual(self.server.seen, [])
        self.assertFalse((self.dir / "outbox").exists())

    def test_send_needs_a_run_of_today(self):
        run = self.ready()
        self.file("work/run.json", {"id": run, "started_at": tracker.iso(tracker.now() - timedelta(hours=20))})
        self.assertIn("Run `start`", self.run_it("send", self.file("r.json", self.result()), code=tracker.USAGE))


class CompareTest(Case):
    ROWS = [{"external_id": "a0", "title": "Doctoral researcher in marine botany (m/f/d)", "deadline_on": "2026-03-01"},
            {"external_id": "a2-new", "title": "Assistant (m/f/d) in medieval history"},
            {"external_id": "n1", "title": "Doctoral researcher in geology"}]

    def test_compare(self):
        self.ready()
        text = self.run_it("compare", 1, self.file("rows.json", self.ROWS))
        self.assertIn("3 on the page, 1 known, 1 new, 1 perhaps renamed, 1 no longer there", text)
        self.assertRegex(text, r'New, read these ads:\n  "n1" ')
        self.assertRegex(text, r'"a2-new" .*\n    was "a2" ')
        self.assertIn('"a1" | deadline_on: "2026-02-01" -> "2026-03-01"', text)
        self.assertRegex(text, r'nothing to send:\n  "a3" ')

    def test_send_fills_in_the_seen_list(self):
        self.ready()
        self.run_it("compare", 1, self.file("rows.json", self.ROWS))
        result = self.result(postings=[NEW, {"external_id": "a2-new", "former_id": "a2", "title": "Assistant"},
                                       {"external_id": "a3", "salary": "changed but not on the page"}])
        del result["checks"][0]["seen"], result["checks"][0]["listed_count"]
        self.server.answers = [self.answer(new=1)]
        self.run_it("send", self.file("result.json", result))
        check = json.loads(self.server.seen[0][3])["checks"][0]
        self.assertEqual((check["seen"], check["listed_count"]), (["a1", "n1", "a2-new"], 3))

    def test_bad_rows(self):
        self.ready()
        rows = [{"external_id": "x", "title": "One"}, {"external_id": "x", "title": "Two"}, {"title": "Three"},
                {"external_id": "b1", "title": "Four"},
                {"external_id": "y", "title": "Five", "deadline_on": "1.2.2026"}]
        text = self.run_it("compare", 1, self.file("rows.json", rows), code=tracker.INVALID)
        for part in ("same id as row 0", "2: expected", "belongs to site 2", "4.deadline_on"):
            self.assertIn(part, text)
        self.assertIn("not an active site", self.run_it("compare", 9, self.file("rows.json", []), code=tracker.USAGE))
        self.assertIn("Careful", self.run_it("compare", 1, self.file("rows.json", [])))


class CheckTest(Case):
    def problems(self, change, state=STATE):
        result = self.result()
        result.update(started_at=tracker.iso(tracker.now()), finished_at=tracker.iso(tracker.now()),
                      baseline_site_ids=[], postings=[copy.deepcopy(NEW)])
        result["checks"][0]["seen"].append("n1")
        result["checks"][0]["listed_count"] = 4
        change(result)
        problems, _ = tracker.check_result(result, state)
        return "\n".join(problems)

    def test_a_good_result_has_no_problems(self):
        self.assertEqual(self.problems(lambda r: None), "")

    def test_each_mistake_is_named(self):
        old = tracker.iso(tracker.now() - timedelta(hours=49))

        def posting(**fields):
            return lambda r: r["postings"][0].update(fields)

        def check(**fields):
            return lambda r: r["checks"][0].update(fields)

        def rating(**fields):
            return lambda r: r["postings"][0]["rating"].update(fields)

        def existing(**fields):
            return lambda r: r["postings"].append(fields)
        cases = [
            ("checks.0.content_as_of: missing, so ok is not proven", check(content_as_of=None)),
            ("checks.0.content_as_of: more than 48 hours", check(content_as_of=old)),
            ("checks.0.checked_at: long before this run", check(checked_at=old)),
            ("checks.0.outcome", check(outcome="fine")),
            ("checks.0.listed_count: 0, but the last good check had 6", check(listed_count=0, seen=[])),
            ("checks.0.listed_count: 2 is less than the 4 ids", check(listed_count=2)),
            ("checks.0.seen.4: nobody knows \"zz\"", check(seen=["a1", "a2", "a3", "n1", "zz"], listed_count=9)),
            ("checks.0.seen.0: this is a former id. Expected: \"a1\"", check(seen=["a0", "n1"])),
            ("checks.0.seen.0: this posting belongs to site 2", check(seen=["b1", "n1"])),
            ("checks.0.badge: unknown field", check(badge="applied")),
            ("checks: site 2 (Portal B) is missing", lambda r: r["checks"].pop()),
            ("checks.1.site_id: site 1 twice", lambda r: r["checks"][1].update(site_id=1)),
            ("checks.0.site_id: 7 is not an active site", check(site_id=7)),
            ("postings.0.external_id: not in seen of site 1", check(seen=["a1", "a2", "a3"])),
            ("postings.0.badge: unknown field", posting(badge="applied")),
            ("postings.0.link: \"javascript:alert(1)\"", posting(link="javascript:alert(1)")),
            ("postings.0.deadline_on: \"2026-02-30\"", posting(deadline_on="2026-02-30")),
            ("postings.0.title: \"\"", posting(title="")),
            ("postings.0.institution: missing", lambda r: r["postings"][0].pop("institution")),
            ("postings.0.duplicate_of: \"zz\"", posting(duplicate_of="zz")),
            ("postings.0.duplicate_of: this posting is a duplicate itself. Expected: \"a1\"",
             posting(duplicate_of="b1")),
            ("postings.1.duplicate_of: other postings are duplicates", existing(external_id="a1", duplicate_of="a2")),
            ("postings.0.former_id: \"zz\"", posting(former_id="zz")),
            ("postings.1.external_id: this is a former id", existing(external_id="a0", title="X")),
            ("postings.1.external_id: the same id twice", existing(external_id="n1")),
            ("postings.0.rating.parts.topic.level: \"best\". Expected: one of core, none",
             rating(parts={"topic": {"level": "best", "reason": "x"}})),
            ("postings.0.rating.parts.topic: missing", rating(parts={})),
            ("postings.0.rating.exclusions.0: \"other\"", rating(exclusions=["other"])),
            ("postings.0.rating.rubric_version: 2. Expected: 1", rating(rubric_version=2)),
            ("postings.0.rating.basis", rating(basis="guess")),
            ("postings.0.rating.score: unknown field", rating(score=9)),
            ("postings.0.rating: not a rating", posting(rating=[])),
            ("postings.0.note: 1001 characters. Expected: at most 1000", posting(note="x" * 1001)),
            ("postings.0.note: 5", posting(note=5)),
            ("sites: unknown field", lambda r: r.update(sites=[])),
        ]
        for expected, change in cases:
            with self.subTest(expected):
                self.assertIn(expected, self.problems(change))

    def test_an_existing_posting_needs_only_its_id(self):
        self.assertEqual(self.problems(lambda r: r["postings"].append({"external_id": "a1", "salary": None})), "")

    def test_a_note_and_not_rated_yet_are_fine(self):
        self.assertEqual(self.problems(lambda r: r["postings"][0].update(note="x" * 1000, rating=None)), "")
        self.assertEqual(self.problems(lambda r: r["postings"][0].update(note=None)), "")

    def test_wrong_types_never_crash(self):
        for wrong in (None, 5, "x", [], {}, [[]], True):
            for field in tracker.CHECK_FIELDS:
                self.problems(lambda r: r["checks"][0].update({field: wrong}))
            for field in tracker.POSTING_FIELDS:
                self.problems(lambda r: r["postings"][0].update({field: wrong}))
            for field in ("rubric_version", "parts", "exclusions", "basis"):
                self.problems(lambda r: r["postings"][0]["rating"].update({field: wrong}))
            for field in ("checks", "postings", "baseline_site_ids"):
                self.problems(lambda r: r.update({field: wrong}))

    def test_check_command(self):
        self.ready()
        self.assertIn("The result is valid", self.run_it("check", self.file("r.json", self.result())))
        (self.dir / "work/state.json").unlink()
        self.assertIn("were not checked", self.run_it("check", self.file("r.json", self.result())))
        self.assertIn("cannot be read as JSON", self.run_it("check", self.env, code=tracker.INVALID))
        self.assertEqual(self.server.seen, [])


class RateTest(Case):
    def entry(self, external_id="a1", **more):
        return {"external_id": external_id, "topic": "Plants of the sea", "city": None, "degree_note": None,
                "rating": copy.deepcopy(NEW["rating"]), **more}

    def test_rate(self):
        self.ready()
        self.server.answers = [(200, {"updated": 2}, {})]
        data = {"ratings": [self.entry(), self.entry("a2")]}
        self.assertEqual(self.run_it("rate", self.file("ratings.json", data)), "2 postings rated.\n")
        method, path, headers, body = self.server.seen[0]
        self.assertEqual((method, path, headers["X-Api-Key"]), ("PUT", "/api/scanner/ratings", KEY))
        self.assertEqual(json.loads(body), data)

    def test_mistakes_are_named_and_nothing_is_sent(self):
        self.ready()
        wrong_level = self.entry()
        wrong_level["rating"]["parts"]["topic"]["level"] = "best"
        cases = [
            ("ratings: missing or empty", []), ("ratings: missing or empty", {"ratings": []}),
            ('nobody knows "zz"', {"ratings": [self.entry("zz")]}),
            ("ratings.1.external_id: the same posting twice", {"ratings": [self.entry("a1"), self.entry("a0")]}),
            ("ratings.0.rating.parts.topic.level: \"best\"", {"ratings": [wrong_level]}),
            ("ratings.0.rating: not a rating", {"ratings": [self.entry(rating=None)]}),
            ("ratings.0.badge: unknown field", {"ratings": [self.entry(badge="applied")]}),
            ("ratings.0.topic: 5", {"ratings": [self.entry(topic=5)]}),
            ("ratings.0.external_id: missing or empty", {"ratings": [None]}),
        ]
        for expected, data in cases:
            with self.subTest(expected):
                self.assertIn(expected, self.run_it("rate", self.file("r.json", data), code=tracker.INVALID))
        self.assertEqual(self.server.seen, [])

    def test_refused_offline_or_without_state(self):
        file = self.file("ratings.json", {"ratings": [self.entry()]})
        self.assertIn("Run `state` first", self.run_it("rate", file, code=tracker.USAGE))
        self.ready()
        self.server.answers = [(422, {"error": {"message": "Not valid", "details": [
            {"path": "ratings.0.rating", "problem": "wrong"}]}}, {})]
        self.assertIn("ratings.0.rating: wrong", self.run_it("rate", file, code=tracker.REJECTED))
        self.server.answers = [(200, b"<html>Log in</html>", {})]
        self.run_it("rate", file, code=tracker.NO_ACCESS)
        self.offline()
        self.assertIn("safe to repeat", self.run_it("rate", file, code=tracker.OFFLINE))


class ReportTest(Case):
    def lines(self, outcomes, code=tracker.OK, new=0):
        last = {"run_id": "r", "code": code, "new": new, "outcomes": dict(zip("12345", outcomes))}
        return tracker.report_lines({"id": "r"}, last, {"1": "A", "2": "B", "3": "C", "4": "D"})

    def test_report_texts(self):
        self.assertEqual(self.lines(["ok", "ok"]), ["Scan succeeded", "No new positions."])
        self.assertEqual(self.lines(["ok", "ok"], new=1), ["Scan succeeded", "1 new position."])
        partly = self.lines(["ok", "failed", "old_copy"], new=4)
        self.assertEqual(partly[:3], ["Scan partly failed", "Not readable: B", "Only an old copy: C"])
        self.assertTrue(partly[3].startswith("To do: open these pages"))
        self.assertEqual(self.lines(["failed", "failed"])[0], "Scan failed")
        self.assertEqual(self.lines(["not_checked"] * 2)[0], "Scan skipped")
        self.assertEqual(tracker.report_lines(None, None, {})[0], "Scan skipped")
        self.assertEqual(tracker.report_lines({"id": "r"}, None, {})[0], "Scan failed")
        self.assertEqual(self.lines(["ok"], code=tracker.OFFLINE)[0], "Scan partly failed")
        self.assertIn("login and key", self.lines(["ok"], code=tracker.NO_ACCESS)[-1])

    def test_never_more_than_six_lines(self):
        for code in (tracker.OK, tracker.OFFLINE, tracker.NO_ACCESS, tracker.REJECTED):
            self.assertLessEqual(len(self.lines(["ok", "failed", "old_copy", "partial", "not_checked"], code)), 6)

    def test_a_lowered_outcome_reaches_the_report(self):
        self.ready()
        self.server.answers = [self.answer(new=3, two="old_copy")]
        text = self.run_it("send", self.file("result.json", self.result()))
        self.assertIn("The server changed site 2 from ok to old_copy: content is too old", text)
        self.assertIn("Scan partly failed\nOnly an old copy: Portal B\nTo do:", text)
        self.assertNotIn("botany", text)


if __name__ == "__main__":
    unittest.main()
