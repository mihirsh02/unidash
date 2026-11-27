# UniDash Agent — Spec

One native Go binary (`unidash-agent`) replacing node_exporter, windows_exporter,
process-exporter, postgres/mysqld exporters, the mssql collector, the
`unidash-agent.sh/.ps1` scripts and `agent-updater`. Exposes **only** the
metrics UniDash reads.

## Runtime
- Windows Service / systemd (OpenRC, SysV fallback). Runs as root/SYSTEM
  (needed for SMART temps, update checks, process memory).
- One HTTP listener: `:9100` Linux, `:9182` Windows (configurable).
  - `GET /metrics` — host + process metrics.
  - `GET /metrics?module=db&name=<db>` — one configured database.
  - Optional bearer token (off by default).
- Config: `/etc/unidash/agent.json` or `C:\ProgramData\UniDash\agent.json`
  (Admins/SYSTEM ACL, 0600). Keys: `api_url`, `enroll_code`, `ca_cert`,
  `port`, `watch_webhook`, `auto_update`, `update_url`, `channel`,
  `metrics_token`, `update_search` (Windows: auto | online | offline), `activity`,
  `databases: [{name, engine, host, port, user, password_file, dbname, sslmode}]`.
- State dir: `/var/lib/unidash` / `C:\ProgramData\UniDash\state`
  (`agent.key`, `server.id`, `announce.state`, `watch.state`, `update.state`,
  `activity.cursor`, `activity.json`).

## Metrics (names identical to today's exporters so dashboards/alerts/scan/reconcile keep working)
Linux: `node_cpu_seconds_total{cpu,mode}`, `node_cpu_info{model_name}`,
`node_memory_{MemAvailable,MemTotal,SwapTotal,SwapFree}_bytes`,
`node_filesystem_{avail,size}_bytes{device,mountpoint,fstype}`,
`node_disk_info{device,rotational,model}`, `node_disk_{io_time_seconds,read_bytes,written_bytes}_total`,
`node_network_{receive,transmit}_bytes_total{device}`, `node_load1`, `node_boot_time_seconds`,
`node_uname_info{nodename,release,machine,domainname,sysname,version}`, `node_os_info{pretty_name,...}`,
`node_dmi_info{...}` (no serials), `node_systemd_unit_state{name,state}` (allow-listed units, failed/active only),
`node_exporter_build_info{version}`, `node_textfile_mtime_seconds{file="updates.prom"}`,
`apt_*`/`yum_*` upgrade metrics, `node_reboot_required`, `updates_last_install_timestamp_seconds`,
`namedprocess_namegroup_{cpu_seconds_total,memory_bytes{memtype="resident"},num_procs}{groupname}`.

Windows: `windows_cpu_time_total{core,mode}`, `windows_cpu_info{name,architecture}`,
`windows_cpu_info_core`, `windows_cpu_info_logical_processor`,
`windows_memory_{available,physical_total}_bytes`,
`windows_logical_disk_{free_bytes,size_bytes,idle_seconds_total,read_bytes_total,write_bytes_total,info}`,
`windows_net_bytes_{received,sent}_total`, `windows_system_processor_queue_length`,
`windows_system_boot_time_timestamp`, `windows_os_info`, `windows_os_hostname{hostname,domain}`,
`windows_pagefile_{limit,free}_bytes{file}`, `windows_service_state{name,state="running"}` (running only),
`windows_service_start_mode{name,start_mode="auto"}` (auto only), `windows_service_process{name,process_id}`,
`windows_process_{cpu_time_total,working_set_bytes}{process_id}`, `windows_update_pending_info{title,severity,category}`,
`windows_update_scrape_timestamp_seconds`, `windows_thermalzone_temperature_celsius{name}`,
`windows_exporter_build_info{version}`, `windows_exporter_collector_success{collector}`.

Both: `unidash_temperature_celsius{kind,sensor,device?}`, `unidash_temperature_last_run_timestamp_seconds`,
`unidash_agent_info{version}`, `unidash_machine_info{manufacturer,model}`,
`unidash_physical_disk_info{disk,media_type,model}`, `unidash_updater_component_info`,
`unidash_updater_last_run_timestamp_seconds`, `process_start_time_seconds`, `process_resident_memory_bytes`.

