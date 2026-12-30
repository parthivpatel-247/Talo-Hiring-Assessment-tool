export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  // Resume PDFs are stored in the team's own D1 database (src/lib/files.ts), not R2.

  // Two teams on one site (src/lib/teams.ts): the Writers team's own database
  // (talo-docs-db). With it bound, Talo serves Support and Writers; without it Talo is
  // a single-team site as before.
  DB_WRITERS?: D1Database;
  // Set per request for a Writers request (never in wrangler.toml): the main database,
  // where every staff account, session, invite and sign-in counter lives.
  AUTH_DB?: D1Database;
  // Set per request for a Writers request: the candidate cookie's name, so a student
  // taking both tests in one browser keeps two separate sign-ins.
  CANDIDATE_COOKIE?: string;
  // Set per request: which team this request is for ("support" | "writers").
  TEAM_ID?: string;
  // Writers-team settings in the main config: WRITERS_<NAME> overrides <NAME> for
  // Writers requests (e.g. WRITERS_PART1_DURATION_MINUTES). See src/lib/teams.ts.
  [key: `WRITERS_${string}`]: string | undefined;

  OPENAI_API_KEY: string;
  OPENAI_MODEL?: string;
  OPENAI_FALLBACK_MODEL?: string; // tried when OpenAI refuses OPENAI_MODEL (src/lib/openai.ts)
  OPENAI_BASE_URL?: string; // local testing only (a stand-in for api.openai.com)
  // Hevo's code-running server for any language (src/lib/coderunner.ts, docs/CODE-RUNNER.md): secrets.
  CODE_RUNNER_URL?: string;
  CODE_RUNNER_KEY?: string;
  // Files in Amazon S3 instead of D1 (src/lib/s3.ts, docs/STORAGE.md): FILE_STORE = "s3" and these secrets.
  FILE_STORE?: string;
  S3_BUCKET?: string;
  S3_REGION?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
  S3_ENDPOINT?: string;
  S3_PREFIX?: string;
  ADMIN_EMAIL?: string; // email the manager signs in with (paired with ADMIN_PASSWORD)
  ADMIN_PASSWORD: string; // manager (full access)
  PANEL_EMAIL?: string; // email the panel bootstrap signs in with (paired with PANEL_PASSWORD)
  PANEL_PASSWORD?: string; // panel member (limited access); optional
  SESSION_SECRET: string;
  // Staff sign-in with Google (both sites; optional). A Google OAuth "Web application"
  // client whose redirect URI is <site>/api/admin/auth/google/callback. Both are set
  // with `wrangler secret put`; with either missing, the Google button is not shown.
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  // Google sign-in on company hosts (src/lib/google-relay.ts): WORKSPACE_GOOGLE = "true" and Hevo's host as GOOGLE_RELAY_HOST.
  WORKSPACE_GOOGLE?: string;
  GOOGLE_RELAY_HOST?: string;
  GOOGLE_REDIRECT_URI?: string; // set by Talo on a company's requests
  GOOGLE_RELAY_SECRET?: string; // likewise
  // Email for invites and one-time sign-in codes (optional): "resend" or "sendgrid",
  // a sender on a domain verified with that provider, and its API key (secret).
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  EMAIL_API_KEY?: string;
  // Interview tool (ScreenAI) handoff: all three set = on (src/lib/interview-tool.ts). Secrets.
  INTERVIEW_TOOL_URL?: string;
  INTERVIEW_TOOL_KEY?: string;
  INTERVIEW_TOOL_WEBHOOK_SECRET?: string;
  // Company workspaces (src/lib/workspaces.ts, docs/WORKSPACES.md): off unless WORKSPACES_ENABLED = "true".
  WORKSPACES_ENABLED?: string;
  WORKSPACE_BASE_DOMAIN?: string;
  PLATFORM_KEY?: string; // secret: Hevo's key for /api/platform/*
  WORKSPACE_SLUG?: string; // set by Talo on a company's requests, never in wrangler.toml
  WORKSPACE_NAME?: string; // likewise: the company's name from the registry
  WORKSPACE_SHARED_AI?: string; // "true": companies without their own OpenAI key use Hevo's
  WORKSPACE_LIMITS?: string; // set by Talo on a company's requests: its limits as JSON (src/lib/workspace-limits.ts)
  WORKSPACE_AI_SHARED?: string; // set by Talo: "true" when this company is using Hevo's shared AI key
  WORKSPACE_OWNER_EMAIL?: string; // set by Talo: the company's first manager, an owner of every team
  COLLEGES?: string; // comma-separated college names for segregation

  PART1_DURATION_MINUTES: string;
  PART2_DURATION_MINUTES: string;
  PART3_DURATION_MINUTES?: string;
  DATA_RETENTION_DAYS: string;
  /** Live interviews: days after the last activity on a candidate before they are deleted (default 180). */
  LIVE_RETENTION_DAYS?: string;
  SQL_QUESTIONS_PER_STUDENT: string;
  PYTHON_QUESTIONS_PER_STUDENT: string;
  DSA_QUESTIONS_PER_STUDENT?: string;
  SCENARIO_QUESTIONS_PER_STUDENT?: string;
  /** Multiple-choice questions per candidate (src/lib/mcq.ts); 0 or unset = none. */
  MCQ_QUESTIONS_PER_STUDENT?: string;
  MCQ_MARKS?: string;
  PART2_QUESTIONS_PER_STUDENT: string;
  PART3_BUGGY_PER_STUDENT?: string;
  PART3_SCENARIO_PER_STUDENT?: string;
  SQL_MARKS: string;
  PYTHON_MARKS: string;
  DSA_MARKS?: string;
  SCENARIO_MARKS?: string;
  PART2_MARKS: string;
  PART3_MARKS?: string;
  ANALYSIS_BATCH_SIZE: string;
  STALE_GRACE_MINUTES?: string;
  // How many candidates to grade per analysis/run call (default 12).
  GRADING_BATCH_SIZE?: string;
  // How many candidates in that batch to grade concurrently (default 6).
  GRADING_CONCURRENCY?: string;
  // How many resumes to parse concurrently per "Parse resumes" click (default 6).
  RESUME_PARSE_CONCURRENCY?: string;
  // How many resume files to store concurrently per upload request (default 15).
  RESUME_UPLOAD_CONCURRENCY?: string;

  // Which hiring team this deployment serves: unset/"support" = support hiring,
  // "docs" = documentation/writers hiring (two-part writing test). See src/lib/team.ts.
  TEAM?: string;
  // Writers site only: questions per candidate in each part, default marks for a new
  // question in each part, and the default word limit per answer.
  DOCS_PART1_QUESTIONS?: string;
  DOCS_PART2_QUESTIONS?: string;
  DOCS_PART1_MARKS?: string;
  DOCS_PART2_MARKS?: string;
  DOCS_WORD_LIMIT?: string;
  DOCS_PART1_WORD_LIMIT?: string;
  // Writers site: extra minutes a part may run past its clock for connection drops (default 10).
  DOCS_MAX_PAUSE_MINUTES?: string;
  // Per-request batch sizes (unset = the support defaults: 20 resumes parsed and up
  // to 100 files uploaded per request). The writers site keeps each request small so
  // it stays inside the Workers Free per-request limits (CPU, D1 queries).
  RESUME_PROCESS_BATCH?: string;
  MAX_UPLOAD_FILES?: string;
  // Per-request ceilings ([[ratelimits]] in wrangler.toml). Optional: when a binding
  // isn't configured the ceiling is simply off. See src/lib/ratelimit.ts.
  RL_IP?: import('./lib/ratelimit').RateLimiter;
  RL_CANDIDATE?: import('./lib/ratelimit').RateLimiter;
  RL_ADMIN?: import('./lib/ratelimit').RateLimiter;
}

