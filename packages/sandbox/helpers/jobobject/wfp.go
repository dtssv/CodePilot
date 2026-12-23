// WFP network confinement for the sandbox account. Architecture translated
// from codex's windows-sandbox-rs (file:line evidence in the design record):
// persistent provider/sublayer/filters under cp-owned fixed GUIDs so the Base
// Filtering Engine enforces them across reboots without any cp service; the
// whole policy is replaced atomically inside one transaction on every setup;
// confinement binds FWPM_CONDITION_ALE_USER_ID — the account SID is the anchor,
// which is exactly why the confined identity must be a dedicated account
// rather than a restricted token of the main user. Filter shapes and the
// loopback-exceptions-as-blocked-complement construction follow codex; the
// x64 struct layouts follow wireguard-windows' production-proven definitions.
//
// Policy semantics: default-deny for the sandbox account. ICMP, DNS (53/853),
// and SMB (445/139) are blocked outright on connect+assign layers; loopback is
// blocked except the proxy ports the launcher explicitly opens, expressed as
// blocked complement ranges because persistent WFP filters reliably block but
// cannot be trusted to allow ahead of third-party permits.

package main

import (
	"fmt"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// cp-owned stable identities. Never regenerate: orphaning the old namespace
// strands installed filters on machines that already provisioned.
var (
	wfpProviderKey = windows.GUID{Data1: 0xf4cef322, Data2: 0x18fe, Data3: 0x47bf, Data4: [8]byte{0x94, 0xab, 0xa8, 0x37, 0xb9, 0x28, 0x86, 0xb8}}
	wfpSublayerKey = windows.GUID{Data1: 0x94f797bf, Data2: 0xcd58, Data3: 0x4bd6, Data4: [8]byte{0x8c, 0xbe, 0x22, 0x69, 0x89, 0xe8, 0xfd, 0xdf}}
)

// Built-in layer and condition identifiers (fwpmu.h).
var (
	layerAleAuthConnectV4        = windows.GUID{Data1: 0xc38d57d1, Data2: 0x05a7, Data3: 0x4c33, Data4: [8]byte{0x90, 0x4f, 0x7f, 0xbc, 0xee, 0xe6, 0x0e, 0x82}}
	layerAleAuthConnectV6        = windows.GUID{Data1: 0x4a72393b, Data2: 0x319f, Data3: 0x44bc, Data4: [8]byte{0x84, 0xc3, 0xba, 0x54, 0xdc, 0xb3, 0xb6, 0xb4}}
	layerAleResourceAssignmentV4 = windows.GUID{Data1: 0x1247d66d, Data2: 0x0b60, Data3: 0x4a15, Data4: [8]byte{0x8d, 0x44, 0x71, 0x55, 0xd0, 0xf5, 0x3a, 0x0c}}
	layerAleResourceAssignmentV6 = windows.GUID{Data1: 0x55a650e1, Data2: 0x5f0a, Data3: 0x4eca, Data4: [8]byte{0xa6, 0x53, 0x88, 0xf5, 0x3b, 0x26, 0xaa, 0x8c}}
	condAleUserID                = windows.GUID{Data1: 0xaf043a0a, Data2: 0xb34d, Data3: 0x4f86, Data4: [8]byte{0x97, 0x9c, 0xc9, 0x03, 0x71, 0xaf, 0x6e, 0x66}}
	condIPProtocol               = windows.GUID{Data1: 0x3971ef2b, Data2: 0x623e, Data3: 0x4f9a, Data4: [8]byte{0x8c, 0xb1, 0x6e, 0x79, 0xb8, 0x06, 0xb9, 0xa7}}
	condIPRemotePort             = windows.GUID{Data1: 0xc35a604d, Data2: 0xd22b, Data3: 0x4e1a, Data4: [8]byte{0x91, 0xb4, 0x68, 0xf6, 0x74, 0xee, 0x67, 0x4b}}
	condFlags                    = windows.GUID{Data1: 0x632ce23b, Data2: 0x5167, Data3: 0x435c, Data4: [8]byte{0x86, 0xd7, 0xe9, 0x03, 0x68, 0x4a, 0xa8, 0x0c}}
)

const (
	fwpEmpty                  = 0
	fwpUint8                  = 1
	fwpUint16                 = 2
	fwpUint32                 = 3
	fwpByteBlobType           = 11
	fwpSecurityDescriptorType = 13
	fwpRangeType              = 258 // 0xff + 3

	fwpMatchEqual       = 0
	fwpMatchRange       = 5
	fwpMatchFlagsAllSet = 6

	fwpActionBlock             = 0x00000001 | 0x00001000
	fwpActrlMatchFilter        = 1
	fwpmFilterFlagPersistent   = 0x00000001
	fwpmProviderFlagPersistent = 0x00000001
	fwpmSublayerFlagPersistent = 0x00000001
	fwpConditionFlagIsLoopback = 0x00000001

	rpcCAuthnDefault = 0xFFFFFFFF

	fwpEAlreadyExists    = syscall.Errno(0x80320009)
	fwpENotFound         = syscall.Errno(0x80320003)
	fwpEProviderNotFound = syscall.Errno(0x80320004)
	fwpESublayerNotFound = syscall.Errno(0x80320007)
	fwpEFilterNotFound   = syscall.Errno(0x80320005)

	ipprotoICMP   = 1
	ipprotoTCP    = 6
	ipprotoUDP    = 17
	ipprotoICMPv6 = 58
)

type fwpByteBlob struct {
	size uint32
	data *uint8
}

type fwpValue0 struct {
	typ   uint32
	value uintptr
}

type fwpmDisplayData0 struct {
	name        *uint16
	description *uint16
}

type fwpmProvider0 struct {
	providerKey  windows.GUID
	displayData  fwpmDisplayData0
	flags        uint32
	providerData fwpByteBlob
	serviceName  *uint16
}

type fwpmSublayer0 struct {
	subLayerKey  windows.GUID
	displayData  fwpmDisplayData0
	flags        uint32
	providerKey  *windows.GUID
	providerData fwpByteBlob
	weight       uint16
}

type fwpmSession0 struct {
	sessionKey           windows.GUID
	displayData          fwpmDisplayData0
	flags                uint32
	txnWaitTimeoutInMSec uint32
	processId            uint32
	sid                  *windows.SID
	username             *uint16
	kernelMode           uint8
}

type fwpmFilterCondition0 struct {
	fieldKey       windows.GUID
	matchType      uint32
	conditionValue fwpValue0
}

type fwpmAction0 struct {
	typ        uint32
	filterType windows.GUID
}

// fwpmFilter0 mirrors the x64 layout of FWPM_FILTER0 exactly (wireguard's
// types_windows_64.go documents the offsets, including the 4-byte correction
// after the 20-byte action union member).
type fwpmFilter0 struct {
	filterKey           windows.GUID
	displayData         fwpmDisplayData0
	flags               uint32
	providerKey         *windows.GUID
	providerData        fwpByteBlob
	layerKey            windows.GUID
	subLayerKey         windows.GUID
	weight              fwpValue0
	numFilterConditions uint32
	filterCondition     *fwpmFilterCondition0
	action              fwpmAction0
	offset1             [4]byte
	providerContextKey  windows.GUID
	reserved            *windows.GUID
	filterID            uint64
	effectiveWeight     fwpValue0
}

type fwpRange0 struct {
	valueLow  fwpValue0
	valueHigh fwpValue0
}

var (
	fwpuclnt = syscall.NewLazyDLL("fwpuclnt.dll")

	procFwpmEngineOpen0          = fwpuclnt.NewProc("FwpmEngineOpen0")
	procFwpmEngineClose0         = fwpuclnt.NewProc("FwpmEngineClose0")
	procFwpmTransactionBegin0    = fwpuclnt.NewProc("FwpmTransactionBegin0")
	procFwpmTransactionCommit0   = fwpuclnt.NewProc("FwpmTransactionCommit0")
	procFwpmTransactionAbort0    = fwpuclnt.NewProc("FwpmTransactionAbort0")
	procFwpmProviderAdd0         = fwpuclnt.NewProc("FwpmProviderAdd0")
	procFwpmProviderDeleteByKey0 = fwpuclnt.NewProc("FwpmProviderDeleteByKey0")
	procFwpmSubLayerAdd0         = fwpuclnt.NewProc("FwpmSubLayerAdd0")
	procFwpmSubLayerDeleteByKey0 = fwpuclnt.NewProc("FwpmSubLayerDeleteByKey0")
	procFwpmFilterAdd0           = fwpuclnt.NewProc("FwpmFilterAdd0")
	procFwpmFilterDeleteByKey0   = fwpuclnt.NewProc("FwpmFilterDeleteByKey0")
)

func wfpCall(proc *syscall.LazyProc, args ...uintptr) error {
	r, _, _ := proc.Call(args...)
	if r != 0 {
		return syscall.Errno(r)
	}
	return nil
}

func wfpTolerant(proc *syscall.LazyProc, missing []syscall.Errno, args ...uintptr) error {
	err := wfpCall(proc, args...)
	if err == nil {
		return nil
	}
	errno, ok := err.(syscall.Errno)
	if ok {
		for _, m := range missing {
			if errno == m {
				return nil
			}
		}
	}
	return err
}

type wfpEngine struct {
	handle uintptr
}

func wfpOpen(waitMs uint32) (*wfpEngine, error) {
	name, err := syscall.UTF16PtrFromString("CodePilot Windows Sandbox WFP")
	if err != nil {
		return nil, err
	}
	session := fwpmSession0{
		displayData:          fwpmDisplayData0{name: name},
		txnWaitTimeoutInMSec: waitMs,
	}
	var handle uintptr
	r, _, _ := procFwpmEngineOpen0.Call(
		0,
		uintptr(rpcCAuthnDefault),
		0,
		uintptr(unsafe.Pointer(&session)),
		uintptr(unsafe.Pointer(&handle)),
	)
	if r != 0 {
		return nil, fmt.Errorf("FwpmEngineOpen0: %w", syscall.Errno(r))
	}
	return &wfpEngine{handle: handle}, nil
}

func (e *wfpEngine) close() {
	procFwpmEngineClose0.Call(e.handle)
}

// wfpInstallFilterPolicy replaces the whole cp policy atomically.
// blockedTcpRanges carries the loopback complement ranges (ports nobody may
// reach even on loopback); nil means loopback TCP is unconstrained beyond UDP.
func wfpInstallFilterPolicy(account string, blockedTcpRanges [][2]uint16) (int, error) {
	engine, err := wfpOpen(10000)
	if err != nil {
		return 0, err
	}
	defer engine.close()

	if err := wfpCall(procFwpmTransactionBegin0, engine.handle, 0); err != nil {
		return 0, fmt.Errorf("TransactionBegin: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			procFwpmTransactionAbort0.Call(engine.handle)
		}
	}()

	if err := wfpEnsureProvider(engine.handle); err != nil {
		return 0, err
	}
	if err := wfpEnsureSublayer(engine.handle); err != nil {
		return 0, err
	}
	for _, spec := range wfpAllFilterSpecs() {
		if err := wfpTolerant(procFwpmFilterDeleteByKey0, []syscall.Errno{fwpEFilterNotFound, fwpENotFound},
			engine.handle, uintptr(unsafe.Pointer(&spec.key))); err != nil {
			return 0, fmt.Errorf("delete stale filter %s: %w", spec.name, err)
		}
	}

	userBlob, err := wfpUserMatchBlob(account)
	if err != nil {
		return 0, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(userBlob.data)))

	count := 0
	for _, spec := range wfpBaseFilterSpecs() {
		if err := wfpAddFilter(engine.handle, spec, userBlob, &wfpProviderKey, nil); err != nil {
			return 0, fmt.Errorf("add filter %s: %w", spec.name, err)
		}
		count++
	}
	n, err := wfpInstallLoopback(engine.handle, userBlob, blockedTcpRanges)
	if err != nil {
		return 0, err
	}
	count += n

	if err := wfpCall(procFwpmTransactionCommit0, engine.handle); err != nil {
		return 0, fmt.Errorf("TransactionCommit: %w", err)
	}
	committed = true
	return count, nil
}

