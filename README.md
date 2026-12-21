# Notes

A calm, shared team notebook: **dates, text, and tasks** on finite, live-synced pages, with Roam-style `[[links]]`, `@mentions`, and `((block refs))`.

## Features

- **Real-time team collaboration**: Live line-by-line editing over WebSockets, online presence avatars, and per-line locking so teammates never overwrite each other.
- **Email & password authentication**: Passwords hashed with Node's built-in `crypto.scrypt` (per-user random salt, constant-time verification) and `HttpOnly`, `SameSite=Lax` opaque session cookies stored hashed in SQLite.
- **Private team workspaces**: Create multiple teams, switch workspaces, and onboard teammates with revocable, expiring invite links (`/invite/<token>`).
- **Warm editorial design**: Paper-and-ink typography (`Newsreader` + `Plus Jakarta Sans`), light and dark themes, keyboard search (`⌘K`), and presentation mode.
- **Production ready**: Single-container `Dockerfile`, `/healthz` endpoint, graceful SQLite WAL shutdown, Fly.io persistent volume config, and GitHub Actions CI/CD.

## Local Development

Requires Node.js >= 22.13 (Node 24 recommended).

```sh
npm install
npm run dev        # http://localhost:3000 (auto-reloads)
npm test           # runs unit & integration tests
npm run check      # syntax checks server & shared modules
```

Data is stored in `data/notes.db` (SQLite WAL). Configure via environment variables:

| Variable              | Default          | Purpose                                        |
| --------------------- | ---------------- | ---------------------------------------------- |
| `PORT`                | `3000`           | HTTP/WebSocket listen port                     |
| `HOST`                | `0.0.0.0`        | Bind address                                   |
| `DB_FILE`             | `data/notes.db`  | Path to SQLite database file                   |
| `FORCE_SECURE_COOKIE` | unset            | Set to `1` to force `Secure` cookies behind TLS |

## Writing Shortcuts

| Type       | Does                                                        |
| ---------- | ----------------------------------------------------------- |
| `[] `      | Task (`[x] ` for done); `⌘/Ctrl+Enter` toggles completion   |
| `- `       | Bullet list (`Tab` / `Shift+Tab` to indent)                 |
| `# `       | Section heading                                             |
| `[[Page]]` | Link to a page, creating it automatically if needed         |
| `@name`    | Tag a teammate; tasks automatically collect on their page   |
| `((line))` | Embed another line in sync (`⠿` copies a line reference)    |
| `⌘K`       | Quick page search / creation                                |

## Deploying to Fly.io with GitHub Actions

1. **Install `flyctl` and sign in:**
   ```sh
   brew install flyctl
   fly auth login
   ```

2. **Create the Fly app and persistent SQLite volume:**
   Update `app = "..."` in `fly.toml` to a globally unique name, then run:
   ```sh
   fly apps create <your-unique-app-name>
   fly volumes create notes_data --region iad --size 1 --app <your-unique-app-name>
   ```

3. **Connect GitHub Actions CI/CD:**
   Generate a deploy token:
   ```sh
   fly tokens create deploy -x 999999h --app <your-unique-app-name>
   ```
   In your GitHub repository, go to **Settings → Secrets and variables → Actions** and add a repository secret named `FLY_API_TOKEN` with that token.

   Every pull request now runs tests + Docker build verification (`.github/workflows/ci.yml`), and every push to `main` automatically tests and deploys to Fly.io (`.github/workflows/deploy.yml`).

## Layout

```
server/auth.js              scrypt password hashing, sessions, cookies, rate limiter
server/store.js             SQLite schema & team-scoped queries
server/index.js             HTTP API, WebSockets, security headers, graceful shutdown
shared/parse.js             Link & markdown prefix parser shared by server and browser
public/                     Zero-build editorial browser client
Dockerfile, fly.toml        Production container & Fly.io persistent volume config
.github/workflows/          GitHub Actions CI & Fly.io CD pipelines
```
