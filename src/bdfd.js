'use strict';
/**
 * BDScript (BDFD) static validator — JJ's clarification: BDFD is a
 * LANGUAGE the code-fix endpoint tests and fixes, not just a caller.
 *
 * There is no BDScript runtime here, so "testing" is static
 * validation: parse $function[arg;arg] calls (nesting + escapes),
 * check bracket balance, $if/$endif-style block pairing, function
 * names against a known-functions list, and argument counts for
 * common functions with well-known signatures. A "pass" means
 * statically valid per this checker — it does NOT prove the command
 * runs in Discord (permissions, missing variables, API failures are
 * runtime errors this cannot see).
 *
 * Function list: compiled from the BDFD wiki
 * (wiki.botdesignerdiscord.com — function pages, guides and
 * changelog, checked 2026-12-31) plus functions already used in
 * this repo's README/snippets. It is a solid common-functions list,
 * not the full 400+ catalog, so unknown names are handled by
 * policy, not blanket failure:
 *   - near-miss of a known name (edit distance <= 2) = ERROR with
 *     a "did you mean $x" suggestion — a typo'd function name is
 *     the classic BDFD bug and BDFD just errors on it;
 *   - known invented names ($alwaysExecute) = ERROR with the
 *     correction ($alwaysReply is the every-message trigger);
 *   - any other unknown name = WARNING only, code still passes,
 *     so valid obscure/newer functions are not false-failed.
 * Argument counts are only checked where the signature is
 * well-known, and ranges are generous where BDScript quirks (e.g.
 * "<;=" splitting a condition) inflate the raw semicolon count.
 */

/* Canonical names (lookup is case-insensitive — $nomention and
   $noMention are the same function in BDFD). */
