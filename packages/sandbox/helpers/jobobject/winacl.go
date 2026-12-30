// ACL grant/revoke/verify primitives for the win32-acl sandbox backend.
//
// The write-capability model: a confined child runs with a restricted token
// whose restricting-SID list names the workspace capability SID. Workspace
// directories carry three cooperating edits —
//
//  1. an allow ACE granting the capability SID write+delete authority
//     (minus STANDARD_RIGHTS_WRITE, so the confined process cannot rewrite
//     the DACL itself and widen its own grant),
//  2. a deny ACE naming Everyone for FILE_DELETE_CHILD, container-inherit
//     only (the bit is meaningless on files and would otherwise deny every
//     FILE_ALL_ACCESS open inside the root) — after it, the capability ACE's
//     own DELETE bit is the only delete authority inside the root, so a file
//     whose DACL grants no DELETE is not deletable through its parent,
//  3. a Low mandatory label (no-write-up) so the low-integrity token's
//     writes pass the mandatory-policy check.
//
// All edits are idempotent exact-entry merges under a per-path cross-process
// lock: an already-standing grant skips the apply entirely, because
// SetNamedSecurityInfoW re-propagates inheritable ACEs down the whole tree
// eagerly — minutes on large workspaces — and session startup re-grants
// every time.
//
// Subcommands:
//   acl grant  <path> <capability-sid-sddl>
//   acl revoke <path> <capability-sid-sddl>
//   acl verify <path> <capability-sid-sddl>   exit 0 = exact grant stands, 3 = absent
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Access masks and inheritance flags — the Win32 contract values.
const (
	fileGenericWrite    = 0x00120116
	standardRightsWrite = 0x00020000
	accessDelete        = 0x00010000
	fileDeleteChild     = 0x0040
	grantMask           = (fileGenericWrite | accessDelete | fileDeleteChild) &^ standardRightsWrite
	// The carve denies the whole write family INCLUDING standardRightsWrite:
	// the grant withholds it, and the deny must not leave a channel open if
	// that ever changes — a writable DACL on protected metadata would let the
	// jail strip the deny itself. Execute/traverse stay granted: the POSIX
	// carve denies writes only (seatbelt file-write*, bwrap --ro-bind), and a
	// traverse deny would break reads the backend deliberately leaves open.
	carveMask                      = fileGenericWrite | accessDelete | fileDeleteChild | standardRightsWrite
	daclSecurityInformation        = 0x00000004
	labelSecurityInformation       = 0x00000010
	systemMandatoryLabelNoWriteUp  = 0x00000001
	aclRevision                    = 2
	systemMandatoryLabelAceType    = 0x11
	accessAllowedAceType           = 0x0
	accessDeniedAceType            = 0x1
	objectInheritAce               = 0x1
	containerInheritAce            = 0x2
	subContainersAndObjectsInherit = objectInheritAce | containerInheritAce
)

// SetEntriesInAclW access modes (winnt.h).
const (
	grantAccess  = 1
	setAccess    = 2
	denyAccess   = 3
	revokeAccess = 4
)

// WELL_KNOWN_SID_TYPE ordinals.
const (
	winWorldSid    = 1
	winLowLabelSid = 66
)

var (
	advapi32             = windows.NewLazySystemDLL("advapi32.dll")
	procGetAce           = advapi32.NewProc("GetAce")
	procInitializeAcl    = advapi32.NewProc("InitializeAcl")
	procAddMandatoryAce  = advapi32.NewProc("AddMandatoryAce")
	procGetNamedSecInfoW = advapi32.NewProc("GetNamedSecurityInfoW")
)

func aceAt(acl *windows.ACL, index uint32) (uintptr, error) {
	var p uintptr
	r1, _, err := procGetAce.Call(
		uintptr(unsafe.Pointer(acl)),
		uintptr(index),
		uintptr(unsafe.Pointer(&p)),
	)
	if r1 == 0 {
		return 0, err
	}
	return p, nil
}

func initializeAcl(acl unsafe.Pointer, length uint32) error {
	r1, _, err := procInitializeAcl.Call(uintptr(acl), uintptr(length), uintptr(aclRevision))
	if r1 == 0 {
		return err
	}
	return nil
}