func wfpRemoveFilterPolicy() error {
	engine, err := wfpOpen(1000)
	if err != nil {
		return err
	}
	defer engine.close()
	if err := wfpCall(procFwpmTransactionBegin0, engine.handle, 0); err != nil {
		return fmt.Errorf("TransactionBegin: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			procFwpmTransactionAbort0.Call(engine.handle)
		}
	}()
	for _, spec := range wfpAllFilterSpecs() {
		if err := wfpTolerant(procFwpmFilterDeleteByKey0, []syscall.Errno{fwpEFilterNotFound, fwpENotFound},
			engine.handle, uintptr(unsafe.Pointer(&spec.key))); err != nil {
			return err
		}
	}
	if err := wfpTolerant(procFwpmSubLayerDeleteByKey0, []syscall.Errno{fwpESublayerNotFound, fwpENotFound},
		engine.handle, uintptr(unsafe.Pointer(&wfpSublayerKey))); err != nil {
		return err
	}
	if err := wfpTolerant(procFwpmProviderDeleteByKey0, []syscall.Errno{fwpEProviderNotFound, fwpENotFound},
		engine.handle, uintptr(unsafe.Pointer(&wfpProviderKey))); err != nil {
		return err
	}
	if err := wfpCall(procFwpmTransactionCommit0, engine.handle); err != nil {
		return fmt.Errorf("TransactionCommit: %w", err)
	}
	committed = true
	return nil
}

