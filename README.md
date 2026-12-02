# Daily Job-Search Automation (Self-Hosted n8n Community Edition)

A low-cost, self-hosted daily job-discovery, verification, scoring, and Gmail-drafting pipeline built for **Windows + Docker Desktop** using **n8n Community Edition (SQLite)** with zero paid services and zero extra database containers.

Runs **3 times daily (`11:00 AM`, `4:00 PM`, and `8:00 PM Asia/Kolkata`)** using staggered slots (2 tracks per slot = same \$0 free-tier budget as once/day!) across six toggleable categories (**Backend/Go**, **SDE & Internships**, **Full-Stack**, **Forward Deployed Engineer (FDE)**, **AI/LLM**, and **Graduate Engineering**), aligned to Ashu Panchal's resume (**2027 B.Tech IT, 7.8 CGPA**, Credes Backend Developer Intern across 5 production Go microservices, VoxAssess Real-Time Voice AI/RAG, DeployHub FastAPI/Kafka/Docker, UrbanPrime Go/gRPC/Saga, LeetCode 1834 Top 6.5%).

---

## Architecture & Low-Cost Design

```text
3x Daily IST Schedule: 11:00 AM (backend_go+sde) | 4:00 PM (fullstack+fde) | 8:00 PM (ai_llm+grad_eng)
  (or Manual Test Trigger -> runs all enabled categories)
  │
  ▼
[Init Run Context] ──► [Read Usage_Limits, Seen_URLs, Jobs from Google Sheets]
  │
  ▼
[Monthly Budget Gate] ──(Exceeded)──► [Log BUDGET_EXCEEDED to Execution_Logs & Stop]
  │ (Budget OK)
  ▼
[Firecrawl /v2/search] (6 categories: backend_go, sde, fullstack, fde, ai_llm, grad_eng -> ~12 credits/run)
  │
  ▼
[URL Normalization, Deduplication & Pre-Scrape Filter] (0 scrape credits wasted on dupes/senior/non-jobs)
  │
  ▼
[Firecrawl /v2/scrape] (Selective markdown verification, capped by MAX_SCRAPES_PER_RUN & remaining budget)
  │
  ▼
[Post-Scrape Rule Filter & Deterministic Scorer] (0 LLM tokens spent!)
  ├─ Rejects HTTP != 200 / empty pages (never claims unverified jobs are open)
  ├─ Rejects expired/closed jobs & past deadlines
  ├─ Rejects incompatible graduation years (excludes 2023-2026-only without 2027) & CGPA > 7.8
  ├─ Rejects mandatory experience (3+ yrs / Senior / non-entry 2+ yrs) & certification/clearance gaps
  └─ Extracts ONLY verbatim recruiter emails from page text (filters out noreply/support/privacy/etc.)
  │
  ▼
[Gemini Developer API Free Tier (gemini-3.5-flash-lite, structured JSON, rate-limited 1 req / 5s)]
  │
  ▼
[Anti-Hallucination Verifier & Guardrails]
  ├─ Strips any LLM-returned email that does not appear VERBATIM in scraped markdown
  └─ Requires scrape_verified_open && gemini.verified_open && !is_expired_or_closed
  │
  ├──► [Google Sheets: Jobs] (Save verified qualified jobs + personalized answers & cold emails)
  │       └──► [Gmail: Draft ONLY] (Verified To branch OR blank-To branch; NEVER sends!)
  │               └──► [Update Jobs row with gmail_draft_id]
  ├──► [Google Sheets: Seen_URLs] (Cache every processed/rejected URL to avoid re-scraping)
  └──► [Google Sheets: Usage_Limits + Execution_Logs] (Monthly quota ledger & run audit log)
```

### Free-Tier Monthly Cost Math (Default Settings)

