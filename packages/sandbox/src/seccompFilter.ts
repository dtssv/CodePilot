/**
 * Classic seccomp-bpf deny list for Linux jails. The filter refuses ptrace,
 * cross-process memory access, io_uring, the x32 syscall ABI, and creation of
 * AF_UNIX sockets by default.
 *
 * Unix-socket scope: classic BPF can only read the integer syscall arguments
 * in `seccomp_data` — it cannot dereference `connect(2)`'s `sockaddr *` to
 * inspect `sa_family`. A path allowlist for `connect(AF_UNIX)` is therefore
 * not expressible in BPF. Instead the filter denies the only way a process can
 * obtain an AF_UNIX socket: `socket(AF_UNIX, …)` and `socketpair(AF_UNIX, …)`.
 * This closes pathname and abstract Unix sockets (docker.sock, host daemons,
 * etc.) without touching TCP/UDP sockets, so CodePilot's loopback HTTP proxy
 * and normal toolchains keep working.
 *
 * A process that explicitly forwards a local Unix socket (ssh-agent) can opt
 * out with `allowUnixSockets: true`; BPF cannot narrow the family to a single
 * path, so that option permits AF_UNIX socket creation in general. It is only
 * used when the caller has already decided to bind that approved socket.
 */

const BPF_LD = 0x00;
const BPF_W = 0x00;
const BPF_ABS = 0x20;
const BPF_JMP = 0x05;
const BPF_JEQ = 0x10;
const BPF_JGE = 0x30;
const BPF_K = 0x00;
const BPF_RET = 0x06;

const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const EPERM = 1;

const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const X32_SYSCALL_BIT = 0x40000000;
const AF_UNIX = 1;

/** Offsets inside struct seccomp_data (uapi/linux/seccomp.h). */
const ARCH_OFFSET = 4;
const NR_OFFSET = 0;
// seccomp_data { int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6]; }
// args[0] starts at 16. Both supported arches are little-endian, so the low
// 32 bits of the first argument (socket domain) live at offset 16.
const ARG0_LOW_OFFSET = 16;