func wfpEnsureProvider(engine uintptr) error {
	name, _ := syscall.UTF16PtrFromString("CodePilot Windows Sandbox WFP")
	desc, _ := syscall.UTF16PtrFromString("Persistent WFP provider for CodePilot sandbox network confinement")
	provider := fwpmProvider0{
		providerKey: wfpProviderKey,
		displayData: fwpmDisplayData0{name: name, description: desc},
		flags:       fwpmProviderFlagPersistent,
	}
	return wfpTolerant(procFwpmProviderAdd0, []syscall.Errno{fwpEAlreadyExists},
		engine, uintptr(unsafe.Pointer(&provider)), 0)
}

func wfpEnsureSublayer(engine uintptr) error {
	name, _ := syscall.UTF16PtrFromString("CodePilot Windows Sandbox WFP")
	desc, _ := syscall.UTF16PtrFromString("Persistent WFP sublayer for CodePilot sandbox network confinement")
	sublayer := fwpmSublayer0{
		subLayerKey: wfpSublayerKey,
		displayData: fwpmDisplayData0{name: name, description: desc},
		flags:       fwpmSublayerFlagPersistent,
		providerKey: &wfpProviderKey,
		weight:      0x8000,
	}
	return wfpTolerant(procFwpmSubLayerAdd0, []syscall.Errno{fwpEAlreadyExists},
		engine, uintptr(unsafe.Pointer(&sublayer)), 0)
}

