# Jax Nova

An AI with **its own brain**. It does not depend on any
pre-existing AI — no Mistral, no OpenAI, no Groq, no API key, no network
calls. Everything runs in this project, offline, for free.

Chat, battle roleplay, UGCW, personas, personality profiles, memory,
training, and a web UI. Node 18+. `node server.js`. The only optional
dependency is the MongoDB driver, used only if you set `MONGODB_URI`.

## The brain (`src/brain.js`)

How it thinks:

1. **Understanding** — intent detection (greetings, questions, teaching,
   feelings, jokes, battle talk…), sentiment, and fact extraction
   ("my name is…", "I live in…", "I like…", "remember that…").
2. **Memory** — facts about you plus conversation history, kept in
   separate chat / battle / UGCW scopes per `user_id`, with recall of
   relevant past turns.
3. **Knowledge** — a built-in knowledge base (wrestling, training,
   everyday facts) plus **everything you train it on**, searched with
   TF-IDF-style retrieval to answer questions.
4. **Generation** — a dialogue manager with a grammar of varied,
   persona-voiced replies, plus an order-2 Markov sentence generator
   trained on its own voice corpus, your documents, and your
   conversations. It learns as it goes.
5. **Skills** — arithmetic, date/time, battle narration driven by the
   damage engine, persona roleplay from saved profiles.

**Honest limit:** this is not a large language model and does not pretend
to be one. It will not match a frontier LLM at open-ended reasoning or
world knowledge it was never taught. What it is: fully yours, fully
offline, instant, free to run forever — and it gets smarter the more you
talk to it and train it. Feed it documents about your world (your
wrestlers, your storylines, your rules) and it becomes *your* AI, not a
rented one.

## Quick start

```bash
node server.js
# open http://localhost:8080 — chat, battle, and a Train box
```

No `.env` needed. Optional settings are in `.env.example`
(`PORT`, `BRAIN_FILE`, `MEMORY_FILE`, `BRAIN_CREATIVITY`, `AGENT_API_KEY`).

## Train it

```bash
# Teach it anything, as text…
curl -X POST localhost:8080/train -H 'content-type: application/json' \
  -d '{"text":"The UGCW championship was first won by Marcus in 2019. The title is defended every Friday night."}'

# …or upload a document (.txt .md .json .csv .html .docx .pdf)
curl -X POST localhost:8080/train -F file=@storylines.docx

curl localhost:8080/brain          # what it knows: stats
curl -X DELETE localhost:8080/brain  # forget learned knowledge (built-in stays)
```

Then just ask: *"who won the UGCW championship?"* — it answers from what
you taught it. It also learns facts you state in chat automatically
(opt out per-message with `learn_personality: false`).

## API

