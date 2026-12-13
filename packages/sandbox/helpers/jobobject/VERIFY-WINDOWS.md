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
