// Deep Think: five-step next-step chain. Model stages never receive tool access.
// The host performs the only read (stage 2) through the plugin SDK.

export const DEEP_THINK_STAGE_COUNT = 5;

export const DEEP_THINK_STAGES = [
  "Identify goal",
  "Read thread context",
  "Draft options",
  "Check intent",
  "Write the next step",
] as const;

export type GoalStatus = "active" | "completed" | "unclear";

export interface GoalPass {
  mission: string;
  currentObjective: string;
  status: GoalStatus;
  completionNote: string;
  constraints: string[];
  decisions: string[];
  superseded: string[];
  confidence: "high" | "medium" | "low";
  sourceId: string;
  quote: string;
}

export interface DeepOption {
  prompt: string;
  why: string;
  risk: string;
}

export interface CritiquePass {
  pick: number;
  aligned: boolean;
  done: boolean;
  gap: string;
  clarify: boolean;
}

export interface FinalPass {
  prompt: string;
  rationale: string;
  evidence: string;
  done: boolean;
  needsClarification: boolean;
}

export interface WordingReviewMeasure {
  additions: boolean;
  rejected: boolean;
  falseReject: boolean;
  uncitedReject: boolean;
  missedDrift: boolean;
  outcome: "skipped" | "accepted" | "repaired" | "withheld";
}

export interface DeepThinkChainResult {
  goal: GoalPass;
  final: FinalPass;
  wordingReview: WordingReviewMeasure;
}

const GENERIC_RATIONALE_PATTERNS = [
  /^this directly addresses the current objective\.?$/i,
  /^directly addresses the current objective\.?$/i,
  /^addresses the current objective\.?$/i,
  /^completes the current objective\.?$/i,
  /^best grounded next move\.?$/i,
  /^suggested next step\.?$/i,
  /^the current goal needs confirmation\.?$/i,
  /^moves toward the current goal\.?$/i,
  /^proceeds with the current goal\.?$/i,
  /^goal looks complete\.?$/i,
  /^your latest request looks complete\.?$/i,
  /^could not verify the current goal from your recent messages\.?$/i,
  /^recent turns don't match the inferred goal\.?$/i,
  /^no clear open goal in recent turns yet\.?$/i,
];

const PLACEHOLDER_GOAL_PATTERNS = [
  /^needs clarification\.?$/i,
  /^needs input\.?$/i,
  /^unclear\.?$/i,
  /^unknown\.?$/i,
  /^none\.?$/i,
  /^n\/a\.?$/i,
];

export function cleanInferredGoal(goal: string): string {
  const cleaned = goal.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  for (const pattern of PLACEHOLDER_GOAL_PATTERNS) {
    if (pattern.test(cleaned)) return "";
  }
  return cleaned;
}

export function cleanRationale(rationale: string): string {
  const cleaned = rationale.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  for (const pattern of GENERIC_RATIONALE_PATTERNS) {
    if (pattern.test(cleaned)) return "";
  }
  return cleaned;
}

function stripTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j])) j += 1;
      if (j < input.length && (input[j] === "}" || input[j] === "]")) continue;
    }
    out += ch;
  }
  return out;
}

function repairJson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        out += ch;
        escaped = true;
      } else if (ch === '"') {
        out += ch;
        inString = false;
      } else if (ch === "\n") {
        out += "\\n";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\t") {
        out += "\\t";
      } else if (ch.charCodeAt(0) < 0x20) {
        out += " ";
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "\u201c" || ch === "\u201d") {
      inString = true;
      out += '"';
    } else if (ch === "\u2018" || ch === "\u2019") {
      out += "'";
    } else {
      out += ch;
    }
  }
  return stripTrailingCommas(out);
}

