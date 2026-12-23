// Restricted-token construction and confined spawn for the win32-acl backend.
//
// The confined child runs under a token restricted three ways:
//
//  1. CreateRestrictedToken with DISABLE_MAX_PRIVILEGE|WRITE_RESTRICTED and a
//     restricting-SID list of [logon SID, Everyone, write-capability SIDs…].
//     The write-restricted pass-2 check then requires every accessed object
//     to name one of those SIDs: objects outside the granted trees name none
//     of them, so access fails even where the user's own DACL would allow it.
//     The logon SID and Everyone are the keep-alive pair — early DLL init
//     and system devices (\Device\CNG and friends) grant them, and a token
//     without them dies before main(). INTERACTIVE and Authenticated-Users
//     are deliberately absent: host trees granting them write would
//     otherwise escape the capability model.
//  2. The token's integrity level lowered to Low, matching the mandatory
//     labels the grants apply: mandatory no-write-up policy is the second,
//     independent barrier the write pass must clear.
//  3. The default DACL extended with a full-access ACE for the write
//     capability SID — without it, objects the child itself creates
//     (anonymous pipes for stdio, temp files) carry a default DACL naming no
//     restricting SID, so the child's own pipe spawns fail their own pass-2
//     check at creation.
//
// Every step fails closed: a partially-restricted token is never spawned.
package main

import (
	"encoding/binary"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	tokenAdjustDefault  = 0x0080
	tokenAssignPrimary  = 0x0001
	tokenDuplicate      = 0x0002
	tokenQuery          = 0x0008
	tokenGroups         = 2
	tokenDefaultDacl    = 6
	tokenIntegrityLevel = 25

	seGroupLogonId      = 0xC0000000
	seGroupIntegrity    = 0x00000020
	disableMaxPrivilege = 0x1
	writeRestricted     = 0x8
)

var (
	procCreateRestrictedToken = advapi32.NewProc("CreateRestrictedToken")
)

// openCurrentProcessToken opens this process's token with the rights the
// restriction pipeline needs.
func openCurrentProcessToken() (windows.Token, error) {
	var token windows.Token
	proc, err := windows.GetCurrentProcess()
	if err != nil {
		return 0, err
	}
	err = windows.OpenProcessToken(proc, tokenQuery|tokenDuplicate|tokenAdjustDefault|tokenAssignPrimary, &token)
	if err != nil {
		return 0, fmt.Errorf("OpenProcessToken: %w", err)
	}
	return token, nil
}

// findLogonSid copies the token's logon-session SID (the TokenGroups entry
// carrying SE_GROUP_LOGON_ID). The restricted token needs it for WinSta0,
// the desktop, and per-logon devices.
func findLogonSid(token windows.Token) (*windows.SID, error) {
	var needed uint32
	// First call sizes the buffer; ERROR_INSUFFICIENT_BUFFER is expected.
	_ = windows.GetTokenInformation(token, tokenGroups, nil, 0, &needed)
	if needed == 0 {
		return nil, fmt.Errorf("GetTokenInformation(TokenGroups) size query returned 0")
	}
	buf := make([]byte, needed)
	if err := windows.GetTokenInformation(token, tokenGroups, &buf[0], needed, &needed); err != nil {
		return nil, fmt.Errorf("GetTokenInformation(TokenGroups): %w", err)
	}
	count := binary.LittleEndian.Uint32(buf[0:4])
	// SID_AND_ATTRIBUTES needs 8-byte pointer alignment, so after the 4-byte
	// GroupCount there are 4 bytes of padding: the first entry starts at
	// offset 8, and the stride is 8-byte pointer + 4-byte attributes + 4-byte
	// padding.
	const stride = 16
	for i := uint32(0); i < count; i++ {
		off := 8 + int(i)*stride
		if off+stride > len(buf) {
			break
		}
		sidPtr := binary.LittleEndian.Uint64(buf[off : off+8])
		attrs := binary.LittleEndian.Uint32(buf[off+8 : off+12])
		if attrs&seGroupLogonId != seGroupLogonId || sidPtr == 0 {
			continue
		}
		src := (*windows.SID)(unsafe.Pointer(uintptr(sidPtr)))
		length := windows.GetLengthSid(src)
		if length == 0 {
			return nil, fmt.Errorf("GetLengthSid(logon SID)")
		}
		// Copy into Go-owned memory: the TokenGroups buffer dies with this
		// function, and the caller outlives it.
		raw := make([]byte, length)
		copy(raw, (*[1 << 20]byte)(unsafe.Pointer(src))[:length:length])
		return (*windows.SID)(unsafe.Pointer(&raw[0])), nil
	}
	return nil, fmt.Errorf("no logon SID among %d token groups", count)
}

// sidAndAttributesArray packs restricting SIDs into the layout
// CreateRestrictedToken expects: 16-byte stride, attributes zeroed.
func sidAndAttributesArray(sids []*windows.SID) []byte {
	buf := make([]byte, len(sids)*16)
	for i, sid := range sids {
		binary.LittleEndian.PutUint64(buf[i*16:i*16+8], uint64(uintptr(unsafe.Pointer(sid))))
	}
	return buf
}

