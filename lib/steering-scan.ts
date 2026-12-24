const SHORT_NUDGE_RE =
  /^(?:continue|go|go ahead|proceed|resume|yes|yep|yeah|no|nope|ok|okay|sure|k|do it|sounds good|lgtm|approved?|thanks|thank you|try again|retry|next|done)(?:,?\s*please)?$/i;

const EMPTY_TOPIC_LINE_RE = /^(?:Priorities|Guardrails|Style|Defaults)\s*:\s*$/i;

export const DEFAULT_STEERING_TEMPLATE = [
  "Priorities: ",
  "Guardrails: ",
  "Style: ",
  "Defaults: ",
].join("\n");

export const DEFAULT_STEERING_PLACEHOLDER = [
  "Priorities: what matters most across threads",
  "Guardrails: never do X without asking",
  "Style: prompt length, tone, formatting",
  "Defaults: tools, stack, verification habits",
].join("\n");

export function stripEmptySteeringTopics(text: string): string {
  const kept = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !EMPTY_TOPIC_LINE_RE.test(line.trim()));
  return kept.join("\n").trim();
}

export function resolveCustomSteering(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return stripEmptySteeringTopics(raw);
}

export function clipScanText(text: string, maxChars: number, headRatio = 0.6): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars < 40) return clean.slice(0, maxChars);
  const headChars = Math.max(20, Math.floor((maxChars - 5) * headRatio));
  const tailChars = Math.max(12, maxChars - headChars - 5);
  return `${clean.slice(0, headChars).trimEnd()} ... ${clean.slice(-tailChars).trimStart()}`;
}

export function cleanScannedUserMessage(raw: string): string {
  let text = raw ?? "";
  text = text.replace(/<system_instructions>[\s\S]*?<\/system_instructions>/gi, " ");
  text = text.replace(/<cloudroom_custom_instructions>[\s\S]*?<\/cloudroom_custom_instructions>/gi, " ");
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ");
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ");
  text = text.replace(/<\/?USER_REQUEST>/gi, " ");
  text = text.replace(/<\/?edited_draft>/gi, " ");
  text = text.replace(
    /\[Cloudroom\]\s*This conversation started with another agent[\s\S]*?The user's new message follows\./gi,
    " ",
  );
  text = text.replace(/@\[[^\]]+\]/g, " ");
  text = text.replace(/(?:^|\s)\/(?:goal|plan|compact|grill-me|teamwork|boost|learn|schedule|browser)\b/gi, " ");
  text = text.replace(/\s+/g, " ").trim();
  if (text.length < 12) return "";
  if (SHORT_NUDGE_RE.test(text.replace(/[.!?]+$/, ""))) return "";
  return clipScanText(text, 240, 0.6);
}

export interface ScannedThreadSample {
  title: string;
  messages: string[];
}

export function buildSteeringScanPrompt(args: {
  threadTitles: readonly string[];
  samples: readonly ScannedThreadSample[];
}): string {
  const sampleBlocks = args.samples
    .filter((s) => s.messages.length > 0)
    .map((s) => `[Thread: ${s.title}]\n${s.messages.map((m) => `- ${m}`).join("\n")}`)
    .join("\n\n");
  const titleLines = args.threadTitles.slice(0, 12).map((t) => `- ${t}`).join("\n");

  return [
    "Write personal steering rules for an assistant that proposes Next Step prompts and rewrites messy drafts.",
    "Extract ONLY concrete, recurring facts and rules grounded in the user's actual messages below—things a single thread's transcript might not state explicitly.",
    "Use ONLY these labeled lines (omit any line that lacks concrete evidence):",
    "Priorities: <named projects, businesses, or goals they consistently optimize for>",
    "Guardrails: <explicit 'never do X without asking', safety, privacy, or approval rules they enforce>",
    "Style: <concrete prompt length, tone, or formatting preferences they ask for or demonstrate>",
    "Defaults: <specific tools, languages, servers, or verification habits they repeatedly rely on>",
    "",
    "Strict rules:",
    "- Do NOT write generic AI advice like 'preserve intent and voice', 'remove ambiguity', 'be direct', 'turn vague goals into concrete actions', 'do not invent details', or 'ask one focused question'.",
    "- Do NOT summarize the sidebar generically as 'juggling several projects'. Name real projects, tools, and boundaries from the messages.",
    "- 40 to 110 words total. Plain labeled lines only. No markdown headings, no bullets, no JSON.",
    sampleBlocks ? `\nRecent user messages:\n${sampleBlocks}` : "",
    titleLines ? `\nRecent thread titles:\n${titleLines}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function sanitizeSteeringScanOutput(rawText: string): string | null {
  const cleaned = rawText
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```(?:json|text|markdown)?|```/g, ""))
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  const normalized = stripEmptySteeringTopics(cleaned);
  return normalized.length > 0 ? normalized.slice(0, 2000) : null;
}
