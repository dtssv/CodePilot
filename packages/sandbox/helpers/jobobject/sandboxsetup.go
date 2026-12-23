// Sandbox network provisioning orchestration. One elevated `setup` run
// produces everything the runtime path needs; every artifact is idempotent so
// re-runs converge rather than duplicate. Fail-closed throughout: the
// readiness marker is written only after the WFP policy committed — a machine
// where the network confinement failed to install must behave as unprovisioned,
// never as provisioned-but-open (the same single-direction valve codex wires
// through SETUP_VERSION and account-enable ordering).

package main

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows/registry"
)

// Fixed loopback port span reserved for sandbox network proxies. The WFP
// loopback complement permanently exempts this range: persistent filters
// cannot track per-session ephemeral ports, and a cp-owned span is the only
// shape that keeps enforcement continuous without a boot-time service.
// Collisions with third-party software cost at worst loopback-to-loopback
// reachability inside the span — never reachability beyond loopback.
const (
	proxyPortRangeLow  = 48100
	proxyPortRangeHigh = 48199
)

// userprofileRootExclusions are the sensitive directories a sandboxed process
// must never read even though the sandbox account's token otherwise passes
// the user's world-readable DACLs. Mirrors codex's USERPROFILE_ROOT_EXCLUSIONS
// minus the version-control-specific entries cp does not use.
var userprofileRootExclusions = []string{
	".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker",
	".config", ".npm", ".pki", ".terraform.d",
}

// runSetup provisions everything. Must run elevated; prints one progress line
// per artifact so the invoking terminal shows exactly what happened.
func runSetup(args []string) int {
	fmt.Println("[setup] provisioning CodePilot sandbox network confinement")

	home, err := os.UserHomeDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[setup] home dir: %v\n", err)
		return 1
	}

	// 1. Group + account + credential.
	if err := ensureGroup(sandboxGroupName); err != nil {
		fmt.Fprintf(os.Stderr, "[setup] group: %v\n", err)
		return 1
	}
	fmt.Printf("[setup] group %s ready\n", sandboxGroupName)
	password, err := ensureAccount(sandboxOfflineAccount, sandboxGroupName)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[setup] account: %v\n", err)
		return 1
	}
	fmt.Printf("[setup] account %s ready\n", sandboxOfflineAccount)

	secDir, err := secretsDir()
	if err != nil {
		fmt.Fprintf(os.Stderr, "[setup] secrets dir: %v\n", err)
		return 1
	}
	if err := storeSecrets(secDir, sandboxOfflineAccount, password); err != nil {
		fmt.Fprintf(os.Stderr, "[setup] store secrets: %v\n", err)
		return 1
	}
	fmt.Println("[setup] credential sealed (DPAPI)")

	// 2. The secrets directory itself must be unreadable to the sandbox group —
	// the confined identity must not read the credential that spawns it.
	if err := denyReadForGroup(secDir, sandboxGroupName); err != nil {
		fmt.Fprintf(os.Stderr, "[setup] deny secrets dir: %v\n", err)
		return 1
	}
	fmt.Println("[setup] secrets directory denied to sandbox group")

	// 3. Sensitive userprofile roots: deny-read for the sandbox group. Missing
	// directories are skipped rather than created — cp does not manufacture
	// directories in the user's home for provisioning convenience.
	granted := 0
	for _, name := range userprofileRootExclusions {
		p := filepath.Join(home, name)
		if _, err := os.Stat(p); err != nil {
			continue
		}
		if err := denyReadForGroup(p, sandboxGroupName); err != nil {
			fmt.Fprintf(os.Stderr, "[setup] deny %s: %v\n", p, err)
			return 1
		}
		granted++
	}
	fmt.Printf("[setup] deny-read on %d sensitive roots\n", granted)

	// 4. WFP policy: the network anchor. Proxy span exempted from the loopback
	// block via the complement construction.
	allowed := []uint16{}
	for p := proxyPortRangeLow; p <= proxyPortRangeHigh; p++ {
		allowed = append(allowed, uint16(p))
	}
	ranges := blockedLoopbackTCPRanges(allowed)
	count, err := wfpInstallFilterPolicy(sandboxOfflineAccount, ranges)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[setup] wfp: %v\n", err)
		fmt.Fprintln(os.Stderr, "[setup] FAILED — no readiness marker written; the confinement install is fail-closed")
		return 1
	}
	fmt.Printf("[setup] wfp: %d filters installed for %s\n", count, sandboxOfflineAccount)

	// 5. Windows Firewall rules — the default-deny half. The WFP layer alone
	// cannot outrank foreign allow rules; the firewall block hierarchy is what
	// actually denies the account's general egress.
	if err := firewallEnsureRules(sandboxOfflineAccount, ranges); err != nil {
		fmt.Fprintf(os.Stderr, "[setup] firewall: %v\n", err)
		fmt.Fprintln(os.Stderr, "[setup] FAILED — no readiness marker written; the confinement install is fail-closed")
		return 1
	}
	fmt.Println("[setup] firewall: default-deny rules installed")

	// 6. Readiness marker LAST — the single-direction valve.
	marker := filepath.Join(secDir, fmt.Sprintf("provisioned-v%d", setupVersion))
	if err := os.WriteFile(marker, []byte("ok\n"), 0o600); err != nil {
		fmt.Fprintf(os.Stderr, "[setup] marker: %v\n", err)
		return 1
	}
	fmt.Printf("[setup] provisioned (v%d). Sandbox network confinement is ready.\n", setupVersion)
	return 0
}

// runSetupProbe reports provisioning state without changing anything; exits 0
// when fully provisioned, 3 when not. Unelevated-safe.
func runSetupProbe() int {
	secDir, err := secretsDir()
	if err != nil {
		fmt.Println("probe: no home")
		return 3
	}
	marker := filepath.Join(secDir, fmt.Sprintf("provisioned-v%d", setupVersion))
	if _, err := os.Stat(marker); err != nil {
		fmt.Println("probe: not provisioned (no readiness marker)")
		return 3
	}
	if _, _, err := loadSecrets(secDir); err != nil {
		fmt.Printf("probe: secrets unreadable: %v\n", err)
		return 3
	}
	fmt.Println("probe: provisioned")
	return 0
}

// runUninstall removes the WFP policy and the readiness marker. Account and
// group are disabled-left-in-place rather than deleted: deleting accounts
// whose SIDs still appear in workspace DACLs leaves orphaned ACE noise, and
// a re-provision recreates everything cheaply anyway.
func runUninstall() int {
	if err := wfpRemoveFilterPolicy(); err != nil {
		fmt.Fprintf(os.Stderr, "[uninstall] wfp: %v\n", err)
		return 1
	}
	if err := firewallRemoveRules(); err != nil {
		fmt.Fprintf(os.Stderr, "[uninstall] firewall: %v\n", err)
		return 1
	}
	secDir, err := secretsDir()
	if err == nil {
		os.Remove(filepath.Join(secDir, fmt.Sprintf("provisioned-v%d", setupVersion)))
		os.Remove(filepath.Join(secDir, "sandbox_users.json"))
	}
	fmt.Println("[uninstall] wfp policy removed; credential deleted")
	return 0
}

// hideFromLogonScreen registers the account in the well-known SpecialAccounts
// key so the interactive logon UI omits it.
func hideFromLogonScreen(account string) error {
	key, _, err := registry.CreateKey(
		registry.LOCAL_MACHINE,
		`SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList`,
		registry.SET_VALUE,
	)
	if err != nil {
		return err
	}
	defer key.Close()
	return key.SetDWordValue(account, 0)
}
