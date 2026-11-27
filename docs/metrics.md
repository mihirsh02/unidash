# Metrics

Part of the UniDash documentation; the index is in the [README](../README.md#documentation).

## Metric dialects

Every exporter names the same thing differently, so each OS gets one dialect -
a module of its own under [`src/metrics/`](../src/metrics), put together by
[`src/metrics.js`](../src/metrics.js) - and the UI asks for a metric by *role*:

| Requirement | Linux (`node_*` series, from unidash-agent) | Windows (`windows_*` series, from unidash-agent) | Network device (SNMP) |
| --- | --- | --- | --- |
| CPU % | `node_cpu_seconds_total` | `windows_cpu_time_total` | `hrProcessorLoad`, where the device has it |
| RAM % | `node_memory_MemAvailable_bytes` | `windows_memory_available_bytes` | `hrStorageUsed` / `hrStorageSize` of the RAM pool, where it has them |
| Disk % | `node_filesystem_avail_bytes` | `windows_logical_disk_free_bytes` | — |
| Disk I/O | `node_disk_io_time_seconds_total` | `windows_logical_disk_idle_seconds_total` | — |
| Read / write | `node_disk_{read,written}_bytes_total` | `windows_logical_disk_{read,write}_bytes_total` | — |
| Network RX/TX | `node_network_{receive,transmit}_bytes_total` | `windows_net_bytes_{received,sent}_total` | `ifHCInOctets` / `ifHCOutOctets`, physical ports added up |
| Load | `node_load1` | `windows_system_processor_queue_length` | — |
| Swap / page file | `node_memory_Swap{Total,Free}_bytes` | `windows_pagefile_{limit,free}_bytes`, every page file summed | — |
| Uptime | `node_boot_time_seconds` | `windows_system_boot_time_timestamp` | `sysUpTime` (hundredths of a second) |
| Interfaces | — | — | `ifOperStatus`, `ifAdminStatus`, `ifHighSpeed`, `ifType_info`, the octet, error and discard counters |
| Up / down | `up` | `up` | `up` of the `unidash_snmp` job |

One consequence worth knowing: **Windows has no load average.** Processor queue
length — threads waiting on a core — is the accepted analogue, and the panel is
labelled as such.


Unlettered Windows volumes (`HarddiskVolume2`, recovery partitions) are filtered
out — they sit near full permanently and would otherwise dominate the disk panel
and trip disk alerts.

A fleet-wide query unions the dialects with PromQL `or`, so the overview costs a
fixed five queries whatever the fleet size, rather than five per server.

**Network devices** are read through `snmp-exporter`, a service in the stack
(`deploy/compose/snmp.yml` says what it asks for: IF-MIB's interface table
and the system group of every device; HOST-RESOURCES-MIB's processors and
storage for every type but a UPS, a PDU and a sensor; and the vendor modules
of the device's type, below). Every series is named after its MIB object and
carries the interface's `ifIndex`, `ifName`, `ifAlias` and `ifDescr`, and
every series of a device carries its `device_type` label. A device's page has an **Interfaces**
panel - every port with its state, speed, traffic and errors, an enabled port
with no link first, and the busiest charted - and none of a server's disk,
services, updates or temperature panels; its card counts enabled ports up and
down in the rings' places, with CPU and memory where the device reports them.
Many switches do not implement HOST-RESOURCES-MIB, and then those two are
simply absent. The `unidash-network` rule group alerts on an interface that
lost its link, errors, a saturated link, a restart, and CPU or memory.

**By device type.** The file_sd document gives every network target a
`device_type` label, and the `unidash_snmp` job picks the modules it asks the
exporter for by it - a list per type, every vendor this build knows for the
type, since a device answers for its own vendor's MIB and returns nothing,
in one round trip, for the others. Each type's figures are a role in
[`src/metrics/network.js`](../src/metrics/network.js) that tries the vendors'
MIBs first and the standard one last, one series per device (`server_id`,
`server_name`), so a panel reads `upsRuntime` without knowing whose UPS it
is. The page shows the type's own panel only once the device reports
something for it:

| Type | Modules asked for | Panel, and its roles | Read from |
| --- | --- | --- | --- |
| Switch, router | `cisco_device`, `arista_sw`, `juniper`, `mikrotik`, `dell_network`, `dlink` | Interfaces | IF-MIB; CPU and memory from HOST-RESOURCES-MIB; the vendor modules' CPU, memory and environment tables are collected for ad-hoc queries |
| Firewall | `paloalto_fw`, `sophos_xg`, `cisco_device`, `juniper` | Interfaces | as above; Palo Alto's sessions, Sophos's services |
| NAS | `synology`, `readynas` | Storage: `nasStorageUsed`, `nasStorageSize` (bytes, per `volume`) | Synology `raidTotalSize` - `raidFreeSize`; ReadyNAS `volumeSize` - `volumeFreeSpace` (MB) named by `volumeName`; else HOST-RESOURCES-MIB's fixed disks (`hrStorageType` 1.3.6.1.2.1.25.2.1.4) x `hrStorageAllocationUnits` |
| Access point | `ubiquiti_unifi`, `eap`, `cisco_wlc` | Wireless clients: `wapClients` | UniFi `unifiVapNumStations` (every SSID added up), TP-Link EAP `clientCount`, Cisco WLC `bsnDot11EssNumberOfMobileStations` |
| NIC | `cisco_imc`, `dell`, `hpe` (CIMC, iDRAC, iLO) | Interfaces | the controllers' own health tables, collected for ad-hoc queries |
| UPS | `ups_mib`, `apcups`, `cyberpower`, `powercom` (no HOST-RESOURCES-MIB) | UPS: `upsOnBattery` (1 on battery), `upsRuntime` (seconds), `upsCharge` (%), `upsLoad` (%), `upsInputVoltage` (V) | APC `upsBasicOutputStatus` onBattery, `upsAdvBatteryRunTimeRemaining_seconds`, `upsHighPrec*` / `upsAdv*` capacity, load and line voltage; CyberPower `upsBaseOutputStatus` onBattery(3), `upsAdvance*` (runtime in ticks, voltage in tenths); PowerCom `upsBaseOutputStatus`, `upsSmart*`; RFC 1628 `upsOutputSource` battery(5), `upsEstimatedMinutesRemaining`, `upsEstimatedChargeRemaining`, `upsOutputPercentLoad` (the most loaded phase), `upsInputVoltage` (the lowest line) |
| PDU | `raritan_pdu2` (+ `raritan_pdu2_digits`), `servertech_sentry3`, `servertech_sentry4`, `infrapower_pdu`, `liebert_pdu`, `apcups` | PDU load: `pduLoad` (amps, the total), `pduOutletLoad` (amps, per `outlet`, or per bank) | APC `rPDU2PhaseStatusCurrent` / `rPDU2BankStatusCurrent` (tenths); Raritan `measurements{Inlet,Outlet}SensorValue{sensorType="rmsCurrent"}` / 10^`{inlet,outlet}SensorDecimalDigits`; Sentry3 `infeedLoadValue` / `outletLoadValue` and Sentry4 `st4LineCurrent` / `st4OutletCurrent` (hundredths); Liebert `lgpPduPsLineEntryEcHundredths` / `lgpPduRcpEntryEcHundredths`; InfraPower `pduMainLoadAmp` |
| Environmental sensor | `entity_sensor`, `akcp_sensorprobe`, `netbotz`, `apcups` (no HOST-RESOURCES-MIB) | Sensors: `sensorTemperatures` (°C) and `sensorHumidities` (% RH) per `sensor`; `sensorTemperature` (the hottest) and `sensorHumidity` (the average) per device | AKCP `sensorProbeTempDegree` (in its unit), `sensorProbeHumidityPercent`; NetBotz `tempSensorValue`, `humiSensorValue` (tenths); APC `rPDU2SensorTempHumidityStatus*`, `iemStatusProbeCurrent{Temp,Humid}`; else ENTITY-SENSOR-MIB `entPhySensorValue` of type celsius(8) / percentRH(9) x 10^(3 x (`entPhySensorScale` - 9)), `entPhySensorPrecision` decimals, ok sensors only, named by `entPhysicalName` |

A UPS, a PDU and a sensor box show the Interfaces panel only if they report
an interface (most report their management port). The vendor modules are the
exporter's shipped ones, copied unchanged; the four hand-written ones, and
the MIB each OID was read from, are at the end of `snmp.yml`. The
`unidash-network` rule group alerts per type as well: UPSOnBattery,
UPSBatteryLow, UPSOverload, PDULoadHigh, SensorTemperatureHigh,
SensorHumidityOutOfRange and NASVolumeFull ([Alerting](alerting.md#alerting)).

Two things differ from the servers. The row's port is the device's SNMP port,
161 by default (rows stored with 9116, the old default, which was
`snmp_exporter`'s own port, are moved on read - `store_migrate._migrate`), handed to
the exporter as `target=host:port` only when it is not 161. And SNMP is UDP,
so nothing judges a network row by a TCP connect: an announcing agent's
addresses are taken as given (the scrape's `up` says whether they answer),
and the scan does not try UDP at all.

### Databases

A database is not a dialect of its machine - one Windows host can run Postgres
beside SQL Server - so its queries live apart, in
[`src/lib/databaseMetrics.js`](../src/lib/databaseMetrics.js), one query per
question for all of a machine's databases with each engine an arm of it
(about a dozen instant queries and two ranges, however many databases). The
names are the ones postgres_exporter 0.20.1, mysqld_exporter 0.20.0 and
windows_exporter 0.31.8 published, which the agent keeps so the queries and
rules did not have to change:

| Question | PostgreSQL | MySQL | SQL Server |
| --- | --- | --- | --- |
| Up | `pg_up` | `mysql_up` | `windows_mssql_collector_success` |
| Version | `pg_static` | `mysql_version_info` | `windows_mssql_instance_info` |
| Connections / max | `pg_stat_activity_count` / `pg_settings_max_connections` | `mysql_global_status_threads_connected` / `mysql_global_variables_max_connections` | `windows_mssql_genstats_user_connections` (no max is published) |
| Work a second | `pg_stat_database_xact_{commit,rollback}` | `mysql_global_status_questions` | `windows_mssql_sqlstats_batch_requests` |
| Cache hit ratio | `pg_stat_database_blks_{hit,read}` | `mysql_global_status_innodb_buffer_pool_{reads,read_requests}` | `windows_mssql_bufman_buffer_cache_{hits,lookups}` |
| Replication | `pg_replication_is_replica`, `pg_replication_lag_seconds` | `mysql_slave_status_seconds_behind_{master,source}` | - |
| Size | `pg_database_size_bytes` | `mysql_info_schema_table_size` (collector off by default) | `windows_mssql_databases_data_files_size_bytes` |
| Deadlocks | `pg_stat_database_deadlocks` | `mysql_info_schema_innodb_metrics_lock_lock_deadlocks_total` | `windows_mssql_locks_deadlocks` |
| Longest transaction | `pg_stat_activity_max_tx_duration` | `mysql_info_schema_processlist_threads` (queries over 10 min) | `windows_mssql_transactions_longest_transaction_running_seconds` |
| Waiting on locks | `pg_stat_activity_count{wait_event_type="Lock"}` | `mysql_global_status_innodb_row_lock_current_waits` | `windows_mssql_genstats_blocked_processes` |

Every answer is grouped `by (server_id, engine, db_name)`: `server_id` so the
API can scope it to the caller's machines, the other two so the panel can find
its database in it. The versions are asked raw instead, because the API
withholds them from a signed-out caller by metric name (an exact release is
what says a server is worth attacking), and aggregating would drop the name.
windows_exporter's own docs name a `windows_mssql_bufman_buffer_cache_hit_ratio`
that 0.31.8 does not emit; the ratio is taken from the two raw counters it does.

## Temperatures

Every server's detail page has a **Temperatures** panel - CPU, GPU, memory,
SSD and HDD, each listed even when the host has no sensor for it, because
"no sensor" is an answer and a missing row is not. A chart of every sensor
sits with the other charts, and two alert rules (browser and Prometheus)
watch the hottest CPU and the hottest disk.

Neither exporter dialect carries this in a usable form: `hwmon` names chips,
not parts, and Windows has only the ACPI zones. So the agent reads the
sensors itself, classifies them, and publishes **one metric, the same on
both operating systems**:

```text
unidash_temperature_celsius{kind="cpu|gpu|memory|ssd|hdd", sensor="...", device="..."}
```

| | Linux (`agent/collect_linux.go`, per scrape) | Windows (`agent/temps_windows.go`, per scrape) |
| --- | --- | --- |
| CPU | `coretemp` / `k10temp` / `zenpower` / ARM thermal via hwmon | the PawnIO driver the exe embeds (Intel package and cores, AMD Tctl); the BMC over IPMI on servers where `IPMIDRV` runs; ACPI thermal zones as `windows_thermalzone_*` |
| GPU | `amdgpu` / `i915` / `xe` via hwmon; NVIDIA via `nvidia-smi` | NVIDIA via `nvidia-smi` |
| Memory | `jc42` / `spd5118` DIMM sensors, where fitted; on any other chip, a sensor labelled as the memory (Dell's `dell_smm` "SODIMM") | the BMC over IPMI, where there is one |
| SSD | NVMe via hwmon; SATA via the `drivetemp` module | SMART and NVMe ioctls (`agent/temps_disk_windows.go`), split by media type |
| HDD | `drivetemp`, split by the kernel's `rotational` flag | same |

On Windows the agent runs as SYSTEM as a service and installs PawnIO itself
the first time it finds it missing; nothing else is downloaded. The detail is
[agent/README.md, "CPU temperature on Windows"](../agent/README.md#cpu-temperature-on-windows).

Two honest limits. **Memory** sensors exist on few machines - most desktops
and laptops have none - so that row usually says "no sensor". **Virtual
machines and WSL** generally expose no sensors at all.

Thresholds are per part in `TEMPERATURE_THRESHOLDS` ([`src/config.js`](../src/config.js)):
a CPU is fine at a temperature that would be a dying spinning disk.

That is also why a server's detail page draws **three** temperature charts
rather than one — Processor (`cpu`, `gpu`, plus Windows' ACPI zones), Memory
(`memory`) and Drive (`ssd`, `hdd`). The split is by what the numbers mean,
not by where the sensor sits: memory warns at 70°C and a processor at 80°C, so
on shared axes a DIMM in trouble sits low and quiet beneath a perfectly
healthy CPU line. The one reading you needed is the one a shared scale hides.