DB (`module=db`): the pg_*, mysql_*, windows_mssql_* series listed in UniDash `docs/metrics.md`.

Expensive collectors (package updates, Windows Update) run on their own timer
(60 min / 3 h) and are served from cache; everything else is collected per scrape.

## Announce (unchanged API)
`POST /api/agent/announce`, every 5 min or on payload change, only after the
listener is up. Payload `{serial,hostname,os,addresses,port,agent_version,watcher,platform?,host_serial?}`.
Auth: `X-UniDash-Agent-Key` if held, else `Authorization: Bearer <enroll_code>`.
Save returned `agent_key`; drop code once key held; on 401 "enrolment code" drop code;
on 401/403 "agent key" log and back off.

## Activity (opt-in: `activity: true`, `install --activity`)
Once a minute, `POST /api/agent/servers/<id>/activity` with the agent key: up to 200 events
`{at, kind, user, source, method, session, detail, key}` read since a cursor (state dir) that
moves on 2xx only. Linux: journalctl (sshd/login/su/sudo/unidash-cmd) or auth.log; commands via a
profile.d bash/zsh hook. Windows: Security 4624/4625/4634/4647/4688/4778/4779 + PowerShell 4104
through wevtapi; UAC linked tokens are one session, full-token processes are `elevation`.

## Outside watcher (unchanged)
If `watch_webhook` set: `GET /api/health` every 60 s, alert Cliq after 3 failures, once on recovery.

## Self-update — both paths, one installer routine
1. **Scheduled:** daily (+ random 0–2 h) fetch `<update_url>/<channel>/manifest.txt` + `.sig`
   (`update_url` defaults to `<api_url>/api/agent/updates`; only `stable` is served),
   verify RSA-3072/SHA-256 with embedded public key, `channel` match, `serial` ≥ stored,
   pick `file unidash_agent <ver> <platform-kind> <name> <sha256>` (e.g. `linux-amd64-deb`, `windows-amd64-setup`).
2. **Admin "update now":** uses UniDash's existing per-server update toggle
   (`agent_update_requested`, `src/lib/agentVersion.js`, `setAgentUpdate`). Takes effect at the
   next announce (≤5 min). Announce reply `update:{version,sha256}` → fetch same
   signed manifest immediately; the version must be in it (API offer is a trigger, not a source of truth).
Install: download → sha256 check → `<bin>.new` → `--selftest` → swap, keeping `<bin>.old` → restart →
new process must serve `/metrics` within 30 s else restore `.old` and mark version held.
`auto_update: false` vetoes both.

## Offline install
Installers never touch the internet. Every package is self-contained: static Go binary
(no runtime deps; the Windows exe embeds PawnIO and installs it itself), CA cert via
`--ca-cert <file>`. Only network use after install is the LAN: UniDash API (announce),
updater URL (self-update), Prometheus scraping in. Windows Update search defaults to
WSUS/local (`online: false`), switchable per host.

## Packaging
`GOOS={linux,windows} GOARCH={amd64,arm64}` (+ linux/arm v7), CGO off.
Windows: `unidash-agent.exe install --api-url … --code …` registers the service, ACLs the config, opens the firewall port. No MSI (WiX v7 needs a paid OSMF EULA; decided 2026-10-27).
Linux: nfpm `.deb`/`.rpm`/`.apk` + `tar.gz` with `install.sh` (systemd/OpenRC/SysV).
Uninstall removes service, firewall rule, binary; keeps config unless purged.

## UniDash changes (small)
1. `prometheus.yml`: drop `unidash_process` job; `unidash_db` targets → host port with `module=db&name=`.
2. `agent.py`: `update` offer reads version from the published stable manifest instead of bundled scripts; update `AGENT_SCRIPTS`/`read_bundled` and the two script tests.
3. Optional: `credentials_file` on job `unidash` when metrics token enabled.