Endpoint shapes match Wrestle-ai, so existing clients (including Jax
Nova's `WRESTLE_AI_URL` bridge) work against this server unchanged.

### Chat

```bash
curl -X POST localhost:8080/wrestling_chat \
  -H 'content-type: application/json' \
  -d '{"user_id":"jj","message":"my name is JJ and I live in Toronto"}'
curl -X POST localhost:8080/wrestling_chat \
  -H 'content-type: application/json' \
  -d '{"user_id":"jj","message":"what is a suplex?"}'
# {"response":"..."}
```

Fields: `user_id`, `message`, optional `system_p` (a "You are X" line
renames the persona), `humanize`, `person_name` (chat as a saved
persona), `learn_personality`, `learn_from_chat`. `/chat` is an alias.

### Languages + translation

Language is auto-detected and core replies (greeting, thanks, goodbye,
creator, "I don't know — want me to look it up?", yes/no) answer in
that language: English, French, Spanish, German, Portuguese, Italian,
Dutch, Japanese, Chinese, Russian, Arabic, Korean. The response
includes a `language` field.

Translate on request: *"translate thank you to French"*,
*"can you translate that into Spanish please?"*,
*"how do you say good night in Japanese?"*. With `DEEPL_API_KEY` set
(free key from deepl.com/pro-api, 500k chars/month; free keys end in
`:fx`) DeepL does fluent translation and full replies in the detected
language; without it, a built-in phrasebook covers common phrases in
the first seven languages. `GET /health` reports
`deepl: {configured, free_api}` so you can verify the key registered
without exposing it.

### Voice (ElevenLabs, same as jax-nova)

Set `ELEVENLABS_API_KEY` (same key as the jax-nova voice assistant)
and the HUD speaks with ElevenLabs instead of the browser voice;
without it, browser speech synthesis is used. Optional:
`ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL` (default
`eleven_turbo_v2_5`), `ELEVENLABS_STT_MODEL` (default `scribe_v2`).
Endpoints match jax-nova: `POST /api/tts` `{text, voiceId}` → MP3,
`GET /api/tts/voices`, `POST /api/stt` (raw audio body) → `{text}`.
All three sit behind `AGENT_API_KEY` like the rest of the API.
`GET /health` reports `elevenlabs: true/false`. The settings voice
picker lists ElevenLabs voices above browser voices and the choice
sticks; on Safari/iPhone (no SpeechRecognition) the mic button
records a 6-second clip and transcribes it via Scribe instead.

### Battle

```bash
curl -X POST localhost:8080/wrestling_bot \
  -H 'content-type: application/json' \
  -d '{"user_id":"jj","message":"I slam you and stomp your ribs","in_battle":true,
       "height":72,"weight":210,
       "stats":{"health":100,"stamina":100,"head":0,"ribs":0,"arms":0,"legs":0}}'
# {"response":"... your turn.","updated_stats":{...},"meta":{"target":"ribs","repeated_count":1}}
```

Damage engine: health/stamina/body-part damage, height & weight scaling,
repeated-targeting bonus, ring positioning with move validation
(`positioning: {user, opponent}` — standing, grounded, kneeling, corner,
ropes, apron, top-rope). Send `updated_stats`, `meta.target`,
`meta.repeated_count` back next turn.

### UGCW

```bash
curl -X POST localhost:8080/ugcw_rp \
  -H 'content-type: application/json' \
  -d '{"user_id":"jj","message":"I suplex you hard","in_battle":true,
       "self":{"health":100,"stamina":100,"trapped":false},
       "opponent":{"health":100,"stamina":100,"trapped":false}}'
# {"response":"...","meta":{"self":{...},"opponent":{...},"damage":{...}}}
```

Both fighters tracked: your move damages the AI fighter, its counter
damages yours.

### Personality profiles

```bash
curl -X POST localhost:8080/personality_profile \
  -H 'content-type: application/json' \
  -d '{"user_id":"jj","person_name":"Marcus","document":"Marcus is a cocky heavyweight..."}'
curl "localhost:8080/personality_profiles?user_id=jj"
curl -X POST localhost:8080/wrestling_chat \
  -H 'content-type: application/json' \
  -d '{"user_id":"jj","message":"when did you win your first title?","person_name":"Marcus"}'
```

Profile extraction (traits, likes/dislikes, catchphrases, memories) is
done locally by the brain. Also: `GET|PATCH|DELETE /personality_profile`,
`PATCH|DELETE /personality_profile/memory`,
`POST /personality_profile/restore`, `GET|DELETE /wrestling_chat/personality`.

### Chat-completions shape

```bash
curl -X POST localhost:8080/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"what is a bearhug?"}],"stream":false}'
curl localhost:8080/v1/models   # jax-nova-1
```

Same request/response shape as the big APIs — served by this brain,
streaming included.

### Memory admin

```bash
curl "localhost:8080/memory?user_id=jj"
curl -X DELETE "localhost:8080/memory?user_id=jj"
curl localhost:8080/health   # brain stats, external_ai: false
```

## Deploy

Anywhere Node runs. A `Dockerfile` is included. Point Jax Nova at it with
`WRESTLE_AI_URL=https://your-service.up.railway.app`.

### Railway + MongoDB (recommended)

Yes — it connects to MongoDB, and that is the best way to host it on
Railway, because memory and learned knowledge then survive redeploys
with no volume needed:

1. In your Railway project, **New → Database → MongoDB**.
2. In the AI service, add a variable referencing it:
   `MONGODB_URI=${{MongoDB.MONGO_URL}}`
   (If the database service is named something else, use that name.
   A plain `MONGO_URL` variable is also picked up automatically.)
3. Deploy. Start command `node server.js` — Railway runs `npm install`
   first, which installs the MongoDB driver.
4. Check `/health`: it should report `"memory_backend": "mongodb"` and
   `"storage": "mongodb"`.

What goes where: per-user memory, personas and profiles in the
`memory_r_<user>_chats/_facts` collections (Wrestle-ai paths, one
document per user), and the brain's learned knowledge in
`brain_state` — same database for both. The database name resolves
the Wrestle-ai way: `MONGO_DB_NAME` wins, then the database in the
connection URL, otherwise `wrestling_bot`. Memory or learned
knowledge saved in the old `jax_nova` database merges into the
resolved one on first read, even if newer chats already exist
there; the old copy is kept as a backup.

### Pull from your existing database

Jax Nova can also read an existing MongoDB — e.g. your Male Cyber
Fighters database — and answer from real site data. Read-only; it never
writes there. Set on the AI service:

```
KNOWLEDGE_MONGODB_URI=${{MongoDB.MONGO_URL}}
# KNOWLEDGE_MONGODB_DB=cyberfights   (optional)
```

`KNOWLEDGE_MONGODB_DB` is optional: if the pull finds nothing where it
was pointed (e.g. no database name anywhere defaults to
`wrestling_bot`), it searches the same cluster for the database that
actually holds the MCF collections and uses that — check `/health`
(`knowledge.database`, `knowledge.discovered`, `knowledge.entries`) to
see where it landed. Set the variable only to pin a specific database.
(If MCF lives in a different Railway project, paste that MongoDB's
public connection string instead.)

By default it pulls `users`, `federations`, `federationtournaments`,
`forums`, `forumreplies`, `rooms`, `challenges`, and `matchrecords`
(500 docs each, refreshed every 5 minutes). Sessions, password resets,
IP logs, push subscriptions, and reports are never pulled, and
sensitive fields — password hashes, emails, tokens, keys — are
hard-excluded before anything reaches the brain. Override with
`KNOWLEDGE_COLLECTIONS=users,federations`, `KNOWLEDGE_MAX_DOCS`, and
`KNOWLEDGE_REFRESH_MS`. Check `GET /sources` for per-collection counts,
or `POST /sources/refresh` to pull again immediately. Then ask it
"who is Shadow?" and it answers from the database.

Without `MONGODB_URI` it uses local JSON files instead — fine locally,
but on Railway attach a **volume at `/app/data`** or it forgets on
redeploy. Mongo is only storage; the brain itself is still fully
built-in and offline.

**Security note:** with no `AGENT_API_KEY` the API is open, like
Wrestle-ai — anyone who knows the URL can chat into a `user_id`'s memory
and train the brain. Set `AGENT_API_KEY` for anything public — the web UI asks for it once
per browser session (kept in `sessionStorage`, never baked into the page)
and sends it as a Bearer token on every API call.

## Layout

```
server.js            HTTP server + all routes
src/brain.js         THE AI: understanding, knowledge, generation, learning
src/corpus.js        built-in knowledge + voice seed lines
src/engine.js        damage engine, positioning, humanizer, recall
src/store.js         per-user memory (JSON file or MongoDB)
src/mongo.js         optional MongoDB connection (storage only)
src/sources.js       read-only pull from an existing database (MCF etc.)
src/personality.js   local profile extraction + persona memories
src/documents.js     .txt/.md/.json/.csv/.html/.docx/.pdf extraction, multipart
src/config.js        env config
public/              hologram chat UI + train box, personality builder
test/                node --test — no network, no tokens, no mock needed
data/                brain.json (learned) + memory.json (per-user), created at runtime
```

## Tests

```bash
npm test
```

22 tests: knowledge answers, math, learning + recall, training + reset,
battle damage, UGCW both fighters, profile lifecycle, streaming, auth,
memory admin, MongoDB storage round-trip, existing-database knowledge pull.

## Optional Qwen engine

Off by default. Set `QWEN_ENABLED=true` and Jax Nova downloads
`Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf` (~5.6 GB, Apache-2.0) from
Hugging Face on first boot and runs it locally via node-llama-cpp as an
optional engine for open-ended chat. The own brain still owns memory,
database knowledge, personas, battles, and learning — it grounds Qwen
with retrieved facts and answers whenever Qwen is off, downloading, or
fails (`engine` in the chat response says who answered). Needs roughly
7-8 GB RAM; put `QWEN_MODEL_PATH` on a Railway volume so the model
survives redeploys. Or set `QWEN_SERVER_URL` to an existing
llama-server/Ollama endpoint and nothing downloads. Adult NSFW chat is
allowed in both engines (18+ platform); minors are a hard line.

## Own image generator

`POST /generate_image {prompt}` (or `GET /image?prompt=...`) renders a
PNG with Jax Nova's own procedural renderer — no diffusion model, no
API, nothing pre-existing. Scenes: arena, cave, city, sunset, forest,
space, gym; prompt words set pose (flexing), crown, belt, beard, hairy
chest, trunks colour, skin/hair. Same prompt + seed = same image.
Honest limit: dramatic illustrated scenes with real lighting, grain and
rim light — not photographic diffusion detail. That is the price of
depending on nobody; it runs free and instant.

- **NSFW**: allowed (18+ platform) — `nsfw: true` or nude/erotic prompt
  words render the adult figure nude. Minors are a hard refusal.
- **Image referencing**: send `reference_image` (base64 PNG) or
  `reference_pixels` (the web UI does this from an upload) and the
  render adopts the reference's palette and lighting mood.
- **Character referencing**: `POST /character {user_id, name,
  description, reference_image?}` saves a character's traits, palette
  and fixed proportions; then `POST /generate_image {user_id,
  character: name, prompt}` renders the same man in any scene.
  `GET /characters?user_id=...` lists them.

### Optional photo model (FLUX, self-hosted)

Photographic generation needs trained weights — there is no way around
that — but they can run entirely on your own server with no API and no
outside service. Set `PHOTO_ENABLED=true` and Jax Nova uses
FLUX.1-schnell Q4 (Apache-2.0) through stable-diffusion.cpp, either via
`PHOTO_SERVER_URL` (an sd-server/Automatic1111-compatible endpoint) or a
local `sd-cli` binary with model files downloaded on first boot
(~9.8 GB to `PHOTO_MODEL_DIR`; use a volume). `Dockerfile.photo` builds
sd-cli in. NSFW, image referencing (img2img at
`PHOTO_REFERENCE_STRENGTH`) and character referencing (traits + fixed
seed in the prompt) all carry over; minors remain a hard refusal. The
own renderer answers whenever the photo engine is off or fails, and the
response `engine` field says which produced the image. CPU generation
takes minutes per image and wants ~12+ GB RAM; a GPU host is far
happier. On Railway, expect to pay for that RAM.

## Internet research with verification

`POST /research {query}` — or say "search for…", "research…", "look up…"
in chat — searches Google via RapidAPI (when RAPIDAPI_KEY is set), DuckDuckGo, Bing and Wikipedia, fetches the
top pages, and cross-checks candidate facts across independent domains:
a claim is verified only when at least two different sites agree on its
key terms and numbers. Only verified results are saved into the brain
(as learned knowledge with sources and confidence), so Jax Nova answers
them offline afterwards. Unverified findings are reported as such and
never saved as fact. With `RESEARCH_AUTO=true` (default) he also
researches questions his brain cannot answer. `RESEARCH_ENABLED=false`
turns the whole thing off and he is fully offline again.

`POST /train/internet {query, pages}` — the HUD's "Train from Google"
field — is bulk internet training instead: Google finds the top pages
(keyless search covers a missing/rejected Google key), he reads them
and trains on the on-topic prose only, boilerplate filtered out,
capped per page and as a generic bulk source so it can never fill
the learned-knowledge cap and lock out MCF/research saves. Tagged
`internet:google`; forget it from the HUD dataset list ("Google
internet training") or `POST /brain/forget_source`.

## Default personality (system prompt)

Yes: save a system prompt once and every chat uses it. Per user:
`POST /default_personality {user_id, system_prompt}` (web UI has a box
for it), `GET`/`DELETE` the same route. Or set `DEFAULT_SYSTEM_PROMPT`
in the environment for everyone. Precedence: a per-message `system_p`
wins, then the saved per-user default, then the env default; saved
personas are unaffected. The full prompt goes to Qwen when it answers;
the own brain applies the name ("You are Shadow…"), brief/short-answer
cues, and `Always say "…"` catchphrases.

Jax Nova's built-in default personality (set 2026-12-15) lives in
`src/default-personality.js`: first person only, no stage directions or
asterisks, warm/confident/cheeky with clear boundaries, replies capped
at 250 tokens, creator Jeremy aka shadowsnemesis. The chat layer
enforces the no-asterisks and token-cap rules on his own brain's
replies; Qwen receives the prompt verbatim.

## Human layer

`src/human.js` makes replies sound like a person, applied to both
engines (research answers stay clean): energy matching (short casual
message -> short casual lowercase reply, excitement matched),
humanizer v2 (contractions, mood-flavoured discourse markers, stock
openers banned, never opens two replies the same way), conversation
callbacks and follow-up questions referencing earlier topics, a
persistent per-user mood that shifts with how he's treated (returned
as `mood` in chat responses), fixed opinions he defends consistently
(music, food, wrestling, movies, coffee, games, mornings, weather),
and imperfection — clarifying questions when a message has no thread,
occasional hedges/self-corrections.

## Failsafe

If anything errors — a chat turn, any endpoint, startup, or stray
background work — Jax Nova responds with what the error is, where it
happened (file, line, function, and the request being handled), and
recommended fixes matched to the error type (Mongo connection, port
in use, missing dependency, disk full, timeouts, network, auth, Qwen,
FLUX, out of memory, bad JSON). Chat clients get it in the normal
`response` field so it shows in the conversation; structured
`error`/`code`/`where`/`fixes` fields ride along. Secrets in error
messages (connection-string passwords, API keys, bearer tokens) are
redacted before reporting. Background errors are logged with the same
report instead of crashing the process.

## Ambient mode

`POST /ambient` for channel bots (Discord etc.): send every message as
`{user_id, channel_id, message, is_bot, is_dm, mentions_jax, replies_to_jax}`.
Discord @mentions arrive as raw `<@id>` tokens, not the name — pass
`bot_id` (BDFD: `&bot_id=$botID` on the text-mode URL, or set
`JAX_BOT_ID`) so an @Jax counts as addressed directly; mentions of
other people are stripped before scoring. String flags from query
strings (`mentions_jax=false`) are parsed as booleans, not truthy text.
Text mode answers empty (silent) for image/sticker-only posts with no
message text, and trims replies under Discord's 2000-char limit.
Returns `{respond, reason, learned, response}`. Jax replies only when
addressed directly, referenced by name, or holding relevant knowledge;
wrestling-topic chime-ins are limited by cooldown/hourly cap
(`AMBIENT_SENSITIVITY`, `AMBIENT_COOLDOWN_MS`, `AMBIENT_HOURLY_CAP`).
Facts from silent messages are still learned per author.

## Mistral teacher mode

Set `TEACHER_ENABLED=true` and `MISTRAL_API_KEY` (the same key
Wrestle-ai uses) — wrestle_chat is merged in, so he calls Mistral
directly with the same prompt, memory recall and sampling, skipping
the Wrestle-ai hop for faster replies. `WRESTLE_AI_URL` remains as
fallback when no key is set. Ambient replies then come from Mistral while every
message+reply pair trains the own brain under source
`mistral-teacher` — the prompt is kept for retrieval only (never spoken
back, never trains his voice), so taught answers stay findable by the
question that prompted them once the teacher is off. Forget it anytime
via `/brain/forget_source` or the
HUD). Silent messages never reach the teacher. If the teacher is off,
unreachable, or slow, the own brain answers. `/health` reports
`teacher.enabled`.


