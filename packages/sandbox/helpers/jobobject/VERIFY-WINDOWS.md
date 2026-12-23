# codepilot-jobobject.exe — Windows verification protocol

The enforcement carrier for native Windows process-tree lifecycle. Built by
`corepack pnpm package:cli` for win targets (Go cross-compile, CGO disabled,
no runtime dependencies).

## Install layout

The release tree ships one helper per architecture: `codepilot-jobobject-win-x64.exe` and `codepilot-jobobject-win-arm64.exe`. `install.sh` on Windows (Git Bash) copies the one matching the machine to `%USERPROFILE%\.codepilot\bin\codepilot-jobobject.exe` — the canonical name the backend probes.

Two equivalent verification layouts:

1. **Canonical**: install.sh flow above.
2. **Binary-adjacent** (simplest for manual verification): copy the arch-matching helper renamed to `codepilot-jobobject.exe` into the same directory as `codepilot-win-*.exe` you are testing. The probe checks the executable's own directory first, so extract-and-run layouts resolve with no install step.

## Verification matrix

Run each step in PowerShell or Git Bash on a Windows machine. `%USERPROFILE%\.codepilot\bin` is assumed in PATH or use the full path.

### 1. Contract surface

```
codepilot-jobobject.exe
```
Expected: `usage: codepilot-jobobject.exe -- <command>` on stderr, exit code 2.

### 2. Pass-through execution and exit codes

```
codepilot-jobobject.exe -- echo hello
echo %ERRORLEVEL%   (or: echo $? in Git Bash)
```
Expected: prints `hello`, exit 0.

```
codepilot-jobobject.exe -- cmd /c "exit 3"
```
Hmm — the command already runs through cmd.exe /C, so: `codepilot-jobobject.exe -- exit 3`
Expected: exit code 3 propagated exactly.

### 3. Tree enforcement — the core contract

Open two terminals. In the first:
```
codepilot-jobobject.exe -- cmd /c "start /b cmd /c "timeout /t 300 > nul" & timeout /t 300 > nul"
```
This spawns a grandchild `timeout` inside a child `cmd` — a two-level tree.

In the second terminal, find and kill the helper:
```
taskkill /pid <jobobject-pid> /F
```
Expected: the helper dies, **and the whole tree — child cmd, grandchild timeout — dies with it**. Verify with `tasklist | findstr timeout` showing no leftover `timeout.exe` from the test. Without the job, the grandchild would survive orphaned for 300s.

### 4. Backend detection end-to-end

With the helper in place, run `codepilot config doctor` (or any sandboxed bash tool call) and confirm the backend reports `win32-jobobject` rather than the missing-helper denial.

## Failure taxonomy

- `CreateJobObject` / `SetInformationJobObject` errors — OS-level, should not occur on any supported Windows (Job Objects exist since Windows 2000; KILL_ON_JOB_CLOSE since XP).
- `AssignProcessToJobObject` fails with `ERROR_ACCESS_DENIED` — the process is already inside another job without breakaway permission. Seen inside some CI agents and nested-sandbox environments. Reported on stderr with exit 1 — this is a correct fail-closed outcome, and it means the host environment needs investigation, not the helper.

### ACL carve verification (protected-subpath deny)

The `acl carve` subcommand denies a capability SID the write family on one
protected subpath, so a confined process cannot plant `.git/hooks` entries the
host's own git runs would later execute. Verify against scratch fixtures only:

```
mkdir %TEMP%\cpcarve\ws\.git\hooks
codepilot-jobobject.exe acl grant %TEMP%\cpcarve\ws <workspace-capability-sid>
codepilot-jobobject.exe acl carve %TEMP%\cpcarve\ws\.git\hooks <workspace-capability-sid>
codepilot-jobobject.exe acl carveverify %TEMP%\cpcarve\ws\.git\hooks <workspace-capability-sid>
```
Expected: verify exits 0 (deny present). Then inside the jail:

```
codepilot-jobobject.exe run --sid <workspace-capability-sid> --tempdir <scratch> -- echo x > %TEMP%\cpcarve\ws\.git\hooks\pre-commit
```
Expected: the write is refused and no `pre-commit` file appears, while the
same write to a sibling outside `.git` succeeds and the host shell writes the
hooks directory unaffected. `acl uncarve` (test cleanup) must remove the deny
— carveverify then exits 3; it uses a zero-mask SET_ACCESS merge because
REVOKE_ACCESS is documented to drop only allow/audit entries and would leave
the deny standing.

### Concurrent-process cap (fork-bomb bound)

Every job the helper creates — both the plain `--` lifecycle path and the
confined `run` path — caps concurrent membership at 2048 processes, the
job-object translation of the posix `ulimit -u 2048` blast-radius preamble.
Filling 2048 real processes to probe the ceiling is host-endangering, so the
verification is layered:

1. **Readback probe** — a scratch Go program applying the same struct layout
   and flags, then reading the job back through `QueryInformationJobObject`.
   Expected: `flags=0x2008` (KILL_ON_JOB_CLOSE | ACTIVE_PROCESS) and
   `ActiveProcessLimit=2048`. This pins the API contract usage the shipping
   binary is compiled from.
2. **Enforcement-semantics probe** — the same probe with the cap set small
   (4) assigns itself and spawns children: exactly `cap - 1` children join,
   further spawns fail. This demonstrates the OS mechanism actually refuses
   membership past the ceiling.
3. **Positive control** — normal concurrency is unaffected:
   ```
   codepilot-jobobject.exe -- "for /l %i in (1,1,20) do @start /b cmd /c \"ping -n 2 127.0.0.1 >nul\""
   ```
   Expected: exit 0, no spawn errors.

### Environment transitivity

The helper never filters the environment — the child inherits the helper's
own block verbatim (plus the TEMP/TMP redirect on the confined path), so the
credential scrub that runs in the host spawn chain propagates into the jail
unattended. Verify the transitivity itself:

```
env -i PATH="$PATH" OPENAI_API_KEY=sk-probe codepilot-jobobject.exe -- "echo [%OPENAI_API_KEY%]"
```
Expected: `[sk-probe]` — proof the helper transmits what it is given; the
scrub is therefore exactly as strong as the host-side filtering, which is the
same launch-time filter every backend uses.