interface Insn {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

type ProgramNode =
  | { label: string }
  | {
      code: number;
      k: number;
      /** Relative jump (instructions) or a forward label. */
      jt?: number | string | undefined;
      /** Relative jump (instructions) or a forward label. */
      jf?: number | string | undefined;
    };

const DENIED_X86_64 = [
  101, // ptrace
  310, // process_vm_readv
  311, // process_vm_writev
  425, // io_uring_setup
  426, // io_uring_enter
  427, // io_uring_register
];

const DENIED_AARCH64 = [
  117, // ptrace
  270, // process_vm_readv
  271, // process_vm_writev
  425,
  426,
  427,
];

/** Unix-socket syscall numbers whose first argument is the socket family. */
export const SECCOMP_UNIX_SOCKET_SYSCALLS = {
  x64: { socket: 41, socketpair: 53 },
  arm64: { socket: 198, socketpair: 199 },
} as const;

export interface SeccompFilterOptions {
  /** Allow creating AF_UNIX sockets for an explicitly forwarded local socket
   * (e.g. ssh-agent). Default false: AF_UNIX creation is denied. */
  allowUnixSockets?: boolean | undefined;
}

function encode(insns: Insn[]): Buffer {
  const buf = Buffer.alloc(insns.length * 8);
  for (let i = 0; i < insns.length; i++) {
    const ins = insns[i]!;
    buf.writeUInt16LE(ins.code, i * 8);
    buf.writeUInt8(ins.jt, i * 8 + 2);
    buf.writeUInt8(ins.jf, i * 8 + 3);
    buf.writeUInt32LE(ins.k >>> 0, i * 8 + 4);
  }
  return buf;
}

/** Assemble symbolic nodes into classic BPF with validated forward jumps. */
function assemble(program: ProgramNode[]): Buffer {
  const labels = new Map<string, number>();
  let pc = 0;
  for (const node of program) {
    if ("label" in node) {
      if (labels.has(node.label)) throw new Error(`duplicate seccomp label: ${node.label}`);
      labels.set(node.label, pc);
    } else {
      pc++;
    }
  }
  const insns: Insn[] = [];
  pc = 0;
  for (const node of program) {
    if ("label" in node) continue;
    const resolve = (target: number | string | undefined): number => {
      if (target === undefined) return 0;
      if (typeof target === "number") return target;
      const at = labels.get(target);
      if (at === undefined) throw new Error(`unknown seccomp label: ${target}`);
      const delta = at - (pc + 1);
      if (delta < 0) throw new Error(`seccomp jump target is not forward: ${target}`);
      return delta;
    };
    const jt = resolve(node.jt);
    const jf = resolve(node.jf);
    if (jt > 0xff || jf > 0xff) throw new Error("seccomp jump offset exceeds classic BPF range");
    insns.push({ code: node.code, jt, jf, k: node.k });
    pc++;
  }
  return encode(insns);
}

function stmt(code: number, k: number): ProgramNode {
  return { code, k };
}

function jump(code: number, k: number, jt: number | string, jf: number | string): ProgramNode {
  return { code, k, jt, jf };
}

function label(name: string): ProgramNode {
  return { label: name };
}

export function linuxSandboxSeccompFilter(arch: NodeJS.Architecture = process.arch, opts?: SeccompFilterOptions): Buffer {
  const isArm = arch === "arm64";
  const audit = isArm ? AUDIT_ARCH_AARCH64 : AUDIT_ARCH_X86_64;
  const denied = isArm ? DENIED_AARCH64 : DENIED_X86_64;
  const unix = isArm ? SECCOMP_UNIX_SOCKET_SYSCALLS.arm64 : SECCOMP_UNIX_SOCKET_SYSCALLS.x64;
  const program: ProgramNode[] = [
    // Reject foreign ABIs before interpreting syscall numbers: an i386 or
    // other compat syscall uses different numbers and could bypass the list.
    stmt(BPF_LD | BPF_W | BPF_ABS, ARCH_OFFSET),
    jump(BPF_JMP | BPF_JEQ | BPF_K, audit, "syscall-nr", "kill"),
    label("kill"),
    stmt(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
    label("syscall-nr"),
    stmt(BPF_LD | BPF_W | BPF_ABS, NR_OFFSET),
  ];
  if (!isArm) {
    // x32 encodes its ABI in the high bit of nr; allowing it would bypass
    // the deny list keyed on the native numbers.
    program.push(jump(BPF_JMP | BPF_JGE | BPF_K, X32_SYSCALL_BIT, "deny", "after-x32"));
    program.push(label("after-x32"));
  }
  if (opts?.allowUnixSockets !== true) {
    // socket(AF_UNIX, …) → deny; any other socket family → allow (AF_INET /
    // AF_INET6 are needed for the loopback proxy and ordinary network tools).
    program.push(jump(BPF_JMP | BPF_JEQ | BPF_K, unix.socket, "check-socket-family", "after-socket"));
    program.push(label("check-socket-family"));
    program.push(stmt(BPF_LD | BPF_W | BPF_ABS, ARG0_LOW_OFFSET));
    program.push(jump(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, "deny", "allow"));
    program.push(label("after-socket"));
    // socketpair's first argument is also the family; denying AF_UNIX there
    // closes the other way to create a Unix socket without touching TCP.
    program.push(jump(BPF_JMP | BPF_JEQ | BPF_K, unix.socketpair, "check-socketpair-family", "after-socketpair"));
    program.push(label("check-socketpair-family"));
    program.push(stmt(BPF_LD | BPF_W | BPF_ABS, ARG0_LOW_OFFSET));
    program.push(jump(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, "deny", "allow"));
    program.push(label("after-socketpair"));
  }
  for (const nr of denied) {
    program.push(jump(BPF_JMP | BPF_JEQ | BPF_K, nr, "deny", 0));
  }
  program.push(label("allow"));
  program.push(stmt(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
  program.push(label("deny"));
  program.push(stmt(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM));
  return assemble(program);
}

export const SECCOMP_DENIED_SYSCALLS = {
  x64: DENIED_X86_64,
  arm64: DENIED_AARCH64,
} as const;
