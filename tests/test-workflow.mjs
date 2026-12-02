#!/usr/bin/env node
/**
 * End-to-End Verification & Simulation Suite for the Self-Hosted n8n Job Automation.
 *
 * Modes:
 *   node tests/test-workflow.mjs          -> Offline structural + full logic & guardrail tests (0 API credits)
 *   node tests/test-workflow.mjs --live   -> Also runs a minimal live Firecrawl + Gemini smoke test using .env
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const DAILY_WF_PATH = path.join(ROOT, "workflows", "daily-job-discovery.json");
const ERROR_WF_PATH = path.join(ROOT, "workflows", "error-handler.json");
const COMPOSE_PATH = path.join(ROOT, "docker-compose.yml");
const ENV_EXAMPLE_PATH = path.join(ROOT, ".env.example");

const dailyWf = JSON.parse(fs.readFileSync(DAILY_WF_PATH, "utf8"));
const errorWf = JSON.parse(fs.readFileSync(ERROR_WF_PATH, "utf8"));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err.stack || err.message}`);
    failed += 1;
  }
}

function getCodeNode(wf, nodeName) {
  const node = wf.nodes.find((n) => n.name === nodeName);
  assert.ok(node, `Node "${nodeName}" not found in ${wf.name}`);
  assert.equal(node.type, "n8n-nodes-base.code", `Node "${nodeName}" is not a Code node`);
  return node.parameters.jsCode;
}

function runCodeNode(wf, nodeName, { inputItems = [], nodeOutputs = {}, env = {} }) {
  const code = getCodeNode(wf, nodeName);
  const $input = {
    all: () => inputItems,
    first: () => inputItems[0],
  };
  const $ = (targetNodeName) => {
    const entry = nodeOutputs[targetNodeName] ?? [];
    return {
      all: (branchIndex = 0) => {
        if (entry && !Array.isArray(entry) && typeof entry === "object" && Array.isArray(entry[branchIndex])) {
          return entry[branchIndex];
        }
        return Array.isArray(entry) ? entry : [];
      },
      first: () => (Array.isArray(entry) ? entry[0] : entry?.[0]?.[0]),
    };
  };
  const fn = new Function("$input", "$env", "$", code);
  return fn($input, env, $);
}

function makeBaseEnv(overrides = {}) {
  return {
    FIRECRAWL_API_KEY: "fc-test-placeholder-key",
    GEMINI_API_KEY: "AIza-test-placeholder-key",
    GOOGLE_SHEET_ID: "test-sheet-id-12345",
    GEMINI_MODEL: "gemini-3.5-flash-lite",
    FIRECRAWL_MONTHLY_CREDIT_LIMIT: "850",
    GEMINI_MONTHLY_CALL_LIMIT: "400",
    SEARCH_RESULTS_PER_CATEGORY: "6",
    MAX_SCRAPES_PER_RUN: "12",
    MAX_GEMINI_CALLS_PER_RUN: "8",
    MIN_RULE_SCORE: "25",
    MIN_SAVE_SCORE: "60",
    MIN_DRAFT_SCORE: "70",
    FIRECRAWL_TBS: "qdr:w",
    DRY_RUN_NO_DRAFTS: "false",
    CANDIDATE_NAME: "Ashu",
    CANDIDATE_LINKEDIN_URL: "https://linkedin.com/in/ashu-test",
    CANDIDATE_GITHUB_URL: "https://github.com/ashu-test",
    ...overrides,
  };
}

console.log("\n=== 1. Workflow Structure, Safety & Security Validation ===");

await test("Both n8n workflow JSONs have valid nodes, IDs, and connection graphs", () => {
  for (const wf of [dailyWf, errorWf]) {
    assert.ok(wf.name && typeof wf.name === "string");
    assert.ok(Array.isArray(wf.nodes) && wf.nodes.length > 0);
    const names = new Set();
    const ids = new Set();
    for (const node of wf.nodes) {
      assert.ok(node.id && !ids.has(node.id), `Duplicate/missing id in ${wf.name}: ${node.id}`);
      assert.ok(node.name && !names.has(node.name), `Duplicate/missing name in ${wf.name}: ${node.name}`);
      ids.add(node.id);
      names.add(node.name);
      assert.ok(Array.isArray(node.position) && node.position.length === 2);
    }
    for (const [source, connObj] of Object.entries(wf.connections || {})) {
      assert.ok(names.has(source), `Connection source "${source}" does not exist in ${wf.name}`);
      for (const outputs of connObj.main || []) {
        for (const edge of outputs) {
          assert.ok(names.has(edge.node), `Connection target "${edge.node}" from "${source}" does not exist in ${wf.name}`);
        }
      }
    }
  }
});

await test("Schedule Trigger runs 3x daily at 11:00 AM, 4:00 PM, and 8:00 PM Asia/Kolkata", () => {
  assert.equal(dailyWf.settings.timezone, "Asia/Kolkata");
  const sched = dailyWf.nodes.find((n) => n.type === "n8n-nodes-base.scheduleTrigger");
  assert.ok(sched, "Schedule Trigger missing");
  const intervals = sched.parameters.rule.interval;
  assert.equal(intervals.length, 3, "Expected 3 daily schedule intervals");
  assert.deepEqual(
    intervals.map((r) => [r.field, r.daysInterval, r.triggerAtHour, r.triggerAtMinute]),
    [
      ["days", 1, 11, 0],
      ["days", 1, 16, 0],
      ["days", 1, 20, 0],
    ]
  );
});

await test("SAFETY: Gmail nodes ONLY create drafts and NEVER send emails (and unaddressed drafts omit sendTo)", () => {
  const gmailNodes = [...dailyWf.nodes, ...errorWf.nodes].filter(
    (n) => n.type === "n8n-nodes-base.gmail"
  );
  assert.equal(gmailNodes.length, 2, "Expected 2 Gmail Draft nodes (Verified To & No Recipient)");
  for (const g of gmailNodes) {
    assert.equal(g.parameters.resource, "draft", `${g.name} must target draft resource`);
    assert.equal(g.parameters.operation, "create", `${g.name} must only create drafts`);
  }
  const noRecipient = gmailNodes.find((g) => g.name.includes("No Recipient"));
  assert.ok(noRecipient, "No Recipient Gmail Draft node missing");
  assert.equal(noRecipient.parameters.options?.sendTo, undefined, "Unaddressed draft node must omit sendTo to prevent Gmail Invalid To header error");
});

await test("SECURITY: No hardcoded API keys in workflow JSONs or docker-compose.yml", () => {
  const files = [DAILY_WF_PATH, ERROR_WF_PATH, COMPOSE_PATH];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    assert.ok(!/fc-[a-zA-Z0-9]{16,}/.test(text), `Possible hardcoded Firecrawl key in ${f}`);
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(text), `Possible hardcoded Gemini key in ${f}`);
    assert.ok(!/GOCSPX-[0-9A-Za-z_-]{10,}/.test(text), `Possible hardcoded Google OAuth secret in ${f}`);
  }
  assert.ok(fs.existsSync(ENV_EXAMPLE_PATH), ".env.example missing");
});

await test("RESILIENCE: HTTP nodes have retries, batching, and continueRegularOutput; Sheet reads have alwaysOutputData", () => {
  const httpNodes = dailyWf.nodes.filter((n) => n.type === "n8n-nodes-base.httpRequest");
  assert.equal(httpNodes.length, 3, "Expected 3 HTTP Request nodes (Firecrawl Search, Firecrawl Scrape, Gemini)");
  for (const h of httpNodes) {
    assert.equal(h.retryOnFail, true, `${h.name} missing retryOnFail`);
    assert.ok(h.maxTries >= 3, `${h.name} should retry at least 3 times`);
    assert.equal(h.onError, "continueRegularOutput", `${h.name} must continueRegularOutput`);
    assert.ok(h.parameters.options?.batching?.batch?.batchSize === 1, `${h.name} should rate-limit via batchSize=1`);
  }

  const readNodes = dailyWf.nodes.filter(
    (n) => n.type === "n8n-nodes-base.googleSheets" && n.parameters.operation === "read"
  );
  assert.equal(readNodes.length, 3, "Expected 3 Google Sheets Read nodes");
  for (const r of readNodes) {
    assert.equal(r.alwaysOutputData, true, `${r.name} must set alwaysOutputData=true for empty sheets`);
  }

  // Verify all Google Sheets write nodes include columns.schema (required by n8n v4.5)
  const writeNodes = [...dailyWf.nodes, ...errorWf.nodes].filter(
    (n) => n.type === "n8n-nodes-base.googleSheets" && ["append", "appendOrUpdate"].includes(n.parameters.operation)
  );
  assert.ok(writeNodes.length >= 6);
  for (const w of writeNodes) {
    assert.ok(Array.isArray(w.parameters.columns?.schema) && w.parameters.columns.schema.length > 0, `${w.name} missing columns.schema`);
  }

  // Verify Code nodes do not rely on global `new URL(...)` (unavailable in n8n 2.x JS Task Runner)
  for (const n of [...dailyWf.nodes, ...errorWf.nodes]) {
    if (n.type === "n8n-nodes-base.code") {
      assert.ok(!/\bnew\s+URL\s*\(/.test(n.parameters.jsCode), `${n.name} must not call global new URL()`);
    }
  }
});

console.log("\n=== 2. End-to-End Job Discovery, Filtering, Deduplication & Anti-Hallucination Simulation ===");

await test("Full pipeline discovers 6 categories (incl. FDE), deduplicates, filters invalid jobs, scores qualified jobs, and strips hallucinated recruiter emails", () => {
  const env = makeBaseEnv();
  const nodeOutputs = {};

  // Step 1: Init Run Context
  const initOut = runCodeNode(dailyWf, "Init Run Context", { inputItems: [{ json: {} }], nodeOutputs, env });
  assert.equal(initOut.length, 1);
  const cfg = initOut[0].json;
  assert.ok(cfg.run_id.startsWith("run_"));
  assert.match(cfg.month_yyyy_mm, /^\d{4}-\d{2}$/);
  nodeOutputs["Init Run Context"] = initOut;

  // Step 2: Seed mock Google Sheets reads
  nodeOutputs["Read Monthly Usage"] = [{
    json: {
      month_yyyy_mm: cfg.month_yyyy_mm,
      firecrawl_credits_used: 120,
      firecrawl_searches: 30,
      firecrawl_scrapes: 60,
      gemini_calls: 25,
      gemini_tokens_used: 45000,
      drafts_created: 10,
      runs_count: 6,
    },
  }];
  nodeOutputs["Read Seen URLs"] = [{
    json: { normalized_url: "https://boards.greenhouse.io/alreadyseen/jobs/111" },
  }];
  nodeOutputs["Read Existing Jobs"] = [{
    json: {
      normalized_url: "https://jobs.lever.co/existingco/222",
      application_url: "https://jobs.lever.co/existingco/222?utm_source=test",
    },
  }];

  // Step 3: Check Budget & Build Queries
  const queryOut = runCodeNode(dailyWf, "Check Budget & Build Queries", { inputItems: [{ json: {} }], nodeOutputs, env });
  assert.equal(queryOut.length, 6, "Should generate all 6 category queries by default");
  assert.deepEqual(
    queryOut.map((q) => q.json.category),
    ["backend_go", "sde", "fullstack", "fde", "ai_llm", "grad_eng"]
  );
  assert.ok(queryOut.every((q) => q.json.budget_ok === true));
  nodeOutputs["Check Budget & Build Queries"] = queryOut;

  // Step 4: Mock Firecrawl /v2/search responses (mixing v2 nested data.web and flat data arrays!)
  const mockSearchResponses = [
    // Category 1: backend_go
    {
      json: {
        success: true,
        creditsUsed: 2,
        data: {
          web: [
            // Valid Go Backend Internship (India) - with verified email on page
            {
              url: "https://boards.greenhouse.io/scalegrid/jobs/1001?utm_source=google&gh_src=xyz",
              title: "Backend Engineering Intern (Go / Distributed Systems) - Bengaluru",
              description: "Build Go microservices with gRPC, Redis, PostgreSQL, and Kafka. Open to 2027 B.Tech students.",
            },
            // Duplicate of Seen_URLs with tracking params -> MUST be skipped
            {
              url: "https://www.boards.greenhouse.io/alreadyseen/jobs/111/?utm_medium=cpc&ref=home",
              title: "Go Intern",
              description: "Already seen",
            },
            // Senior Staff title -> MUST be pre-filtered BEFORE scraping
            {
              url: "https://jobs.lever.co/bigco/senior-go-999",
              title: "Senior Staff Backend Engineer (Go) - 5+ years",
              description: "Lead our distributed systems org.",
            },
            // Non-job editorial URL -> MUST be pre-filtered BEFORE scraping
            {
              url: "https://medium.com/@someone/how-to-get-go-internships",
              title: "How to get a Go Backend Internship",
              description: "Tips and tricks",
            },
          ],
        },
      },
    },
    // Category 2: sde
    {
      json: {
        success: true,
        creditsUsed: 2,
        data: [
          // Duplicate of scalegrid job across categories with trailing slash -> MUST dedup to 1
          {
            url: "https://boards.greenhouse.io/scalegrid/jobs/1001/",
            title: "Backend Engineering Intern (Go)",
            description: "Same job discovered under SDE category",
          },
          // Expired posting (will be caught after scrape)
          {
            url: "https://jobs.lever.co/closedcorp/sde-intern-3001",
            title: "Software Engineer Intern - India",
            description: "SDE intern role in Hyderabad",
          },
          // HTTP 404 scrape failure (unverified)
          {
            url: "https://jobs.ashbyhq.com/brokenlink/sde-404",
            title: "SDE-1 New Grad",
            description: "Software Engineer role",
          },
        ],
      },
    },
    // Category 3: fullstack
    {
      json: {
        success: true,
        creditsUsed: 2,
        data: {
          web: [
            // Incompatible graduation year (2025/2026 only, caught post-scrape)
            {
              url: "https://jobs.ashbyhq.com/oldbatch/fullstack-2026",
              title: "Full-Stack Engineer Intern (React / FastAPI)",
              description: "React and FastAPI internship in Bengaluru",
            },
            // CGPA > 7.8 blocker (caught post-scrape)
            {
              url: "https://boards.greenhouse.io/strictcgpa/jobs/4002",
              title: "Full-Stack Developer New Grad - India",
              description: "React, Python, Docker, AWS role",
            },
          ],
        },
      },
    },
    // Category 4: fde (Forward Deployed Engineer)
    {
      json: {
        success: true,
        creditsUsed: 2,
        data: {
          web: [
            // Valid Forward Deployed Software Engineer Intern (London / Remote) on job-boards.greenhouse.io
            {
              url: "https://job-boards.greenhouse.io/foundryai/jobs/7001?gh_src=board",
              title: "Forward Deployed Software Engineer Intern (FDE) - London / Remote",
              description: "Deploy end-to-end backend, full-stack, and RAG/LLM systems directly with enterprise customers using Python, Go, FastAPI, and React.",
            },
          ],
        },
      },
    },
    // Category 5: ai_llm
    {
      json: {
        success: true,
        creditsUsed: 2,
        data: {
          web: [
            // Valid International Remote AI / Voice AI / RAG Intern (NO recruiter email on page)
            {
              url: "https://jobs.ashbyhq.com/voiceflowai/ai-engineer-intern-5001",
              title: "AI / LLM Engineer Intern (Voice AI & RAG) - Remote",
              description: "Work on real-time Voice AI, RAG pipelines, Python, FastAPI, Docker, and AWS.",
            },
            // Mandatory 4+ years experience (hidden in full page, caught post-scrape)
            {
              url: "https://jobs.lever.co/expcorp/ai-eng-5002",
              title: "AI Platform Engineer (Python / LLM)",
              description: "Build production LLM infrastructure",
            },
            // Mandatory TS/SCI clearance (hidden in full page, caught post-scrape)
            {
              url: "https://boards.greenhouse.io/defensetech/jobs/5003",
              title: "AI Software Engineer (Entry Level)",
              description: "Work on Python and LLM systems",
            },
          ],
        },
      },
    },
    // Category 5: grad_eng
    {
      json: {
        success: true,
        creditsUsed: 2,
        data: {
          web: [
            // Valid 2027 Graduate Software Engineer (Singapore / International relocation)
            {
              url: "https://jobs.smartrecruiters.com/GlobalFin/grad-swe-2027",
              title: "2027 Graduate Software Engineer - Singapore / India",
              description: "University grad program for 2027 B.Tech CS/IT graduates. Go, Python, PostgreSQL, AWS.",
            },
            // Duplicate of Existing Jobs tab -> MUST be skipped
            {
              url: "https://jobs.lever.co/existingco/222?ref=board",
              title: "Existing Job",
              description: "Already saved",
            },
          ],
        },
      },
    },
  ];

  // Step 5: Deduplicate & Pre-Filter URLs
  const dedupOut = runCodeNode(dailyWf, "Deduplicate & Pre-Filter URLs", {
    inputItems: mockSearchResponses,
    nodeOutputs,
    env,
  });
  nodeOutputs["Deduplicate & Pre-Filter URLs"] = dedupOut;

  assert.equal(dedupOut[0].json.skip_scrape, false);
  const scrapedNormUrls = dedupOut.map((x) => x.json.normalized_url);
  assert.equal(scrapedNormUrls.length, 10, `Expected 10 unique pre-filtered URLs, got ${scrapedNormUrls.length}: ${scrapedNormUrls.join(", ")}`);
  // Ensure duplicates & pre-filtered items did NOT make it into scrape list
  assert.ok(!scrapedNormUrls.includes("https://boards.greenhouse.io/alreadyseen/jobs/111"));
  assert.ok(!scrapedNormUrls.includes("https://jobs.lever.co/existingco/222"));
  assert.ok(!scrapedNormUrls.includes("https://jobs.lever.co/bigco/senior-go-999"));
  assert.ok(!scrapedNormUrls.includes("https://medium.com/@someone/how-to-get-go-internships"));
  // Ensure tracking params stripped cleanly
  assert.ok(scrapedNormUrls.includes("https://boards.greenhouse.io/scalegrid/jobs/1001"));

  // Step 6: Mock Firecrawl /v2/scrape responses mapped by URL
  const scrapeFixtureByUrl = {
    "https://boards.greenhouse.io/scalegrid/jobs/1001": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "Backend Engineering Intern (Go) - ScaleGrid" },
        markdown: `# Backend Engineering Intern (Go / Distributed Systems) - Bengaluru, India
ScaleGrid is hiring a 2027 B.Tech Backend Intern to build high-throughput Go microservices using gRPC, Redis, PostgreSQL, Kafka, and Docker on AWS.
Eligibility: Currently pursuing B.Tech/B.E. in CS/IT (2027 graduating batch), 7.0+ CGPA, 0-1 years experience (prior internship is a strong plus).
You will also help with API security testing and distributed tracing.
Apply online or email our recruiting team directly at hiring@scalegrid.io (do not email noreply@scalegrid.io).`,
      },
    },
    "https://jobs.ashbyhq.com/voiceflowai/ai-engineer-intern-5001": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "AI / LLM Engineer Intern - VoiceFlowAI" },
        markdown: `# AI / LLM Engineer Intern (Real-Time Voice AI & RAG) - Remote (Global / India welcome)
Join VoiceFlowAI to build low-latency real-time Voice AI agents and production RAG pipelines using Python, FastAPI, PostgreSQL, Redis, Docker, and React.
Open to undergraduate students graduating in 2027 with hands-on LLM/RAG project experience.
Note: Please submit through the portal below. For technical support with the portal contact support@voiceflowai.com.`,
      },
    },
    "https://job-boards.greenhouse.io/foundryai/jobs/7001": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "Forward Deployed Software Engineer Intern (FDE) - FoundryAI" },
        markdown: `# Forward Deployed Software Engineer Intern (FDE) - London / Remote (Visa Sponsorship)
FoundryAI is looking for a 2027 B.Tech CS/IT student to join our Forward Deployed Engineering team.
You will partner directly with customers to ship backend APIs (Go, Python, FastAPI), React interfaces, Docker/AWS deployments, and RAG/Voice AI integrations.
Eligibility: Graduating in 2027, strong full-stack/backend fundamentals, 0-1 years experience.
Questions? Email talent@foundryai.io.`,
      },
    },
    "https://jobs.smartrecruiters.com/GlobalFin/grad-swe-2027": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "2027 Graduate Software Engineer - GlobalFin" },
        markdown: `# 2027 Graduate Software Engineer (SDE-1) - Singapore / Bengaluru (Visa Sponsorship Provided)
GlobalFin's University Graduate Engineering Program is open to 2027 B.Tech IT and CS graduates (minimum CGPA 7.5).
Tech stack: Go, Python, FastAPI, microservices, Kafka, PostgreSQL, React, Docker, and AWS.
If you have questions about campus recruiting, reach out to campus.recruiting@globalfin.com.`,
      },
    },
    "https://jobs.lever.co/closedcorp/sde-intern-3001": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "Software Engineer Intern" },
        markdown: `# Software Engineer Intern - Hyderabad
Sorry, we couldn't find that job. This job is no longer available and applications are closed. Please browse our other openings on the main careers portal for future internships and new grad engineering opportunities in India and globally.`,
      },
    },
    "https://jobs.ashbyhq.com/brokenlink/sde-404": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 404, title: "Not Found" },
        markdown: "404 page not found",
      },
    },
    "https://jobs.ashbyhq.com/oldbatch/fullstack-2026": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "Full-Stack Intern" },
        markdown: `# Full-Stack Intern (React / FastAPI) - Bengaluru
Build modern React frontends and FastAPI + PostgreSQL APIs in Docker on AWS.
Eligibility: Exclusively for Class of 2025 and 2026 graduates. Candidates must have completed their final exams by June 2026.`,
      },
    },
    "https://boards.greenhouse.io/strictcgpa/jobs/4002": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "Full-Stack Developer New Grad" },
        markdown: `# Full-Stack Developer New Grad - India
Join our engineering team working with React, Python, FastAPI, Redis, Docker, and AWS.
Eligibility: Open to 2027 B.Tech graduates. Minimum CGPA of 8.5 required with no active backlogs.`,
      },
    },
    "https://jobs.lever.co/expcorp/ai-eng-5002": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "AI Platform Engineer" },
        markdown: `# AI Platform Engineer - Remote
We are building distributed LLM inference platforms with Python, Go, Kafka, and AWS.
Requirements: Minimum 4+ years of professional software engineering experience building production systems.`,
      },
    },
    "https://boards.greenhouse.io/defensetech/jobs/5003": {
      success: true,
      creditsUsed: 1,
      data: {
        metadata: { statusCode: 200, title: "AI Software Engineer (Entry Level)" },
        markdown: `# AI Software Engineer (Entry Level)
Work on Python, FastAPI, RAG, and distributed systems for defense analytics.
Mandatory Requirement: Active TS/SCI security clearance required and US citizenship is required from day one.`,
      },
    },
  };

  const mockScrapeResponses = dedupOut.map((item) => ({
    json: scrapeFixtureByUrl[item.json.normalized_url],
  }));

  // Step 7: Post-Scrape Rule Filter & Scorer
  const ruleOut = runCodeNode(dailyWf, "Post-Scrape Rule Filter & Scorer", {
    inputItems: mockScrapeResponses,
    nodeOutputs,
    env,
  });
  nodeOutputs["Post-Scrape Rule Filter & Scorer"] = ruleOut;

  assert.equal(ruleOut[0].json.skip_gemini, false);
  const survivedUrls = ruleOut.map((x) => x.json.normalized_url).sort();
  assert.deepEqual(survivedUrls, [
    "https://boards.greenhouse.io/scalegrid/jobs/1001",
    "https://job-boards.greenhouse.io/foundryai/jobs/7001",
    "https://jobs.ashbyhq.com/voiceflowai/ai-engineer-intern-5001",
    "https://jobs.smartrecruiters.com/GlobalFin/grad-swe-2027",
  ], "ONLY the 4 valid jobs (incl. FDE) should survive cheap rule filtering before Gemini!");

  // Verify regex extracted ONLY real hiring emails and excluded noreply@/support@
  const scalegridItem = ruleOut.find((x) => x.json.normalized_url.includes("scalegrid")).json;
  assert.deepEqual(scalegridItem.extracted_emails, ["hiring@scalegrid.io"]);
  // Verify Ashu's real resume projects & achievements are embedded in Gemini systemInstruction
  const sysText = scalegridItem.gemini_request_body.systemInstruction.parts[0].text;
  assert.ok(sysText.includes("Ashu Panchal"));
  assert.ok(sysText.includes("VoxAssess") && sysText.includes("DeployHub") && sysText.includes("UrbanPrime"));
  assert.ok(sysText.includes("RS256 JWT") && sysText.includes("LeetCode peak 1834"));
  const voiceflowItem = ruleOut.find((x) => x.json.normalized_url.includes("voiceflowai")).json;
  assert.deepEqual(voiceflowItem.extracted_emails, [], "support@ should be filtered out");

  // Step 8: Mock Gemini API responses (including intentional hallucinated email on VoiceFlowAI!)
  const geminiFixtureByUrl = {
    "https://boards.greenhouse.io/scalegrid/jobs/1001": {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              company: "ScaleGrid",
              role_title: "Backend Engineering Intern (Go / Distributed Systems)",
              location: "Bengaluru, India",
              region: "India",
              role_type: "Internship",
              verified_open: true,
              is_expired_or_closed: false,
              graduation_year_compatible: true,
              experience_compatible: true,
              match_score: 94,
              recommendation: "STRONG_MATCH",
              matched_skills: ["Go", "Microservices", "gRPC", "Redis", "PostgreSQL", "Kafka", "Docker", "AWS", "Security Testing"],
              missing_skills_or_gaps: [],
              match_reasoning: "Direct match with 5 production Go microservices at Credes, gRPC, Redis, PostgreSQL, Kafka, and 2027 B.Tech IT eligibility.",
              verified_recruiter_email: "hiring@scalegrid.io",
              why_me_answer: "During my backend internship at Credes, I built and shipped 5 production Go microservices using gRPC, Redis, PostgreSQL, and Kafka.",
              application_cover_note: "Hi ScaleGrid team, I am a 2027 B.Tech IT student with production Go microservices experience at Credes...",
              cold_email_subject: "2027 B.Tech IT Backend Intern Application - Go/gRPC/Kafka (Credes Intern)",
              cold_email_body: "Hi ScaleGrid Hiring Team,\n\nI built 5 production Go microservices at Credes using gRPC, Redis, PostgreSQL, and Kafka and would love to contribute as a Backend Intern.\n\nBest,\nAshu",
            }),
          }],
        },
      }],
      usageMetadata: { totalTokenCount: 1450 },
    },
    "https://jobs.ashbyhq.com/voiceflowai/ai-engineer-intern-5001": {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              company: "VoiceFlowAI",
              role_title: "AI / LLM Engineer Intern (Voice AI & RAG)",
              location: "Remote",
              region: "Remote",
              role_type: "AI Engineer",
              verified_open: true,
              is_expired_or_closed: false,
              graduation_year_compatible: true,
              experience_compatible: true,
              match_score: 88,
              recommendation: "STRONG_MATCH",
              matched_skills: ["Python", "FastAPI", "Voice AI", "RAG", "Redis", "PostgreSQL", "Docker", "React"],
              missing_skills_or_gaps: [],
              match_reasoning: "Strong fit with real-time Voice AI/RAG projects, FastAPI, Python, and React.",
              // INTENTIONAL LLM HALLUCINATION TEST: this email is NOT on the scraped page!
              verified_recruiter_email: "recruiting@voiceflowai.com",
              why_me_answer: "I have built real-time Voice AI and RAG applications with Python, FastAPI, Redis, and React.",
              application_cover_note: "Hi VoiceFlowAI team, my real-time Voice AI and RAG project experience aligns directly...",
              cold_email_subject: "AI/LLM Engineer Intern - Real-Time Voice AI & RAG Builder",
              cold_email_body: "Hi VoiceFlowAI Team,\n\nI have built real-time Voice AI and RAG pipelines using Python, FastAPI, and React...\n\nBest,\nAshu",
            }),
          }],
        },
      }],
      usageMetadata: { totalTokenCount: 1320 },
    },
    "https://job-boards.greenhouse.io/foundryai/jobs/7001": {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              company: "FoundryAI",
              role_title: "Forward Deployed Software Engineer Intern (FDE)",
              location: "London / Remote",
              region: "International",
              role_type: "Forward Deployed Engineer (FDE)",
              verified_open: true,
              is_expired_or_closed: false,
              graduation_year_compatible: true,
              experience_compatible: true,
              match_score: 91,
              recommendation: "STRONG_MATCH",
              matched_skills: ["Go", "Python", "FastAPI", "React", "Docker", "AWS", "RAG", "Voice AI"],
              missing_skills_or_gaps: [],
              match_reasoning: "Strong FDE fit combining Credes Go microservices, FastAPI/React full-stack shipping, and real-time Voice AI/RAG systems.",
              verified_recruiter_email: "talent@foundryai.io",
              why_me_answer: "I ship end-to-end systems rapidly—from 5 production Go microservices at Credes to full-stack FastAPI/React Voice AI & RAG apps.",
              application_cover_note: "Applying for the FoundryAI FDE Intern role...",
              cold_email_subject: "2027 B.Tech IT FDE Intern - Go, FastAPI, React & Voice AI/RAG",
              cold_email_body: "Hi FoundryAI Team,\n\nI love shipping production backend and AI systems directly to users...\n\nBest,\nAshu",
            }),
          }],
        },
      }],
      usageMetadata: { totalTokenCount: 1380 },
    },
    "https://jobs.smartrecruiters.com/GlobalFin/grad-swe-2027": {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              company: "GlobalFin",
              role_title: "2027 Graduate Software Engineer",
              location: "Singapore / Bengaluru",
              region: "International",
              role_type: "Graduate Program",
              verified_open: true,
              is_expired_or_closed: false,
              graduation_year_compatible: true,
              experience_compatible: true,
              match_score: 66,
              recommendation: "GOOD_MATCH",
              matched_skills: ["Go", "Python", "FastAPI", "Kafka", "PostgreSQL", "React", "AWS"],
              missing_skills_or_gaps: ["Financial domain experience (nice to have)"],
              match_reasoning: "Solid 2027 grad match; score below draft threshold (70) so saved to Sheets without Gmail draft.",
              verified_recruiter_email: "campus.recruiting@globalfin.com",
              why_me_answer: "2027 B.Tech IT student (7.8 CGPA) with production Go microservices at Credes.",
              application_cover_note: "Applying to GlobalFin 2027 Graduate Software Engineer program...",
              cold_email_subject: "2027 Graduate Software Engineer - Ashu",
              cold_email_body: "Hi GlobalFin Campus Recruiting Team,\n\nI am applying for the 2027 Graduate SWE role...\n\nBest,\nAshu",
            }),
          }],
        },
      }],
      usageMetadata: { totalTokenCount: 1210 },
    },
  };

  const mockGeminiResponses = ruleOut.map((item) => ({
    json: geminiFixtureByUrl[item.json.normalized_url],
  }));

  // Step 9: Verify Gemini Output & Guardrails
  const verifiedOut = runCodeNode(dailyWf, "Verify Gemini Output & Guardrails", {
    inputItems: mockGeminiResponses,
    nodeOutputs,
    env,
  });
  nodeOutputs["Verify Gemini Output & Guardrails"] = verifiedOut;

  assert.equal(verifiedOut.length, 4);

  const sg = verifiedOut.find((x) => x.json.company === "ScaleGrid").json;
  assert.equal(sg.qualifies_to_save, true);
  assert.equal(sg.qualifies_for_draft, true);
  assert.equal(sg.verified_recruiter_email, "hiring@scalegrid.io");
  assert.equal(sg.recruiter_email_source, "VERIFIED_ON_PAGE");
  assert.equal(sg.draft_to, "hiring@scalegrid.io");
  assert.ok(!sg.draft_subject.includes("[ADD VERIFIED RECIPIENT]"));

  const fa = verifiedOut.find((x) => x.json.company === "FoundryAI").json;
  assert.equal(fa.role_type, "Forward Deployed Engineer (FDE)");
  assert.equal(fa.qualifies_to_save, true);
  assert.equal(fa.qualifies_for_draft, true);
  assert.equal(fa.verified_recruiter_email, "talent@foundryai.io");

  const vf = verifiedOut.find((x) => x.json.company === "VoiceFlowAI").json;
  assert.equal(vf.qualifies_to_save, true);
  assert.equal(vf.qualifies_for_draft, true);
  // ANTI-HALLUCINATION PROOF: fabricated recruiting@voiceflowai.com MUST be stripped!
  assert.equal(vf.verified_recruiter_email, "", "Hallucinated recruiter email MUST be stripped!");
  assert.equal(vf.recruiter_email_source, "NONE_FOUND_ON_PAGE");
  assert.equal(vf.draft_to, "");
  assert.ok(vf.draft_subject.startsWith("[ADD VERIFIED RECIPIENT] "));
  assert.ok(vf.draft_body.includes("No verified recruiter email was found"));

  const gf = verifiedOut.find((x) => x.json.company === "GlobalFin").json;
  assert.equal(gf.qualifies_to_save, true);
  assert.equal(gf.qualifies_for_draft, false, "Score 66 < MIN_DRAFT_SCORE 70 should save to Sheets but NOT create a Gmail draft");
  assert.equal(gf.verified_recruiter_email, "campus.recruiting@globalfin.com");

  // Step 10: Draft Context Restore & Draft Sheet Update
  const qualifiedOnly = verifiedOut.filter((x) => x.json.qualifies_to_save);
  nodeOutputs["Qualified Verified Job?"] = qualifiedOnly;
  const mockSavedSheetRows = qualifiedOnly.map((x) => ({ json: { normalized_url: x.json.normalized_url, company: x.json.company } }));
  const restored = runCodeNode(dailyWf, "Restore Job Context for Draft", {
    inputItems: mockSavedSheetRows,
    nodeOutputs,
    env,
  });
  assert.equal(restored.length, 4);
  const eligibleDrafts = restored.filter((x) => x.json.qualifies_for_draft);
  assert.equal(eligibleDrafts.length, 3);
  const verifiedEmailDrafts = eligibleDrafts.filter((x) => Boolean(x.json.draft_to));
  const unaddressedDrafts = eligibleDrafts.filter((x) => !x.json.draft_to);
  assert.equal(verifiedEmailDrafts.length, 2);
  assert.equal(unaddressedDrafts.length, 1);
  nodeOutputs["Has Verified Recruiter Email?"] = {
    0: verifiedEmailDrafts,
    1: unaddressedDrafts,
  };

  const verifiedDraftUpdates = runCodeNode(dailyWf, "Prepare Verified Draft Update", {
    inputItems: [{ json: { id: "r_draft_001" } }, { json: { id: "r_draft_003" } }],
    nodeOutputs,
    env,
  });
  assert.equal(verifiedDraftUpdates.length, 2);
  assert.equal(verifiedDraftUpdates[0].json.gmail_draft_id, "r_draft_001");
  assert.equal(verifiedDraftUpdates[0].json.application_status, "Draft Ready");

  const unaddressedDraftUpdates = runCodeNode(dailyWf, "Prepare Unaddressed Draft Update", {
    inputItems: [{ json: { id: "r_draft_002" } }],
    nodeOutputs,
    env,
  });
  assert.equal(unaddressedDraftUpdates.length, 1);
  assert.equal(unaddressedDraftUpdates[0].json.gmail_draft_id, "r_draft_002");
  assert.equal(unaddressedDraftUpdates[0].json.application_status, "Draft Ready (Add Recipient)");

  // Step 11: Seen URLs & Final Monthly Usage + Execution Log
  const seenRows = runCodeNode(dailyWf, "Prepare Seen URLs", {
    inputItems: verifiedOut,
    nodeOutputs,
    env,
  });
  assert.equal(seenRows.length, 12, "2 pre-filtered + 6 post-scrape rejected/unverified + 4 Gemini-evaluated = 12 unique Seen_URLs records");

  const finalLog = runCodeNode(dailyWf, "Build Final Usage & Log", {
    inputItems: verifiedOut,
    nodeOutputs,
    env,
  })[0].json;

  assert.equal(finalLog.status, "SUCCESS");
  assert.equal(finalLog.categories_searched, 6);
  assert.equal(finalLog.urls_scraped, 10);
  assert.equal(finalLog.passed_rule_filter, 4);
  assert.equal(finalLog.gemini_scored, 4);
  assert.equal(finalLog.jobs_saved, 4);
  assert.equal(finalLog.drafts_eligible, 3);
  assert.equal(finalLog.firecrawl_credits_run, 22, "12 search credits + 10 scrape credits = 22");
  assert.equal(finalLog.firecrawl_credits_month_total, 142, "120 previous + 22 = 142");
  assert.equal(finalLog.gemini_calls_run, 4);
  assert.equal(finalLog.gemini_calls_month_total, 29, "25 previous + 4 = 29");
  assert.equal(finalLog.gemini_tokens_used, 45000 + 1450 + 1380 + 1320 + 1210);
});

await test("3x/day scheduled slots (11 AM / 4 PM / 8 PM IST) stagger 2 categories per slot with per-slot scrape caps", () => {
  const expectedByHour = [
    { hour: "11", slot: "morning_11am", cats: ["backend_go", "sde"] },
    { hour: "16", slot: "afternoon_4pm", cats: ["fullstack", "fde"] },
    { hour: "20", slot: "evening_8pm", cats: ["ai_llm", "grad_eng"] },
  ];
  for (const tc of expectedByHour) {
    const env = makeBaseEnv({
      STAGGER_CATEGORIES_BY_SLOT: "true",
      FORCE_IST_HOUR: tc.hour,
      MAX_SCRAPES_PER_SLOT: "4",
      MAX_GEMINI_CALLS_PER_SLOT: "4",
    });
    const initOut = runCodeNode(dailyWf, "Init Run Context", {
      inputItems: [{ json: { timestamp: "2026-12-02T05:30:00.000Z" } }],
      nodeOutputs: {},
      env,
    });
    assert.equal(initOut[0].json.trigger_mode, "scheduled");
    assert.equal(initOut[0].json.schedule_slot, tc.slot);
    assert.equal(initOut[0].json.max_scrapes_per_run, 4);
    assert.equal(initOut[0].json.max_gemini_calls_per_run, 4);

    const queryOut = runCodeNode(dailyWf, "Check Budget & Build Queries", {
      inputItems: [{ json: {} }],
      nodeOutputs: { "Init Run Context": initOut, "Read Monthly Usage": [{ json: {} }] },
      env,
    });
    assert.deepEqual(queryOut.map((q) => q.json.category), tc.cats);
  }
});

await test("ENABLED_CATEGORIES allows selecting a custom subset of job tracks", () => {
  const env = makeBaseEnv({ ENABLED_CATEGORIES: "backend_go,fde,fullstack" });
  const initOut = runCodeNode(dailyWf, "Init Run Context", { inputItems: [{ json: {} }], nodeOutputs: {}, env });
  const nodeOutputs = {
    "Init Run Context": initOut,
    "Read Monthly Usage": [{ json: {} }],
  };
  const queryOut = runCodeNode(dailyWf, "Check Budget & Build Queries", { inputItems: [{ json: {} }], nodeOutputs, env });
  assert.deepEqual(
    queryOut.map((q) => q.json.category),
    ["backend_go", "fullstack", "fde"]
  );
});

await test("Monthly Firecrawl credit budget limit halts gracefully and logs BUDGET_EXCEEDED", () => {
  const env = makeBaseEnv({ FIRECRAWL_MONTHLY_CREDIT_LIMIT: "850" });
  const initOut = runCodeNode(dailyWf, "Init Run Context", { inputItems: [{ json: {} }], nodeOutputs: {}, env });
  const monthKey = initOut[0].json.month_yyyy_mm;

  const nodeOutputs = {
    "Init Run Context": initOut,
    "Read Monthly Usage": [{
      json: {
        month_yyyy_mm: monthKey,
        firecrawl_credits_used: 845, // Only 5 left; 5 searches need 10
        gemini_calls: 100,
      },
    }],
  };

  const budgetOut = runCodeNode(dailyWf, "Check Budget & Build Queries", { inputItems: [{ json: {} }], nodeOutputs, env });
  assert.equal(budgetOut.length, 1);
  assert.equal(budgetOut[0].json.budget_ok, false);
  assert.ok(budgetOut[0].json.halt_reason.includes("Firecrawl monthly budget reached"));

  const haltLog = runCodeNode(dailyWf, "Format Budget Exceeded Log", { inputItems: budgetOut, nodeOutputs, env })[0].json;
  assert.equal(haltLog.status, "BUDGET_EXCEEDED");
  assert.equal(haltLog.firecrawl_credits_run, 0);
  assert.equal(haltLog.firecrawl_credits_month_total, 845);
});

await test("Monthly Gemini call limit halts gracefully", () => {
  const env = makeBaseEnv({ GEMINI_MONTHLY_CALL_LIMIT: "400" });
  const initOut = runCodeNode(dailyWf, "Init Run Context", { inputItems: [{ json: {} }], nodeOutputs: {}, env });
  const nodeOutputs = {
    "Init Run Context": initOut,
    "Read Monthly Usage": [{
      json: {
        month_yyyy_mm: initOut[0].json.month_yyyy_mm,
        firecrawl_credits_used: 100,
        gemini_calls: 400,
      },
    }],
  };
  const budgetOut = runCodeNode(dailyWf, "Check Budget & Build Queries", { inputItems: [{ json: {} }], nodeOutputs, env });
  assert.equal(budgetOut[0].json.budget_ok, false);
  assert.ok(budgetOut[0].json.halt_reason.includes("Gemini monthly call limit reached"));
});

await test("DRY_RUN_NO_DRAFTS=true saves verified jobs but suppresses Gmail draft creation", () => {
  const env = makeBaseEnv({ DRY_RUN_NO_DRAFTS: "true" });
  const initOut = runCodeNode(dailyWf, "Init Run Context", { inputItems: [{ json: {} }], nodeOutputs: {}, env });
  const cfg = initOut[0].json;
  assert.equal(cfg.dry_run_no_drafts, true);

  const jobInput = {
    json: {
      url: "https://boards.greenhouse.io/acme/jobs/1",
      normalized_url: "https://boards.greenhouse.io/acme/jobs/1",
      category: "backend_go",
      page_title: "Go Backend Intern",
      scrape_verified_open: true,
      rule_score: 80,
      extracted_emails: [],
      primary_verified_email: "",
      scraped_markdown: "Go microservices intern role open for 2027 students",
      run_meta: {
        cfg,
        month_usage: { firecrawl_credits_used: 0, gemini_calls: 0, gemini_tokens_used: 0, drafts_created: 0, runs_count: 0 },
        errors_count: 0,
        notes: [],
        jobs_saved: 0,
        drafts_eligible: 0,
        gemini_calls_run: 0,
        gemini_scored: 0,
        gemini_tokens_run: 0,
      },
      seen_records: [],
    },
  };
  const geminiResp = {
    json: {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              company: "Acme",
              role_title: "Go Backend Intern",
              location: "Bengaluru",
              region: "India",
              role_type: "Internship",
              verified_open: true,
              is_expired_or_closed: false,
              graduation_year_compatible: true,
              experience_compatible: true,
              match_score: 92,
              recommendation: "STRONG_MATCH",
              matched_skills: ["Go"],
              missing_skills_or_gaps: [],
              match_reasoning: "Great fit",
              verified_recruiter_email: "",
              why_me_answer: "Built 5 Go microservices at Credes.",
              application_cover_note: "Cover note",
              cold_email_subject: "Subject",
              cold_email_body: "Body",
            }),
          }],
        },
      }],
      usageMetadata: { totalTokenCount: 500 },
    },
  };

  const out = runCodeNode(dailyWf, "Verify Gemini Output & Guardrails", {
    inputItems: [geminiResp],
    nodeOutputs: { "Post-Scrape Rule Filter & Scorer": [jobInput] },
    env,
  });
  assert.equal(out[0].json.qualifies_to_save, true);
  assert.equal(out[0].json.qualifies_for_draft, false);
});

await test("Brand-new empty Google Sheets tabs ([{ json: {} }]) and Gemini verified_open=false are handled safely", () => {
  const env = makeBaseEnv();
  const initOut = runCodeNode(dailyWf, "Init Run Context", { inputItems: [{ json: {} }], nodeOutputs: {}, env });
  const cfg = initOut[0].json;
  const nodeOutputs = {
    "Init Run Context": initOut,
    "Read Monthly Usage": [{ json: {} }],
    "Read Seen URLs": [{ json: {} }],
    "Read Existing Jobs": [{ json: {} }],
  };
  const qOut = runCodeNode(dailyWf, "Check Budget & Build Queries", { inputItems: [{ json: {} }], nodeOutputs, env });
  assert.equal(qOut.length, 6);
  assert.equal(qOut[0].json.month_usage.firecrawl_credits_used, 0);

  // Verify Gemini verified_open=false is NEVER saved or drafted
  const jobInput = {
    json: {
      url: "https://boards.greenhouse.io/closedcheck/jobs/9",
      normalized_url: "https://boards.greenhouse.io/closedcheck/jobs/9",
      category: "sde",
      page_title: "SDE Intern",
      scrape_verified_open: true,
      rule_score: 70,
      extracted_emails: [],
      primary_verified_email: "",
      scraped_markdown: "SDE intern role in India",
      run_meta: {
        cfg,
        month_usage: qOut[0].json.month_usage,
        errors_count: 0,
        notes: [],
        jobs_saved: 0,
        drafts_eligible: 0,
        gemini_calls_run: 0,
        gemini_scored: 0,
        gemini_tokens_run: 0,
      },
      seen_records: [],
    },
  };
  const closedGemini = {
    json: {
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              company: "ClosedCheck",
              role_title: "SDE Intern",
              location: "India",
              region: "India",
              role_type: "Internship",
              verified_open: false,
              is_expired_or_closed: true,
              graduation_year_compatible: true,
              experience_compatible: true,
              match_score: 90,
              recommendation: "STRONG_MATCH",
              matched_skills: ["Go"],
              missing_skills_or_gaps: [],
              match_reasoning: "Notice indicates role closed.",
              verified_recruiter_email: "",
              why_me_answer: "",
              application_cover_note: "",
              cold_email_subject: "",
              cold_email_body: "",
            }),
          }],
        },
      }],
      usageMetadata: { totalTokenCount: 400 },
    },
  };
  const out = runCodeNode(dailyWf, "Verify Gemini Output & Guardrails", {
    inputItems: [closedGemini],
    nodeOutputs: { "Post-Scrape Rule Filter & Scorer": [jobInput] },
    env,
  });
  assert.equal(out[0].json.verification_status, "UNVERIFIED_OR_CLOSED");
  assert.equal(out[0].json.qualifies_to_save, false);
  assert.equal(out[0].json.qualifies_for_draft, false);
});

await test("Error Handler workflow formats fatal error logs for Execution_Logs", () => {
  const errOut = runCodeNode(errorWf, "Format Fatal Error Log", {
    inputItems: [{
      json: {
        execution: {
          id: "9941",
          lastNodeExecuted: "Read Monthly Usage",
          error: { message: "Google Sheets OAuth token expired" },
        },
        workflow: { name: "Daily Job Discovery & Matching (8 AM IST)" },
      },
    }],
    nodeOutputs: {},
    env: makeBaseEnv(),
  });
  assert.equal(errOut.length, 1);
  assert.equal(errOut[0].json.status, "FATAL_ERROR");
  assert.equal(errOut[0].json.run_id, "err_9941");
  assert.ok(errOut[0].json.notes.includes("Read Monthly Usage"));
  assert.ok(errOut[0].json.notes.includes("OAuth token expired"));
});

// ---------------------------------------------------------------------------
// Optional Live Smoke Test (--live): Uses real .env Firecrawl & Gemini APIs
// ---------------------------------------------------------------------------
if (process.argv.includes("--live")) {
  console.log("\n=== 3. Live API Smoke Test (Firecrawl Search + Scrape + Gemini) ===");
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) {
    console.error("  [FAIL] .env not found. Copy .env.example to .env and add FIRECRAWL_API_KEY + GEMINI_API_KEY.");
    failed += 1;
  } else {
    const liveEnv = {};
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) liveEnv[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }

    await test("Live Firecrawl /v2/search (1 query, limit 2)", async () => {
      assert.ok(liveEnv.FIRECRAWL_API_KEY && !liveEnv.FIRECRAWL_API_KEY.includes("your-"), "Set real FIRECRAWL_API_KEY in .env");
      const res = await fetch("https://api.firecrawl.dev/v2/search", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${liveEnv.FIRECRAWL_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: '("Golang" OR "Go backend") ("intern" OR "new grad") (site:boards.greenhouse.io OR site:jobs.lever.co)',
          limit: 2,
          tbs: "qdr:w",
          sources: ["web"],
        }),
      });
      assert.equal(res.status, 200, `Firecrawl HTTP ${res.status}: ${await res.clone().text()}`);
      const body = await res.json();
      assert.equal(body.success, true);
      const items = Array.isArray(body.data) ? body.data : (body.data?.web || []);
      console.log(`         Live Firecrawl returned ${items.length} result(s) (creditsUsed=${body.creditsUsed ?? "n/a"})`);
    });

    await test("Live Gemini Developer API free-tier structured JSON response", async () => {
      assert.ok(liveEnv.GEMINI_API_KEY && !liveEnv.GEMINI_API_KEY.includes("your-"), "Set real GEMINI_API_KEY in .env");
      const model = liveEnv.GEMINI_MODEL || "gemini-3.5-flash-lite";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: {
            "x-goog-api-key": liveEnv.GEMINI_API_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: 'Return JSON {"ok": true, "model_check": "ready"}' }] }],
            generationConfig: {
              responseMimeType: "application/json",
              responseSchema: {
                type: "object",
                required: ["ok", "model_check"],
                properties: { ok: { type: "boolean" }, model_check: { type: "string" } },
              },
            },
          }),
        }
      );
      assert.equal(res.status, 200, `Gemini HTTP ${res.status}: ${await res.clone().text()}`);
      const body = await res.json();
      const parsed = JSON.parse(body.candidates[0].content.parts[0].text);
      assert.equal(parsed.ok, true);
      console.log(`         Live Gemini (${model}) responded cleanly (tokens=${body.usageMetadata?.totalTokenCount ?? "n/a"})`);
    });
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed.\n`);
if (failed > 0) process.exit(1);
