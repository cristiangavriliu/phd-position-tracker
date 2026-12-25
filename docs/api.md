# API and data contract

The app, the dashboard and the scanner are built against this file. Change it first, then the code.

## Terms

- **Site**: a job portal that is scanned.
- **Institution**: the university or institute that offers the position. One site can list many institutions.
- **Primary / duplicate**: the same position can be listed on several sites. One posting is the primary, the others point to it. There are no chains. The dashboard only shows primaries.
- **Baseline**: a posting that came in when a site was scanned for the first time. It is never "new".
- All dates are calendar days in `TIMEZONE` (default `Europe/Berlin`), written `YYYY-MM-DD`. All times are ISO 8601 with offset.

## Access

The app has **no login**. A reverse proxy must protect it with HTTP Basic Authentication over HTTPS and must forward the `Authorization` header.

| Routes | Needs |
|---|---|
| `GET /healthz` | nothing; returns `{"ok":true}` after a `SELECT 1`, no data |
| everything else | an `Authorization: Basic …` header, otherwise 401. This is only a safety net for a proxy that is switched off by mistake: the app cannot check the password |
| `/api/scanner/*`, `/api/admin/*` | additionally `X-API-Key`, compared in constant time |

- The 401 answer has no `WWW-Authenticate` header, so a browser never asks for a password the app would not check.
- Browser writes (`/api/postings/*`) are refused with 403 unless they are same-origin: `Sec-Fetch-Site` must be `same-origin` if present, otherwise `Origin` must match the host if present. If both are missing, refuse. No CORS headers are ever sent.
- The key routes accept `application/json` only.
- `API_KEY` must have at least 32 characters, otherwise the app does not start.
- The app listens on `127.0.0.1`. `HOST` changes that; only the Docker image sets it to `0.0.0.0`, because there the container is the border.
- `DEMO=1` skips the `Authorization` check, and then the app always listens on `127.0.0.1`, whatever `HOST` says.

Errors always look like `{"error":{"code":"invalid","message":"…","details":[{"path":"postings.3.link","problem":"…"}]}}`. Status codes: 400 broken JSON, 401, 403, 404, 409, 413 (over 5 MB), 415, 422, 500 (without internals).

## Configuration: `PUT /api/admin/config`

Creates or updates. Nothing is deleted. The file is private; `examples/config.example.json` shows the format.

`sites`, `institutions` and `rubric` can each be left out. A missing `active`, `scanner_notes`, `city` or `logo_url` keeps its value, `null` clears it. Institutions are matched by their exact name. Answer: `{"sites":6,"institutions":5,"rubric_version":1}` with the totals after the update.

```json
{
  "sites": [{ "id": 1, "name": "Example portal", "urls": ["https://jobs.example.org"], "active": true, "scanner_notes": "Table view, one row per position." }],
  "institutions": [{ "name": "Example University", "city": "Exampletown", "logo_url": "https://example.org/logo.png" }],
  "rubric": {
    "version": 1,
    "strong": 7, "possible": 3.5, "excluded_cap": 1,
    "parts": [{ "key": "topic", "name": "Topic", "levels": [
      { "key": "core", "label": "A core interest", "points": 5 },
      { "key": "none", "label": "Unrelated", "points": 0, "zero_total": true }] }],
    "exclusions": [{ "key": "doctorate_required", "label": "Needs a finished doctorate" }]
  }
}
```

- `urls`: the current address first, then older or alternative addresses.
- The highest rubric `version` is active. Changing only points or labels keeps the version. Adding, removing or renaming a key needs a new version; ratings made with an older version are reported as `needs_rating`. Keys use small letters, digits and `_`. Points have at most one decimal.
- `logo_url` can only be set here, never by the scanner.

## Score

Computed when read, never stored: the sum of the points of all parts. If one chosen level has `zero_total`, the total is 0. If at least one exclusion applies, the total is at most `excluded_cap`.

```json
"rating": {
  "rubric_version": 1,
  "parts": { "topic": { "level": "core", "reason": "One short sentence." } },
  "exclusions": ["doctorate_required"],
  "basis": "ad_read"
}
```

`basis` is `ad_read` or `title_only`. Every part of the rubric must be present, and every level and exclusion key must exist in that rubric version.

