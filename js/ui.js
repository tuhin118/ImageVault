import { formatBytes } from './storage-stats.js';

const activeThumbUrls = new Set();
let activeModalUrl = null;

function revokeThumbUrls() {
  for (const url of activeThumbUrls) {
    URL.revokeObjectURL(url);
  }
  activeThumbUrls.clear();
}

export function revokeModalUrl() {
  if (activeModalUrl) {
    URL.revokeObjectURL(activeModalUrl);
    activeModalUrl = null;
  }
}

export function showToast(message, isError = false) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = isError ? 'toast toast-error' : 'toast';
  toast.textContent = message;
  container.appendChild(toast);

  window.setTimeout(() => {
    toast.remove();
  }, 3400);
}

export function updateNetworkBadge() {
  const badge = document.getElementById('network-badge');
  const text = document.getElementById('network-text');
  const online = navigator.onLine;
  badge.className = `status-pill ${online ? 'status-online' : 'status-offline'}`;
  text.textContent = online ? 'Online' : 'Offline Ready';
}

export function renderStorageStats(stats) {
  document.getElementById('stat-local-used').textContent = formatBytes(stats.localUsedBytes);
  document.getElementById('stat-local-count').textContent = String(stats.count);
  document.getElementById('stat-browser-quota').textContent = stats.quotaBytes
    ? formatBytes(stats.quotaBytes)
    : 'Unavailable';

  const bar = document.getElementById('stat-storage-bar');
  bar.value = Number(stats.percent.toFixed(2));

  const note = document.getElementById('stat-storage-note');
  const breakdown = `Originals: ${formatBytes(stats.originalBytes)} • Previews/Thumbs: ${formatBytes(stats.derivativeBytes)}.`;
  if (stats.quotaBytes) {
    const totalBrowser = stats.browserUsageBytes !== null
      ? `Origin usage: ${formatBytes(stats.browserUsageBytes)} / ${formatBytes(stats.quotaBytes)}.`
      : `Browser quota: ${formatBytes(stats.quotaBytes)}.`;
    note.textContent = `${breakdown} ${totalBrowser}`;
  } else {
    note.textContent = breakdown;
  }
}

function createMediaCard(item, onSelectItem) {
  const card = document.createElement('article');
  card.className = 'media-card';
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `Inspect ${item.name}`);

  const thumbWrap = document.createElement('div');
  thumbWrap.className = 'media-thumb-wrap';

  const img = document.createElement('img');
  img.className = 'media-thumb';
  img.alt = item.name;
  img.loading = 'lazy';
  img.decoding = 'async';

  const thumbUrl = URL.createObjectURL(item.thumbBlob);
  activeThumbUrls.add(thumbUrl);
  img.src = thumbUrl;

  thumbWrap.appendChild(img);

  const info = document.createElement('div');
  info.className = 'media-info';

  const nameEl = document.createElement('span');
  nameEl.className = 'media-name';
  nameEl.textContent = item.name;

  const metaEl = document.createElement('span');
  metaEl.className = 'media-meta';
  const gifPrefix = item.isAnimatedGif ? 'GIF • ' : '';
  metaEl.textContent = `${gifPrefix}${item.width}×${item.height} • ${formatBytes(item.originalSize)}`;

  info.append(nameEl, metaEl);
  card.append(thumbWrap, info);

  const openHandler = () => onSelectItem(item);
  card.addEventListener('click', openHandler);
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openHandler();
    }
  });

  return card;
}

