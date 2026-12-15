const { Server } = require("socket.io");
const { getDb } = require("../db");

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
      const email = String(socket.handshake.auth?.email || "").trim().toLowerCase();
      if (!email) return next(new Error("Authentication required"));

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
        email: user.email.trim().toLowerCase(),
        role,
      };
      next();
    } catch (err) {
      next(new Error("Socket auth failed"));
    }
  });

  io.on("connection", (socket) => {
    console.log("Socket connected:", socket.user.email);
    socket.join(`user:${socket.user.email}`);

    socket.on("chat:join", async (roomId) => {
      if (!roomId) return;
      const db = await getDb();
      const conv = await db.collection("conversations").findOne({
        roomId,
        "participants.email": socket.user.email,
      });
      if (conv) {
        socket.join(roomId);
      }
    });

    socket.on("chat:typing", ({ roomId, isTyping }) => {
      if (!roomId) return;
      socket.to(roomId).emit("chat:typing", {
        roomId,
        email: socket.user.email,
        name: socket.user.name,
        isTyping: Boolean(isTyping),
      });
    });

    socket.on("chat:message", async ({ roomId, text }, ack) => {
      try {
        const cleanText = String(text || "").trim();
        if (!roomId || !cleanText || cleanText.length > 2000) {
          return ack?.({ ok: false, message: "Invalid message" });
        }

        const db = await getDb();
        const conv = await db.collection("conversations").findOne({
          roomId,
          "participants.email": socket.user.email,
        });
        if (!conv) return ack?.({ ok: false, message: "Forbidden" });

        const msg = {
          roomId,
          senderEmail: socket.user.email,
          senderName: socket.user.name,
          senderRole: socket.user.role,
          text: cleanText,
          createdAt: new Date(),
        };

        const result = await db.collection("messages").insertOne(msg);
        msg._id = result.insertedId;

        await db.collection("conversations").updateOne(
          { roomId },
          { $set: { lastMessage: cleanText, lastMessageAt: msg.createdAt } }
        );

        // Broadcast to room AND each participant's personal room
        io.to(roomId).emit("chat:new_message", msg);
        for (const p of conv.participants) {
          io.to(`user:${p.email.toLowerCase()}`).emit("chat:new_message", msg);
        }

        ack?.({ ok: true, message: msg });
      } catch (err) {
        ack?.({ ok: false, message: "Failed to send message" });
      }
    });
  });

  return io;
}

module.exports = { initSocket };