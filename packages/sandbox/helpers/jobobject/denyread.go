// Deny-read ACLs for sensitive user state. The sandbox account shares the
// user's world-readable view of the profile tree by default; the confinement
// contract says the jail must not read credentials even when it can reach the
// filesystem, so provisioning plants an explicit deny ACE for the sandbox
// group on every sensitive root present. The deny is persistent state (a
// jailed process can outlive its launcher) and idempotent-exact like every
// other ACL edit in this helper — a standing exact entry skips the apply,
// because security-descriptor writes re-propagate down the whole tree.

package main

import (
	"fmt"

	"golang.org/x/sys/windows"
)

const (
	fileGenericRead    = 0x00120089
	fileGenericExecute = 0x001200a0
	denyReadMask       = fileGenericRead | fileGenericWrite | fileGenericExecute
)

// denyReadForGroup plants an inheritable deny ACE on path barring the named
// local group from read/write/execute. Idempotent: an exact standing entry
// skips the write entirely.
func denyReadForGroup(path, group string) error {
	sid, err := lookupAccountSID(group)
	if err != nil {
		return fmt.Errorf("resolve group %s: %w", group, err)
	}
	dacl, _, descriptor, err := readNamedSecurity(path)
	if err != nil {
		return err
	}
	defer windows.LocalFree(descriptor)
	if hasExactEntry(dacl, accessDeniedAceType, subContainersAndObjectsInherit, denyReadMask, sid) {
		return nil
	}
	entries := []windows.EXPLICIT_ACCESS{
		explicitEntry(sid, denyAccess, denyReadMask, subContainersAndObjectsInherit),
	}
	return applyMerge(path, entries, dacl, labelEdit{kind: "keep"})
}
