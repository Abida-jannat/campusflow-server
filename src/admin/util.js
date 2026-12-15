const { ObjectId } = require("mongodb");
const { badRequest, validationError } = require("../http");

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Case-insensitive "contains" match that is safe against regex injection. */
const contains = (s) => ({ $regex: escapeRegExp(s), $options: "i" });
/** Case-insensitive exact match. */
const exactly = (s) => ({ $regex: `^${escapeRegExp(s)}$`, $options: "i" });

function parseId(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{24}$/i.test(value)) throw badRequest("Invalid id");
  return new ObjectId(value);
}

function pageParams(query, { defLimit = 20, maxLimit = 50 } = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number.parseInt(query.limit, 10) || defLimit));
  return { page, limit, skip: (page - 1) * limit };
}

const pageResult = (items, total, { page, limit }) => ({
  items,
  total,
  page,
  limit,
  pages: Math.max(1, Math.ceil(total / limit)),
});

/** Trimmed query-string value, or "" */
const q = (value, max = 100) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** Validate an optional text field from a request body. */
function textField(body, key, max) {
  if (body[key] === undefined) return undefined;
  if (typeof body[key] !== "string") throw validationError(`${key} must be text`, { [key]: "must be text" });
  return body[key].trim().slice(0, max);
}

async function audit(db, admin, action, target, details = {}) {
  await db.collection("admin_audit").insertOne({
    adminEmail: admin.email,
    adminName: admin.name,
    action,
    target,
    details,
    at: new Date(),
  });
}

/** Better Auth may store userId as ObjectId or string depending on version: match both. */
const userIdIn = (oid) => ({ $in: [oid, oid.toString()] });

module.exports = { contains, exactly, parseId, pageParams, pageResult, q, textField, audit, userIdIn, escapeRegExp };
