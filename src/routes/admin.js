const express = require("express");
const {
  asyncHandler,
  ok,
  ApiError,
  badRequest,
  notFound,
  conflict,
  validationError,
} = require("../http");
const { requireAdmin } = require("../admin/auth");
const {
  contains,
  exactly,
  parseId,
  pageParams,
  pageResult,
  q,
  textField,
  audit,
  userIdIn,
} = require("../admin/util");

const router = express.Router();
router.use(requireAdmin);

const ROLES = ["student", "teacher", "admin"];
const LISTINGS = { marketplace: "marketplace", "lost-found": "lost_found" };
const pct = (attended, total) => (total > 0 ? Math.round((attended / total) * 100) : 0);

/* ------------------------------ who am I ------------------------------ */

router.get(
  "/me",
  asyncHandler(async (req, res) => {
    ok(res, { admin: { name: req.admin.name, email: req.admin.email } });
  })
);

/* ------------------------------ overview ------------------------------ */

router.get(
  "/stats",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [roles, departments, attendance, counts, newUsers, suspended] = await Promise.all([
      db.collection("user").aggregate([{ $group: { _id: "$role", n: { $sum: 1 } } }]).toArray(),
      db
        .collection("user")
        .aggregate([
          { $match: { role: "student" } },
          { $group: { _id: "$department", n: { $sum: 1 } } },
          { $sort: { n: -1 } },
          { $limit: 6 },
        ])
        .toArray(),
      // Group by status and add up in JS: works on every MongoDB-compatible server.
      db.collection("attendance").aggregate([{ $group: { _id: "$status", n: { $sum: 1 } } }]).toArray(),
      Promise.all(
        ["courses", "announcements", "marketplace", "lost_found", "classSchedule", "attendance"].map((name) =>
          db.collection(name).countDocuments({})
        )
      ),
      db.collection("user").countDocuments({ createdAt: { $gte: since } }),
      db.collection("user").countDocuments({ disabled: true }),
    ]);

    const byRole = { student: 0, teacher: 0, admin: 0 };
    roles.forEach((r) => {
      if (r._id in byRole) byRole[r._id] = r.n;
    });
    const [courses, announcements, marketplace, lostFound, schedule, attendanceRecords] = counts;
    const byStatus = Object.fromEntries(attendance.map((a) => [a._id, a.n]));
    const att = {
      total: attendance.reduce((sum, a) => sum + a.n, 0),
      attended: (byStatus.present || 0) + (byStatus.late || 0),
    };

    ok(res, {
      users: { ...byRole, total: byRole.student + byRole.teacher + byRole.admin, newThisWeek: newUsers, suspended },
      courses,
      announcements,
      marketplace,
      lostFound,
      schedule,
      attendance: { records: attendanceRecords, percentage: pct(att.attended, att.total) },
      topDepartments: departments.map((d) => ({ department: d._id || "Not set", students: d.n })),
    });
  })
);

/* -------------------------------- users -------------------------------- */

router.get(
  "/users",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const paging = pageParams(req.query);
    const filter = {};

    const role = q(req.query.role);
    if (role) {
      if (!ROLES.includes(role)) throw validationError("Unknown role");
      filter.role = role;
    }
    const status = q(req.query.status);
    if (status === "suspended") filter.disabled = true;
    if (status === "active") filter.disabled = { $ne: true };

    const search = q(req.query.search);
    if (search) filter.$or = [{ name: contains(search) }, { email: contains(search) }, { studentId: contains(search) }];

    const [items, total] = await Promise.all([
      db
        .collection("user")
        .find(filter, { projection: { name: 1, email: 1, role: 1, department: 1, semester: 1, studentId: 1, disabled: 1, createdAt: 1 } })
        .sort({ createdAt: -1 })
        .skip(paging.skip)
        .limit(paging.limit)
        .toArray(),
      db.collection("user").countDocuments(filter),
    ]);

    ok(res, pageResult(items, total, paging));
  })
);

