const crypto = require("crypto");

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const badRequest = (m = "Bad request", d) => new ApiError(400, "BAD_REQUEST", m, d);
const validationError = (m, d) => new ApiError(422, "VALIDATION_ERROR", m, d);
const notFound = (m = "Not found") => new ApiError(404, "NOT_FOUND", m);
const conflict = (m) => new ApiError(409, "CONFLICT", m);

// Wrap async route handlers so a thrown error / rejected promise reaches the error
// handler instead of leaving the request hanging with no response.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function send(res, status, body) {
  if (res.headersSent) return;
  res.status(status).json({ ...body, requestId: res.locals.requestId });
}

/** Success envelope: { success: true, message?, requestId, ...payload } */
function ok(res, payload = {}, { status = 200, message } = {}) {
  const { success, requestId, ...fields } = payload;
  send(res, status, { success: true, ...(message ? { message } : {}), ...fields });
}

const DB_DOWN = [
  "MongoServerSelectionError",
  "MongoNetworkError",
  "MongoNetworkTimeoutError",
  "MongoNotConnectedError",
  "MongoTopologyClosedError",
];

const isDbDown = (e) =>
  DB_DOWN.includes(e?.name) ||
  e?.code === 8000 ||
  /querySrv|ENOTFOUND|ETIMEDOUT|ECONNREFUSED/i.test(e?.message || "");

/** The error plus everything it wraps. */
const causes = (err) => {
  const list = [];
  for (let e = err, i = 0; e && i < 6; e = e.cause, i++) list.push(e);
  return list;
};

/** Turn ANY error into an ApiError with a safe message. */
function normalizeError(err) {
  if (err instanceof ApiError) return err;

  const chain = causes(err);
  let out;
  if (err?.type === "entity.parse.failed") out = badRequest("Request body must be valid JSON");
  else if (err?.type === "entity.too.large") out = new ApiError(413, "PAYLOAD_TOO_LARGE", "The data you sent is too large");
  else if (chain.some((e) => e?.code === 11000)) out = conflict("That record already exists");
  else if (chain.some(isDbDown)) {
    out = new ApiError(503, "DB_UNAVAILABLE", "The database is temporarily unavailable. Please try again in a moment.");
  } else {
    out = new ApiError(500, "INTERNAL_ERROR", "Something went wrong on our side. Please try again.");
  }
  out.cause = err;
  return out;
}

function errorBody(apiError) {
  return {
    success: false,
    message: apiError.message,
    error: { code: apiError.code, ...(apiError.details ? { details: apiError.details } : {}) },
  };
}

/** Request id (x-request-id header + res.locals) and one JSON access-log line per request. */
function requestContext(req, res, next) {
  const incoming = req.get("x-request-id");
  const id = /^[\w-]{8,64}$/.test(incoming || "") ? incoming : crypto.randomUUID();
  res.locals.requestId = id;
  res.setHeader("x-request-id", id);
  res.setHeader("Cache-Control", "no-store");

  const started = Date.now();
  res.on("finish", () => {
    const status = res.statusCode;
    console.log(
      JSON.stringify({
        level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        ts: new Date().toISOString(),
        requestId: id,
        method: req.method,
        path: req.originalUrl.split("?")[0],
        status,
        ms: Date.now() - started,
      })
    );
  });
  next();
}

/** Guarantees an answer even if a handler or the database hangs. */
function responseTimeout(ms = 20000) {
  return (req, res, next) => {
    res.setTimeout(ms, () => {
      send(res, 504, errorBody(new ApiError(504, "TIMEOUT", "The server took too long to respond. Please try again.")));
    });
    next();
  };
}

function notFoundHandler(req, res) {
  send(res, 404, errorBody(notFound(`No endpoint for ${req.method} ${req.originalUrl.split("?")[0]}`)));
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  const apiError = normalizeError(err);
  if (apiError.status >= 500) console.error(`[${res.locals.requestId}]`, apiError.cause || apiError);
  send(res, apiError.status, errorBody(apiError));
}

module.exports = {
  ApiError,
  badRequest,
  validationError,
  notFound,
  conflict,
  asyncHandler,
  ok,
  normalizeError,
  requestContext,
  responseTimeout,
  notFoundHandler,
  errorHandler,
};
