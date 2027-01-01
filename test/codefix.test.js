'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createApp } = require('../server');
const { loadConfig } = require('../src/config');
const { createBrain } = require('../src/brain');
const { memoryStore } = require('../src/store');
const { formatTextResult, buildSegments, extractCode, SEGMENT_SEPARATOR } = require('../src/codefix');

async function startApp(t, env = {}, teacher) {
  const config = loadConfig({ BRAIN_FILE: '', ...env });
  config.brain.file = null;
  const app = createApp({ config, store: memoryStore(),
    brain: createBrain({ file: null }), teacher });
  await Promise.all([app.store.init(), app.brain.init()]);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  t.after(() => app.server.close());
  return `http://127.0.0.1:${app.server.address().port}`;
}

const postFix = async (base, body, headers = {}) => {
  const res = await fetch(base + '/api/code/fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

test('code fix: passing JS returns unchanged', async (t) => {
  const base = await startApp(t);
  const code = 'console.log(6 * 7);';
  const r = await postFix(base, { code, language: 'javascript' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.passed, true);
  assert.equal(r.json.changed, false);
  assert.equal(r.json.attempts, 0);
  assert.equal(r.json.fixed_code, code);
  assert.match(r.json.test_output, /42/);
  assert.equal(r.json.error, null);
});

test('code fix: broken JS fixed via teacher and retested', async (t) => {
  const seen = [];
  const teacher = { ask: async (user, prompt, ctx) => {
    seen.push({ user, prompt, ctx });
    return '```js\nconsole.log("hello");\n```';
  }, status: () => ({ enabled: true }) };
  const base = await startApp(t, {}, teacher);
  const r = await postFix(base,
    { code: 'console.log("hello"', language: 'js' });
  assert.equal(r.status, 200);
  assert.equal(r.json.passed, true);
  assert.equal(r.json.changed, true);
  assert.equal(r.json.attempts, 1);
  assert.equal(r.json.fixer, 'mistral-teacher');
  assert.equal(r.json.fixed_code, 'console.log("hello");');
  assert.match(r.json.test_output, /hello/);
  assert.equal(seen[0].ctx.codefix, true);
  assert.match(seen[0].prompt, /SyntaxError|Unexpected/);
});

test('code fix: broken Python fixed via teacher and retested', async (t) => {
  const teacher = { ask: async () => 'print("hello")',
    status: () => ({ enabled: true }) };
  const base = await startApp(t, {}, teacher);
  const r = await postFix(base, { code: 'print("hello"', language: 'python' });
  assert.equal(r.status, 200);
  assert.equal(r.json.passed, true);
  assert.equal(r.json.changed, true);
  assert.equal(r.json.fixed_code, 'print("hello")');
  assert.match(r.json.test_output, /hello/);
});

test('code fix: unfixable returns passed:false, never false success', async (t) => {
  let calls = 0;
  const teacher = { ask: async () => { calls += 1; return `throw new Error("still broken ${calls}");`; },
    status: () => ({ enabled: true }) };
  const base = await startApp(t, {}, teacher);
  const r = await postFix(base,
    { code: 'throw new Error("boom");', language: 'javascript' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.passed, false);
  assert.equal(r.json.attempts, 3);
  assert.match(r.json.error, /still broken 3/);
  assert.match(r.json.note, /Still failing after 3/);
});

test('code fix: no teacher means honest failure, not a fake fix', async (t) => {
  const base = await startApp(t); // teacher off by default
  const code = 'console.log("unterminated"';
  const r = await postFix(base, { code, language: 'javascript' });
  assert.equal(r.status, 200);
  assert.equal(r.json.passed, false);
  assert.equal(r.json.changed, false);
  assert.equal(r.json.attempts, 0);
  assert.equal(r.json.fixed_code, code);
  assert.match(r.json.note, /No fixer available/);
});

test('code fix: validation 400s and auth 401', async (t) => {
  const base = await startApp(t, { AGENT_API_KEY: 'test-agent-key' });
  const auth = { authorization: 'Bearer test-agent-key' };
  assert.equal((await postFix(base,
    { code: 'console.log(1)', language: 'javascript' })).status, 401);
  assert.equal((await postFix(base, { language: 'javascript' }, auth)).status, 400);
  assert.equal((await postFix(base, { code: 'console.log(1)' }, auth)).status, 400);
  const unsupported = await postFix(base,
    { code: 'puts 1', language: 'ruby' }, auth);
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.json.error, /javascript, python/);
  const tooBig = await postFix(base,
    { code: 'x'.repeat(20001), language: 'javascript' }, auth);
  assert.equal(tooBig.status, 400);
  assert.match(tooBig.json.error, /too large/);
});

test('code fix sandbox: env stripped, fs contained, hang timed out', async (t) => {
  process.env.CODEFIX_TEST_SECRET = 'should-not-leak';
  t.after(() => { delete process.env.CODEFIX_TEST_SECRET; });
  const base = await startApp(t, { CODE_FIX_TIMEOUT_MS: '1500' });
  const envProbe = await postFix(base, {
    code: 'console.log(process.env.CODEFIX_TEST_SECRET || "stripped");',
    language: 'javascript' });
  assert.equal(envProbe.json.passed, true);
  assert.match(envProbe.json.test_output, /stripped/);
  assert.doesNotMatch(envProbe.json.test_output, /should-not-leak/);
  const fsProbe = await postFix(base, {
    code: 'console.log(require("fs").readFileSync("/etc/hostname", "utf8"));',
    language: 'javascript' });
  // Permission model blocks the read outside the temp dir.
  assert.equal(fsProbe.json.passed, false);
  assert.match(fsProbe.json.error, /ERR_ACCESS_DENIED|not allowed|denied/i);
  const hang = await postFix(base, {
    code: 'while (true) {}', language: 'javascript' });
  assert.equal(hang.json.passed, false);
  assert.match(hang.json.error, /Timed out/);
  const pyEnv = await postFix(base, {
    code: 'import os; print(os.environ.get("CODEFIX_TEST_SECRET", "stripped"))',
    language: 'python' });
  assert.equal(pyEnv.json.passed, true);
  assert.match(pyEnv.json.test_output, /stripped/);
});

test('code fix BDFD text mode: broken in, fenced fix out', async (t) => {
  const teacher = { ask: async () => 'console.log("fixed");',
    status: () => ({ enabled: true }) };
  const base = await startApp(t, { AGENT_API_KEY: 'test-agent-key' }, teacher);
  const headers = { authorization: 'Bearer test-agent-key',
    'content-type': 'text/plain' };
  const res = await fetch(base + '/api/code/fix?format=text', {
    method: 'POST', headers,
    body: 'javascript\n```js\nconsole.log("fixed"\n```',
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/plain/);
  const text = await res.text();
  assert.match(text, /✅ Fixed and passing after 1 attempt \(javascript\)/);
  assert.match(text, /```js\nconsole\.log\("fixed"\);\n```/);
  assert.ok(text.length < 2000);
  // Passing code, error case, and unauthenticated are all plain text.
  const ok = await (await fetch(base + '/api/code/fix?format=text', {
    method: 'POST', headers, body: 'python\nprint("hi")' })).text();
  assert.match(ok, /✅ Passed as-is/);
  assert.match(ok, /```py\nprint\("hi"\)\n```/);
  const bad = await fetch(base + '/api/code/fix?format=text', {
    method: 'POST', headers, body: 'ruby\nputs 1' });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /❌ Unsupported language "ruby"/);
  const noAuth = await fetch(base + '/api/code/fix?format=text', {
    method: 'POST', headers: { 'content-type': 'text/plain' },
    body: 'javascript\nconsole.log(1)' });
  assert.equal(noAuth.status, 401);
  assert.match(await noAuth.text(), /❌ Unauthorized/);
});

test('code fix segmentation: long code splits, never truncates', async (t) => {
  const code = Array.from({ length: 120 },
    (_, i) => `console.log("line ${i} ${'x'.repeat(30)}");`).join('\n');
  assert.ok(code.length > 4000);
  const result = { language: 'javascript', passed: true, changed: true,
    attempts: 1, fixed_code: code, error: null };
  const segments = buildSegments(result);
  assert.ok(segments.length >= 3, `segments: ${segments.length}`);
  for (const [i, segment] of segments.entries()) {
    assert.ok(segment.length <= 1900, `segment ${i} length ${segment.length}`);
    assert.match(segment, /```js\n[\s\S]*\n```$/);
    assert.match(segment.split('\n')[0],
      new RegExp(`part ${i + 1}/${segments.length}`));
  }
  // Code pieces reassemble to the full fixed code exactly.
  const pieces = segments.map((seg) => seg.match(/```js\n([\s\S]*)\n```$/)[1]);
  assert.equal(pieces.join('\n'), code);
  // Text mode joins segments with the BDFD separator, full code intact.
  const text = formatTextResult(result);
  assert.equal(text.split(`\n${SEGMENT_SEPARATOR}\n`).length, segments.length);
  assert.ok(!/truncated/.test(text));
  // Short code stays a single segment, no part header.
  const short = buildSegments({ ...result, fixed_code: 'console.log(1);',
    changed: false, attempts: 0 });
  assert.equal(short.length, 1);
  assert.doesNotMatch(short[0], /part 1\//);
  // End to end: long passing code via text mode + JSON segments array.
  const base = await startApp(t);
  const res = await fetch(base + '/api/code/fix?format=text', {
    method: 'POST', headers: { 'content-type': 'text/plain' },
    body: `javascript\n${code}` });
  const body = await res.text();
  const sent = body.split(`\n${SEGMENT_SEPARATOR}\n`);
  assert.ok(sent.length >= 3);
  assert.ok(sent.every((seg) => seg.length < 2000));
  const json = await postFix(base, { code, language: 'javascript' });
  assert.equal(json.json.fixed_code, code);
  assert.equal(json.json.segment_count, json.json.segments.length);
  assert.ok(json.json.segment_count >= 3);
});

test('code fix fences: embedded code blocks are not truncated or corrupted', async (t) => {
  // A fence wrapping the whole paste still unwraps.
  assert.equal(extractCode('```js\nconsole.log(1);\n```'), 'console.log(1);');
  // Code merely containing a fenced block passes through intact —
  // matching the embedded fence used to return only its contents.
  const js = 'const s = "```\\nhello\\n```";\nconsole.log(s);';
  assert.equal(extractCode(js), js);
  const bdfd = '$nomention\n$sendMessage[```\nhello\n```]';
  assert.equal(extractCode(bdfd), bdfd);
  // Segments never mutate ``` inside the code (a zero-width space
  // used to be inserted, breaking code copied back into BDFD);
  // a longer fence wraps it instead and pieces reassemble exactly.
  const code = '$addTextDisplay[```$splitText[4]```;main]\n' +
    Array.from({ length: 60 }, (_, i) => `$sendMessage[line ${i} ${'x'.repeat(30)}]`).join('\n');
  const segments = buildSegments({ language: 'bdfd', passed: true,
    changed: false, attempts: 0, fixed_code: code, error: null });
  assert.ok(segments.length >= 2);
  for (const segment of segments) {
    assert.ok(segment.length <= 1900, `segment length ${segment.length}`);
    assert.ok(!segment.includes('\u200b'), 'no zero-width corruption');
    assert.match(segment, /````bdfd\n[\s\S]*\n````$/);
  }
  const pieces = segments.map((seg) => seg.match(/````bdfd\n([\s\S]*)\n````$/)[1]);
  assert.equal(pieces.join('\n'), code);
  // End to end: BDFD posting a code block passes unchanged.
  const base = await startApp(t);
  const r = await postFix(base, { code: bdfd, language: 'bdfd' });
  assert.equal(r.json.passed, true);
  assert.equal(r.json.fixed_code, bdfd);
});

test('code fix bdfd: valid BDScript passes unchanged', async (t) => {
  const base = await startApp(t);
  const code = '$nomention\n$cooldown[30s;Please wait %time%]\n' +
    '$if[$message[1]==hi]\n$sendMessage[Hello $username!]\n' +
    '$else\n$sendMessage[Say hi]\n$endif';
  const r = await postFix(base, { code, language: 'bdfd' });
  assert.equal(r.status, 200);
  assert.equal(r.json.language, 'bdfd');
  assert.equal(r.json.passed, true);
  assert.equal(r.json.changed, false);
  assert.equal(r.json.attempts, 0);
  assert.equal(r.json.fixed_code, code);
  assert.match(r.json.test_output, /static validation only/);
  assert.match(r.json.note, /not executed in Discord/);
  assert.match(r.json.segments[0], /```bdfd\n/);
  // Alias works too.
  const alias = await postFix(base, { code, language: 'bdscript' });
  assert.equal(alias.json.language, 'bdfd');
  assert.equal(alias.json.passed, true);
});

test('code fix bdfd: nested calls and inner semicolons parse clean', async (t) => {
  const base = await startApp(t);
  const code = '$setVar[Money;$sum[$getVar[Money;$authorID];$random[1;11]];$authorID]\n' +
    '$onlyIf[$message[1]<;3000;too big]\n' +
    '$sendMessage[Balance: $getVar[Money;$authorID] \\[ok\\]]';
  const r = await postFix(base, { code, language: 'bdfd' });
  assert.equal(r.json.passed, true, r.json.error || '');
  assert.equal(r.json.changed, false);
});

test('code fix bdfd: bracket and block errors caught', async (t) => {
  const base = await startApp(t); // no teacher: errors reported honestly
  const cases = [
    ['$sendMessage[hello', /Unterminated \$sendMessage\[/],
    ['hello]', /Stray "\]"/],
    ['$if[$message==hi]\n$sendMessage[hi]', /\$if without \$endif/],
    ['$sendMessage[hi]\n$endif', /\$endif without a matching \$if/],
    ['$[hi]', /Empty function name/],
    ['$sendMessage[a;b;c]', /\$sendMessage takes 1-2 argument/],
  ];
  for (const [code, pattern] of cases) {
    const r = await postFix(base, { code, language: 'bdfd' });
    assert.equal(r.json.passed, false, code);
    assert.match(r.json.error, pattern, code);
    assert.match(r.json.note, /No fixer available/);
  }
});

test('code fix bdfd: invented/typo functions flagged, unknown warned', async (t) => {
  const base = await startApp(t);
  const invented = await postFix(base,
    { code: '$alwaysExecute\n$sendMessage[hi]', language: 'bdfd' });
  assert.equal(invented.json.passed, false);
  assert.match(invented.json.error, /\$alwaysExecute is not a BDFD function/);
  assert.match(invented.json.error, /\$alwaysReply/);
  const typo = await postFix(base,
    { code: '$sendMesage[hi]', language: 'bdfd' });
  assert.equal(typo.json.passed, false);
  assert.match(typo.json.error, /did you mean \$sendMessage/);
  // Unknown but not a near-miss: warning only, still passes.
  const unknown = await postFix(base,
    { code: '$frobnicateWidgets[1;2]', language: 'bdfd' });
  assert.equal(unknown.json.passed, true);
  assert.match(unknown.json.warnings.join('\n'), /frobnicateWidgets/);
});

test('code fix bdfd: broken BDScript fixed via teacher and re-validated', async (t) => {
  const seen = [];
  const teacher = { ask: async (user, prompt, ctx) => {
    seen.push({ prompt, ctx });
    return '$nomention\n$if[$message==hi]\n$sendMessage[hi]\n$endif';
  }, status: () => ({ enabled: true }) };
  const base = await startApp(t, {}, teacher);
  const r = await postFix(base, {
    code: '$alwaysExecute\n$if[$message==hi]\n$sendMesage[hi]',
    language: 'bdfd' });
  assert.equal(r.status, 200);
  assert.equal(r.json.passed, true);
  assert.equal(r.json.changed, true);
  assert.equal(r.json.attempts, 1);
  assert.match(r.json.fixed_code, /\$endif/);
  assert.equal(seen[0].ctx.language, 'bdfd');
  assert.match(seen[0].prompt, /BDScript/);
  assert.match(seen[0].prompt, /no \$alwaysExecute|NO \$alwaysExecute/);
  assert.match(seen[0].prompt, /\$alwaysExecute is not a BDFD function/);
});

test('code fix bdfd: unfixable returns passed:false after attempts', async (t) => {
  let calls = 0;
  const teacher = { ask: async () => { calls += 1; return `$sendMessage[still broken ${calls}`; },
    status: () => ({ enabled: true }) };
  const base = await startApp(t, {}, teacher);
  const r = await postFix(base,
    { code: '$sendMessage[broken', language: 'bdfd' });
  assert.equal(r.json.passed, false);
  assert.equal(r.json.attempts, 3);
  assert.match(r.json.error, /Unterminated/);
  assert.match(r.json.note, /Still failing after 3/);
  assert.match(r.json.note, /static validation only/);
});

test('code fix bdfd: unsupported language names all three; text mode segments', async (t) => {
  const base = await startApp(t);
  const unsupported = await postFix(base, { code: 'puts 1', language: 'ruby' });
  assert.equal(unsupported.status, 400);
  assert.match(unsupported.json.error, /javascript, python, bdfd/);
  // Long valid BDScript via format=text: segmented, bdfd fence tag.
  const code = Array.from({ length: 80 },
    (_, i) => `$sendMessage[line ${i} ${'x'.repeat(30)}]`).join('\n');
  const res = await fetch(base + '/api/code/fix?format=text', {
    method: 'POST', headers: { 'content-type': 'text/plain' },
    body: `bdfd\n${code}` });
  assert.equal(res.status, 200);
  const sent = (await res.text()).split(`\n${SEGMENT_SEPARATOR}\n`);
  assert.ok(sent.length >= 2, `segments: ${sent.length}`);
  assert.ok(sent.every((seg) => seg.length < 2000));
  assert.ok(sent.every((seg) => seg.includes('```bdfd\n')));
  const pieces = sent.map((seg) => seg.match(/```bdfd\n([\s\S]*)\n```$/)[1]);
  assert.equal(pieces.join('\n'), code);
});

test('code fix bdfd: Components V2 profile command validates clean', async (t) => {
  const base = await startApp(t);
  const code = [
    '$nomention',
    '$onlyIf[$checkContains[$message[1];create;edit;admin]!=true;]',
    '$deletecommand',
    '$if[$getUserVar[profile1;$mentioned[1;yes]]!=]',
    '$textSplit[$getUserVar[profile1;$mentioned[1;yes]];|]',
    '$addContainer[main;1700fb]',
    '$addSection[pro;main]',
    '$addTextDisplay[**Name:** `$splitText[1]` **Currently:** $getUserStatus[$mentioned[1;yes]];pro]',
    '$addThumbnail[$splitText[9];;;pro]',
    '$addMediaGallery[container_gallery;main]',
    '$addMediaGalleryItem[$splitText[1];1;false;container_gallery]',
    '$addActionRow[profiles;main]',
    '$addButtonCV2[npr-01-$authorID;1-$var[01];primary;false;;profiles]',
    '$else',
    '$addContainer[mainerror;ff0000]',
    '$addTextDisplay[**no profile yet**;mainerror]',
    '$endif',
  ].join('\n');
  const r = await postFix(base, { code, language: 'bdfd' });
  assert.equal(r.json.passed, true, r.json.error);
  assert.equal(r.json.attempts, 0);
  assert.equal(r.json.warnings, undefined);
});

test('code fix: deadline budget stops fix rounds instead of hanging', async () => {
  const { createCodeFix } = require('../src/codefix');
  const seenTimeouts = [];
  const teacher = { ask: async (user, prompt, ctx) => {
    seenTimeouts.push(ctx.timeoutMs);
    await new Promise((r) => setTimeout(r, 800));
    return `$sendMessage[still broken ${seenTimeouts.length}`;
  }, status: () => ({ enabled: true }) };
  const fixer = createCodeFix({}, { teacher });
  const started = Date.now();
  const r = await fixer.fix({ code: '$sendMessage[broken',
    language: 'bdfd', deadlineMs: 3500, source: 'text' });
  assert.equal(r.passed, false);
  assert.equal(r.attempts, 1);
  assert.match(r.note, /time budget/);
  assert.ok(seenTimeouts[0] <= 2500, `teacher timeout ${seenTimeouts[0]}`);
  assert.ok(Date.now() - started < 3500, 'returned inside budget');
  assert.equal(typeof r.duration_ms, 'number');
});

test('code fix: [codefix] logging covers arrival, 401 and result', async (t) => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  t.after(() => { console.log = original; });
  const base = await startApp(t, { AGENT_API_KEY: 'test-key' });
  const headers = { authorization: 'Bearer test-key',
    'content-type': 'text/plain' };
  const ok = await fetch(base + '/api/code/fix?format=text',
    { method: 'POST', headers, body: 'bdfd\n$sendMessage[hi]' });
  assert.equal(ok.status, 200);
  await ok.text();
  const noAuth = await fetch(base + '/api/code/fix?format=text',
    { method: 'POST', headers: { 'content-type': 'text/plain' },
      body: 'bdfd\n$sendMessage[hi]' });
  assert.equal(noAuth.status, 401);
  await noAuth.text();
  console.log = original;
  const log = lines.filter((l) => l.includes('[codefix]')).join('\n');
  assert.match(log, /\[codefix\] arrival format=text auth_header=present/);
  assert.match(log, /\[codefix\] language=bdfd code_chars=16/);
  assert.match(log, /\[codefix\] result language=bdfd passed=true .*segments=1 duration_ms=\d+/);
  assert.match(log, /\[codefix\] rejected 401 auth_header=missing format=text/);
  assert.ok(!log.includes('test-key'), 'key never logged');
});