const KNOWN_FUNCTIONS = [
  // flow / guards / general
  'alwaysReply', 'nomention', 'suppressErrors', 'embedSuppressErrors',
  'deletecommand', 'deleteIn', 'editIn', 'reply', 'sendMessage',
  'channelSendMessage', 'sendEmbedMessage', 'dm', 'ephemeral', 'defer',
  'stop', 'return', 'eval', 'async', 'endasync', 'try', 'catch',
  'endtry', 'error', 'if', 'elseif', 'else', 'endif', 'onlyIf',
  'onlyIfMessageContains', 'onlyAdmin', 'onlyPerms', 'onlyBotPerms',
  'onlyBotChannelPerms', 'onlyForRoles', 'onlyForRoleIDs',
  'onlyForChannels', 'onlyForServers', 'onlyForGuilds',
  'onlyForCategories', 'onlyForUsers', 'onlyForDMs', 'cooldown',
  'serverCooldown', 'globalCooldown', 'getCooldown', 'enabled',
  'ignoreTriggerCase', 'allowMentions', 'allowUserMentions',
  'allowRoleMentions', 'trimContent', 'disableInnerSpaceRemoval',
  'and', 'or', 'checkCondition', 'isNumber', 'scope', 'skipActions',
  // user / author / message context
  'authorID', 'author', 'username', 'userTag', 'discriminator',
  'avatar', 'userAvatar', 'userServerAvatar', 'userBanner',
  'nickname', 'mentioned', 'mentionedChannels', 'mentionedRoles',
  'findUser', 'creationDate', 'userJoinedDiscord', 'isBot',
  'isTimedOut', 'getCustomStatus', 'hypesquad', 'userPerms',
  'checkUserPerms', 'hasRole', 'userRoles', 'authorOfMessage',
  'repliedMessageID', 'messageID', 'message', 'noMentionMessage',
  'editMessage', 'deleteMessage', 'pinMessage', 'unpinMessage',
  'addReactions', 'publishMessage', 'getEmbedData', 'isUserDMEnabled',
  // server / channel
  'serverName', 'serverID', 'serverIcon', 'serverOwner',
  'serverDescription', 'memberCount', 'channelID', 'channelName',
  'channelType', 'channelNames', 'categoryID', 'categoryChannels',
  'categoryCount', 'parentID', 'guildExists', 'serverChannelExists',
  'randomGuildID', 'randomChannelID', 'randomRoleID',
  'randomCategoryID', 'serverNames', 'serverEmojis', 'boostCount',
  'channelPosition', 'useChannel', 'dmChannelID', 'botOwnerID',
  'findChannel', 'channelIDFromName', 'createChannel',
  'deleteChannel', 'deleteChannels', 'deleteChannelsByName',
  'editChannelPerms', 'modifyChannelPerms',
  // roles
  'roleID', 'roleName', 'findRole', 'createRole', 'deleteRole',
  'giveRole', 'takeRole', 'roleGrant', 'changeNickname',
  'changeUsername', 'changeUsernameWithID',
  // variables
  'setVar', 'getVar', 'setUserVar', 'getUserVar', 'setServerVar',
  'getServerVar', 'setChannelVar', 'getChannelVar', 'resetVar',
  'resetUserVar', 'resetServerVar', 'resetChannelVar', 'var',
  'varExists', 'variablesCount', 'userLeaderboard', 'listVar',
  // math / random
  'sum', 'sub', 'multi', 'divide', 'modulo', 'calculate', 'round',
  'random', 'randomInt', 'randomText', 'randomWeighted',
  'numberSeparator', 'enableDecimals',
  // text
  'replaceText', 'toLowercase', 'toUppercase', 'toTitleCase',
  'trimSpace', 'charCount', 'cropText', 'textSplit', 'splitText',
  'getTextSplitLength', 'getTextSplitIndex', 'editSplitText',
  'startsWith', 'endsWith', 'reverseText', 'progressBar',
  'escapeCode', 'unescape', 'url', 'checkContains', 'sort',
  // http / json
  'httpGet', 'httpPost', 'httpAddHeader', 'httpResult', 'httpStatus',
  'httpGetHeader', 'json', 'jsonParse', 'jsonStringify',
  'jsonPretty', 'jsonClear', 'jsonExists', 'jsonSet',
  'jsonSetString', 'jsonArray', 'jsonArrayAppend', 'jsonArrayCount',
  'jsonArrayIndex', 'jsonUnset',
  // embed
  'title', 'description', 'color', 'footer', 'thumbnail', 'image',
  'addField', 'addTimestamp',
  // moderation
  'ban', 'banID', 'unban', 'unbanID', 'kick', 'mute', 'unmute',
  'timeout', 'untimeout', 'clear', 'isBanned', 'getBanReason',
  // components / interactions / slash
  'newButton', 'addButton', 'editButton', 'newSelectMenu',
  'addSelectMenuOption', 'editSelectMenu', 'editSelectMenuOption',
  'onInteraction', 'customID', 'newModal', 'addTextInput', 'input',
  // Components V2 (wiki-checked 2026-12-31; JJ's profile command
  // uses these — they must not warn/error as unknown)
  'addContainer', 'addSection', 'addTextDisplay', 'addThumbnail',
  'addMediaGallery', 'addMediaGalleryItem', 'addActionRow',
  'addButtonCV2', 'addSeparator', 'addFile', 'addAttachment',
  'containerSuppressErrors', 'responseMode', 'editComponents',
  'sendWebhookComponents', 'addStringSelect',
  'addStringSelectOption', 'addMentionableSelect', 'getUserStatus',
  'linkButton', 'addFile', 'sendComponents', 'deleteFollowUp',
  'onAutoComplete', 'autoCompleteOptionName', 'autoCompleteOptionValue',
  'appendOptionSuggestion', 'slashID', 'registerGuildCommands',
  'unregisterGuildCommands',
  // tickets / threads / forum
  'newTicket', 'isTicket', 'startThread', 'editThread',
  'threadAddMember', 'threadRemoveMember', 'startForumPost',
  'setPostTags',
  // webhooks
  'webhookCreate', 'webhookSend', 'webhookDelete', 'webhookTitle',
  'webhookDescription', 'webhookFooter', 'webhookContent',
  'webhookUsername', 'webhookAvatarURL', 'webhookColor',
  // time / bot info / misc
  'date', 'time', 'getTimestamp', 'executionTime',
  'hostingExpireTime', 'premiumExpireTime', 'ping', 'await',
  'awaitFunc', 'scriptLanguage', 'botCommands', 'botNode', 'shardID',
  'customImage', 'sendNotification', 'ai', 'aiAgent', 'aiWithCtx',
  'aiQuota',
];
const KNOWN = new Map(KNOWN_FUNCTIONS.map((n) => [n.toLowerCase(), n]));

/* Invented names JJ (and models) actually produce, with the real
   correction. $alwaysExecute does not exist — $alwaysReply is the
   every-message trigger. */
const INVENTED = new Map([
  ['alwaysexecute', 'alwaysReply'],
  ['alwaysreplyexecute', 'alwaysReply'],
  ['onmessage', 'alwaysReply'],
]);

/* Argument-count ranges [min, max] for common functions with
   well-known signatures (wiki-checked). Generous max where a
   condition containing "<;=" or ";" inflates the raw count. */
