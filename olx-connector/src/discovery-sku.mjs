// @ts-check
import { createHash } from "node:crypto";
import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { OlxError, identifier } from "./olx.mjs";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ROWS = 250_000;

function invalid() {
  throw new OlxError("Check the OLX SKU map, account and approved SHA-256");
}

// Hash the very bytes we parse. Bound the read even if the file grows.
function snapshot(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > MAX_BYTES) invalid();
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== stat.size) invalid();
    return data.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

// No fuzzy matches. The operator approves a specific export, not an OLX field.
export function readSkuMap(config, seller, env) {
  const file = env.OLX_SKU_MAP_FILE;
  const pin = env.OLX_SKU_MAP_SHA256;
  if (!file && !pin) return null;
  try {
    if (!file || typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin))
      invalid();
    const bytes = snapshot(file);
    if (createHash("sha256").update(bytes).digest("hex") !== pin) invalid();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const lines = text.split(/\r?\n/, MAX_ROWS + 3);
    if (lines.at(-1) === "") lines.pop();
    const ids = [config.workspaceId, config.integrationId, config.accountId];
    if (
      !ids.every((id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id)) ||
      lines[0] !== ["v1", ...ids, seller].join("\t") ||
      lines.length < 2 ||
      lines.length > MAX_ROWS + 1
    )
      invalid();

    const index = new Map();
    for (let i = 1; i < lines.length; i++) {
      const row = lines[i];
      const tab = row.indexOf("\t");
      if (tab < 1 || tab > 16 || row.length > tab + 257) invalid();
      const id = identifier(row.slice(0, tab));
      const sku = row.slice(tab + 1);
      if (
        index.has(id) ||
        !sku ||
        sku !== sku.trim() ||
        sku !== sku.normalize("NFC") ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku)
      )
        invalid();
      index.set(id, sku);
    }
    return { pin, lookup: (id) => index.get(id) ?? null };
  } catch {
    // File paths, identifiers and individual SKUs must not reach CLI logs.
    return invalid();
  }
}
