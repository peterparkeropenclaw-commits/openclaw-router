'use strict';
/**
 * OpenClaw Router — Architecture V2
 * Port 3220 | Deterministic dispatcher only — zero LLM calls, zero personality
 *
 * Responsibilities:
 *   1. Poll CP /tasks/active every POLL_INTERVAL_MS
 *   2. Filter tasks eligible for dispatch (state in routable_states, not locked, attempt < max)
 *   3. Look up worker config from CP /registry/:task_type
 *   4. Lock task via CP /tasks/:id/attempt (sets worker_locked_until)
 *   5. Spawn worker script as child_process (not permanent — exits when done)
 *   6. Enforce timeout; kill worker if exceeded
 *   7. Worker is responsible for posting its own /result to CP
 *   8. On timeout, Router posts retryable_failure /result to CP
 *   9. Full dispatch log for every cycle
 *
 * Fail-closed rules:
 *   - No registry entry → skip task (log + increment attempt if persistent)
 *   - Missing worker_script → skip + log
 *   - Worker exits non-zero without CP update → Router posts retryable_failure
 *   - CP unreachable → abort cycle, retry next poll
 */

// Manual .env loader — no npm deps
const fs   = require('fs');
const path = require('path');
(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
})();
const express  = require('express');
const { spawn } = require('child_process');

// ─── Config ────────────────────────────────────────────────────────────────────
const PORT              = parseInt(process.env.ROUTER_PORT   || '3220');
const CP_URL            = process.env.CP_URL                 || 'http://localhost:3210';
const POLL_INTERVAL_MS  = parseInt(process.env.POLL_INTERVAL || '15000');   // 15s default
const MAX_CONCURRENT    = parseInt(process.env.MAX_CONCURRENT|| '3');
const BUILDER_SECRET    = process.env.BUILDER_SECRET         || 'builder-internal-secret-2026';
const BUILDER_URL       = process.env.BUILDER_URL            || 'http://localhost:3201';

// States the Router is authorised to dispatch into (outer guard — inner guard is per registry entry)
const GLOBAL_ROUTABLE_STATES = new Set([
  'contract_written',
  'review_changes_requested',
  'qa_failed',
  'research_requested',
]);

// ─── In-memory dispatch table: taskId → { pid, startedAt, timeoutHandle } ────
const active = new Map();

// ─── Logging ──────────────────────────────────────────────────────────────────
function log(level, msg, data = {}) {
  const entry = { ts: new Date().toISOString(), level, msg, ...data };
  console.log(JSON.stringify(entry));
}

// ─── CP helpers ───────────────────────────────────────────────────────────────
async function cpGet(path_) {
  const res = await fetch(`${CP_URL}${path_}`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`CP GET ${path_} → ${res.status}`);
  return res.json();
}