export function renderMediaCollections(items, searchQuery, layoutMode, onSelectItem) {
  revokeThumbUrls();

  const recentGrid = document.getElementById('recent-grid');
  const recentEmpty = document.getElementById('recent-empty');
  recentGrid.textContent = '';

  const recentItems = items.slice(0, 4);
  if (recentItems.length === 0) {
    recentEmpty.classList.remove('hidden');
    recentGrid.classList.add('hidden');
  } else {
    recentEmpty.classList.add('hidden');
    recentGrid.classList.remove('hidden');
    const frag = document.createDocumentFragment();
    for (const item of recentItems) {
      frag.appendChild(createMediaCard(item, onSelectItem));
    }
    recentGrid.appendChild(frag);
  }

  const galleryGrid = document.getElementById('gallery-grid');
  const galleryEmpty = document.getElementById('gallery-empty');
  const countLabel = document.getElementById('gallery-count-label');
  const toggleBtn = document.getElementById('btn-toggle-layout');

  const query = searchQuery.trim().toLowerCase();
  const filtered = query
    ? items.filter((item) => item.name.toLowerCase().includes(query))
    : items;

  countLabel.textContent = `${filtered.length} ${filtered.length === 1 ? 'item' : 'items'} stored locally`;
  galleryGrid.classList.toggle('is-list', layoutMode === 'list');
  toggleBtn.textContent = layoutMode === 'list' ? 'Grid View' : 'List View';

  galleryGrid.textContent = '';
  if (filtered.length === 0) {
    galleryEmpty.classList.remove('hidden');
    galleryGrid.classList.add('hidden');
  } else {
    galleryEmpty.classList.add('hidden');
    galleryGrid.classList.remove('hidden');
    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      frag.appendChild(createMediaCard(item, onSelectItem));
    }
    galleryGrid.appendChild(frag);
  }
}

export function openDetailModal(item, displayBlob) {
  revokeModalUrl();
  const modal = document.getElementById('detail-modal');
  const img = document.getElementById('modal-preview-img');

  const blobToShow = displayBlob || item.thumbBlob;
  activeModalUrl = URL.createObjectURL(blobToShow);
  img.src = activeModalUrl;
  img.alt = item.name;

  const originalSuffix = item.originalStored === false ? ' (v1 legacy)' : ' (Intact)';
  const derivativeBytes = typeof item.thumbSize === 'number'
    ? item.thumbSize + (item.previewSize || 0)
    : (item.cachedSize || 0);

  document.getElementById('modal-filename').textContent = item.name;
  document.getElementById('modal-meta-dims').textContent = `${item.width} × ${item.height} px`;
  document.getElementById('modal-meta-size').textContent = `${formatBytes(item.originalSize)}${originalSuffix}`;
  document.getElementById('modal-meta-cached').textContent = formatBytes(derivativeBytes);
  document.getElementById('modal-meta-type').textContent = item.isAnimatedGif
    ? `${item.type} • Animated Original`
    : `${item.type} • 1080px Preview`;
  document.getElementById('modal-meta-date').textContent = new Date(item.createdAt).toLocaleString();

  const urlInput = document.getElementById('modal-cloud-url-input');
  const copyBtn = document.getElementById('btn-copy-cloud-link');
  const copyBadge = document.getElementById('modal-copy-badge');
  if (item.cloudUrl) {
    urlInput.value = item.cloudUrl;
    copyBtn.disabled = false;
    copyBadge.textContent = 'Published • 1h Share Link';
  } else {
    urlInput.value = 'Publish staged images to receive a real 1h share URL';
    copyBtn.disabled = true;
    copyBadge.textContent = 'Local Only • Publish to generate 1h link';
  }

  modal.classList.remove('hidden');
  document.getElementById('btn-close-modal').focus();
}

export function closeDetailModal() {
  const modal = document.getElementById('detail-modal');
  const img = document.getElementById('modal-preview-img');
  img.removeAttribute('src');
  revokeModalUrl();
  modal.classList.add('hidden');
}

export function setUploadProgress(visible, text = '', percent = 0) {
  const wrap = document.getElementById('upload-progress-wrap');
  const textEl = document.getElementById('upload-progress-text');
  const percentEl = document.getElementById('upload-progress-percent');
  const barEl = document.getElementById('upload-progress-bar');

  if (!visible) {
    wrap.classList.add('hidden');
    barEl.value = 0;
    return;
  }

  const rounded = Math.max(0, Math.min(100, Math.round(percent)));
  wrap.classList.remove('hidden');
  textEl.textContent = text;
  percentEl.textContent = `${rounded}%`;
  barEl.value = rounded;
}

export function showUpdateBanner(message, allowManualReload = true) {
  const banner = document.getElementById('sw-update-banner');
  const msgEl = document.getElementById('sw-update-message');
  const reloadBtn = document.getElementById('btn-apply-update');

  msgEl.textContent = message;
  reloadBtn.disabled = !allowManualReload;
  banner.classList.remove('hidden');
}