// createRestrictedToken wraps the advapi32 call. The returned handle is a
// primary-capable restricted token or an error — never a partial result.
func createRestrictedToken(base windows.Token, flags uint32, restricting []*windows.SID) (windows.Token, error) {
	arr := sidAndAttributesArray(restricting)
	var out windows.Token
	r1, _, err := procCreateRestrictedToken.Call(
		uintptr(base),
		uintptr(flags),
		0, 0,
		0, 0,
		uintptr(len(restricting)),
		uintptr(unsafe.Pointer(&arr[0])),
		uintptr(unsafe.Pointer(&out)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("CreateRestrictedToken: %w", err)
	}
	if out == 0 {
		return 0, fmt.Errorf("CreateRestrictedToken: null token handle")
	}
	return out, nil
}

// lowerTokenIntegrity sets the token's integrity level to Low
// (S-1-16-4096), matching the mandatory labels grantWrite applies.
func lowerTokenIntegrity(token windows.Token, lowSid *windows.SID) error {
	sidLen := uint32(windows.GetLengthSid(lowSid))
	// TOKEN_MANDATORY_LABEL { SID_AND_ATTRIBUTES Label } — pointer + attributes.
	buf := make([]byte, 16+sidLen)
	binary.LittleEndian.PutUint64(buf[0:8], uint64(uintptr(unsafe.Pointer(lowSid))))
	binary.LittleEndian.PutUint32(buf[8:12], seGroupIntegrity)
	if err := windows.SetTokenInformation(token, tokenIntegrityLevel, &buf[0], uint32(len(buf))); err != nil {
		return fmt.Errorf("SetTokenInformation(TokenIntegrityLevel): %w", err)
	}
	return nil
}

// setTokenDefaultDaclGrant merges one full-access allow ACE for the write
// capability SID into the token's default DACL — the DACL every new object
// the token holder creates inherits. Without it the child's own anonymous
// pipes fail pass-2 at creation and piped-stdio grandchildren cannot spawn.
func setTokenDefaultDaclGrant(token windows.Token, writeSid *windows.SID) error {
	var needed uint32
	_ = windows.GetTokenInformation(token, tokenDefaultDacl, nil, 0, &needed)
	if needed == 0 {
		return fmt.Errorf("GetTokenInformation(TokenDefaultDacl) size query returned 0")
	}
	buf := make([]byte, needed)
	if err := windows.GetTokenInformation(token, tokenDefaultDacl, &buf[0], needed, &needed); err != nil {
		return fmt.Errorf("GetTokenInformation(TokenDefaultDacl): %w", err)
	}
	// TOKEN_DEFAULT_DACL is exactly one ACL pointer.
	daclPtr := binary.LittleEndian.Uint64(buf[0:8])
	if daclPtr == 0 {
		return fmt.Errorf("token carries no default DACL to extend")
	}
	current := (*windows.ACL)(unsafe.Pointer(uintptr(daclPtr)))
	entries := []windows.EXPLICIT_ACCESS{
		explicitEntry(writeSid, grantAccess, fileAllAccess, 0),
	}
	merged, err := windows.ACLFromEntries(entries, current)
	if err != nil {
		return fmt.Errorf("SetEntriesInAclW(default DACL): %w", err)
	}
	info := make([]byte, 8)
	binary.LittleEndian.PutUint64(info, uint64(uintptr(unsafe.Pointer(merged))))
	if err := windows.SetTokenInformation(token, tokenDefaultDacl, &info[0], uint32(len(info))); err != nil {
		return fmt.Errorf("SetTokenInformation(TokenDefaultDacl): %w", err)
	}
	return nil
}

const fileAllAccess = 0x1F01FF

// buildRestrictedToken assembles the confined token: restricting list of
// [logon, world, writeSids…], Low integrity, and the default-DACL grant for
// the primary write SID. writeSids must be non-empty — a workspace-write
// token with no capability to write anywhere is a configuration error, and
// failing closed here beats spawning a uselessly-broken child.
func buildRestrictedToken(writeSids []*windows.SID) (windows.Token, error) {
	if len(writeSids) == 0 {
		return 0, fmt.Errorf("buildRestrictedToken: at least one write SID is required")
	}
	base, err := openCurrentProcessToken()
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(windows.Handle(base))
	logonSid, err := findLogonSid(base)
	if err != nil {
		return 0, err
	}
	worldSid, err := windows.CreateWellKnownSid(winWorldSid)
	if err != nil {
		return 0, fmt.Errorf("CreateWellKnownSid(World): %w", err)
	}
	lowSid, err := windows.CreateWellKnownSid(winLowLabelSid)
	if err != nil {
		return 0, fmt.Errorf("CreateWellKnownSid(LowLabel): %w", err)
	}
	restricting := append([]*windows.SID{logonSid, worldSid}, writeSids...)
	token, err := createRestrictedToken(base, disableMaxPrivilege|writeRestricted, restricting)
	if err != nil {
		return 0, err
	}
	if err := lowerTokenIntegrity(token, lowSid); err != nil {
		windows.CloseHandle(windows.Handle(token))
		return 0, err
	}
	if err := setTokenDefaultDaclGrant(token, writeSids[0]); err != nil {
		windows.CloseHandle(windows.Handle(token))
		return 0, err
	}
	return token, nil
}
