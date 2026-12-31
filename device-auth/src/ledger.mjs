import { DatabaseSync } from "node:sqlite";
import { secureFile } from "../../credentials/index.mjs";

const APPLICATION_ID = 0x434d5344;
const SCHEMA_VERSION = 1;
const SCHEMA = `
CREATE TABLE installations (
  k TEXT PRIMARY KEY NOT NULL,
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  action TEXT NOT NULL CHECK (action IN ('BEGIN', 'DISCONNECT')),
  account_id TEXT NOT NULL,
  seller_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  session TEXT NOT NULL CHECK (length(session) = 64),
  expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
PRAGMA application_id = ${APPLICATION_ID};
PRAGMA user_version = ${SCHEMA_VERSION};
`;

// The last BEGIN or DISCONNECT per installation. Holds no token, device code or session id, only a digest of the session.
// node:sqlite is synchronous, so a read followed by a swap in the same tick is atomic within the single process.
export function openLedger({ filename }) {
  let db = new DatabaseSync(secureFile(filename));
  try {
    // A claimed epoch must survive a crash or power loss.
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON");
    const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
    if (pragma("application_id") !== APPLICATION_ID || pragma("user_version") !== SCHEMA_VERSION) {
      if (db.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n || pragma("application_id") || pragma("user_version"))
        throw new Error("the file is not a device authorization ledger");
      db.exec(SCHEMA);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const read = db.prepare("SELECT epoch, action, account_id AS accountId, seller_id AS sellerId, client_id AS clientId, session, expires_at AS expiresAt FROM installations WHERE k = ?");
  const insert = db.prepare("INSERT INTO installations (k, epoch, action, account_id, seller_id, client_id, session, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (k) DO NOTHING");
  const update = db.prepare("UPDATE installations SET epoch = ?, action = ?, account_id = ?, seller_id = ?, client_id = ?, session = ?, expires_at = ? WHERE k = ? AND epoch = ? AND epoch < ?");

  return {
    get(k) {
      const row = read.get(k);
      return row ? { ...row } : null;
    },
    // Moves the installation forward only from the epoch that was read (0: none yet). Returns whether it did.
    advance(k, expectedEpoch, { epoch, action, accountId, sellerId, clientId, session, expiresAt }) {
      const fields = [action, accountId, sellerId, clientId, session, expiresAt];
      const { changes } = expectedEpoch === 0 ? insert.run(k, epoch, ...fields) : update.run(epoch, ...fields, k, expectedEpoch, epoch);
      return changes === 1;
    },
    close() {
      if (!db) return;
      db.close();
      db = null;
    },
  };
}
