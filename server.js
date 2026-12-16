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
  PROJECT_START = "2026-12-14",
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

async function summarise(title, problem, solution) {
  if (!ANTHROPIC_API_KEY) return {};
  if (!underDailyCap()) {
    console.warn(`Daily Claude cap of ${aiCap} reached. Ticket saved without analysis.`);
    return {};
  }

  const prompt = `You are helping a small engineering team read their own work tickets.
Return ONLY a JSON object. No prose, no markdown fences.

"summary": one or two plain sentences on what this ticket actually changes
"risk": one sentence on the most likely thing to go wrong, or what to check first

Ticket title: ${title}

Problem:
${problem}

Planned solution:
${solution}`;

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

const STATUS_VALUES = ["Pending", "In progress", "Need to check", "Need access", "Blocked", "Done"];

function parseRelatedLinks(value) {
  if (value == null) return { links: [] };
  if (!Array.isArray(value)) return { error: "Related resources must be a list." };
  if (value.length > 20) return { error: "A task can have up to 20 related resources." };
  const links = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== "object") return { error: "Invalid related resource." };
    const type = String(item.type || "url").trim();
    const label = String(item.label || "").trim().slice(0, 120);
    if (!label) return { error: "Every related resource needs a label." };
    if (type === "url") {
      let parsed;
      try { parsed = new URL(String(item.url || "").trim()); } catch { return { error: "A related URL is invalid." }; }
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return { error: "Related URLs must be public HTTP or HTTPS links." };
      if (seen.has(parsed.href)) continue;
      seen.add(parsed.href);
      links.push({ type: "url", label, url: parsed.href });
    } else if (type === "library") {
      const reference = String(item.reference || "").trim().slice(0, 500);
      if (!reference) return { error: "A Library reference is empty." };
      const key = reference.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({ type: "library", label, reference });
    } else return { error: "Unsupported related resource type." };
  }
  return { links };
}

