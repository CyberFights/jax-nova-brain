'use strict';
/**
 * Code test-and-fix (JJ's ask): receive code + language, test it in
 * a sandbox, fix it when it fails, retest, return the fixed code.
 *
 * Testing is real execution, not a guess: syntax check first
 * (node --check / python -m py_compile), then a sandboxed run —
 * temp dir, stripped environment (no API keys/secrets), hard
 * timeout, captured+truncated output, empty stdin. JavaScript also
 * runs under Node's permission model when available (fs reads
 * limited to the temp dir, no child processes/workers). Python has
 * no equivalent flag, so it relies on env stripping + timeout —
 * which is why the endpoint still needs the agent key (and can be
 * locked to the admin password with CODE_FIX_ADMIN_ONLY=true).
 *
 * BDFD/BDScript is a supported language too: no runtime exists,
 * so it is tested by the static validator in src/bdfd.js
 * (brackets, block pairing, function names, argument counts) —
 * "passed" there means statically valid, not executed.
 *
 * Fixing leans on the Mistral teacher while it is on (JJ's chosen
 * temporary bridge, same as the tool-agent planner). Without a
 * teacher there is no fake fix: the endpoint returns the code with
 * passed:false and the exact test error. A fix only counts when
 * the retest actually passes.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { validateBdfd, BDFD_STATIC_NOTE } = require('./bdfd');

const SUPPORTED = ['javascript', 'python', 'bdfd'];
const ALIASES = {
  javascript: 'javascript', js: 'javascript', node: 'javascript',
  nodejs: 'javascript', mjs: 'javascript', cjs: 'javascript',
  python: 'python', py: 'python', python3: 'python',
  bdfd: 'bdfd', bdscript: 'bdfd', 'bdfd-script': 'bdfd',
  'bd-script': 'bdfd',
};
const MAX_CODE_CHARS = 20000;
const OUTPUT_CAP = 4000;

function normalizeLanguage(value) {
  return ALIASES[String(value || '').trim().toLowerCase()] || null;
}

/* Code pasted from Discord/HUD often arrives wrapped in a markdown
   fence. Unwrapping it is a deterministic, safe preprocessing step
   (and the only "fix" applied without the teacher). */
