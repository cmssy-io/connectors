import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { PATTERNS, fail, keysOf } from "./contract.mjs";

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_BYTES = 4096;

// Messages name the file, never its content.
const unsafe = (name, problem) => fail("SECRET_UNSAFE", `secret ${name} ${problem}`);

function mounted(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory)) fail("INVALID", "directory must be an absolute path");
  try {
    return realpathSync(directory);
  } catch {
    fail("SECRET_UNSAFE", "the secret directory does not exist");
  }
}

// Links are followed only while they stay inside the mount (a Kubernetes secret volume links through ..data).
// Checks run on the opened descriptor, so the file cannot be swapped between the check and the read.
function readFile(root, name) {
  let fd;
  try {
    const file = realpathSync(join(root, name));
    if (!file.startsWith(root + sep)) unsafe(name, "resolves outside its directory");
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.name === "CredentialError") throw error;
    unsafe(name, "cannot be opened");
  }
  try {
    const stat = fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || stat.nlink !== 1) unsafe(name, "must be a regular file with a single link");
    if (uid !== undefined && ((stat.uid !== uid && stat.uid !== 0) || stat.mode & 0o027)) unsafe(name, "must belong to the service or root and be closed to other users");
    if (stat.size < 1 || stat.size > MAX_BYTES) unsafe(name, "is empty or too large");
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, stat.size, 0) !== stat.size) unsafe(name, "changed while it was read");
    const value = bytes.toString("utf8").replace(/\r?\n$/, "");
    if (!value) unsafe(name, "is empty or too large");
    return value;
  } finally {
    closeSync(fd);
  }
}

export function readSecret({ directory, name }) {
  if (typeof name !== "string" || !NAME.test(name)) fail("INVALID", "name must be a plain file name");
  return readFile(mounted(directory), name);
}

// One file per key version, named by key id. Returns the plain object createVault takes as keys.
export function readKeys({ directory }) {
  const root = mounted(directory);
  const names = readdirSync(root).filter((name) => !name.startsWith(".")).sort();
  if (!names.length) fail("SECRET_UNSAFE", "the key directory holds no key");
  const keys = Object.fromEntries(names.map((name) => [name, PATTERNS.keyId.test(name) ? readFile(root, name) : unsafe("file", "in the key directory is not named by a key id")]));
  try {
    keysOf(keys);
    return keys;
  } catch {
    fail("SECRET_UNSAFE", "invalid key material in key directory");
  }
}
