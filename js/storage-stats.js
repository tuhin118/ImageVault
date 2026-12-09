export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 10 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exp]}`;
}

export async function calculateRealStorageStats(items) {
  let originalBytes = 0;
  let derivativeBytes = 0;

  for (const item of items) {
    if (item.originalStored !== false) {
      originalBytes += item.originalSize || 0;
    }
    derivativeBytes += (item.thumbSize ?? 0) + (item.previewSize ?? item.cachedSize ?? 0);
  }

  // Avoid double-counting legacy v1 items where thumbSize wasn't tracked separately
  const normalizedDerivativeBytes = items.reduce((sum, item) => {
    if (typeof item.thumbSize === 'number') {
      return sum + item.thumbSize + (item.previewSize || 0);
    }
    return sum + (item.cachedSize || 0);
  }, 0);

  const localUsedBytes = originalBytes + normalizedDerivativeBytes;
  const count = items.length;

  let quotaBytes = null;
  let browserUsageBytes = null;

  if (navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const estimate = await navigator.storage.estimate();
      if (typeof estimate.quota === 'number' && estimate.quota > 0) {
        quotaBytes = estimate.quota;
      }
      if (typeof estimate.usage === 'number') {
        browserUsageBytes = estimate.usage;
      }
    } catch {
      // Fallback safely when browser blocks quota inspection
    }
  }

  const percent = quotaBytes && localUsedBytes > 0
    ? Math.min(100, Math.max(0.5, (localUsedBytes / quotaBytes) * 100))
    : 0;

  return {
    originalBytes,
    derivativeBytes: normalizedDerivativeBytes,
    localUsedBytes,
    count,
    quotaBytes,
    browserUsageBytes,
    percent
  };
}