async function cpPost(path_, body) {
  const res = await fetch(`${CP_URL}${path_}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`CP POST ${path_} → ${res.status}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

// ─── Lock a task via /tasks/:id/attempt (sets worker_locked_until + increments count) ─
async function lockTask(taskId, lockSeconds) {
  return cpPost(`/tasks/${taskId}/attempt`, { backoff_seconds: lockSeconds });
}

// ─── Post result to CP on behalf of a timed-out or crashed worker ─────────────
async function postWorkerResult(taskId, status, errorMsg, extra = {}) {
  try {
    await cpPost(`/tasks/${taskId}/result`, {
      worker_type: 'router-timeout',
      status,
      error: errorMsg,
      summary: errorMsg,
      ...extra,
    });
    log('info', 'Posted result to CP', { taskId, status });
  } catch (err) {
    log('error', 'Failed to post result to CP', { taskId, status, error: err.message });
  }
}

// ─── Post an event to CP ───────────────────────────────────────────────────────
async function cpEvent(taskId, event_type, payload = {}) {
  try {
    await cpPost('/events', { task_id: taskId, event_type, payload: JSON.stringify(payload) });
  } catch (_) { /* best-effort */ }
}

// ─── Memory context injection ─────────────────────────────────────────────────
async function buildPromptWithMemory(taskType, basePrompt, taskScope) {
  try {
    const scope = taskScope || taskType || 'global';
    const memRes = await fetch(
      `${CP_URL}/memory/context?scope=${encodeURIComponent(scope)}&include_global=true&limit=15`
    );
    const memData = await memRes.json();
    if (memData.context_block) {
      return `${memData.context_block}\n\n---\n\n${basePrompt}`;
    }
  } catch (err) {
    console.warn('[Router] Memory fetch failed, spawning without memory context:', err.message);
  }
  return basePrompt;
}

// ─── Build environment for spawned worker ────────────────────────────────────
function buildWorkerEnv(task, registry) {
  return {
    ...process.env,
    TASK_ID:          task.id,
    TASK_TYPE:        task.task_type || 'build',
    TASK_TITLE:       task.title || '',
    TASK_BRIEF:       task.briefing || task.brief || '',
    TASK_CONSTRAINTS: task.constraints || '',
    TASK_REPO:        task.repo || '',
    TASK_BASE_BRANCH: task.base_branch || 'main',
    TASK_RISK_LEVEL:  task.risk_level || 'low',
    WORKER_MODEL:     registry.model || 'gpt-4.1',
    WORKER_MAX_TOKENS:String(registry.max_tokens || 16000),
    WORKER_TIMEOUT:   String(registry.timeout_seconds || 300),
    CP_URL,
    BUILDER_SECRET,
    BUILDER_URL,
  };
}

// ─── Spawn a worker process ───────────────────────────────────────────────────
async function spawnWorker(task, registry) {
  const taskId      = task.id;
  const scriptPath  = registry.worker_script;
  const timeoutSec  = registry.timeout_seconds || 300;

  // Inject memory context into the task brief before spawning
  const basePrompt = task.briefing || task.brief || '';
  const enrichedBrief = await buildPromptWithMemory(task.task_type, basePrompt, task.task_type);
  const enrichedTask = { ...task, briefing: enrichedBrief, brief: enrichedBrief };

  const env = buildWorkerEnv(enrichedTask, registry);

  log('info', 'Spawning worker', {
    taskId,
    task_type: task.task_type,
    script: scriptPath,
    timeout_seconds: timeoutSec,
    attempt: (task.attempt_count || 0) + 1,
  });

  const worker = spawn('node', [scriptPath], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });

  const workerLogs = [];
  worker.stdout.on('data', d => {
    const line = d.toString().trim();
    if (line) { workerLogs.push(line); process.stdout.write(`[worker:${taskId}] ${line}\n`); }
  });
  worker.stderr.on('data', d => {
    const line = d.toString().trim();
    if (line) { workerLogs.push(`STDERR: ${line}`); process.stderr.write(`[worker:${taskId}] ${line}\n`); }
  });

  // Timeout guard
  const timeoutHandle = setTimeout(async () => {
    log('warn', 'Worker timeout — killing', { taskId, timeoutSec });
    worker.kill('SIGTERM');
    await cpEvent(taskId, 'router_timeout', { timeout_seconds: timeoutSec });
    await postWorkerResult(taskId, 'retryable_failure',
      `Worker timed out after ${timeoutSec}s`, { logs: workerLogs.slice(-20).join('\n') });
    active.delete(taskId);
  }, timeoutSec * 1000);

  worker.on('exit', async (code, signal) => {
    clearTimeout(timeoutHandle);
    active.delete(taskId);

    if (code === 0) {
      log('info', 'Worker exited cleanly', { taskId, code });
      // Worker is responsible for posting its own /result. Router trusts CP truth.
      // If worker exited 0 but didn't update CP, timeout/reconciler will catch it.
    } else {
      log('warn', 'Worker exited non-zero', { taskId, code, signal });
      // Give CP 5s to see if worker self-reported before Router posts failure
      await new Promise(r => setTimeout(r, 5000));
      try {
        const t = await cpGet(`/tasks/${taskId}`);
        const terminalOrAdvanced = ['pr_opened','review_pending','build_in_progress','completed',
          'failed','cancelled','archived','abandoned','blocked'].includes(t.state);
        if (!terminalOrAdvanced) {
          log('warn', 'Worker crashed without CP update — posting retryable_failure', { taskId, code });
          await postWorkerResult(taskId, 'retryable_failure',
            `Worker exited with code ${code} (signal: ${signal}) without CP update`);
        } else {
          log('info', 'Worker exited non-zero but CP already advanced — no action needed', { taskId, state: t.state });
        }
      } catch (err) {
        log('error', 'Could not verify CP state after worker crash', { taskId, error: err.message });
      }
    }
  });

  active.set(taskId, {
    pid: worker.pid,
    startedAt: Date.now(),
    timeoutHandle,
  });

  return worker;
}

// ─── Main dispatch cycle ──────────────────────────────────────────────────────
async function dispatchCycle() {
  if (active.size >= MAX_CONCURRENT) {
    log('debug', 'At max concurrency — skipping cycle', { active: active.size, max: MAX_CONCURRENT });
    return;
  }

  let tasks;
  try {
    tasks = await cpGet('/tasks/active');
  } catch (err) {
    log('error', 'CP unreachable — aborting cycle', { error: err.message });
    return;
  }

  const slots = MAX_CONCURRENT - active.size;
  let dispatched = 0;

  for (const task of tasks) {
    if (dispatched >= slots) break;
    if (active.has(task.id)) continue;  // already running

    const taskId = task.id;

    // ── Global state guard ──────────────────────────────────────────────────
    if (!GLOBAL_ROUTABLE_STATES.has(task.state)) {
      continue; // not eligible — skip silently
    }

    // ── task_type required ───────────────────────────────────────────────────
    if (!task.task_type) {
      log('warn', 'Task has no task_type — skipping', { taskId, state: task.state });
      continue;
    }

    // ── Attempt count guard ──────────────────────────────────────────────────
    // We don't have max_attempts here yet — fetch registry first
    // (done below; skip pre-check to keep flow simple)

    // ── worker_locked_until guard ────────────────────────────────────────────
    if (task.worker_locked_until) {
      const lockedUntil = new Date(task.worker_locked_until + 'Z'); // SQLite stores UTC without Z
      if (lockedUntil > new Date()) {
        log('debug', 'Task locked — skipping', { taskId, locked_until: task.worker_locked_until });
        continue;
      }
    }

    // ── Registry lookup ──────────────────────────────────────────────────────
    let registry;
    try {
      registry = await cpGet(`/registry/${task.task_type}`);
    } catch (err) {
      log('warn', 'No registry entry for task_type — skipping (fail-closed)', {
        taskId, task_type: task.task_type, error: err.message
      });
      continue;
    }

    // ── Per-registry routable_states guard ───────────────────────────────────
    let routableStates;
    try {
      routableStates = JSON.parse(registry.routable_states || '[]');
    } catch (_) {
      routableStates = [];
    }
    if (routableStates.length > 0 && !routableStates.includes(task.state)) {
      log('debug', 'Task state not in registry routable_states — skipping', {
        taskId, state: task.state, routable: routableStates
      });
      continue;
    }

    // ── Max attempts guard ───────────────────────────────────────────────────
    const maxAttempts = registry.max_attempts || 3;
    if ((task.attempt_count || 0) >= maxAttempts) {
      log('warn', 'Task exceeded max attempts — skipping', {
        taskId, attempt_count: task.attempt_count, max_attempts: maxAttempts
      });
      // Post a non-retryable result to let CP mark as blocked
      await postWorkerResult(taskId, 'non_retryable_failure',
        `Exceeded max_attempts (${maxAttempts}). Task blocked by Router.`);
      continue;
    }

    // ── worker_script guard ───────────────────────────────────────────────────
    if (!registry.worker_script || !fs.existsSync(registry.worker_script)) {
      log('error', 'worker_script missing or not found — skipping (fail-closed)', {
        taskId, worker_script: registry.worker_script
      });
      continue;
    }

    // ── Lock task (backoff = registry.timeout_seconds + 60s buffer) ──────────
    const lockSeconds = (registry.timeout_seconds || 300) + 60;
    try {
      await lockTask(taskId, lockSeconds);
      log('info', 'Task locked', { taskId, lockSeconds });
    } catch (err) {
      log('error', 'Failed to lock task — skipping', { taskId, error: err.message });
      continue;
    }

    // ── Advance to build_in_progress (only for build-type tasks) ─────────────
    // Worker will set its own more granular states; this is a marker only
    if (task.task_type === 'build' && task.state === 'contract_written') {
      try {
        await cpPost(`/tasks/${taskId}/state`, {
          state: 'builder_dispatched',
          actor: 'router',
          note: `Router dispatched to ${registry.worker_script}`,
        });
      } catch (err) {
        log('warn', 'Could not advance state to builder_dispatched', { taskId, error: err.message });
        // Non-fatal — proceed with spawn
      }
    }

    // ── Log dispatch event ────────────────────────────────────────────────────
    await cpEvent(taskId, 'router_dispatch', {
      worker_script: registry.worker_script,
      task_type: task.task_type,
      attempt: (task.attempt_count || 0) + 1,
    });

    // ── Spawn ─────────────────────────────────────────────────────────────────
    spawnWorker(task, registry);
    dispatched++;
  }

  if (dispatched > 0) {
    log('info', 'Dispatch cycle complete', { dispatched, active: active.size });
  }
}

// ─── HTTP API ─────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'openclaw-router',
    version: '2.0.0',
    port: PORT,
    cp_url: CP_URL,
    poll_interval_ms: POLL_INTERVAL_MS,
    max_concurrent: MAX_CONCURRENT,
    active_workers: active.size,
    active_task_ids: [...active.keys()],
    ts: new Date().toISOString(),
  });
});

