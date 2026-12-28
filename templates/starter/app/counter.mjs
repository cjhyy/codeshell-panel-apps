const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ARGUMENT" });

// Keep domain behavior usable by both the webview and the installed Node CLI.
export function incrementCount(value, amount = 1) {
  if (value === undefined) throw invalid("value is required");
  if (!Number.isSafeInteger(value) || value < 0)
    throw invalid("value must be a nonnegative safe integer");
  if (!Number.isSafeInteger(amount) || amount < 0)
    throw invalid("amount must be a nonnegative safe integer");
  if (!Number.isSafeInteger(value + amount))
    throw invalid(`value + amount must not exceed ${Number.MAX_SAFE_INTEGER}`);
  return value + amount;
}
