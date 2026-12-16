const http = require("http");
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const config = require("./src/config");
const { connectDb, getDb } = require("./src/db");
const {
  asyncHandler,
  ok,
  requestContext,
  responseTimeout,
  notFoundHandler,
  errorHandler,
} = require("./src/http");
const usersRouter = require("./src/routes/users");
const adminRouter = require("./src/routes/admin");
const chatRouter = require("./src/routes/chat");
const { initSocket } = require("./src/routes/socket");

const app = express();

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: "Too many requests, please try again later." },
});

const strictLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, message: "Too many actions, slow down a bit." },
});

app.disable("x-powered-by");
app.use(requestContext); // request id + access log
app.use(responseTimeout(20000)); // always answer, even if something hangs
app.use(cors({ origin: config.corsOrigins, credentials: true }));
app.use(express.json({ limit: "100kb" }));

// Structured JSON log for monitoring & debugging
app.use((req, res, next) => {
  const startedAt = Date.now();
  res.on("finish", () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        requestId: req.id || null,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Date.now() - startedAt,
        userEmail: req.get("x-user-email") || null,
      })
    );
  });
  next();
});

app.use("/users", apiLimiter);
app.use("/admin", apiLimiter);
app.use("/chat", strictLimiter);

app.get("/", (req, res) => ok(res, { service: "CampusFlow Server", status: "running" }));

app.get(
  "/health",
  asyncHandler(async (req, res) => {
    let database = "up";
    try {
      const db = await getDb();
      await db.command({ ping: 1 });
    } catch {
      database = "down";
    }
    // 200 even if the database is down: the process itself is alive. Check `database`.
    ok(res, { uptime: Math.round(process.uptime()), database });
  })
);

app.use("/users", usersRouter);
app.use("/admin", adminRouter); // admin panel API (needs an admin token)
app.use("/chat", chatRouter); // student-teacher real-time chat API

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;

// Local / normal hosting:  npm run dev  |  npm start
// (On Vercel the file is imported instead, so we must not call listen().)
if (require.main === module) {
  const allowedOrigins = Array.isArray(config.corsOrigins)
    ? config.corsOrigins
    : [config.corsOrigins, "http://localhost:3000"].filter(Boolean);

  const server = http.createServer(app);
  initSocket(server, allowedOrigins);

  connectDb()
    .then(() =>
      server.listen(config.port, () =>
        console.log(`Server + Socket.IO listening on port ${config.port}`)
      )
    )
    .catch((error) => {
      console.error("MongoDB Connection Error:", error);
      process.exit(1);
    });
}