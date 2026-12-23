'use strict';
/**
 * Tool-use agent level 1 (JJ's pick): planner loop + safe tools +
 * approval gates. Read-only tools (web research, file list/read) run
 * free. Anything that writes or executes (file_write, code_run)
 * pauses for JJ's approval in the HUD. Files live in a sandboxed
 * workspace; code runs as a plain Node script there with a timeout
 * and a stripped environment — no shell, no secrets. Planning leans
 * on the Mistral teacher while it is on; without it he researches
 * the goal and reports, honestly, instead of pretending to plan.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const TOOLS = {
  web_research: { approval: false, desc: 'Research a topic on the web and train the brain. args: {topic}' },
  file_list: { approval: false, desc: 'List files in the agent workspace. args: {}' },
  file_read: { approval: false, desc: 'Read a workspace file. args: {path}' },
  file_write: { approval: true, desc: 'Write a workspace file. args: {path, content}' },
  code_run: { approval: true, desc: 'Run a Node script file from the workspace. args: {path}' },
  done: { approval: false, desc: 'Goal complete. args: {summary}' },
};

function createAgent(config = {}, deps = {}) {
  const store = deps.store;
  const brain = deps.brain;
  const teacher = deps.teacher;
  const trainFromInternet = deps.trainFromInternet;
  const workspace = path.resolve(config.workspace || './data/agent-workspace');
  const maxSteps = Math.max(1, Math.min(20, config.maxSteps || 8));
  const codeTimeoutMs = Math.max(1000, config.codeTimeoutMs || 10000);

  function safePath(p) {
    const resolved = path.resolve(workspace, String(p || ''));
    if (resolved !== workspace && !resolved.startsWith(workspace + path.sep)) {
      throw new Error('Path escapes the agent workspace.');
    }
    return resolved;
  }
  async function load() {
    const s = store ? await store.getPositioning('__agent__', 'chat') : null;
    return s && typeof s === 'object' ? s : { jobs: [] };
  }
  async function save(state) {
    state.jobs = state.jobs.slice(-20);
    if (store) await store.setPositioning('__agent__', state, 'chat');
    return state;
  }

  async function runTool(tool, args = {}) {
    if (tool === 'web_research') {
      const topic = String(args.topic || '').slice(0, 200);
      if (!topic) throw new Error('web_research needs a topic.');
      const r = await trainFromInternet(brain, topic,
        { pages: 4, rapidApiKey: config.rapidApiKey || '' });
      const findings = (r.findings || []).slice(0, 15)
        .map((f) => `- ${f}`).join('\n');
      return `Researched "${topic}": +${r.added} sentences from ${r.pages_read} pages. ` +
        `Sources: ${(r.sources || []).map((s) => s.domain).join(', ')}\nFindings:\n${findings}`;
    }
    if (tool === 'file_list') {
      fs.mkdirSync(workspace, { recursive: true });
      const walk = (dir, prefix = '') => fs.readdirSync(dir, { withFileTypes: true })
        .flatMap((e) => e.isDirectory()
          ? walk(path.join(dir, e.name), `${prefix}${e.name}/`)
          : [`${prefix}${e.name}`]);
      const files = walk(workspace).slice(0, 200);
      return files.length ? files.join('\n') : '(workspace empty)';
    }
    if (tool === 'file_read') {
      const file = safePath(args.path);
      return fs.readFileSync(file, 'utf8').slice(0, 8000);
    }
    if (tool === 'file_write') {
      const file = safePath(args.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const content = String(args.content || '').slice(0, 100000);
      fs.writeFileSync(file, content);
      return `Wrote ${content.length} chars to ${path.relative(workspace, file)}`;
    }
    if (tool === 'code_run') {
      const file = safePath(args.path);
      if (!file.endsWith('.js')) throw new Error('code_run only runs .js files.');
      return new Promise((resolve) => {
        execFile(process.execPath, [file], {
          cwd: workspace, timeout: codeTimeoutMs, maxBuffer: 256 * 1024,
          env: { PATH: process.env.PATH || '', NODE_ENV: 'production' },
        }, (err, stdout, stderr) => {
          const out = `${stdout || ''}${stderr ? `\n[stderr] ${stderr}` : ''}`.slice(0, 4000);
          resolve(err && err.killed
            ? `Script timed out after ${codeTimeoutMs}ms. Output: ${out}`
            : `Exit ${err ? err.code : 0}. Output: ${out || '(none)'}`);
        });
      });
    }
    throw new Error(`Unknown tool: ${tool}`);
  }

  function parsePlan(text) {
    if (!text) return null;
    const match = String(text).replace(/```(?:json)?/gi, '').match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      const plan = JSON.parse(match[0]);
      if (plan && TOOLS[plan.tool]) return plan;
    } catch { /* fall through */ }
    return null;
  }

  async function addGoal(goal) {
    const state = await load();
    const job = { id: crypto.randomUUID().slice(0, 8),
      goal: String(goal || '').slice(0, 1000), status: 'active',
      steps: [], pending: null, summary: '', created: Date.now(), updated: Date.now() };
    state.jobs.push(job);
    await save(state);
    return job;
  }

  async function advance(jobId) {
    const state = await load();
    const job = state.jobs.find((j) => j.id === jobId) ||
      state.jobs.find((j) => j.status === 'active' && !j.pending);
    if (!job) return { ran: false, reason: 'no active job' };
    if (job.pending) return { ran: false, reason: 'waiting approval', job };
    if (job.steps.length >= maxSteps) {
      job.status = 'done'; job.summary = job.summary || 'Stopped at the step cap.';
      await save(state); return { ran: true, job };
    }
    const history = job.steps.map((s) =>
      `${s.tool} ${JSON.stringify(s.args)} -> ${s.result}`).join('\n').slice(-4000);
    const prompt = `You are Jax Nova working a goal with tools. Goal: ${job.goal}\n` +
      `Tools:\n${Object.entries(TOOLS).map(([n, t]) => `- ${n}: ${t.desc}`).join('\n')}\n` +
      (history ? `Work so far:\n${history}\n` : '') +
      'Reply with ONLY one JSON object for the next single step: ' +
      '{"tool":"name","args":{...},"reason":"why"}. Use done with a summary when the goal is met.';
    let plan = null;
    if (teacher) {
      // Planning prompts are long; the 9s ambient deadline starved
      // them and every job fell back to research-only. Give the
      // planner 45s and one retry with a shorter prompt.
      plan = parsePlan(await teacher.ask('__agent__', prompt, { timeoutMs: 45000, planner: true }));
      if (!plan) {
        plan = parsePlan(await teacher.ask('__agent__',
          `Goal: ${job.goal}\nDone so far: ${history || 'nothing'}\n` +
          'Reply ONLY JSON: {"tool":"web_research|file_list|file_read|file_write|code_run|done","args":{},"reason":"why"}',
          { timeoutMs: 45000, planner: true }));
      }
    }
    if (!plan) {
      // No planner reply: still finish the common research->file
      // shape deterministically instead of stopping after research.
      const researched = job.steps.some((x) => x.tool === 'web_research');
      const wrote = job.steps.some((x) => x.tool === 'file_write');
      if (!job.steps.length) {
        plan = { tool: 'web_research', args: { topic: job.goal }, reason: 'no planner, research first' };
      } else if (researched && !wrote && /\b(write|summary|file|save)\b/i.test(job.goal)) {
        plan = { tool: 'file_write',
          args: { path: 'summary.txt',
            content: `Summary: ${job.goal}\n\n` +
              job.steps.filter((x) => x.tool === 'web_research')
                .map((x) => x.result.split('Findings:\n')[1] || x.result).join('\n') + '\n' },
          reason: 'planner unavailable; writing the research summary file' };
      } else {
        plan = { tool: 'done', args: { summary: wrote
          ? 'Wrote the summary file from the research.'
          : 'Researched the goal; no planner (teacher) available for further steps.' } };
      }
    }
    if (plan.tool === 'done') {
      job.status = 'done';
      job.summary = String((plan.args && plan.args.summary) || 'Done.').slice(0, 2000);
      job.updated = Date.now();
      await save(state);
      return { ran: true, job };
    }
    if (TOOLS[plan.tool].approval) {
      job.pending = { tool: plan.tool, args: plan.args || {},
        reason: String(plan.reason || '').slice(0, 300), at: Date.now() };
      job.updated = Date.now();
      await save(state);
      return { ran: true, waiting_approval: true, job };
    }
    let result;
    try { result = await runTool(plan.tool, plan.args || {}); }
    catch (err) { result = `Error: ${err.message}`; }
    job.steps.push({ tool: plan.tool, args: plan.args || {},
      reason: String(plan.reason || '').slice(0, 300),
      result: String(result).slice(0, 4000), at: Date.now() });
    job.updated = Date.now();
    await save(state);
    return { ran: true, job };
  }

  async function decide(jobId, approve) {
    const state = await load();
    const job = state.jobs.find((j) => j.id === jobId);
    if (!job || !job.pending) return null;
    const pending = job.pending;
    job.pending = null;
    let result;
    if (!approve) result = 'Denied by JJ. Choose a different approach.';
    else {
      try { result = await runTool(pending.tool, pending.args); }
      catch (err) { result = `Error: ${err.message}`; }
    }
    job.steps.push({ tool: pending.tool, args: pending.args,
      reason: pending.reason, approved: Boolean(approve),
      result: String(result).slice(0, 4000), at: Date.now() });
    job.updated = Date.now();
    await save(state);
    return job;
  }

  async function runJob(jobId) {
    // Automatic loop: keep advancing until done, waiting approval,
    // or the step cap. JJ should never have to click per step.
    for (let i = 0; i < maxSteps + 2; i++) {
      const r = await advance(jobId);
      if (!r.ran || r.waiting_approval) return r;
      if (r.job && r.job.status === 'done') return r;
    }
    return { ran: true };
  }

  function listFiles() {
    try {
      return fs.readdirSync(workspace, { withFileTypes: true })
        .filter((e) => e.isFile()).map((e) => e.name).sort();
    } catch { return []; }
  }
  function readFile(name) {
    return fs.readFileSync(safePath(name), 'utf8');
  }

  return { addGoal, advance, runJob, decide, load, runTool, listFiles, readFile,
    status: async () => { const s = await load(); return {
      tools: Object.keys(TOOLS), max_steps: maxSteps, files: listFiles(),
      jobs: s.jobs.map((j) => ({ id: j.id, goal: j.goal, status: j.status,
        steps: j.steps.length, pending: j.pending
          ? { tool: j.pending.tool, reason: j.pending.reason } : null,
        summary: j.summary })) }; } };
}
module.exports = { createAgent, TOOLS };
