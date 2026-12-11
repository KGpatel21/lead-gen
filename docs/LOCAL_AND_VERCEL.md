# Portal on Vercel, backend on your PC, data in Excel

```
 Browser ──► Vercel (portal pages only)
    │
    └──── /api calls ────► Backend on your PC (http://localhost:3000)
                              ├─ sends email from your Gmail / mailboxes
                              ├─ reads replies (IMAP / Gmail API)
                              └─ database: Excel │ local │ server
                                   data/outbound-db.xlsx   ← the Excel database
                                   data/sales-leads.xlsx   ← leads we pitch (auto-updated)
                                   data/job-applicants.xlsx← hiring-post applicants (auto-updated)
```

Your website (sparkentechnologies.com) is **not changed**: its forms still
save to the "Sparken Leads" Google Sheet and email you, exactly as before.
The portal only *reads* the Applications tab.

---

## 1. Run the backend on your PC (Windows)

1. Install **Node.js 20+** (https://nodejs.org) and **Git**, then clone the repo.
2. Double-click **`start-local.cmd`** in the repo folder.

The first run:
- creates `.env` with random secrets (Excel database by default),
- starts **Redis** (uses one already running, else Docker, else downloads a
  portable Redis for Windows into `.local\redis`),
- installs packages and builds,
- starts the backend on **http://localhost:3000** and restarts it if it stops.

Leave the window open while you work. `Ctrl+C` stops it. After `git pull`,
just start it again: it rebuilds when the code changed.

Then open **http://localhost:3000** (or your Vercel address), register/sign in.

## 2. Put the portal on Vercel

1. vercel.com → **Add New → Project** → import `KGpatel21/lead-gen`.
2. Keep the defaults (`vercel.json` already sets the build: `npx vite build`,
   output `dist`). Optional env var: `VITE_API_BASE_URL` (default: this PC,
   `http://localhost:3000`).
3. Deploy, and put the Vercel address in your PC's `.env`:
   `CORS_ORIGINS=https://your-project.vercel.app` (the default
   `https://*.vercel.app` also works). Restart the backend.
4. Open the Vercel site **on the PC that runs the backend**. On the sign-in
   page, *Backend* → **This computer** (default on Vercel).
   Chrome may ask "allow this site to access devices on your local network" —
   click **Allow** (that's the site talking to your own backend).

From another device (phone), Vercel can only reach your PC through a public
address → see section 6.

## 3. Choose the database

| Mode | Where the data is | Needs |
|---|---|---|
| **Excel** (preferred, default) | `data/outbound-db.xlsx`, one sheet per table. Open it in Excel any time; edits you save there are picked up automatically. | nothing |
| **Local** | `data/local-db/` (embedded Postgres, nothing to install) — or your own Postgres via `LOCAL_DATABASE_URL` | nothing |
| **Server** | A Postgres on a server, `DATABASE_URL` in `.env` | a database |

**See which one is active:** the badge at the bottom of the sidebar
("Database: Excel", "Backend: This computer") and **Settings → Where your data
lives** (full path, last save, row counts). Ask Claude: *"where is my data
right now?"* (`get_storage_status`).

**Switch:** Settings → *Switch database* (admins). Your data is copied to the
new database and the backend restarts (start-local relaunches it). Or set
`STORAGE_MODE=excel|local|server` in `.env`.

**If the server database is down** at start-up, the backend runs on the Excel
file instead (badge turns amber) — the Excel file is kept as a live copy of the
server database for exactly this. When the server is back, the changes made in
the meantime are copied back to it automatically.

Excel notes:
- While the workbook is **open in Excel**, Windows locks it: the portal keeps
  changes in memory and saves the moment you close it (Settings shows this).
- Empty cell = no value. Keep the header row and sheet names.
- Very long values (over Excel's 32,767-character cell limit) go to
  `data/outbound-db.overflow.json`.

## 4. Keep the Excel files in the repository

The workbooks in `data/` are tracked by Git. **Make the GitHub repo private
first** (GitHub → Settings → General → Danger Zone → Change visibility) — they
hold names, emails and mailbox settings. Then run:

```
powershell -ExecutionPolicy Bypass -File scripts\windows\save-data-to-git.ps1
```

It commits `data/*.xlsx` and pushes — and refuses to push while the repo is public.

## 5. Connect your Gmail (send + read replies)

Simplest: **Gmail app password** (needs 2-Step Verification on the account).

1. https://myaccount.google.com/apppasswords → create one ("Outbound portal").
2. Portal → **Inboxes → Add mailbox → SMTP**:
   - Email: your Gmail · Username: your Gmail · Password: the app password
   - SMTP: `smtp.gmail.com`, port `465`, secure ✔
   - IMAP (to read replies): `imap.gmail.com`, port `993`, secure ✔
3. Test it. Replies to your emails now show up under **Replies** and for Claude.

(Alternative: *Connect Gmail* with Google sign-in — needs `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET` from a Google Cloud OAuth client with redirect
`http://localhost:3000/api/oauth/google/callback`.)

Scheduled emails are sent by the backend, so **the PC must be on** at the
scheduled time; anything that came due while it was off goes out as soon as
it starts again.

## 6. Job applicants from the website

Your careers form → Google Sheet (unchanged) → portal campaign "Job applicants".

**Private link (recommended)** — add a read-only `doGet` to the *same* Apps
Script that already handles the forms (the existing `doPost` is untouched):

1. Open the Sparken Leads sheet → **Extensions → Apps Script**.
2. Paste this **below** the existing code and put a long random secret in `PORTAL_KEY`:

```javascript
// Read-only feed of the Applications tab for the Outbound portal.
// Your website forms keep using doPost above — nothing else changes.
var PORTAL_KEY = "PUT_A_LONG_RANDOM_SECRET_HERE";

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action !== "applicants" || p.key !== PORTAL_KEY) {
    return ContentService.createTextOutput("forbidden");
  }
  var rows = SpreadsheetApp.getActiveSpreadsheet()
    .getSheetByName("Applications").getDataRange().getDisplayValues();
  var csv = rows.map(function (r) {
    return r.map(function (c) {
      c = String(c);
      return /[",\n\r]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c;
    }).join(",");
  }).join("\n");
  return ContentService.createTextOutput(csv).setMimeType(ContentService.MimeType.CSV);
}
```

3. **Deploy → Manage deployments → ✏️ Edit → Version: New version → Deploy**
   (edit the existing deployment so the website's URL stays the same).
4. Portal → **Settings → Job applicants** → paste
   `https://script.google.com/macros/s/…/exec?action=applicants&key=YOUR_SECRET`
   → Save → **Import now**. It re-checks every 15 minutes.

(Or use a sheet link: *File → Share → Publish to web → Applications → CSV*.
That link is public to anyone who has it.)

## 7. Let Claude run it from your phone

Claude's connector reaches your portal **from the internet over https**, so a
backend on your PC needs a public address:

- **Quick (changes every start):** `start-local.cmd -Tunnel` → prints
  `https://….trycloudflare.com/mcp`. Re-add that URL in Claude after each restart.
- **Fixed (recommended):** Cloudflare Zero Trust → *Networks → Tunnels → Create*
  → route e.g. `portal.sparkentechnologies.com` to `http://localhost:3000`
  → copy the token, then
  `start-local.cmd -TunnelToken <token> -PublicUrl https://portal.sparkentechnologies.com`.
  Add `https://portal.sparkentechnologies.com/mcp` in Claude once (Settings →
  Connectors → Add custom connector) and sign in with your portal login.

Then, from your phone: *"show me all unanswered emails"*, *"reply to each of
them, schedule for tomorrow 10am"*, *"import new job applicants and email each
one"*, *"find 30 dental clinics in Ahmedabad and pitch them"*. Claude uses
`list_inbox`, `send_reply` / `reply_to_many`, `send_email` / `send_emails_bulk`
(with `sendAt`), `list_outbox`, `cancel_scheduled_email`, `sync_job_applicants`,
and the campaign tools.

## Files and settings

| Path | What | In Git |
|---|---|---|
| `data/outbound-db.xlsx` | Excel database (or live copy of local/server DB) | yes |
| `data/sales-leads.xlsx` | Leads we pitch + businesses found | yes |
| `data/job-applicants.xlsx` | Applicants, emailed?, replied? | yes |
| `data/storage.json` | chosen mode (from Settings) | no |
| `data/integrations.json` | applicant sheet link (has your key) | no |
| `data/local-db/` | local embedded database | no |
| `.local/` | Redis, cloudflared, build stamp | no |

Environment variables: `STORAGE_MODE`, `DATABASE_URL`, `LOCAL_DATABASE_URL`,
`STORAGE_FALLBACK_TO_EXCEL` (default true), `DATA_DIR`, `EXCEL_DB_FILE`,
`EXCEL_MIRROR` (default true), `EXCEL_SKIP_TABLES`, `CORS_ORIGINS`,
`APPLICANTS_SHEET_URL`, `MCP_PUBLIC_URL`.