## Scanner

### `GET /api/scanner/state`
```json
{ "today": "2026-12-25",
  "rubric": {},
  "sites": [{ "id": 1, "name": "", "urls": [], "scanner_notes": "", "last_ok_on": "2026-12-24", "last_count": 12 }],
  "postings": [{ "external_id": "", "former_ids": [], "site_id": 1, "institution": "", "unit": null, "title": "", "deadline_on": null, "listed": true, "duplicate_of": null, "needs_rating": false }] }
```
`sites` contains active sites only. Badges are never included. `rubric` is `null` while nothing is configured. `needs_rating` is only ever true for primaries, because duplicates are not shown, and only if no posting of its group has a rating for the current rubric.

### `PUT /api/scanner/runs/{uuid}`
Body `{"started_at":"…"}`. Answer `{"id":"{uuid}"}` with 201, or 200 if it exists already. Marks the run as started, so that a crash becomes visible.

### `PUT /api/scanner/runs/{uuid}/result`
Works without a previous start.
```json
{ "started_at": "", "finished_at": "",
  "baseline_site_ids": [],
  "checks": [{ "site_id": 1, "outcome": "ok", "checked_at": "", "content_as_of": "", "listed_count": 12, "seen": ["external id"], "message": null }],
  "postings": [{ "external_id": "", "former_id": null, "site_id": 1, "institution": "", "unit": null, "city": null,
    "title": "", "topic": "", "link": "", "detail_link": null, "posted_on": null, "deadline_on": null,
    "starts": null, "contract": null, "salary": null, "language": null, "degree_note": null, "note": null,
    "duplicate_of": null, "duplicate_note": null, "rating": {} }] }
```
Answer 200: `{"replayed":false,"new":2,"changed":1,"sites":[{"id":1,"outcome":"ok","why":null}]}`

- `new` counts the postings that this run created and that are neither a duplicate nor baseline nor the new primary of a known position, so it matches `new_count` on the dashboard. `changed` counts existing postings with at least one field that is now different, including the rating and `duplicate_of`.
- `outcome`: `ok`, `partial` (read, but something is missing), `old_copy` (only an old stored copy), `failed`, `not_checked`.
- `postings` holds only new and changed ones. For an existing posting a missing field means "unchanged" and `null` means "not stated". A new posting needs `external_id`, `site_id`, `institution`, `title`, `link`.
- `seen` holds the external id of every tracked position that is on the page, including the new ones.
- `former_id`: the posting was known under this id and now has a new one. The history stays.
- `topic`: what the position is about in one short line. `degree_note`: a required degree, as a note only, it never changes the score. `note`: a short remark for the details, at most 1000 characters, for example that a deadline is uncertain. It is replaced by the next one and is not part of the history.
- `rating` `null` (or missing on a new posting) means "not rated yet". For an existing posting `null` leaves its rating unchanged.
- `duplicate_of` can turn around an existing pair or point to a duplicate: the server then moves the whole group to the new primary, so there are still no chains. A new primary takes over the details it does not have itself, for example the deadline.
- One transaction. The same run id with the same content gives 200 and `replayed: true`; with different content 409. A 422 stores nothing. Unknown fields (for example a badge), unknown ids in `seen`, `former_id` or `duplicate_of`, ids in `seen` that belong to another site, and times more than 10 minutes in the future give 422.
- `checked_at` is required for `ok`, `partial` and `old_copy`. `seen` counts for these three only.
- **The server does not simply trust an `ok`.** It is lowered to `old_copy` if `content_as_of` is missing or more than 48 hours before `checked_at` or the start of the run. It is lowered to `partial` if `listed_count` is missing, and if the page may have been loaded only in part: less than half is listed and the last good check had 4 or more, or `seen` is empty although positions are listed and some were open so far. Before the first good check the number of open postings counts instead. Such a result is accepted on the third day with about the same result, so that a half-loaded page never makes positions disappear, but a portal can really become empty. Active sites that are missing in `checks` become `not_checked`. `why` explains it.
- `last_seen_on` never moves back. A result that arrives late never overwrites fields or turns around a duplicate link set by a newer run, but it can show that a posting was found earlier.
- A new institution is created without a logo.
- Changes of `title`, `deadline_on`, `link` and `duplicate_of` are kept in the history.

