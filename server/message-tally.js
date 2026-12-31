/**
 * Session metrics are totals over API messages. A message can appear on many
 * transcript lines and in more than one file, so it is identified, tallied
 * once, and taken back out of any session that only holds a copy of it.
 */

/** A total within the integers that JavaScript holds exactly, which are all that node:sqlite can read back. */
const capTotal = (total) => Math.max(Number.MIN_SAFE_INTEGER, Math.min(total, Number.MAX_SAFE_INTEGER));

/** Add (sign 1) or remove (sign -1) one message from a metrics object. */
function tallyMessage(metrics, message, sign = 1) {
  metrics.messageCount += sign;
  if (message.synthetic) return;
  metrics.turnCount += sign;
  metrics.toolCallCount += sign * message.toolCalls;

  if (!message.usage) return;
  metrics.totalInputTokens += sign * message.usage.input;
  metrics.totalOutputTokens += sign * message.usage.output;
  metrics.totalCacheReadTokens += sign * message.usage.cacheRead;
  metrics.totalCacheWriteTokens += sign * message.usage.cacheWrite;
  metrics.totalCost += sign * message.usage.cost;
  tallyModel(metrics.tokensByModel, message, sign);
  if (message.fromSubagent) tallyModel(metrics.subagentTokensByModel, message, sign);
}

function tallyModel(byModel, { model, usage }, sign) {
  byModel[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const totals = byModel[model];
  for (const field of Object.keys(totals)) totals[field] += sign * usage[field];
  if (!totals.input && !totals.output && !totals.cacheRead && !totals.cacheWrite) delete byModel[model];
}

module.exports = { capTotal, tallyMessage };
