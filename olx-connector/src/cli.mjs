// @ts-check
import { run } from "./runtime.mjs";
import { OlxError } from "./olx.mjs";
import { OAuthError } from "./oauth.mjs";
import { ConfigError } from "../../channel-connector/src/index.mjs";

function failure(error) {
  if (
    error instanceof OlxError ||
    error instanceof ConfigError ||
    error instanceof OAuthError
  )
    return error.message;
  if (error?.name === "CredentialError") {
    switch (error.code) {
      case "NOT_CONNECTED":
      case "REAUTH_REQUIRED":
        return "Run OLX login again";
      case "REFRESH_NOT_SENT":
        return "OLX endpoint unreachable. Check connectivity and retry later.";
      case "REFRESH_UNRESOLVED":
        return "OLX refresh pending. If the owner has stopped, run login again.";
      case "VERIFY_FAILED":
        return "Cannot verify the OLX seller";
      case "SUPERSEDED":
        return "OLX session changed during this operation";
      default:
        return "Check the OLX credential store and encryption key";
    }
  }
  return "OLX or Cmssy check failed. Verify the integration, permissions and account assignment.";
}

try {
  const result = await run(process.env, process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
  if (process.argv[2] === "probe" && result.status === "MISMATCH")
    process.exitCode = 1;
} catch (error) {
  console.error(failure(error));
  process.exitCode = 1;
}
