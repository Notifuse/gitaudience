# GitAudience

**Meet the people behind your GitHub stars.**

GitAudience is a self-hosted dashboard for maintainers of public GitHub repositories. Explore who stars your project, where they work, and which other repositories they star. Your AI agent researches the public facts you choose, and your server stores the results.

**[Try the live demo](https://demo.gitaudience.com/)** · **[Install with Docker](#install-with-docker)** · **[Read the docs](https://www.gitaudience.com/docs/)**

[![CI](https://github.com/Notifuse/gitaudience/actions/workflows/ci.yml/badge.svg)](https://github.com/Notifuse/gitaudience/actions/workflows/ci.yml)
[![Coverage](https://codecov.io/gh/Notifuse/gitaudience/graph/badge.svg)](https://app.codecov.io/gh/Notifuse/gitaudience)
[![GitHub release](https://img.shields.io/github/v/release/Notifuse/gitaudience)](https://github.com/Notifuse/gitaudience/releases)
[![Docker Hub](https://img.shields.io/badge/Docker%20Hub-notifuse%2Fgitaudience-2496ED?logo=docker&logoColor=white)](https://hub.docker.com/r/notifuse/gitaudience)
[![License](https://img.shields.io/badge/license-ELv2%20with%20hosting%20permission-blue)](LICENSE)

[![GitAudience dashboard showing stargazer growth, geographic distribution, and recent stars](.github/assets/dashboard-overview.png)](https://demo.gitaudience.com/)

*Screenshots use sample data. The live demo is read-only and resets daily.*

## What you can do

### Understand your audience

- **Explore growth, geography, and companies.** Cross-filter the dashboard to see how those patterns change for a segment of your audience.
- **Compare repositories.** See which of your stargazers also starred competing projects, the order in which the stars were observed, and how roles differ across those groups.
- **Search, segment, and export.** Filter by company, location, labels, or the facts you collect. Save segments and export results as CSV, subject to your project's limit.

<details>
<summary>See the audience overlap report</summary>

![Audience overlap report comparing shared stargazers, star order, and roles across repositories](.github/assets/overlap-intersection.png)

</details>

### Research with your own AI agent

- **Choose what to look for.** Define facts such as a person's role or the size of their company, then create up to five target profiles for each project.
- **Run your agent over MCP.** Connect Claude Code, Codex CLI, or Antigravity CLI to your instance. A research sub-agent gathers evidence from public sources, and an evaluation sub-agent applies your rules and scores profile fit.
- **Review the evidence.** Follow source links, check enrichment history, and review or correct results from the console.
- **Ask questions about your audience.** Connect a read-only MCP token to search your stargazers and query audience statistics from an AI client.

<details>
<summary>See a stargazer profile with cited evidence</summary>

![Stargazer profile with an enrichment summary, target profile scores, and source links for individual facts](.github/assets/people-person-page.png)

</details>

### Work with your team

Follow multiple public repositories from one instance. Invite teammates with owner or member roles and sign in with email codes. The console is available in English, French, German, Spanish, Brazilian Portuguese, and Simplified Chinese.

## Install with Docker

Docker Compose pulls `notifuse/gitaudience:v1.3.4` from [Docker Hub](https://hub.docker.com/r/notifuse/gitaudience) for Linux AMD64 or ARM64. The same image runs migrations, the API and console, and the background worker alongside PostgreSQL 18.

You'll need Docker Engine 25 or later, Docker Compose 2.24 or later, `curl`, OpenSSL, an SMTP server for sign-in emails, and a domain with an HTTPS reverse proxy. To add a project, you also need permission to create and install a GitHub App on the account that owns the public repository.

### 1. Download the release files

In an empty directory on your server, download the Compose file and backup script for `v1.3.4`.

```bash
gitaudience_release=v1.3.4
gitaudience_deploy="https://raw.githubusercontent.com/Notifuse/gitaudience/${gitaudience_release}/deploy"
curl -fsSL "$gitaudience_deploy/compose.yaml" -o compose.yaml
curl -fsSL "$gitaudience_deploy/backup.sh" -o backup.sh
```

### 2. Configure and start

Create `.env` next to `compose.yaml`. The commands below generate the two secrets. Replace the example domain, owner email, and SMTP settings in `.env` before starting.

```bash
(
  umask 077
  cat > .env <<EOF_ENV
GITAUDIENCE_VERSION=v1.3.4
PUBLIC_URL=https://audience.example.com
ROOT_EMAIL=you@example.com
API_BIND=127.0.0.1

POSTGRES_PASSWORD=$(openssl rand -hex 24)
SECRET_KEY=$(openssl rand -base64 32)

SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_FROM_EMAIL=gitaudience@example.com
SMTP_USERNAME=replace-me
SMTP_PASSWORD=replace-me
EOF_ENV
)
```

This example assumes the reverse proxy runs on the same host. Point it at `127.0.0.1:3000` and serve the full `PUBLIC_URL` over HTTPS. Set both SMTP credentials if your server requires authentication, or leave both empty for an unauthenticated relay.

```bash
docker compose up -d
docker compose ps -a
```

On first start, `migrate` exits with code `0`, then `api` and `worker` start. Visit `PUBLIC_URL`, sign in with `ROOT_EMAIL`, and follow the setup wizard to connect a public repository and your AI agent. [Add your first project](https://www.gitaudience.com/docs/guides/add-a-project/).

| Task | Where to start |
| --- | --- |
| Deploy with Coolify | Use [`deploy/compose.coolify.yaml`](deploy/compose.coolify.yaml) with `deploy` as the base directory. |
| Configure SMTP, a reverse proxy, or external PostgreSQL | See the [installation reference](https://www.gitaudience.com/docs/self-hosting/installation/#environment-variables). |
| Back up the database | Run `sh backup.sh`. Keep `SECRET_KEY` securely with your backups. It encrypts your GitHub App credentials. |
| Sign in if email is unavailable | Run `docker compose exec api gitaudience login-link you@example.com` to generate a one-time link. |

### Update an installation

Back up your database, read the [release notes](https://github.com/Notifuse/gitaudience/releases), and set `GITAUDIENCE_VERSION` to the new tag in `.env`. Use the matching Compose file if the release notes call for it.

```bash
docker compose pull
docker compose up -d
```

Compose runs database migrations before starting the API and worker.

<details>
<summary>Upgrade a pre-v1 installation using separate PostgreSQL accounts</summary>

Back up the database and old `.env`, then stop the existing `api` and `worker`. Keep the existing `SECRET_KEY`. In the new Compose configuration, use the old migration account password as `POSTGRES_PASSWORD` and remove `SESSION_SECRET`, `GITAUDIENCE_DB_PASSWORD`, `GITAUDIENCE_API_DB_PASSWORD`, and `GITAUDIENCE_WORKER_DB_PASSWORD` from the new `.env`.

For a dedicated Compose PostgreSQL cluster, download the [hardening script](deploy/postgres/harden-existing.sh) from the release and save it as `harden-existing.sh` beside `compose.yaml`. With the existing PostgreSQL container running, apply the script and adopt the initial migration:

```bash
docker compose exec -T -u postgres postgres sh < harden-existing.sh
docker compose pull
docker compose run --rm migrate migrate --adopt-init
docker compose up -d
```

The script preserves the application password and data, disables the old application logins, and restricts PostgreSQL administrator access to the local socket. It refuses clusters with other application databases. For external PostgreSQL, ask the database administrator to make the equivalent changes. Migration adoption checks the SQL hash and migration history. Existing sessions stay valid. Restart any GitHub authorization or email sign-in that was in progress.

</details>

## Free tier and hosting

Self-hosting is free for up to **500 processed stargazers per project**. You can still sync and browse the full audience of an eligible public repository. To unlock unlimited enrichment, add the GitAudience badge from **Settings → General → Enrichment limit** to your repository's README on its default branch, then click **Check now**. [Sponsorship](https://www.gitaudience.com/contact/?topic=sponsor) also lifts the limit.

GitAudience is source-available under [Elastic License 2.0 with hosting permission](LICENSE). Third-party hosted and managed services, including paid services, are permitted under the additional terms in `LICENSE`, which require keeping the GitAudience Sponsor banner functional.

## Data and privacy

GitAudience syncs public GitHub repository data and stores your team's results in your PostgreSQL database. Research runs through the AI client and model you choose. Their data-handling terms apply to the information you send them.

Your instance contacts `check.gitaudience.com` to verify limits using the public repository URL. The console loads Sponsor cards and can check for updates from an owner's browser. Person avatars may load from GitHub or Gravatar, where the email address is represented by a SHA-256 hash. External person avatars are off in demo mode. [Privacy policy](https://www.gitaudience.com/privacy/).

## Support and feedback

Use [GitHub Issues](https://github.com/Notifuse/gitaudience/issues) to report bugs or suggest features. Include your GitAudience version and the steps to reproduce the issue. GitAudience is maintained in-house and does not accept unsolicited pull requests. [Contribution policy](CONTRIBUTING.md).

For setup and everyday use, see the [documentation](https://www.gitaudience.com/docs/). For other questions, [contact the GitAudience team](https://www.gitaudience.com/contact/).