func addMandatoryAce(acl *windows.ACL, inheritance uint32, policy uint32, sid *windows.SID) error {
	r1, _, err := procAddMandatoryAce.Call(
		uintptr(unsafe.Pointer(acl)),
		uintptr(aclRevision),
		uintptr(inheritance),
		uintptr(policy),
		uintptr(unsafe.Pointer(sid)),
	)
	if r1 == 0 {
		return err
	}
	return nil
}

// readNamedSecurity fetches the DACL and SACL (label) pointers of a file
// object plus the owning descriptor allocation. The returned ACL pointers
// are valid only until the descriptor is freed — callers free exactly the
// descriptor with windows.LocalFree.
func readNamedSecurity(path string) (dacl *windows.ACL, sacl *windows.ACL, descriptor windows.Handle, err error) {
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, nil, 0, err
	}
	var daclPtr, saclPtr *windows.ACL
	var sd uintptr
	r1, _, callErr := procGetNamedSecInfoW.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		uintptr(1), // SE_FILE_OBJECT
		uintptr(daclSecurityInformation|labelSecurityInformation),
		0, 0,
		uintptr(unsafe.Pointer(&daclPtr)),
		uintptr(unsafe.Pointer(&saclPtr)),
		uintptr(unsafe.Pointer(&sd)),
	)
	if r1 != 0 {
		return nil, nil, 0, fmt.Errorf("GetNamedSecurityInfoW(%s): error %d (%v)", path, r1, callErr)
	}
	return daclPtr, saclPtr, windows.Handle(sd), nil
}

type aclHeader struct {
	revision byte
	sbz1     byte
	size     uint16
	aceCount uint16
	sbz2     uint16
}

// aceFields reads ACE_HEADER layout: type@0, flags@1, size@2; Mask@4; inline SID@8.
func aceFields(acePtr uintptr) (aceType, aceFlags uint8, mask uint32, sidPtr uintptr) {
	aceType = *(*uint8)(unsafe.Pointer(acePtr))
	aceFlags = *(*uint8)(unsafe.Pointer(acePtr + 1))
	mask = binary.LittleEndian.Uint32((*[4]byte)(unsafe.Pointer(acePtr + 4))[:])
	return aceType, aceFlags, mask, acePtr + 8
}

// hasExactEntry reports whether the ACL carries an ACE exactly matching
// (aceType, inheritance, mask, sid). Malformed headers read as absent — the
// caller falls back to the merge-apply path, which owns robust failure
// handling.
func hasExactEntry(acl *windows.ACL, aceType, inheritance uint8, mask uint32, sid *windows.SID) bool {
	if acl == nil {
		return false
	}
	hdr := (*aclHeader)(unsafe.Pointer(acl))
	if hdr.size < 8 || uint32(hdr.size) > 1<<20 {
		return false
	}
	for i := uint16(0); i < hdr.aceCount; i++ {
		p, err := aceAt(acl, uint32(i))
		if err != nil || p == 0 {
			return false
		}
		t, flags, m, sidPtr := aceFields(p)
		if t == aceType && flags == inheritance && m == mask {
			aceSid := (*windows.SID)(unsafe.Pointer(sidPtr))
			if windows.EqualSid(aceSid, sid) {
				return true
			}
		}
	}
	return false
}

// hasForeignGrant reports whether the DACL carries a write-grant ACE for a
// capability SID other than the one being revoked — the condition under
// which the shared Low label must survive the revoke.
func hasForeignGrant(acl *windows.ACL, sid *windows.SID) bool {
	if acl == nil {
		return false
	}
	hdr := (*aclHeader)(unsafe.Pointer(acl))
	if hdr.size < 8 || uint32(hdr.size) > 1<<20 {
		return false
	}
	for i := uint16(0); i < hdr.aceCount; i++ {
		p, err := aceAt(acl, uint32(i))
		if err != nil || p == 0 {
			return false
		}
		t, _, m, sidPtr := aceFields(p)
		if t == accessAllowedAceType && m == grantMask {
			aceSid := (*windows.SID)(unsafe.Pointer(sidPtr))
			if !windows.EqualSid(aceSid, sid) {
				return true
			}
		}
	}
	return false
}

