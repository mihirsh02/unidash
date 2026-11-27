#!/bin/sh
# The Prometheus image's entrypoint: Prometheus itself, plus the one chore the
# backup cannot do for itself - removing the TSDB snapshots it asks for.
#
# Installed as /bin/unidash-prometheus by docker-compose.yml's prometheus
# build; the service's command (the flags) is passed straight through.
#
# Why here. Each backup asks Prometheus's admin API for a snapshot
# (POST /api/v1/admin/tsdb/snapshot), which Prometheus writes into
# /prometheus/snapshots/<name>: hard links to its blocks plus the in-memory
# head written out as one more block. The backup reads and archives it through
# a read-only mount of the volume, and then it has to go - a snapshot kept
# holds on to every block it links to, so a month of them keeps a month of
# deleted blocks on disk. But the snapshot belongs to Prometheus's user
# (nobody, 65534; directories 0755) and the backup runs as 10001, so the
# backup cannot delete it, and the admin API has no call that does. Rather
# than give the backup a capability to override file permissions, or a
# writable mount of the whole TSDB, the owner removes it: this loop, as
# Prometheus's own user, deletes every snapshot older than two hours, every
# ten minutes. A backup's snapshot is archived within minutes of being taken
# (JOB_TIMEOUT_SECONDS in deploy/scheduler.py caps a whole backup at an hour),
# so two hours never removes one that is still being read.
#
# The loop is a child of Prometheus once `exec` has replaced this shell, and
# stops with the container. If it ever dies, snapshots pile up and nothing
# else breaks; the backup logs how many it found left over.
#
# Restoring the TSDB is also done as this user, because the files must end up
# owned by it: `docker compose run --rm restore-history ...` (OPERATIONS.md,
# "Restoring").

set -eu

# Under --storage.tsdb.path, which docker-compose.yml sets to /prometheus.
SNAPSHOTS=/prometheus/snapshots

sweep() {
  while :; do
    if [ -d "$SNAPSHOTS" ]; then
      find "$SNAPSHOTS" -mindepth 1 -maxdepth 1 -type d -mmin +120 -exec rm -rf {} + 2>/dev/null || true
    fi
    sleep 600
  done
}

sweep &
exec /bin/prometheus "$@"
