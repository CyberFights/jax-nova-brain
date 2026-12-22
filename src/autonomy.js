'use strict';
/**
 * Autonomous work (JJ's pick 1+2): on a schedule Jax researches topics
 * and trains his own brain, and works through project steps one at a
 * time. Own code decides and stores; drafting leans on the Mistral
 * teacher while it is on, own brain/research otherwise. Nothing posts
 * publicly on its own — reports go to the HUD/log and, only if JJ sets
 * DISCORD_WEBHOOK_URL, to that webhook. Caps keep it from running away.
 */
const crypto = require('crypto');

function createAutonomy(config = {}, deps = {}) {
  const store = deps.store;
  const brain = deps.brain;
  const teacher = deps.teacher;
  const trainFromInternet = deps.trainFromInternet;
  const fetchImpl = deps.fetchImpl || fetch;
  const enabled = config.enabled !== false;
  const intervalMs = Math.max(60000, config.intervalMs || 6 * 3600000);
  const dailyCap = Math.max(1, config.dailyCap || 4);
  const webhookUrl = config.webhookUrl || '';
  let running = false;

  async function load() {
    const s = store ? await store.getPositioning('__autonomy__', 'chat') : null;
    return s && typeof s === 'object' ? s : { topics: [], projects: [], log: [], lastRun: 0, topicIndex: 0 };
  }
  async function save(state) {
    state.log = (state.log || []).slice(-50);
    if (store) await store.setPositioning('__autonomy__', state, 'chat');
    return state;
  }
  async function report(text) {
    console.log(`[autonomy] ${text}`);
    if (!webhookUrl) return;
    try {
      await fetchImpl(webhookUrl, { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: `Jax Nova: ${text}`.slice(0, 1900) }),
        signal: AbortSignal.timeout(8000) });
    } catch { /* report is best-effort */ }
  }

  async function addTopic(topic) {
    const state = await load();
    const t = String(topic || '').trim().slice(0, 200);
    if (t && !state.topics.includes(t)) state.topics.push(t);
    return save(state);
  }
  async function addProject(title, goal, steps) {
    const state = await load();
    const list = (Array.isArray(steps) && steps.length ? steps : [
      'Research the background and key facts',
      'Draft the main piece',
      'Review, tighten, and summarize what is ready',
    ]).slice(0, 20).map((text) => ({ text: String(text).slice(0, 300), status: 'pending', output: '' }));
    const project = { id: crypto.randomUUID().slice(0, 8),
      title: String(title || 'Untitled project').slice(0, 120),
      goal: String(goal || '').slice(0, 1000), status: 'active',
      steps: list, created: Date.now(), updated: Date.now() };
    state.projects.push(project);
    await save(state);
    return project;
  }
  async function setProjectStatus(id, status) {
    const state = await load();
    const p = state.projects.find((x) => x.id === id);
    if (!p) return null;
    if (['active', 'paused', 'done'].includes(status)) p.status = status;
    p.updated = Date.now();
    await save(state);
    return p;
  }

  async function runOnce(force = false) {
    if (running) return { ran: false, reason: 'already running' };
    const state = await load();
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    if (state.day !== day) { state.day = day; state.runsToday = 0; }
    if (!force && !enabled) return { ran: false, reason: 'disabled' };
    if (!force && now - (state.lastRun || 0) < intervalMs) return { ran: false, reason: 'not due' };
    if (!force && (state.runsToday || 0) >= dailyCap) return { ran: false, reason: 'daily cap' };
    running = true;
    const done = [];
    try {
      // 1. Autonomous research + training on the next topic.
      if (state.topics.length && trainFromInternet && brain) {
        const topic = state.topics[state.topicIndex % state.topics.length];
        state.topicIndex += 1;
        const r = await trainFromInternet(brain, topic,
          { pages: 4, rapidApiKey: config.rapidApiKey || '' });
        done.push(`researched "${topic}": +${r.added} sentences from ${r.pages_read} pages`);
      }
      // 2. Continue the first active project, one step.
      const project = state.projects.find((p) => p.status === 'active');
      const step = project && project.steps.find((s) => s.status === 'pending');
      if (project && step) {
        step.status = 'working';
        const prior = project.steps.filter((s) => s.output)
          .map((s) => `${s.text}: ${s.output}`).join('\n').slice(-3000);
        const prompt = `You are continuing a project on your own. Project: ${project.title}. ` +
          `Goal: ${project.goal}. ${prior ? `Work so far:\n${prior}\n` : ''}` +
          `Current step: ${step.text}. Do this step now and give the actual work, ` +
          `not a plan to do it. Keep it under 900 words.`;
        let output = teacher ? await teacher.ask('__autonomy__', prompt, {}) : null;
        if (!output && trainFromInternet && brain) {
          const r = await trainFromInternet(brain, `${project.title} ${step.text}`,
            { pages: 4, rapidApiKey: config.rapidApiKey || '' });
          output = `Researched this step and trained +${r.added} sentences ` +
            `from ${r.pages_read} pages. Sources: ` +
            (r.sources || []).map((s) => s.domain).join(', ');
        }
        step.output = String(output || 'No output produced this run.').slice(0, 6000);
        step.status = 'done';
        project.updated = Date.now();
        if (!project.steps.some((s) => s.status === 'pending')) project.status = 'done';
        done.push(`project "${project.title}": finished step "${step.text}"` +
          (project.status === 'done' ? ' (project complete)' : ''));
      }
      state.lastRun = now;
      state.runsToday = (state.runsToday || 0) + 1;
      const summary = done.length ? done.join('; ') : 'nothing queued (add topics or a project)';
      state.log.push({ at: now, summary });
      await save(state);
      if (done.length) await report(summary);
      return { ran: true, summary, state };
    } finally { running = false; }
  }

  return { load, addTopic, addProject, setProjectStatus, runOnce,
    status: async () => { const s = await load(); return {
      enabled, interval_ms: intervalMs, daily_cap: dailyCap,
      webhook: Boolean(webhookUrl), topics: s.topics,
      projects: s.projects.map((p) => ({ id: p.id, title: p.title, status: p.status,
        steps_done: p.steps.filter((x) => x.status === 'done').length,
        steps_total: p.steps.length })),
      last_run: s.lastRun || null, log: (s.log || []).slice(-10) }; } };
}
module.exports = { createAutonomy };