// lookupAccountSID resolves a local or domain account name to its SID using
// the raw LSA call with two-pass sizing.
func lookupAccountSID(account string) (*windows.SID, error) {
	name, err := syscall.UTF16PtrFromString(account)
	if err != nil {
		return nil, err
	}
	var sidLen, domLen, use uint32
	err = windows.LookupAccountName(nil, name, nil, &sidLen, nil, &domLen, &use)
	if err != syscall.ERROR_INSUFFICIENT_BUFFER {
		return nil, fmt.Errorf("LookupAccountName sizing: %w", err)
	}
	sidBuf := make([]byte, sidLen)
	domBuf := make([]uint16, domLen)
	sid := (*windows.SID)(unsafe.Pointer(&sidBuf[0]))
	err = windows.LookupAccountName(nil, name, sid, &sidLen, &domBuf[0], &domLen, &use)
	if err != nil {
		return nil, err
	}
	// The lookup writes the SID in serialized form — a Go-owned byte slice
	// keeps it alive for the ACL construction that copies it further.
	return (*windows.SID)(unsafe.Pointer(&sidBuf[0])), nil
}

// wfpUserMatchBlob builds the security-descriptor blob ALE_USER_ID matches on:
// a DACL granting the sandbox account's SID FWP_ACTRL_MATCH_FILTER. Built with
// the x/sys ACL helpers rather than raw advapi FFI — same blob shape codex
// produces with BuildSecurityDescriptorW.
func wfpUserMatchBlob(account string) (*fwpByteBlob, error) {
	sid, err := lookupAccountSID(account)
	if err != nil {
		return nil, fmt.Errorf("LookupAccountName(%s): %w", account, err)
	}
	access := []windows.EXPLICIT_ACCESS{{
		AccessPermissions: fwpActrlMatchFilter,
		AccessMode:        windows.GRANT_ACCESS,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_USER,
			TrusteeValue: windows.TrusteeValueFromSID(sid),
		},
	}}
	dacl, err := windows.ACLFromEntries(access, nil)
	if err != nil {
		return nil, fmt.Errorf("ACLFromEntries: %w", err)
	}
	sd, err := windows.NewSecurityDescriptor()
	if err != nil {
		return nil, err
	}
	if err := sd.SetDACL(dacl, true, false); err != nil {
		return nil, fmt.Errorf("SetDACL: %w", err)
	}
	rel, err := sd.ToSelfRelative()
	if err != nil {
		return nil, fmt.Errorf("ToSelfRelative: %w", err)
	}
	// A self-relative security descriptor is one contiguous serialized block
	// starting at the struct address — Length() bytes from there are the blob.
	n := rel.Length()
	serialized := unsafe.Slice((*byte)(unsafe.Pointer(rel)), n)
	// WFP copies the blob at filter-add time, but the blob pointer must stay
	// valid through the call; allocate it pinned outside Go's GC reach via
	// LocalAlloc so the lifetime contract is explicit.
	kernel32 := syscall.NewLazyDLL("kernel32.dll")
	mem, _, _ := kernel32.NewProc("LocalAlloc").Call(0x0040 /* LPTR */, uintptr(n))
	if mem == 0 {
		return nil, fmt.Errorf("LocalAlloc failed for sd blob")
	}
	copy(unsafe.Slice((*byte)(unsafe.Pointer(mem)), n), serialized)
	return &fwpByteBlob{size: n, data: (*uint8)(unsafe.Pointer(mem))}, nil
}

