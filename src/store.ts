import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { ClaimedOutcome } from "./messages.js";
import { derivedJobTitle, legacyScheduleTitle } from "./titles.js";
import type { FailureKind } from "./failures.js";
import type { RetrievalRecord } from "./retrieval.js";
import type { OpsToolShape } from "./ops-schema.js";
import type { JobUsage } from "./telemetry.js";

/** How many of the chief's own retrieval decisions are kept, newest last (src/retrieval.ts). */
export const RETRIEVAL_TURNS_KEPT = 20;

export type JobKind = "research" | "write" | "engineer" | "maintain" | "analyse" | "create_agent" | "ea" | "design" | "ideate" | "cv" | "dns" | "advisor" | "prebid" | "money";
/**
 * What an executive-assistant job may change in Paul's Google Workspace, granted per job by the chief
 * only when Paul asked for it in chat. Without a permit the job can only read.
 */
export type EaPermit = "drafts" | "holds" | "send";
/**
 * Which managed repository a job works in: the alias of an entry in the repository list
 * ("product" and "self" always exist; others such as "site" come from MANAGED_REPOS or are created
 * by the workforce). See src/repos.ts.
 */
export type JobTarget = string;
/** What a job may do beyond its kind's defaults, granted per job by the chief only when Paul asked in chat. */
export type JobPermit = EaPermit | "create_repo" | "dns" | "signup" | "purchase";
/** A repository the workforce created, kept so it can be worked on straight away and after a restart. */
export interface CreatedRepo {
  slug: string;
  private: boolean;
  description?: string;
  createdAt: string;
  /** The job that created it. */
  jobId?: string;
}
export type JobStatus = "queued" | "running" | "done" | "failed";

export interface JobTrigger {
  text: string;
  kind: "typed" | "caption" | "voice_note_transcript";
  sender: string;
  /** The conversation address the message came from. */
  conversation: string;
  messageId?: string;
  receivedAt: string;
}

