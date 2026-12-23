import { readBody } from './body.mjs';
import { answerQuestion } from "./answers.mjs";
import { voiceResponse } from "./voice.mjs";
import {
  buildDaySlots,
  defaultTestDriveHours,
  isBookableTime,
  validateTestDriveHours,
} from "./schedule.mjs";
import {
  MAX_COMPARE,
  MAX_SIMILAR,
  compareVehicles,
  rankSimilar,
} from "./similar.mjs";
import { INSIGHT_PERIODS, buildInsights } from "./insights.mjs";
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
const fail = (status, message) => {
  throw Object.assign(new Error(message), { status });
};
const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const encode = (bytes) =>
  [...new Uint8Array(bytes)]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
const digest = async (s) =>
  encode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const text = (v, label, max = 200, required = true) => {
  if (typeof v !== "string" || (required && !v.trim()) || v.length > max)
    fail(400, `${label} is required and must be at most ${max} characters.`);
  return v.trim();
};
const decode = (rows) => rows.map((row) => JSON.parse(row.payload));
// Rows changed by a write; node:sqlite and D1 report this differently.
const changedRows = (result) =>
  Number(result?.changes ?? result?.meta?.changes ?? 0);
const isConstraintError = (error) => /UNIQUE|constraint/i.test(error.message);
// Lead activity timeline. Events are appended inside SQL so concurrent
// writers (staff edits, shopper changes) can never drop each other's events.
export const ACTIVITY_LIMIT = 200;
const activityEvent = (type, actor, details = {}) => ({
  id: id(),
  at: now(),
  type,
  actor,
  ...details,
});
const activityList =
  "json(COALESCE(json_extract(payload,'$.activity'),'[]'))";
// SQL expression for `base` with `count` events appended (each bound as a JSON
// parameter, in order), keeping only the newest ACTIVITY_LIMIT events.
const withActivity = (base = "payload", count = 1) => {
  const trim = Array.from(
    { length: count },
    (_, i) =>
      `CASE WHEN json_array_length(${activityList}) + ${count} - ${ACTIVITY_LIMIT} > ${i} THEN '$[0]' ELSE '$.none' END`,
  ).join(",");
  const values = Array.from({ length: count }, () => "'$[#]',json(?)").join(",");
  return `json_set(${base},'$.activity',json_insert(json_remove(${activityList},${trim}),${values}))`;
};
// Appends `event` to the appointment's lead only if the appointment write that
// carries `revision` actually landed, so batches stay all-or-nothing.
const appointmentActivity = (appointment, event) => [
  `UPDATE leads SET payload=${withActivity()} WHERE id=? AND EXISTS (SELECT 1 FROM appointments a WHERE a.id=? AND json_extract(a.payload,'$.revision')=?)`,
  [JSON.stringify(event), appointment.leadId, appointment.id, appointment.revision],
];
// Validates a requested test-drive start time against the booking rules.
function bookableTime(value, cfg) {
  const time = new Date(value);
  if (
    typeof value !== "string" ||
    Number.isNaN(+time) ||
    time <= new Date() ||
    +time > Date.now() + 90 * 86400000
  )
    fail(400, "Choose a future time within the next 90 days.");
  if (time.getUTCSeconds() !== 0 || time.getUTCMilliseconds() !== 0)
    fail(400, "Choose a time on the hour or half hour.");
  if (!isBookableTime(time, cfg))
    fail(
      400,
      "That time is outside our test-drive hours. Choose one of the available times.",
    );
  return time.toISOString();
}
// Appointments a shopper may still reschedule or cancel themselves.
const changeable = (appointment) =>
  ["requested", "confirmed"].includes(appointment.status) &&
  new Date(appointment.scheduledFor) > new Date();
