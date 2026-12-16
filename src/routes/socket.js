const { Server } = require("socket.io");
const { getDb } = require("../db");

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeRegex = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function isValidRoomId(roomId) {
  return typeof roomId === "string" && roomId.trim().length >= 3 && roomId.trim().length <= 240;
}

function logSocketEvent(level, event, meta = {}) {
  console.log(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      service: "socket",
      event,
      ...meta,
    })
  );
}

function initSocket(httpServer, allowedOrigins) {
  const io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins,
      credentials: true,
    },
  });

  // Authenticate socket connection
  io.use(async (socket, next) => {
    try {
      const email = normalizeEmail(socket.handshake.auth?.email);
      if (!email || !EMAIL_REGEX.test(email)) {
        return next(new Error("Authentication required"));
      }

      const db = await getDb();
      const user = await db.collection("user").findOne(
        { email: { $regex: `^${escapeRegex(email)}$`, $options: "i" } },
        { projection: { name: 1, email: 1, role: 1, disabled: 1 } }
      );

      const role = String(user?.role || "").trim().toLowerCase();
      if (!user || user.disabled || !["student", "teacher"].includes(role)) {
        return next(new Error("Unauthorized user"));
      }

      socket.user = {
        ...user,
        email: normalizeEmail(user.email),
        role,
      };
      next();
    } catch (err) {
      logSocketEvent("error", "auth_failed", { error: err.message });
      next(new Error("Socket auth failed"));
    }
  });

  io.on("connection", (socket) => {
    const recentTimestamps = [];

    function isRateLimited(maxPerMinute = 45) {
      const now = Date.now();
      while (recentTimestamps.length > 0 && now - recentTimestamps[0] > 60000) {
        recentTimestamps.shift();
      }
      if (recentTimestamps.length >= maxPerMinute) return true;
      recentTimestamps.push(now);
      return false;
    }

    logSocketEvent("info", "connected", { userEmail: socket.user.email });
    socket.join(`user:${socket.user.email}`);

    socket.on("chat:join", async (roomId) => {
      try {
        const cleanRoomId = String(roomId || "").trim();
        if (!isValidRoomId(cleanRoomId)) return;

        const db = await getDb();
        const conv = await db.collection("conversations").findOne({
          roomId: cleanRoomId,
          "participants.email": socket.user.email,
        });
        if (conv) {
          socket.join(cleanRoomId);
        }
      } catch (err) {
        logSocketEvent("error", "join_failed", {
          userEmail: socket.user.email,
          error: err.message,
        });
      }
    });

    socket.on("chat:typing", (payload) => {
      const cleanRoomId = String(payload?.roomId || "").trim();
      if (!isValidRoomId(cleanRoomId)) return;

      socket.to(cleanRoomId).emit("chat:typing", {
        roomId: cleanRoomId,
        email: socket.user.email,
        name: socket.user.name,
        isTyping: Boolean(payload?.isTyping),
      });
    });

    socket.on("chat:message", async (payload, ack) => {
      try {
        if (isRateLimited()) {
          return ack?.({ ok: false, message: "Too many messages sent, slow down" });
        }

        const cleanRoomId = String(payload?.roomId || "").trim();
        const cleanText = typeof payload?.text === "string" ? payload.text.trim() : "";

        if (!isValidRoomId(cleanRoomId) || !cleanText || cleanText.length > 2000) {
          return ack?.({ ok: false, message: "Invalid message" });
        }

        const db = await getDb();
        const conv = await db.collection("conversations").findOne({
          roomId: cleanRoomId,
          "participants.email": socket.user.email,
        });
        if (!conv) return ack?.({ ok: false, message: "Forbidden" });

        const msg = {
          roomId: cleanRoomId,
          senderEmail: socket.user.email,
          senderName: socket.user.name,
          senderRole: socket.user.role,
          text: cleanText,
          deletedFor: [],
          createdAt: new Date(),
        };

        const result = await db.collection("messages").insertOne(msg);
        msg._id = result.insertedId;

        await db.collection("conversations").updateOne(
          { roomId: cleanRoomId },
          { $set: { lastMessage: cleanText, lastMessageAt: msg.createdAt } }
        );

        // Broadcast to room AND each participant's personal room
        io.to(cleanRoomId).emit("chat:new_message", msg);
        for (const p of conv.participants) {
          const pEmail = normalizeEmail(p.email);
          if (pEmail) {
            io.to(`user:${pEmail}`).emit("chat:new_message", msg);
          }
        }

        ack?.({ ok: true, message: msg });
      } catch (err) {
        logSocketEvent("error", "message_send_failed", {
          userEmail: socket.user.email,
          error: err.message,
        });
        ack?.({ ok: false, message: "Failed to send message" });
      }
    });

    socket.on("disconnect", () => {
      logSocketEvent("info", "disconnected", { userEmail: socket.user.email });
    });
  });

  return io;
}

module.exports = { initSocket };