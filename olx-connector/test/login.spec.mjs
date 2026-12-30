// @ts-check
import { test, expect } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLocalVault } from "../src/runtime.mjs";
import { loginServer } from "../src/login.mjs";
import { createSession } from "../src/session.mjs";

for (const accept of [true, false]) {
  test(
    "OLX consent " + (accept ? "granted" : "declined"),
    async ({ page, context }) => {
      const origin = "https://qa.example.test";
      const env = {
        OLX_SELLER_ID: "42",
        OLX_CLIENT_ID: "123",
        OLX_CLIENT_SECRET: "fixture-app-secret",
        OLX_REDIRECT_URI: origin + "/oauth/callback",
        OLX_VAULT_KEY: randomBytes(32).toString("base64url"),
      };
      let requests = 0,
        completed;
      const dir = mkdtempSync(join(tmpdir(), "olx-consent-"));
      const local = await openLocalVault(env, dir);
      const session = createSession({
        env,
        config: {
          apiUrl: "offline",
          workspaceId: "ws",
          integrationId: "i",
          accountId: "a",
        },
        vault: local.vault,
        transport: async (url, init) => {
          requests++;
          if (url.endsWith("/users/me")) return Response.json({ id: 42 });
          if (JSON.parse(init.body).code !== "test-code")
            throw Error("Unexpected grant");
          return Response.json({
            token_type: "bearer",
            expires_in: 3600,
            access_token: "test-access",
            refresh_token: "test-refresh",
          });
        },
      });
      const { start, server } = loginServer(
        session,
        env.OLX_REDIRECT_URI,
        (ok) => (completed = ok),
      );
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw Error("Missing test listener");
      try {
        const visited = [];
        await context.setOffline(true);
        await context.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          visited.push(url.origin);
          const headers = await req.allHeaders();
          if (url.origin === "https://www.olx.pl") {
            expect(headers.cookie).toBeUndefined();
            expect(headers.referer).toBeUndefined();
            expect(url.searchParams.get("redirect_uri")).toBe(
              env.OLX_REDIRECT_URI,
            );
            const target = new URL(env.OLX_REDIRECT_URI);
            target.searchParams.set("state", url.searchParams.get("state"));
            target.searchParams.set(
              accept ? "code" : "error",
              accept ? "test-code" : "access_denied",
            );
            return route.fulfill({
              contentType: "text/html",
              body: '<a href="' + target.href + '">Return</a>',
            });
          }
          if (url.origin !== origin) return route.abort();
          const res = await fetch(
            "http://127.0.0.1:" + address.port + url.pathname + url.search,
            { headers: { cookie: headers.cookie ?? "" }, redirect: "manual" },
          );
          // Playwright's routing stops at an HTTP redirect. Inspect Location and
          // navigate explicitly so the mocked consent page stays offline.
          if (url.pathname === "/oauth/start") {
            expect(res.status).toBe(302);
            const location = res.headers.get("location");
            expect(new URL(location).origin).toBe("https://www.olx.pl");
            return route.fulfill({
              status: 200,
              contentType: "text/html",
              headers: {
                "referrer-policy": res.headers.get("referrer-policy"),
                "set-cookie": res.headers.get("set-cookie"),
              },
              body: '<a href="' + location + '">Continue</a>',
            });
          }
          await route.fulfill({
            status: res.status,
            headers: Object.fromEntries(res.headers),
            body: await res.text(),
          });
        });
        await page.goto(start);
        await page.getByText("Continue").click({ timeout: 4000 });
        await page.getByText("Return").click({ timeout: 4000 });
        await expect(page.locator("p")).toHaveText(
          accept ? "OLX seller verified" : "OLX login failed",
        );
        expect(completed).toBe(accept);
        expect(requests).toBe(accept ? 2 : 0);
        expect(page.url()).toBe(env.OLX_REDIRECT_URI);
        expect(await context.cookies()).toHaveLength(0);
        expect(visited).toEqual([origin, "https://www.olx.pl", origin]);
      } finally {
        server.close();
        await local.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
}
