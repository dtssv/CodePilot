// Sandbox account provisioning: a dedicated local account is the anchor that
// makes network confinement bindable — WFP filters and firewall rules match
// on a user SID, and a restricted token of the main user shares that SID with
// every unsandboxed process the user runs. The confined identity therefore
// has to be its own account (the same conclusion codex's windows-sandbox-rs
// reaches), and the credential that lets the launcher spawn processes as that
// account is DPAPI-protected at rest with the secrets directory ACL'd against
// the sandbox group itself.

package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

const (
	sandboxOfflineAccount = "CpSandboxOffline"
	sandboxGroupName      = "CpSandboxUsers"
	// Bumped when any provisioning artifact's shape changes incompatibly;
	// a stored marker older than this triggers a full re-provision.
	setupVersion = 1

	ufScript           = 0x0001
	ufDontExpirePasswd = 0x10000
	ufAccountDisable   = 0x0002

	nerrSuccess         = 0
	nerrUserExists      = 2224
	nerrGroupExists     = 2223
	errorParameterError = 87
	userPrivUser        = 1
)

var (
	netapi32                    = syscall.NewLazyDLL("netapi32.dll")
	procNetUserAdd              = netapi32.NewProc("NetUserAdd")
	procNetUserSetInfo          = netapi32.NewProc("NetUserSetInfo")
	procNetUserGetInfo          = netapi32.NewProc("NetUserGetInfo")
	procNetLocalGroupAdd        = netapi32.NewProc("NetLocalGroupAdd")
	procNetLocalGroupAddMembers = netapi32.NewProc("NetLocalGroupAddMembers")
	procNetApiBufferFree        = netapi32.NewProc("NetApiBufferFree")

	crypt32                = syscall.NewLazyDLL("crypt32.dll")
	procCryptProtectData   = crypt32.NewProc("CryptProtectData")
	procCryptUnprotectData = crypt32.NewProc("CryptUnprotectData")
)

type userInfo1 struct {
	Name        *uint16
	Password    *uint16
	PasswordAge uint32
	Priv        uint32
	HomeDir     *uint16
	Comment     *uint16
	Flags       uint32
	ScriptPath  *uint16
}

type userInfo1003 struct {
	Password *uint16
}

type localgroupInfo1 struct {
	Name    *uint16
	Comment *uint16
}

type localgroupMembersInfo3 struct {
	DomainAndName *uint16
}

type dataBlob struct {
	cbData uint32
	pbData *byte
}

func wideOrNil(s string) *uint16 {
	if s == "" {
		return nil
	}
	p, err := syscall.UTF16PtrFromString(s)
	if err != nil {
		return nil
	}
	return p
}

// generatePassword produces a 24-char random password with at least one
// character from each class Windows password policies may require.
func generatePassword() (string, error) {
	classes := []string{
		"abcdefghijklmnopqrstuvwxyz",
		"ABCDEFGHIJKLMNOPQRSTUVWXYZ",
		"0123456789",
		"!@#$%^&*()-_=+",
	}
	all := ""
	for _, c := range classes {
		all += c
	}
	pick := func(charset string) (byte, error) {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(charset))))
		if err != nil {
			return 0, err
		}
		return charset[n.Int64()], nil
	}
	pw := make([]byte, 0, 24)
	for _, c := range classes {
		ch, err := pick(c)
		if err != nil {
			return "", err
		}
		pw = append(pw, ch)
	}
	for len(pw) < 24 {
		ch, err := pick(all)
		if err != nil {
			return "", err
		}
		pw = append(pw, ch)
	}
	// Shuffle so the guaranteed class characters are not positional.
	for i := len(pw) - 1; i > 0; i-- {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(i+1)))
		if err != nil {
			return "", err
		}
		pw[i], pw[n.Int64()] = pw[n.Int64()], pw[i]
	}
	return string(pw), nil
}

func dpapiProtect(plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 {
		return nil, errors.New("dpapi: empty input")
	}
	in := dataBlob{cbData: uint32(len(plaintext)), pbData: &plaintext[0]}
	var out dataBlob
	r, _, err := procCryptProtectData.Call(
		uintptr(unsafe.Pointer(&in)), 0, 0, 0, 0, 0,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return nil, fmt.Errorf("CryptProtectData: %w", err)
	}
	defer kernel32Free(unsafe.Pointer(out.pbData))
	buf := unsafe.Slice(out.pbData, out.cbData)
	res := make([]byte, len(buf))
	copy(res, buf)
	return res, nil
}

