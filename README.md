# PhD position tracker

A small self-hosted dashboard for open PhD positions. It shows at a glance what is new, what fits you and whether the data is up to date.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.webp">
  <img alt="The start page: new positions first, each with deadline, match score and badge" src="docs/images/overview-light.webp">
</picture>

*All names, places and positions in the pictures are invented.*

- **One list, sorted for you:** "New and changed", "Closing within two weeks", then everything else that is open
- **A match score you can check:** 0 to 10, built from your own rules, with a reason for every part
- **Your badges:** interested, applying, applied, not interested. A scan never changes them
- **Honest about its data:** a clear warning when a scan was missed, broke off or could not read a portal
- **A page about your portals:** which ones work, and how many new positions there are per week
- Light and dark mode, works on a phone and with the keyboard

<details>
<summary>More pictures</summary>

**Details of a position**, with the reasons for the score

<img alt="The details of a position with deadline, contract, salary and the reasons for the match score" src="docs/images/details-light.webp">

**Your portals**

<img alt="New postings per week, the last 14 days of scans and a list of portals" src="docs/images/portals-light.webp">

</details>

> [!WARNING]
> **The app has no login.** Without a password in front of it, anyone who can reach it can read everything and change your badges. Always run it behind a reverse proxy that asks for a password (HTTP Basic Authentication) over HTTPS. Set this up before you load real data.

## How it works

```mermaid
flowchart LR
  portals[Job portals] -->|reads once a day| scanner[Scanner on your computer<br>AI agent + tracker.py]
  scanner -->|HTTPS, password + API key| proxy
  you[Your browser] -->|HTTPS, password| proxy
  subgraph server [Your server]
    proxy[Reverse proxy<br>asks for the password] --> app[This app]
    app --> db[(PostgreSQL)]
  end
```

The app itself does not search job portals. A scanner does that, usually an AI agent that runs once a day on your own computer and can use a browser. It reads the portals, compares them with what is known, rates new positions with your rules and sends the result to the API. The helper script in [scanner/](scanner/README.md) does the comparing, checking and sending, and comes with instructions for the agent.

## Stack