function extractBalancedObjects(input: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(input.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function jsonObjects(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  for (const m of cleaned.matchAll(/```(json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) jsonFences.push(m[2] ?? "");
    else otherFences.push(m[2] ?? "");
  }
  for (const block of jsonFences.reverse()) push(block);
  for (const block of otherFences.reverse()) push(block);
  push(cleaned);
  for (const obj of extractBalancedObjects(cleaned).reverse()) push(obj);
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) push(cleaned.slice(start, end + 1));
  const arrayStart = cleaned.indexOf("[");
  const arrayEnd = cleaned.lastIndexOf("]");
  if (arrayStart >= 0 && arrayEnd > arrayStart) push(cleaned.slice(arrayStart, arrayEnd + 1));
  return out;
}

function parseOne<T>(raw: string, map: (value: unknown) => T | null): T {
  for (const candidate of jsonObjects(raw)) {
    for (const text of [candidate, repairJson(candidate)]) {
      try {
        const mapped = map(JSON.parse(text));
        if (mapped) return mapped;
      } catch {
        // try the next candidate
      }
    }
  }
  throw new Error("model returned unusable JSON");
}

function bool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1) return true;
  if (value === "false" || value === 0) return false;
  return null;
}

function str(value: unknown, max = 500): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function strList(value: unknown, maxItems = 8): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => str(item, 240)).filter(Boolean).slice(0, maxItems);
}

export function parseGoalPass(raw: string): GoalPass {
  return parseOne(raw, (value) => {
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    const confidence = row.confidence === "high" || row.confidence === "low" ? row.confidence : "medium";
    const status: GoalStatus =
      row.status === "completed" || row.status === "unclear" || row.status === "active"
        ? row.status
        : "active";
    const nested = row.goal && typeof row.goal === "object" ? row.goal as Record<string, unknown> : null;
    const currentObjective = str(row.currentObjective, 400)
      || str(row.objective, 400)
      || str(nested?.currentObjective, 400)
      || str(nested?.objective, 400)
      || str(row.goal, 400)
      || str(row.mission, 400);
    const mission = str(row.mission, 400) || currentObjective;
    if (!currentObjective && status !== "unclear") return null;
    return {
      mission: mission || currentObjective,
      currentObjective,
      status,
      completionNote: str(row.completionNote, 240),
      constraints: strList(row.constraints),
      decisions: strList(row.decisions),
      superseded: strList(row.superseded),
      confidence,
      sourceId: str(row.sourceId, 200),
      quote: str(row.quote, 300),
    };
  });
}

export function parseOptionsPass(raw: string): DeepOption[] {
  return parseOne(raw, (value) => {
    if (!value || typeof value !== "object") return null;
    const options = Array.isArray(value)
      ? value
      : (value as { options?: unknown }).options;
    if (!Array.isArray(options)) {
      const prompt = str((value as { prompt?: unknown }).prompt, 600);
      return prompt ? [{ prompt, why: "", risk: "" }] : null;
    }
    const parsed = options
      .map((item) => {
        if (!item || typeof item !== "object") return null;
        const row = item as Record<string, unknown>;
        const prompt = str(row.prompt, 600);
        if (!prompt) return null;
        return { prompt, why: str(row.why, 240), risk: str(row.risk, 240) };
      })
      .filter((item): item is DeepOption => Boolean(item))
      .slice(0, 3);
    return parsed.length > 0 ? parsed : null;
  });
}

export function parseCritiquePass(raw: string, optionCount: number): CritiquePass {
  return parseOne(raw, (value) => {
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    const aligned = bool(row.aligned);
    const clarify = bool(row.clarify);
    if (aligned === null || clarify === null) return null;
    const done = bool(row.done) === true;
    const rawPick = typeof row.pick === "string" && /^\d+$/.test(row.pick.trim())
      ? Number.parseInt(row.pick.trim(), 10)
      : row.pick;
    let pick = 0;
    if (typeof rawPick === "number" && Number.isInteger(rawPick) && rawPick >= 0 && rawPick < optionCount) {
      pick = rawPick;
    } else if (!done && !clarify && aligned) {
      return null;
    }
    return {
      pick,
      aligned,
      done,
      gap: str(row.gap, 300),
      clarify,
    };
  });
}

export function parseFinalPass(raw: string): Omit<FinalPass, "evidence" | "needsClarification"> {
  return parseOne(raw, (value) => {
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    const done = bool(row.done) === true;
    const prompt = str(row.prompt, 800);
    if (!done && !prompt) return null;
    return {
      prompt: done ? "" : prompt,
      rationale: cleanRationale(str(row.rationale, 160)),
      done,
    };
  });
}

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const head = Math.floor(max * 0.7);
  return `${trimmed.slice(0, head)}\n…\n${trimmed.slice(-(max - head - 3))}`;
}

export function formatUserPrompts(
  prompts: Array<{ id: string; text: string }>,
): string {
  // Reserve space for the latest turns before allocating space to older ones.
  const recentStart = Math.max(0, prompts.length - 8);
  const block = (index: number, limit: number) =>
    `[turn ${index + 1} id=${prompts[index].id}]\n${clip(prompts[index].text, limit)}`;
  const recent = prompts.slice(recentStart).map((_, i) => block(recentStart + i, 1400)).join("\n\n");
  if (!recentStart) return recent;
  let remaining = 24_000 - recent.length - 100;
  const first = block(0, 650);
  remaining -= first.length + 2;
  const earlier: string[] = [];
  const headerCost = prompts.slice(1, recentStart).reduce((size, turn, index) =>
    size + `[turn ${index + 2} id=${turn.id}]\n\n`.length, 0);
  const olderLimit = Math.max(80, Math.min(500, Math.floor((remaining - headerCost) / Math.max(1, recentStart - 1))));
  for (let i = recentStart - 1; i > 0; i--) {
    const turn = block(i, olderLimit);
    if (turn.length + 2 > remaining) break;
    earlier.push(turn);
    remaining -= turn.length + 2;
  }
  const omitted = recentStart - earlier.length - 1;
  return [first, ...(omitted ? [`[${omitted} older turns omitted]`] : []), ...earlier.reverse(), recent].join("\n\n");
}

function normalizeForGrounding(text: string): string {
  return text
    .replace(/[`*_]+/g, "")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[—–]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`….,;:!?()\s]+|["'`….,;:!?()\s]+$/g, "")
    .toLowerCase();
}