app.get('/active', (req, res) => {
  const workers = [];
  for (const [taskId, info] of active.entries()) {
    workers.push({ taskId, pid: info.pid, startedAt: new Date(info.startedAt).toISOString(),
      running_seconds: Math.round((Date.now() - info.startedAt) / 1000) });
  }
  res.json({ count: workers.length, workers });
});

// POST /force-dispatch — bypass poll, dispatch a single task immediately (useful for testing)
app.post('/force-dispatch', async (req, res) => {
  const { task_id } = req.body;
  if (!task_id) return res.status(400).json({ ok: false, error: 'task_id required' });
  if (active.has(task_id)) return res.status(409).json({ ok: false, error: 'Task already active in Router' });

  let task;
  try { task = await cpGet(`/tasks/${task_id}`); }
  catch (err) { return res.status(404).json({ ok: false, error: `CP lookup failed: ${err.message}` }); }

  if (!task.task_type) return res.status(400).json({ ok: false, error: 'Task has no task_type' });

  let registry;
  try { registry = await cpGet(`/registry/${task.task_type}`); }
  catch (err) { return res.status(400).json({ ok: false, error: `No registry entry: ${err.message}` }); }

  if (!registry.worker_script || !fs.existsSync(registry.worker_script)) {
    return res.status(400).json({ ok: false, error: `worker_script not found: ${registry.worker_script}` });
  }

  const lockSeconds = (registry.timeout_seconds || 300) + 60;
  await lockTask(task_id, lockSeconds);
  await cpEvent(task_id, 'router_force_dispatch', { worker_script: registry.worker_script, forced: true });

  spawnWorker(task, registry);
  res.json({ ok: true, task_id, worker_script: registry.worker_script, pid: active.get(task_id)?.pid });
});