// buildLowLabelAcl returns a freshly-allocated ACL (windows heap, caller
// frees with LocalFree) carrying the single inheritable Low mandatory-label
// ACE with the no-write-up policy.
func buildLowLabelAcl(lowSid *windows.SID) (windows.Handle, error) {
	sidLength := uint32(windows.GetLengthSid(lowSid))
	aclLen := uint32(8) /* ACL header */ + 8 /* label ACE overhead */ + sidLength
	buf, err := windows.LocalAlloc(0x0040 /* LPTR */, aclLen)
	if err != nil {
		return 0, fmt.Errorf("LocalAlloc label ACL: %w", err)
	}
	acl := (*windows.ACL)(unsafe.Pointer(buf))
	if err := initializeAcl(unsafe.Pointer(acl), aclLen); err != nil {
		windows.LocalFree(windows.Handle(buf))
		return 0, fmt.Errorf("InitializeAcl: %w", err)
	}
	if err := addMandatoryAce(acl, subContainersAndObjectsInherit, systemMandatoryLabelNoWriteUp, lowSid); err != nil {
		windows.LocalFree(windows.Handle(buf))
		return 0, fmt.Errorf("AddMandatoryAce: %w", err)
	}
	return windows.Handle(buf), nil
}

// lockFilePathFor maps a protected path to its cross-process lock file. The
// lowercasing folds Windows's case-insensitive spellings onto one lock; the
// lock lives under the machine temp root, never inside the workspace.
func lockFilePathFor(path string) string {
	digest := sha256.Sum256([]byte(strings.ToLower(path)))
	return filepath.Join(os.TempDir(), "codepilot-acl-locks", hex.EncodeToString(digest[:8])+".lock")
}

// withPathLock runs fn holding the per-path exclusive byte-range lock:
// CreateFile OPEN_ALWAYS sharing read/write but NOT delete (a deletable lock
// file could be recreated under the holder, splitting the lock), then a
// one-byte exclusive LockFileEx. Fail-closed on every step.
func withPathLock(path string, fn func() error) error {
	lockPath := lockFilePathFor(path)
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return fmt.Errorf("lock dir: %w", err)
	}
	namePtr, err := windows.UTF16PtrFromString(lockPath)
	if err != nil {
		return err
	}
	handle, err := windows.CreateFile(
		namePtr,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_ALWAYS,
		0,
		0,
	)
	if err != nil {
		return fmt.Errorf("CreateFileW(%s): %w", lockPath, err)
	}
	defer windows.CloseHandle(handle)
	var overlapped windows.Overlapped // zeroed: offset 0, hEvent NULL on a synchronous handle
	if err := windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &overlapped); err != nil {
		return fmt.Errorf("LockFileEx(%s): %w", lockPath, err)
	}
	defer windows.UnlockFileEx(handle, 0, 1, 0, &overlapped)
	return fn()
}

func explicitEntry(sid *windows.SID, mode uint32, mask uint32, inheritance uint32) windows.EXPLICIT_ACCESS {
	// The trustee references the SID by pointer; the caller keeps the SID
	// alive for the whole merge (entries are consumed synchronously).
	return windows.EXPLICIT_ACCESS{
		AccessPermissions: windows.ACCESS_MASK(mask),
		AccessMode:        windows.ACCESS_MODE(mode),
		Inheritance:       inheritance,
		Trustee: windows.TRUSTEE{
			MultipleTrusteeOperation: 0, // NO_MULTIPLE_TRUSTEE
			TrusteeForm:              0, // TRUSTEE_IS_SID
			TrusteeType:              0, // TRUSTEE_IS_UNKNOWN
			TrusteeValue:             windows.TrusteeValue(unsafe.Pointer(sid)),
		},
	}
}

// The mandatory-label half of an apply: set the built label ACL, clear the
// label entirely, or leave it untouched. clear is what a revoke does when
// the directory carries no other capability grant; keep is what it does
// while another grant still relies on the shared Low level.
type labelEdit struct {
	kind string // "apply" | "clear" | "keep"
	acl  windows.Handle
}

