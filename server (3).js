import express from "express";
import pg from "pg";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const {
  DATABASE_URL,
  STACK_PROJECT_ID,
  STACK_PUBLISHABLE_CLIENT_KEY,
  ANTHROPIC_API_KEY,
  ANTHROPIC_MODEL = "claude-haiku-4-5-20251001",
  MAX_AI_PER_DAY = "200",
  INTAKE_KEY = "",
  STAFF_EMAILS = "",
  PORT = 3000,
} = process.env;

for (const [name, value] of Object.entries({ DATABASE_URL, STACK_PROJECT_ID, STACK_PUBLISHABLE_CLIENT_KEY })) {
  if (!value) {
    console.error(`Missing environment variable: ${name}`);
    process.exit(1);
  }
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});

const jwks = createRemoteJWKSet(
  new URL(`https://api.stack-auth.com/api/v1/projects/${STACK_PROJECT_ID}/.well-known/jwks.json`)
);

const bootstrapStaff = STAFF_EMAILS.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

const app = express();
app.use(express.json({ limit: "200kb" }));

const __dirname = dirname(fileURLToPath(import.meta.url));

// Only index.html is served to the browser. Nothing else in the folder is exposed.
app.get("/", (req, res) => res.sendFile(join(__dirname, "index.html")));

/* ---------- auth ---------- */

async function authenticate(req, res, next) {
  const header = req.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Not signed in." });

  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwks, { audience: STACK_PROJECT_ID }));
  } catch {
    return res.status(401).json({ error: "Your session has expired. Sign in again." });
  }

  const userId = payload.sub;
  const { rows } = await pool.query(
    `SELECT email FROM neon_auth.users_sync WHERE id = $1 AND deleted_at IS NULL`,
    [userId]
  );
  const email = (rows[0]?.email || payload.email || "").toLowerCase();

  // A user is staff if they are in the staff table, or in the STAFF_EMAILS bootstrap list.
  const staffRow = await pool.query(`SELECT 1 FROM staff WHERE user_id = $1`, [userId]);
  let isStaff = staffRow.rowCount > 0;

  if (!isStaff && email && bootstrapStaff.includes(email)) {
    await pool.query(
      `INSERT INTO staff (user_id, email) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`,
      [userId, email]
    );
    isStaff = true;
  }

  req.user = { id: userId, email, isStaff };
  res.set("Cache-Control", "private, no-store");
  next();
}

const staffOnly = (req, res, next) =>
  req.user.isStaff ? next() : res.status(403).json({ error: "Staff only." });

/* ---------- claude ---------- */

const aiCap = Math.max(0, parseInt(MAX_AI_PER_DAY, 10) || 0);
let aiDay = "";
let aiCount = 0;

function underDailyCap() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== aiDay) { aiDay = today; aiCount = 0; }
  if (aiCount >= aiCap) return false;
  aiCount++;
  return true;
}

async function triage(subject, body) {
  if (!ANTHROPIC_API_KEY) return {};
  if (!underDailyCap()) {
    console.warn(`Daily Claude cap of ${aiCap} reached. Ticket saved without analysis.`);
    return {};
  }

  const prompt = `Read this support ticket and return ONLY a JSON object. No prose, no markdown fences.

"category": one of "Access","Hardware","Software","Network","Billing","Other"
"priority": one of "urgent","high","normal","low"
"summary": one or two sentences on what the customer actually needs
"reply": a short warm first reply to the customer, signed "Support"

Ticket:
${subject ? subject + "\n\n" : ""}${body}`;

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: 1000,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) {
      console.error("Anthropic returned", res.status, (await res.text()).slice(0, 300));
      return {};
    }
    const data = await res.json();
    const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n");
    return JSON.parse(text.replace(/```json/gi, "").replace(/```/g, "").trim());
  } catch (err) {
    console.error("Triage failed:", err.message);
    return {};
  }
}

/* ---------- api ---------- */

