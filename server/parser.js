const fs = require('node:fs');
const readline = require('node:readline');
const cost = require('./cost');
const { capTotal } = require('./message-tally');

// No transcript is from outside this century. Fixed limits, so that a file reads the same on any day
const EARLIEST_TIME = Date.UTC(2000, 0, 1);
const TIME_LIMIT = Date.UTC(2100, 0, 1);

/**
 * A time from a transcript in ms; null if it is missing or cannot be true, so
 * that a malformed one cannot stretch durations and charts over millennia
 */
function toTime(value) {
  const time = new Date(value).getTime();
  return time >= EARLIEST_TIME && time < TIME_LIMIT ? time : null;
}

/**
 * Track earliest/latest entry timestamps on the session state
 */
function updateTimestamps(entry, session) {
  const ts = toTime(entry.timestamp);
  if (ts === null) return;
  if (!session.firstTimestamp || ts < session.firstTimestamp) session.firstTimestamp = ts;
  if (!session.lastTimestamp || ts > session.lastTimestamp) session.lastTimestamp = ts;
}

/**
 * Extract session name (last one wins — renamed sessions have multiple)
 */
function extractSessionName(entry, current) {
  const raw = (entry.type === 'custom-title' && entry.customTitle)
    || (entry.type === 'agent-name' && entry.agentName);
  if (!raw) return current;
  // A name made only of styling codes leaves nothing to display — keep the previous one
  return stripAnsi(raw).trim() || current;
}

/**
 * Pull display text out of a user message's content (string or block array)
 */
function extractUserText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const textPart = content.find(c => c.type === 'text');
    if (textPart) return textPart.text;
  }
  return '';
}

/**
 * Remove ANSI SGR/CSI escape sequences left behind by terminal styling
 */
function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * True if text looks like a tool ID, UUID, file path, or other noise
 */
function isNoiseText(text) {
  return /^(toolu_|[a-f0-9]{8,}$|\/private\/tmp|\/var\/|msg_)/.test(text)
    || /^[a-z0-9]{6,12}$/i.test(text)
    || /toolu_\w{10,}/.test(text)
    || /\/private\/tmp\//.test(text)
    || text.startsWith('[Request interrupted');
}

/**
 * Capture first few user messages for richer summary,
 * skipping meta/system messages, tool results, and IDs/noise
 */
function collectUserMessage(entry, userMessages) {
  if (userMessages.length >= 5 || !entry.message) return;
  let text = extractUserText(entry.message.content);
  if (!text || entry.isMeta || text.length <= 5) return;
  // Strip ANSI escape sequences — terminal styling captured from pasted output
  text = stripAnsi(text);
  // Strip XML/HTML tags. (?=([^>]+))\1 emulates an atomic group so the
  // engine never re-tries shorter matches (avoids super-linear backtracking).
  text = text.replace(/<(?=([^>]+))\1>/g, '').trim();
  if (text.length > 5 && !isNoiseText(text)) userMessages.push(text);
}

// Far beyond any real count
const MAX_COUNT = 1e12;

/**
 * A number of tokens or milliseconds from a transcript; 0 if it is not a
 * usable one, so that a malformed value cannot spoil the totals it is added to
 */
function toCount(value) {
  const count = Number(value ?? 0);
  return Math.abs(count) <= MAX_COUNT ? count : 0;
}

// The token counts of a message fact, each with its name in a transcript's usage object
const TOKEN_FIELDS = Object.entries({
  input: 'input_tokens',
  output: 'output_tokens',
  cacheRead: 'cache_read_input_tokens',
  cacheWrite: 'cache_creation_input_tokens'
});
// The part of cacheWrite kept for an hour, which is a level deeper
const ONE_HOUR_FIELD = 'ephemeral_1h_input_tokens';

/**
 * Token counts of one message's usage object
 */