const ARG_SPECS = {
  sendmessage: [1, 2], channelsendmessage: [2, 3],
  sendembedmessage: [1, 3], httppost: [1, 2], httpget: [1, 1],
  httpaddheader: [2, 2], httpresult: [0, 1], httpgetheader: [1, 1],
  onlyif: [1, 4], if: [1, 3], elseif: [1, 3],
  cooldown: [1, 2], servercooldown: [1, 2], globalcooldown: [1, 2],
  getcooldown: [0, 1], setvar: [2, 3], getvar: [1, 2],
  setuservar: [2, 4], getuservar: [1, 3], setservervar: [2, 3],
  getservervar: [1, 2], setchannelvar: [2, 3], getchannelvar: [1, 2],
  var: [1, 2], random: [2, 2], randomint: [2, 2],
  randomtext: [1, Infinity], replacetext: [3, 4],
  textsplit: [2, 2], splittext: [1, 1], gettextsplitsindex: [1, 1],
  gettextsplitindex: [1, 1], sum: [2, Infinity], sub: [2, Infinity],
  multi: [2, Infinity], divide: [2, Infinity], calculate: [1, 1],
  message: [0, 1], mentioned: [1, 2], title: [1, 1],
  description: [1, 1], color: [1, 1], footer: [1, 2],
  thumbnail: [1, 1], image: [1, 1], addfield: [2, 4],
  onlyadmin: [0, 1], onlyperms: [1, Infinity],
  onlybotperms: [1, Infinity], onlyforroles: [1, Infinity],
  onlyforchannels: [1, Infinity], onlyforservers: [1, Infinity],
  ban: [1, 3], banid: [1, 3], unban: [1, 2], unbanid: [1, 2],
  kick: [1, 2], timeout: [2, 3], untimeout: [1, 2],
  giverole: [2, 2], takerole: [2, 2], deletein: [1, 2],
  editin: [2, 2], suppresserrors: [0, 1], embedsuppresserrors: [0, 1], tolowercase: [1, 1],
  touppercase: [1, 1], trimspace: [1, 1], charcount: [1, 1],
  croptext: [2, 3], startswith: [2, Infinity], endswith: [2, Infinity],
  dm: [1, Infinity], reply: [0, 2], eval: [1, 1], error: [0, 1],
  userleaderboard: [1, 4], variablescount: [0, 1],
  // Components V2 signatures (wiki; generous where vacantable
  // middle args like $addThumbnail[url;;;section] inflate counts)
  addcontainer: [1, 3], addsection: [1, 2], addtextdisplay: [1, 2],
  addthumbnail: [1, 4], addmediagallery: [1, 2],
  addmediagalleryitem: [1, 4], addactionrow: [1, 2],
  addbuttoncv2: [3, 6], addseparator: [0, 3], addfile: [1, 3],
  containersuppresserrors: [1, 5], responsemode: [1, 1],
  editcomponents: [2, 2], getuserstatus: [0, 1],
};

const BLOCKS = [
  { open: 'if', close: 'endif', mid: ['elseif', 'else'] },
  { open: 'try', close: 'endtry', mid: ['catch'] },
  { open: 'async', close: 'endasync', mid: [] },
];

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

function suggest(lower) {
  let best = null;
  let bestDist = Infinity;
  for (const name of KNOWN_FUNCTIONS) {
    const d = editDistance(lower, name.toLowerCase());
    if (d < bestDist) { bestDist = d; best = name; }
  }
  return bestDist <= 2 ? best : null;
}

/**
 * Validate BDScript. Returns {errors, warnings, functions} where
 * each issue is {line, message}. Errors fail the test; warnings
 * (unknown-but-plausible functions, risky patterns) do not.
 */