export interface Job {
  id: string;
  kind: JobKind;
  /** Waiting because the daily spend cap was reached; starts once it is lifted or the London day turns. */
  capBlocked?: boolean;
  target?: JobTarget;
  /**
   * What Paul sees for this job everywhere: five words or fewer, chosen by the chief or derived by the
   * system ("Review: Fly deploy"). Optional only for state written before titles; the store fills it in on load.
   */
  title?: string;
  /** The full brief, unchanged, for the worker. */
  brief: string;
  requestedBy: string;
  /** Where results are posted: the chat, channel or thread the job came from. Defaults to requestedBy. */
  replyTo?: string;
  status: JobStatus;
  /** Set when a restart interrupted the job and it was re-queued. */
  resumed?: number;
  /** The worker's Agent SDK session, so a job interrupted by a restart carries on the same conversation. */
  sessionId?: string;
  /**
   * Set while the job waits for the per-target engineering lock: the id of the job holding it.
   * A queued job with this set has never started; one without it is about to start.
   */
  waitingFor?: string;
  /** Position in its target's queue, increasing. Persisted so FIFO order survives a restart. */
  queuePos?: number;
  /** The pull request this job opened or is fixing (engineering kinds), as a URL or "#<number>". */
  pr?: string;
  /** The finish line the chief set for an engineer job before it started; also the last section of its brief. */
  doneWhen?: string;
  /**
   * The plan this engineer job is a step of, and which step (src/plans.ts). Set by the plan driver on
   * the step's job and carried by its fix rounds, so the step's progress can be read from the jobs.
   */
  plan?: { id: string; step: number };
  /**
   * The findings from earlier reviews this engineer job was handed to fix in its own pull request
   * (src/carry.ts). Set by the service when the job starts running, and kept on the job after the
   * held findings themselves are dropped, so the job still says what it was given.
   */
  carried?: Array<{ pr: string; text: string }>;
  /** Engineer jobs started automatically to address a review: 1 for the first round, and so on. */
  fixRound?: number;
  /** Maintainer jobs started automatically after an engineering job: the id of that job. */
  reviewOf?: string;
  /**
   * Design loop: the id of the loop's first design job. Set on every design, engineer and fix job the
   * loop starts, so a merge leads to the next round. designRound counts from 1.
   */
  designLoop?: string;
  designRound?: number;
  /** The founder's goal for the loop, on the loop's first design job. */
  designGoal?: string;
  /** The loop's closing critique: report to the founder, start no more engineering. */
  designFinal?: boolean;
  /** On the loop's first job: the loop is waiting for Paul, so start_job with continueLoop may carry it on. */
  designPaused?: boolean;
  /** A design round that must wait for the product's deploy of the merge before it looks. */
  awaitDeploy?: boolean;
  /** Executive-assistant jobs: what it may change (drafts, holds). Absent means read only. */
  permits?: JobPermit[];
  /** Set by the service, never by a model: this job was started through the Instinct bridge (src/instinct-chat.ts). It runs with a narrower read boundary and no permits. */
  origin?: "instinct";
  /** Set by the service for a one-use bridge commission (src/instinct-bridge.ts): no automatic review or merge follows it. */
  commission?: string;
  /**
   * Set by the service, never by a model: Paul's own message in the chat turn where the chief started this
   * job, verbatim, with where and when it arrived. Absent for jobs from before this existed, schedules,
   * automatic follow-ups (review, fix rounds, loop rounds) and the bridge. Not necessarily his whole intent.
   */
  triggerMessage?: JobTrigger;
  /**
   * The provider model this one job's worker runs on, when the chief pinned one for it (start_job):
   * one of PER_JOB_MODELS (src/llm.ts), an explicit id rather than an alias. Absent: the kind's own
   * model. Never on a job from the Instinct bridge.
   */
  model?: string;
  /**
   * True when this engineering job opens its pull request for Paul to review himself: no automatic
   * review, fix round or merge follows it, in code (src/jobs.ts) and not only in prose. The chief sets
   * it from Paul's own start_job only; the bridge never carries it.
   */
  reviewOnly?: boolean;
  /**
   * Set by the service only, prelaunch, when Paul starts this job with the private source handle a
   * staged "read doc" gave him (src/doc-reader.ts; the legacy "for job <id>" chat binding is
   * refused before any fetch): the worker of this job alone receives the snapshot, and the job's
   * output is kept out of the outputs repository. Never set by a model.
   */
  docSnapshot?: true;
  /**
   * Set by the service only (src/offboard-import.ts): this record is a one-use honest import of an
   * already completed offboard run, not a run this service made. It holds the offboard run's own id,
   * so a repeated import does nothing. No worker ran for it here, nothing was messaged for it, and its
   * timestamps, model and cost are the imported run's own figures.
   */
  importedRun?: string;
  /** Research jobs: "deep" gets more turns and budget and writes a long, structured report. */
  depth?: "standard" | "deep";
  createdAt: string;
  /** When the current attempt's worker started (after any wait for a deploy). */
  startedAt?: string;
  /**
   * The worker's heartbeat: when it last did anything (a message, a tool call, a result). Written at
   * most once a minute; the job runner holds the exact time in memory while the worker is alive.
   */
  lastActivityAt?: string;
  /**
   * An engineering job that was stopped (stalled, over its maximum runtime, or cancelled): the branch
   * it was on and the stash holding its uncommitted work, so a retry carries on and nothing is lost.
   */
  savedWork?: SavedWork;
  /**
   * Which working copy an engineering job uses while it runs beside another on the same repository:
   * absent or 0 is the checkout itself, 1 and 2 are git worktrees beside it (src/jobs.ts laneDir).
   */
  lane?: number;
  finishedAt?: string;
  summary?: string;
  outputPath?: string;
  /**
   * The Agent SDK's cost for the run, priced from the table in src/llm.ts: an ESTIMATE, not the
   * provider's bill. Internal only, never shown to anyone (Paul's call, 13 Nov 2026): it is the
   * stand-in the daily cap is judged on while the provider cannot be read, and the record of what a
   * run cost. The cap uses the provider's own usage figure whenever it can be read (src/spend.ts),
   * and only a provider figure is ever displayed.
   */
  costUsd?: number;
  /**
   * The harness's retrieval decision for this job's run (src/retrieval.ts): what was decided, why,
   * which engine and queries ran, and whether the budget refused anything. Never Paul's mail, calendar
   * or upload content, only the decision and what the web returned.
   */
  retrieval?: RetrievalRecord;
  /**
   * What the job's model calls used: the per-call records, the tokens the provider reported for each,
   * and the cost where a real figure exists (src/telemetry.ts). Numbers only: no prompt, brief, output
   * or tool input text, and for the kinds that touch Paul's mail, calendar or uploads not even tool
   * names. Kept with the job so it survives a restart and can be read back later.
   */
  usage?: JobUsage;
  /**
   * What the worker's own report said of how the job turned out (its GOAL line, src/messages.ts).
   * A claim, shown as one: a worker saying it went well is never treated as evidence that it did.
   */
  claimed?: ClaimedOutcome;
  /**
   * Paul's own answer to "did this do what I asked?", set only by his button in the web app
   * (docs/APP.md). It outranks everything else said about the job.
   */
  verdict?: { met: boolean; at: string };
  error?: string;
  /**
   * Failed jobs: why, when the run ended in an API or SDK error (no credit, a rejected key, rate limits,
   * overload, no output) or threw. A failed job did no work, and nothing follows it automatically.
   */
  failure?: FailureKind;
}

/** Where a stopped engineering job's work was kept. */
export interface SavedWork {
  /** The checkout it worked in. */
  dir: string;
  /** The branch checked out when it stopped. */
  branch?: string;
  /** The stash message, when there was uncommitted work to keep. */
  stash?: string;
}

/**
 * Set when a job failed on something that would fail every run until Paul acts (no Anthropic credit, a
 * rejected key). While it is set no queued engineering job starts; /resume or the chief's resume_jobs
 * clears it, reruns the jobs that failed and restarts the queues.
 */
export interface QueueHold {
  kind: FailureKind;
  /** The job whose failure set the hold. */
  jobId: string;
  since: string;
  detail: string;
}

export interface PendingAction {
  id: string;
  kind: string;
  description: string;
  payload: Record<string, unknown>;
  requestedBy: string;
  createdAt: string;
  status: "pending" | "approved" | "rejected" | "executed" | "failed";
  result?: string;
}

