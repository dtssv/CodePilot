/**
 * Pack a desktop app directory into app.asar from bytes this Node process read.
 *
 * Transparent-encryption drivers report the ciphertext length from stat() and
 * sometimes hand ciphertext to native packers, while a trusted read returns the
 * plaintext. @electron/asar records stat.size and then writes the bytes it read,
 * so the archive offsets walk off the end of the file. Electron then loads
 * empty or encrypted payloads. This packer uses the length of the bytes it
 * actually read, refuses ciphertext, and checks the archive by reading it back.
 */

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const desktopRequire = createRequire(join(REPO_ROOT, "apps", "desktop", "package.json"));
const builderRequire = createRequire(desktopRequire.resolve("electron-builder/package.json"));
const libRequire = createRequire(builderRequire.resolve("app-builder-lib/package.json"));
const asar = libRequire("@electron/asar");

const NATIVE_EXT = new Set([".node", ".dll", ".exe", ".so", ".dylib"]);
const TEXT_EXT = new Set([".js", ".cjs", ".mjs", ".json", ".html", ".css", ".svg", ".txt", ".md"]);

function extension(name) {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function shouldUnpack(rel) {
  const normalized = rel.split(sep).join("/");
  if (normalized === "dist/preload.cjs") return true;
  return NATIVE_EXT.has(extension(normalized));
}

/** Fail the pack when a read still looks like ciphertext or is not the text the runtime will parse. */
export function assertPlainPayload(rel, buf) {
  const head = buf.subarray(0, Math.min(buf.length, 32)).toString("latin1");
  if (head.startsWith("%TSD-Header")) {
    throw new Error(`${rel} is still encrypted after read`);
  }
  const ext = extension(rel);
  if (TEXT_EXT.has(ext) && buf.subarray(0, Math.min(buf.length, 1024)).includes(0)) {
    throw new Error(`${rel} contains NUL bytes and is not usable text`);
  }
  if (rel.split(sep).join("/").endsWith("package.json")) {
    JSON.parse(buf.toString("utf8"));
  }
}

function collect(appDir) {
  const entries = [];
  const stack = new Set();
  const walk = (dir, relBase) => {
    const real = realpathSync(dir);
    if (stack.has(real)) return;
    stack.add(real);
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      const rel = relBase ? join(relBase, name) : name;
      if (st.isSymbolicLink()) {
        throw new Error(`${rel} is still a link; Node cannot resolve packages through asar links`);
      }
      if (st.isDirectory()) {
        entries.push({ rel, type: "directory", mode: st.mode });
        walk(full, rel);
        continue;
      }
      if (!st.isFile()) continue;
      if (extension(name) === ".map") continue;
      entries.push(readEntry(full, rel, st.mode));
    }
    stack.delete(real);
  };
  walk(appDir, "");
  return entries;
}

function readEntry(full, rel, mode) {
  const buf = readFileSync(full);
  assertPlainPayload(rel, buf);
  return { rel, type: "file", mode, buf, unpacked: shouldUnpack(rel) };
}

/**
 * Write app.asar and app.asar.unpacked from an application directory.
 * @param {string} appDir
 * @param {string} asarPath
 */