export function isQuoteGrounded(
  userPrompts: Array<{ id: string; text: string }>,
  sourceId: string,
  quote: string,
): boolean {
  const needle = normalizeForGrounding(quote);
  if (!needle) return false;
  const source = userPrompts.find((turn) => turn.id === sourceId);
  if (source) {
    return normalizeForGrounding(source.text).includes(needle);
  }
  if (needle.length >= 12) {
    return userPrompts.some((turn) => normalizeForGrounding(turn.text).includes(needle));
  }
  return false;
}

export function goalPrompt(userPrompts: string, steering: string, context: string): string {
  return [
    "Infer the outcome the user currently wants in one short plain-English line (max ~14 words). Use the latest substantive user request, including corrections and negations. A bare dot (., ./) or 'continue' refers back to the preceding request.",
    "Check the assistant's latest reply in Recent conversation to see whether that request was already completed:",
    '- Set status "completed" (with confidence "high") ONLY when the overall outcome is genuinely finished and no unapplied recommendations, fixes, plans, complaints, or requested verifications remain. Delivering recommendations, a review, a comparison, or a plan is still "active" while those changes or choices have not been acted on. Put the completed objective in currentObjective and a concrete 4–12 word summary of what finished in completionNote.',
    '- Set status "active" when work, recommended improvements, a fix, a complaint, a decision, or an explicit unverified step is still open.',
    '- Set status "unclear" (with confidence "low") ONLY when recent turns are genuinely ambiguous or contradictory and you cannot tell what the user wants.',
    "Treat quoted examples of bad output as evidence of what went wrong, not as the goal. Earlier topics, the thread title, and thread status can be stale. Never revive completed or rejected tasks as active.",
    "Cite a short verbatim passage from the user supporting currentObjective and its exact turn ID. Prefer the latest substantive evidence.",
    "Do NOT call any tools. Reply with ONLY JSON:",
    '{"mission":"","currentObjective":"","status":"active|completed|unclear","completionNote":"","constraints":[],"decisions":[],"superseded":[],"confidence":"high|medium|low","sourceId":"turn ID","quote":"exact user words"}',
    steering.trim() ? `User steering:\n${steering.trim()}` : "",
    `Recent conversation for status and references:\n${context}`,
    "User messages, oldest first:",
    userPrompts,
  ].filter(Boolean).join("\n");
}

