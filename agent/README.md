# unidash-agent

One native binary per OS that does everything UniDash needs from a host. It
replaces node_exporter, process-exporter, windows_exporter (with its mssql
collector), postgres_exporter, mysqld_exporter, LibreHardwareMonitor, the
`unidash-agent.sh` / `.ps1` scripts and agent-updater. Installers are fully
offline. Design: [SPEC.md](SPEC.md).

| | Linux | Windows |
|---|---|---|
| Port | 9100 | 9182 |
| Binary | `/usr/local/bin/unidash-agent` | `C:\Program Files\UniDash\unidash-agent.exe` |
| Config | `/etc/unidash/agent.json` (0600) | `C:\ProgramData\UniDash\agent.json` (SYSTEM + Administrators) |
| State | `/var/lib/unidash/` | `C:\ProgramData\UniDash\state\` |
| Log | journal / syslog | `C:\ProgramData\UniDash\agent.log` |
| Service | systemd, OpenRC or SysV | Windows service `unidash-agent` |

## Install

The packages UniDash serves (`/api/agent/updates/files/<name>`, listed in
`/api/agent/updates/stable/manifest.txt`) carry its address: installed with
no flags, the agent announces there and reports activity. A machine already
in UniDash, announcing from its own address, is adopted and issued its key;
one UniDash has never seen is created pending for an admin to approve. An
enrolment code (Admin → Enrolment codes) is only needed when that rule cannot
hold: a different address, a row whose key is bound to an earlier install,
or a dashboard with open enrolment off.

**One script for any machine** - [install/install-agent.sh](install/install-agent.sh)
(Linux) and [install/install-agent.ps1](install/install-agent.ps1) (Windows)
pick the package for the distribution and CPU, fetch it from UniDash over TLS
pinned to the UniDash Internal CA, check it against the manifest and install
it; re-run, they update. For a fleet, push them with whatever runs commands on
many machines (an SSH loop, Ansible, a GPO or Intune script):

```sh
sudo sh install-agent.sh                                   # Linux
powershell -ExecutionPolicy Bypass -File install-agent.ps1 # Windows, elevated
```

Another UniDash is the first argument (`-Url` on Windows), an enrolment code
`UNIDASH_CODE=<code>` (`-Code`), and `UNIDASH_DOWNLOAD_ONLY=1` (`-DownloadOnly`)
fetches and checks without installing.

**Debian / Ubuntu / RHEL / Rocky / Alma / Fedora / SUSE / Alpine**, by hand

```sh
sudo apt install ./unidash-agent-<ver>-linux-amd64.deb     # or: dnf install ./….rpm  /  apk add --allow-untrusted ./….apk
```

That is all: the package registers and starts the service, which announces to
the built-in address. A code, or another address, goes on the install:
`sudo unidash-agent install --code <code>` (or
`sudo UNIDASH_ENROLL_CODE=<code> apt install ./….deb`).

**Any other Linux** (tar.gz): `sudo ./install.sh` (flags as above, optional).

**Windows**: run `unidash-agent-setup-<ver>-windows-amd64.exe` (the address is
pre-filled; the code is optional), or silently, as a GPO / Intune / SCCM
command line: `unidash-agent-setup-<ver>-windows-amd64.exe /VERYSILENT`.

Install flags (all optional, re-running `install` changes only what is given):

| Flag | |
|---|---|
| `--api-url` | UniDash address. Use the site's canonical name: other names redirect and the announce is lost. |
| `--code` | One-time enrolment code. Swapped for a per-machine key on the first announce. |
| `--ca-cert` | CA file to trust for UniDash and the updater (copied beside the config). Not needed for UniDash's own: the agent carries the UniDash Internal CA (`unidash-ca.pem`) and installs it when none is set. Trusted beside the system's roots. |
| `--port` | Metrics port (default 9100 / 9182). |
| `--update-url`, `--update-key`, `--channel` | Where the signed manifest is fetched from and the key it must verify against. Without them the agent uses UniDash itself (`<api-url>/api/agent/updates`, which serves only the `stable` channel) and the key built into the binary, so self-update works with no flags at all. |
| `--no-auto-update` | Never self-update, including when asked from UniDash. |
| `--watch-webhook` | Cliq webhook: alert when UniDash stops answering from this machine. |
| `--metrics-token` | Require `Authorization: Bearer <token>` on `/metrics`. |
| `--activity`, `--no-activity` | Report who signed in, what they ran and whether they were elevated, for the server page's Activity panel (below). On by default in the packages UniDash serves; off in a build without a built-in address unless asked. |

Other commands: `uninstall` (keeps config), `start`, `stop`, `version`,
`metrics`, which prints the page Prometheus would get, `activity [hours]`
(below), and `run`, what the service runs.

### Databases

Add them to the config; each is served at `/metrics?module=db&name=<name>`:

```json
"databases": [
  {"name": "orders", "engine": "postgres", "host": "127.0.0.1", "user": "unidash_monitor", "password_file": "/etc/unidash/orders.pw"},
  {"name": "shop",   "engine": "mysql",    "host": "127.0.0.1", "user": "unidash_monitor", "password_file": "/etc/unidash/shop.pw"}
]
```

Monitoring role: Postgres `GRANT pg_monitor TO unidash_monitor;` MySQL/MariaDB
`GRANT PROCESS, REPLICATION CLIENT, SELECT ON *.* TO 'unidash_monitor'@'localhost';`.
SQL Server needs nothing: every local instance is read from its performance
counters and appears on the host page.

## Activity

With `--activity` the agent reads the host's own record of sign-ins,
sign-outs, failed sign-ins, commands and elevations once a minute and posts
it with its agent key to `POST /api/agent/servers/<id>/activity`; the
server's page shows it as sessions. A cursor in the state dir moves only
once the API has the batch, at most 200 events a minute; the first read
after switching it on goes 10 minutes back, never further.

Linux: sshd, login, su and sudo from the journal (or `/var/log/auth.log` /
`secure` without one). Commands typed at a bash or zsh prompt come from
`/etc/profile.d/unidash-activity.sh`, which `install --activity` writes and
`--no-activity` or `uninstall` removes: it logs each line to the journal as
`unidash-cmd`. It is a courtesy record - a user can unset it, and sh/dash
get nothing - not an audit trail. From the journal, sshd, sudo, su and login
lines count only when uid 0 wrote them, and a hook line is attributed to the
uid that sent it, so a user cannot forge another's sign-in or command; the
auth.log fallback has no sender field and cannot check this.

Windows: the Security log (4624/4625/4634/4647/4778/4779 for sessions,
4688 for every process a signed-in person starts, with its command line) and
PowerShell's script block log (4104, what was typed at a prompt; Windows
PowerShell and PowerShell 7). `install --activity` turns on the audit
subcategories Logon, Logoff, Other Logon/Logoff Events and Process Creation
and the registry values `ProcessCreationIncludeCmdLine_Enabled` and
`EnableScriptBlockLogging`, and raises a Security log under 64 MB to 64 MB
(process creation fills Windows' 20 MB default in hours; a bigger log is
left alone); `--no-activity` leaves them as they are. On a
domain-joined host Group Policy may overwrite them at its next refresh - set
the same four subcategories and two values there - and the agent logs once
an hour when it finds one off. An admin's two UAC tokens are one session:
what runs under the full token is an elevation. SYSTEM, services and
network logons are never reported, which keeps the agent's own runs out.

`unidash-agent activity` prints, as JSON, what the agent would send from
the last 10 minutes (run elevated on Windows), for checking the policy took.

## CPU temperature on Windows

Windows has no driver-free CPU sensor, so the agent uses two sources:

- **PawnIO** (signed driver, 2.2.0, modules 0.2.11, in `pawnio/`): embedded in
  the exe. The service installs it silently the first time it finds it
  missing, so the setup wizard, a bare exe and a self-update all get it.
  Reported as `unidash_temperature_celsius{kind="cpu"}` with `sensor="CPU Package"`
  and `"Core 0"`, `"Core 1"`... on Intel; `"CPU Tctl"` only on AMD.
- **IPMI** (servers with a BMC): used automatically when Windows' IPMI driver
  (`IPMIDRV`) is running. The BMC's temperature sensors are read every minute
  in a short-lived child process; CPU, memory and other board sensors are
  labelled `kind="cpu"`, `"memory"` and `"board"`.
## Updates

Two triggers, one path:

- **Scheduled:** daily (random 0–2 h delay) from `<update-url>/<channel>/manifest.txt` - by default UniDash's own `/api/agent/updates/stable/manifest.txt`.
- **From UniDash:** the server's "update agent" toggle. The next announce (≤5 min) triggers a check.

The manifest must carry a valid RSA signature, the right channel and a serial
no older than the last one seen. The binary must match the manifest's SHA-256
and pass a self-test, then it replaces the running one. A version that fails to
stay up for three starts is rolled back and held until a newer one is published.

Manifest entry for the agent: `file unidash_agent <version> <platform> <file> <sha256>`, where the platform names the installer kind too: `linux-amd64-deb` / `-rpm` / `-apk` / `-tar` (also `linux-arm64-*`, `linux-armv7-*`) and `windows-amd64-setup` / `windows-arm64-setup`. `agent/build.sh` writes and signs it.

Each step is reported in the agent's announcements (`update` in the
payload: downloading, installing, verifying, ok or failed, with the version),
and the dashboard's Admin → Agents tab shows it per machine as it happens; a
version that did not stay up shows as failed with the reason, and Retry asks
the agent again.

## Build

```sh
go install github.com/goreleaser/nfpm/v2/cmd/nfpm@latest
./build.sh [version]    # tests, then dist/: binaries, deb/rpm/apk, tar.gz, SHA256SUMS
```

## Footprint (measured)

| | unidash-agent | replaces |
|---|---|---|
| Linux, RSS | 12.8 MB | node_exporter alone: 19.4 MB, plus process-exporter and a bash script every 30 s |
| Windows, private working set | 12.6 MB | windows_exporter: 13.4 MB, plus PowerShell every minute |
| CPU per scrape | ~4 ms | |

Slow checks (apt/dnf hourly, Windows Update every 3 h) run in a short-lived
child process, so their memory is returned when they finish.