export interface Schedule {
  id: string;
  cron: string;
  timezone: string;
  kind: JobKind;
  /** The title each run's job gets. Optional only for state written before titles; filled in on load. */
  title?: string;
  brief: string;
  requestedBy: string;
  replyTo?: string;
  createdAt: string;
  enabled: boolean;
}

/**
 * Something in Paul's mail that needs following up, kept by the executive assistant.
 * owed: someone is waiting on Paul. promised: Paul said he would do something. waiting: Paul is waiting on someone.
 * Subject, who and excerpt come from email, so they are untrusted data wherever they are shown to a model.
 */
export type FollowUpKind = "owed" | "promised" | "waiting";
export interface FollowUp {
  id: string;
  /** Identifies the thing tracked, so a re-scan updates rather than duplicates: "<kind>:<thread or message id>". */
  key: string;
  kind: FollowUpKind;
  threadId: string;
  messageId?: string;
  subject: string;
  /** The other party: who is waiting, or who Paul is waiting on, as "Name <address>" or an address. */
  who: string;
  /** A short quote: the question asked or the commitment made. */
  excerpt: string;
  /** When the email this is about was sent. */
  since: string;
  /** When it should be done (owed, promised) or chased (waiting). */
  dueAt: string;
  /** When it counts as stale and Paul is nudged in chat. */
  staleAt: string;
  status: "open" | "snoozed" | "done";
  snoozedUntil?: string;
  /** Set when Paul was nudged about it; he is nudged again only after a snooze. */
  nudgedAt?: string;
  doneAt?: string;
  /** Why it was closed: "done" (Paul), "replied" (the thread moved on), or a reason the assistant gave. */
  closedReason?: string;
  /** "scan" when found by the detectors, "assistant" when the executive assistant added it. */
  source: "scan" | "assistant";
  createdAt: string;
  updatedAt: string;
}

/**
 * Holds placed together as proposed times for one meeting. When a real meeting with one of `with`
 * appears on Paul's calendar, the hold watcher removes the rest. Only events listed here, and only
 * while they are still the assistant's own holds, are ever removed.
 */
export interface HoldGroup {
  id: string;
  title: string;
  /** Lower-case addresses of the people the meeting is with. Empty means no automatic release. */
  with: string[];
  holds: Array<{ eventId: string; start: string; end: string }>;
  /** The ea job that placed them, which held the holds permit Paul granted. */
  jobId?: string;
  replyTo?: string;
  status: "open" | "confirmed" | "expired";
  confirmedEventId?: string;
  createdAt: string;
  closedAt?: string;
}

/**
 * An email or invitation prepared for Paul's approval. Nothing is sent until Paul approves this id in chat;
 * the record is also the audit log (who approved, when, recipients, subject, the id Google returned).
 */
export type OutboundKind = "send_draft" | "send_email" | "invite" | "cancel_event";
export type OutboundStatus = "pending" | "executing" | "executed" | "cancelled" | "expired" | "changed" | "failed";
export interface OutboundAction {
  id: string;
  kind: OutboundKind;
  status: OutboundStatus;
  createdAt: string;
  expiresAt: string;
  /** The ea job that prepared it, and where Paul was shown it. */
  jobId?: string;
  replyTo: string;
  email?: { draftId?: string; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; threadId?: string; inReplyTo?: string; references?: string; attachments?: string[] };
  invite?: { title: string; start: string; end: string; attendees: string[]; location?: string; description?: string };
  /** A cancellation of an event Paul organises that has attendees: they are emailed a cancellation. */
  cancel?: { eventId: string; title: string; start: string; end: string; attendees: string[] };
  /** Digest of exactly what Paul was shown. A draft that no longer matches needs a new approval. */
  hash: string;
  approvedBy?: string;
  approvedAt?: string;
  executedAt?: string;
  /** Gmail message id or calendar event id returned by Google. */
  resultId?: string;
  note?: string;
}

/**
 * A DNS change prepared for Paul's approval (src/dns-gate.ts). Nothing is applied until Paul replies
 * "dns apply <id>" himself; the record is also the audit log (who approved, when, what, the snapshot taken first).
 */
export type DnsStatus = "pending" | "executing" | "executed" | "partial" | "cancelled" | "expired" | "changed" | "failed";
export interface DnsAction {
  id: string;
  status: DnsStatus;
  createdAt: string;
  expiresAt: string;
  jobId?: string;
  replyTo: string;
  domain: string;
  changes: Array<{ action: "add" | "replace"; type: string; name: string; data: string; ttl?: number }>;
  /** The records at the touched names when Paul was shown the change. */
  before: Array<{ type: string; name: string; data: string; ttl: number; priority?: number }>;
  reason?: string;
  /** Digest of the domain, the changes and the before records Paul saw. */
  hash: string;
  snapshot?: string;
  approvedBy?: string;
  approvedAt?: string;
  executedAt?: string;
  applied?: number;
  note?: string;
}

/**
 * A sign-up prepared for Paul's approval (src/signup-gate.ts). Nothing is filled in or sent until Paul
 * replies "signup apply <id>" himself. The record is also the audit trail; it never holds the password,
 * which is generated at approval time and written straight into the vault.
 */
