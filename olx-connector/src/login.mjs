// @ts-check
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { OlxError } from "./olx.mjs";

const cookie = "__Host-olx-login";
const random = () => randomBytes(32).toString("base64url");
const clear = cookie + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax";
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Content-Type": "text/plain; charset=utf-8",
};

export function loginServer(session, redirect, done, now = Date.now) {
  const url = new URL(redirect);
  if (
    url.protocol !== "https:" ||
    url.pathname !== "/oauth/callback" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new OlxError("Set an HTTPS OLX callback ending in /oauth/callback");
  let ticket = random(),
    expected;
  const start = url.origin + "/oauth/start?ticket=" + ticket;
  const expires = now() + 300000;
  let settled = false;
  function expire() {
    if (settled) return;
    settled = true;
    done(false);
  }
  const server = createServer(async (req, res) => {
    const reject = () =>
      res.writeHead(400, headers).end("Invalid OLX login request");
    if (
      req.method !== "GET" ||
      !req.url?.startsWith("/") ||
      req.url.length > 8192
    )
      return reject();
    let target;
    try {
      target = new URL(req.url, url.origin);
    } catch {
      return reject();
    }
    if (settled || target.origin !== url.origin || now() >= expires)
      return reject();
    if (ticket && target.href === start) {
      ticket = null;
      const id = random();
      let location;
      try {
        location = await session.begin(id);
      } catch {
        expire();
        return reject();
      }
      if (settled || now() >= expires) return reject();
      expected = id;
      return res
        .writeHead(302, {
          ...headers,
          location,
          "Set-Cookie":
            cookie +
            "=" +
            expected +
            "; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=Lax",
        })
        .end();
    }
    const cookies = (req.headers.cookie ?? "")
      .split(/;\s*/)
      .filter((c) => c.startsWith(cookie + "="));
    if (
      !expected ||
      target.pathname !== url.pathname ||
      cookies.length !== 1 ||
      cookies[0] !== cookie + "=" + expected
    )
      return reject();
    // Once accepted, the bounded exchange owns completion and the credential store.
    settled = true;
    const id = expected;
    expected = null;
    let ok = false;
    try {
      await session.finish(id, target.searchParams);
      ok = true;
    } catch {
      /* no tokens or provider messages in responses */
    }
    const nonce = random();
    const message = ok ? "OLX seller verified" : "OLX login failed";
    res
      .writeHead(ok ? 200 : 400, {
        ...headers,
        "Set-Cookie": clear,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'nonce-" +
          nonce +
          "'; frame-ancestors 'none'; base-uri 'none'",
      })
      .end(
        '<!doctype html><meta charset="utf-8"><title>OLX</title><script nonce="' +
          nonce +
          '">history.replaceState(null,"",location.pathname)</script><p>' +
          message +
          "</p>",
      );
    done(ok);
  });
  return { start, server, expire };
}