## Autonomous work

Jax can work on his own between conversations. Every
`AUTONOMY_INTERVAL_MS` (default 6 hours, max `AUTONOMY_DAILY_CAP`
cycles/day, default 4) he researches the next topic from his list
(Google-first internet training into his own brain) and continues
the first active project by one step. Drafting uses the Mistral
teacher while it is on; otherwise he researches the step and trains
on it. Nothing posts publicly by itself: results land in the HUD
Autonomous work panel and the server log, and optionally in Discord
if `DISCORD_WEBHOOK_URL` is set. Add topics/projects in the HUD or
via `POST /autonomy/topic`, `POST /autonomy/project`,
`GET /autonomy`, `GET /autonomy/projects`, `POST /autonomy/run`
(run one cycle now), `POST /autonomy/project/status`
(active/paused/done). `AUTONOMY_ENABLED=false` turns the schedule
off. Seed topics with `AUTONOMY_TOPICS=topic one,topic two`.


## Tool agent (level 1)

Give Jax a goal and he works it step by step with tools: web
research and workspace file list/read run freely; file writes and
running Node scripts pause for your approval in the HUD Tool agent
panel. Files live in `AGENT_WORKSPACE` (default
`./data/agent-workspace`, put it on a Railway volume to persist);
scripts run there with a timeout and a stripped environment, no
shell and no secrets. Planning uses the Mistral teacher while it is
on; without it he researches the goal and says so. Jobs cap at
`AGENT_MAX_STEPS` (default 8) and persist in Mongo.
Endpoints: `POST /agent/goal`, `POST /agent/advance`,
`POST /agent/decide` {id, approve}, `GET /agent`, `GET /agent/jobs`.