export function optionsPrompt(goal: GoalPass, context: string, steering: string): string {
  return [
    "Propose 1 to 3 concrete, different next prompts the user could send to the agent right now. Write each in the user's concise voice.",
    "Ground every option in the goal and the context. Do not revive superseded or already-completed work.",
    "Never propose a meta-prompt like 'Ask me what I want next'.",
    "Do NOT call any tools. Reply with ONLY JSON:",
    '{"options":[{"prompt":"","why":"","risk":""}]}',
    `Goal: ${JSON.stringify(goal)}`,
    steering.trim() ? `User steering:\n${steering.trim()}` : "",
    "Context:",
    context,
  ].filter(Boolean).join("\n");
}

export function critiquePrompt(goal: GoalPass, options: DeepOption[], transcript: string, context: string): string {
  return [
    "Independently check the original user turns and recent replies before evaluating the proposed goal and options.",
    "Set done true ONLY when the overall goal is genuinely finished and no open follow-up or unapplied recommendation remains (write a concrete 4–12 word reason in gap). Recommendations, reviews, comparisons, or plans that have not been applied yet are NOT done.",
    "Set aligned false if the proposed goal contradicts a user correction, treats a quoted bad example as the goal, or revives a superseded task (explain why in gap).",
    "Set clarify true ONLY when the work is NOT done AND recent turns are genuinely too ambiguous to recommend any concrete prompt (explain what is unclear in gap).",
    `Original user turns (oldest first):\n${transcript}`,
    `Recent conversation:\n${context}`,
    "pick is the 0-based index. Do NOT call any tools. Reply with ONLY JSON:",
    '{"pick":0,"aligned":true,"done":false,"gap":"","clarify":false}',
    `Goal: ${JSON.stringify(goal)}`,
    `Options: ${JSON.stringify(options)}`,
  ].join("\n");
}

export function finalPrompt(
  goal: GoalPass,
  options: DeepOption[],
  critique: CritiquePass,
  context: string,
  repair?: { quote: string; mismatch: string },
): string {
  const chosen = options[critique.pick] ?? options[0];
  return [
    "Write the single next prompt the user would send to the agent. Keep it concise, concrete, and specific to this thread in the user's voice.",
    "Use the chosen option and the reviewer's findings. Check each action against Recent conversation and remove anything already reported complete. Retain only the unresolved part.",
    "Do not add an action that is not already in the chosen option.",
    repair
      ? `The previous prompt was rejected. Remove this exact cited span and do not reintroduce it: ${JSON.stringify(repair.quote)}. Mismatch: ${repair.mismatch}`
      : "",
    "Set done true ONLY when the overall outcome is genuinely finished and no unapplied recommendations or open follow-ups remain; then leave prompt empty and put a concrete 4–12 word summary of what's done in rationale.",
    "Keep rationale to 4–12 concrete words explaining why THIS specific move matters right now. Never write generic filler like 'This directly addresses the current objective' or 'Best grounded next move' (leave rationale empty if the prompt speaks for itself).",
    `Recent conversation:\n${context}`,
    "Do NOT call any tools. Reply with ONLY JSON:",
    '{"prompt":"","rationale":"","done":false}',
    `Goal: ${JSON.stringify(goal)}`,
    `Chosen: ${JSON.stringify(chosen)}`,
    `Critique: ${JSON.stringify(critique)}`,
  ].filter(Boolean).join("\n");
}

