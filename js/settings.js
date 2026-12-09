const SETTINGS_KEY = 'imagevault_settings_v1';

const DEFAULT_SETTINGS = {
  perfMode: false,
  thumbQuality: 0.75,
  galleryView: 'grid'
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      perfMode: Boolean(parsed.perfMode),
      thumbQuality: [0.85, 0.75, 0.6].includes(Number(parsed.thumbQuality))
        ? Number(parsed.thumbQuality)
        : DEFAULT_SETTINGS.thumbQuality,
      galleryView: parsed.galleryView === 'list' ? 'list' : 'grid'
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(nextSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
  } catch {
    // Ignore storage quota exceptions for small preferences
  }
}

export function applyPerformanceMode(enabled) {
  document.body.classList.toggle('perf-mode', Boolean(enabled));
}
