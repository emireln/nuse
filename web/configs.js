export function readSelections(payload, knownIds) {
  const raw = Array.isArray(payload) ? payload
    : typeof payload === 'string' ? [payload]
    : Array.isArray(payload?.selections) ? payload.selections
    : payload && typeof payload === 'object' && 'WPFInstall' in payload
      ? Object.entries(payload)
        .filter(([key]) => /^WPF(Install|Tweaks|Toggle|Feature|Appx)/.test(key))
        .flatMap(([, value]) => Array.isArray(value) ? value : [value])
      : null;
  if (!raw || !raw.length || raw.length > 500 ||
      raw.some(id => typeof id !== 'string' || !knownIds.has(id))) {
    throw new Error('importInvalid');
  }
  return [...new Set(raw)];
}

export function applyFilters(items, section, category, query, title) {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return items.filter(item => item.section === section &&
    (!category || item.category === category) &&
    words.every(word => `${title(item)} ${item.title} ${item.winget ?? ''} ${item.choco ?? ''}`.toLocaleLowerCase().includes(word)));
}
