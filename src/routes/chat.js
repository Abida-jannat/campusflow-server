const express = require("express");
const { getDb } = require("../db");
const { asyncHandler, ok, badRequest, forbidden } = require("../http");

const router = express.Router();

// Helper: Verify logged-in user via header or session check
// (Matches your Better Auth / user email header pattern)
const requireUser = asyncHandler(async (req, res, next) => {
  const email = (req.get("x-user-email") || "").trim().toLowerCase();
  if (!email) throw forbidden("User email header missing");

  const db = await getDb();
  const user = await db.collection("user").findOne(
    { email },
    { projection: { name: 1, email: 1, role: 1, department: 1, studentId: 1, disabled: 1 } }
  );

  if (!user || user.disabled) throw forbidden("Access denied");
  if (!["student", "teacher"].includes(user.role)) {
    throw forbidden("Only students and teachers can use chat");
  }

  req.user = user;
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
        { role: targetRole, disabled: { $ne: true } },
        { projection: { name: 1, email: 1, role: 1, department: 1, studentId: 1 } }
      )
      .sort({ name: 1 })
      .toArray();

    ok(res, { contacts: users });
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

    ok(res, { conversations: items });
  })
);

// 3. Start or get existing conversation between a student and a teacher
router.post(
  "/conversations",
  asyncHandler(async (req, res) => {
    const peerEmail = String(req.body?.peerEmail || "").trim().toLowerCase();
    if (!peerEmail) throw badRequest("peerEmail is required");

    const peer = await req.db.collection("user").findOne(
      { email: peerEmail, disabled: { $ne: true } },
      { projection: { name: 1, email: 1, role: 1, department: 1 } }
    );

    if (!peer) throw badRequest("User not found");
    if (peer.role === req.user.role) {
      throw forbidden("Chat is allowed only between a student and a teacher");
    }

    const sorted = [req.user.email, peer.email].sort();
    const roomId = `chat_${sorted[0]}_${sorted[1]}`;

    let conv = await req.db.collection("conversations").findOne({ roomId });
    if (!conv) {
      conv = {
        roomId,
        participants: [
          { email: req.user.email, name: req.user.name, role: req.user.role },
          { email: peer.email, name: peer.name, role: peer.role },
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

// 4. Get message history for a room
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
      .find({ roomId })
      .sort({ createdAt: 1 })
      .limit(100)
      .toArray();

    ok(res, { messages });
  })
);

module.exports = router;