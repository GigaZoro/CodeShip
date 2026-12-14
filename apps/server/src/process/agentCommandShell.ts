import { quoteShell } from "@t3tools/shared/AgentScope";

/** What the agent's environment tells its command shell stand-in. */
export const COMMAND_SHELL_ENV = {
  /** The shell each command runs in. */
  shell: "T3CODE_SHELL_SCOPE_SHELL",
  /** The session slice whose memory the agent and its commands share. */
  slice: "T3CODE_SHELL_SCOPE_SLICE",
  /** That slice's memory cap as text, for the out-of-memory message. */
  cap: "T3CODE_SHELL_SCOPE_CAP",
} as const;

export type CommandShellName = "bash" | "zsh";

// The kernel's highest score, above the agent's 800: under memory pressure it picks a command's
// process over the agent unless the agent uses about a fifth of the cap more than that process.
const COMMAND_OOM_SCORE_ADJ = 1000;

// The journal would otherwise describe each scope with its command line.
export const COMMAND_SCOPE_DESCRIPTION = "T3.CodeShip agent command";

/**
 * A stand-in for the agent's shell that runs each command in a scope of its own, beside the
 * agent in its session slice. OOMPolicy=kill ends a command and everything it started when it
 * runs out of memory, and the agent keeps running. The agent picks its shell syntax from the
 * file name, so it is called `bash` or `zsh`.
 */
export function commandShellScript(input: {
  readonly name: CommandShellName;
  readonly sh: string;
  readonly systemdRun: string;
  readonly systemctl: string;
  readonly runtimeDir: string;
  /** systemd-run takes --expand-environment=no (254+); 258 expands $VAR without it. */
  readonly literalArgs: boolean;
}): string {
  const inScope = `rm -f -- "$0" || exit 125; { echo ${COMMAND_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null; exec "$@"`;
  return `#!${input.sh}
# Written by T3.CodeShip: each command the agent runs gets a memory scope of its own, so running
# out of memory stops that command and every process it started instead of the agent.
shell=\${${COMMAND_SHELL_ENV.shell}:-${input.name}}
slice=\${${COMMAND_SHELL_ENV.slice}-}
case $slice in *?.slice) ;; *) exec "$shell" "$@" ;; esac
cgroup=
{ while IFS= read -r line; do case $line in 0::*) cgroup=\${line#0::} ;; esac; done </proc/self/cgroup; } 2>/dev/null
# Only the agent starts scopes: a shell a command starts, or one outside the session, runs in place.
case $cgroup in
  */"$slice"/t3code-shell-*) exec "$shell" "$@" ;;
  */"$slice"/*) ;;
  *) exec "$shell" "$@" ;;
esac
# The command keeps the real stderr on fd 9. The stand-in's own goes nowhere: a shell that waits for
# a command a signal ended prints "Killed" there, which the agent's shell would not.
exec 9>&2 2>/dev/null
in_place() {
  printf '%s\\n' "T3.CodeShip could not give this command a memory scope of its own. It runs in the session's scope, so running out of memory stops the session too." >&9
  exec "$shell" "$@" 2>&9 9>&-
}
systemd_run=${quoteShell(input.systemdRun)}
systemctl=${quoteShell(input.systemctl)}
runtime_dir=${quoteShell(input.runtimeDir)}
: "\${XDG_RUNTIME_DIR:=$runtime_dir}"
export XDG_RUNTIME_DIR
uuid=
{ read -r uuid </proc/sys/kernel/random/uuid; } 2>/dev/null
unit=t3code-shell-\${uuid%%-*}.scope
# The command deletes this file first, which tells its own exit status from a failed systemd-run.
pending=$XDG_RUNTIME_DIR/.$unit.pending
# true, not the : builtin: a failed redirection on a special builtin ends a POSIX shell.
{ [ -n "$uuid" ] && true >"$pending"; } 2>/dev/null || in_place "$@"
(
  exec 2>&9 9>&-
  exec "$systemd_run" --user --scope --quiet "--slice=$slice" "--unit=$unit" \\
    --description=${quoteShell(COMMAND_SCOPE_DESCRIPTION)}${input.literalArgs ? " --expand-environment=no" : ""} \\
    --property=TimeoutStopSec=10s --property=Delegate=yes --property=OOMPolicy=kill \\
    -- ${quoteShell(input.sh)} -c ${quoteShell(inScope)} "$pending" "$shell" "$@"
)
status=$?
if [ -e "$pending" ]; then
  rm -f -- "$pending"
  in_place "$@"
fi
[ "$status" -eq 137 ] || exit "$status"
# Killed: wait for systemd to say whether the scope ran out of memory.
nl='
'
state=
tries=0
while [ "$tries" -lt 30 ]; do
  state=$("$systemctl" --user show --property=ActiveState,Result,ControlGroup -- "$unit" 2>/dev/null) || break
  case $state in
    *Result=oom-kill*)
      cap=\${${COMMAND_SHELL_ENV.cap}:+ This session and its commands share a $${COMMAND_SHELL_ENV.cap} memory cap.}
      printf '%s\\n' "Killed: out of memory. T3.CodeShip stopped this command and every process it started; the session keeps running.$cap" >&9
      "$systemctl" --user reset-failed -- "$unit" >/dev/null 2>&1
      exit "$status"
      ;;
    *ActiveState=active*|*ActiveState=deactivating*) ;;
    *) break ;;
  esac
  group=\${state#*ControlGroup=}
  group=\${group%%"$nl"*}
  if [ -n "$group" ] && events=$(cat "/sys/fs/cgroup$group/memory.events" 2>/dev/null); then
    case $nl$events$nl in *"\${nl}oom_kill 0$nl"*) break ;; esac
  fi
  sleep 0.1
  tries=$((tries + 1))
done
case $state in *ActiveState=failed*) "$systemctl" --user reset-failed -- "$unit" >/dev/null 2>&1 ;; esac
exit "$status"
`;
}