| Service | Free Tier Allowance | Default Daily Cap | Est. Monthly Usage (30 days) |
| :--- | :--- | :--- | :--- |
| **n8n Community Edition** | Free (self-hosted SQLite) | — | **\$0** |
| **Firecrawl Search (`/v2/search`)** | Shared credit pool (1,000/mo free) | 6 categories × 6 results (2 credits each) = **12 credits/day** | ~360 credits/mo |
| **Firecrawl Scrape (`/v2/scrape`)** | Shared credit pool (1,000/mo free) | Max `12` new pre-filtered URLs/day = **≤ 12 credits/day** | ~250–360 credits/mo |
| **Gemini Developer API** | Free tier (`gemini-3.5-flash-lite`) | Max `8` rule-qualified jobs/day, 5s pacing | ≤ 240 calls/mo (**\$0**) |
| **Google Sheets & Gmail API** | Free (Google Cloud OAuth2) | — | **\$0** |

> **Hard Safety Cap:** `FIRECRAWL_MONTHLY_CREDIT_LIMIT=850` and `GEMINI_MONTHLY_CALL_LIMIT=400` in `.env` stop the workflow cleanly before exceeding free-tier limits. (If your Firecrawl account is on a legacy 500-credit free plan, set `FIRECRAWL_MONTHLY_CREDIT_LIMIT=450`, `SEARCH_RESULTS_PER_CATEGORY=5`, and `MAX_SCRAPES_PER_RUN=5`.)

---

## Project Structure

```text
.
├── docker-compose.yml                # Self-hosted n8n Community Edition (SQLite, Asia/Kolkata)
├── .env.example                      # All credentials & limits via environment variables
├── .gitignore                        # Keeps .env and local n8n data out of Git
├── workflows/
│   ├── daily-job-discovery.json      # Main importable n8n workflow (8 AM IST daily)
│   └── error-handler.json            # Companion importable n8n error logger workflow
├── templates/
│   ├── Jobs.csv                      # Header template for Google Sheet tab `Jobs`
│   ├── Seen_URLs.csv                 # Header template for Google Sheet tab `Seen_URLs`
│   ├── Usage_Limits.csv              # Header template for Google Sheet tab `Usage_Limits`
│   └── Execution_Logs.csv            # Header template for Google Sheet tab `Execution_Logs`
├── tests/
│   └── test-workflow.mjs             # Offline structural + guardrail tests & optional --live smoke test
└── README.md
```

---

## Step-by-Step Setup (Windows + Docker Desktop)

