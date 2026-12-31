import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineWithdrawalConformance } from "./withdrawal.mjs";

// Point WITHDRAWAL_VERIFIER at another implementation of the same contract.
const custom = process.env.WITHDRAWAL_VERIFIER;
defineWithdrawalConformance(
  await import(custom ? pathToFileURL(resolve(custom)).href : "../src/withdrawal-evidence.mjs"),
);