/**
 * A purchase waiting for Paul's approval (src/purchase.ts). Nothing is paid until he taps Approve on its
 * one-time page or replies "buy <id>" himself. The record is the audit trail; it never holds a card number.
 */
export type PurchaseStatus = "pending" | "approved" | "declined" | "executing" | "executed" | "expired" | "changed" | "failed";
export interface PurchaseAction {
  id: string;
  status: PurchaseStatus;
  createdAt: string;
  expiresAt: string;
  jobId?: string;
  replyTo: string;
  /** The shop's host and the checkout page, as the service read them. */
  host: string;
  url: string;
  title: string;
  /** The order total exactly as the page showed it, e.g. "£23.98". */
  total: string;
  /** What is being bought, as the page lists it (trimmed), and the agent's one-line reason. */
  items: string;
  why?: string;
  /** The final button's words, as the page shows them. */
  button: string;
  /** True when the page asks for card details and the vault card would be entered. */
  needsCard: boolean;
  cardLast4?: string;
  /** Digest of what Paul saw: host, total and items. */
  hash: string;
  decidedBy?: string;
  decidedAt?: string;
  executedAt?: string;
  /** What the shop said afterwards, one short line. */
  outcome?: string;
  note?: string;
}

export type SignupStatus = "pending" | "executing" | "executed" | "needsPaul" | "cancelled" | "expired" | "changed" | "failed";
export interface SignupAction {
  id: string;
  status: SignupStatus;
  createdAt: string;
  expiresAt: string;
  jobId?: string;
  replyTo: string;
  domain: string;
  url: string;
  email: string;
  username?: string;
  /** The other details the service would fill in, label and value. */
  fields: Array<{ label: string; value: string }>;
  termsUrl?: string;
  why?: string;
  /** Digest of the domain and the plan Paul saw. */
  hash: string;
  approvedBy?: string;
  approvedAt?: string;
  executedAt?: string;
  /** What the site said, one short line. Never the password. */
  outcome?: string;
  /** "payment", "phone", "identity" or "email-verification" when the site asked for something only Paul can do. */
  step?: string;
  /** True when a login was stored in the vault. */
  stored?: boolean;
  note?: string;
}

/** Runtime settings Paul sets from chat. */
export interface Settings {
  /**
   * Review findings the maintainer carried instead of blocking a merge on, waiting for the next
   * engineer job on their repository (src/carry.ts). Written only by the job runner.
   */
  carried?: import("./carry.js").CarriedFinding[];
  /**
   * Models learned to take no images, by the id a run was sent to (src/image-input.ts): a run on one
   * cannot open an image file. Written only by the job runner, from a provider's own refusal.
   */
  textOnlyModels?: string[];
  /** The plans the service runs to completion (src/plans.ts). Written only by the plan driver. */
  plans?: import("./plans.js").Plan[];
  /** Sites Paul unlocked with "act as me on <site>" (src/site-policy.ts): only his own chat message sets this. */
  actAsMe?: string[];
  /** Paul's Google Calendar appointment-schedule booking link, offered in scheduling drafts. */
  eaBookingLink?: string;
  /** Where follow-up nudges and hold releases are reported: the chat Google was connected from. */
  eaReplyTo?: string;
  /** The repository problems Paul was last told about at start-up, so a restart does not repeat them. */
  repoProblemsTold?: string;
  /** The last GitHub auth problem Paul was told about, so it is sent once. */
  githubProblemTold?: string;
  /** When the one-off copy of existing job outputs to the outputs repository finished. */
  outputsBackfilled?: string;
  /**
   * The jobs board's long-lived token (src/jobs-board.ts), minted by the service on first use and
   * printed in chat by /board. Only a read-only page of job metadata is behind it, never a secret.
   */
  jobsBoardToken?: string;
  /**
   * The browser pages' sign-in (src/sign-in.ts): a random salt and a scrypt hash of the password Paul
   * set on the one-time /password page. Only ever the salt and the hash, never the password itself.
   */
  pagePassword?: { salt: string; hash: string; at: string };
  /**
   * The service's own key for signing a session cookie (src/sign-in.ts), minted on first use and kept
   * here so a restart does not sign Paul out. Never printed, never logged, never handed to a model.
   */
  pageSessionKey?: string;
  /**
   * The web app's own key for signing its session cookie (src/app-auth.ts), minted on first use and
   * kept here so a restart does not sign Paul out. Never printed, never logged, never handed to a model.
   */
  appSessionKey?: string;
  /**
   * The GitHub account the web app first signed in (src/app-auth.ts): the allowed login and GitHub's
   * own numeric id for it, so a login that is later renamed and taken by someone else is refused.
   */
  appGithubUser?: { login: string; id: number };
  /**
   * The read-only MCP connection (src/ops-mcp.ts): clients registered for Claude's callback, and live
   * tokens kept only as their sha256. Never a token itself.
   */
  opsMcp?: import("./ops-mcp.js").OpsMcpState;
  /**
   * The reports view's long-lived token (src/reports.ts), minted on first use and printed in chat by
   * /reports. It is its own token, not the board's, because it opens saved outputs rather than job
   * metadata; the same rules apply (compared in constant time, never logged, read-only pages only).
   */
  reportsToken?: string;
  /**
   * What Paul changed from the web app's Spend page, laid over the deploy's own settings
   * (src/live-settings.ts): money caps and which model each role runs on. Only that page's route writes it.
   */
  live?: { dailyBudgetUsd?: number; engineerBudgetUsd?: number; jobBudgetUsd?: number; models?: { chief?: string; worker?: string; engineer?: string; maintainer?: string } };
  /**
   * The day the model check last ran (src/model-ops.ts): the London date it reported and when, so a
   * restart does not run it twice and a missed day runs it on the next boot. `looked` is the London
   * day each cheaper candidate was last looked up against the model then in force ("candidate>current"),
   * so the same unsupported candidate is not searched for every morning. Written only by the check.
   */
  modelWatch?: { ymd: string; at: string; looked?: Record<string, string> };
}

