import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
export function createStore(root) {
  const dir = fileURLToPath(root);
  const file = (k) => join(dir, encodeURIComponent(k) + ".json");
  return {
    keys(prefix) {
      return fs
        .readdirSync(dir)
        .filter(
          (name) =>
            name.startsWith(encodeURIComponent(prefix)) &&
            name.endsWith(".json"),
        )
        .map((name) => decodeURIComponent(name.slice(0, -5)));
    },
    get(k) {
      if (fs.existsSync(file(k)))
        return JSON.parse(fs.readFileSync(file(k), "utf8"));
    },
    set(k, v) {
      const tmp = file(randomUUID());
      fs.writeFileSync(tmp, JSON.stringify(v), { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, file(k));
    },
  };
}

// Keep credentials outside the sales journal and progress snapshots.
export async function openSeller(root, env) {
  const { createVault, openSqliteCredentials } = await import(
    "../../credentials/index.mjs"
  );
  const encoded = env.ALLEGRO_VAULT_KEY;
  const key = Buffer.from(encoded ?? "", "base64url");
  if (key.length !== 32 || key.toString("base64url") !== encoded)
    throw Error("Set ALLEGRO_VAULT_KEY to a private 32-byte base64url key");
  const filename = join(fileURLToPath(root), "grants.sqlite");
  const store = await openSqliteCredentials({ filename });
  try {
    const vault = createVault({
      store,
      keys: { local: encoded },
      activeKeyId: "local",
    });
    return { vault, close: () => store.close() };
  } catch (error) {
    await store.close();
    throw error;
  }
}