async function leadForToken(db, token) {
  const leads = decode(
    await db.all(
      "SELECT payload FROM leads WHERE json_extract(payload,'$.trackingHash')=?",
      [await digest(text(token, "Request code", 100))],
    ),
  );
  if (!leads.length) fail(404, "Request not found. Check your request code.");
  return leads[0];
}
async function shopperAppointment(db, body) {
  const lead = await leadForToken(db, body.token);
  const appointment = decode(
    await db.all("SELECT payload FROM appointments WHERE id=? AND lead_id=?", [
      text(body.appointmentId, "Appointment", 100),
      lead.id,
    ]),
  )[0];
  if (!appointment) fail(404, "Test drive not found for this request code.");
  if (!changeable(appointment))
    fail(409, "This test drive can no longer be changed online. Please contact the dealership.");
  return appointment;
}
const defaultSettings = {
  name: "Northstar Auto",
  currency: "CAD",
  timezone: "America/Halifax",
  phone: "",
  address: "",
  supportEmail: "",
  hours: "Monday–Friday, 9 am–6 pm",
  testDriveHours: defaultTestDriveHours,
  demo: true,
};
async function settings(db) {
  const rows = await db.all("SELECT payload FROM settings WHERE id=?", [
    "dealership",
  ]);
  return {
    ...defaultSettings,
    ...(rows[0] ? JSON.parse(rows[0].payload) : {}),
  };
}
async function limited(db, key, max = 20) {
  const time = Date.now();
  await db.run(
    "INSERT INTO rate_limits(key,count,reset_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN reset_at < ? THEN 1 ELSE count+1 END, reset_at=CASE WHEN reset_at < ? THEN excluded.reset_at ELSE reset_at END",
    [key, time + 60000, time, time],
  );
  const rows = await db.all("SELECT count FROM rate_limits WHERE key=?", [key]);
  if (rows[0].count > max)
    fail(429, "Too many requests. Please try again in a minute.");
  await db.run("DELETE FROM rate_limits WHERE reset_at < ?", [time - 60000]);
}
// Derive session lookup hashes from the currently configured credentials so
// password/email rotation or disabling the account invalidates old sessions.
const staffConfigured = (env) => typeof env.ADMIN_EMAIL === "string" &&
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(env.ADMIN_EMAIL) &&
  typeof env.ADMIN_PASSWORD === "string" && env.ADMIN_PASSWORD.length >= 16 &&
  env.ADMIN_PASSWORD.length <= 300;
