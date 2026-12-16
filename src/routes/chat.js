const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");
const { asyncHandler, ok, badRequest, forbidden, notFound } = require("../http");

const router = express.Router();

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const escapeRegex = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function normalizeEmail(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase();
}

function isValidEmail(email) {
  return Boolean(email) && email.length <= 150 && EMAIL_REGEX.test(email);
}

function isValidRoomId(roomId) {
  return typeof roomId === "string" && roomId.trim().length >= 3 && roomId.trim().length <= 240;
}

// Helper: Verify logged-in user via header or session check
const requireUser = asyncHandler(async (req, res, next) => {
  const email = normalizeEmail(req.get("x-user-email"));
  if (!email) throw forbidden("User email header missing");
  if (!isValidEmail(email)) throw badRequest("Invalid user email header");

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

  req.user = { ...user, email: normalizeEmail(user.email), role };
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
      email: normalizeEmail(u.email),
      role: String(u.role || "").trim().toLowerCase(),
    }));

    ok(res, { contacts: normalized });
  })
);

// Delete a single message sent by the current user
router.delete(
  "/messages/:messageId",
  asyncHandler(async (req, res) => {
    const messageId = String(req.params.messageId || "").trim();
    if (!ObjectId.isValid(messageId)) {
      throw badRequest("Invalid messageId");
    }

    const _id = new ObjectId(messageId);
    const msg = await req.db.collection("messages").findOne({ _id });
    if (!msg) {
      throw notFound("Message not found");
    }

    if (normalizeEmail(msg.senderEmail) !== req.user.email) {
      throw forbidden("You can only delete your own messages");
    }

    await req.db.collection("messages").deleteOne({ _id });

    const io = req.app.get("io");
    if (io && msg.roomId) {
      io.to(msg.roomId).emit("chat:delete_message", {
        messageId,
        roomId: msg.roomId,
      });
    }

    ok(res, { ok: true, messageId });
  })
);

// Delete/clear chat only for the current user (other participant keeps their chat)
router.delete(
  "/conversations/:roomId",
  asyncHandler(async (req, res) => {
    const roomId = decodeURIComponent(String(req.params.roomId || "")).trim();
    if (!isValidRoomId(roomId)) {
      throw badRequest("Invalid roomId");
    }

    const conv = await req.db.collection("conversations").findOne({
      roomId,
      "participants.email": req.user.email,
    });
    if (!conv) {
      throw forbidden("Not a participant of this conversation");
    }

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
    const peerEmail = normalizeEmail(req.body?.peerEmail);
    if (!peerEmail) throw badRequest("peerEmail is required");
    if (!isValidEmail(peerEmail)) throw badRequest("Invalid peerEmail format");

    const peer = await req.db.collection("user").findOne(
      {
        email: { $regex: `^${escapeRegex(peerEmail)}$`, $options: "i" },
        disabled: { $ne: true },
      },
      { projection: { name: 1, email: 1, role: 1, department: 1 } }
    );

    if (!peer) throw notFound("User not found");
    const peerRole = String(peer.role || "").trim().toLowerCase();
    if (peerRole === req.user.role) {
      throw forbidden("Chat is allowed only between a student and a teacher");
    }

    const cleanPeerEmail = normalizeEmail(peer.email);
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
    const roomId = decodeURIComponent(String(req.params.roomId || "")).trim();
    if (!isValidRoomId(roomId)) {
      throw badRequest("Invalid roomId");
    }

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