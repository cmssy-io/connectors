import { setTimeout as delay } from "node:timers/promises";
import { required } from "./sale.js";

const oauth = "https://allegro.pl.allegrosandbox.pl/auth/oauth/";
const sandbox = "https://api.allegro.pl.allegrosandbox.pl";
const media = "application/vnd.allegro.public.v1+json";
const hosted = "https://api.cmssy.io/graphql";

async function request(url, options, redirect = "error") {
  const res = await fetch(url, {
    ...options,
    redirect,
    signal: AbortSignal.timeout(25000),
  });
  const data = await res.json().catch(() => null);
  return { res, data };
}

function deviceFlow(env) {
  const id = required(env.ALLEGRO_CLIENT_ID, "Set ALLEGRO_CLIENT_ID");
  const secret = required(
    env.ALLEGRO_CLIENT_SECRET,
    "Set ALLEGRO_CLIENT_SECRET",
  );
  const authorization =
    "Basic " + Buffer.from(id + ":" + secret).toString("base64");

  async function grant(path, args) {
    const { res, data } = await request(oauth + path, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(args),
    });
    if (res.status === 400 && data?.error === "invalid_grant")
      throw Object.assign(Error("Allegro authorization expired"), {
        code: "REVOKED",
      });
    if (
      !res.ok &&
      !["authorization_pending", "slow_down"].includes(data?.error)
    )
      throw Error("OAuth failed (HTTP " + res.status + ")");
    return required(data, "No OAuth response");
  }
  function tokens(data) {
    required(
      typeof data.access_token === "string" &&
        data.access_token &&
        typeof data.refresh_token === "string" &&
        data.refresh_token &&
        Number.isSafeInteger(data.expires_in) &&
        data.expires_in > 0,
      "Invalid OAuth response",
    );
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + 1000 * data.expires_in,
    };
  }
  async function login(show) {
    required(
      typeof show === "function",
      "Use an interactive terminal for device login",
    );
    const code = await grant("device?client_id=" + encodeURIComponent(id), {});
    required(
      code.device_code && code.verification_uri_complete && code.expires_in,
      "Invalid device response",
    );
    required(
      URL.canParse(code.verification_uri_complete) &&
        new URL(code.verification_uri_complete).origin ===
          new URL(oauth).origin &&
        !new URL(code.verification_uri_complete).username &&
        !new URL(code.verification_uri_complete).password,
      "Invalid verification host",
    );
    show(code.verification_uri_complete);
    const expires = Date.now() + 1000 * code.expires_in;
    let seconds = Math.max(1, Number(code.interval || 5));
    while (Date.now() < expires) {
      await delay(seconds * 1000);
      const data = await grant("token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: code.device_code,
      });
      if (data.error === "slow_down") seconds += 5;
      if (!data.error) {
        return tokens(data);
      }
    }
    throw Error("Device login expired");
  }
  return {
    login,
    async refresh(refreshToken) {
      try {
        return tokens(
          await grant("token", {
            grant_type: "refresh_token",
            refresh_token: refreshToken,
          }),
        );
      } catch (error) {
        // Only a failure to establish the connection proves the grant wasn't spent.
        if (
          error instanceof TypeError &&
          ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(error.cause?.code)
        )
          throw Object.assign(Error("Allegro endpoint unreachable"), {
            code: "NOT_SENT",
          });
        throw error;
      }
    },
  };
}

async function identify(accessToken) {
  const { res, data } = await request(sandbox + "/me", {
    headers: { authorization: "Bearer " + accessToken, accept: media },
  });
  required(
    res.ok && typeof data?.id === "string" && /^\d+$/.test(data.id),
    "Cannot verify Allegro seller",
  );
  return data.id;
}

// First-time setup. Never persist an unbound grant or return its credentials.
export async function discoverSeller(env, show) {
  const tokens = await deviceFlow(env).login(show);
  return identify(tokens.accessToken);
}