const sessionHash = (token, env) => digest(JSON.stringify([
  "northstar-session-v2", token, env.ADMIN_EMAIL.toLowerCase(), env.ADMIN_PASSWORD
]));
async function staff(request, db, env) {
  if (!staffConfigured(env)) return false;
  const cookie = request.headers
    .get("cookie")
    ?.match(/(?:^|; )northstar_session=([^;]+)/)?.[1];
  const token =
    request.headers.get("authorization")?.replace(/^Bearer /, "") || cookie;
  if (!token) return false;
  const rows = await db.all(
    "SELECT token FROM sessions WHERE token=? AND expires>?",
    [await sessionHash(token, env), Date.now()],
  );
  return rows.length > 0;
}
export const TRADE_IN_CONDITIONS = ["excellent", "good", "fair", "poor"];
// Optional trade-in described by the shopper. Only known fields are kept; no
// loan or payoff details are collected.
function tradeInInput(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value))
    fail(400, "Trade-in details are invalid.");
  const maxYear = new Date().getFullYear() + 1;
  const year = Number(value.year);
  if (!Number.isInteger(year) || year < 1950 || year > maxYear)
    fail(400, `Trade-in year must be between 1950 and ${maxYear}.`);
  const tradeIn = {
    year,
    make: text(value.make, "Trade-in make", 60),
    model: text(value.model, "Trade-in model", 60),
    mileage: null,
    condition: value.condition,
    vin: null,
    notes: text(value.notes ?? "", "Trade-in notes", 500, false),
  };
  if (value.mileage !== undefined && value.mileage !== null && value.mileage !== "") {
    const mileage = Number(value.mileage);
    if (!Number.isInteger(mileage) || mileage < 0 || mileage > 2000000)
      fail(400, "Trade-in mileage must be a whole number of kilometres.");
    tradeIn.mileage = mileage;
  }
  if (!TRADE_IN_CONDITIONS.includes(tradeIn.condition))
    fail(400, "Choose the trade-in's condition.");
  const vin = text(value.vin ?? "", "Trade-in VIN", 17, false).toUpperCase();
  if (vin) {
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin))
      fail(400, "A VIN has 17 letters and numbers (no I, O or Q).");
    tradeIn.vin = vin;
  }
  return tradeIn;
}
function vehicleInput(body, current = {}) {
  const v = { ...current, id: current.id || id() };
  for (const key of ["make", "model", "bodyType", "fuelType"])
    v[key] = text(body[key], key, 80);
  v.year = Number(body.year);
  v.price = Number(body.price);
  v.mileage = Number(body.mileage || 0);
  if (
    !Number.isInteger(v.year) ||
    v.year < 1900 ||
    v.year > new Date().getFullYear() + 2 ||
    !Number.isFinite(v.price) ||
    v.price <= 0 ||
    v.price > 10000000 ||
    !Number.isFinite(v.mileage) ||
    v.mileage < 0
  )
    fail(400, "Enter a valid year, price, and mileage.");
  v.description = text(body.description || "", "Description", 2000, false);
  v.imageUrl = text(body.imageUrl || "", "Image URL", 1000, false);
  if (v.imageUrl && !/^https:\/\//.test(v.imageUrl))
    fail(400, "Image URLs must use HTTPS.");
  v.inStock = body.inStock !== false;
  v.demo = body.demo === true;
  return v;
}
export async function handleApi(request, env, db) {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method;
  const origin = request.headers.get("origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").filter(Boolean);
  const native =
    origin === "https://localhost" || origin === "capacitor://localhost";
  const validOrigin =
    !origin || origin === url.origin || allowed.includes(origin) || native;
  const cors =
    origin && validOrigin
      ? {
          "Access-Control-Allow-Origin": origin,
          Vary: "Origin",
          "Access-Control-Allow-Credentials": "true",
        }
      : {};
  const finish = (response) => {
    const h = new Headers(response.headers);
    for (const [k, v] of Object.entries(cors)) h.set(k, v);
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "no-referrer");
    return new Response(response.body, { status: response.status, headers: h });
  };
  try {
    if (path === "/api/webhooks/twilio/voice")
      return finish(await voiceResponse(request, env, db, await settings(db)));
    if (!validOrigin) fail(403, "This origin is not allowed.");
    if (method === "OPTIONS")
      return finish(
        new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type,Authorization",
          },
        }),
      );
    let body = {};
    if (["POST", "PATCH", "DELETE"].includes(method)) {
      const raw = await readBody(request);
      if (raw.length > 32000) fail(413, "Request is too large.");
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        fail(400, "Invalid JSON.");
      }
      if (!body || Array.isArray(body) || typeof body !== "object")
        fail(400, "Invalid request body.");
    }
    const ip =
      request.headers.get("cf-connecting-ip") ||
      request.headers.get("x-real-ip") ||
      "local";
    if (method !== "GET") await limited(db, `write:${ip}`, 60);
    if (path === "/api/config" && method === "GET")
      return finish(
        json({
          ...(await settings(db)),
          aiMode: "guided",
          staffConfigured: staffConfigured(env),
        }),
      );
    if (path === "/api/auth/login" && method === "POST") {
      await limited(db, `login:${ip}`, 5);
      await limited(db, "login:owner-global", 30);
      if (!staffConfigured(env))
        fail(503, "Staff access has not been configured by the owner.");
      const email = text(body.email, "Email", 200).toLowerCase(),
        password = text(body.password, "Password", 300);
      const a = await digest(password),
        b = await digest(env.ADMIN_PASSWORD);
      let mismatch = 0;
      for (let i = 0; i < a.length; i++)
        mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
      if (email !== env.ADMIN_EMAIL.toLowerCase() || mismatch)
        fail(401, "Email or password is incorrect.");
      const token = id() + id();
      await db.run("DELETE FROM sessions WHERE expires < ?", [Date.now()]);
      await db.run("INSERT INTO sessions(token,expires) VALUES(?,?)", [
        await sessionHash(token, env),
        Date.now() + 8 * 3600000,
      ]);
      return finish(
        json({ ok: true, ...(native ? { token } : {}) }, 200, {
          "Set-Cookie": `northstar_session=${token}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=28800${url.protocol === "https:" ? "; Secure" : ""}`,
        }),
      );
    }
    if (path === "/api/auth/session" && method === "GET")
      return finish(json({ authenticated: await staff(request, db, env) }));
    if (path === "/api/auth/logout" && method === "POST") {
      const token =
        request.headers.get("authorization")?.replace(/^Bearer /, "") ||
        request.headers
          .get("cookie")
          ?.match(/(?:^|; )northstar_session=([^;]+)/)?.[1];
      if (token && staffConfigured(env))
        await db.run("DELETE FROM sessions WHERE token=?", [
          await sessionHash(token, env),
        ]);
      return finish(
        json({ ok: true }, 200, {
          "Set-Cookie":
            "northstar_session=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0",
        }),
      );
    }
    if (path.startsWith("/api/admin/") && !(await staff(request, db, env)))
      fail(401, "Please sign in to continue.");
    const similarMatch = path.match(/^\/api\/inventory\/([^/]+)\/similar$/);
    if (similarMatch && method === "GET") {
      const raw = url.searchParams.get("limit");
      const limit = raw === null ? 3 : Number(raw);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SIMILAR)
        fail(400, `Choose a limit between 1 and ${MAX_SIMILAR}.`);
      const vehicles = decode(await db.all("SELECT payload FROM vehicles"));
      let vehicleId;
      try {
        vehicleId = decodeURIComponent(similarMatch[1]);
      } catch {
        fail(404, "Vehicle not found.");
      }
      const base = vehicles.find((v) => v.id === vehicleId);
      if (!base) fail(404, "Vehicle not found.");
      return finish(
        json({ vehicleId: base.id, similar: rankSimilar(base, vehicles, limit) }),
      );
    }
    if (path === "/api/compare" && method === "GET") {
      const ids = (url.searchParams.get("ids") || "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      if (ids.length < 2 || ids.length > MAX_COMPARE || new Set(ids).size !== ids.length)
        fail(400, `Choose 2 to ${MAX_COMPARE} different vehicles to compare.`);
      const vehicles = decode(await db.all("SELECT payload FROM vehicles"));
      const chosen = ids.map((vid) => vehicles.find((v) => v.id === vid));
      if (chosen.some((v) => !v))
        fail(404, "One of these vehicles is no longer listed.");
      return finish(json(compareVehicles(chosen)));
    }
    if (path === "/api/inventory" && method === "GET")
      return finish(
        json({
          vehicles: decode(
            await db.all("SELECT payload FROM vehicles ORDER BY id"),
          ),
        }),
      );
    if (path === "/api/availability" && method === "GET") {
      const cfg = await settings(db);
      const date = url.searchParams.get("date") || "";
      const probe = buildDaySlots(date, cfg, new Set());
      const taken = new Set();
      if (probe.slots.length) {
        const rows = await db.all(
          "SELECT scheduled_for FROM appointments WHERE status IN ('requested','confirmed') AND scheduled_for >= ? AND scheduled_for <= ?",
          [probe.slots[0].start, probe.slots[probe.slots.length - 1].start],
        );
        for (const row of rows) taken.add(row.scheduled_for);
      }
      return finish(json(buildDaySlots(date, cfg, taken)));
    }
    if (path === "/api/chat" && method === "POST") {
      await limited(db, `chat:${ip}`, 12);
      const message = text(body.message, "Message", 1500),
        cfg = await settings(db);
      const inventory = decode(
        await db.all("SELECT payload FROM vehicles"),
      ).filter((v) => v.inStock);
      return finish(json(await answerQuestion(message, env, inventory, cfg)));
    }
    if (path === "/api/inquiries" && method === "POST") {
      await limited(db, `inquiry:${ip}`, 8);
      const name = text(body.name, "Name", 100),
        email = text(body.email, "Email", 200),
        phone = text(body.phone || "", "Phone", 30, false),
        message = text(body.message, "Message", 2000);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        fail(400, "Enter a valid email address.");
      if (phone && !/^\+?[\d\s()-]{7,30}$/.test(phone))
        fail(400, "Enter a valid phone number.");
      let vehicle = null;
      if (body.vehicleId) {
        vehicle = decode(
          await db.all("SELECT payload FROM vehicles WHERE id=?", [
            text(body.vehicleId, "Vehicle", 100),
          ]),
        )[0];
        if (!vehicle?.inStock)
          fail(409, "This vehicle is no longer available.");
      }
      const lead = {
        id: id(),
        name,
        email,
        phone,
        message,
        vehicleId: vehicle?.id || null,
        vehicleName: vehicle
          ? `${vehicle.year} ${vehicle.make} ${vehicle.model}`
          : null,
        status: "new",
        consent: body.consent === true,
        tradeIn: tradeInInput(body.tradeIn),
        createdAt: now(),
        notes: "",
      };
      const token = id() + id();
      lead.trackingHash = await digest(token);
      lead.activity = [
        activityEvent("created", "shopper", {
          source: "web",
          hasTradeIn: Boolean(lead.tradeIn),
        }),
      ];
      const queries = [];
      let appointment = null;
      if (body.scheduledFor) {
        if (!vehicle) fail(400, "Choose a vehicle for your test drive.");
        const scheduledFor = bookableTime(body.scheduledFor, await settings(db));
        appointment = {
          id: id(),
          leadId: lead.id,
          vehicleId: vehicle.id,
          vehicleName: lead.vehicleName,
          name,
          scheduledFor,
          status: "requested",
          createdAt: now(),
        };
        lead.activity.push(
          activityEvent("appointment_requested", "shopper", {
            appointmentId: appointment.id,
            scheduledFor,
          }),
        );
        queries.push([
          "INSERT INTO appointments(id,lead_id,scheduled_for,status,payload) VALUES(?,?,?,?,?)",
          [
            appointment.id,
            lead.id,
            appointment.scheduledFor,
            "requested",
            JSON.stringify(appointment),
          ],
        ]);
      }
      queries.unshift([
        "INSERT INTO leads(id,payload,created_at) VALUES(?,?,?)",
        [lead.id, JSON.stringify(lead), lead.createdAt],
      ]);
      try {
        await db.batch(queries);
      } catch (error) {
        if (isConstraintError(error))
          fail(
            409,
            "That time has just been requested. Please choose another time.",
          );
        throw error;
      }
      return finish(
        json(
          {
            id: lead.id,
            trackingToken: token,
            appointment,
            message:
              "Your request has been saved. Staff must confirm test-drive requests.",
          },
          201,
        ),
      );
    }
    if (path === "/api/request/status" && method === "POST") {
      const lead = await leadForToken(db, body.token);
      const appointments = decode(
        await db.all(
          "SELECT payload FROM appointments WHERE lead_id=? ORDER BY scheduled_for",
          [lead.id],
        ),
      ).map((appointment) => ({
        ...appointment,
        changeable: changeable(appointment),
      }));
      return finish(
        json({
          status: lead.status,
          vehicleName: lead.vehicleName,
          createdAt: lead.createdAt,
          tradeIn: lead.tradeIn || null,
          appointments,
        }),
      );
    }
    if (path === "/api/request/reschedule" && method === "POST") {
      await limited(db, `reschedule:${ip}`, 10);
      const appointment = await shopperAppointment(db, body);
      const scheduledFor = bookableTime(body.scheduledFor, await settings(db));
      if (scheduledFor === appointment.scheduledFor)
        fail(400, "Choose a different time from your current booking.");
      const prior = appointment.status;
      const updated = {
        ...appointment,
        scheduledFor,
        // Any change needs staff to confirm the new time again.
        status: "requested",
        previousScheduledFor: appointment.scheduledFor,
        rescheduledAt: now(),
        rescheduleCount: (appointment.rescheduleCount || 0) + 1,
        revision: id(),
      };
      let result;
      try {
        [result] = await db.batch([
          [
            "UPDATE appointments SET scheduled_for=?,status=?,payload=? WHERE id=? AND status=? AND scheduled_for=?",
            [scheduledFor, "requested", JSON.stringify(updated), appointment.id, prior, appointment.scheduledFor],
          ],
          appointmentActivity(
            updated,
            activityEvent("appointment_rescheduled", "shopper", {
              appointmentId: appointment.id,
              from: appointment.scheduledFor,
              scheduledFor,
              priorStatus: prior,
            }),
          ),
        ]);
      } catch (error) {
        if (isConstraintError(error))
          fail(409, "That time has just been requested. Please choose another time.");
        throw error;
      }
      if (!changedRows(result))
        fail(409, "This test drive was just updated. Check its status and try again.");
      return finish(json({ appointment: { ...updated, changeable: true } }));
    }
    if (path === "/api/request/cancel" && method === "POST") {
      await limited(db, `reschedule:${ip}`, 10);
      const appointment = await shopperAppointment(db, body);
      const updated = {
        ...appointment,
        status: "cancelled",
        cancelledBy: "shopper",
        cancelledAt: now(),
        revision: id(),
      };
      const [result] = await db.batch([
        [
          "UPDATE appointments SET status=?,payload=? WHERE id=? AND status=?",
          ["cancelled", JSON.stringify(updated), appointment.id, appointment.status],
        ],
        appointmentActivity(
          updated,
          activityEvent("appointment_cancelled", "shopper", {
            appointmentId: appointment.id,
            scheduledFor: appointment.scheduledFor,
            from: appointment.status,
          }),
        ),
      ]);
      if (!changedRows(result))
        fail(409, "This test drive was just updated. Check its status and try again.");
      return finish(json({ appointment: { ...updated, changeable: false } }));
    }
    if (path === "/api/request/delete" && method === "POST") {
      const token = text(body.token, "Request code", 100);
      const rows = await db.all(
        "SELECT id FROM leads WHERE json_extract(payload,'$.trackingHash')=?",
        [await digest(token)],
      );
      if (!rows.length) fail(404, "Request not found.");
      await db.batch([
        ["DELETE FROM appointments WHERE lead_id=?", [rows[0].id]],
        ["DELETE FROM leads WHERE id=?", [rows[0].id]],
      ]);
      return finish(json({ ok: true }));
    }
    if (path === "/api/admin/overview" && method === "GET") {
      const leads = decode(
        await db.all("SELECT payload FROM leads ORDER BY created_at DESC"),
      ).map(({ trackingHash, ...lead }) => lead);
      return finish(
        json({
          leads,
          appointments: decode(
            await db.all(
              "SELECT payload FROM appointments ORDER BY scheduled_for",
            ),
          ),
          vehicles: decode(await db.all("SELECT payload FROM vehicles")),
          settings: await settings(db),
        }),
      );
    }
    if (path === "/api/admin/insights" && method === "GET") {
      const raw = url.searchParams.get("days");
      const days = raw === null ? 30 : Number(raw);
      if (!INSIGHT_PERIODS.includes(days))
        fail(400, `Choose a period of ${INSIGHT_PERIODS.join(", ")} days.`);
      return finish(
        json(
          buildInsights({
            leads: decode(await db.all("SELECT payload FROM leads")),
            appointments: decode(await db.all("SELECT payload FROM appointments")),
            vehicles: decode(await db.all("SELECT payload FROM vehicles")),
            days,
          }),
        ),
      );
    }
    if (path === "/api/admin/settings" && method === "PATCH") {
      const cfg = await settings(db);
      for (const k of ["name", "address", "phone", "supportEmail", "hours"])
        if (body[k] !== undefined) cfg[k] = text(body[k], k, 300, k === "name");
      if (body.currency !== undefined) {
        if (!["CAD", "USD", "GBP", "EUR", "INR"].includes(body.currency))
          fail(400, "Unsupported currency.");
        cfg.currency = body.currency;
      }
      if (body.testDriveHours !== undefined)
        cfg.testDriveHours = validateTestDriveHours(body.testDriveHours);
      if (body.demo !== undefined) cfg.demo = body.demo === true;
      await db.run(
        "INSERT INTO settings(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
        ["dealership", JSON.stringify(cfg)],
      );
      return finish(json({ settings: cfg }));
    }
    if (path === "/api/admin/inventory" && method === "POST") {
      const v = vehicleInput(body);
      await db.run("INSERT INTO vehicles(id,payload) VALUES(?,?)", [
        v.id,
        JSON.stringify(v),
      ]);
      return finish(json({ vehicle: v }, 201));
    }
    const vehicleMatch = path.match(/^\/api\/admin\/inventory\/([^/]+)$/);
    if (vehicleMatch && method === "PATCH") {
      const current = decode(
        await db.all("SELECT payload FROM vehicles WHERE id=?", [
          vehicleMatch[1],
        ]),
      )[0];
      if (!current) fail(404, "Vehicle not found.");
      const v = vehicleInput({ ...current, ...body }, current);
      await db.run("UPDATE vehicles SET payload=? WHERE id=?", [
        JSON.stringify(v),
        v.id,
      ]);
      return finish(json({ vehicle: v }));
    }
    const leadMatch = path.match(/^\/api\/admin\/leads\/([^/]+)$/);
    if (leadMatch && method === "PATCH") {
      const lead = decode(
        await db.all("SELECT payload FROM leads WHERE id=?", [leadMatch[1]]),
      )[0];
      if (!lead) fail(404, "Lead not found.");
      if (body.status !== undefined) {
        if (
          !["new", "contacted", "qualified", "won", "closed"].includes(
            body.status,
          )
        )
          fail(400, "Invalid status.");
      }
      // Only the edited fields are written, so concurrent activity is kept.
      const fields = { updatedAt: now() };
      const events = [];
      if (body.status !== undefined && body.status !== lead.status) {
        fields.status = body.status;
        events.push(
          activityEvent("status_changed", "staff", {
            from: lead.status,
            to: body.status,
          }),
        );
      }
      if (body.notes !== undefined) {
        const notes = text(body.notes, "Notes", 5000, false);
        if (notes !== (lead.notes || "")) {
          fields.notes = notes;
          events.push(
            activityEvent("notes_updated", "staff", {
              preview: notes.slice(0, 200),
              length: notes.length,
            }),
          );
        }
      }
      const keys = Object.keys(fields);
      const updated = `json_set(payload,${keys.map((k) => `'$.${k}',?`).join(",")})`;
      await db.run(
        `UPDATE leads SET payload=${events.length ? withActivity(updated, events.length) : updated} WHERE id=?`,
        [
          ...keys.map((k) => fields[k]),
          ...events.map((event) => JSON.stringify(event)),
          lead.id,
        ],
      );
      const saved = decode(
        await db.all("SELECT payload FROM leads WHERE id=?", [lead.id]),
      )[0];
      if (!saved) fail(404, "Lead not found.");
      const { trackingHash, ...safe } = saved;
      return finish(json({ lead: safe }));
    }
    if (leadMatch && method === "DELETE") {
      await db.batch([
        ["DELETE FROM appointments WHERE lead_id=?", [leadMatch[1]]],
        ["DELETE FROM leads WHERE id=?", [leadMatch[1]]],
      ]);
      return finish(json({ ok: true }));
    }
    const appointmentMatch = path.match(
      /^\/api\/admin\/appointments\/([^/]+)$/,
    );
    if (appointmentMatch && method === "PATCH") {
      const appointment = decode(
        await db.all("SELECT payload FROM appointments WHERE id=?", [
          appointmentMatch[1],
        ]),
      )[0];
      if (!appointment) fail(404, "Appointment not found.");
      const transitions = {
        requested: ["confirmed", "cancelled"],
        confirmed: ["completed", "cancelled"],
        cancelled: [],
        completed: [],
      };
      if (!transitions[appointment.status]?.includes(body.status))
        fail(409, "This appointment cannot move to that status.");
      if (
        body.status === "confirmed" &&
        new Date(appointment.scheduledFor) <= new Date()
      )
        fail(400, "A past appointment cannot be confirmed.");
      const prior = appointment.status;
      appointment.status = body.status;
      appointment.revision = id();
      const [result] = await db.batch([
        [
          "UPDATE appointments SET status=?,payload=? WHERE id=? AND status=?",
          [
            appointment.status,
            JSON.stringify(appointment),
            appointment.id,
            prior,
          ],
        ],
        appointmentActivity(
          appointment,
          activityEvent("appointment_" + body.status, "staff", {
            appointmentId: appointment.id,
            scheduledFor: appointment.scheduledFor,
            from: prior,
          }),
        ),
      ]);
      if (!changedRows(result))
        fail(409, "This test drive was just updated. Refresh and try again.");
      return finish(json({ appointment }));
    }
    if (path === "/api/admin/seed" && method === "POST") {
      const cfg = await settings(db);
      if (!cfg.demo)
        fail(403, "Sample inventory is disabled outside demo mode.");
      const examples = [
        ["Toyota", "RAV4", "SUV", "Hybrid", 39250, 8200],
        ["Honda", "Civic", "Sedan", "Gasoline", 28900, 14200],
        ["Mazda", "CX-30", "SUV", "Gasoline", 34120, 5600],
        ["Tesla", "Model 3", "Sedan", "Electric", 48990, 3200],
      ];
      await db.batch(
        examples.map((x, i) => {
          const v = {
            id: `sample-${i}`,
            make: x[0],
            model: x[1],
            bodyType: x[2],
            fuelType: x[3],
            price: x[4],
            mileage: x[5],
            year: 2025,
            inStock: true,
            demo: true,
            imageUrl:
              i === 3
                ? "https://upload.wikimedia.org/wikipedia/commons/b/ba/Tesla_Model_3_%282023%29%2C_long_range%2C_Japan%2C_front.jpg"
                : "",
            description:
              "Sample listing for exploring the app. Replace with your dealership’s verified inventory before launch." + (i === 3 ? " Illustrative 2023 model photo: Kazyakuruma / Wikimedia Commons, CC0." : ""),
          };
          return [
            "INSERT INTO vehicles(id,payload) VALUES(?,?) ON CONFLICT(id) DO NOTHING",
            [v.id, JSON.stringify(v)],
          ];
        }),
      );
      return finish(json({ ok: true }));
    }
    fail(404, "Endpoint not found.");
  } catch (error) {
    if (!error.status) console.error("API failure:", error.message);
    return finish(
      json(
        {
          error: error.status
            ? error.message
            : "The request could not be completed. Please try again.",
        },
        error.status || 500,
      ),
    );
  }
}