### Prerequisites
- **Docker Desktop for Windows** running (Linux containers / WSL 2 backend enabled)
- **Node.js 20+** (optional, for running the local verification test suite)
- Free API accounts:
  - [Firecrawl API Key](https://www.firecrawl.dev/)
  - [Google AI Studio (Gemini Developer API Key)](https://aistudio.google.com/apikey)
  - Google account for **Google Sheets**, **Gmail**, and **Google Cloud Console**

---

### Step 1: Create `.env` from `.env.example`

Open PowerShell in this project folder and run:

```powershell
Copy-Item .env.example .env
```

Generate a static `N8N_ENCRYPTION_KEY` (required so encrypted n8n credentials survive container restarts):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Edit `.env` and fill in:
- `N8N_ENCRYPTION_KEY`
- `FIRECRAWL_API_KEY`
- `GEMINI_API_KEY`
- `GOOGLE_SHEET_ID` (from Step 2)
- `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` (from Step 3)
- Optional signature links (`CANDIDATE_NAME`, `CANDIDATE_LINKEDIN_URL`, `CANDIDATE_GITHUB_URL`, `CANDIDATE_PORTFOLIO_URL`, `CANDIDATE_RESUME_URL`)

> **Tip for initial testing:** Keep `DRY_RUN_NO_DRAFTS=true` during your very first live test run if you want to verify Firecrawl discovery, filtering, Gemini scoring, and Google Sheets persistence before generating Gmail drafts. Switch back to `DRY_RUN_NO_DRAFTS=false` once verified.

---

### Step 2: Create the Google Sheets Tracker (4 Tabs)

1. Create a new Google Spreadsheet (e.g., `Daily Job Search Tracker`).
2. Copy the Spreadsheet ID from the browser URL:
   `https://docs.google.com/spreadsheets/d/<COPY_THIS_PART>/edit`
   and paste it into `GOOGLE_SHEET_ID` in `.env`.
3. Create **four tabs** with these exact names (case-sensitive) and paste/import the single header row from each CSV in `templates/`:
   - `Jobs` ← `templates/Jobs.csv`
   - `Seen_URLs` ← `templates/Seen_URLs.csv`
   - `Usage_Limits` ← `templates/Usage_Limits.csv`
   - `Execution_Logs` ← `templates/Execution_Logs.csv`

---

### Step 3: Configure Google Cloud OAuth2 (Sheets + Gmail Drafts)

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a free project (e.g., `n8n-job-automation`).
2. Go to **APIs & Services → Library** and enable:
   - **Google Sheets API**
   - **Gmail API**
3. Go to **APIs & Services → OAuth consent screen**:
   - Choose **External** (for personal Gmail accounts).
   - Add your Gmail address under **Test users**.
   - Scopes needed: `https://www.googleapis.com/auth/spreadsheets` and `https://www.googleapis.com/auth/gmail.compose` (or `gmail.modify` as requested by n8n's Gmail node).
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Authorized redirect URI:
     ```text
     http://localhost:5678/rest/oauth2-credential/callback
     ```
5. Copy the **Client ID** and **Client Secret** into `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` in `.env`.

> **Note on Google OAuth Testing Mode:** Personal Google Cloud apps left in *Testing* mode expire refresh tokens after 7 days. Reconnect in n8n Credentials when prompted, or publish the consent screen to *Production* (unverified personal use) if you prefer longer-lived tokens.

---

### Step 4: Start Self-Hosted n8n via Docker Compose

Make sure Docker Desktop is running, then launch n8n:

```powershell
docker compose up -d
```

Verify the container is healthy:

```powershell
docker compose ps
```

Open n8n in your browser at **http://localhost:5678** and complete the one-time local owner account setup.

---

### Step 5: Configure Credentials & Import Both Workflows

1. **Create two OAuth2 credentials inside n8n** (*Settings / Credentials → Add Credential*):
   - **Google Sheets OAuth2 API** (name it `Google Sheets OAuth2`):
     - Switch **Client ID** to Expression mode: `={{ $env.GOOGLE_OAUTH_CLIENT_ID }}`
     - Switch **Client Secret** to Expression mode: `={{ $env.GOOGLE_OAUTH_CLIENT_SECRET }}`
     - Click **Sign in with Google** and authorize.
   - **Gmail OAuth2** (name it `Gmail OAuth2`):
     - Switch **Client ID** to Expression mode: `={{ $env.GOOGLE_OAUTH_CLIENT_ID }}`
     - Switch **Client Secret** to Expression mode: `={{ $env.GOOGLE_OAUTH_CLIENT_SECRET }}`
     - Click **Sign in with Google** and authorize.
   *(Firecrawl and Gemini keys are already read directly from `$env.FIRECRAWL_API_KEY` and `$env.GEMINI_API_KEY`—no extra n8n credentials needed.)*

2. **Import the Error Handler Workflow first:**
   - In n8n: **Workflows → Add workflow → ⋮ menu → Import from File** → select `workflows/error-handler.json`.
   - Open the `Log Fatal Error to Sheets` node and select your `Google Sheets OAuth2` credential.
   - Click **Save** and toggle the workflow **Active**.

3. **Import the Main Job Discovery Workflow:**
   - In n8n: **Workflows → Add workflow → ⋮ menu → Import from File** → select `workflows/daily-job-discovery.json`.
   - Attach your `Google Sheets OAuth2` credential to the Google Sheets nodes and `Gmail OAuth2` to the two Gmail Draft nodes (`Create Gmail Draft (Verified To)` and `Create Gmail Draft (No Recipient)`).
   - Open workflow **Settings (⋮ → Settings)** → set **Error Workflow** to `Job Automation - Error Handler`, confirm Timezone is `Asia/Kolkata`, and click **Save**.

---

### Step 6: Test the Job-Discovery Workflow First

#### 1. Run the Offline Verification Suite (0 API Credits)

Validates workflow JSON integrity, connection graph, safety rules (draft-only Gmail, zero hardcoded secrets), deduplication, pre/post-scrape filtering, anti-hallucination email stripping, and monthly budget halts:

```powershell
node tests/test-workflow.mjs
```

#### 2. Optional Live API Smoke Test (2 Firecrawl Credits + 1 Gemini Call)

Once `.env` has your real `FIRECRAWL_API_KEY` and `GEMINI_API_KEY`, verify live connectivity from PowerShell before touching Sheets or Gmail:

```powershell
node tests/test-workflow.mjs --live
```

#### 3. Manual End-to-End Test in n8n UI

1. In `Daily Job Discovery & Matching (8 AM IST)`, click **Test workflow** (uses `Manual Test Trigger`).
2. Inspect each node's execution output and verify:
   - `Jobs` tab receives verified open matches with scores, matched/missing skills, `why_me_answer`, `application_cover_note`, and cold email text.
   - `Seen_URLs` tab caches processed and rejected URLs (run a second manual test immediately and confirm duplicates are skipped without re-scraping!).
   - `Usage_Limits` and `Execution_Logs` tabs record credits, calls, and run status.
   - **Gmail → Drafts** contains drafts only (never Sent). Drafts without a verified recruiter email on the job page have an empty `To` field and a `[ADD VERIFIED RECIPIENT]` prefix so you can paste a real recruiter email before manually sending.
3. Once satisfied, toggle the workflow **Active** (Published) so it runs automatically every morning at **8:00 AM IST**.

---

## Safety & Truthfulness Guardrails

- **Drafts Only, Never Auto-Send:** The workflow contains zero Gmail send nodes—only `draft.create`.
- **No Browser Auto-Application:** Discovery, verification, tracking, and personalized response/draft preparation only.
- **No Fabricated Recruiter Emails:** Emails are extracted strictly via regex from scraped job markdown (ignoring `noreply@`, `support@`, `privacy@`, ATS platform domains, etc.), and the post-Gemini Code node strips any email returned by Gemini that does not appear verbatim on the scraped page.
- **No Unverified "Open" Claims:** Pages with non-200 HTTP status, empty/short markdown, expired/closed phrases, past deadlines, or `verified_open: false` from Gemini are never saved as open and never drafted.

---

## Troubleshooting

- **Docker container cannot read `.env` changes:** Restart the container with `docker compose up -d --force-recreate`.
- **`$env` access blocked error in n8n:** Confirm `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is set in `docker-compose.yml` (already configured).
- **Empty Google Sheet stops workflow:** All three read nodes (`Read Monthly Usage`, `Read Seen URLs`, `Read Existing Jobs`) have `alwaysOutputData: true` enabled so brand-new empty tabs work on Run #1.
- **Gemini free-tier `429 Too Many Requests`:** The Gemini HTTP node uses `batchSize: 1`, `batchInterval: 5000` (5s spacing), and `maxTries: 3` with `6000ms` retry backoff. If needed, lower `MAX_GEMINI_CALLS_PER_RUN` in `.env` or switch `GEMINI_MODEL` to another free-tier Gemini model.
- **Windows machine asleep at 8:00 AM IST:** Because n8n runs locally on Docker Desktop, Windows must be awake (and Docker Desktop running) at 8:00 AM IST for the scheduled run to fire. You can always trigger a catch-up run manually with one click in n8n.