/** Would removing admin rights from / suspending `target` leave the system without an admin? */
async function assertNotLastAdmin(db, target) {
  const others = await db
    .collection("user")
    .countDocuments({ role: "admin", disabled: { $ne: true }, _id: { $ne: target._id } });
  if (others < 1) throw conflict("There must be at least one active administrator");
}

router.patch(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const _id = parseId(req.params.id);
    const body = req.body || {};

    const target = await db.collection("user").findOne({ _id });
    if (!target) throw notFound("User not found");

    const update = {};
    if (body.role !== undefined) {
      if (!ROLES.includes(body.role)) throw validationError("Role must be student, teacher or admin", { role: "invalid" });
      update.role = body.role;
    }
    if (body.disabled !== undefined) {
      if (typeof body.disabled !== "boolean") throw validationError("disabled must be true or false", { disabled: "invalid" });
      update.disabled = body.disabled;
    }
    for (const [key, max] of [["name", 100], ["department", 80], ["semester", 40], ["studentId", 50]]) {
      const value = textField(body, key, max);
      if (value !== undefined) update[key] = value;
    }
    if (update.name !== undefined && !update.name) throw validationError("Name cannot be empty", { name: "required" });
    if (Object.keys(update).length === 0) throw badRequest("Nothing to update");

    const losesAdminAccess =
      target.role === "admin" && !target.disabled && ((update.role && update.role !== "admin") || update.disabled === true);
    if (losesAdminAccess) {
      if (target.email === admin.email) throw conflict("You cannot remove your own admin access or suspend yourself");
      await assertNotLastAdmin(db, target);
    }

    await db.collection("user").updateOne({ _id }, { $set: { ...update, updatedAt: new Date() } });

    // Suspending someone also logs them out everywhere, right now.
    if (update.disabled === true) {
      await db.collection("session").deleteMany({ userId: userIdIn(_id) });
    }

    await audit(db, admin, "user.update", { id: _id, email: target.email }, update);
    ok(res, {}, { message: "User updated" });
  })
);

router.delete(
  "/users/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const _id = parseId(req.params.id);

    const target = await db.collection("user").findOne({ _id });
    if (!target) throw notFound("User not found");
    if (target.email === admin.email) throw conflict("You cannot delete your own account");
    if (target.role === "admin" && !target.disabled) await assertNotLastAdmin(db, target);

    await Promise.all([
      db.collection("account").deleteMany({ userId: userIdIn(_id) }),
      db.collection("session").deleteMany({ userId: userIdIn(_id) }),
      db.collection("notifications").deleteMany({ userId: target.email }),
    ]);
    await db.collection("user").deleteOne({ _id });

    await audit(db, admin, "user.delete", { id: _id, email: target.email }, { role: target.role });
    ok(res, {}, { message: "User deleted" });
  })
);

/* ------------------------------- courses ------------------------------- */

router.get(
  "/courses",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const paging = pageParams(req.query);
    const filter = {};

    const department = q(req.query.department, 80);
    if (department) filter.department = exactly(department);
    const semester = q(req.query.semester, 40);
    if (semester) filter.semester = semester;
    const search = q(req.query.search);
    if (search) filter.$or = [{ courseCode: contains(search) }, { courseName: contains(search) }, { teacher: contains(search) }];

    const [items, total] = await Promise.all([
      db.collection("courses").find(filter).sort({ courseCode: 1 }).skip(paging.skip).limit(paging.limit).toArray(),
      db.collection("courses").countDocuments(filter),
    ]);

    // How many students does each course reach? (students match by department + semester)
    const combos = [...new Map(items.map((c) => [`${c.department}|${c.semester}`, { department: c.department, semester: c.semester }])).values()];
    const counts = combos.length
      ? await db
          .collection("user")
          .aggregate([
            { $match: { role: "student", $or: combos } },
            { $group: { _id: { department: "$department", semester: "$semester" }, n: { $sum: 1 } } },
          ])
          .toArray()
      : [];
    const byCombo = new Map(counts.map((c) => [`${c._id.department}|${c._id.semester}`, c.n]));

    ok(
      res,
      pageResult(
        items.map((c) => ({ ...c, studentCount: byCombo.get(`${c.department}|${c.semester}`) || 0 })),
        total,
        paging
      )
    );
  })
);

