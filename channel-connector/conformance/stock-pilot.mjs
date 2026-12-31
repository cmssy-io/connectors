import { digest } from "../src/config.mjs";

// A pure replay of one generated journal from a fixed opening count.
// Never use a previous replay's closing balance as its opening balance.
const productKey = (row) => digest([row.sku, row.variantId]);
const offerKey = (row) => digest([row.marketplace, row.account, row.externalOfferId]);
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const id = (v) => typeof v === "string" && v.length > 0 && v === v.trim();
function requireFact(valid, code) {
  if (!valid) throw new Error(code);
}

function opening(products) {
  const pools = new Map();
  const items = new Map();
  for (const { sku, variantId, available, offers } of products) {
    const key = productKey({ sku, variantId });
    requireFact(id(sku) && id(variantId) && count(available) && !items.has(key), "PRODUCT");
    const item = { sku, variantId, available, sold: 0, restocked: 0, pools: [] };
    items.set(key, item);
    let remaining = available;
    for (const { marketplace, account, externalOfferId, units } of offers) {
      const offer = { marketplace, account, externalOfferId };
      const ref = offerKey(offer);
      requireFact(Object.values(offer).every(id) && !pools.has(ref), "OFFER_MAPPING");
      requireFact(count(units) && units <= remaining, "POOL_OVERLAP");
      remaining -= units;
      const pool = { offer, units };
      item.pools.push(pool);
      pools.set(ref, { item, pool });
    }
  }
  requireFact(items.size > 0, "EMPTY_CATALOG");
  return { items, pools };
}

function replay({ workspaceId, through, events }, pools) {
  const positions = new Map();
  const seen = new Map();
  const remaining = new Map();
  for (const event of events) {
    const { position, kind, saleId, lineId, quantity } = event;
    requireFact(event.workspaceId === workspaceId && pools.has(offerKey(event)), "SCOPE");
    requireFact(count(position) && position > 0 && position <= through, "POSITION");
    requireFact(id(saleId) && id(lineId) && count(quantity) && quantity > 0, "MOVEMENT");
    requireFact(["SALE", "RESTOCK", "REFUND"].includes(kind), "KIND");
    const seller = [event.marketplace, event.account];
    const sale = digest([...seller, saleId, lineId]);
    if (kind !== "SALE") requireFact(id(event.receiptId), "RECEIPT");
    // A receipt ID names one document line per seller and kind.
    // It stays bound to the sale line that first carried it.
    const key = digest(kind === "SALE" ? [kind, sale] : [kind, ...seller, event.receiptId]);
    const effect = digest([offerKey(event), quantity]);
    const known = seen.get(key);
    requireFact(!positions.has(position) || positions.get(position).key === key, "POSITION_CONFLICT");
    requireFact(!known || known.sale === sale, "RECEIPT_REBOUND");
    requireFact(!known || known.effect === effect, "MOVEMENT_CONFLICT");
    positions.set(position, { key, sale, event });
    seen.set(key, { sale, effect });
  }
  requireFact(positions.size === through, "GAP");
  for (let i = 1; i <= through; i++) {
    const { key, sale, event } = positions.get(i);
    if (!seen.delete(key)) continue;
    const { item, pool } = pools.get(offerKey(event));
    const { quantity } = event;
    if (event.kind === "SALE") {
      requireFact(quantity <= pool.units, "POOL_EXHAUSTED");
      pool.units -= quantity;
      item.sold += quantity;
      remaining.set(sale, { pool, returnable: quantity, refundable: quantity });
    } else {
      const sold = remaining.get(sale);
      requireFact(sold?.pool === pool, "UNMATCHED_RECEIPT");
      // Money and goods are counted apart. Only a physical return adds stock.
      if (event.kind === "REFUND") {
        requireFact(quantity <= sold.refundable, "EXCESS_REFUND");
        sold.refundable -= quantity;
      } else {
        requireFact(quantity <= sold.returnable, "EXCESS_RETURN");
        sold.returnable -= quantity;
        item.restocked += quantity;
      }
    }
  }
}

