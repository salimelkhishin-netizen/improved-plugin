export const OPERATOR_VALUE_PARAGRAPHS = [
  "Cognitive Amplifier prepares a suggested next action after every thread update (Next Step) and cleans up rough drafts before you send them (Prompt Enhancer).",
  "Human judgment shifts throughout the day with sleep, hunger, stress, and hours of screen fatigue, and rushed prompts are where most avoidable mistakes happen. Keeping a strong model's suggestion ready in front of you raises the floor on those turns because the model brings the same focus late in the afternoon as it does first thing in the morning.",
  "Instead of writing every follow-up from scratch, you start by reviewing a concrete option. You can send it as-is, edit the wording, or ignore it and write your own message whenever you want to steer differently.",
  "The practical benefit is a steadier baseline across long work sessions: fewer unforced errors, less friction keeping threads moving, and a straightforward guardrail when your attention is stretched thin.",
] as const;

export const OPERATOR_VALUE_POST = OPERATOR_VALUE_PARAGRAPHS.join("\n\n");