function tokenCounts(usage) {
  const counts = {};
  for (const [name, field] of TOKEN_FIELDS) counts[name] = toCount(usage[field]);
  counts.cacheWrite1h = toCount(usage.cache_creation?.[ONE_HOUR_FIELD]);
  return counts;
}

/**
 * The usage object that has these token counts
 */
function usageObject(counts) {
  const usage = { cache_creation: { [ONE_HOUR_FIELD]: counts.cacheWrite1h } };
  for (const [name, field] of TOKEN_FIELDS) usage[field] = counts[name];
  return usage;
}

/**
 * Cost of one message fact, at the rates in force when it was written
 */
function priceMessage({ usage, model, timestamp }) {
  if (!usage) return 0;
  return cost.calculateMessageCost(usageObject(usage), model, timestamp);
}

/**
 * Track one tool_use block — name, modified files, bash commands
 */
function trackToolCall(block, message, session) {
  // A block without an id cannot repeat another, so it gets a key of its own
  message.toolCallIds.add(block.id ?? Symbol(block.name));
  session.toolsUsed.add(block.name);
  // Track files modified
  if ((block.name === 'Edit' || block.name === 'Write' || block.name === 'MultiEdit') && block.input) {
    const fp = block.input.file_path || block.input.filePath;
    if (fp) session.filesModified.add(fp.split('/').pop());
  }
  // Track bash commands (first 60 chars)
  if (block.name === 'Bash' && block.input?.command) {
    const cmd = block.input.command.substring(0, 60);
    if (session.commandsRun.length < 10) session.commandsRun.push(cmd);
  }
}

/**
 * Process one line of an assistant message. Claude Code writes a line per
 * content block, each repeating the message's usage, and only the last line
 * carries the final output count — so usage is replaced, never added.
 */
function processAssistantEntry(entry, session) {
  const msg = entry.message;
  // The index replaces half a character, so do it here for every use of the name, and of the key
  const model = (typeof msg.model === 'string' && msg.model.toWellFormed()) || 'unknown';
  const key = msg.id ? `${msg.id}:${entry.requestId}`.toWellFormed() : null;
  // A message without an id cannot repeat another, so it gets a slot of its own
  const slot = key ?? Symbol('message');
  let message = session.messages.get(slot);
  if (!message) {
    message = { key, model, timestamp: null, synthetic: model === '<synthetic>', usage: null, toolCallIds: new Set() };
    session.messages.set(slot, message);
  }
  if (message.synthetic) return;
  session.models.add(model);

  if (msg.usage) {
    message.usage = tokenCounts(msg.usage);
    // Prices depend on when the usage was recorded
    message.timestamp = toTime(entry.timestamp);
  }

  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === 'tool_use') trackToolCall(block, message, session);
    }
  }
}

/**
 * Route one parsed JSONL entry into session state
 */
function processEntry(entry, session) {
  if (!session.sessionId && entry.sessionId) {
    session.sessionId = entry.sessionId;
  }

  if (!session.cwd && typeof entry.cwd === 'string') {
    session.cwd = entry.cwd;
  }

  updateTimestamps(entry, session);
  session.sessionName = extractSessionName(entry, session.sessionName);

  if (entry.type === 'user') {
    session.userMessageCount++;
    collectUserMessage(entry, session.userMessages);
  }

  if (entry.type === 'assistant' && entry.message) {
    processAssistantEntry(entry, session);
  }

  // Track turn durations from system messages
  if (entry.type === 'system' && entry.subtype === 'turn_duration') {
    session.durationMs = capTotal(session.durationMs + toCount(entry.durationMs));
  }
}

/**
 * Read a session JSONL file into facts: plain data, safe to send between
 * threads. Nothing is priced and nothing is written.
 */
