// Keep thread TL;DR cards scannable in 2-3 seconds: 2 crisp lines, zero boilerplate noise.

const SHORT_NUDGE_RE =
  /^(?:continue|go|go ahead|proceed|resume|yes|yep|yeah|ok|okay|sure|k|do it|sounds good|lgtm|approved?|thanks|thank you|try again|retry|next|done)$/i;

const DANGLING_END_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "for", "with", "from", "at", "by", "as", "into", "about", "that", "this", "is", "are", "was", "were", "be", "via",
]);

function normalizeBriefText(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function isSameBriefText(a: string, b: string): boolean {
  const na = normalizeBriefText(a);
  const nb = normalizeBriefText(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}

function isSubstantiveMessage(value: string | undefined): boolean {
  const clean = normalizeBriefText(cleanBriefText(value ?? ""));
  if (clean.length < 4) return false;
  if (SHORT_NUDGE_RE.test(clean)) return false;
  return true;
}

function isSubstantiveOpening(value: string | undefined): boolean {
  if (!isSubstantiveMessage(value)) return false;
  const clean = normalizeBriefText(cleanBriefText(value ?? ""));
  const words = clean.split(" ").filter(Boolean);
  return words.length >= 4 || clean.length >= 24;
}

export function cleanBriefText(value: string): string {
  let text = value ?? "";
  // Strip attachment mentions and slash commands
  text = text.replace(/@\[[^\]]+\]/g, " ");
  text = text.replace(/(?:^|\s)\/(?:goal|plan|compact|grill-me|teamwork|boost|learn|schedule|browser)\b/gi, " ");
  // Strip inter-thread / handoff wrappers repeatedly from the front
  for (let i = 0; i < 4; i++) {
    const next = text
      .replace(/^\s*\[message from thread:[^\]]+\]\s*/i, "")
      .replace(/^\s*\[Handoff(?: reply)? from [^\]]+\]\s*/i, "")
      .replace(/^\s*(?:Captain['’]s go-ahead|Director):\s*/i, "");
    if (next === text) break;
    text = next;
  }
  // Drop quoted TL;DR self-paste blocks so meta-feedback doesn't echo an old card inside a new one
  text = text.replace(/["“]TL;DR[\s\S]*$/i, "");
  // Strip markdown links & formatting
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  text = text.replace(/^[\s#>*•-]+|[\x60*]/gm, "");
  // Remove machine IDs in parentheses like (auto_abc123) or (thr_abc123)
  text = text.replace(/\s*\((?:auto|thr|proj|env|sec|host)_[a-z0-9_-]+\)/gi, "");
  // Shorten URLs: drop protocol, www., and bare trailing slash
  text = text.replace(/https?:\/\/(?:www\.)?/gi, "");
  text = text.replace(/\b([a-z0-9.-]+\.[a-z]{2,})\/(?=\s|$|[.,;!?)\]])/gi, "$1");
  // Humanize raw @thread:thr_... tags
  text = text.replace(/@thread:thr_[a-z0-9]+/gi, "linked thread");
  text = text.replace(/\s+/g, " ").trim();
  // Strip chatty/system opening boilerplate
  const stripped = text.replace(
    /^(?:you are running (?:the )?|you are |please |can you |could you |i need you to |help me |this done\?\s*["“]?|hey\s+[a-z]+,\s*)/i,
    "",
  ).trim();
  if (stripped.length >= 12) {
    text = stripped[0]!.toUpperCase() + stripped.slice(1);
  }
  // Strip unbalanced leading quote if boilerplate removal left one
  if ((text.startsWith('"') && !text.slice(1).includes('"')) || (text.startsWith("“") && !text.includes("”"))) {
    text = text.slice(1).trim();
  }
  return text;
}

function splitSentences(value?: string): string[] {
  const text = (value ?? "").trim();
  if (!text) return [];
  const results: string[] = [];
  for (const line of text.split(/\n+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let start = 0;
    const punctRe = /[.!?]+(?=\s+|$)/g;
    let match: RegExpExecArray | null;
    while ((match = punctRe.exec(trimmed)) !== null) {
      const end = match.index + match[0].length;
      const before = trimmed.slice(start, end);
      const after = trimmed.slice(end);
      if (/(?:^|[\s(])(?:[ap]\.m|e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|no|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec|[a-z])\.$/i.test(before)) {
        continue;
      }
      if (!after.trim()) continue;
      const piece = before.trim();
      if (piece) results.push(piece);
      start = end;
      while (start < trimmed.length && /\s/.test(trimmed[start]!)) start += 1;
    }
    const tail = trimmed.slice(start).trim();
    if (tail) results.push(tail);
  }
  return results;
}

export function tightExcerpt(value: string | undefined, maxWords: number, maxChars: number): string {
  const plain = cleanBriefText(value ?? "");
  if (!plain) return "";
  const allWords = plain.split(" ");
  if (plain.length <= maxChars && allWords.length <= maxWords) return plain;

  // Prefer stopping cleanly at the first complete sentence when it fits our tight budget.
  const firstSentence = splitSentences(plain)[0] ?? "";
  if (
    firstSentence &&
    firstSentence.length >= 18 &&
    firstSentence.length <= maxChars &&
    firstSentence.split(" ").length <= maxWords
  ) {
    return firstSentence;
  }

  // Otherwise prefer a clean clause break (comma / semicolon / em-dash) if reasonably full.
  const head = allWords.slice(0, maxWords).join(" ");
  let cut = head.length <= maxChars ? head : head.slice(0, maxChars).replace(/\s+\S*$/, "");
  const clauseMatch = cut.match(/^(.{24,}?)(?:\s*[;—–]|,\s+(?:taking|using|which|where|with|and|so|on this)\b)/i);
  if (clauseMatch && clauseMatch[1] && clauseMatch[1].trim().length >= 24) {
    return clauseMatch[1].trim().replace(/[,:;\-–—(]+$/, "") + ".";
  }

  // Trim trailing dangling stop-words or open punctuation before adding ellipsis.
  let cutWords = cut.trim().replace(/[,:;\-–—(\["“]+$/, "").split(/\s+/).filter(Boolean);
  while (cutWords.length > 3 && DANGLING_END_WORDS.has(cutWords[cutWords.length - 1]!.toLowerCase().replace(/[^a-z]/g, ""))) {
    cutWords.pop();
  }
  const final = cutWords.join(" ").replace(/[,:;\-–—(\["“]+$/, "").trimEnd();
  if (!final) return plain.slice(0, maxChars).trimEnd() + "…";
  return /[.!?]$/.test(final) ? final : final + "…";
}

export function sanitizeLlmBriefLine(value: unknown, maxWords: number, maxChars: number): string {
  if (typeof value !== "string") return "";
  const cleaned = cleanBriefText(value).replace(/^["“]+|["”]+$/g, "").trim();
  if (!cleaned) return "";
  if (/^(?:none|n\/a|unknown|unclear|null)$/i.test(cleaned)) return "";
  return tightExcerpt(cleaned, maxWords, maxChars);
}

type BriefRow = { kind: string; role?: string; text?: string; sourceSeqEnd?: number };
type BriefTodo = { text: string; status: string };

export interface CachedThreadBrief {
  origin?: string;
  nowText?: string;
  sourceSeq?: number;
}

export function buildThreadBrief(
  thread: { title?: string | null; purpose?: { text?: string | null; goal?: string | null; sourceSeq?: number } | null },
  rows: readonly BriefRow[],
  todos: readonly BriefTodo[],
  opening: readonly string[] = [],
  cached?: CachedThreadBrief | null,
) {
  const originSource = opening.find(isSubstantiveOpening) ?? opening.find(isSubstantiveMessage) ?? opening[0];
  const title = thread.title?.trim();
  const namedTitle = title && !/^(?:\(?untitled\)?|new (?:thread|chat))$/i.test(title) ? title : "";
  const cachedOrigin = sanitizeLlmBriefLine(cached?.origin, 12, 82);
  const origin = cachedOrigin || tightExcerpt(namedTitle || thread.purpose?.goal?.trim() || originSource, 12, 82);

  const conversation = rows.filter(row => row.kind === "conversation" && row.text?.trim());
  const user = conversation.filter(row => row.role === "user").at(-1);
  const lastAssistant = conversation.filter(row => row.role === "assistant").at(-1);
  const last = conversation.at(-1);
  const latestSeq = Math.max(
    last?.sourceSeqEnd ?? 0,
    user?.sourceSeqEnd ?? 0,
    lastAssistant?.sourceSeqEnd ?? 0,
  );
  const reply = lastAssistant?.text;
  const userSubstantive = isSubstantiveMessage(user?.text);
  const replySentences = splitSentences(reply);
  const blocker = replySentences.find(line =>
    /\b(blocked|blocking|still needs?|waiting (?:on|for)|fails?|failed|pending|unverified|remaining)\b/i.test(line),
  );
  const todo = todos.find(item => item.status === "in_progress") ?? todos.find(item => item.status === "pending");

  // Use cached LLM "Now" summary when it covers the latest conversation turn.
  const cachedNow = sanitizeLlmBriefLine(cached?.nowText, 14, 92);
  const cachedNowFresh = Boolean(cachedNow && (cached?.sourceSeq ?? 0) >= latestSeq);

  // A newer substantive user turn can supersede the host's asynchronously refreshed purpose.
  const newRequest =
    last === user &&
    userSubstantive &&
    (user?.sourceSeqEnd ?? 0) > (thread.purpose?.sourceSeq ?? 0);
  const purposeText = thread.purpose?.text?.trim() || "";
  const firstSubstantive = (lines: readonly string[]) =>
    lines.find(line => isSubstantiveOpening(line)) ?? lines[0];

  const deterministicGoal = tightExcerpt(
    (newRequest && user?.text) ||
      purposeText ||
      todo?.text ||
      blocker ||
      (userSubstantive ? user?.text : "") ||
      firstSubstantive(replySentences) ||
      thread.title ||
      user?.text ||
      "",
    14,
    92,
  );
  const goal = cachedNowFresh ? cachedNow : deterministicGoal;

  // Keep the card to 2 lines by default; only add a short 3rd cue for an explicit open todo or blocker not already in Now/TL;DR.
  const isDuplicate = (candidate: string) =>
    (goal ? isSameBriefText(goal, candidate) : false) ||
    (origin ? isSameBriefText(origin, candidate) : false);

  const urgentCandidates = [
    ["Todo", todo?.text],
    ["Blocked", blocker],
  ] as const;

  for (const [label, value] of urgentCandidates) {
    const cue = tightExcerpt(value, 10, 68);
    if (cue && !isDuplicate(cue)) {
      return { goal, label, cue, origin };
    }
  }
  return { goal, label: "", cue: "", origin };
}
