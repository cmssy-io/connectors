// @ts-check
import { fixture, listing, money, since } from "./fixture.mjs";
const w = fixture();
try {
  const id = await w.publish();
  const offer = w.rows.get("500");
  const initial = offer.quantity;
  w.operator.edit(id, { price: money(3199) });
  await w.command(id, "UPDATE_PRICE");
  w.buy();
  const orders = await w.worker.orders(since);
  const source = await w.worker.connector.observeStock({
    listingId: id,
    externalOfferId: "500",
  });
  w.operator.setOnHand(listing.sku, 0);
  await w.command(id, "UPDATE_STOCK");
  const zero = offer.quantity;
  await w.worker.connector.observeStock({
    listingId: id,
    externalOfferId: "500",
  });
  w.operator.setOnHand(listing.sku, 4);
  w.flags.increase = true;
  await w.command(id, "UPDATE_STOCK");
  if (
    orders.processed !== 1 ||
    initial !== 5 ||
    offer.price.value !== 31.99 ||
    source.quantity !== 3 ||
    zero !== 0 ||
    offer.quantity !== 4
  )
    throw new Error("OLX lifecycle check failed");
  console.log({
    mode: "offline",
    pricePLN: offer.price.value,
    orders: orders.processed,
    stock: [initial, source.quantity, zero, offer.quantity],
  });
} finally {
  w.close();
}