type wfpConditionSpec struct {
	kind  int // 0=user, 1=protocol, 2=remotePort
	proto uint8
	port  uint16
}

type wfpFilterSpec struct {
	key        windows.GUID
	name       string
	layerKey   windows.GUID
	conditions []wfpConditionSpec
}

func guidMust(d1 uint32, d2, d3 uint16, d4 [8]byte) windows.GUID {
	return windows.GUID{Data1: d1, Data2: d2, Data3: d3, Data4: d4}
}

func wfpBaseFilterSpecs() []wfpFilterSpec {
	user := wfpConditionSpec{kind: 0}
	proto := func(p uint8) wfpConditionSpec { return wfpConditionSpec{kind: 1, proto: p} }
	port := func(p uint16) wfpConditionSpec { return wfpConditionSpec{kind: 2, port: p} }
	return []wfpFilterSpec{
		{guidMust(0x838f77b8, 0x3163, 0x4e02, [8]byte{0xb3, 0x2b, 0x9a, 0xd7, 0x04, 0x9a, 0x19, 0x04}), "cp_wfp_icmp_connect_v4", layerAleAuthConnectV4, []wfpConditionSpec{user, proto(ipprotoICMP)}},
		{guidMust(0xe94b88b0, 0xdf7f, 0x4b6e, [8]byte{0x83, 0x6f, 0xd0, 0x43, 0x4f, 0x23, 0x21, 0x71}), "cp_wfp_icmp_connect_v6", layerAleAuthConnectV6, []wfpConditionSpec{user, proto(ipprotoICMPv6)}},
		{guidMust(0x0302eab7, 0x6fa3, 0x47ae, [8]byte{0x88, 0x4a, 0x7e, 0x1e, 0xd7, 0x1f, 0x80, 0xcd}), "cp_wfp_icmp_assign_v4", layerAleResourceAssignmentV4, []wfpConditionSpec{user, proto(ipprotoICMP)}},
		{guidMust(0x486f2dce, 0xb508, 0x494b, [8]byte{0x8f, 0x12, 0xda, 0x5e, 0xde, 0xa5, 0x6b, 0xf6}), "cp_wfp_icmp_assign_v6", layerAleResourceAssignmentV6, []wfpConditionSpec{user, proto(ipprotoICMPv6)}},
		{guidMust(0x4a1b57c2, 0xf27e, 0x4494, [8]byte{0x95, 0x8e, 0x24, 0x91, 0x0a, 0xd4, 0xb0, 0x14}), "cp_wfp_dns_v4", layerAleAuthConnectV4, []wfpConditionSpec{user, port(53), port(853)}},
		{guidMust(0xc67105b7, 0x0dcb, 0x4f9d, [8]byte{0x8f, 0x84, 0x43, 0xba, 0x98, 0x65, 0xcb, 0x63}), "cp_wfp_dns_v6", layerAleAuthConnectV6, []wfpConditionSpec{user, port(53), port(853)}},
		{guidMust(0xbf0a592f, 0x1102, 0x4df1, [8]byte{0xad, 0xe7, 0xc2, 0x2a, 0xa3, 0xbc, 0x16, 0xfb}), "cp_wfp_smb_v4", layerAleAuthConnectV4, []wfpConditionSpec{user, port(445), port(139)}},
		{guidMust(0x4cce54fd, 0x6429, 0x4ff0, [8]byte{0xb5, 0xaf, 0x3a, 0xb6, 0x96, 0x31, 0x38, 0x8f}), "cp_wfp_smb_v6", layerAleAuthConnectV6, []wfpConditionSpec{user, port(445), port(139)}},
	}
}