interface State {
  sessions: Record<string, string>; // phone number -> agent session id
  jobs: Record<string, Job>;
  actions: Record<string, PendingAction>;
  schedules: Record<string, Schedule>;
  notes: string[]; // standing instructions the operator asked the workforce to remember
  followups: Record<string, FollowUp>;
  holdGroups: Record<string, HoldGroup>;
  settings: Settings;
  outbound?: Record<string, OutboundAction>;
  dns?: Record<string, DnsAction>;
  signups?: Record<string, SignupAction>;
  purchases?: Record<string, PurchaseAction>;
  /** Gmail drafts the assistant created: the only drafts it may prepare for sending. */
  createdDrafts?: Record<string, { at: string; jobId?: string }>;
  /** Repositories the workforce created, by alias. */
  repos?: Record<string, CreatedRepo>;
  queueHold?: QueueHold;
  /** Paul's changes to the browser's act-freely list (src/site-policy.ts). */
  siteRules?: { added: string[]; removed: string[] };
  /** London dates (YYYY-MM-DD): the day /resume lifted the daily spend cap, and the day Paul was last told it was hit. */
  capLiftedOn?: string;
  capNotifiedOn?: string;
  /** The provider's cumulative usage when the current London day began, for real spend (src/spend.ts). */
  usageStart?: { ymd: string; usd: number; at: string };
  /** The chief's own retrieval decisions, newest last, bounded (src/retrieval.ts). Never mail or uploads. */
  retrievalTurns?: RetrievalRecord[];
  /** The ops tool shape pinned per chief MCP namespace, for the fail-closed schema guard (src/ops-schema.ts). */
  opsSchemas?: Record<string, OpsToolShape[]>;
  /**
   * What the chief's own chat turns used on the current London day (src/telemetry.ts), so the report
   * can include them. Numbers only, and only the current day is kept: the record is replaced when the
   * day turns over, so this cannot grow without bound.
   */
  chatUsage?: { ymd: string; usage: JobUsage };
  /**
   * What the provider charged for the chief's own chat turns on the current London day, by model
   * (src/realcost.ts, priced after each turn). Only the current day is kept.
   */
  chatCost?: { ymd: string; models: Array<{ model: string; usd: number; calls: number }> };
  /** Project spaces of Paul's own, made from the web app (src/spaces.ts). Each managed repository's space is not kept here: it is made from the registry. */
  spaces?: Array<{ id: string; name: string; repos: string[]; createdAt: string }>;
  /** Paul's own notes for a project space, by the space's id (a repository's alias or one of his own spaces). Written only from the web app. */
  spaceNotes?: Record<string, { text: string; updatedAt: string }>;
}

const empty = (): State => ({ sessions: {}, jobs: {}, actions: {}, schedules: {}, notes: [], followups: {}, holdGroups: {}, settings: {} });

export function shortId(): string {
  // 4 bytes -> 8 hex chars, trimmed to 6 for easy typing on a phone
  return randomBytes(4).toString("hex").slice(0, 6);
}

/**
 * A small JSON-file store. One operator, a few hundred records, atomic writes.
 * Swap for SQLite or Postgres if this ever has more than one instance.
 */
