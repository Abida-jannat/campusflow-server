// Minimal HS256 JWT (sign + verify) using only Node's crypto - no extra packages.
const crypto = require("crypto");

const ISSUER = "campusflow-client";
const AUDIENCE = "campusflow-admin-api";

const b64 = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

function sign(claims, secret, ttlSeconds = 300) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: "HS256", typ: "JWT" });
  const payload = b64({ iss: ISSUER, aud: AUDIENCE, iat: now, exp: now + ttlSeconds, ...claims });
  const signature = crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

/** Returns the claims, or throws an Error whose `.code` is INVALID or EXPIRED. */
function verify(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) fail("INVALID", "Malformed token");
  const [header, payload, signature] = parts;

  let head;
  try {
    head = JSON.parse(Buffer.from(header, "base64url").toString());
  } catch {
    fail("INVALID", "Malformed token header");
  }
  if (head.alg !== "HS256") fail("INVALID", "Unsupported algorithm"); // blocks alg:none tricks

  const expected = crypto.createHmac("sha256", secret).update(`${header}.${payload}`).digest();
  let given;
  try {
    given = Buffer.from(signature, "base64url");
  } catch {
    fail("INVALID", "Malformed signature");
  }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    fail("INVALID", "Bad signature");
  }

  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    fail("INVALID", "Malformed payload");
  }

  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== ISSUER || claims.aud !== AUDIENCE) fail("INVALID", "Wrong issuer or audience");
  if (typeof claims.exp !== "number" || claims.exp + 5 < now) fail("EXPIRED", "Token expired");
  if (typeof claims.iat === "number" && claims.iat - 60 > now) fail("INVALID", "Token issued in the future");
  return claims;
}

module.exports = { sign, verify, ISSUER, AUDIENCE };