// applyMerge merges entries into the current DACL and applies the result
// together with the label edit in one SetNamedSecurityInfoW call.
func currentProcessUserSid() (*windows.SID, error) {
	tu, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	if tu.User.Sid == nil {
		return nil, fmt.Errorf("token user has no SID")
	}
	length := windows.GetLengthSid(tu.User.Sid)
	if length == 0 {
		return nil, fmt.Errorf("token user SID has zero length")
	}
	raw := make([]byte, length)
	copy(raw, (*[1 << 20]byte)(unsafe.Pointer(tu.User.Sid))[:length:length])
	return (*windows.SID)(unsafe.Pointer(&raw[0])), nil
}

func applyMerge(path string, entries []windows.EXPLICIT_ACCESS, oldDacl *windows.ACL, label labelEdit) error {
	newAcl, err := windows.ACLFromEntries(entries, oldDacl)
	if err != nil {
		return fmt.Errorf("SetEntriesInAclW(%s): %w", path, err)
	}
	secInfo := uint32(daclSecurityInformation)
	var saclArg *windows.ACL
	if label.kind != "keep" {
		secInfo |= labelSecurityInformation
		if label.kind == "apply" {
			saclArg = (*windows.ACL)(unsafe.Pointer(label.acl))
		}
		// kind == "clear": a null SACL with the label bit selected removes the
		// mandatory label — the label lives in the SACL, and writing no SACL
		// is the revocation of it.
	}
	err = windows.SetNamedSecurityInfo(path, 1 /* SE_FILE_OBJECT */, windows.SECURITY_INFORMATION(secInfo), nil, nil, newAcl, saclArg)
	if err == nil {
		return nil
	}
	if label.kind == "keep" || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return fmt.Errorf("SetNamedSecurityInfoW(%s): %w", path, err)
	}
	// Modifying the mandatory label needs WRITE_OWNER; a directory that only
	// grants the interactive user Modify (common on secondary volumes) denies
	// the combined DACL+SACL write even though the owner has implicit
	// WRITE_DAC. Retry with a temporary non-inheriting FullControl ACE for the
	// current user, then restore the final DACL without that ACE.
	userSid, sidErr := currentProcessUserSid()
	if sidErr != nil {
		return fmt.Errorf("SetNamedSecurityInfoW(%s): %w (temp auth sid: %v)", path, err, sidErr)
	}
	tempEntries := append([]windows.EXPLICIT_ACCESS{
		explicitEntry(userSid, grantAccess, fileAllAccess, 0),
	}, entries...)
	tempAcl, aclErr := windows.ACLFromEntries(tempEntries, oldDacl)
	if aclErr != nil {
		return fmt.Errorf("SetEntriesInAclW(%s): %w", path, aclErr)
	}
	if aclErr := windows.SetNamedSecurityInfo(path, 1, windows.SECURITY_INFORMATION(daclSecurityInformation), nil, nil, tempAcl, nil); aclErr != nil {
		return fmt.Errorf("SetNamedSecurityInfoW(%s): %w", path, aclErr)
	}
	labelErr := windows.SetNamedSecurityInfo(path, 1, windows.SECURITY_INFORMATION(labelSecurityInformation), nil, nil, nil, saclArg)
	restoreErr := windows.SetNamedSecurityInfo(path, 1, windows.SECURITY_INFORMATION(daclSecurityInformation), nil, nil, newAcl, nil)
	if labelErr != nil {
		return fmt.Errorf("SetNamedSecurityInfoW(%s): %w", path, labelErr)
	}
	if restoreErr != nil {
		return fmt.Errorf("SetNamedSecurityInfoW(%s): %w", path, restoreErr)
	}
	return nil
}

