// Windows Firewall rules for the sandbox account — the default-deny half of
// network confinement. The WFP layer (wfp.go) blocks ICMP/DNS/SMB and pins the
// loopback complement at kernel depth; this layer is what actually denies the
// account's general egress, because WFP block filters cannot outrank the
// third-party allow rules a machine accumulates, while Windows Firewall block
// semantics evaluate before allows inside the firewall rule hierarchy. codex's
// setup reaches the same shape through the COM API; the one-time elevated
// provisioning bridge here is PowerShell, which is inbox on every supported
// Windows and passes the identical SDDL contract to the same underlying store.
//
// Transition ordering follows codex's fail-closed discipline: broad loopback
// blocks first, narrowing last — a failure mid-sequence leaves the account
// more confined, never less.

package main

import (
	"fmt"
	"os/exec"
	"strings"

	"golang.org/x/sys/windows"
)

const (
	fwRuleOutboundBlock = "cp_sandbox_block_outbound"
	fwRuleInboundBlock  = "cp_sandbox_block_inbound"
	fwRuleLoopbackUDP   = "cp_sandbox_block_loopback_udp"
	fwRuleLoopbackTCP   = "cp_sandbox_block_loopback_tcp"
)

// The non-loopback remote space, expressed as the complement codex uses:
// firewall rules have no "not loopback" operator, so the remote scope is the
// literal complement ranges.
const fwNonLoopbackRemotes = "0.0.0.0-126.255.255.255,128.0.0.0-255.255.255.255,::,::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"
const fwLoopbackRemotes = "127.0.0.0/8,::/127"

func runPowerShell(script string) error {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("powershell: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// removeFirewallRule deletes a rule when present; absence is success.
func removeFirewallRule(name string) error {
	script := fmt.Sprintf(
		`Remove-NetFirewallRule -Name '%s' -ErrorAction SilentlyContinue`,
		name,
	)
	return runPowerShell(script)
}

// psArray renders a comma-separated spec list as a PowerShell array literal —
// the deterministic form: whether a comma-containing single string is split
// has varied across host versions, the array form never does.
func psArray(specs string) string {
	parts := strings.Split(specs, ",")
	quoted := make([]string, 0, len(parts))
	for _, p := range parts {
		quoted = append(quoted, "'"+p+"'")
	}
	return "@(" + strings.Join(quoted, ",") + ")"
}

// createFirewallRule installs one block rule. remotePorts may be empty.
func createFirewallRule(name, friendly, direction, protocol, localUserSpec, remotes, remotePorts string) error {
	portClause := ""
	if remotePorts != "" {
		portClause = fmt.Sprintf(" -RemotePort %s", psArray(remotePorts))
	}
	script := fmt.Sprintf(
		`New-NetFirewallRule -Name '%s' -DisplayName '%s' -Direction %s -Action Block -Protocol %s -RemoteAddress %s -LocalUser '%s'%s -Profile Any -Enabled True -ErrorAction Stop | Out-Null`,
		name, friendly, direction, protocol, psArray(remotes), localUserSpec, portClause,
	)
	return runPowerShell(script)
}

// sidToSDDL converts the account SID to the firewall user-binding SDDL —
// the same "O:LSD:(A;;CC;;;<sid>)" shape the COM LocalUserAuthorizedList
// property consumes.
func sidToSDDL(sid *windows.SID) string {
	// x/sys SID.String falls back to a hex dump rather than erroring — either
	// form failing the firewall call surfaces there, not here.
	return fmt.Sprintf("O:LSD:(A;;CC;;;%s)", sid.String())
}

// formatPortRanges renders complement ranges in the firewall cmdlet's
// "lo-hi,lo-hi" remote-port syntax.
func formatPortRanges(ranges [][2]uint16) string {
	parts := make([]string, 0, len(ranges))
	for _, r := range ranges {
		if r[0] == r[1] {
			parts = append(parts, fmt.Sprintf("%d", r[0]))
		} else {
			parts = append(parts, fmt.Sprintf("%d-%d", r[0], r[1]))
		}
	}
	return strings.Join(parts, ",")
}

// firewallEnsureRules installs the full rule set for the sandbox account.
// Idempotent by replacement: stale rules are removed and recreated, so shape
// changes across versions converge on the next setup.
func firewallEnsureRules(account string, blockedTcpRanges [][2]uint16) error {
	sid, err := lookupAccountSID(account)
	if err != nil {
		return fmt.Errorf("resolve account SID: %w", err)
	}
	spec := sidToSDDL(sid)

	// 1. General egress/ingress denial — the layer's reason to exist.
	for _, rule := range []struct {
		name, friendly, direction string
	}{
		{fwRuleOutboundBlock, "CodePilot Sandbox - Block Non-Loopback Outbound", "Outbound"},
		{fwRuleInboundBlock, "CodePilot Sandbox - Block Non-Loopback Inbound", "Inbound"},
	} {
		if err := removeFirewallRule(rule.name); err != nil {
			return fmt.Errorf("clear %s: %w", rule.name, err)
		}
		if err := createFirewallRule(rule.name, rule.friendly, rule.direction, "Any", spec, fwNonLoopbackRemotes, ""); err != nil {
			return fmt.Errorf("create %s: %w", rule.name, err)
		}
	}

	// 2. Loopback UDP: unconditional (no proxy speaks UDP).
	if err := removeFirewallRule(fwRuleLoopbackUDP); err != nil {
		return fmt.Errorf("clear %s: %w", fwRuleLoopbackUDP, err)
	}
	if err := createFirewallRule(fwRuleLoopbackUDP, "CodePilot Sandbox - Block Loopback UDP", "Outbound", "UDP", spec, fwLoopbackRemotes, ""); err != nil {
		return fmt.Errorf("create %s: %w", fwRuleLoopbackUDP, err)
	}

	// 3. Loopback TCP: broad block first so a mid-sequence failure is confined,
	// then the narrowed complement that opens exactly the proxy span.
	if err := removeFirewallRule(fwRuleLoopbackTCP); err != nil {
		return fmt.Errorf("clear %s: %w", fwRuleLoopbackTCP, err)
	}
	if err := createFirewallRule(fwRuleLoopbackTCP, "CodePilot Sandbox - Block Loopback TCP (Except Proxy)", "Outbound", "TCP", spec, fwLoopbackRemotes, ""); err != nil {
		return fmt.Errorf("create %s: %w", fwRuleLoopbackTCP, err)
	}
	if len(blockedTcpRanges) > 0 {
		// Narrow in place: updating the port filter leaves the broad block
		// standing if the update fails, where a delete+recreate window would
		// momentarily open loopback TCP entirely.
		ports := formatPortRanges(blockedTcpRanges)
		script := fmt.Sprintf(
			`Get-NetFirewallRule -Name '%s' -ErrorAction Stop | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -RemotePort %s -ErrorAction Stop`,
			fwRuleLoopbackTCP, psArray(ports),
		)
		if err := runPowerShell(script); err != nil {
			return fmt.Errorf("narrow %s: %w", fwRuleLoopbackTCP, err)
		}
	}
	return nil
}

// firewallRemoveRules deletes every cp-owned rule. Absence is success.
func firewallRemoveRules() error {
	for _, name := range []string{fwRuleOutboundBlock, fwRuleInboundBlock, fwRuleLoopbackUDP, fwRuleLoopbackTCP} {
		if err := removeFirewallRule(name); err != nil {
			return err
		}
	}
	return nil
}
