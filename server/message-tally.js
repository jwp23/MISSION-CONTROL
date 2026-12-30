/**
 * Session metrics are totals over API messages. A message can appear on many
 * transcript lines and in more than one file, so it is identified, tallied
 * once, and taken back out of any session that only holds a copy of it.
 */

/** Add (sign 1) or remove (sign -1) one message from a metrics object. */
function tallyMessage(metrics, message, sign = 1) {
  metrics.messageCount += sign;
  if (message.synthetic) return;
  metrics.turnCount += sign;
  metrics.toolCallCount += sign * message.toolCalls.size;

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

/** A copy of the metrics with these messages removed; the original is untouched. */
function withoutMessages(metrics, messages) {
  const result = structuredClone(metrics);
  for (const message of messages) tallyMessage(result, message, -1);
  return result;
}

module.exports = { tallyMessage, withoutMessages };