export interface Candidate {
  id: string;
  email: string;
  name: string | null;
  resume_r2_key: string;
  resume_filename: string | null;
  skills: string | null; // JSON string
  projects: string | null; // JSON string
  parsed_at: string | null;
  status: CandidateStatus;
  access_revoked: number;
  retake_granted: number;
  college: string | null;
  created_at: string;
  /** Manager's override of the final total (null = use the sum of the answers). */
  manual_total?: number | null;
  manual_total_reason?: string | null;
  manual_total_by?: string | null;
  manual_total_at?: string | null;
  /** Status the candidate had when access was revoked with "also reject". */
  status_before_revoke?: string | null;
}

export type CandidateStatus =
  | 'uploaded'
  | 'parsed'
  | 'part2_ready'
  | 'in_progress'
  | 'submitted'
  | 'evaluated'
  | 'shortlisted'
  | 'rejected'
  | 'parse_failed';

export interface ParsedResume {
  name: string;
  email: string | null;
  skills: string[];
  projects: { name: string; description: string; technologies: string[] }[];
}

export interface QuestionBankRow {
  id: string;
  category: 'sql' | 'python' | 'dsa' | 'scenario' | 'mcq' | 'part1' | 'part2'; // part1/part2: writers site only; mcq: support multiple choice
  prompt: string;
  word_limit?: number | null; // writers site only
  reference_answer: string | null;
  sample_data: string | null;
  expected_output: string | null; // the correct result the reference produces on sample_data — grading matches against THIS, not query text
  rubric: string | null;
  hint: string | null; // one-line nudge shown to the candidate on demand (no full solution)
  checkpoints: string | null; // DSA/scenario: itemized marking checkpoints (admin-only)
  marks: number;
  difficulty: string | null;
  status: string;
  active: number;
  deleted_at: string | null; // set when soft-deleted; row + content kept for restore/audit
}

export interface Part2Question {
  id: string;
  candidate_id: string;
  position: number;
  prompt: string;
  based_on_skill: string | null;
  rubric: string; // JSON string
  marks: number;
}

export interface Part3QuestionRow {
  id: string;
  kind: 'buggy_fix' | 'scenario';
  title: string | null;
  prompt: string;
  code_snippet: string | null;
  reference_answer: string | null;
  rubric: string | null;
  marks: number;
  difficulty: string | null;
  active: number;
}

export interface AttemptRow {
  candidate_id: string;
  part1_started_at: string | null;
  part1_remaining_seconds: number | null;
  part1_last_heartbeat_at: string | null;
  part1_submitted_at: string | null;
  part1_tab_switch_count: number;
  part2_started_at: string | null;
  part2_remaining_seconds: number | null;
  part2_last_heartbeat_at: string | null;
  part2_submitted_at: string | null;
  part2_tab_switch_count: number;
  part2_tab_switch_log: string | null;
  part3_started_at?: string | null;
  part3_remaining_seconds?: number | null;
  part3_last_heartbeat_at?: string | null;
  part3_submitted_at?: string | null;
  part3_tab_switch_count?: number;
  part3_tab_switch_log?: string | null;
  login_count?: number;
  first_login_at?: string | null;
  last_login_at?: string | null;
}

export interface GradeResult {
  score: number; // marks awarded, 0..maxMarks
  reasoning: string;
  deductions: { reason: string; marks: number }[];
  aiContentPercent?: number; // Part 2 only: 0-100 estimate of how AI-generated the answer looks
}