router.patch(
  "/courses/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const _id = parseId(req.params.id);
    const body = req.body || {};

    const course = await db.collection("courses").findOne({ _id });
    if (!course) throw notFound("Course not found");

    const update = {};
    for (const [key, max] of [["courseName", 120], ["department", 80], ["semester", 40]]) {
      const value = textField(body, key, max);
      if (value !== undefined) {
        if (!value) throw validationError(`${key} cannot be empty`, { [key]: "required" });
        update[key] = value;
      }
    }
    if (body.credit !== undefined) {
      const credit = Number(body.credit);
      if (!Number.isFinite(credit) || credit < 0.5 || credit > 12) throw validationError("Credit must be between 0.5 and 12", { credit: "invalid" });
      update.credit = credit;
    }

    // Reassign the course to another teacher
    if (body.teacherEmail !== undefined) {
      const teacher = await db.collection("user").findOne({ email: String(body.teacherEmail).toLowerCase(), role: "teacher" });
      if (!teacher) throw validationError("That teacher does not exist", { teacherEmail: "not found" });
      update.teacher = teacher.name;
      update.teacherEmail = teacher.email;
    }

    if (Object.keys(update).length === 0) throw badRequest("Nothing to update");

    await db.collection("courses").updateOne({ _id }, { $set: { ...update, updatedAt: new Date() } });

    // Keep everything that points at the course consistent.
    const scheduleFields = {};
    for (const k of ["courseName", "department", "semester", "teacher", "teacherEmail"]) if (update[k] !== undefined) scheduleFields[k] = update[k];
    const tasks = [];
    if (Object.keys(scheduleFields).length) tasks.push(db.collection("classSchedule").updateMany({ courseCode: course.courseCode }, { $set: scheduleFields }));
    if (update.courseName !== undefined) {
      tasks.push(db.collection("announcements").updateMany({ courseCode: course.courseCode }, { $set: { courseName: update.courseName } }));
      tasks.push(db.collection("attendance").updateMany({ courseCode: course.courseCode }, { $set: { courseName: update.courseName } }));
    }
    await Promise.all(tasks);

    await audit(db, admin, "course.update", { id: _id, courseCode: course.courseCode }, update);
    ok(res, {}, { message: "Course updated" });
  })
);

router.delete(
  "/courses/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const _id = parseId(req.params.id);

    const course = await db.collection("courses").findOne({ _id });
    if (!course) throw notFound("Course not found");

    const force = req.query.force === "true";
    const attendanceCount = await db.collection("attendance").countDocuments({ courseCode: course.courseCode });
    if (attendanceCount > 0 && !force) {
      throw new ApiError(
        409,
        "CONFLICT",
        `This course has ${attendanceCount} attendance records. Deleting it would erase them. Confirm to delete anyway.`,
        { attendanceCount }
      );
    }

    await Promise.all([
      db.collection("classSchedule").deleteMany({ courseCode: course.courseCode }),
      db.collection("announcements").deleteMany({ courseCode: course.courseCode }),
      attendanceCount > 0 ? db.collection("attendance").deleteMany({ courseCode: course.courseCode }) : null,
    ]);
    await db.collection("courses").deleteOne({ _id });

    await audit(db, admin, "course.delete", { id: _id, courseCode: course.courseCode }, { attendanceErased: attendanceCount });
    ok(res, {}, { message: "Course deleted" });
  })
);

/* ---------------------------- announcements ---------------------------- */

router.get(
  "/announcements",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const paging = pageParams(req.query);
    const filter = {};
    const search = q(req.query.search);
    if (search) filter.$or = [{ message: contains(search) }, { courseCode: contains(search) }, { teacherName: contains(search) }, { teacher: contains(search) }];

    const [items, total] = await Promise.all([
      db.collection("announcements").find(filter).sort({ createdAt: -1 }).skip(paging.skip).limit(paging.limit).toArray(),
      db.collection("announcements").countDocuments(filter),
    ]);
    ok(res, pageResult(items, total, paging));
  })
);

