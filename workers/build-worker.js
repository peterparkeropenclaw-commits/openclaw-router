'use strict';
/**
 * Build Worker — spawned by Router per task
 * Reads task context from env vars, calls Builder v2 /run-task, polls CP until settled.
 *
 * Exit codes:
 *   0 — worker completed (success or failure already posted to CP)
 *   1 — fatal: could not reach Builder or CP; Router will post retryable_failure
 *
 * This script does NOT call any LLM directly. Builder v2 does the code generation.
 * This script is responsible for:
 *   1. Calling Builder v2 /run-task (async 202 response)
 *   2. Polling CP until task state advances past build_in_progress
 *   3. Exiting 0 when CP shows pr_opened or a terminal state
 *   4. Exiting 1 only if we cannot communicate at all (Router handles the failure post)
 */

const TASK_ID     = process.env.TASK_ID;
const TASK_TITLE  = process.env.TASK_TITLE;
const TASK_BRIEF  = process.env.TASK_BRIEF;
const TASK_REPO   = process.env.TASK_REPO;
const BASE_BRANCH = process.env.TASK_BASE_BRANCH || 'main';
const CONSTRAINTS = process.env.TASK_CONSTRAINTS || '';
const CP_URL      = process.env.CP_URL            || 'http://localhost:3210';
const BUILDER_URL = process.env.BUILDER_URL       || 'http://localhost:3201';
const SECRET      = process.env.BUILDER_SECRET    || 'builder-internal-secret-2026';

const POLL_INTERVAL_MS = 20000;   // 20s between CP polls
const MAX_POLLS        = 60;      // up to 20 minutes of polling (Builder timeout is 300s)

// States that mean Builder is done (regardless of outcome)
const SETTLED_STATES = new Set([
  'pr_opened', 'review_pending', 'review_approved', 'review_changes_requested',
  'build_in_progress',  // Builder advanced to this — we keep polling until further
  'failed', 'blocked', 'cancelled', 'abandoned', 'archived', 'completed',
]);

// States where we should STOP polling (Builder has advanced, our job is done)
const TERMINAL_FOR_WORKER = new Set([
  'pr_opened', 'review_pending', 'review_approved', 'review_changes_requested',
  'failed', 'blocked', 'cancelled', 'abandoned', 'archived', 'completed',
]);

function log(msg, data = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), worker: 'build', task: TASK_ID, msg, ...data }));
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function callBuilder() {
  const body = JSON.stringify({
    taskId:     TASK_ID,
    repo:       TASK_REPO,
    baseBranch: BASE_BRANCH,
    title:      TASK_TITLE,
    brief:      TASK_BRIEF,
    constraints: CONSTRAINTS,
  });

  log('Calling Builder v2 /run-task', { repo: TASK_REPO, title: TASK_TITLE });

  const res = await fetch(`${BUILDER_URL}/run-task`, {
    method:  'POST',
    headers: {
      'Content-Type':  'application/json',
      'Authorization': `Bearer ${SECRET}`,
    },
    body,
    signal: AbortSignal.timeout(15000),
  });

  if (res.status === 202) {
    const data = await res.json();
    log('Builder accepted task (202)', { branchName: data.branchName });
    return true;
  }

  const text = await res.text().catch(() => '');
  throw new Error(`Builder /run-task returned ${res.status}: ${text.slice(0, 300)}`);
}

async function pollCP() {
  for (let i = 0; i < MAX_POLLS; i++) {
    await sleep(POLL_INTERVAL_MS);

    let task;
    try {
      const res = await fetch(`${CP_URL}/tasks/${TASK_ID}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) { log('CP poll failed', { status: res.status, attempt: i + 1 }); continue; }
      task = await res.json();
    } catch (err) {
      log('CP poll error', { error: err.message, attempt: i + 1 });
      continue;
    }

    log('CP poll', { state: task.state, attempt: i + 1 });

    if (TERMINAL_FOR_WORKER.has(task.state)) {
      log('Task settled in CP — worker done', { state: task.state });
      return task.state;
    }
  }

  throw new Error(`CP never settled after ${MAX_POLLS} polls (${(MAX_POLLS * POLL_INTERVAL_MS / 1000 / 60).toFixed(0)} min)`);
}

(async () => {
  if (!TASK_ID || !TASK_REPO || !TASK_BRIEF) {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'FATAL',
      msg: 'Missing required env: TASK_ID, TASK_REPO, TASK_BRIEF' }));
    process.exit(1);
  }

  try {
    await callBuilder();
    const finalState = await pollCP();
    log('Worker complete', { final_state: finalState });
    process.exit(0);
  } catch (err) {
    log('Worker fatal error', { error: err.message });
    // Exit 1 — Router will post retryable_failure to CP
    process.exit(1);
  }
})();
