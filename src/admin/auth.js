const config = require("../config");
const { getDb } = require("../db");
const { verify } = require("../jwt");
const { ApiError, asyncHandler } = require("../http");

/**
 * Admin-only gate.
 *  1. The website signs a 5-minute token for a logged-in admin (Authorization: Bearer ...).
 *  2. We verify the signature, then re-check the database: the user must STILL be an
 *     active admin. So demoting/suspending someone takes effect immediately, not after
 *     the token expires.
 */
const requireAdmin = asyncHandler(async (req, res, next) => {
  if (!config.adminApiSecret) {
    throw new ApiError(503, "ADMIN_NOT_CONFIGURED", "The admin API is not configured (ADMIN_API_SECRET is missing on the server).");
  }

  const match = (req.get("authorization") || "").match(/^Bearer\s+(\S+)$/i);
  if (!match) throw new ApiError(401, "UNAUTHENTICATED", "Admin token missing");

  let claims;
  try {
    claims = verify(match[1], config.adminApiSecret);
  } catch (err) {
    if (err.code === "EXPIRED") throw new ApiError(401, "TOKEN_EXPIRED", "Your admin session expired. Please try again.");
    throw new ApiError(401, "INVALID_TOKEN", "Invalid admin token");
  }

  const db = await getDb();
  const admin = await db
    .collection("user")
    .findOne({ email: claims.email }, { projection: { name: 1, email: 1, role: 1, disabled: 1 } });

  if (!admin || admin.role !== "admin" || admin.disabled) {
    throw new ApiError(403, "FORBIDDEN", "You are not an administrator");
  }

  req.admin = admin;
  req.db = db;
  next();
});

module.exports = { requireAdmin };
