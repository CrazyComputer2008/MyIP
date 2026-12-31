// Shared helpers for optional provider API keys. Values stay server-side.
export const parseApiKeys = (...values) => values
  .flatMap((value) => String(value || "").split(","))
  .map((value) => value.trim())
  .filter(Boolean);

export const pickRandomApiKey = (...values) => {
  const keys = parseApiKeys(...values);
  return keys.length ? keys[Math.floor(Math.random() * keys.length)] : null;
};