### `PUT /api/scanner/ratings`
Body `{"ratings":[{"external_id":"","topic":"","city":null,"degree_note":null,"rating":{}}]}`. For rating existing postings again without a scan. All or nothing. Answer `{"updated":12}`.

## Dashboard

### `GET /api/overview`
```json
{ "now": "", "today": "", "timezone": "Europe/Berlin",
  "status": { "state": "fresh", "last_run": { "started_at": "", "finished_at": "", "day": "" }, "running": false,
    "today_pending": false, "missed_days": [], "imported_as_of": null,
    "sites_ok": 6, "sites_total": 6,
    "problems": [{ "site_id": 5, "outcome": "old_copy", "message": "", "last_ok_on": "" }],
    "new_count": 5, "new_fitting": 2, "new_unrated": 1 },
  "rubric": { "strong": 7, "possible": 3.5, "excluded_cap": 1, "parts": [{ "key": "topic", "name": "Topic", "max": 5 }] },
  "institutions": [{ "id": 1, "name": "", "city": null, "has_logo": true }],
  "sites": [{ "id": 1, "name": "", "url": "", "outcome": "ok", "message": null, "checked_at": "", "last_ok_on": "", "listed": 12, "total": 40 }],
  "postings": [{ "id": 1, "institution_id": 1, "site_id": 1, "unit": null, "city": null, "topic": null, "title": "", "link": "",
    "found_on": "", "posted_on": null, "deadline_on": null, "starts": null, "contract": null, "salary": null, "language": null, "degree_note": null, "note": null,
    "score": 9.5, "basis": "ad_read", "excluded": ["Needs a finished doctorate"],
    "parts": [{ "key": "topic", "points": 5, "label": "", "reason": "", "zero_total": false }],
    "listed": true, "gone_on": null, "badge": null, "is_new": true, "deadline_moved": { "on": "", "from": "" },
    "also_on": [{ "site_id": 2, "link": "" }] }],
  "weeks": [{ "from": "", "new": 9, "imported": 0 }],
  "days": [{ "day": "", "result": "ok", "sites_ok": 6, "sites_total": 6, "new": 2 }] }
```

- `timezone` is the value of `TIMEZONE`, for showing the times, which are in UTC.
- `rubric` is `null` while nothing is configured.
- `last_run` is `null` without a finished run. With several finished runs on the newest day it is the one that read most sites. `sites_ok` and `problems` compare the active sites with the day of `last_run`, so a missed day does not list every site as a problem. An active site that was never checked has the outcome `not_checked`.
- `postings`: primaries only. `score`, `basis` and `parts` are `null` while unrated. `zero_total` is true if the chosen level has that flag, which explains a score of 0. `link` is `detail_link` if there is one. `city` falls back to the institution's city. `badge`: `null`, `interested`, `applying`, `applied`, `not_interested`.
- `is_new`: not baseline, found within the last 7 days, not opened yet, no badge. `deadline_moved`: a deadline change within the last 7 days that came after the posting was last opened, otherwise `null`; its `from` is `null` if there was no deadline before. The last 7 days include today.
- `gone_on`: the day of the first good check without the posting. If an import already had it as gone, the day after it was last seen.
- `new_count`: non-baseline primaries first found by the last finished run's day. `new_fitting`: those of them with a score of at least `possible` and no exclusion. `new_unrated`: those without a rating.
- If a scan makes a new posting the primary of a known position, it stays the known position: `found_on`, `is_new` and the counts use the first day of the whole group, and `score`, `topic`, `basis` and `parts` come from a duplicate if the primary has none.
- `weeks`: the last 14 weeks, starting on Mondays, the current one last. `new` counts non-baseline primaries, `imported` counts baseline primaries. `days`: the last 14 days, `result` is `ok`, `partial`, `failed` (no site could be read, not even in part), `missed` (no finished run), `running` or `pending` (today, no scan yet, before the cutoff). Days before the first run are left out.
- `sites`: active sites with the newest check, or with an `ok` check from the same day if there is one. `listed` and `total` count all postings of the site, including duplicates.

