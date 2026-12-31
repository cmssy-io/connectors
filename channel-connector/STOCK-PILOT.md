# Does one marketplace show all available stock?

[Polski](./STOCK-PILOT.pl.md)

From `channel-connector`, run `npm run stock:pilot` on Node 22.12+.
The rehearsal uses generated data only. It reads no account, token or file
and has no marketplace writer. Nothing here authorizes a cutover.

## Evidence required

1. Choose one workspace and an independently counted opening balance per
   SKU and variant. In this example every counted unit is sellable. In a
   warehouse, reconcile reservations, damage and other holds separately.
   Sky-Shop is an intermediary to retire. Allegro is a candidate source.
2. Pin each offer to a product using the seller, marketplace and offer ID.
   The offer ID alone never identifies the SKU. Give each offer a separate
   starting pool. The pools together cannot exceed the opening balance.
3. Replay the complete movement journal from that opening through the agreed
   cutoff. Positions are assigned by the synthetic journal, not by delivery
   order. After a gap, fetch the full range including missed movements.
   A replay of the same sale line or physical return has one effect. A
   receipt ID is unique per seller and receipt kind and names one sale line.
   Reusing it for another sale stops the simulation. Returns and refunds
   are capped separately at the sold quantity of the line. A payment
   refund releases no units. A verified restock enters the unassigned
   reserve. It never raises an offer automatically.
4. Compare two complete offer reads for the same cutoff with an independent
   closing count. A change between reads requires a fresh comparison after
   reconciling intervening events. A snapshot is an observation, never a
   second debit. The acceptable unexplained difference is zero units.
5. The report shows a ceiling for each existing pool. It never moves units
   between pools. If the count differs or an offer exceeds its pool, stop
   and resolve the discrepancy. A ceiling of zero cannot close a live offer.
   Missing or inconsistent evidence stops the simulation.

A single candidate offer can match the count, differ or be missing.
Multiple offers for the same variant require review even when the quantities
coincide. A match at one cutoff proves neither atomic reservations nor
continued coverage. Without reservation evidence, keep pools separate and
place the last unit in at most one pool. See [withdrawal evidence](./WITHDRAWAL.md).

## Before a live read

Obtain explicit separate permission for a read-only pilot and the agreed
data scope. Verify seller identity, mappings, independent counts and
complete movement history including other channels. Define how to prove
the cutoff for each source and detect gaps or old writes. If a provider
cannot prove completeness, keep the source unverified. Repeat after sales,
partial returns and an outage. Writes and switching sources need separate
approval.

## Reading the result

- Black cases have two candidate offers. Three units sold, one returned
  to stock. The ledger closes at six, including one in reserve.
  `AMBIGUOUS` means the operator must establish which offer reflects stock.
- The white variant shows `MATCH`. Only one offer can use the last unit.
- The red variant shows `DIFFERENT`. The outage hid a sale of two units.
  A full replay leaves one unit in the store and zero on the marketplace.
- `MISSING` means there is no candidate offer for that variant.
  `poolConflict` separately flags discrepancies between the count, the ledger
  and pool limits. A low observation alone never frees stock for transfer.
  `reserve` counts unassigned ledger units, never permission to sell them.

The synthetic journal fits in memory. This example does not test the size
of a real catalog, persistence across deployments or provider API guarantees.
