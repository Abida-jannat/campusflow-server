const express = require("express");
const { getDb } = require("../db");
const { asyncHandler, ok, badRequest, validationError, conflict } = require("../http");

const router = express.Router();

const ALLOWED_ROLES = ["student", "teacher"];
const text = (value, max = 100) => (typeof value === "string" ? value.trim().slice(0, max) : "");

// POST /users - save a user profile (only whitelisted fields are stored).
router.post(
  "/",
  asyncHandler(async (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw badRequest("Request body must be a JSON object");
    }

    const name = text(req.body.name);
    const email = text(req.body.email, 200).toLowerCase();

    if (!name) throw validationError("Name is required", { name: "Name is required" });
    if (!/^\S+@\S+\.\S+$/.test(email)) throw validationError("A valid email is required", { email: "Invalid email" });

    const db = await getDb();
    const user = {
      name,
      email,
      role: ALLOWED_ROLES.includes(req.body.role) ? req.body.role : "student",
      department: text(req.body.department),
      semester: text(req.body.semester, 20),
      studentId: text(req.body.studentId, 50),
      createdAt: new Date(),
    };

    // Insert only if the email is new - no duplicate users.
    const result = await db.collection("users").updateOne({ email }, { $setOnInsert: user }, { upsert: true });
    if (result.upsertedCount === 0) throw conflict("User already exists");

    ok(res, { insertedId: result.upsertedId }, { status: 201, message: "User saved successfully" });
  })
);

module.exports = router;