### `GET /api/postings/{id}`
`{"id":1,"history":[{"on":"","kind":"found","from":null,"to":null,"note":null}]}`, newest first. `kind`: `found`, `title`, `deadline`, `link`, `note`, `badge` (`from` and `to` are badges or `null`), `gone`. Several badge changes on one day are shown as one, and not at all if the badge is the same as before. `on` is `null` if an import does not know the day. A change of `duplicate_of` is stored, but not shown.

### `PUT /api/postings/{id}/badge`
Body `{"badge":"interested"}` or `{"badge":null}`. 200 with `{"badge":"interested"}`. It is stored for the primary and all its duplicates, so it stays the same if a scan joins or splits them. If a scan joins postings with different badges, the first of `applied`, `applying`, `interested`, `not_interested` counts, and a removed badge never hides another one.

### `PUT /api/postings/{id}/seen`
204. Remembers that the posting was opened.

### `GET /api/institutions/{id}/logo`
The image or 404. The app downloads logos itself from `logo_url` and keeps them in the database: https only, no redirects to other hosts than the original one or its subdomains, no private network addresses, 5 seconds, at most 512 KB, type checked by content (PNG, JPEG, WebP, SVG, ICO), refreshed after 30 days, the old one stays if a refresh fails. Served with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`.

## Is the data up to date?

```
cutoff    = 22:00, a run that has not finished after 3 hours counts as failed
broke off = there are runs today, but none is finished or still running
expected  = now >= cutoff or broke off ? today : yesterday
last      = newest finished run (by day of started_at)
reference = later of expected and last.day
current(site) = newest day with outcome "ok" >= reference

no finished run or no active site            -> "empty"   (show imported_as_of)
last.day < expected                          -> "stale"
more than half of the active sites not current -> "stale"
any active site not current                  -> "partial" (listed in problems)
otherwise                                    -> "fresh"
```
`today_pending`: there is no run today yet. `missed_days`: days after `last.day` up to `expected` without a finished run, at most the last 14.

**Listed**: a posting is listed if its `last_seen_on` is not older than the content day of the last `ok` check of its site. If the site has never had an `ok` check, the imported `as_of` day is used. So only a good check can mark a posting as gone. Postings of a site that is not active are not listed, because nobody looks at it any more. A primary is listed if it or one of its duplicates is listed.

## Import and export

### `POST /api/admin/import` (`?dry_run=1` rolls back)
Loads a complete data set into an app that is already configured. 409 if there is a scanner run or a badge set in the dashboard. Otherwise a second import replaces the first. A `duplicate_of` must point to a primary.
```json
{ "as_of": "2026-12-25",
  "postings": [{ "external_id": "", "former_ids": [], "site_id": 1, "institution": "", "unit": null, "city": null,
    "title": "", "topic": null, "link": "", "detail_link": null, "posted_on": null, "deadline_on": null, "starts": null,
    "contract": null, "salary": null, "language": null, "degree_note": null, "note": null, "first_seen_on": "", "last_seen_on": "", "baseline": false,
    "duplicate_of": null, "duplicate_note": null, "rating": null,
    "badges": [{ "badge": "interested", "at": "" }],
    "changes": [{ "on": null, "field": "deadline_on", "from": "", "to": "", "note": null }],
    "raw": {} }],
  "meta": {} }
```
`raw` and `meta` are kept word for word. `changes[].field`: `title`, `deadline_on`, `link`, `duplicate_of`, `note`. A `changes[].note` is history, the `note` of the posting is not. `rating` `null` means "not rated yet". `badges[].badge` can be `null` for a badge that was removed. Answer: `{"dry_run":true,"counts":{"postings":0,"external_ids":0,"duplicates":0,"baseline":0,"badges":0,"changes":0,"ratings":0,"institutions":0}}`

The demo data uses the same format, plus an optional `"runs"` array in the format of `result` with an `id`. It is only accepted with `DEMO=1`.

### `GET /api/admin/export`
The same format as the import, with the current data. Importing an export and exporting again gives the same postings. `as_of` is then the oldest day among the last good checks of all sites, so that an import does not show postings as gone too early. Scanner runs and what was opened are not part of the export.