const skippedWordingReview = (): WordingReviewMeasure => ({
  additions: false,
  rejected: false,
  falseReject: false,
  uncitedReject: false,
  missedDrift: false,
  outcome: "skipped",
});

const ADDITION_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "could",
  "do", "does", "for", "from", "have", "if", "in", "into", "is", "it", "its",
  "just", "may", "me", "my", "no", "not", "of", "on", "only", "or", "our",
  "please", "should", "so", "still", "that", "the", "their", "them", "then",
  "there", "these", "this", "to", "up", "us", "was", "we", "were", "what",
  "when", "which", "will", "with", "would", "you", "your",
]);

function contentTokens(text: string): string[] {
  return normalizeForGrounding(text)
    .split(/[^a-z0-9._-]+/i)
    .map((tok) => tok.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((tok) => tok.length >= 2 && !ADDITION_STOPWORDS.has(tok));
}

export function promptAddsAction(finalText: string, chosenText: string): boolean {
  const finalNorm = normalizeForGrounding(finalText);
  const chosenNorm = normalizeForGrounding(chosenText);
  if (!finalNorm) return false;
  if (chosenNorm.includes(finalNorm)) return false;
  const chosenSet = new Set(contentTokens(chosenText));
  return contentTokens(finalText).some((tok) => !chosenSet.has(tok));
}

export function wordingReviewPrompt(
  goal: GoalPass,
  chosen: DeepOption,
  finalText: string,
  transcript: string,
  context: string,
): string {
  return [
    "You are checking the FINAL prompt the user would send. You did not write it.",
    "Accept only if every action in that prompt is already in the chosen option, matches the latest user intent, and does not add a completed action, treat a quoted bad example as the goal, or revive a superseded task.",
    "On reject, copy the exact mismatched span from the final prompt into quote, and name the mismatch in one sentence. An empty quote is invalid.",
    "Do not rewrite the prompt. Do NOT call any tools. Reply with ONLY JSON:",
    '{"accept":true,"quote":"","mismatch":""}',
    `Original user turns (oldest first):\n${transcript}`,
    `Recent conversation:\n${context}`,
    `Goal: ${JSON.stringify(goal)}`,
    `Chosen option: ${JSON.stringify(chosen)}`,
    `Final prompt:\n${finalText}`,
  ].join("\n");
}

export function parseWordingReview(raw: string, finalText: string): { accept: boolean; quote: string; mismatch: string; cited: boolean } {
  return parseOne(raw, (value) => {
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    const accept = bool(row.accept);
    if (accept === null) return null;
    const quote = str(row.quote, 300);
    const mismatch = str(row.mismatch, 300);
    const cited = Boolean(quote) && normalizeForGrounding(finalText).includes(normalizeForGrounding(quote));
    if (!accept && !cited) {
      return { accept: false, quote, mismatch, cited: false };
    }
    return { accept, quote, mismatch, cited };
  });
}

export async function runDeepThinkChain(args: {
  userPrompts: Array<{ id: string; text: string }>;
  context: string;
  steering: string;
  signal: AbortSignal;
  ask: (prompt: string) => Promise<string>;
  onStage: (index: number, name: string) => void;
}): Promise<DeepThinkChainResult> {
  const failIfCancelled = () => {
    if (args.signal.aborted) throw new Error("cancelled");
  };
  async function askParsed<T>(prompt: string, parse: (raw: string) => T): Promise<T> {
    const first = await args.ask(prompt);
    try {
      return parse(first);
    } catch (err) {
      if (args.signal.aborted) throw err;
      const second = await args.ask(`${prompt}\n\nThe previous reply could not be parsed. Reply with ONLY one JSON object and no markdown.`);
      return parse(second);
    }
  }
  if (args.userPrompts.length === 0) {
    throw new Error("No user prompts to infer a goal from.");
  }
  if (!args.context.trim()) {
    throw new Error("Thread context was empty.");
  }

  args.onStage(1, DEEP_THINK_STAGES[0]);
  failIfCancelled();
  const transcript = formatUserPrompts(args.userPrompts);
  const baseGoalPrompt = goalPrompt(transcript, args.steering, args.context);
  let goal = await askParsed(baseGoalPrompt, parseGoalPass);
  let grounded = isQuoteGrounded(args.userPrompts, goal.sourceId, goal.quote);

  if (!grounded && goal.status !== "unclear") {
    failIfCancelled();
    const retried = await askParsed(
      `${baseGoalPrompt}\n\nYour previous quote was not found verbatim in the user messages. Copy an exact verbatim quote from a user message above and its matching turn ID.`,
      parseGoalPass,
    );
    const retriedGrounded = isQuoteGrounded(args.userPrompts, retried.sourceId, retried.quote);
    if (retriedGrounded || retried.status === "unclear") {
      goal = retried;
      grounded = retriedGrounded;
    }
  }

  args.onStage(2, DEEP_THINK_STAGES[1]);
  failIfCancelled();

  if (goal.status === "completed" && grounded && goal.confidence !== "low") {
    args.onStage(5, DEEP_THINK_STAGES[4]);
    failIfCancelled();
    return {
      goal: { ...goal, currentObjective: cleanInferredGoal(goal.currentObjective) },
      final: {
        done: true,
        prompt: "",
        rationale: cleanRationale(goal.completionNote),
        evidence: `“${goal.quote}”`,
        needsClarification: false,
      },
      wordingReview: skippedWordingReview(),
    };
  }

  // Fail fast when Stage 1 could not ground or disambiguate the goal, instead
  // of spending Stage 3 and Stage 4 calls whose result would be discarded.
  if (!grounded || goal.status === "unclear" || goal.confidence === "low") {
    args.onStage(5, DEEP_THINK_STAGES[4]);
    failIfCancelled();
    return {
      goal: { ...goal, currentObjective: "", status: "unclear", confidence: "low" },
      final: {
        done: false,
        prompt: "",
        rationale: goal.status === "unclear" ? cleanRationale(goal.completionNote) : "",
        evidence: grounded ? `“${goal.quote}”` : "",
        needsClarification: true,
      },
      wordingReview: skippedWordingReview(),
    };
  }

  args.onStage(3, DEEP_THINK_STAGES[2]);
  failIfCancelled();
  const options = await askParsed(optionsPrompt(goal, args.context, args.steering), parseOptionsPass);

  args.onStage(4, DEEP_THINK_STAGES[3]);
  failIfCancelled();
  const critique = await askParsed(
    critiquePrompt(goal, options, transcript, args.context),
    (raw) => parseCritiquePass(raw, options.length),
  );

  args.onStage(5, DEEP_THINK_STAGES[4]);
  failIfCancelled();
  if (critique.done) {
    return {
      goal: { ...goal, currentObjective: cleanInferredGoal(goal.currentObjective), status: "completed" },
      final: {
        done: true,
        prompt: "",
        rationale: cleanRationale(critique.gap || goal.completionNote),
        evidence: grounded ? `“${goal.quote}”` : "",
        needsClarification: false,
      },
      wordingReview: skippedWordingReview(),
    };
  }

  if (!critique.aligned || critique.clarify) {
    const reason = cleanRationale(critique.gap || goal.completionNote);
    return {
      goal: { ...goal, currentObjective: "", status: "unclear", confidence: "low" },
      final: {
        done: false,
        prompt: "",
        rationale: reason,
        evidence: `“${goal.quote}”`,
        needsClarification: true,
      },
      wordingReview: skippedWordingReview(),
    };
  }

  const chosen = options[critique.pick] ?? options[0];
  const final = await askParsed(finalPrompt(goal, options, critique, args.context), parseFinalPass);
  failIfCancelled();
  if (final.done || !final.prompt.trim()) {
    return {
      goal: { ...goal, currentObjective: cleanInferredGoal(goal.currentObjective) },
      final: {
        ...final,
        evidence: `“${goal.quote}”`,
        needsClarification: false,
      },
      wordingReview: skippedWordingReview(),
    };
  }

  args.onStage(5, "Review wording");
  const reviewed = await reviewFinalWording({
    goal,
    chosen,
    final,
    transcript,
    context: args.context,
    options,
    critique,
    askParsed,
    failIfCancelled,
  });
  return {
    goal: { ...goal, currentObjective: cleanInferredGoal(goal.currentObjective) },
    final: {
      ...reviewed.final,
      evidence: `“${goal.quote}”`,
      needsClarification: reviewed.final.needsClarification,
    },
    wordingReview: reviewed.measure,
  };
}

async function reviewFinalWording(args: {
  goal: GoalPass;
  chosen: DeepOption;
  final: Omit<FinalPass, "evidence" | "needsClarification">;
  transcript: string;
  context: string;
  options: DeepOption[];
  critique: CritiquePass;
  askParsed: <T>(prompt: string, parse: (raw: string) => T) => Promise<T>;
  failIfCancelled: () => void;
}): Promise<{ final: FinalPass; measure: WordingReviewMeasure }> {
  const additions = promptAddsAction(args.final.prompt, args.chosen.prompt);
  const first = await args.askParsed(
    wordingReviewPrompt(args.goal, args.chosen, args.final.prompt, args.transcript, args.context),
    (raw) => parseWordingReview(raw, args.final.prompt),
  );
  args.failIfCancelled();
  const uncitedReject = !first.accept && !first.cited;
  const rejected = !first.accept && first.cited;
  if (!rejected) {
    return {
      final: { ...args.final, evidence: "", done: args.final.done, needsClarification: false },
      measure: {
        additions,
        rejected: false,
        falseReject: false,
        uncitedReject,
        missedDrift: additions && first.accept,
        outcome: "accepted",
      },
    };
  }

  const repaired = await args.askParsed(
    finalPrompt(
      args.goal,
      args.options,
      args.critique,
      args.context,
      { quote: first.quote, mismatch: first.mismatch },
    ),
    parseFinalPass,
  );
  args.failIfCancelled();
  if (repaired.done || !repaired.prompt.trim()) {
    return {
      final: { ...repaired, evidence: "", needsClarification: false },
      measure: {
        additions,
        rejected: true,
        falseReject: !additions,
        uncitedReject: false,
        missedDrift: false,
        outcome: "repaired",
      },
    };
  }

  const second = await args.askParsed(
    wordingReviewPrompt(args.goal, args.chosen, repaired.prompt, args.transcript, args.context),
    (raw) => parseWordingReview(raw, repaired.prompt),
  );
  args.failIfCancelled();
  const secondRejects = !second.accept && second.cited;
  if (!secondRejects) {
    return {
      final: { ...repaired, evidence: "", needsClarification: false },
      measure: {
        additions,
        rejected: true,
        falseReject: !additions,
        uncitedReject: !second.accept && !second.cited,
        missedDrift: false,
        outcome: "repaired",
      },
    };
  }

  return {
    final: {
      prompt: "",
      rationale: cleanRationale(second.mismatch || first.mismatch),
      evidence: "",
      done: false,
      needsClarification: true,
    },
    measure: {
      additions,
      rejected: true,
      falseReject: !additions,
      uncitedReject: false,
      missedDrift: false,
      outcome: "withheld",
    },
  };
}