// ─── Poll loop ────────────────────────────────────────────────────────────────
let pollTimer;
function startPoller() {
  log('info', 'Router started', { port: PORT, cp_url: CP_URL, poll_interval_ms: POLL_INTERVAL_MS });
  pollTimer = setInterval(async () => {
    try { await dispatchCycle(); }
    catch (err) { log('error', 'Unhandled error in dispatchCycle', { error: err.message }); }
  }, POLL_INTERVAL_MS);
  // Run immediately on start
  dispatchCycle().catch(err => log('error', 'Initial dispatchCycle failed', { error: err.message }));
}

function stopPoller() {
  if (pollTimer) clearInterval(pollTimer);
}

app.post('/pause', (req, res) => {
  stopPoller();
  log('info', 'Router polling paused by HTTP request');
  res.json({ ok: true, status: 'paused' });
});

app.post('/resume', (req, res) => {
  startPoller();
  log('info', 'Router polling resumed by HTTP request');
  res.json({ ok: true, status: 'running' });
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────
process.on('SIGTERM', () => {
  log('info', 'SIGTERM received — stopping poll loop');
  stopPoller();
  process.exit(0);
});
process.on('SIGINT', () => {
  log('info', 'SIGINT received — stopping poll loop');
  stopPoller();
  process.exit(0);
});

// ─── Boot ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  log('info', `Router listening on port ${PORT}`);
  startPoller();
});