function extractCode(text) {
  const raw = String(text == null ? '' : text).replace(/\r\n/g, '\n');
  // Only unwrap when the fence wraps the WHOLE input. Code that
  // merely CONTAINS a fenced block (a BDFD command posting a code
  // block, a JS string holding markdown) must pass through intact —
  // matching the first embedded fence would silently truncate it
  // to the fence's contents and return that fragment as the code.
  const fence = raw.trim().match(/^(`{3,})[a-zA-Z0-9_-]*\n([\s\S]*?)\n?\1$/);
  if (fence) return fence[2];
  return raw;
}

let permissionFlag; // undefined = unprobed, true/false after
function nodePermissionSupported() {
  if (permissionFlag !== undefined) return permissionFlag;
  try {
    execFileSync(process.execPath, ['--permission', '-e', ''],
      { timeout: 5000, stdio: 'ignore' });
    permissionFlag = true;
  } catch { permissionFlag = false; }
  return permissionFlag;
}

function run(cmd, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      cwd, timeout: timeoutMs, killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024, input: '',
      // Stripped environment: PATH only (plus temp HOME / python
      // no-bytecode). No AGENT_API_KEY, no MISTRAL_API_KEY, nothing.
      env: { PATH: process.env.PATH || '', HOME: cwd,
        NODE_ENV: 'production', PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1' },
    }, (err, stdout, stderr) => {
      const timedOut = Boolean(err && err.killed);
      resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        timedOut,
        spawnError: err && err.code === 'ENOENT' ? err.message : null,
        stdout: String(stdout || '').slice(0, OUTPUT_CAP),
        stderr: String(stderr || '').slice(0, OUTPUT_CAP),
      });
    });
  });
}

/**
 * Test one snippet. Returns {passed, stage, output, error,
 * exit_code, timed_out}. stage is 'syntax' or 'run' — where it
 * failed, or 'run' when it passed.
 */
async function testCode(code, language, config = {}) {
  if (language === 'bdfd') {
    // No BDScript runtime exists here: static validation (see
    // src/bdfd.js). Passed = statically valid, NOT executed.
    const { errors, warnings, functions } = validateBdfd(code);
    const fmt = (i) => `line ${i.line}: ${i.message}`;
    const output = [
      BDFD_STATIC_NOTE,
      `${functions} function call(s) checked, ${errors.length} error(s), ${warnings.length} warning(s).`,
      ...warnings.map((w) => `warning ${fmt(w)}`),
    ].join('\n');
    return { passed: errors.length === 0, stage: 'validate', output,
      error: errors.length ? errors.map(fmt).join('\n') : null,
      warnings: warnings.map(fmt),
      exit_code: errors.length ? 1 : 0, timed_out: false };
  }
  const timeoutMs = Math.max(500, Math.min(15000, config.timeoutMs || 5000));
  const pythonBin = config.pythonBin || 'python3';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jax-codefix-'));
  try {
    const file = path.join(dir, language === 'python' ? 'snippet.py' : 'snippet.js');
    fs.writeFileSync(file, code);
    const syntax = language === 'python'
      ? await run(pythonBin, ['-m', 'py_compile', file], { cwd: dir, timeoutMs })
      : await run(process.execPath, ['--check', file], { cwd: dir, timeoutMs });
    if (syntax.spawnError) {
      return { passed: false, stage: 'syntax', output: '',
        error: `${language} tester unavailable on this server (${syntax.spawnError}).`,
        exit_code: syntax.exitCode, timed_out: false, tester_missing: true };
    }
    if (syntax.exitCode !== 0) {
      return { passed: false, stage: 'syntax', output: syntax.stdout,
        error: (syntax.stderr || syntax.stdout || 'Syntax check failed.').trim(),
        exit_code: syntax.exitCode, timed_out: syntax.timedOut };
    }
    let args;
    if (language === 'python') args = ['-I', '-B', file];
    else if (nodePermissionSupported()) {
      args = ['--permission', `--allow-fs-read=${dir}`, file];
    } else args = [file];
    const cmd = language === 'python' ? pythonBin : process.execPath;
    const result = await run(cmd, args, { cwd: dir, timeoutMs });
    const output = [result.stdout, result.stderr && `[stderr] ${result.stderr}`]
      .filter(Boolean).join('\n').trim();
    if (result.timedOut) {
      return { passed: false, stage: 'run', output,
        error: `Timed out after ${timeoutMs}ms (possible infinite loop).`,
        exit_code: result.exitCode, timed_out: true };
    }
    return { passed: result.exitCode === 0, stage: 'run', output,
      error: result.exitCode === 0 ? null
        : (result.stderr || result.stdout || `Exited with code ${result.exitCode}.`).trim(),
      exit_code: result.exitCode, timed_out: false };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createCodeFix(config = {}, deps = {}) {
  const teacher = deps.teacher || null;
  const maxAttempts = Math.max(0, Math.min(5, config.maxAttempts == null ? 3 : config.maxAttempts));
  let inFlight = 0;
  const maxConcurrent = Math.max(1, config.maxConcurrent || 2);

  async function askTeacherFix(code, language, test, timeoutMs) {
    if (!teacher || typeof teacher.ask !== 'function') return null;
    const bdfdRules = language === 'bdfd'
      ? 'This is BDScript (BDFD Bot Designer for Discord), NOT JavaScript. ' +
        'Syntax: $functionName[arg;arg], functions nest inside arguments, ' +
        'escape literal $ [ ] ; with a backslash. $if[condition] must pair ' +
        'with $endif ($elseif/$else between). $alwaysReply is the ' +
        'every-message trigger — there is NO $alwaysExecute. Use only real ' +
        'BDFD function names with correct argument counts; never add ' +
        '$suppressErrors to hide an error. $authorOfMessage errors on ' +
        'non-reply messages.\n'
      : '';
    const prompt =
      `Fix this ${language} code. It was tested and failed at the ${test.stage} stage.\n` +
      bdfdRules +
      `Test error:\n${String(test.error || '').slice(0, 2000)}\n` +
      (test.output ? `Program output:\n${test.output.slice(0, 1000)}\n` : '') +
      `Code:\n\`\`\`${language}\n${code}\n\`\`\`\n` +
      'Reply with ONLY the complete corrected code — no explanation, ' +
      'no markdown fences. Keep the original intent and behavior; ' +
      'change only what is needed to make it run.';
    const reply = await teacher.ask('__codefix__', prompt,
      { codefix: true, language,
        timeoutMs: Math.max(1000, Math.min(30000, timeoutMs || 30000)),
        maxTokens: 6000 });
    if (!reply) return null;
    const fixed = extractCode(reply).trim();
    return fixed || null;
  }

  /**
   * Full loop. Returns {language, fixed_code, changed, attempts,
   * passed, test_output, error, fixer, note?}. attempts counts fix
   * attempts (0 = passed as submitted). Throws {status, message}
   * for validation errors the route turns into 400s.
   */
  async function fix({ code, language, deadlineMs, source } = {}) {
    const startedAt = Date.now();
    // Hard wall-clock budget (BDFD text mode passes one well under
    // its 35s $httpPost timeout). Without it, 3 teacher rounds at
    // up to 30s each hang past BDFD's limit and JJ sees silence.
    const budgetMs = deadlineMs > 0 ? deadlineMs : null;
    const remainingMs = () => budgetMs == null
      ? Infinity : budgetMs - (Date.now() - startedAt);
    const lang = normalizeLanguage(language);
    if (!String(language || '').trim()) {
      const e = new Error(`Missing language. Supported: ${SUPPORTED.join(', ')}.`);
      e.status = 400; throw e;
    }
    if (!lang) {
      const e = new Error(`Unsupported language "${String(language).slice(0, 40)}". ` +
        `Supported: ${SUPPORTED.join(', ')} (aliases: js, node, py, bdscript).`);
      e.status = 400; throw e;
    }
    if (typeof code !== 'string' || !code.trim()) {
      const e = new Error('Missing code.');
      e.status = 400; throw e;
    }
    if (code.length > MAX_CODE_CHARS) {
      const e = new Error(`Code too large: ${code.length} chars (max ${MAX_CODE_CHARS}).`);
      e.status = 400; throw e;
    }
    if (inFlight >= maxConcurrent) {
      const e = new Error('Code tester is busy — try again in a few seconds.');
      e.status = 429; throw e;
    }
    inFlight += 1;
    try {
      const original = code;
      let current = extractCode(code);
      let test = await testCode(current, lang, config);
      let attempts = 0;
      let fixer = current !== original ? 'fence-unwrap' : 'none';
      let note = null;
      while (!test.passed && attempts < maxAttempts && !test.tester_missing) {
        if (remainingMs() < 3000) {
          note = 'Ran out of the time budget for this request before ' +
            'another fix round — returning the code with its real ' +
            'test error instead of hanging. Retry, or use the HUD/API ' +
            'for long fixes.';
          break;
        }
        const candidate = await askTeacherFix(current, lang, test,
          Math.min(30000, remainingMs() - 1000));
        if (!candidate) {
          note = 'No fixer available (Mistral teacher off or unreachable) — ' +
            'returning the code untested-fixed with its real test error.';
          break;
        }
        attempts += 1;
        fixer = 'mistral-teacher';
        if (candidate === current.trim()) {
          note = 'Fixer returned the same code; stopping.';
          break;
        }
        current = candidate;
        test = await testCode(current, lang, config);
      }
      if (!test.passed && !note && attempts >= maxAttempts) {
        note = `Still failing after ${attempts} fix attempt${attempts === 1 ? '' : 's'}.`;
      }
      if (!test.passed && source === 'text' && code.length >= 1800) {
        // Discord caps one message at 2000 chars (4000 with Nitro):
        // a longer command pasted into !fixcode arrives truncated,
        // which reads exactly like this — unterminated/unclosed.
        const hint = 'Note: Discord caps one message at 2000 ' +
          'characters (4000 with Nitro) — if the original command ' +
          'is longer, it arrived truncated and cannot validate. ' +
          'Send it in smaller pieces or use the HUD Code test & fix.';
        note = note ? `${note} ${hint}` : hint;
      }
      if (lang === 'bdfd') {
        note = note ? `${note} ${BDFD_STATIC_NOTE}` : BDFD_STATIC_NOTE;
      }
      const result = {
        language: lang,
        fixed_code: current,
        changed: current !== original,
        attempts,
        passed: test.passed,
        test_output: test.output || '',
        error: test.passed ? null : test.error,
        fixer,
        duration_ms: Date.now() - startedAt,
        ...(test.warnings && test.warnings.length
          ? { warnings: test.warnings } : {}),
        ...(note ? { note } : {}),
      };
      result.segments = buildSegments(result);
      result.segment_count = result.segments.length;
      return result;
    } finally { inFlight -= 1; }
  }

  return { fix, testCode: (code, language) => testCode(code, language, config) };
}

/* Discord segmentation: fixed code bigger than one Discord post is
   split into multiple complete messages, never truncated. Each
   segment carries its own header + fenced block and stays safely
   under the 2000-char limit. Splits land on line boundaries where
   possible; a single over-long line is hard-split. The code pieces
   reassemble exactly (join with ''). BDFD splits the text response
   on SEGMENT_SEPARATOR and sends one message per segment. */
const SEGMENT_SEPARATOR = '@@@JAX-SEGMENT@@@';
const SEGMENT_LIMIT = 1900;

function chunkCode(code, budget) {
  const pieces = [];
  let current = '';
  const flush = () => { if (current) { pieces.push(current); current = ''; } };
  for (const line of String(code).split(/(?<=\n)/)) {
    if (line.length > budget) {
      flush();
      for (let i = 0; i < line.length; i += budget) {
        pieces.push(line.slice(i, i + budget));
      }
    } else if (current.length + line.length > budget) {
      flush();
      current = line;
    } else current += line;
  }
  flush();
  return pieces.length ? pieces : [''];
}

function buildSegments(result) {
  const tag = result.language === 'python' ? 'py'
    : result.language === 'bdfd' ? 'bdfd' : 'js';
  const status = result.passed
    ? (result.changed
      ? `✅ Fixed and passing after ${result.attempts} attempt${result.attempts === 1 ? '' : 's'} (${result.language})`
      : `✅ Passed as-is, no changes needed (${result.language})`)
    : `❌ Could not fix it (${result.language}, ${result.attempts} attempt${result.attempts === 1 ? '' : 's'}). ` +
      `Error: ${String(result.error || 'unknown').split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)}`;
  const note = result.note ? `\n${result.note}` : '';
  // Never mutate the code to protect the fence: inserting a
  // zero-width space into ``` corrupts code JJ copies back (his
  // profile command's code blocks would break). Discord accepts
  // longer fences, so out-length the longest backtick run instead.
  const safeCode = String(result.fixed_code || '');
  const longestRun = Math.max(0,
    ...(safeCode.match(/`+/g) || []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  // Header lengths depend on the segment count, which depends on
  // the budget — iterate until the count is stable.
  let count = 1;
  let pieces = [safeCode];
  for (let i = 0; i < 4; i++) {
    const headerRoom = Math.max(status.length + note.length,
      `📄 part ${count}/${count} (${result.language})`.length) +
      (count > 1 ? ` (part ${count}/${count})`.length : 0);
    const budget = SEGMENT_LIMIT - headerRoom - tag.length - fence.length * 2 - 4;
    pieces = chunkCode(safeCode, Math.max(200, budget));
    if (pieces.length === count) break;
    count = pieces.length;
  }
  return pieces.map((piece, i) => {
    const header = i === 0
      ? status + (count > 1 ? ` (part 1/${count})` : '') + note
      : `📄 part ${i + 1}/${count} (${result.language})`;
    const body = piece.endsWith('\n') ? piece.slice(0, -1) : piece;
    return `${header}\n${fence}${tag}\n${body}\n${fence}`;
  });
}

function formatTextResult(result) {
  return buildSegments(result).join(`\n${SEGMENT_SEPARATOR}\n`);
}

module.exports = { createCodeFix, testCode, normalizeLanguage, extractCode,
  formatTextResult, buildSegments, SEGMENT_SEPARATOR, SEGMENT_LIMIT,
  SUPPORTED, MAX_CODE_CHARS };