export function seller(env, vault) {
  required(
    typeof vault?.scope === "function",
    "Use an installation credential vault. Run login again.",
  );
  const { integrationId } = cmssy(env.CMSSY_TOKEN, env);
  const sellerId = env.ALLEGRO_SELLER_ID;
  const boundSeller = sellerId;
  required(
    typeof sellerId === "string" && /^\d+$/.test(sellerId),
    "Set ALLEGRO_SELLER_ID",
  );
  required(
    typeof env.CMSSY_ACCOUNT_ID === "string" &&
      /^[a-f0-9]{24}$/.test(env.CMSSY_ACCOUNT_ID),
    "Set CMSSY_ACCOUNT_ID",
  );
  const oauthClient = deviceFlow(env);
  const secret = env.ALLEGRO_CLIENT_SECRET;
  const grant = vault.scope({
    workspaceId: env.CMSSY_WORKSPACE_ID,
    integrationId,
    environment: "SANDBOX",
    accountId: env.CMSSY_ACCOUNT_ID,
    marketplace: "allegro",
    sellerId,
    clientId: env.ALLEGRO_CLIENT_ID,
  });
  const verify = async (access) => {
    if ((await identify(access)) !== sellerId)
      throw Object.assign(Error("Allegro seller mismatch"), {
        code: "SELLER_UNVERIFIED",
      });
  };
  async function login(show) {
    const { revision } = await grant.status();
    await grant.authorize(await oauthClient.login(show), verify, revision);
  }
  async function token(force) {
    return {
      access: await grant.accessToken({
        force,
        verify,
        refresh: oauthClient.refresh,
      }),
    };
  }
  let verified = null;
  /**
   * One sandbox call, with the raw outcome left to the caller.
   * request(method: "GET" | "POST" | "PATCH", path: string, body?: object)
   *   => Promise<{ status: number, data: object | null,
   *                location: string | null, retryAfter: number | null }>
   * `location` is a same-origin path, `retryAfter` is whole seconds.
   * Redirects are never followed. Only a GET is repeated, once, after a 401.
   * A write goes out only with the token that GET /me last answered for. After
   * a refresh or a new login GET /me is asked again and must name the same
   * seller, else the write is not sent and the error has code SELLER_UNVERIFIED.
   * Any other thrown error leaves the outcome of a write unknown.
   */
  async function sandboxRequest(
    method,
    path,
    body,
    { sellerId, deadlineMs } = {},
  ) {
    const write = method === "POST" || method === "PATCH";
    required(
      write
        ? body && typeof body === "object"
        : method === "GET" && body === undefined,
      "Unsupported sandbox request",
    );
    const expected = sellerId ?? (write ? verified?.id : null);
    if (expected && expected !== boundSeller)
      throw Object.assign(Error("Allegro seller mismatch"), {
        code: "SELLER_UNVERIFIED",
      });
    // Only failures before dispatch can safely release the journal reservation.
    const withheld = (error) => {
      if (!write) throw error;
      throw Object.assign(Error("Cannot verify the seller before writing"), {
        code: "SELLER_UNVERIFIED",
      });
    };
    let auth = await token(false).catch(withheld);
    const send = (target, payload) => {
      required(
        typeof path === "string" &&
          /^\/[\w./~?=&%-]*$/.test(path) &&
          !path.startsWith("//") &&
          !/token|secret|authorization/i.test(path) &&
          ![secret, auth.access].some((v) => path.includes(v)),
        "Unsafe sandbox path",
      );
      return request(
        sandbox + target,
        {
          method: payload ? method : "GET",
          headers: {
            authorization: "Bearer " + auth.access,
            accept: media,
            ...(payload && { "content-type": media }),
          },
          ...(payload && { body: JSON.stringify(payload) }),
        },
        "manual",
      );
    };
    const checkSeller = async () => {
      if (path === "/me" && !write) return;
      if (!write && !sellerId) return;
      if (
        expected &&
        verified?.access === auth.access &&
        verified.id === expected
      )
        return;
      const me = expected && (await send("/me"));
      if (!expected || me?.res.status !== 200 || me.data?.id !== expected)
        throw Object.assign(Error("The token is not verified for the seller"), {
          code: "SELLER_UNVERIFIED",
        });
      verified = { access: auth.access, id: expected };
    };
    await checkSeller().catch(withheld);
    if (write && deadlineMs !== undefined && !(Date.now() < deadlineMs))
      throw Object.assign(
        Error("The command deadline passed before dispatch"),
        { code: "DEADLINE_EXCEEDED" },
      );
    let { res, data } = await send(path, body);
    if (res.status === 401 && !write) {
      auth = await token(true);
      await checkSeller();
      ({ res, data } = await send(path));
    }
    if (path === "/me")
      verified =
        res.status === 200 && typeof data?.id === "string"
          ? { access: auth.access, id: data.id }
          : null;
    if (verified && verified.id !== boundSeller) {
      verified = null;
      throw Object.assign(Error("Allegro seller mismatch"), {
        code: "SELLER_UNVERIFIED",
      });
    }
    const target = res.headers.get("location");
    const next =
      target && URL.canParse(target, sandbox) ? new URL(target, sandbox) : null;
    const seconds = res.headers.get("retry-after") ?? "";
    return {
      status: res.status,
      data,
      location:
        next?.origin === sandbox && !next.username && !next.password
          ? next.pathname + next.search
          : null,
      retryAfter: /^\d{1,6}$/.test(seconds) ? Number(seconds) : null,
    };
  }
  async function api(path, body, retry = true) {
    const a = await token(!retry);
    const command =
      path.startsWith("/sale/offer-quantity-change-commands/") ||
      path.startsWith("/sale/offer-publication-commands/");
    const { res, data } = await request(sandbox + path, {
      method: !body ? "GET" : command ? "PUT" : "PATCH",
      headers: {
        authorization: "Bearer " + a.access,
        accept: path.startsWith("/order/customer-returns?")
          ? "application/vnd.allegro.beta.v1+json"
          : media,
        "content-type": media,
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401 && retry && !body) return api(path, body, false);
    if (command && body && res.status === 409) return api(path);
    if (command && !body && res.status === 404) return null;
    if (res.status === 404 && !body && path.startsWith("/sale/product-offers/"))
      throw Object.assign(Error("Offer not found"), {
        code: "OFFER_NOT_FOUND",
      });
    if (!res.ok)
      throw Error("Allegro request failed (HTTP " + res.status + ")");
    if (res.status === 202) return { pending: true };
    return required(data, "No Allegro response");
  }
  return {
    login,
    api,
    request: sandboxRequest,
    disconnect: () => grant.disconnect(),
  };
}

export function cmssy(token, settings) {
  const id = settings?.CMSSY_WORKSPACE_ID;
  required(
    typeof id === "string" && /^[a-f0-9]{24}$/.test(id),
    "Set CMSSY_WORKSPACE_ID from Settings > Workspace",
  );
  const parts = /^ci_([a-f0-9]{24})_([a-f0-9]{24})_[a-zA-Z0-9_-]{43}$/.exec(
    token,
  );
  required(parts, "Set CMSSY_TOKEN to an integration key (ci_)");
  required(parts[1] === id, "Cmssy workspace mismatch");
  return {
    integrationId: parts[2],
    ...client(
      token,
      hosted,
      { "x-workspace-id": id },
      settings.CMSSY_ALLOW_WRITES === "on",
    ),
  };
}

// Only for the separate synthetic staging acceptance test. Never selected by the CLI.
export function stagingFixture(token) {
  required(token, "Missing staging token");
  return client(token, "https://api.cmssy.dev/graphql", {}, true);
}

function client(token, endpoint, headers, write) {
  async function call(query, variables) {
    required(
      write || query.startsWith("query("),
      "Set CMSSY_ALLOW_WRITES=on only in a dedicated test workspace",
    );
    const { res, data } = await request(endpoint, {
      method: "POST",
      headers: {
        ...headers,
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    });
    const problem = data?.errors?.[0];
    if (
      res.ok &&
      data?.errors?.length === 1 &&
      problem?.path?.join(".") === "order.recordPayment" &&
      problem.extensions?.code === "BAD_USER_INPUT" &&
      problem.message ===
        "paidAt cannot be earlier than the workspace's creation"
    )
      throw Object.assign(new Error("Payment predates workspace"), {
        code: "PAYMENT_BEFORE_WORKSPACE",
      });
    if (problem?.extensions?.code === "CONFLICT")
      throw Object.assign(Error("Cmssy conflict"), { code: "CONFLICT" });
    if (!res.ok || !data?.data || data.errors?.length)
      throw Error(
        "Cmssy " +
          res.status +
          " " +
          (data?.errors?.[0]?.extensions?.code ?? "failed"),
      );
    return data.data;
  }
  const fields =
    "id saleId status blocked orderId account channelId lines{lineId quantity recordId variantId sku problem}";
  const fieldsFor = (channel) =>
    channel
      ? fields.replace("problem}", "problem offerSource{status}}")
      : fields;
  return {
    reportSync: async (variables) => {
      const data = await call(
        "mutation($area:IntegrationSyncArea!,$result:IntegrationSyncResult!,$count:Int!){integration{reportSync(area:$area,result:$result,count:$count)}}",
        variables,
      );
      required(data.integration?.reportSync === true, "Report rejected");
    },
    result: async (account, id, channel = false) =>
      (
        await call(
          "query($source:SaleSourceInput!,$id:String!){salesImport{result(source:$source,saleId:$id){" +
            fieldsFor(channel) +
            "}}}",
          { source: { marketplace: "allegro", account }, id },
        )
      ).salesImport.result,
    check: async (d) =>
      (
        await call(
          "query($d:SaleDocumentInput!){salesImport{check(document:$d){imported status}}}",
          { d },
        )
      ).salesImport.check,
    import: async (d, channel = false) =>
      (
        await call(
          "mutation($d:SaleDocumentInput!){salesImport{import(document:$d,stock:{mode:LOCAL}){" +
            fieldsFor(channel) +
            "}}}",
          { d },
        )
      ).salesImport.import,
    recordPayment: async (input) =>
      (
        await call(
          "mutation($input:RecordOrderPaymentInput!){order{recordPayment(input:$input){id paymentStatus}}}",
          { input },
        )
      ).order.recordPayment,
    details: async (id) =>
      (
        await call(
          "query($id:ID!){order{get(id:$id){id state currency total paymentStatus}}}",
          { id },
        )
      ).order.get,
    cancel: async (id) =>
      (
        await call(
          "mutation($id:ID!){order{cancel(input:{orderId:$id}){id}}}",
          { id },
        )
      ).order.cancel,
    state: async (id) =>
      (await call("query($id:ID!){order{get(id:$id){id state}}}", { id })).order
        .get.state,
    product: async (id) =>
      (
        await call(
          "query($id:ID!){product{byIds(ids:[$id]){id sku hasVariants}}}",
          { id },
        )
      ).product.byIds[0],
    stock: async (target) =>
      (
        await call(
          "query($target:StockTargetInput!){inventory{get(target:$target){recordId variantId tracked available withdrawn stale owner}}}",
          { target },
        )
      ).inventory.get,
  };
}