export async function packPlainAsar(appDir, asarPath) {
  const entries = collect(appDir);
  const files = entries.filter((entry) => entry.type === "file");
  if (!files.some((entry) => entry.rel.split(sep).join("/") === "package.json")) {
    throw new Error(`package.json missing under ${appDir}`);
  }
  const streams = [];
  for (const entry of entries) {
    const archivePath = entry.rel.split(sep).join("/");
    if (entry.type === "directory") {
      streams.push({ path: archivePath, type: "directory", unpacked: false });
      continue;
    }
    const buf = entry.buf;
    streams.push({
      path: archivePath,
      type: "file",
      unpacked: entry.unpacked,
      stat: { size: buf.length, mode: entry.mode },
      streamGenerator: () => Readable.from(buf),
    });
  }
  rmSync(asarPath, { force: true });
  rmSync(`${asarPath}.unpacked`, { recursive: true, force: true });
  mkdirSync(dirname(asarPath), { recursive: true });
  await asar.createPackageFromStreams(asarPath, streams);
  // The asar writer resolves before the last file is flushed. Reading then
  // sees a truncated archive, and exiting can drop the tail entirely.
  const header = asar.getRawHeader(asarPath);
  const packedBytes = files
    .filter((entry) => !entry.unpacked)
    .reduce((sum, entry) => sum + entry.buf.length, 0);
  const expectedSize = 8 + header.headerSize + packedBytes;
  const deadline = Date.now() + 30_000;
  while ((!existsSync(asarPath) || statSync(asarPath).size !== expectedSize) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!existsSync(asarPath) || statSync(asarPath).size !== expectedSize) {
    throw new Error(`${asarPath} flushed ${existsSync(asarPath) ? statSync(asarPath).size : 0} of ${expectedSize} bytes`);
  }

  for (const entry of files) {
    const archivePath = entry.rel.split(sep).join("/");
    const extracted = entry.unpacked
      ? readFileSync(join(`${asarPath}.unpacked`, entry.rel))
      : asar.extractFile(asarPath, normalize(entry.rel));
    if (!extracted.equals(entry.buf)) {
      throw new Error(`${archivePath} changed while packing (${extracted.length} != ${entry.buf.length})`);
    }
  }
  return { files: files.length, bytes: statSync(asarPath).size };
}

/**
 * electron-builder drops directory links, and Node's ESM resolver does not
 * follow links stored inside an asar. Every package version in this tree is
 * unique, so one real copy at the application node_modules root is enough:
 * Node walks up from the importer and finds it there.
 */
export function restoreDroppedLinks(deployRoot, appRoot) {
  const modules = join(deployRoot, "node_modules");
  const destRoot = join(appRoot, "node_modules");
  mkdirSync(destRoot, { recursive: true });
  const seen = new Set();
  const visitedDirs = new Set();
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    let realDir;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);
    for (const name of readdirSync(realDir)) {
      if (name === ".bin" || name === ".vite") continue;
      const src = join(realDir, name);
      let real;
      try {
        real = realpathSync(src);
      } catch {
        continue;
      }
      if (!lstatSync(real).isDirectory()) continue;
      if (name.startsWith("@")) {
        visit(real);
        continue;
      }
      const pkgFile = join(real, "package.json");
      if (!existsSync(pkgFile)) continue;
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
      const pkgName = typeof pkg.name === "string" ? pkg.name : name;
      if (!seen.has(pkgName)) {
        seen.add(pkgName);
        const dest = join(destRoot, ...pkgName.split("/"));
        if (!existsSync(join(dest, "package.json"))) copyPackageBody(real, dest);
      }
      // pnpm keeps a package's dependencies beside it, not inside the package.
      visit(join(real, "node_modules"));
      visit(dirname(real));
      hoistDeclared(pkg, seen, destRoot);
    }
  };
  visit(modules);
  dropBrokenPackages(destRoot);
}

function hoistDeclared(pkg, seen, destRoot) {
  const names = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ];
  for (const name of names) {
    if (seen.has(name)) continue;
    const real = findInstalledPackage(name);
    if (!real) continue;
    seen.add(name);
    const dest = join(destRoot, ...name.split("/"));
    if (!existsSync(join(dest, "package.json"))) copyPackageBody(real, dest);
    const nested = JSON.parse(readFileSync(join(real, "package.json"), "utf8"));
    hoistDeclared(nested, seen, destRoot);
  }
}

function findInstalledPackage(name) {
  const store = join(REPO_ROOT, "node_modules", ".pnpm");
  if (!existsSync(store)) return null;
  const prefix = `${name.replace("/", "+")}@`;
  for (const dir of readdirSync(store)) {
    if (!dir.startsWith(prefix)) continue;
    const candidate = join(store, dir, "node_modules", ...name.split("/"));
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  return null;
}

function copyPackageBody(from, to) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name === "node_modules" || name === "src" || name === "test" || name === "coverage" || name.endsWith(".map")) {
      continue;
    }
    const src = join(from, name);
    const dest = join(to, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) copyPackageBody(realpathSync(src), dest);
    else if (st.isDirectory()) copyPackageBody(src, dest);
    else if (!existsSync(dest)) copyFileSync(src, dest);
  }
}

