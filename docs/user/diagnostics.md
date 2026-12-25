# Maintenance, power, and diagnostics

Control how aggressively T3.CodeShip runs background checks, keep your computer awake while agents work, inspect server health, and analyze local trace files.

## Background activity and power

Configure under **Settings → Maintenance & about** (per environment):

- **Background activity**: Choose **Balanced**, **Performance**, or **Battery saver**—or expand **Advanced** to customize pausing on host lock / low-power / battery, **Git fetch interval**, and provider health check intervals.
- **Keep awake while agents work**: Prevents the host OS from sleeping while an agent turn is running.
- **Continue threads after restarts**: Automatically resumes supported active threads after an update, crash, or reboot ([details](./updating.md#before-you-update)). Set in **Settings → Threads → Recovery**.
- **Provider update checks**: Enables checking for newer provider CLIs and updated model catalogs.
- **Artifacts and logs / Delete now**: Manage disk cleanup ([Storage cleanup](./project-settings.md#storage-cleanup)) and database compaction ([Reclaim database space](./background-service.md#reclaim-database-space)).

## Diagnostics view

Open **Settings → Maintenance & about → Diagnostics** (select an environment) to inspect:

- **Why did it die?** The newest server restarts, freezes of 2 seconds or more, processes stopped for running out of memory, and times many clients disconnected at once, each with the memory in use then. The server keeps these records for up to 7 days, in at most 200 MB. Memory details and per-agent process checks need a Linux server. On macOS, a start after security software force-stopped T3.CodeShip names the program that did it (see [Security software stopped T3.CodeShip](#security-software-stopped-t3codeship)).
- Live server logs and recent failures
- Trace spans and CPU/memory resource history
- Running child processes (with controls to signal or stop them)
- **OpenTelemetry export** (OTLP HTTP endpoints; see [Export diagnostics](./telemetry.md#export-diagnostics-to-your-own-opentelemetry-receiver))

On mobile, startup crashes from the last 7 days are recorded under **Settings → Diagnostics** for bug reports.

## Security software stopped T3.CodeShip

Endpoint security software on a managed Mac can force-stop T3.CodeShip and the commands it runs. T3.CodeShip then disappears without a crash report. At its next start it reads macOS's system log and, when the log names SentinelOne, CrowdStrike Falcon, Microsoft Defender, Jamf Protect, or Sophos as the sender:

- A notice names the program and the time, once in each browser or desktop app.
- **Why did it die?** shows the same for that start.
- Each command that was lost reports its result as unknown, not failed, so its thread checks what the command did before it runs it again.

T3.CodeShip does not change, avoid, or restart itself after such a stop. Ask whoever manages the Mac why it happened and whether T3.CodeShip is allowed there. Reading the system log needs an administrator account; without one, the start is recorded as a crash.

## Inspect local trace files (`t3 trace`)

Summarize latency, rates, interrupts, and failures from the server's rotated trace files directly from the host terminal:

```sh
t3 trace summary                    # Top 25 busiest spans
t3 trace summary --since 30m        # Spans ended in the last 30 minutes
t3 trace summary --since 2h --limit 50
```

Pass `--base-dir <path>` (or set `T3CODE_HOME`) for a non-default data directory.
