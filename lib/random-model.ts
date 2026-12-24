export const RANDOM_MODEL_LABEL = "Random";

export const RANDOM_MODEL_SELECTION = {
  providerId: "random",
  model: RANDOM_MODEL_LABEL,
  reasoningLevel: null,
} as const;

export function isRandomModel(selection: { providerId: string }): boolean {
  return selection.providerId.trim() === RANDOM_MODEL_SELECTION.providerId;
}
