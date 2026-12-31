const fs = require('node:fs');
const readline = require('node:readline');
const cost = require('./cost');
const { tallyMessage } = require('./message-tally');

/**
 * Pick the model with the highest total token usage.
 * Falls back to the first model seen if no token data.
 */
function pickPrimaryModel(tokensByModel, models) {
  const entries = Object.entries(tokensByModel);
  if (entries.length > 0) {
    const sorted = entries.toSorted((a, b) => {
      const totalA = a[1].input + a[1].output + a[1].cacheRead + a[1].cacheWrite;
      const totalB = b[1].input + b[1].output + b[1].cacheRead + b[1].cacheWrite;
      return totalB - totalA;
    });
    return sorted[0][0];
  }
  return models[0] ?? 'unknown';
}

/**
 * Track earliest/latest entry timestamps on the session state
 */
function updateTimestamps(entry, session) {
  if (!entry.timestamp) return;
  const ts = new Date(entry.timestamp).getTime();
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

// Far beyond any real count, and small enough that totals stay exact integers
const MAX_COUNT = 1e12;

/**
 * A number of tokens or milliseconds from a transcript; 0 if it is not a
 * usable one, so that a malformed value cannot spoil the totals it is added to
 */
function toCount(value) {
  const count = Number(value ?? 0);
  return Math.abs(count) <= MAX_COUNT ? count : 0;
}

/**
 * Token counts of one message's usage object
 */
function tokenCounts(u) {
  return {
    input: toCount(u.input_tokens),
    output: toCount(u.output_tokens),
    cacheRead: toCount(u.cache_read_input_tokens),
    cacheWrite: toCount(u.cache_creation_input_tokens),
    cacheWrite1h: toCount(u.cache_creation?.ephemeral_1h_input_tokens)
  };
}

/**
 * Cost of one message fact, at the rates in force when it was written
 */
function priceMessage({ usage, model, timestamp }) {
  if (!usage) return 0;
  return cost.calculateMessageCost({
    input_tokens: usage.input,
    output_tokens: usage.output,
    cache_read_input_tokens: usage.cacheRead,
    cache_creation_input_tokens: usage.cacheWrite,
    cache_creation: { ephemeral_1h_input_tokens: usage.cacheWrite1h }
  }, model, timestamp);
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
  // The index replaces half a character, so do it here for every use of the name
  const model = (typeof msg.model === 'string' && msg.model.toWellFormed()) || 'unknown';
  const key = msg.id ? `${msg.id}:${entry.requestId}` : null;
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
    message.timestamp = Date.parse(entry.timestamp) || null;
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
    session.durationMs += toCount(entry.durationMs);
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
 * Parse a session JSONL file and extract metrics
 * Returns: { sessionId, metrics, summary, timestamps, models, messages }
 */
async function parseSessionFile(filePath) {
  const facts = await readTranscript(filePath);
  const metrics = {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalCost: 0,
    totalDurationMs: facts.durationMs,
    turnCount: 0,
    toolCallCount: 0,
    messageCount: facts.userMessageCount,
    tokensByModel: {}
  };

  const messages = new Map();
  for (const fact of facts.messages) {
    const message = {
      model: fact.model,
      synthetic: fact.synthetic,
      toolCalls: fact.toolCalls,
      usage: fact.usage && {
        input: fact.usage.input,
        output: fact.usage.output,
        cacheRead: fact.usage.cacheRead,
        cacheWrite: fact.usage.cacheWrite,
        cost: priceMessage(fact)
      }
    };
    messages.set(fact.key ?? Symbol('message'), message);
    tallyMessage(metrics, message);
  }

  return {
    sessionId: facts.sessionId,
    sessionName: facts.sessionName,
    cwd: facts.cwd,
    filePath,
    summary: facts.summary,
    firstTimestamp: facts.firstTimestamp,
    lastTimestamp: facts.lastTimestamp,
    models: facts.models,
    primaryModel: pickPrimaryModel(metrics.tokensByModel, facts.models),
    metrics,
    messages,
    timeSaved: cost.calculateTimeSaved(metrics.totalDurationMs)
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

  // Truncate goal
  if (goal.length > 120) goal = goal.substring(0, 117) + '...';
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
 * Parse history.jsonl and build sessionId -> first display text index
 */
async function buildHistoryIndex(historyPath) {
  const index = {}; // sessionId -> { display, timestamp, project }

  if (!fs.existsSync(historyPath)) return index;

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

module.exports = { parseSessionFile, readTranscript, priceMessage, buildHistoryIndex };
