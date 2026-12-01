<img src="public/icon-192.png" alt="" width="64">

# Amortize

Track what your big purchases actually cost you over time. Enter what you bought, how much it was and when, and see the cost per day, week, month or year since you bought it.

![Amortize](docs/screenshot.png)

It's a small self-hosted web app. It can be installed on a phone as a PWA, supports several users, and stores everything in a single SQLite file.

This project was entirely vibe-coded with [Claude Code](https://claude.com/claude-code).

<p align="center"><img src="docs/screenshot-mobile.png" alt="Amortize on mobile" width="300"></p>

## Running it

With Docker:

```bash
cp .env.example .env    # then edit .env
docker compose up -d --build
```

All settings go in `.env`, which is not tracked by git, so `git pull` never conflicts with your configuration. `DATA_PATH` sets the host folder for the database and `PORT` the host port.

To change the compose setup itself (join a reverse proxy network, add labels, volume options...), copy `docker-compose.override.example.yml` to `docker-compose.override.yml`. Docker Compose merges it automatically and it is not tracked by git either.

The container fixes the ownership of the data folder on start and runs the app as uid/gid 1000 (change with `PUID` / `PGID` in `.env`). On SELinux hosts (Fedora, RHEL), if the database still can't be opened, add the volume again with `:z` in your override file.

Without Docker (Node 22.13 or later):

```bash
npm install
npm start
```

The app listens on port 3000. To install it on a phone, it has to be served over HTTPS, so put it behind a reverse proxy (Caddy, Traefik, nginx...).

Data is stored in `amortize.db` inside the data folder (`./data` by default). Back up that folder.

## Configuration

Everything is set through environment variables (in `.env` when using Docker).

| Variable | Default | |
|---|---|---|
| `BASE_URL` | `http://localhost:3000` | Public URL. Used for the OIDC callback and secure cookies. |
| `PORT` | `3000` | |
| `DATA_DIR` | `./data` | Where the database lives. |
| `CURRENCY` | `EUR` | Default currency. Each user can change it in the settings. |
| `AUTH_LOCAL_ENABLED` | `true` | Username/password accounts. Set to `false` to use OIDC only. |
| `AUTH_LOCAL_REGISTRATION` | `true` | Allow sign-ups. The first account can always be created. |
| `OIDC_ISSUER` | | Issuer URL. OIDC is enabled when this and the client ID are set. |
| `OIDC_CLIENT_ID` | | |
| `OIDC_CLIENT_SECRET` | | |
| `OIDC_SCOPE` | `openid profile email` | |
| `OIDC_BUTTON_LABEL` | `Sign in with SSO` | |
| `OIDC_AUTO_REDIRECT` | `false` | Skip the login page and go straight to the provider when local accounts are disabled. |
| `SESSION_DAYS` | `30` | |

The redirect URI to declare on the OIDC provider is `<BASE_URL>/auth/oidc/callback`.

## How the cost is calculated

```
cost per unit = price / max(1, days owned / days in unit)
```

The purchase day counts as the first day. A month is 30.44 days and a year 365.25 days. Until a full unit has passed, the cost per unit is the full price, so a bike bought last week costs its whole price per year, not 50 times it.

Changing the currency only changes the symbol shown. Amounts are not converted.

## Languages

English, Chinese, Hindi, Spanish, French, Arabic, Bengali, Portuguese, Russian, Japanese and German. The language follows the browser by default and can be changed in the settings. Translations are in `public/i18n.js`.