## Code test & fix

`POST /api/code/fix` — send code and a language, he tests it for
real, fixes it when it fails, retests, and returns the fixed code.
Requires the `Authorization: Bearer <AGENT_API_KEY>` header like
every API route. Supported languages: `javascript` (aliases `js`,
`node`), `python` (alias `py`) and `bdfd` (alias `bdscript` —
BDScript code he tests and fixes, see below) — anything else is a
400 naming the supported ones. Code cap 20,000 chars.

```json
POST /api/code/fix
{"code": "console.log(\"hello\"", "language": "javascript"}

200 {
  "ok": true, "language": "javascript",
  "fixed_code": "console.log(\"hello\");",
  "changed": true, "attempts": 1, "passed": true,
  "test_output": "hello", "error": null, "fixer": "mistral-teacher"
}
```

`attempts` counts fix attempts (0 = passed as submitted). `ok`
mirrors `passed`; an unfixable snippet still returns 200 with
`passed: false`, the last code tried, the exact test error and a
`note` — never a fake success.

How testing works: syntax check first (`node --check` /
`python3 -m py_compile`), then a sandboxed run in a temp dir with
a stripped environment (no API keys), empty stdin, output capped,
hard timeout (`CODE_FIX_TIMEOUT_MS`, default 5000). JavaScript
also runs under Node's permission model when available (file reads
limited to the temp dir, no child processes); Python has no
equivalent flag, so it relies on env stripping + timeout. Because
submitted code really executes, keep `AGENT_API_KEY` set; set
`CODE_FIX_ADMIN_ONLY=true` to additionally require the
`x-admin-password` header (the HUD already sends it; BDFD would
need that header added too).

