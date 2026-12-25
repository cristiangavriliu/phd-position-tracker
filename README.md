# PhD position tracker

A small self-hosted dashboard for open PhD positions. It shows at a glance what is new, what fits you and whether the data is up to date.

- One list with the groups "New and changed", "Closing within two weeks" and the rest
- A match score from 0 to 10, built from your own rules and explained for every position
- Badges for interested, applying, applied and not interested
- A clear warning when a scan was missed or a job portal could not be read
- A page with the health of every portal and the number of new positions per week
- Light and dark mode, works on a phone

The app does not search job portals itself. A separate scanner, for example a scheduled AI agent on your own computer, reads the portals and sends the results to the API. See [scanner/README.md](scanner/README.md).

> [!WARNING]
> **The app has no login.** Without a password in front of it, anyone who can reach it can read everything and change your badges. Always run it behind a reverse proxy that asks for a password (HTTP Basic Authentication) over HTTPS. Set this up before you load real data.

## Try it

You need Node.js 24. This starts the app with invented data and a temporary database, only reachable from your own computer:

```sh
npm install
npm run demo
```

Then open http://127.0.0.1:8080. If this port is taken, use another one: `PORT=8090 npm run demo`.

## Settings

| Variable | Needed | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL connection, for example `postgres://user:password@host:5432/name`. Characters such as `/`, `?`, `#` and `@` in the password must be URL-encoded |
| `API_KEY` | yes | Secret for the scanner and the admin routes, at least 32 characters. Create one with `openssl rand -hex 32` |
| `TIMEZONE` | no | Default `Europe/Berlin` |
| `PORT` | no | Default `3000` |
| `HOST` | no | Default `127.0.0.1`, so only your own computer can reach the app. The Docker image sets `0.0.0.0` |

The database tables are created when the app starts.

## Run it on your own server

These steps use [Coolify](https://coolify.io). Any platform works that builds a Dockerfile and has a reverse proxy with Basic Authentication.

1. **Database:** create a PostgreSQL 18 resource. Keep it private, without a public port. Add a daily backup to a storage outside the server.
2. **App:** create an application from this repository with the build pack "Dockerfile" and port `3000`. Add your domain with `https://`. Do not publish a port or add a port mapping: that would be a way around the password.
3. **Password:** in the application under General → Security → Authentication, turn on "HTTP Basic Authentication" and set a user name and a long password. Do this before the first start.
4. **Variables:** add `DATABASE_URL` (the internal address of the database) and `API_KEY`.
5. **Deploy**, then check the protection with an invented login:

   ```sh
   curl -i -u wrong:wrong https://tracker.example.org/api/overview
   ```

   The answer must be `401` with a `WWW-Authenticate` line. Anything else means that the password is not active: stop the app and check step 3. Repeat this check after every change to the proxy or the domain, and before you load real data.

The proxy has to pass the `Authorization` header on to the app, which is the default in Traefik. The app refuses requests without this header, but it cannot check the password. If the password in the proxy is off, anyone can read everything and change badges by sending any made-up login. A test without a login would not show this, because the app itself answers `401` then.

## Set up your portals and match rules

Copy [examples/config.example.json](examples/config.example.json) to `private/config.json`, which Git ignores. Enter your portals, institutions and scoring rules, then send the file:

```sh
curl -u "USER" -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -X PUT --data @private/config.json https://tracker.example.org/api/admin/config
```

`curl` asks for the password. The format is described in [docs/api.md](docs/api.md). Logos are downloaded from the addresses in your configuration and stored in your database, they are not part of this repository.

## Back up and move your data

This saves everything as one JSON file in a folder that Git ignores:

```sh
curl -u "USER" -H "X-API-Key: $API_KEY" -o private/export.json https://tracker.example.org/api/admin/export
```

`POST /api/admin/import` loads such a file into an empty app. For daily backups use the backup function of your database.

## Development

```sh
npm test
npm run typecheck
```

The tests start their own temporary PostgreSQL. To use another server, set `DATABASE_URL`; the tests then create and delete their own databases there, so the user needs that right.

| Folder | Content |
|---|---|
| `src/` | Server, runs as TypeScript directly in Node.js |
| `public/` | Dashboard, plain HTML, CSS and JavaScript without a build step |
| `migrations/` | Database tables |
| `scanner/` | Helper script for the scanner, Python without extra packages |
| `examples/` | Demo data, all invented |
| `docs/api.md` | API and data rules |

## Privacy

Keep your real configuration, exports and keys out of Git. `private/`, `.env`, the scanner's files, database dumps and JSON files in the main folder are ignored for that reason.

## Licence

[MIT](LICENSE). The font Figtree in `public/fonts` has its own licence, the [SIL Open Font License](public/fonts/OFL.txt).