router.delete(
  "/announcements/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const _id = parseId(req.params.id);
    const doc = await db.collection("announcements").findOne({ _id });
    if (!doc) throw notFound("Announcement not found");
    await db.collection("announcements").deleteOne({ _id });
    await audit(db, admin, "announcement.delete", { id: _id, courseCode: doc.courseCode }, { preview: String(doc.message || "").slice(0, 80) });
    ok(res, {}, { message: "Announcement deleted" });
  })
);

/* ----------------------- marketplace / lost & found ----------------------- */

function listingCollection(type) {
  const name = LISTINGS[type];
  if (!name) throw notFound("Unknown listing type");
  return name;
}

router.get(
  "/listings/:type",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const collection = listingCollection(req.params.type);
    const paging = pageParams(req.query);
    const filter = {};
    const search = q(req.query.search);
    if (search) filter.$or = [{ title: contains(search) }, { description: contains(search) }, { userEmail: contains(search) }, { userName: contains(search) }];

    const [items, total] = await Promise.all([
      db.collection(collection).find(filter).sort({ createdAt: -1 }).skip(paging.skip).limit(paging.limit).toArray(),
      db.collection(collection).countDocuments(filter),
    ]);
    ok(res, pageResult(items, total, paging));
  })
);

router.delete(
  "/listings/:type/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const collection = listingCollection(req.params.type);
    const _id = parseId(req.params.id);
    const doc = await db.collection(collection).findOne({ _id });
    if (!doc) throw notFound("Listing not found");
    await db.collection(collection).deleteOne({ _id });
    await audit(db, admin, "listing.delete", { id: _id, type: req.params.type }, { title: doc.title, owner: doc.userEmail });
    ok(res, {}, { message: "Listing removed" });
  })
);

/* ------------------------------- schedule ------------------------------- */

router.get(
  "/schedule",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const paging = pageParams(req.query, { defLimit: 30, maxLimit: 100 });
    const filter = {};
    const day = q(req.query.day, 20);
    if (day) filter.day = exactly(day);
    const department = q(req.query.department, 80);
    if (department) filter.department = exactly(department);
    const search = q(req.query.search);
    if (search) filter.$or = [{ courseCode: contains(search) }, { courseName: contains(search) }, { teacher: contains(search) }, { room: contains(search) }];

    const [items, total] = await Promise.all([
      db.collection("classSchedule").find(filter).sort({ day: 1, startTime: 1 }).skip(paging.skip).limit(paging.limit).toArray(),
      db.collection("classSchedule").countDocuments(filter),
    ]);
    ok(res, pageResult(items, total, paging));
  })
);

router.delete(
  "/schedule/:id",
  asyncHandler(async (req, res) => {
    const { db, admin } = req;
    const _id = parseId(req.params.id);
    const doc = await db.collection("classSchedule").findOne({ _id });
    if (!doc) throw notFound("Schedule entry not found");
    await db.collection("classSchedule").deleteOne({ _id });
    await audit(db, admin, "schedule.delete", { id: _id, courseCode: doc.courseCode }, { day: doc.day, startTime: doc.startTime });
    ok(res, {}, { message: "Schedule entry deleted" });
  })
);

/* --------------------------------- audit --------------------------------- */

router.get(
  "/audit",
  asyncHandler(async (req, res) => {
    const { db } = req;
    const paging = pageParams(req.query, { defLimit: 25, maxLimit: 100 });
    const [items, total] = await Promise.all([
      db.collection("admin_audit").find({}).sort({ at: -1 }).skip(paging.skip).limit(paging.limit).toArray(),
      db.collection("admin_audit").countDocuments({}),
    ]);
    ok(res, pageResult(items, total, paging));
  })
);

module.exports = router;