app.get("/api/config", (req, res) => {
  res.json({ projectId: STACK_PROJECT_ID, publishableClientKey: STACK_PUBLISHABLE_CLIENT_KEY });
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, ai: Boolean(ANTHROPIC_API_KEY) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/me", authenticate, (req, res) => res.json(req.user));

app.get("/api/tickets", authenticate, async (req, res, next) => {
  try {
    const { rows } = req.user.isStaff
      ? await pool.query(`SELECT * FROM tickets ORDER BY created_at DESC LIMIT 500`)
      : await pool.query(
          `SELECT id, ref, subject, body, status, priority, category, created_at, updated_at
             FROM tickets WHERE owner_id = $1 OR lower(owner_email) = $2
            ORDER BY created_at DESC LIMIT 200`,
          [req.user.id, req.user.email]
        );
    res.json(rows);
  } catch (err) { next(err); }
});

app.post("/api/tickets", authenticate, async (req, res, next) => {
  try {
    const subject = String(req.body.subject || "").trim().slice(0, 200);
    const body = String(req.body.body || "").trim().slice(0, 20000);
    if (!body) return res.status(400).json({ error: "The message cannot be empty." });

    const ai = await triage(subject, body);
    const priority = ["urgent", "high", "normal", "low"].includes(ai.priority) ? ai.priority : "normal";

    const { rows } = await pool.query(
      `INSERT INTO tickets (owner_id, owner_email, subject, body, category, priority, ai_summary, ai_reply)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        req.user.id,
        req.user.email,
        subject || body.slice(0, 60),
        body,
        ai.category || "Other",
        priority,
        ai.summary || null,
        ai.reply || null,
      ]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

app.patch("/api/tickets/:id/status", authenticate, staffOnly, async (req, res, next) => {
  try {
    const status = String(req.body.status || "");
    if (!["new", "progress", "waiting", "resolved"].includes(status)) {
      return res.status(400).json({ error: "That is not a valid status." });
    }
    const { rows } = await pool.query(
      `UPDATE tickets SET status = $1 WHERE id = $2 RETURNING *`,
      [status, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "No such ticket." });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

async function canSeeTicket(user, ticketId) {
  if (user.isStaff) return true;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM tickets WHERE id = $1 AND (owner_id = $2 OR lower(owner_email) = $3)`,
    [ticketId, user.id, user.email]
  );
  return rowCount > 0;
}

app.get("/api/tickets/:id/notes", authenticate, async (req, res, next) => {
  try {
    if (!(await canSeeTicket(req.user, req.params.id))) {
      return res.status(404).json({ error: "No such ticket." });
    }
    const { rows } = await pool.query(
      `SELECT id, author, is_staff, body, created_at FROM ticket_notes
        WHERE ticket_id = $1 ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

app.post("/api/tickets/:id/notes", authenticate, async (req, res, next) => {
  try {
    if (!(await canSeeTicket(req.user, req.params.id))) {
      return res.status(404).json({ error: "No such ticket." });
    }
    const body = String(req.body.body || "").trim().slice(0, 10000);
    if (!body) return res.status(400).json({ error: "The reply cannot be empty." });

    const { rows } = await pool.query(
      `INSERT INTO ticket_notes (ticket_id, author, is_staff, body)
       VALUES ($1,$2,$3,$4) RETURNING id, author, is_staff, body, created_at`,
      [req.params.id, req.user.email, req.user.isStaff, body]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

/* ---------- intake from other tools ---------- */
// Google Sheets, Notion, Zapier, or anything that can send an HTTP request.
// POST /api/intake
//   header: x-intake-key: <INTAKE_KEY>
//   body:   { "email": "customer@example.com", "subject": "...", "body": "..." }

app.post("/api/intake", async (req, res, next) => {
  if (!INTAKE_KEY) return res.status(503).json({ error: "Intake is switched off." });
  if (req.get("x-intake-key") !== INTAKE_KEY) return res.status(401).json({ error: "Bad intake key." });

  try {
    const email = String(req.body.email || "").trim().toLowerCase().slice(0, 320);
    const subject = String(req.body.subject || "").trim().slice(0, 200);
    const body = String(req.body.body || "").trim().slice(0, 20000);
    if (!email || !body) return res.status(400).json({ error: "An email and a message are both needed." });

    // If that customer already has an account, tie the ticket to it so they can see it.
    const { rows: users } = await pool.query(
      `SELECT id FROM neon_auth.users_sync WHERE lower(email) = $1 AND deleted_at IS NULL LIMIT 1`,
      [email]
    );

    const ai = await triage(subject, body);
    const priority = ["urgent", "high", "normal", "low"].includes(ai.priority) ? ai.priority : "normal";

    // Use the date the sheet or page gives us, if it is a real date. Otherwise use now.
    let created = null;
    if (req.body.created_at) {
      const parsed = new Date(req.body.created_at);
      if (!Number.isNaN(parsed.getTime())) created = parsed.toISOString();
    }

    const { rows } = await pool.query(
      `INSERT INTO tickets (owner_id, owner_email, subject, body, category, priority, ai_summary, ai_reply, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9::timestamptz, now())) RETURNING ref`,
      [
        users[0]?.id || null,
        email,
        subject || body.slice(0, 60),
        body,
        ai.category || "Other",
        priority,
        ai.summary || null,
        ai.reply || null,
        created,
      ]
    );
    res.status(201).json({ ref: rows[0].ref });
  } catch (err) { next(err); }
});

app.get("/api/intake/statuses", async (req, res, next) => {
  if (!INTAKE_KEY) return res.status(503).json({ error: "Intake is switched off." });
  if (req.get("x-intake-key") !== INTAKE_KEY) return res.status(401).json({ error: "Bad intake key." });
  try {
    const { rows } = await pool.query(
      `SELECT ref, status FROM tickets ORDER BY created_at DESC LIMIT 1000`
    );
    res.json(rows);
  } catch (err) { next(err); }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

app.listen(PORT, () => console.log(`Support desk listening on ${PORT}`));
