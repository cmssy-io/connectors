// @ts-check
import { run } from "./runtime.mjs";
import { OlxError } from "./olx.mjs";
import { OAuthError } from "./oauth.mjs";
import { ConfigError } from "../../channel-connector/src/index.mjs";
try {
  console.log(JSON.stringify(await run(process.env, process.argv[2]), null, 2));
} catch (error) {
  console.error(
    error instanceof OlxError ||
      error instanceof ConfigError ||
      error instanceof OAuthError
      ? error.message
      : "OLX or Cmssy check failed. Verify the integration, permissions and account assignment.",
  );
  process.exitCode = 1;
}
