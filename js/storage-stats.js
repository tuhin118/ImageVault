export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, exp);
  return `${value >= 10 || exp === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exp]}`;
}

export async function calculateRealStorageStats(items) {
  const localUsedBytes = items.reduce((sum, item) => sum + (item.cachedSize || 0), 0);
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
    localUsedBytes,
    count,
    quotaBytes,
    browserUsageBytes,
    percent
  };
}