export class Store {
  private state: State;
  private readonly file: string;

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, "outputs"), { recursive: true });
    this.file = path.join(dir, "state.json");
    this.state = fs.existsSync(this.file)
      ? { ...empty(), ...JSON.parse(fs.readFileSync(this.file, "utf8")) }
      : empty();
    this.migrateTitles();
  }

  /**
   * Jobs and schedules stored before titles existed get a short derived one, once, on load. Jobs are
   * titled oldest first so a review or fix round can take its title from the job it belongs to.
   */
  private migrateTitles(): void {
    let changed = false;
    const schedules = Object.values(this.state.schedules);
    for (const s of schedules) {
      if (s.title?.trim()) continue;
      s.title = legacyScheduleTitle(s);
      changed = true;
    }
    const jobs = Object.values(this.state.jobs).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const j of jobs) {
      if (j.title?.trim()) continue;
      j.title = derivedJobTitle(j, (id) => this.state.jobs[id], jobs, schedules);
      changed = true;
    }
    if (changed) this.save();
  }

  private save(): void {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  // Sessions
  getSession(number: string): string | undefined {
    return this.state.sessions[number];
  }

  // The ops schema guard (src/ops-schema.ts): the shape a chief MCP namespace advertised when it was
  // first pinned, one entry per schema version. Old namespaces keep their entries: they are tiny, and
  // they are the record of what each version advertised.
  opsSchema(namespace: string): OpsToolShape[] | undefined {
    return this.state.opsSchemas?.[namespace];
  }
  pinOpsSchema(namespace: string, shapes: OpsToolShape[]): void {
    (this.state.opsSchemas ??= {})[namespace] = shapes;
    this.save();
  }
  setSession(number: string, sessionId: string): void {
    this.state.sessions[number] = sessionId;
    this.save();
  }
  clearSession(number: string): void {
    delete this.state.sessions[number];
    this.save();
  }

  // Jobs
  createJob(kind: JobKind, brief: string, requestedBy: string, target?: JobTarget, replyTo?: string, extra: Partial<Job> = {}): Job {
    const job: Job = {
      ...extra,
      id: shortId(),
      kind,
      target,
      brief,
      requestedBy,
      replyTo: replyTo ?? requestedBy,
      status: "queued",
      createdAt: new Date().toISOString(),
    };
    // A job nobody titled (a scheduled run, a nudge, a caller that passed none) gets a derived one.
    job.title = extra.title?.trim() || derivedJobTitle(job, (id) => this.state.jobs[id], Object.values(this.state.jobs), Object.values(this.state.schedules));
    this.state.jobs[job.id] = job;
    this.save();
    return job;
  }
  updateJob(id: string, patch: Partial<Job>): Job {
    const job = this.state.jobs[id];
    if (!job) throw new Error(`No job ${id}`);
    Object.assign(job, patch);
    this.save();
    return job;
  }
  /**
   * A record that arrives already finished and already marked as an import (src/offboard-import.ts):
   * written whole in one atomic save, never through the queue, so no state of the store ever holds it
   * queued or running and `interruptedJobs()` can never hand it to resume recovery as work to run. The
   * output file its `outputPath` names must already be on disk: it is written before this call, so a
   * failure there persists nothing at all and the next boot simply tries again. Only a completed
   * record marked `importedRun` may take this path; nothing can use it to skip the queue.
   */
  importJob(record: Job): Job {
    if (!record.importedRun?.trim()) throw new Error("importJob: only a record marked importedRun can be written this way");
    if (record.status !== "done") throw new Error(`importJob: an imported record arrives finished, not "${record.status}"`);
    if (this.state.jobs[record.id]) throw new Error(`importJob: job ${record.id} already exists`);
    const job: Job = {
      ...record,
      title: record.title?.trim() || derivedJobTitle(record, (id) => this.state.jobs[id], Object.values(this.state.jobs), Object.values(this.state.schedules)),
    };
    this.state.jobs[job.id] = job;
    this.save();
    return job;
  }
  getJob(id: string): Job | undefined {
    return this.state.jobs[id];
  }
  /** Jobs a previous process left running. Called once on boot so they can be resumed. */
  interruptedJobs(): Job[] {
    return Object.values(this.state.jobs).filter((j) => j.status === "running" || j.status === "queued");
  }
  /** Every job, in no particular order. */
  allJobs(): Job[] {
    return Object.values(this.state.jobs);
  }
  listJobs(limit = 10): Job[] {
    return Object.values(this.state.jobs)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  outputPath(jobId: string): string {
    return path.join(this.dir, "outputs", `${jobId}.md`);
  }
  writeOutput(jobId: string, text: string): string {
    const p = this.outputPath(jobId);
    fs.writeFileSync(p, text);
    return p;
  }
  readOutput(jobId: string): string | undefined {
    const p = this.outputPath(jobId);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined;
  }

  // Approvals
  createAction(kind: string, description: string, payload: Record<string, unknown>, requestedBy: string): PendingAction {
    const action: PendingAction = {
      id: shortId(),
      kind,
      description,
      payload,
      requestedBy,
      createdAt: new Date().toISOString(),
      status: "pending",
    };
    this.state.actions[action.id] = action;
    this.save();
    return action;
  }
  getAction(id: string): PendingAction | undefined {
    return this.state.actions[id];
  }
  updateAction(id: string, patch: Partial<PendingAction>): PendingAction {
    const a = this.state.actions[id];
    if (!a) throw new Error(`No action ${id}`);
    Object.assign(a, patch);
    this.save();
    return a;
  }
  pendingActions(): PendingAction[] {
    return Object.values(this.state.actions).filter((a) => a.status === "pending");
  }

  // Outbound (send and invite) approvals and their log
  putOutbound(a: OutboundAction): OutboundAction {
    (this.state.outbound ??= {})[a.id] = a;
    this.save();
    return a;
  }
  getOutbound(id: string): OutboundAction | undefined {
    return this.state.outbound?.[id];
  }
  updateOutbound(id: string, patch: Partial<OutboundAction>): OutboundAction {
    const a = this.state.outbound?.[id];
    if (!a) throw new Error(`No outbound action ${id}`);
    Object.assign(a, patch);
    this.save();
    return a;
  }
  listOutbound(): OutboundAction[] {
    return Object.values(this.state.outbound ?? {}).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  // DNS change approvals and their log
  putDns(a: DnsAction): DnsAction {
    (this.state.dns ??= {})[a.id] = a;
    this.save();
    return a;
  }
  getDns(id: string): DnsAction | undefined {
    return this.state.dns?.[id];
  }
  updateDns(id: string, patch: Partial<DnsAction>): DnsAction {
    const a = this.state.dns?.[id];
    if (!a) throw new Error(`No DNS change ${id}`);
    Object.assign(a, patch);
    this.save();
    return a;
  }
  listDns(): DnsAction[] {
    return Object.values(this.state.dns ?? {}).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  // Sign-up approvals and their audit trail
  putSignup(a: SignupAction): SignupAction {
    (this.state.signups ??= {})[a.id] = a;
    this.save();
    return a;
  }
  getSignup(id: string): SignupAction | undefined {
    return this.state.signups?.[id];
  }
  updateSignup(id: string, patch: Partial<SignupAction>): SignupAction {
    const a = this.state.signups?.[id];
    if (!a) throw new Error(`No sign-up ${id}`);
    Object.assign(a, patch);
    this.save();
    return a;
  }
  listSignups(): SignupAction[] {
    return Object.values(this.state.signups ?? {}).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  // Purchase approvals and their audit trail
  putPurchase(a: PurchaseAction): PurchaseAction {
    (this.state.purchases ??= {})[a.id] = a;
    this.save();
    return a;
  }
  getPurchase(id: string): PurchaseAction | undefined {
    return this.state.purchases?.[id];
  }
  updatePurchase(id: string, patch: Partial<PurchaseAction>): PurchaseAction {
    const a = this.state.purchases?.[id];
    if (!a) throw new Error(`No purchase ${id}`);
    Object.assign(a, patch);
    this.save();
    return a;
  }
  listPurchases(): PurchaseAction[] {
    return Object.values(this.state.purchases ?? {}).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  recordCreatedDraft(draftId: string, jobId?: string): void {
    (this.state.createdDrafts ??= {})[draftId] = { at: new Date().toISOString(), jobId };
    this.save();
  }
  isCreatedDraft(draftId: string): boolean {
    return Boolean(this.state.createdDrafts?.[draftId]);
  }

  // Schedules
  createSchedule(s: Omit<Schedule, "id" | "createdAt" | "enabled">): Schedule {
    const schedule: Schedule = { ...s, title: s.title?.trim() || legacyScheduleTitle(s), id: shortId(), createdAt: new Date().toISOString(), enabled: true };
    this.state.schedules[schedule.id] = schedule;
    this.save();
    return schedule;
  }
  listSchedules(): Schedule[] {
    return Object.values(this.state.schedules);
  }
  disableSchedule(id: string): boolean {
    const s = this.state.schedules[id];
    if (!s) return false;
    s.enabled = false;
    this.save();
    return true;
  }

  // Standing notes
  addNote(note: string): void {
    this.state.notes.push(note);
    this.save();
  }
  notes(): string[] {
    return [...this.state.notes];
  }

  // Follow-ups
  listFollowUps(): FollowUp[] {
    return Object.values(this.state.followups);
  }
  getFollowUp(id: string): FollowUp | undefined {
    return this.state.followups[id];
  }
  findFollowUp(key: string): FollowUp | undefined {
    return Object.values(this.state.followups).find((f) => f.key === key);
  }
  createFollowUp(f: Omit<FollowUp, "id" | "createdAt" | "updatedAt">): FollowUp {
    let id = shortId();
    while (this.state.followups[id]) id = shortId();
    const now = new Date().toISOString();
    const item: FollowUp = { ...f, id, createdAt: now, updatedAt: now };
    this.state.followups[id] = item;
    this.save();
    return item;
  }
  updateFollowUp(id: string, patch: Partial<FollowUp>): FollowUp {
    const f = this.state.followups[id];
    if (!f) throw new Error(`No follow-up ${id}`);
    Object.assign(f, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return f;
  }

  // Hold groups
  createHoldGroup(g: Omit<HoldGroup, "id" | "createdAt" | "status">): HoldGroup {
    const group: HoldGroup = { ...g, id: shortId(), status: "open", createdAt: new Date().toISOString() };
    this.state.holdGroups[group.id] = group;
    this.save();
    return group;
  }
  listHoldGroups(): HoldGroup[] {
    return Object.values(this.state.holdGroups);
  }
  updateHoldGroup(id: string, patch: Partial<HoldGroup>): HoldGroup {
    const g = this.state.holdGroups[id];
    if (!g) throw new Error(`No hold group ${id}`);
    Object.assign(g, patch);
    this.save();
    return g;
  }

  // Queue hold
  queueHold(): QueueHold | undefined {
    return this.state.queueHold ? { ...this.state.queueHold } : undefined;
  }
  setQueueHold(hold: QueueHold | undefined): void {
    if (hold) this.state.queueHold = hold;
    else delete this.state.queueHold;
    this.save();
  }

  // Daily spend cap
  capDays(): { liftedOn?: string; notifiedOn?: string } {
    return { liftedOn: this.state.capLiftedOn, notifiedOn: this.state.capNotifiedOn };
  }
  setCapDays(patch: { liftedOn?: string; notifiedOn?: string }): void {
    if (patch.liftedOn) this.state.capLiftedOn = patch.liftedOn;
    if (patch.notifiedOn) this.state.capNotifiedOn = patch.notifiedOn;
    this.save();
  }

  /**
   * The provider's cumulative usage when the current London day began (src/spend.ts). Kept in the
   * store so a restart does not reset the day's real spend to zero.
   */
  usageStart(): { ymd: string; usd: number; at: string } | undefined {
    return this.state.usageStart ? { ...this.state.usageStart } : undefined;
  }
  setUsageStart(start: { ymd: string; usd: number; at: string }): void {
    this.state.usageStart = { ...start };
    this.save();
  }

  /**
   * The chief's own retrieval decisions (src/retrieval.ts), kept so a decision can be read back and
   * tested. Bounded: only the newest RETRIEVAL_TURNS_KEPT are kept. Never Paul's mail, calendar or
   * upload content: a record holds the decision, the engines, the queries and any budget refusal only.
   */
  recordRetrievalTurn(record: RetrievalRecord): void {
    const turns = this.state.retrievalTurns ?? (this.state.retrievalTurns = []);
    turns.push(record);
    while (turns.length > RETRIEVAL_TURNS_KEPT) turns.shift();
    this.save();
  }
  recentRetrievals(limit = RETRIEVAL_TURNS_KEPT): RetrievalRecord[] {
    return (this.state.retrievalTurns ?? []).slice(-limit).reverse();
  }

  /**
   * What the chief's own chat turns used today (src/telemetry.ts): only the current London day is kept,
   * so this replaces itself when the day turns over rather than growing.
   */
  chatUsage(): { ymd: string; usage: JobUsage } | undefined {
    const held = this.state.chatUsage;
    return held ? { ymd: held.ymd, usage: { ...held.usage, calls: [...held.usage.calls], totals: { ...held.usage.totals } } } : undefined;
  }
  setChatUsage(next: { ymd: string; usage: JobUsage }): void {
    this.state.chatUsage = next;
    this.save();
  }

  /** What the provider charged for the chief's own turns today, by model. Only the current day is kept. */
  chatCost(): { ymd: string; models: Array<{ model: string; usd: number; calls: number }> } | undefined {
    const held = this.state.chatCost;
    return held ? { ymd: held.ymd, models: held.models.map((m) => ({ ...m })) } : undefined;
  }
  setChatCost(next: { ymd: string; models: Array<{ model: string; usd: number; calls: number }> }): void {
    this.state.chatCost = next;
    this.save();
  }

  // Settings
  createdRepos(): Record<string, CreatedRepo> {
    return { ...(this.state.repos ?? {}) };
  }
  addCreatedRepo(alias: string, repo: CreatedRepo): void {
    this.state.repos = { ...(this.state.repos ?? {}), [alias]: repo };
    this.save();
  }
  /** Paul's own project spaces (src/spaces.ts), oldest first. Anything in the file that is not one is left out. */
  spaces(): Array<{ id: string; name: string; repos: string[]; createdAt: string }> {
    const kept = Array.isArray(this.state.spaces) ? this.state.spaces : [];
    return kept
      .filter((s) => s && typeof s.id === "string" && /^own-[a-f0-9]{8}$/.test(s.id) && typeof s.name === "string" && Array.isArray(s.repos) && s.repos.every((r) => typeof r === "string") && typeof s.createdAt === "string")
      .map((s) => ({ id: s.id, name: s.name, repos: [...s.repos], createdAt: s.createdAt }));
  }
  setSpaces(list: Array<{ id: string; name: string; repos: string[]; createdAt: string }>): void {
    this.state.spaces = list.map((s) => ({ id: s.id, name: s.name, repos: [...s.repos], createdAt: s.createdAt }));
    this.save();
  }
  /** Paul's own notes for one project space, or undefined when he has written none. */
  spaceNote(id: string): { text: string; updatedAt: string } | undefined {
    const kept = Object.hasOwn(this.state.spaceNotes ?? {}, id) ? this.state.spaceNotes![id] : undefined;
    return kept && typeof kept.text === "string" && typeof kept.updatedAt === "string" ? { text: kept.text, updatedAt: kept.updatedAt } : undefined;
  }
  /** Keeps a space's notes, or with no text forgets them. */
  setSpaceNote(id: string, text: string | undefined, at: string = new Date().toISOString()): void {
    const all = { ...(this.state.spaceNotes ?? {}) };
    if (text) all[id] = { text, updatedAt: at };
    else delete all[id];
    this.state.spaceNotes = all;
    this.save();
  }
  siteRules(): { added: string[]; removed: string[] } {
    const r = this.state.siteRules ?? { added: [], removed: [] };
    return { added: [...r.added], removed: [...r.removed] };
  }
  setSiteRules(r: { added: string[]; removed: string[] }): void {
    this.state.siteRules = { added: [...r.added], removed: [...r.removed] };
    this.save();
  }
  settings(): Settings {
    return { ...this.state.settings };
  }
  setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
    if (value === undefined) delete this.state.settings[key];
    else this.state.settings[key] = value;
    this.save();
  }
}
