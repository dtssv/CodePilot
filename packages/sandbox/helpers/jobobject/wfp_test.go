package main

import (
	"reflect"
	"testing"
)

func spanPorts(low, high uint16) []uint16 {
	var out []uint16
	for p := low; p <= high; p++ {
		out = append(out, p)
	}
	return out
}

func TestBlockedLoopbackTCPRangesComplement(t *testing.T) {
	cases := []struct {
		name    string
		allowed []uint16
		want    [][2]uint16
	}{
		{"empty blocks everything", nil, [][2]uint16{{0, 65535}}},
		{"single port", []uint16{48100}, [][2]uint16{{0, 48099}, {48101, 65535}}},
		{"sparse endpoints keep the middle blocked", []uint16{48100, 48199}, [][2]uint16{{0, 48099}, {48101, 48198}, {48200, 65535}}},
		{"contiguous span coalesces", spanPorts(48100, 48199), [][2]uint16{{0, 48099}, {48200, 65535}}},
		{"port zero open", []uint16{0}, [][2]uint16{{1, 65535}}},
		{"top port open", []uint16{65535}, [][2]uint16{{0, 65534}}},
	}
	for _, tc := range cases {
		got := blockedLoopbackTCPRanges(tc.allowed)
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: got %v want %v", tc.name, got, tc.want)
		}
	}
}

// The complement must never contain an allowed port and must cover the whole
// space otherwise — the two directions of the security invariant.
func TestBlockedLoopbackTCPRangesInvariant(t *testing.T) {
	allowed := []uint16{48100, 48101, 48199}
	ranges := blockedLoopbackTCPRanges(allowed)
	inRange := func(p uint32) bool {
		for _, r := range ranges {
			if uint32(r[0]) <= p && p <= uint32(r[1]) {
				return true
			}
		}
		return false
	}
	for _, a := range allowed {
		if inRange(uint32(a)) {
			t.Errorf("allowed port %d appears in a blocked range", a)
		}
	}
	covered := uint64(0)
	for _, r := range ranges {
		covered += uint64(r[1]) - uint64(r[0]) + 1
	}
	if covered+uint64(len(allowed)) != 65536 {
		t.Errorf("blocked ranges (%d) + allowed (%d) != 65536", covered, len(allowed))
	}
	// Ranges must be well-formed: low <= high, no overlaps.
	for i, r := range ranges {
		if r[0] > r[1] {
			t.Errorf("range %d inverted: %v", i, r)
		}
		if i+1 < len(ranges) && ranges[i+1][0] <= r[1] {
			t.Errorf("ranges %d and %d overlap", i, i+1)
		}
	}
}

func TestParseRunArgsSetenvPassthrough(t *testing.T) {
	// The inner parser must still accept the classic shape unchanged — the
	// --setenv filtering lives in the outer stage.
	sids, tempDir, line, err := parseRunArgs([]string{"--sid", "S-1-5-21-x", "--tempdir", "C:/tmp", "--", "echo hi"})
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(sids) != 1 || tempDir != "C:/tmp" || line != "echo hi" {
		t.Errorf("got sids=%v temp=%q line=%q", sids, tempDir, line)
	}
}
