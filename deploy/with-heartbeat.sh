#!/bin/sh
# Heartbeat wrapper for the scheduled jobs (a dead-man's switch).
#
# The in-app watchdog can only see runs that recorded a run_state row. A cron that never fires, a container
# that fails at boot, a configuration error before the run is recorded, or an out-of-memory kill all fail
# silently from its point of view. A heartbeat reverses the signal: every job pings an external monitor
# (Healthchecks.io or any compatible service) when it starts and when it exits, and the monitor alerts when a
# ping is late or reports a failure. That catches every case above, including the watchdog job itself dying.
#
# Usage (render.yaml): dockerCommand: ./with-heartbeat.sh node dist/<entrypoint>.js [args]
#   HC_PING_URL: this job's ping URL. Unset or empty, the wrapper only runs the command, so local runs and
#   services without a check configured behave the same. The command's exit code is always passed through.
#
# Pings use Node's built-in fetch (the runtime image is node:*-slim, which has no curl) and are best-effort
# with a 10 s timeout, so a monitor outage can never fail or hang a real run. `/start` marks the run as begun;
# `/<exit-code>` reports the outcome: 0 is success, anything else records a failure with the code.

ping() {
  [ -n "$HC_PING_URL" ] || return 0
  node -e '
    const url = process.env.HC_PING_URL + process.argv[1];
    fetch(url, { method: "POST", signal: AbortSignal.timeout(10000) })
      .then(() => process.exit(0), () => process.exit(0));
  ' "$1" 2>/dev/null || true
}

ping /start
"$@"
rc=$?
ping "/$rc"
exit $rc
