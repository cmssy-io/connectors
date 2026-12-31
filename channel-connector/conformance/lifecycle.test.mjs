import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineLifecycleConformance } from "./lifecycle.mjs";

// LIFECYCLE_ADAPTER=./my-lifecycle.mjs runs the same fixtures against another createLifecycle.
const custom = process.env.LIFECYCLE_ADAPTER;
const { createLifecycle } = await import(custom ? pathToFileURL(resolve(custom)).href : "../src/lifecycle.mjs");

defineLifecycleConformance({ createLifecycle });