function readAll(scan, expected, key, workspaceId, through) {
  requireFact(scan?.workspaceId === workspaceId && scan.through === through, "CUTOFF");
  const quantities = new Map();
  for (const row of scan.rows) {
    const ref = key(row);
    requireFact(expected.has(ref) && !quantities.has(ref) && count(row.quantity), "SCAN_ROW");
    quantities.set(ref, row.quantity);
  }
  requireFact(quantities.size === expected.size, "INCOMPLETE");
  return quantities;
}

export function reconcileStock(input) {
  const { workspaceId, candidate, through, products, first, second, physical } = input;
  requireFact(id(workspaceId) && id(candidate.marketplace) && id(candidate.account) && count(through), "SCOPE");
  const { items, pools } = opening(products);
  replay(input, pools);
  const initial = readAll(first, pools, offerKey, workspaceId, through);
  const confirmed = readAll(second, pools, offerKey, workspaceId, through);
  const counted = readAll(physical, items, productKey, workspaceId, through);
  for (const [key, quantity] of initial) requireFact(confirmed.get(key) === quantity, "DRIFT");

  return Array.from(items, ([key, item]) => {
    const { sku, variantId, available, sold, restocked } = item;
    const balance = available - sold + restocked;
    const observed = counted.get(key);
    const offers = item.pools.map(({ offer, units }) => {
      const listed = confirmed.get(offerKey(offer));
      const ceiling = balance === observed ? Math.min(units, listed) : 0;
      return { ...offer, listed, ceiling };
    });
    const matches = offers.filter((o) =>
      o.marketplace === candidate.marketplace && o.account === candidate.account);
    let coverage = "MISSING";
    if (matches.length > 1) coverage = "AMBIGUOUS";
    if (matches.length === 1) coverage = matches[0].listed === observed ? "MATCH" : "DIFFERENT";
    const poolConflict = balance !== observed || offers.some((o) => o.listed > o.ceiling);
    // A lower observation never frees units for transfer to another pool.
    const reserve = balance - item.pools.reduce((sum, pool) => sum + pool.units, 0);
    return { sku, variantId, sold, restocked, balance, observed, coverage, poolConflict, reserve, offers };
  });
}

export function stockWorld() {
  const workspaceId = "workspace-1";
  const candidate = { marketplace: "demo-market", account: "seller-1" };
  const shop = { marketplace: "store", account: "seller-1" };
  const offer = (source, externalOfferId, units) => ({ ...source, externalOfferId, units });
  const a = offer(candidate, "101", 4);
  const b = offer(candidate, "102", 2);
  const c = offer(shop, "101", 2);
  const d = offer(candidate, "103", 1);
  const e = offer(shop, "103", 0);
  const f = offer(candidate, "104", 2);
  const g = offer(shop, "104", 1);
  const products = [
    { sku: "CASE", variantId: "black", available: 8, offers: [a, b, c] },
    { sku: "CASE", variantId: "white", available: 1, offers: [d, e] },
    { sku: "CASE", variantId: "red", available: 3, offers: [f, g] },
  ];
  const sale = (position, { marketplace, account, externalOfferId }, saleId, quantity) =>
    ({ workspaceId, position, marketplace, account, externalOfferId, saleId, lineId: "1", quantity, kind: "SALE" });
  const storeSale = sale(1, c, "100", 2);
  const marketSale = sale(2, a, "100", 1);
  const refund = { ...storeSale, position: 3, kind: "REFUND", quantity: 1, receiptId: "refund-1" };
  const back = { ...storeSale, position: 4, kind: "RESTOCK", quantity: 1, receiptId: "return-1" };
  const missed = sale(5, f, "101", 2);
  const through = 5;
  const snapshot = (rows) => ({ workspaceId, through, rows });
  const row = ({ marketplace, account, externalOfferId }, quantity) =>
    ({ marketplace, account, externalOfferId, quantity });
  const first = snapshot([row(a, 3), row(b, 2), row(c, 0), row(d, 1), row(e, 0), row(f, 0), row(g, 1)]);
  const second = structuredClone(first);
  second.rows.reverse();
  const physical = snapshot([
    { sku: "CASE", variantId: "black", quantity: 6 },
    { sku: "CASE", variantId: "white", quantity: 1 },
    { sku: "CASE", variantId: "red", quantity: 1 },
  ]);
  const live = [back, storeSale, refund, marketSale];
  const rescan = [storeSale, marketSale, refund, back, missed];
  return { workspaceId, candidate, through, products, first, second, physical, live, rescan };
}