// grantWrite applies the three-part write grant on one directory, or skips
// the apply entirely when the exact grant, deny, and label already stand.
func grantWrite(path string, capabilitySid *windows.SID) error {
	return withPathLock(path, func() error {
		dacl, sacl, descriptor, err := readNamedSecurity(path)
		if err != nil {
			return err
		}
		defer func() {
			if descriptor != 0 {
				windows.LocalFree(descriptor)
			}
		}()
		lowSid, err := windows.CreateWellKnownSid(winLowLabelSid)
		if err != nil {
			return fmt.Errorf("CreateWellKnownSid(LowLabel): %w", err)
		}
		worldSid, err := windows.CreateWellKnownSid(winWorldSid)
		if err != nil {
			return fmt.Errorf("CreateWellKnownSid(World): %w", err)
		}
		already := dacl != nil && sacl != nil &&
			hasExactEntry(dacl, accessAllowedAceType, subContainersAndObjectsInherit, grantMask, capabilitySid) &&
			hasExactEntry(dacl, accessDeniedAceType, containerInheritAce, fileDeleteChild, worldSid) &&
			hasExactEntry(sacl, systemMandatoryLabelAceType, subContainersAndObjectsInherit, systemMandatoryLabelNoWriteUp, lowSid)
		if already {
			return nil
		}
		labelAcl, err := buildLowLabelAcl(lowSid)
		if err != nil {
			return err
		}
		defer windows.LocalFree(labelAcl)
		entries := []windows.EXPLICIT_ACCESS{
			explicitEntry(worldSid, denyAccess, fileDeleteChild, containerInheritAce),
			explicitEntry(capabilitySid, grantAccess, grantMask, subContainersAndObjectsInherit),
		}
		return applyMerge(path, entries, dacl, labelEdit{kind: "apply", acl: labelAcl})
	})
}

// revokeWrite removes the capability grant. The label clears only when no
// other capability grant still relies on the shared Low level.
func revokeWrite(path string, capabilitySid *windows.SID) error {
	return withPathLock(path, func() error {
		dacl, _, descriptor, err := readNamedSecurity(path)
		if err != nil {
			return err
		}
		defer func() {
			if descriptor != 0 {
				windows.LocalFree(descriptor)
			}
		}()
		label := labelEdit{kind: "keep"}
		if !hasForeignGrant(dacl, capabilitySid) {
			label = labelEdit{kind: "clear"}
		}
		entries := []windows.EXPLICIT_ACCESS{
			// REVOKE_ACCESS with a zero mask removes every ACE for the trustee.
			explicitEntry(capabilitySid, revokeAccess, 0, subContainersAndObjectsInherit),
		}
		return applyMerge(path, entries, dacl, label)
	})
}

// carveWrite denies the capability SID the write family on a protected
// subpath (`.git/hooks` and kin). Inside a writable root every object
// inherits the root's grant, so without this deny a confined process plants
// hooks the host's later git run executes outside the jail — a supply-chain
// backdoor outliving the session. The deny names only the capability SID:
// the host user writes the same path unaffected because they never carry
// that identity. Windows evaluates ACEs in canonical order — deny entries
// first — and inherited entries order near ancestors before far ones, so on
// every object in the subtree this deny is evaluated before the root's
// inherited allow. Standing like the grant: the ACE is host-visible but
// inert for any unrestricted process.
func carveWrite(path string, capabilitySid *windows.SID) error {
	return withPathLock(path, func() error {
		dacl, _, descriptor, err := readNamedSecurity(path)
		if err != nil {
			return err
		}
		defer func() {
			if descriptor != 0 {
				windows.LocalFree(descriptor)
			}
		}()
		if dacl != nil && hasExactEntry(dacl, accessDeniedAceType, subContainersAndObjectsInherit, carveMask, capabilitySid) {
			return nil
		}
		entries := []windows.EXPLICIT_ACCESS{
			explicitEntry(capabilitySid, denyAccess, carveMask, subContainersAndObjectsInherit),
		}
		// The mandatory label is untouched: carve and grant are independent
		// edits, and the Low label must survive either one's revocation.
		return applyMerge(path, entries, dacl, labelEdit{kind: "keep"})
	})
}

