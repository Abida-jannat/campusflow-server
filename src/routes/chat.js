const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");
const { asyncHandler, ok, badRequest, forbidden } = require("../http");

const router = express.Router();

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Helper: Verify logged-in user via header or session check
const requireUser = asyncHandler(async (req, res, next) => {
  const email = (req.get("x-user-email") || "").trim().toLowerCase();
  if (!email) throw forbidden("User email header missing");

  const db = await getDb();
  const user = await db.collection("user").findOne(
    { email: { $regex: `^${escapeRegex(email)}$`, $options: "i" } },
    { projection: { name: 1, email: 1, role: 1, department: 1, studentId: 1, disabled: 1 } }
  );

  if (!user || user.disabled) throw forbidden("Access denied");
  const role = String(user.role || "").trim().toLowerCase();
  if (!["student", "teacher"].includes(role)) {
    throw forbidden("Only students and teachers can use chat");
  }

  req.user = { ...user, email: user.email.trim().toLowerCase(), role };
  req.db = db;
  next();
});

router.use(requireUser);

// 1. Get opposite role contacts (Students see Teachers, Teachers see Students)
router.get(
  "/contacts",
  asyncHandler(async (req, res) => {
    const targetRole = req.user.role === "student" ? "teacher" : "student";
    const users = await req.db
      .collection("user")
      .find(
        {
          role: { $regex: `^${targetRole}$`, $options: "i" },
          disabled: { $ne: true },
        },
        { projection: { name: 1, email: 1, role: 1, department: 1, studentId: 1 } }
      )
      .sort({ name: 1 })
      .toArray();

    const normalized = users.map((u) => ({
      ...u,
      email: String(u.email || "").trim().toLowerCase(),
      role: String(u.role || "").trim().toLowerCase(),
    }));

    ok(res, { contacts: normalized });
  })
);

router.delete("/messages/:messageId", async (req, res) => {
  try {
    const email = String(req.headers["x-user-email"] || "").trim().toLowerCase();
    const { messageId } = req.params;

    if (!email || !ObjectId.isValid(messageId)) {
      return res.status(400).json({ ok: false, message: "Invalid request" });
    }

    const db = await getDb();
    const _id = new ObjectId(messageId);
    const msg = await db.collection("messages").findOne({ _id });

    if (!msg) {
      return res.status(404).json({ ok: false, message: "Message not found" });
    }

    // শুধু যে মেসেজ পাঠিয়েছে সেই ডিলিট করতে পারবে
    if (String(msg.senderEmail || "").trim().toLowerCase() !== email) {
      return res.status(403).json({ ok: false, message: "Forbidden" });
    }

    await db.collection("messages").deleteOne({ _id });

    const io = req.app.get("io");
    if (io && msg.roomId) {
      io.to(msg.roomId).emit("chat:delete_message", {
        messageId,
        roomId: msg.roomId,
      });
    }

    return res.json({ ok: true, messageId });
  } catch (err) {
    console.error("Delete message error:", err);
    return res.status(500).json({ ok: false, message: "Failed to delete message" });
  }
});

// Delete/clear chat only for the current user (other participant keeps their chat)
router.delete(
  "/conversations/:roomId",
  asyncHandler(async (req, res) => {
    const roomId = decodeURIComponent(req.params.roomId || "");
    if (!roomId) throw badRequest("roomId is required");

    const conv = await req.db.collection("conversations").findOne({
      roomId,
      "participants.email": req.user.email,
    });
    if (!conv) throw forbidden("Not a participant of this conversation");

    await req.db.collection("messages").updateMany(
      { roomId },
      { $addToSet: { deletedFor: req.user.email } }
    );

    await req.db.collection("conversations").updateOne(
      { roomId },
      { $set: { [`clearedFor.${req.user.email}`]: new Date() } }
    );

    ok(res, { ok: true, roomId });
  })
);

// 2. List user's active conversations
router.get(
  "/conversations",
  asyncHandler(async (req, res) => {
    const items = await req.db
      .collection("conversations")
      .find({ "participants.email": req.user.email })
      .sort({ lastMessageAt: -1 })
      .toArray();

    const normalized = items.map((c) => {
      const clearedAt = c?.clearedFor?.[req.user.email];
      const isCleared =
        clearedAt && c?.lastMessageAt && new Date(clearedAt) >= new Date(c.lastMessageAt);

      return {
        ...c,
        lastMessage: isCleared ? "" : c.lastMessage || "",
      };
    });

    ok(res, { conversations: normalized });
  })
);

// 3. Start or get existing conversation between a student and a teacher
router.post(
  "/conversations",
  asyncHandler(async (req, res) => {
    const peerEmail = String(req.body?.peerEmail || "").trim().toLowerCase();
    if (!peerEmail) throw badRequest("peerEmail is required");

    const peer = await req.db.collection("user").findOne(
      {
        email: { $regex: `^${escapeRegex(peerEmail)}$`, $options: "i" },
        disabled: { $ne: true },
      },
      { projection: { name: 1, email: 1, role: 1, department: 1 } }
    );

    if (!peer) throw badRequest("User not found");
    const peerRole = String(peer.role || "").trim().toLowerCase();
    if (peerRole === req.user.role) {
      throw forbidden("Chat is allowed only between a student and a teacher");
    }

    const cleanPeerEmail = peer.email.trim().toLowerCase();
    const sorted = [req.user.email, cleanPeerEmail].sort();
    const roomId = `chat_${sorted[0]}_${sorted[1]}`;

    let conv = await req.db.collection("conversations").findOne({ roomId });
    if (!conv) {
      conv = {
        roomId,
        participants: [
          { email: req.user.email, name: req.user.name, role: req.user.role },
          { email: cleanPeerEmail, name: peer.name, role: peerRole },
        ],
        lastMessage: "",
        lastMessageAt: new Date(),
        createdAt: new Date(),
      };
      await req.db.collection("conversations").insertOne(conv);
    }

    ok(res, { conversation: conv });
  })
);

// 4. Get message history for a room (excluding messages deleted for current user)
router.get(
  "/messages/:roomId",
  asyncHandler(async (req, res) => {
    const { roomId } = req.params;
    const conv = await req.db.collection("conversations").findOne({
      roomId,
      "participants.email": req.user.email,
    });
    if (!conv) throw forbidden("Not a participant of this conversation");

    const messages = await req.db
      .collection("messages")
      .find({
        roomId,
        deletedFor: { $ne: req.user.email },
      })
      .sort({ createdAt: 1 })
      .limit(100)
      .toArray();

    ok(res, { messages });
  })
);

module.exports = router;