| Part | Built with |
|---|---|
| Server | [Node.js](https://nodejs.org) 24, runs the TypeScript files directly, no build step. [Hono](https://hono.dev) for the routes, [Zod](https://zod.dev) checks all input |
| Database | [PostgreSQL](https://www.postgresql.org) 18, plain SQL with [Postgres.js](https://github.com/porsager/postgres). The tables are created when the app starts |
| Dashboard | Plain HTML, CSS and JavaScript. No framework, no tracking, nothing is loaded from other servers |
| Scanner helper | Python 3.9 or newer, no extra packages |
| Hosting | One Dockerfile. Any reverse proxy with Basic Authentication, for example the one in [Coolify](https://coolify.io) |

There are four production dependencies in total.

## Try it on your computer

You need Node.js 24.2 or newer. Clone this repository and open its folder in a terminal. This starts the app with invented data and a temporary database, only reachable from your own computer:

```sh
npm install
npm run demo
```

Then open http://127.0.0.1:8080. If this port is taken, use another one: `PORT=8090 npm run demo`.

## Set it up on your own server

You need a server, a domain or subdomain that points to it, and about half an hour. The steps use [Coolify](https://coolify.io), a free tool for hosting your own apps. For other setups see [without Coolify](#without-coolify).

**1. Database.** Create a PostgreSQL 18 resource. Keep it private, without a public port. Add a daily backup to a storage outside the server.

**2. App.** Create an application from the address of this repository, or from your own fork, with the build pack "Dockerfile" and port `3000`. Add your domain with `https://`. Do not publish a port or add a port mapping: that would be a way around the password. Do not start it yet.

**3. Password.** In the application under General → Access → Authentication, choose "HTTP Basic Authentication" and set a user name and a long password. Leave preview deployments turned off: with them a pull request could run on your server.

**4. Variables.** Add these as environment variables, only for the running app and "not available during build":

- `DATABASE_URL`: the internal address of the database from step 1
- `API_KEY`: a new secret, created with `openssl rand -hex 32`

All settings are listed [below](#settings).

**5. Deploy, then check the protection** with an invented login:

```sh
curl -i -u wrong:wrong https://tracker.example.org/api/overview
```

The answer must be `401` with a `WWW-Authenticate` line. Anything else means that the password is not active: stop the app and check step 3. Repeat this check after every change to the proxy or the domain, and before you load real data.

The app refuses requests without an `Authorization` header, but it cannot check the password. If the password in the proxy is off, anyone can read everything and change badges by sending any made-up login. A test without a login would not show this, because the app itself answers `401` then.

**6. Your portals and match rules.** Copy [examples/config.example.json](examples/config.example.json) to `private/config.json`, which Git ignores, and change it:

| Section | What you enter |
|---|---|
| `sites` | The job portals to read, with their addresses and hints for the scanner |
| `institutions` | Universities and institutes, with city and the address of a logo. The app downloads the logos itself |
| `rubric` | How a position is scored: parts such as "Topic" or "Methods", each with levels, points and a short description. `strong` and `possible` are the scores from which a position counts as a match or as possible. `exclusions` are reasons that limit the score to `excluded_cap` |

Then send it. `curl` asks for the password:

```sh
export API_KEY=...   # the one from step 4
curl -u "USER" -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -X PUT --data @private/config.json https://tracker.example.org/api/admin/config
```

You can change the file and send it again at any time. The scores follow the new points at once. The format is described in [docs/api.md](docs/api.md#configuration-put-apiadminconfig).

**7. The daily scan.** On the computer that reads the portals:

1. Set up the helper script as described in [scanner/README.md](scanner/README.md#setup) and run `python3 tracker.py state`. It should list your portals.
2. Give the [example instructions](scanner/README.md#example-instructions-for-the-agent) to an AI agent that can run commands and use a browser, and adapt them to your portals.
3. Let it run once a day. The dashboard shows the result, and warns you if a scan is missing.

You can also write your own scanner in any language: it only has to send the JSON from [docs/api.md](docs/api.md#scanner). Read the terms of each portal and only visit it as often as you need.

### Without Coolify

Any platform works that builds a Dockerfile, or a plain server with Docker. Your reverse proxy (for example Caddy, nginx or Traefik) has to:

- use HTTPS and ask for a password on **every** path
- pass on the `Authorization` and `Host` headers without changing them
- be the only way to the app. If the proxy runs outside Docker, publish the port for the server itself only: `-p 127.0.0.1:3000:3000`

Do step 1 as well, then continue with step 4.

## Settings

| Variable | Needed | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection, for example `postgres://user:password@host:5432/name`. Characters such as `/`, `?`, `#` and `@` in the password must be URL-encoded |
| `API_KEY` | yes | Secret for the scanner and the admin routes, at least 32 characters |
| `TIMEZONE` | no | Decides when a day starts and when a scan counts as missed. Default `Europe/Berlin` |
| `PORT` | no | Default `3000` |
| `HOST` | no | Default `127.0.0.1`, so only your own computer can reach the app. The Docker image sets `0.0.0.0` |

## Updates and backups

To update, deploy the new version. Changes to the database are made when the app starts.

For daily backups use the backup function of your database. You can also save everything as one JSON file, in a folder that Git ignores:

```sh
curl -u "USER" -H "X-API-Key: $API_KEY" -o private/export.json https://tracker.example.org/api/admin/export
```

`POST /api/admin/import` loads such a file into an empty app.

## Good to know

- The app is made for one person. There are no user accounts.
- The dashboard is in English. Positions are shown in the language the scanner writes.
- The score is about what you wrote into your rules. It is a help for sorting, not a decision.

## Development

```sh
npm test
npm run typecheck
python3 scanner/test_tracker.py
```

The tests start their own temporary PostgreSQL. To use another server, set `DATABASE_URL`; the tests then create and delete their own databases there, so the user needs that right.

| Folder | Content |
|---|---|
| `src/` | Server |
| `public/` | Dashboard |
| `migrations/` | Database tables |
| `scanner/` | Helper script for the scanner and instructions for an AI agent |
| `examples/` | Demo data and an example configuration, all invented |
| `docs/api.md` | API and data rules |

Ideas and bug reports are welcome as an issue. Please never post your own configuration, exports or keys there.

## Privacy

Keep your real configuration, exports and keys out of Git. `private/`, `.env`, the scanner's files, database dumps and JSON files in the main folder are ignored for that reason.

## Licence

[MIT](LICENSE). The font Figtree in `public/fonts` has its own licence, the [SIL Open Font License](public/fonts/OFL.txt).
