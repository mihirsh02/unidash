# Containers and serving the build

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Containers

Production is nine containers on one private network: PostgreSQL, the API,
Prometheus, Alertmanager, `web` (nginx, terminating TLS), a `scheduler`
that takes the nightly backup, runs the weekly restore drill and the monthly
restore rehearsal, `snmp-exporter`, which asks network devices for their
figures over SNMP on Prometheus' behalf (never published; it talks to the
devices over UDP 161), `events`, which receives their traps and syslog, and
`control`, which restarts the others and cleans up old images when the admin
panel asks (the only one with the Docker socket; OPERATIONS.md, "The admin
panel"). Every container runs with a read-only root filesystem
and a PID limit (the HARDENING block of `docker-compose.yml`). It needs
Docker Engine 26 or later with Compose 2.26 or later: the stack mounts parts
of one volume into different containers (`volume.subpath`), which older
versions reject. Today it runs under Docker Desktop on the office laptop;
next it moves to a Linux Docker host - cloud or physical, not decided yet -
unchanged (OPERATIONS.md, "A Linux host (cloud or physical)"). On a fresh host:

```bash
git clone <this repository> unidash && cd unidash
docker compose up -d --build                  # creates every secret on first start
docker compose run --rm settings set web UNIDASH_ALSO_SERVE 172.23.4.109   # if needed
docker compose run --rm -T settings put web/tls/unidash.crt < fullchain.pem
docker compose run --rm -T settings put web/tls/unidash.key < privkey.pem
docker compose restart web                    # reads the certificate (deploy/CERTIFICATE.md)
docker compose run --rm -w /srv/backend api python -m app.users create-admin <name>
open https://unidash.crimsoni.com
```

**Settings live in a Docker volume, not in the checkout.** Every setting and
secret the stack uses is in the `settings` volume, created on the first
`docker compose up` by the one-shot `settings-init` service, and every
configuration file is baked into an image at build time. Once built, the
running stack reads nothing from the host: deleting any folder, the checkout
included, cannot break it or its next restart, and a redeploy works from any
copy of the repository. (It used to mount `.env`, `certs/` and
`prometheus/secrets/` from the checkout; on 2026-09-23 that folder was deleted
under the running stack and Cliq alerts stopped.) The volume's layout, the
`settings` commands and which service to restart after a change are in
[OPERATIONS.md, "The settings volume"](../OPERATIONS.md#the-settings-volume);
`deploy/compose/settings.py` documents every file and command.

A `.env` beside `docker-compose.yml` is optional and holds nothing secret:
the published ports, `UNIDASH_VERSION`, `PROM_RETENTION`, and `COMPOSE_FILE`
for the backup-share override. `.env.compose.example` lists them, and says
where each value that used to be in `.env` went.

**One URL.** The site answers as `UNIDASH_HOSTNAME`, plus any names or IPv4
addresses in `UNIDASH_ALSO_SERVE` (typically the host's own IP, for machines
that cannot resolve the name yet). Every other name that reaches it -
`https://unidash/`, `localhost`, another address of the host - is redirected
to `UNIDASH_HOSTNAME`, never served, so every URL in use is one the
certificate covers.

**TLS.** The web container terminates TLS itself, on 443, and port 80 only
redirects to it - so the API sees every browser's real address, which its
login throttle, rate limiter and first-admin gate all depend on. With no
certificate in the settings volume it serves a 30-day self-signed one and
warns on every start; HSTS switches itself on once a real certificate names
the host. [deploy/CERTIFICATE.md](../deploy/CERTIFICATE.md) covers getting one,
installing it and renewing it.

**Who can reach it.** Only `172.23.4.0/24` and `172.23.5.0/24` by default
(`UNIDASH_ALLOWED_NETS` in `web`). nginx answers anyone else with 403 before a
request gets near the API.

**The first admin** is created from inside the API container, as above: the
setup screen only accepts a request from the API's own host, and a browser
always reaches the API through `web` ([The first admin](accounts-and-roles.md#the-first-admin)).

**Backups are automatic** - daily, verified, with a weekly restore drill and
a monthly rehearsal that brings a whole UniDash back from the newest one. A
run holds the database, the inventory, the settings volume (so every backup
is a secret) and the history - Prometheus's TSDB and Alertmanager's silences;
OPERATIONS.md, "Backups", is the one list of what is in it. OPERATIONS.md
also has restores, upgrades and rollback (each build is tagged `<date>-<sha>`
by `python tools/release.py --write-env`; `--rollback <tag>` goes back to
one), secret rotation and what to look at when something is wrong.

**The project is `unidash-prod`** (`name:` in `docker-compose.yml`), so plain
`docker compose ...` from any checkout reaches the running stack, and its
volumes are `unidash-prod_settings`, `unidash-prod_pgdata` and so on.

**The host matters for two settings.** Docker Desktop, the current host,
does not preserve client addresses, so the allowlist and the rate limiter
need workarounds there; a Linux host gets real addresses and
the workarounds come off again. OPERATIONS.md,
["Docker Desktop"](../OPERATIONS.md#docker-desktop) and
["A Linux host (cloud or physical)"](../OPERATIONS.md#a-linux-host-cloud-or-physical), has both.

To check the stack works end to end - build, start, the page and its assets,
the gates, sign-in, a server reaching Prometheus, a backup, a restore drill
and a real restore - run `sh deploy/compose/smoke.sh` (on Git Bash, prefix
`MSYS_NO_PATHCONV=1`), as its own project on ports 8089/8449 beside any real
stack; it tears itself down, volumes and images included, pass or fail. Jenkins
builds and scans both images on every build and runs the smoke test on `main` before
the Deploy stage.

`deploy/compose/` holds the two Dockerfiles, the nginx configuration and its
start-up scripts, Prometheus's entrypoint (which removes the TSDB snapshots
the backup takes), the Postgres init script that creates the app role, the
settings tool (`settings.py`) and the launcher that loads its files into the
API image's processes (`with_settings.py`), the smoke test, the backup-share
override, the SNMP exporter's configuration (`snmp.yml`, with the generator
input it corresponds to in `snmp-generator.yml`), and generated copies of
the Prometheus and Alertmanager configs pointed at the service names (a test
fails if they drift from the canonical ones). Nothing about the code knows it
is in a container - every path is a `UNIDASH_*` variable.

## Serving the build

`deploy/compose/nginx.conf` is the production shape: the built assets, and
`/api`, `/prom` and `/alertmanager` proxied to their services on the same
origin. Prometheus and Alertmanager are proxied **read-only** and to admins
only: anything but a GET through that path would be a write around the API's
login - silencing every alert, say. The response carries a
Content-Security-Policy that allows no inline scripts, which is why nothing in
`index.html` is a `<script>` block, and no inline styles either:

```text
default-src 'self'; script-src 'self'; style-src 'self' 'sha256-<hash>';
img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none';
base-uri 'self'; form-action 'self'; frame-ancestors 'self'
```

The one inline style is the stylesheet the build folds into `index.html` as a
`<style>` block, to save a render-blocking request (`vite.config.js`,
`inlineCss`); it is allowed by its SHA-256 and nothing else. The build writes
the hash to `dist/csp-hashes.json`, the web image's `web-csp.sh` turns it into
`$unidash_style_hashes` at start (and refuses to start without it), and every
policy in `nginx.conf` names that variable. `npm run csp` (run in CI's build
job) hashes the built page again and fails if the two disagree or if any
element in `index.html` carries a `style` attribute. React's `style={{...}}`
props are set through the CSSOM, which a policy does not restrict; what would
break is markup - a `style="..."` attribute, `setAttribute('style', ...)`, an
`innerHTML` carrying either, or a library injecting a `<style>` - and there is
none of it in `src/`.

A redeploy renames every hashed chunk. A dashboard already open reloads itself
once when it first asks for a chunk that no longer exists, so a wall display
comes back on the new build rather than going blank.

### HTTPS on the Vite servers (development only)

The Vite dev and preview servers are plain HTTP unless `certs/unidash.key`
and `certs/unidash.crt` exist, in which case they serve TLS on the same ports
and forward `X-Forwarded-Proto` so the API marks the session cookie `Secure`.
Make the certificate once, listing this machine's addresses, and add
`certs/unidash.crt` to the trust store of the OS or browser you test with:

```bash
deploy/make-local-cert.sh 192.168.1.7
```

The certificate covers `localhost`, `unidash`, `unidash.internal` and the
addresses given. `certs/` is gitignored: the key is a secret. The container
stack does not read `certs/`; its certificate is in the settings volume (see
"Containers"). A browser audit of a LAN address passes the security checks
only over HTTPS, which is what this is for.
