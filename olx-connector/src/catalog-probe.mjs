// @ts-check
import { createCommerceApi } from "@cmssy/core/commerce";
import {
  catalogProbePort,
  readProbe,
} from "../../channel-connector/src/catalog-probe.mjs";
import { createOlxReader, identifier, OlxError } from "./olx.mjs";
import { discoveryOffer } from "./discovery-offer.mjs";
import { readSkuMap } from "./discovery-sku.mjs";

const MAX_BYTES = 16_384;

export async function readSample(stream) {
  if (stream.isTTY) throw new OlxError("Pipe the catalog sample to stdin");
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_BYTES) throw new OlxError("Catalog sample too large");
    chunks.push(Buffer.from(chunk));
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(chunks),
  );
}

export async function answerSample(
  config,
  env,
  input,
  accessToken,
  transport = fetch,
  now = Date.now,
) {
  const account = identifier(env.OLX_SELLER_ID);
  const probe = readProbe(input, config);
  for (const key of probe.keys)
    if (
      key.namespace !== "adverts" ||
      identifier(key.externalOfferId) !== key.externalOfferId
    )
      throw new OlxError("Expected OLX advert identifiers");

  const port = catalogProbePort(
    createCommerceApi({
      apiUrl: config.apiUrl,
      token: config.token,
      retry: false,
      fetch: (url, init) => transport(url, { ...init, redirect: "error" }),
    }),
  );
  let deadline = Date.parse(probe.expiresAt);
  const valid = () => {
    if (!(now() < deadline)) throw new OlxError("Catalog sample expired");
  };
  valid();
  const skuMap = readSkuMap(config, account, env);
  const offers = [];
  let grant;
  const guard = async () => {
    valid();
    if (typeof grant !== "string") await grant.assertActive();
    valid();
  };
  for (const { externalOfferId } of probe.keys) {
    valid();
    const check = await port.check(probe, { marketplace: "olx", account });
    if (check.mismatch) return { status: "MISMATCH" };
    deadline = Math.min(deadline, check.deadline);
    valid();
    if (check.answered) return { status: "ALREADY_MATCHED" };
    grant ??= await accessToken(valid);
    await guard();
    const reader = createOlxReader({
      token: typeof grant === "string" ? grant : grant.token,
      sellerId: account,
      transport,
    });
    const row = (
      await reader.request(
        "GET",
        "adverts/" + externalOfferId,
        undefined,
        guard,
      )
    )?.data;
    await guard();
    if (identifier(row?.id) !== externalOfferId || row.status !== "active")
      throw new OlxError(
        "OLX advert changed or unavailable. Verify the catalog.",
      );
    const offer = discoveryOffer(row, new Date(now()).toISOString());
    if (skuMap) offer.sku = skuMap.lookup(externalOfferId);
    offers.push(offer);
  }
  await guard();
  const matched = await port.answer(probe, offers);
  return { status: matched ? "MATCHED" : "MISMATCH" };
}
