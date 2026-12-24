export function normalizePromptText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function tokenizeWords(text: string): string[] {
  return (normalizePromptText(text).toLowerCase().match(/[\p{L}\p{N}_./'-]+/gu) ?? [])
    .map((token) => token.replace(/^'+|'+$/g, "").replace(/\.+$/g, ""))
    .filter(Boolean);
}

function wordLevenshteinDistance(a: readonly string[], b: readonly string[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const wa = a[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const cost = wa === b[j - 1] ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function wordArrayDicePct(tokensA: readonly string[], tokensB: readonly string[]): number {
  if (tokensA.length === 0 && tokensB.length === 0) return 100;
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const t of tokensA) counts.set(t, (counts.get(t) ?? 0) + 1);
  let overlap = 0;
  for (const t of tokensB) {
    const left = counts.get(t) ?? 0;
    if (left > 0) {
      overlap += 1;
      counts.set(t, left - 1);
    }
  }
  return Math.max(0, Math.min(100, Math.round((2 * overlap * 100) / (tokensA.length + tokensB.length))));
}

export function computeWordsChangedPct(suggested: string, submitted: string): number {
  const wordsA = tokenizeWords(suggested);
  const wordsB = tokenizeWords(submitted);
  if (wordsA.length === 0 && wordsB.length === 0) {
    const normA = normalizePromptText(suggested).toLowerCase();
    const normB = normalizePromptText(submitted).toLowerCase();
    return normA === normB ? 0 : 100;
  }
  if (wordsA.length === 0 || wordsB.length === 0) return 100;
  if (wordsA.length === wordsB.length && wordsA.every((w, i) => w === wordsB[i])) return 0;

  if (wordsA.length * wordsB.length <= 160_000) {
    const dist = wordLevenshteinDistance(wordsA, wordsB);
    const maxWords = Math.max(wordsA.length, wordsB.length);
    return Math.max(0, Math.min(100, Math.round((dist / maxWords) * 100)));
  }

  return Math.max(0, Math.min(100, 100 - wordArrayDicePct(wordsA, wordsB)));
}

export function computePromptSimilarityPct(suggested: string, submitted: string): number {
  return Math.max(0, Math.min(100, 100 - computeWordsChangedPct(suggested, submitted)));
}

const EDIT_SIMILARITY_THRESHOLD_PCT = 15;

export function classifyPostEditSubmission(
  similarityPct: number | null,
  submittedLen: number,
  suggestedLen: number,
): "sent_edited" | "ignored_own_prompt" {
  if (submittedLen <= 0) return "ignored_own_prompt";
  if (suggestedLen > 0 && similarityPct !== null && similarityPct < EDIT_SIMILARITY_THRESHOLD_PCT) {
    return "ignored_own_prompt";
  }
  return "sent_edited";
}