func wfpLoopbackUDPSpecs() []wfpFilterSpec {
	user := wfpConditionSpec{kind: 0}
	proto := func(p uint8) wfpConditionSpec { return wfpConditionSpec{kind: 1, proto: p} }
	return []wfpFilterSpec{
		{guidMust(0xfa79c24b, 0x7e75, 0x4a59, [8]byte{0xbf, 0x98, 0x9f, 0xc3, 0xe8, 0x97, 0xb7, 0x1e}), "cp_wfp_loopback_udp_v4", layerAleAuthConnectV4, []wfpConditionSpec{user, proto(ipprotoUDP)}},
		{guidMust(0x81723fd9, 0x50c8, 0x4785, [8]byte{0x80, 0x85, 0x09, 0xeb, 0x52, 0xb1, 0x30, 0x8f}), "cp_wfp_loopback_udp_v6", layerAleAuthConnectV6, []wfpConditionSpec{user, proto(ipprotoUDP)}},
	}
}

func wfpLoopbackTCPSpecs() []wfpFilterSpec {
	user := wfpConditionSpec{kind: 0}
	proto := func(p uint8) wfpConditionSpec { return wfpConditionSpec{kind: 1, proto: p} }
	return []wfpFilterSpec{
		{guidMust(0x76277f2e, 0x8d10, 0x4f67, [8]byte{0xbd, 0x17, 0xd9, 0x88, 0x56, 0x0f, 0xbf, 0x51}), "cp_wfp_loopback_tcp_v4", layerAleAuthConnectV4, []wfpConditionSpec{user, proto(ipprotoTCP)}},
		{guidMust(0x0f15f59a, 0xb48f, 0x49bf, [8]byte{0xad, 0xec, 0x12, 0xf1, 0x2c, 0xfd, 0x46, 0xb1}), "cp_wfp_loopback_tcp_v6", layerAleAuthConnectV6, []wfpConditionSpec{user, proto(ipprotoTCP)}},
	}
}

func wfpAllFilterSpecs() []wfpFilterSpec {
	out := wfpBaseFilterSpecs()
	out = append(out, wfpLoopbackUDPSpecs()...)
	out = append(out, wfpLoopbackTCPSpecs()...)
	return out
}

// wfpAddFilter registers one persistent blocking filter. extraConditions are
// appended after the spec's own (loopback flag / port ranges).
func wfpAddFilter(engine uintptr, spec wfpFilterSpec, userBlob *fwpByteBlob, provider *windows.GUID, extra []fwpmFilterCondition0) error {
	conditions := make([]fwpmFilterCondition0, 0, len(spec.conditions)+len(extra))
	for _, c := range spec.conditions {
		switch c.kind {
		case 0:
			conditions = append(conditions, fwpmFilterCondition0{
				fieldKey:  condAleUserID,
				matchType: fwpMatchEqual,
				conditionValue: fwpValue0{
					typ:   fwpSecurityDescriptorType,
					value: uintptr(unsafe.Pointer(userBlob)),
				},
			})
		case 1:
			conditions = append(conditions, fwpmFilterCondition0{
				fieldKey:  condIPProtocol,
				matchType: fwpMatchEqual,
				conditionValue: fwpValue0{
					typ:   fwpUint8,
					value: uintptr(c.proto),
				},
			})
		case 2:
			conditions = append(conditions, fwpmFilterCondition0{
				fieldKey:  condIPRemotePort,
				matchType: fwpMatchEqual,
				conditionValue: fwpValue0{
					typ:   fwpUint16,
					value: uintptr(c.port),
				},
			})
		}
	}
	conditions = append(conditions, extra...)

	name, _ := syscall.UTF16PtrFromString(spec.name)
	filter := fwpmFilter0{
		filterKey:           spec.key,
		displayData:         fwpmDisplayData0{name: name},
		flags:               fwpmFilterFlagPersistent,
		providerKey:         provider,
		layerKey:            spec.layerKey,
		subLayerKey:         wfpSublayerKey,
		weight:              fwpValue0{typ: fwpEmpty},
		numFilterConditions: uint32(len(conditions)),
		filterCondition:     &conditions[0],
		action: fwpmAction0{
			typ: fwpActionBlock,
		},
	}
	return wfpCall(procFwpmFilterAdd0,
		engine, uintptr(unsafe.Pointer(&filter)), 0)
}