async function readTranscript(filePath) {
  const session = {
    sessionId: null,
    sessionName: null,          // From custom-title or agent-name entries
    cwd: null,                  // First cwd encountered in transcript
    firstTimestamp: null,
    lastTimestamp: null,
    userMessageCount: 0,
    durationMs: 0,              // Sum of turn_duration entries
    userMessages: [],           // Collect first few user messages for summary
    toolsUsed: new Set(),       // Track tool names
    filesModified: new Set(),   // Track files edited/written
    commandsRun: [],            // Track bash commands
    models: new Set(),
    messages: new Map()         // Assistant messages by API message id
  };

  const fileStream = fs.createReadStream(filePath);
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    processEntry(entry, session);
  }

  // If no turn_duration events, estimate from timestamps
  if (session.durationMs === 0 && session.firstTimestamp && session.lastTimestamp) {
    session.durationMs = session.lastTimestamp - session.firstTimestamp;
  }

  return {
    sessionId: session.sessionId,
    sessionName: session.sessionName,
    cwd: session.cwd,
    firstTimestamp: session.firstTimestamp,
    lastTimestamp: session.lastTimestamp,
    summary: buildSummary(session.userMessages, session.toolsUsed, session.filesModified, session.commandsRun),
    models: Array.from(session.models),
    userMessageCount: session.userMessageCount,
    durationMs: session.durationMs,
    messages: Array.from(session.messages.values(),
      ({ toolCallIds, ...message }) => ({ ...message, toolCalls: toolCallIds.size }))
  };
}

/**
 * Build the "goal" line from the user's first messages
 */
function buildGoal(userMessages) {
  let goal = '';
  if (userMessages.length > 0) {
    goal = userMessages[0];
    // Clean up common prefixes from slash commands
    goal = goal.replace(/^\/\w+\s*/, '').trim();
    // If first message is too short, combine with second
    if (goal.length < 20 && userMessages.length > 1) {
      goal = goal + ' — ' + userMessages[1];
    }
  }

  // Truncate goal, without the first half of a character that is cut in two, as an emoji can be
  if (goal.length > 120) goal = goal.substring(0, 117).replace(/[\uD800-\uDBFF]$/, '') + '...';
  return goal;
}

/**
 * Build action phrases from tool data (files edited, commits made)
 */
function buildActions(toolsUsed, filesModified, commandsRun) {
  const actions = [];
  if (filesModified.size > 0) {
    const fileList = Array.from(filesModified).slice(0, 3).join(', ');
    const extra = filesModified.size > 3 ? ` +${filesModified.size - 3} more` : '';
    actions.push(`edited ${fileList}${extra}`);
  }
  if (toolsUsed.has('Bash') && commandsRun.length > 0) {
    // Look for git commits in commands
    if (commandsRun.some(c => c.includes('git commit'))) actions.push('committed changes');
  }
  return actions;
}

/**
 * Build a rich summary from session data
 * Priority: user's stated goal + key actions taken
 */
function buildSummary(userMessages, toolsUsed, filesModified, commandsRun) {
  const goal = buildGoal(userMessages);
  const actions = buildActions(toolsUsed, filesModified, commandsRun);

  // Combine goal + actions
  if (!goal && actions.length > 0) {
    return actions.join('; ');
  }
  if (goal && actions.length > 0) {
    const actionStr = actions.join('; ');
    // Only append if it fits
    if (goal.length + actionStr.length < 180) {
      return `${goal} [${actionStr}]`;
    }
  }

  return goal || '(no summary available)';
}

/**
 * Parse history.jsonl and build sessionId -> first display text index.
 * Rejects when the file cannot be read, so that is never taken for an empty one.
 */
async function buildHistoryIndex(historyPath) {
  const index = {}; // sessionId -> { display, timestamp, project }

  const fileStream = fs.createReadStream(historyPath);
  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.sessionId && !index[entry.sessionId]) {
        index[entry.sessionId] = {
          display: entry.display || '',
          timestamp: entry.timestamp,
          project: entry.project || ''
        };
      }
    } catch {
      continue;
    }
  }

  return index;
}

module.exports = { readTranscript, priceMessage, buildHistoryIndex };