/** An incomplete package directory stops Node from walking up to the hoisted copy. */
function dropBrokenPackages(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === ".bin") continue;
    const full = join(dir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      rmSync(full, { recursive: true, force: true });
      continue;
    }
    if (!st.isDirectory()) continue;
    if (name.startsWith("@")) {
      dropBrokenPackages(full);
      continue;
    }
    const pkgFile = join(full, "package.json");
    if (!existsSync(pkgFile)) {
      rmSync(full, { recursive: true, force: true });
      continue;
    }
    dropBrokenPackages(join(full, "node_modules"));
  }
}

function headerHash(asarPath) {
  const { headerString } = asar.getRawHeader(asarPath);
  return createHash("sha256").update(headerString).digest("hex");
}

/** Point the Windows executable at the asar header this pack just wrote. */
export function writeWindowsAsarIntegrity(executablePath, asarPath) {
  const resedit = libRequire("resedit");
  const executable = resedit.NtExecutable.from(readFileSync(executablePath));
  const resource = resedit.NtExecutableResource.from(executable);
  const versionInfo = resedit.Resource.VersionInfo.fromEntries(resource.entries);
  if (versionInfo.length !== 1) {
    throw new Error(`Failed to parse version info in ${executablePath}`);
  }
  const languages = versionInfo[0].getAllLanguagesForStringValues();
  if (languages.length !== 1) {
    throw new Error(`Failed to locate languages in ${executablePath}`);
  }
  resource.entries = resource.entries.filter(
    (entry) => !(String(entry.type) === "INTEGRITY" && String(entry.id) === "ELECTRONASAR"),
  );
  const integrityList = [
    {
      file: "resources\\app.asar",
      alg: "SHA256",
      value: headerHash(asarPath),
    },
  ];
  resource.entries.push({
    type: "INTEGRITY",
    id: "ELECTRONASAR",
    bin: Buffer.from(JSON.stringify(integrityList)),
    lang: languages[0].lang,
    codepage: languages[0].codepage,
  });
  resource.outputResource(executable);
  writeFileSync(executablePath, Buffer.from(executable.generate()));
}

/**
 * Replace a builder output with an asar packed from plaintext reads.
 * `resources/app` is the directory electron-builder writes when asar is off.
 */
function writeMacAsarIntegrity(resourcesPath, asarPath) {
  const plist = join(resourcesPath, "..", "Info.plist");
  let xml = readFileSync(plist, "utf8");
  const hash = headerHash(asarPath);
  const block =
    "<key>ElectronAsarIntegrity</key>\n" +
    "\t<dict>\n" +
    "\t\t<key>Resources/app.asar</key>\n" +
    "\t\t<dict>\n" +
    "\t\t\t<key>algorithm</key>\n" +
    "\t\t\t<string>SHA256</string>\n" +
    "\t\t\t<key>hash</key>\n" +
    `\t\t\t<string>${hash}</string>\n` +
    "\t\t</dict>\n" +
    "\t</dict>";
  if (xml.includes("<key>ElectronAsarIntegrity</key>")) {
    xml = xml.replace(
      /<key>ElectronAsarIntegrity<\/key>\s*<dict>[\s\S]*?<\/dict>\s*<\/dict>/,
      block,
    );
  } else {
    xml = xml.replace("</dict>\n</plist>", `${block}\n</dict>\n</plist>`);
  }
  writeFileSync(plist, xml);
}

export async function sealPackedApp(resourcesPath, executablePath, platform = process.platform) {
  const appDir = join(resourcesPath, "app");
  const asarPath = join(resourcesPath, "app.asar");
  if (!existsSync(appDir)) {
    throw new Error(`expected unpacked app directory at ${appDir}`);
  }
  const packed = await packPlainAsar(appDir, asarPath);
  rmSync(appDir, { recursive: true, force: true });
  if (platform === "win32" && executablePath) {
    writeWindowsAsarIntegrity(executablePath, asarPath);
  } else if (platform === "darwin") {
    writeMacAsarIntegrity(resourcesPath, asarPath);
  }
  return packed;
}
