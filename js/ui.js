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
  bar.style.width = `${stats.percent.toFixed(2)}%`;

  const progressTrack = bar.parentElement;
  progressTrack.setAttribute('aria-valuenow', String(Math.round(stats.percent)));

  const note = document.getElementById('stat-storage-note');
  if (stats.quotaBytes) {
    const totalBrowser = stats.browserUsageBytes !== null
      ? `Total origin usage: ${formatBytes(stats.browserUsageBytes)} of ${formatBytes(stats.quotaBytes)}.`
      : `Browser origin limit: ${formatBytes(stats.quotaBytes)}.`;
    note.textContent = `${totalBrowser} Cloud R2 storage will connect in Phase 2.`;
  } else {
    note.textContent = 'Browser quota estimate not exposed on this device. Cloud R2 connects in Phase 2.';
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
  metaEl.textContent = `${item.width}×${item.height} • ${formatBytes(item.originalSize)}`;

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

  // Recent Uploads (latest 4)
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

  // Full Gallery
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

export function openDetailModal(item) {
  revokeModalUrl();
  const modal = document.getElementById('detail-modal');
  const img = document.getElementById('modal-preview-img');

  activeModalUrl = URL.createObjectURL(item.previewBlob || item.thumbBlob);
  img.src = activeModalUrl;
  img.alt = item.name;

  document.getElementById('modal-filename').textContent = item.name;
  document.getElementById('modal-meta-dims').textContent = `${item.width} × ${item.height} px`;
  document.getElementById('modal-meta-size').textContent = formatBytes(item.originalSize);
  document.getElementById('modal-meta-cached').textContent = formatBytes(item.cachedSize);
  document.getElementById('modal-meta-type').textContent = item.type;
  document.getElementById('modal-meta-date').textContent = new Date(item.createdAt).toLocaleString();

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
    barEl.style.width = '0%';
    return;
  }

  wrap.classList.remove('hidden');
  textEl.textContent = text;
  percentEl.textContent = `${Math.round(percent)}%`;
  barEl.style.width = `${Math.round(percent)}%`;
}
