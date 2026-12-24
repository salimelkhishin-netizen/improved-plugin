/** One model line for an enhance result. Preferred is the name alone; a fallback appends `(fallback)` once. */
export function enhanceModelLine(modelLabel: string, usedFallback: boolean): string {
  const name = modelLabel.replace(/\s*\(fallback\)\s*$/i, "").trim();
  return usedFallback ? `${name} (fallback)` : name;
}

export function enhanceModelHeader(usedFallback: boolean): {
  showSettingsPicker: boolean;
  showGeneratedModel: boolean;
} {
  return {
    showSettingsPicker: !usedFallback,
    showGeneratedModel: usedFallback,
  };
}