func dpapiUnprotect(ciphertext []byte) ([]byte, error) {
	if len(ciphertext) == 0 {
		return nil, errors.New("dpapi: empty input")
	}
	in := dataBlob{cbData: uint32(len(ciphertext)), pbData: &ciphertext[0]}
	var out dataBlob
	r, _, err := procCryptUnprotectData.Call(
		uintptr(unsafe.Pointer(&in)), 0, 0, 0, 0, 0,
		uintptr(unsafe.Pointer(&out)),
	)
	if r == 0 {
		return nil, fmt.Errorf("CryptUnprotectData: %w", err)
	}
	defer kernel32Free(unsafe.Pointer(out.pbData))
	buf := unsafe.Slice(out.pbData, out.cbData)
	res := make([]byte, len(buf))
	copy(res, buf)
	return res, nil
}

func kernel32Free(p unsafe.Pointer) {
	if p == nil {
		return
	}
	kernel32 := syscall.NewLazyDLL("kernel32.dll")
	kernel32.NewProc("LocalFree").Call(uintptr(p))
}

type sandboxSecrets struct {
	Version  int    `json:"version"`
	Account  string `json:"account"`
	Password string `json:"password"` // base64(DPAPI(utf16 password bytes as utf8))
}

func secretsDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".codepilot", "sandbox-secrets"), nil
}

func storeSecrets(dir, account, password string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	blob, err := dpapiProtect([]byte(password))
	if err != nil {
		return err
	}
	payload, err := json.Marshal(sandboxSecrets{
		Version:  setupVersion,
		Account:  account,
		Password: base64.StdEncoding.EncodeToString(blob),
	})
	if err != nil {
		return err
	}
	// Atomic write: a half-written secrets file must never satisfy readiness.
	tmp := filepath.Join(dir, "sandbox_users.json.tmp")
	final := filepath.Join(dir, "sandbox_users.json")
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, final)
}

func loadSecrets(dir string) (account, password string, err error) {
	payload, err := os.ReadFile(filepath.Join(dir, "sandbox_users.json"))
	if err != nil {
		return "", "", err
	}
	var s sandboxSecrets
	if err := json.Unmarshal(payload, &s); err != nil {
		return "", "", err
	}
	blob, err := base64.StdEncoding.DecodeString(s.Password)
	if err != nil {
		return "", "", err
	}
	pw, err := dpapiUnprotect(blob)
	if err != nil {
		return "", "", err
	}
	return s.Account, string(pw), nil
}

// ensureGroup creates the sandbox users local group when absent.
func ensureGroup(name string) error {
	li := localgroupInfo1{
		Name:    wideOrNil(name),
		Comment: wideOrNil("CodePilot sandboxed-process identities"),
	}
	r, _, _ := procNetLocalGroupAdd.Call(
		0, 1,
		uintptr(unsafe.Pointer(&li)),
		0,
	)
	if r == nerrSuccess || r == nerrGroupExists {
		return nil
	}
	return fmt.Errorf("NetLocalGroupAdd(%s): rc=%d", name, r)
}

// ensureAccount creates the offline sandbox account when absent or repairs its
// password when present. Returns the password the launcher should use.
func ensureAccount(account, group string) (password string, err error) {
	password, err = generatePassword()
	if err != nil {
		return "", err
	}
	ui := userInfo1{
		Name:     wideOrNil(account),
		Password: wideOrNil(password),
		Priv:     userPrivUser,
		Comment:  wideOrNil("CodePilot sandboxed-process identity (network-confined)"),
		Flags:    ufScript | ufDontExpirePasswd,
	}
	r, _, _ := procNetUserAdd.Call(
		0, 1,
		uintptr(unsafe.Pointer(&ui)),
		0,
	)
	switch r {
	case nerrSuccess:
		// created fresh
	case nerrUserExists:
		// Reset the password — never touch account flags: enterprise policy
		// customizations must survive reprovisioning.
		pw := userInfo1003{Password: wideOrNil(password)}
		r2, _, _ := procNetUserSetInfo.Call(
			0,
			uintptr(unsafe.Pointer(wideOrNil(account))),
			1003,
			uintptr(unsafe.Pointer(&pw)),
			0,
		)
		if r2 != nerrSuccess {
			return "", fmt.Errorf("NetUserSetInfo(password): rc=%d", r2)
		}
	default:
		return "", fmt.Errorf("NetUserAdd(%s): rc=%d", account, r)
	}
	// Group membership: <account> must be in the sandbox group for ACL grants
	// and deny-read ACEs to bind it.
	domainAndName := account
	mi := localgroupMembersInfo3{DomainAndName: wideOrNil(domainAndName)}
	r3, _, _ := procNetLocalGroupAddMembers.Call(
		0,
		uintptr(unsafe.Pointer(wideOrNil(group))),
		3,
		uintptr(unsafe.Pointer(&mi)),
		1,
	)
	// ERROR_MEMBER_IN_ALIAS (1378) means already a member.
	if r3 != nerrSuccess && r3 != 1378 {
		return "", fmt.Errorf("NetLocalGroupAddMembers: rc=%d", r3)
	}
	return password, nil
}