// uncarveWrite strips every ACE naming the capability SID on the path.
// Test cleanup only. REVOKE_ACCESS cannot remove the deny: it is documented
// to drop only ACCESS_ALLOWED/SYSTEM_AUDIT entries, so a carve revoked that
// way would silently keep denying. A zero-mask SET_ACCESS is the merge that
// drops every ACE of the trustee, deny included. Dropping the inherited
// grant copies alongside is correct here — the capability SID is synthetic
// and only ever names this mechanism's own entries, never a user ACE.
func uncarveWrite(path string, capabilitySid *windows.SID) error {
	return withPathLock(path, func() error {
		dacl, _, descriptor, err := readNamedSecurity(path)
		if err != nil {
			return err
		}
		defer func() {
			if descriptor != 0 {
				windows.LocalFree(descriptor)
			}
		}()
		entries := []windows.EXPLICIT_ACCESS{
			explicitEntry(capabilitySid, setAccess, 0, subContainersAndObjectsInherit),
		}
		return applyMerge(path, entries, dacl, labelEdit{kind: "keep"})
	})
}

// verifyCarve reports whether the exact deny entry stands.
func verifyCarve(path string, capabilitySid *windows.SID) (bool, error) {
	dacl, _, descriptor, err := readNamedSecurity(path)
	if err != nil {
		return false, err
	}
	defer func() {
		if descriptor != 0 {
			windows.LocalFree(descriptor)
		}
	}()
	return dacl != nil &&
		hasExactEntry(dacl, accessDeniedAceType, subContainersAndObjectsInherit, carveMask, capabilitySid), nil
}

// verifyGrant reports whether the exact grant, deny, and label all stand.
func verifyGrant(path string, capabilitySid *windows.SID) (bool, error) {
	dacl, sacl, descriptor, err := readNamedSecurity(path)
	if err != nil {
		return false, err
	}
	defer func() {
		if descriptor != 0 {
			windows.LocalFree(descriptor)
		}
	}()
	lowSid, err := windows.CreateWellKnownSid(winLowLabelSid)
	if err != nil {
		return false, err
	}
	worldSid, err := windows.CreateWellKnownSid(winWorldSid)
	if err != nil {
		return false, err
	}
	ok := dacl != nil && sacl != nil &&
		hasExactEntry(dacl, accessAllowedAceType, subContainersAndObjectsInherit, grantMask, capabilitySid) &&
		hasExactEntry(dacl, accessDeniedAceType, containerInheritAce, fileDeleteChild, worldSid) &&
		hasExactEntry(sacl, systemMandatoryLabelAceType, subContainersAndObjectsInherit, systemMandatoryLabelNoWriteUp, lowSid)
	return ok, nil
}

// runAcl dispatches the acl subcommand family. Exit codes: 0 success/present,
// 1 error, 2 usage, 3 verify-absent.
func runAcl(args []string) int {
	if len(args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: codepilot-jobobject.exe acl <grant|revoke|verify|carve|uncarve|carveverify> <path> <capability-sid-sddl>")
		return 2
	}
	op, path, sddl := args[0], args[1], args[2]
	sid, err := windows.StringToSid(sddl)
	if err != nil {
		fmt.Fprintf(os.Stderr, "acl: invalid capability SID %q: %v\n", sddl, err)
		return 1
	}
	switch op {
	case "grant":
		if err := grantWrite(path, sid); err != nil {
			fmt.Fprintf(os.Stderr, "acl grant: %v\n", err)
			return 1
		}
		return 0
	case "revoke":
		if err := revokeWrite(path, sid); err != nil {
			fmt.Fprintf(os.Stderr, "acl revoke: %v\n", err)
			return 1
		}
		return 0
	case "verify":
		ok, err := verifyGrant(path, sid)
		if err != nil {
			fmt.Fprintf(os.Stderr, "acl verify: %v\n", err)
			return 1
		}
		if !ok {
			return 3
		}
		return 0
	case "carve":
		if err := carveWrite(path, sid); err != nil {
			fmt.Fprintf(os.Stderr, "acl carve: %v\n", err)
			return 1
		}
		return 0
	case "uncarve":
		if err := uncarveWrite(path, sid); err != nil {
			fmt.Fprintf(os.Stderr, "acl uncarve: %v\n", err)
			return 1
		}
		return 0
	case "carveverify":
		ok, err := verifyCarve(path, sid)
		if err != nil {
			fmt.Fprintf(os.Stderr, "acl carveverify: %v\n", err)
			return 1
		}
		if !ok {
			return 3
		}
		return 0
	default:
		fmt.Fprintf(os.Stderr, "acl: unknown operation %q\n", op)
		return 2
	}
}