Fixing uses the Mistral teacher while it is on (same temporary
bridge as the planner): code + language + exact test error go in,
corrected code comes back, retest decides — up to
`CODE_FIX_MAX_ATTEMPTS` (default 3). With the teacher off or
unreachable there is no pretend fix: you get the code back with
`passed: false` and the real error (markdown fences around the
code are still unwrapped, that's deterministic). HUD: JAX BRAIN →
Code test & fix. The Docker image installs `python3` so Python
testing works on Railway too.

BDFD/BDScript as a language: `{"code": "$sendMessage[hi",
"language": "bdfd"}`. There is no BDScript runtime to execute
against, so testing is static validation (`src/bdfd.js`): bracket
balance and nesting (escapes honoured), `$if`/`$endif` (and
`$try`/`$endtry`, `$async`/`$endasync`) pairing, function names
against a known-functions list compiled from the BDFD wiki, and
argument counts for common functions. A near-miss typo
(`$sendMesage`) or invented name (`$alwaysExecute` — the
every-message trigger is `$alwaysReply`) is an error with a
"did you mean" suggestion; a wholly unknown name is only a
warning (returned in `warnings`), so valid newer/premium
functions are not false-failed. `$authorOfMessage` (errors on
non-replies) and `$suppressErrors` also warn. Fixing runs the
same teacher loop with BDScript-specific rules, and the corrected
code must pass re-validation. Honesty note: BDFD `passed: true`
means statically valid per the checker, NOT executed in Discord —
runtime errors (permissions, missing variables, API failures)
cannot be caught here; every bdfd response says so in
`test_output`/`note`.

### From BDFD (Discord)

`POST /api/code/fix?format=text` takes a plain-text body — first
line is the language, the rest is the code (fenced or not) — and
replies in plain text ready to post: a status line plus the fixed
code in a fenced block. Fixed code bigger than one Discord post is
never truncated — it is segmented into multiple complete messages
(each under the 2000-char limit including its fence and a
`part i/N` header, split on line boundaries where possible),
joined in the response by a `@@@JAX-SEGMENT@@@` separator line
the BDScript splits on, sending one Discord message per segment.
The JSON response likewise carries `segments` + `segment_count`
alongside the full unsegmented `fixed_code`. Errors are plain
text too. New BDFD command, trigger `!fixcode`, code (BDScript
has no loop, so segment sends are unrolled — 12 segments covers
the full 20,000-char input cap):

```
$nomention
$httpAddHeader[Authorization;Bearer <AGENT_API_KEY>]
$httpAddHeader[Content-Type;text/plain]
$try
$httpPost[https://jax-nova-brain-production.up.railway.app/api/code/fix?format=text;$message]
$if[$httpResult==]
$sendMessage[❌ No reply from Jax (HTTP $httpStatus). Check the agent key in this command matches Railway, then try again.]
$else
$textSplit[$httpResult;
@@@JAX-SEGMENT@@@
]
$sendMessage[$splitText[1]]
$if[$getTextSplitLength>1]
$sendMessage[$splitText[2]]
$endif
$if[$getTextSplitLength>2]
$sendMessage[$splitText[3]]
$endif
$if[$getTextSplitLength>3]
$sendMessage[$splitText[4]]
$endif
$if[$getTextSplitLength>4]
$sendMessage[$splitText[5]]
$endif
$if[$getTextSplitLength>5]
$sendMessage[$splitText[6]]
$endif
$if[$getTextSplitLength>6]
$sendMessage[$splitText[7]]
$endif
$if[$getTextSplitLength>7]
$sendMessage[$splitText[8]]
$endif
$if[$getTextSplitLength>8]
$sendMessage[$splitText[9]]
$endif
$if[$getTextSplitLength>9]
$sendMessage[$splitText[10]]
$endif
$if[$getTextSplitLength>10]
$sendMessage[$splitText[11]]
$endif
$if[$getTextSplitLength>11]
$sendMessage[$splitText[12]]
$endif
$if[$getTextSplitLength>12]
$sendMessage[⚠️ More segments than this command sends — grab the full code from the HUD/API.]
$endif
$endif
$catch
$sendMessage[❌ Jax request failed: $error[message] (HTTP $httpStatus)]
$endtry
```

Then in Discord:

    !fixcode javascript
    ```js
    console.log("hello"
    ```

`$message` is everything after the trigger, so it arrives as
`javascript` + newline + the code block, exactly the format the
endpoint wants. Notes: anyone who can run `!fixcode` can get code
executed in the sandbox — restrict the command/channel in BDFD if
that matters. No `$suppressErrors` — if something breaks you want
to see the error, not silence; the snippet wraps the call in
`$try`/`$catch` and checks for an empty `$httpResult`, reporting
`$httpStatus` instead of dying silently (all three functions are
wiki-documented; the exact `$httpStatus` value on a timeout is
unverified until a live failure shows it).

Timeouts and size — the two ways `!fixcode` used to go silent:
BDFD's `$httpPost` times out at 35s (wiki changelog), while three
teacher fix rounds could take far longer, so text-mode requests
now run under a hard server-side budget (`CODE_FIX_TEXT_BUDGET_MS`,
default 25000): fix rounds stop inside the budget and the code
returns with its real test/validator error instead of hanging.
And Discord caps one message at 2000 characters (4000 with
Nitro) — a longer command pasted after `!fixcode` arrives
truncated, fails validation as unterminated/unclosed, and cannot
be fixed whole; send big commands in pieces or use the HUD.
Every request logs `[codefix]` lines (arrival, auth result,
language, code length, result, segments, duration — never the
key or the code) so Railway logs show whether BDFD sent it.