function validateBdfd(code) {
  const src = String(code == null ? '' : code);
  const errors = [];
  const warnings = [];
  const calls = []; // {name, lower, line, args|null}
  const stack = []; // open bracketed calls {name, lower, line, semis, hasContent}
  let line = 1;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\n') { line += 1; continue; }
    if (ch === '\\' && i + 1 < src.length &&
        '$[];\\'.includes(src[i + 1])) { i += 1; continue; }
    if (ch === '$') {
      const rest = src.slice(i + 1);
      const m = rest.match(/^[A-Za-z][A-Za-z0-9]*/);
      if (!m) {
        if (rest.startsWith('[')) {
          errors.push({ line, message: 'Empty function name: "$[" is not a function — a BDScript call looks like $functionName[args].' });
        }
        continue; // literal $ (price, etc.) is plain text
      }
      const name = m[0];
      const lower = name.toLowerCase();
      if (stack.length) stack[stack.length - 1].hasContent = true;
      const after = i + 1 + name.length;
      if (src[after] === '[') {
        stack.push({ name, lower, line, semis: 0, hasContent: false });
        i = after; // loop increment moves past '['
      } else {
        calls.push({ name, lower, line, args: null });
        i = after - 1;
      }
      continue;
    }
    if (ch === ';') {
      if (stack.length) {
        stack[stack.length - 1].semis += 1;
        stack[stack.length - 1].hasContent = true;
      }
      continue; // ';' in plain message text is fine
    }
    if (ch === ']') {
      if (!stack.length) {
        errors.push({ line, message: 'Stray "]" with no matching "$function[" — remove it or escape it as \\].' });
      } else {
        const frame = stack.pop();
        if (stack.length) stack[stack.length - 1].hasContent = true;
        const args = frame.hasContent || frame.semis > 0
          ? frame.semis + 1 : 0;
        calls.push({ name: frame.name, lower: frame.lower,
          line: frame.line, args });
      }
      continue;
    }
    if (stack.length && !/\s/.test(ch)) {
      stack[stack.length - 1].hasContent = true;
    }
  }
  for (const frame of stack) {
    errors.push({ line: frame.line,
      message: `Unterminated $${frame.name}[ — missing closing "]".` });
    calls.push({ name: frame.name, lower: frame.lower,
      line: frame.line, args: null });
  }

  // Function-name + argument-count checks.
  for (const call of calls) {
    const { lower, line: at } = call;
    if (INVENTED.has(lower)) {
      errors.push({ line: at,
        message: `$${call.name} is not a BDFD function — did you mean $${INVENTED.get(lower)}? ` +
          '($alwaysReply is the every-message trigger; there is no $alwaysExecute.)' });
      continue;
    }
    if (!KNOWN.has(lower)) {
      const near = suggest(lower);
      if (near) {
        errors.push({ line: at,
          message: `Unknown function $${call.name} — did you mean $${near}? BDFD errors on unknown function names.` });
      } else {
        warnings.push({ line: at,
          message: `$${call.name} is not in the checker's known-functions list — if it's a real newer/premium function it will run, otherwise BDFD will error on it.` });
      }
      continue;
    }
    const spec = ARG_SPECS[lower];
    if (spec && call.args !== null) {
      const [min, max] = spec;
      if (call.args < min || call.args > max) {
        errors.push({ line: at,
          message: `$${KNOWN.get(lower)} takes ${min === max ? min : `${min}-${max === Infinity ? 'many' : max}`} argument(s) separated by ";", got ${call.args}.` });
      }
    }
    if (lower === 'authorofmessage') {
      warnings.push({ line: at,
        message: '$authorOfMessage errors when the message is not a reply — guard it or expect failures on non-reply messages.' });
    }
    if (lower === 'suppresserrors' || lower === 'embedsuppresserrors') {
      warnings.push({ line: at,
        message: `$${KNOWN.get(lower)} hides real errors — it silences the symptom, it does not fix the command.` });
    }
  }

  // Block pairing ($if/$endif, $try/$endtry, $async/$endasync).
  for (const block of BLOCKS) {
    let depth = 0;
    let seenElse = false;
    for (const call of calls) {
      if (call.lower === block.open) { depth += 1; seenElse = false; }
      else if (block.mid.includes(call.lower)) {
        if (depth === 0) {
          errors.push({ line: call.line,
            message: `$${call.name} without a matching $${block.open} before it.` });
        } else if (call.lower === 'else') {
          if (seenElse) {
            errors.push({ line: call.line,
              message: 'Second $else in the same $if block.' });
          }
          seenElse = true;
        }
      } else if (call.lower === block.close) {
        if (depth === 0) {
          errors.push({ line: call.line,
            message: `$${call.name} without a matching $${block.open} before it.` });
        } else depth -= 1;
      }
    }
    if (depth > 0) {
      errors.push({ line: calls.length ? calls[calls.length - 1].line : 1,
        message: `$${block.open} without $${block.close} — ${depth} unclosed $${block.open} block(s).` });
    }
  }

  const byLine = (a, b) => a.line - b.line;
  errors.sort(byLine);
  warnings.sort(byLine);
  return { errors, warnings, functions: calls.length };
}

const BDFD_STATIC_NOTE = 'BDFD check is static validation only ' +
  '(brackets, block pairing, function names, argument counts) — ' +
  'not executed in Discord, so runtime errors (permissions, ' +
  'missing variables, API failures) cannot be caught here.';

module.exports = { validateBdfd, KNOWN_FUNCTIONS, BDFD_STATIC_NOTE };