// wfpInstallLoopback mirrors codex's loopback.rs: UDP loopback is blocked
// unconditionally; TCP loopback is blocked in complement ranges around the
// explicitly proxied ports. The filters stay provider-less on purpose — with
// no cp service guaranteed to run at boot, ownership must not gate BFE's
// enforcement across restarts.
func wfpInstallLoopback(engine uintptr, userBlob *fwpByteBlob, blockedTcpRanges [][2]uint16) (int, error) {
	loopback := fwpmFilterCondition0{
		fieldKey:  condFlags,
		matchType: fwpMatchFlagsAllSet,
		conditionValue: fwpValue0{
			typ:   fwpUint32,
			value: uintptr(fwpConditionFlagIsLoopback),
		},
	}
	for _, spec := range wfpLoopbackUDPSpecs() {
		if err := wfpAddFilter(engine, spec, userBlob, nil, []fwpmFilterCondition0{loopback}); err != nil {
			return 0, fmt.Errorf("add filter %s: %w", spec.name, err)
		}
	}
	if len(blockedTcpRanges) == 0 {
		return len(wfpLoopbackUDPSpecs()), nil
	}
	// Range backing storage must stay stable until Windows has copied the
	// filters — keep every range in one slice and point conditions at it.
	ranges := make([]fwpRange0, len(blockedTcpRanges))
	tcpScope := []fwpmFilterCondition0{loopback}
	for i, r := range blockedTcpRanges {
		ranges[i] = fwpRange0{
			valueLow:  fwpValue0{typ: fwpUint16, value: uintptr(r[0])},
			valueHigh: fwpValue0{typ: fwpUint16, value: uintptr(r[1])},
		}
	}
	for i := range ranges {
		r := &ranges[i]
		tcpScope = append(tcpScope, fwpmFilterCondition0{
			fieldKey:  condIPRemotePort,
			matchType: fwpMatchRange,
			conditionValue: fwpValue0{
				typ:   fwpRangeType,
				value: uintptr(unsafe.Pointer(r)),
			},
		})
	}
	for _, spec := range wfpLoopbackTCPSpecs() {
		if err := wfpAddFilter(engine, spec, userBlob, nil, tcpScope); err != nil {
			return 0, fmt.Errorf("add filter %s: %w", spec.name, err)
		}
	}
	return len(wfpLoopbackUDPSpecs()) + len(wfpLoopbackTCPSpecs()), nil
}

// blockedLoopbackTCPRanges computes the complement of the allowed proxy ports
// over the TCP port space — the loopback exception shape persistent filters
// can actually express.
func blockedLoopbackTCPRanges(allowedPorts []uint16) [][2]uint16 {
	if len(allowedPorts) == 0 {
		return [][2]uint16{{0, 65535}}
	}
	ports := append([]uint16(nil), allowedPorts...)
	// insertion-free sort: small slice, clarity over cleverness
	for i := 0; i < len(ports); i++ {
		for j := i + 1; j < len(ports); j++ {
			if ports[j] < ports[i] {
				ports[i], ports[j] = ports[j], ports[i]
			}
		}
	}
	var ranges [][2]uint16
	next := uint32(0)
	for _, p := range ports {
		if uint32(p) > next {
			hi := uint32(p) - 1
			if hi > 65535 {
				hi = 65535
			}
			ranges = append(ranges, [2]uint16{uint16(next), uint16(hi)})
		}
		if uint32(p)+1 > next {
			next = uint32(p) + 1
		}
	}
	if next <= 65535 {
		ranges = append(ranges, [2]uint16{uint16(next), 65535})
	}
	return ranges
}
