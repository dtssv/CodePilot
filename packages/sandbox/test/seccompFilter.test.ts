import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { linuxSandboxSeccompFilter, SECCOMP_DENIED_SYSCALLS, SECCOMP_UNIX_SOCKET_SYSCALLS } from "../src/seccompFilter.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import { describe, expect, it } from "vitest";

const LD_W_ABS = 0x00 | 0x00 | 0x20;
const JMP_JEQ = 0x05 | 0x10 | 0x00;
const JMP_JGE = 0x05 | 0x30 | 0x00;
const RET = 0x06 | 0x00;
const RET_ALLOW = 0x7fff0000;
const RET_KILL_PROCESS = 0x80000000;
const RET_ERRNO_EPERM = 0x00050000 | 1;
const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;

interface BpfInsn {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

function decode(buf: Buffer): BpfInsn[] {
  expect(buf.length % 8).toBe(0);
  const out: BpfInsn[] = [];
  for (let i = 0; i < buf.length; i += 8) {
    out.push({
      code: buf.readUInt16LE(i),
      jt: buf.readUInt8(i + 2),
      jf: buf.readUInt8(i + 3),
      k: buf.readUInt32LE(i + 4),
    });
  }
  return out;
}

/** Minimal classic-BPF interpreter over seccomp_data for the instruction set
 * the filter uses. Makes assertions about actual kernel-visible behavior
 * instead of instruction layout. */
function runFilter(
  buf: Buffer,
  input: { nr: number; arch?: number | undefined; args?: readonly [number, number, number, number, number, number] | undefined },
): number {
  const insns = decode(buf);
  const data = Buffer.alloc(64);
  data.writeInt32LE(input.nr | 0, 0);
  data.writeUInt32LE((input.arch ?? AUDIT_ARCH_X86_64) >>> 0, 4);
  const args = input.args ?? [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 6; i++) data.writeUInt32LE(args[i]! >>> 0, 16 + i * 8);
  let pc = 0;
  let acc = 0;
  for (let steps = 0; steps < 256; steps++) {
    const ins = insns[pc];
    if (!ins) throw new Error(`seccomp filter ran off the end at pc=${pc}`);
    if (ins.code === LD_W_ABS) {
      if (ins.k !== 0 && ins.k !== 4 && ins.k !== 16) throw new Error(`unexpected load offset ${ins.k}`);
      acc = data.readUInt32LE(ins.k);
      pc++;
    } else if (ins.code === JMP_JEQ) {
      pc += 1 + (acc === ins.k >>> 0 ? ins.jt : ins.jf);
    } else if (ins.code === JMP_JGE) {
      pc += 1 + (acc >= ins.k >>> 0 ? ins.jt : ins.jf);
    } else if (ins.code === RET) {
      return ins.k;
    } else {
      throw new Error(`unexpected BPF opcode ${ins.code} at pc=${pc}`);
    }
  }
  throw new Error("seccomp interpreter exceeded step budget");
}

const X64 = AUDIT_ARCH_X86_64;
const ARM64 = AUDIT_ARCH_AARCH64;

describe("linuxSandboxSeccompFilter", () => {
  it("encodes a non-empty classic BPF program for x64 and arm64", () => {
    for (const arch of ["x64", "arm64"] as const) {
      const buf = linuxSandboxSeccompFilter(arch);
      expect(buf.length).toBeGreaterThan(32);
      expect(buf.length % 8).toBe(0);
    }
  });

  it("lists ptrace, process memory, and io_uring in the deny set", () => {
    expect(SECCOMP_DENIED_SYSCALLS.x64).toEqual(expect.arrayContaining([101, 310, 311, 425, 426, 427]));
    expect(SECCOMP_DENIED_SYSCALLS.arm64).toEqual(expect.arrayContaining([117, 270, 271, 425, 426, 427]));
  });

  it("kills on a foreign architecture before checking syscall numbers", () => {
    const x64 = linuxSandboxSeccompFilter("x64");
    expect(runFilter(x64, { nr: 101, arch: ARM64 })).toBe(RET_KILL_PROCESS);
    const arm = linuxSandboxSeccompFilter("arm64");
    expect(runFilter(arm, { nr: 117, arch: X64 })).toBe(RET_KILL_PROCESS);
  });

  it("denies the x32 ABI on x64 and its deny-listed syscalls", () => {
    const x64 = linuxSandboxSeccompFilter("x64");
    expect(runFilter(x64, { nr: 0x40000000 | 101, arch: X64 })).toBe(RET_ERRNO_EPERM);
    expect(runFilter(x64, { nr: 101, arch: X64 })).toBe(RET_ERRNO_EPERM);
    expect(runFilter(x64, { nr: 310, arch: X64 })).toBe(RET_ERRNO_EPERM);
    expect(runFilter(x64, { nr: 425, arch: X64 })).toBe(RET_ERRNO_EPERM);
  });

  it("denies AF_UNIX socket creation by default while allowing TCP/UDP sockets", () => {
    const x64 = linuxSandboxSeccompFilter("x64");
    const socketNr = SECCOMP_UNIX_SOCKET_SYSCALLS.x64.socket;
    const socketpairNr = SECCOMP_UNIX_SOCKET_SYSCALLS.x64.socketpair;
    expect(runFilter(x64, { nr: socketNr, arch: X64, args: [1, 1, 0, 0, 0, 0] })).toBe(RET_ERRNO_EPERM); // AF_UNIX
    expect(runFilter(x64, { nr: socketNr, arch: X64, args: [2, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW); // AF_INET
    expect(runFilter(x64, { nr: socketNr, arch: X64, args: [10, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW); // AF_INET6
    expect(runFilter(x64, { nr: socketpairNr, arch: X64, args: [1, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW);
    // connect() itself is untouched for non-Unix addresses (family is not
    // dereferenceable in BPF); the denied socket creation closes the path.
    expect(runFilter(x64, { nr: 42, arch: X64, args: [3, 0, 0, 0, 0, 0] })).toBe(RET_ALLOW);
  });

  it("denies AF_UNIX socket creation on arm64 too", () => {
    const arm = linuxSandboxSeccompFilter("arm64");
    const { socket, socketpair } = SECCOMP_UNIX_SOCKET_SYSCALLS.arm64;
    expect(runFilter(arm, { nr: socket, arch: ARM64, args: [1, 1, 0, 0, 0, 0] })).toBe(RET_ERRNO_EPERM);
    expect(runFilter(arm, { nr: socket, arch: ARM64, args: [2, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW);
    expect(runFilter(arm, { nr: socketpair, arch: ARM64, args: [1, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW);
    expect(runFilter(arm, { nr: 117, arch: ARM64 })).toBe(RET_ERRNO_EPERM);
  });

  it("allows AF_UNIX sockets only when explicitly opted in for an approved local socket", () => {
    const x64 = linuxSandboxSeccompFilter("x64", { allowUnixSockets: true });
    expect(runFilter(x64, { nr: SECCOMP_UNIX_SOCKET_SYSCALLS.x64.socket, arch: X64, args: [1, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW);
    expect(runFilter(x64, { nr: SECCOMP_UNIX_SOCKET_SYSCALLS.x64.socketpair, arch: X64, args: [1, 1, 0, 0, 0, 0] })).toBe(RET_ALLOW);
    // The rest of the deny list stays in force.
    expect(runFilter(x64, { nr: 101, arch: X64 })).toBe(RET_ERRNO_EPERM);
    expect(runFilter(x64, { nr: 425, arch: X64 })).toBe(RET_ERRNO_EPERM);
  });
});

describe("landlock seccomp arming", () => {
  it("prefixes the Landlock launcher with setpriv --seccomp-filter and writes a 0600 filter file", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-ll-seccomp-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: true }, cwd);
      const wrapped = wrapCommand("echo hi", policy, {
        backend: "landlock",
        landlockPath: "/usr/bin/codepilot-landlock",
        setprivPath: "/usr/bin/setpriv",
      });
      expect(wrapped.sandboxed).toBe(true);
      expect(wrapped.command).toContain("/usr/bin/setpriv");
      expect(wrapped.command).toContain("--no-new-privs");
      expect(wrapped.command).toContain("--seccomp-filter");
      expect(wrapped.command).toContain("codepilot-landlock");
      const match = /'--seccomp-filter' '([^']+)'/.exec(wrapped.command);
      expect(match?.[1], "filter path must be quoted into the command").toBeTruthy();
      const filterPath = match![1]!;
      if (process.platform !== "win32") expect(statSync(filterPath).mode & 0o777).toBe(0o600);
      expect(statSync(filterPath).size).toBeGreaterThan(32);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("fails closed when no seccomp-capable setpriv is available", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-ll-noseccomp-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: true }, cwd);
      const wrapped = wrapCommand("echo hi", policy, {
        backend: "landlock",
        landlockPath: "/usr/bin/codepilot-landlock",
        setprivPath: null,
      });
      expect(wrapped.sandboxed).toBe(false);
      expect(wrapped.command).toContain("exit 126");
      expect(wrapped.command).toContain("setpriv");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
