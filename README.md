# Support Desk

Currently set up for the **Expert Legal** client: Expert Reports (expertreports.org.uk) and Expert Direct Barristers (expertdirectbarristers.com).

- Every ticket has a **website** (Expert Reports, Barristers, Both sites), a **week** and a **due date**.
- The board has three views: **This week · daily**, **Weekly plan** (6 months) and **Done**, plus a website filter.
- Tasks support **related resources**: public HTTP/HTTPS URLs appear as clickable links; GPT Library source filenames are stored as labelled staff-only references, not misleading share links.
- Staff can add or update related resources in the task detail dialog. Resource lists are stored in `work_tickets.related_links` (JSONB).
- Marking a ticket Done stamps the date, which feeds the weekly client email.

## Weekly client email

`weekly-report.gs` is a Google Apps Script that emails the client every Friday at about 4pm UK time: done this week, in progress, waiting on the client, and next week, grouped by website. It reads `GET /api/report/weekly` with the `INTAKE_KEY`. Setup steps are at the top of the file.

Customers sign up, send tickets, and watch their own tickets move. Staff see every ticket and change the status. Claude reads each new ticket and fills in the category, priority, a summary and a draft reply, which only staff see.

Node + Express, Postgres on Neon, accounts through Neon Auth. No build step.

## What is already set up

The database and the accounts system exist. You do not need to create them.

- Neon project **SUPPORT_DESK** — tables `tickets`, `ticket_notes`, `staff`
- Neon Auth — real email and password accounts

## Deploy on Render

1. Push this folder to a GitHub repo.
2. In Render, click **New → Web Service** and pick that repo.
3. Runtime Node, build command `npm install`, start command `npm start`.
4. Add these environment variables:

| Key | Value |
| --- | --- |
| `DATABASE_URL` | Neon Console → SUPPORT_DESK → Connect → copy the connection string |
| `STACK_PROJECT_ID` | `f9e5b4a1-cacb-41db-89e8-d6915908038c` |
| `STACK_PUBLISHABLE_CLIENT_KEY` | `pck_a8tctn3f4n8rxs612mkbbwmh3d56881fmx5f7fjhqa6t0` |
| `ANTHROPIC_API_KEY` | your key from console.anthropic.com |
| `STAFF_EMAILS` | your email — comma separate for more than one |

5. Deploy. Open the URL, create an account with the email you put in `STAFF_EMAILS`, and you land on the staff board.

`render.yaml` is included, so **New → Blueprint** works too and fills in everything except the three secrets.

## Run it on your own machine

```bash
npm install
cp .env.example .env      # then fill in DATABASE_URL, ANTHROPIC_API_KEY, STAFF_EMAILS
node --env-file=.env server.js
```

Open http://localhost:3000

## How access works

Every request carries the signed-in user's token. The server checks that token against Neon Auth before touching the database, then decides what that person is allowed to see:

- A customer reads and writes only their own tickets.
- Only staff can change a status or see the Claude analysis.
- `STAFF_EMAILS` is how the first staff account is created. After that, staff live in the `staff` table.

The Anthropic key stays on the server and never reaches the browser. The database also has row-level security policies as a second layer.

## Endpoints

| Method | Path | Who |
| --- | --- | --- |
| GET | `/api/health` | anyone |
| GET | `/api/me` | signed in |
| GET | `/api/tickets` | own tickets, or all for staff |
| GET | `/api/report/weekly` | intake key (weekly email script) |
| POST | `/api/tickets` | staff |
| PUT | `/api/tickets/:id/related-links` | staff |
| PATCH | `/api/tickets/:id/status` | staff |
| GET | `/api/tickets/:id/notes` | ticket owner or staff |
| POST | `/api/tickets/:id/notes` | ticket owner or staff |

## Costs

Claude runs once per new ticket, roughly 650 tokens. On Haiku that is about a sixth of a cent per ticket. Leave `ANTHROPIC_API_KEY` unset and the app still works — tickets just arrive without the analysis.

## Changing it

- **Status names** — the `STATUSES` array in `index.html` and the `CHECK` constraint on the `tickets` table.
- **What Claude pulls out** — the prompt in `triage()` in `server.js`.
- **Colours** — the `:root` block in `index.html`.

## Sending tickets in from other tools

`POST /api/intake` takes a ticket from anywhere that can send an HTTP request. It needs the `INTAKE_KEY` secret in a header, and it runs the same Claude analysis as the web form.

```bash
curl -X POST https://YOUR-APP.onrender.com/api/intake \
  -H "content-type: application/json" \
  -H "x-intake-key: YOUR_INTAKE_KEY" \
  -d '{"email":"customer@example.com","subject":"Cannot log in","body":"Locked out since Tuesday."}'
```

It replies with the ticket reference, e.g. `{"ref":"T-1004"}`. If that email already has an account, the ticket shows up on their own list; otherwise it waits on the staff board until they sign up.

**Google Sheets** — paste `google-sheets.gs` into Extensions → Apps Script, fill in the two settings at the top, and add a time-driven trigger. Each new row becomes a ticket and the sheet records the reference back.

**Notion** — in a database, open the automations menu (the lightning bolt), add "When page added", choose "Send webhook", point it at your `/api/intake` URL, add the `x-intake-key` header, and map the properties to `email`, `subject` and `body`.

**Anything else** — Zapier, Make, a contact form, an email parser. Same endpoint, same header.

Keep `INTAKE_KEY` secret. Anyone holding it can file tickets against your desk.