app.post("/api/tickets", authenticate, staffOnly, async (req, res, next) => {
  try {
    const b = req.body || {};
    const title = String(b.title || "").trim().slice(0, 300);
    const problem = String(b.problem || "").trim().slice(0, 20000);
    const property = String(b.property || "").trim();
    const phase = String(b.phase || "Week 1").trim().slice(0, 120);
    const allowedSites = ["Expert Reports", "Barristers", "Both sites"];
    if (!title) return res.status(400).json({ error: "Please enter a task title." });
    if (!problem) return res.status(400).json({ error: "Please describe the task." });
    if (!allowedSites.includes(property)) return res.status(400).json({ error: "Choose a valid website." });
    const dateValue = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) ? String(value) : null;
    const startDate = dateValue(b.start_date);
    const dueDate = dateValue(b.due_date);
    if (b.start_date && !startDate) return res.status(400).json({ error: "Enter a valid start date." });
    if (b.due_date && !dueDate) return res.status(400).json({ error: "Enter a valid due date." });
    if (startDate && dueDate && dueDate < startDate) return res.status(400).json({ error: "The due date cannot be before the start date." });
    const status = STATUS_VALUES.includes(String(b.status || "")) ? String(b.status) : "Pending";
    const priority = Number.isFinite(Number(b.priority)) ? Math.min(5, Math.max(1, Number(b.priority))) : 3;
    const solution = String(b.solution || "").trim().slice(0, 20000);
    const doneWhen = String(b.done_when || "").trim().slice(0, 8000);
    const related = parseRelatedLinks(b.related_links);
    if (related.error) return res.status(400).json({ error: related.error });
    const ai = await summarise(title, problem, solution);
    const { rows } = await pool.query(
      `INSERT INTO work_tickets
        (title, phase, priority, status, problem, solution, done_when, ai_summary, ai_risk, property, start_date, due_date, related_links)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [title, phase || "Week 1", priority, status, problem, solution, doneWhen,
       ai.summary || null, ai.risk || null, property, startDate, dueDate, JSON.stringify(related.links)]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

app.get("/api/tickets", authenticate, async (req, res, next) => {
  try {
    const { rows } = req.user.isStaff
      ? await pool.query(`SELECT * FROM work_tickets ORDER BY due_date NULLS LAST, number NULLS LAST, id`)
      : await pool.query(
          `SELECT id, number, title, phase, priority, status, blocked_by, targets, problem,
                  done_when,
                  COALESCE((SELECT jsonb_agg(item) FROM jsonb_array_elements(related_links) AS resources(item) WHERE item->>'type' = 'url'), '[]'::jsonb) AS related_links,
                  property, due_date, done_at, approved_at, approved_by, updated_at
             FROM work_tickets ORDER BY due_date NULLS LAST, number NULLS LAST, id`
        );
    res.json(rows);
  } catch (err) { next(err); }
});

app.put("/api/tickets/:id/related-links", authenticate, staffOnly, async (req, res, next) => {
  try {
    const parsed = parseRelatedLinks(req.body?.related_links);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { rows } = await pool.query(
      `UPDATE work_tickets SET related_links = $1::jsonb, updated_at = now()
        WHERE id = $2 RETURNING *`,
      [JSON.stringify(parsed.links), req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "No such task." });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

app.patch("/api/tickets/:id/status", authenticate, staffOnly, async (req, res, next) => {
  try {
    const status = String(req.body.status || "");
    if (!STATUS_VALUES.includes(status)) {
      return res.status(400).json({ error: "That is not a valid status." });
    }
    const { rows } = await pool.query(
      `UPDATE work_tickets
          SET status = $1,
              done_at = CASE WHEN $1 = 'Done' THEN COALESCE(done_at, now()) ELSE NULL END,
              approved_at = CASE WHEN $1 = 'Done' THEN approved_at ELSE NULL END,
              approved_by = CASE WHEN $1 = 'Done' THEN approved_by ELSE NULL END
        WHERE id = $2 RETURNING *`,
      [status, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "No such ticket." });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// Client review: approve a task marked "Need to check", or ask for changes (needs a note).
app.post("/api/tickets/:id/review", authenticate, async (req, res, next) => {
  try {
    const action = String(req.body.action || "");
    const note = String(req.body.note || "").trim().slice(0, 10000);
    if (!["approve", "changes"].includes(action)) return res.status(400).json({ error: "Unknown action." });
    if (action === "changes" && !note) return res.status(400).json({ error: "Please say what should change." });
    const { rows } = await pool.query(
      action === "approve"
        ? `UPDATE work_tickets SET status = 'Done', done_at = COALESCE(done_at, now()),
                  approved_at = now(), approved_by = $2
            WHERE id = $1 AND status = 'Need to check' RETURNING id`
        : `UPDATE work_tickets SET status = 'In progress'
            WHERE id = $1 AND status = 'Need to check' RETURNING id`,
      action === "approve" ? [req.params.id, req.user.email] : [req.params.id]
    );
    if (!rows[0]) return res.status(409).json({ error: "This task is not waiting for your check any more." });
    const body = action === "approve" ? "Approved" + (note ? ": " + note : ".") : "Changes requested: " + note;
    await pool.query(
      `INSERT INTO ticket_notes (ticket_id, author, is_staff, body) VALUES ($1,$2,$3,$4)`,
      [req.params.id, req.user.email, req.user.isStaff, body]
    );
    const full = await pool.query(
      `SELECT id, number, title, phase, priority, status, blocked_by, targets, problem,
              done_when, related_links, property, due_date, done_at, approved_at, approved_by, updated_at
         FROM work_tickets WHERE id = $1`, [req.params.id]);
    res.json(full.rows[0]);
  } catch (err) { next(err); }
});

app.get("/api/tickets/:id/notes", authenticate, async (req, res, next) => {
  try {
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
    const body = String(req.body.body || "").trim().slice(0, 10000);
    if (!body) return res.status(400).json({ error: "The note cannot be empty." });
    const { rows } = await pool.query(
      `INSERT INTO ticket_notes (ticket_id, author, is_staff, body)
       VALUES ($1,$2,$3,$4) RETURNING id, author, is_staff, body, created_at`,
      [req.params.id, req.user.email, req.user.isStaff, body]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

/* ---------- intake from the spreadsheet ---------- */
// POST /api/intake   header x-intake-key
// body: { number, title, phase, priority, status, blocked_by, targets, problem,
//         solution, done_when, not_in_scope, undo, risk }
// Sending the same number again updates that ticket instead of adding a duplicate.

function checkIntake(req, res) {
  if (!INTAKE_KEY) { res.status(503).json({ error: "Intake is switched off." }); return false; }
  if (req.get("x-intake-key") !== INTAKE_KEY) { res.status(401).json({ error: "Bad intake key." }); return false; }
  return true;
}

app.post("/api/intake", async (req, res, next) => {
  if (!checkIntake(req, res)) return;
  try {
    const b = req.body || {};
    const number = Number.isFinite(Number(b.number)) && String(b.number).trim() !== "" ? Number(b.number) : null;
    const title = String(b.title || "").trim().slice(0, 300);
    const problem = String(b.problem || "").trim().slice(0, 20000);
    if (!title && !problem) return res.status(400).json({ error: "A title or a problem is needed." });

    const status = STATUS_VALUES.includes(String(b.status || "").trim())
      ? String(b.status).trim() : "Pending";

    const ai = await summarise(title, problem, String(b.solution || ""));

    const { rows } = await pool.query(
      `INSERT INTO work_tickets
         (number, title, phase, priority, status, blocked_by, targets, problem, solution,
          done_when, not_in_scope, undo, risk, ai_summary, ai_risk, source_row, property, due_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (number) DO UPDATE SET
         title = EXCLUDED.title, phase = EXCLUDED.phase, priority = EXCLUDED.priority,
         blocked_by = EXCLUDED.blocked_by, targets = EXCLUDED.targets,
         problem = EXCLUDED.problem, solution = EXCLUDED.solution,
         done_when = EXCLUDED.done_when, not_in_scope = EXCLUDED.not_in_scope,
         undo = EXCLUDED.undo, risk = EXCLUDED.risk,
         ai_summary = COALESCE(EXCLUDED.ai_summary, work_tickets.ai_summary),
         ai_risk = COALESCE(EXCLUDED.ai_risk, work_tickets.ai_risk),
         source_row = EXCLUDED.source_row,
         property = EXCLUDED.property, due_date = EXCLUDED.due_date
       RETURNING number, status`,
      [
        number, title, String(b.phase || "").trim().slice(0, 120),
        Number.isFinite(Number(b.priority)) && String(b.priority).trim() !== "" ? Number(b.priority) : null,
        status,
        String(b.blocked_by || "").trim().slice(0, 300),
        String(b.targets || "").trim().slice(0, 1000),
        problem,
        String(b.solution || "").trim().slice(0, 20000),
        String(b.done_when || "").trim().slice(0, 8000),
        String(b.not_in_scope || "").trim().slice(0, 4000),
        String(b.undo || "").trim().slice(0, 4000),
        String(b.risk || "").trim().slice(0, 4000),
        ai.summary || null, ai.risk || null,
        Number.isFinite(Number(b.source_row)) ? Number(b.source_row) : null,
        String(b.property || "").trim().slice(0, 80),
        /^\d{4}-\d{2}-\d{2}$/.test(String(b.due_date || "")) ? String(b.due_date) : null,
      ]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

app.get("/api/intake/statuses", async (req, res, next) => {
  if (!checkIntake(req, res)) return;
  try {
    const { rows } = await pool.query(
      `SELECT number, status FROM work_tickets WHERE number IS NOT NULL ORDER BY number`
    );
    res.json(rows);
  } catch (err) { next(err); }
});

/* ---------- weekly report (read by the Apps Script email) ---------- */
// GET /api/report/weekly   header x-intake-key
// Done in the last 7 days, in progress, blocked, and due in the next 7 days.

app.get("/api/report/weekly", async (req, res, next) => {
  if (!checkIntake(req, res)) return;
  try {
    const cols = `number, title, property, phase, status, blocked_by, targets, due_date, done_at`;
    const q = sql => pool.query(sql).then(r => r.rows);
    const [done, doing, blocked, next7, totals] = await Promise.all([
      q(`SELECT ${cols} FROM work_tickets
          WHERE status = 'Done' AND done_at >= now() - interval '7 days'
          ORDER BY property, done_at`),
      q(`SELECT ${cols} FROM work_tickets WHERE status = 'In progress' ORDER BY property, due_date NULLS LAST`),
      q(`SELECT ${cols} FROM work_tickets WHERE status IN ('Need to check','Need access','Blocked')
          ORDER BY property, due_date NULLS LAST`),
      q(`SELECT ${cols} FROM work_tickets
          WHERE status = 'Pending' AND due_date > current_date
            AND due_date <= current_date + 7
          ORDER BY due_date, property`),
      q(`SELECT property, count(*)::int AS total,
                count(*) FILTER (WHERE status = 'Done')::int AS done
           FROM work_tickets GROUP BY property ORDER BY property`),
    ]);
    const start = Date.parse(PROJECT_START);
    const week = Number.isFinite(start)
      ? Math.max(1, Math.floor((Date.now() - start) / (7 * 864e5)) + 1) : null;
    res.json({ week, generated_at: new Date().toISOString(), done, in_progress: doing, blocked, next: next7, totals });
  } catch (err) { next(err); }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

pool.query("ALTER TABLE work_tickets ADD COLUMN IF NOT EXISTS start_date date")
  .then(() => app.listen(PORT, () => console.log(`Support desk listening on ${PORT}`)))
  .catch(err => {
    console.error("Database schema check failed:", err);
    process.exit(1);
  });
