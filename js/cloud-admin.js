import { getAllStagedImages, getOriginalBlob } from './db.js';
import { formatBytes } from './storage-stats.js';
import { showToast, setUploadProgress } from './ui.js';

const HOURLY_LIMIT_MB = 100;

const cloudAdminState = {
  usage: {
    usedBytes: 0,
    limitBytes: 100 * 1024 * 1024,
    remainingBytes: 100 * 1024 * 1024
  },
  isAdmin: false,
  isUploadingToCloud: false,
  lastShareUrl: null
};

function formatMegabytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 10) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

async function apiJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || !payload?.ok) {
    const message = payload?.error?.message || `Request failed (${response.status})`;
    const error = new Error(message);
    error.status = response.status;
    error.code = payload?.error?.code || 'REQUEST_FAILED';
    throw error;
  }
  return payload.data;
}

export function isAdminAuthenticated() {
  return cloudAdminState.isAdmin;
}

export function getLastPublishedShareUrl() {
  return cloudAdminState.lastShareUrl;
}

export function renderHourlyUsage(usage) {
  cloudAdminState.usage = usage;
  const usedText = formatMegabytes(usage.usedBytes);
  const remainingText = formatMegabytes(usage.remainingBytes);

  document.getElementById('hourly-usage-text').textContent = `Hourly Usage: ${usedText} / ${HOURLY_LIMIT_MB} MB`;
  document.getElementById('cloud-usage-remaining-badge').textContent = `Remaining: ${remainingText}`;
}

export async function refreshHourlyUsage() {
  if (!navigator.onLine) return;
  try {
    const data = await apiJson('./api/usage', { method: 'GET' });
    if (data?.usage) {
      renderHourlyUsage(data.usage);
    }
  } catch {
    // Keep last known/default display cleanly if offline or API unreachable
  }
}

function updateAdminHeaderUI() {
  const entryBtn = document.getElementById('btn-admin-entry');
  const logoutBtn = document.getElementById('btn-admin-logout');
  if (cloudAdminState.isAdmin) {
    entryBtn.textContent = 'Admin Panel';
    logoutBtn.classList.remove('hidden');
  } else {
    entryBtn.textContent = 'Admin Login';
    logoutBtn.classList.add('hidden');
  }
}

function openAdminLoginModal() {
  const modal = document.getElementById('admin-login-modal');
  const errorEl = document.getElementById('admin-login-error');
  const input = document.getElementById('admin-code-input');
  errorEl.classList.add('hidden');
  errorEl.textContent = '';
  input.value = '';
  modal.classList.remove('hidden');
  input.focus();
}

function closeAdminLoginModal() {
  const modal = document.getElementById('admin-login-modal');
  document.getElementById('admin-code-input').value = '';
  modal.classList.add('hidden');
}

function renderAdminOverview(data) {
  const { overview, system } = data;
  document.getElementById('admin-stat-albums').textContent =
    `${overview.totalAlbums} (D:${overview.draftAlbums} P:${overview.publishedAlbums} R:${overview.revokedAlbums})`;
  document.getElementById('admin-stat-images').textContent = String(overview.totalImages);
  document.getElementById('admin-stat-storage').textContent = formatBytes(overview.totalStoredBytes);
  document.getElementById('admin-stat-hourly').textContent = formatBytes(overview.hourlyWindowBytes);
  document.getElementById('admin-stat-expired').textContent =
    `${overview.expiredPendingCleanupAlbums} / ${overview.cleanupFailedAlbums}`;
  document.getElementById('admin-stat-system').textContent =
    `${system.bindings.d1Database ? 'OK' : 'NO'} / ${system.bindings.r2Bucket ? 'OK' : 'NO'}`;
  document.getElementById('admin-system-meta').textContent =
    `Env: ${system.environment} • Server UTC: ${new Date(overview.serverTimeUtc).toLocaleString()}`;
}

function renderAdminAlbums(albums, onRefresh) {
  const listEl = document.getElementById('admin-albums-list');
  const emptyEl = document.getElementById('admin-albums-empty');
  listEl.textContent = '';

  if (!albums || albums.length === 0) {
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  const frag = document.createDocumentFragment();
  for (const alb of albums) {
    const row = document.createElement('div');
    row.className = 'admin-row';

    const info = document.createElement('div');
    info.className = 'admin-row-info';

    const title = document.createElement('span');
    title.className = 'admin-row-title';
    title.textContent = `${alb.id} • ${alb.status.toUpperCase()}${alb.isExpired ? ' (EXPIRED)' : ''}`;

    const sub = document.createElement('span');
    sub.className = 'admin-row-sub';
    const expText = alb.expiresAt ? new Date(alb.expiresAt).toLocaleString() : 'Not published';
    sub.textContent = `Images: ${alb.imageCount} (${formatBytes(alb.totalBytes)}) • Expires: ${expText} • Cleanup: ${alb.cleanupStatus} (${alb.cleanupAttempts})`;

    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'admin-row-actions';

    if (alb.status === 'published') {
      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn btn-secondary btn-sm';
      revokeBtn.textContent = 'Revoke';
      revokeBtn.addEventListener('click', async () => {
        revokeBtn.disabled = true;
        try {
          await apiJson(`./api/admin/albums/${encodeURIComponent(alb.id)}/revoke`, { method: 'POST' });
          showToast('Album share revoked.');
          await onRefresh();
        } catch (err) {
          showToast(err.message, true);
          revokeBtn.disabled = false;
        }
      });
      actions.appendChild(revokeBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger btn-sm';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true;
      try {
        await apiJson(`./api/admin/albums/${encodeURIComponent(alb.id)}`, { method: 'DELETE' });
        showToast('Album and R2 objects deleted.');
        await onRefresh();
      } catch (err) {
        showToast(err.message, true);
        delBtn.disabled = false;
      }
    });
    actions.appendChild(delBtn);

    row.append(info, actions);
    frag.appendChild(row);
  }
  listEl.appendChild(frag);
}

function renderAdminImages(images, onRefresh) {
  const listEl = document.getElementById('admin-images-list');
  const emptyEl = document.getElementById('admin-images-empty');
  listEl.textContent = '';

  if (!images || images.length === 0) {
    emptyEl.classList.remove('hidden');
    return;
  }
  emptyEl.classList.add('hidden');

  const frag = document.createDocumentFragment();
  for (const img of images) {
    const card = document.createElement('article');
    card.className = 'admin-image-card';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'media-thumb-wrap';

    const imageEl = document.createElement('img');
    imageEl.className = 'media-thumb';
    imageEl.alt = img.originalFilename;
    imageEl.loading = 'lazy';
    imageEl.decoding = 'async';
    imageEl.src = `./api/admin/images/${encodeURIComponent(img.id)}`;
    thumbWrap.appendChild(imageEl);

    const info = document.createElement('div');
    info.className = 'media-info';

    const nameEl = document.createElement('span');
    nameEl.className = 'media-name';
    nameEl.textContent = img.originalFilename;

    const metaEl = document.createElement('span');
    metaEl.className = 'media-meta';
    metaEl.textContent = `${img.contentType} • ${formatBytes(img.sizeBytes)} • ${img.albumStatus}${img.isExpired ? ' (exp)' : ''}`;

    info.append(nameEl, metaEl);

    const actions = document.createElement('div');
    actions.className = 'admin-image-actions';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-danger btn-sm';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      delBtn.disabled = true;
      try {
        await apiJson(`./api/admin/images/${encodeURIComponent(img.id)}`, { method: 'DELETE' });
        showToast('Image deleted from R2 and D1.');
        await onRefresh();
      } catch (err) {
        showToast(err.message, true);
        delBtn.disabled = false;
      }
    });
    actions.appendChild(delBtn);

    card.append(thumbWrap, info, actions);
    frag.appendChild(card);
  }
  listEl.appendChild(frag);
}

export async function loadAdminDashboard(onSwitchView) {
  try {
    const [overviewData, albumsData, imagesData] = await Promise.all([
      apiJson('./api/admin/overview', { method: 'GET' }),
      apiJson('./api/admin/albums', { method: 'GET' }),
      apiJson('./api/admin/images', { method: 'GET' })
    ]);

    renderAdminOverview(overviewData);
    renderAdminAlbums(albumsData.albums, () => loadAdminDashboard(onSwitchView));
    renderAdminImages(imagesData.images, () => loadAdminDashboard(onSwitchView));
    await refreshHourlyUsage();
  } catch (err) {
    if (err.status === 401) {
      cloudAdminState.isAdmin = false;
      updateAdminHeaderUI();
      onSwitchView('dashboard');
      showToast('Admin session expired. Please log in again.', true);
      return;
    }
    showToast(err.message || 'Failed to load admin console.', true);
  }
}

async function handlePublishStagedToCloud() {
  if (cloudAdminState.isUploadingToCloud) return;
  if (!navigator.onLine) {
    showToast('Cloud upload requires an internet connection.', true);
    return;
  }

  const items = await getAllStagedImages();
  if (items.length === 0) {
    showToast('Stage at least one image first before publishing.', true);
    return;
  }

  if (items.length > 20) {
    showToast('Maximum 20 images allowed per cloud album.', true);
    return;
  }

  const publishBtn = document.getElementById('btn-cloud-publish-staged');
  cloudAdminState.isUploadingToCloud = true;
  publishBtn.disabled = true;

  try {
    await refreshHourlyUsage();
    const totalOriginalBytes = items.reduce((sum, item) => sum + (item.originalSize || 0), 0);
    if (totalOriginalBytes > cloudAdminState.usage.remainingBytes) {
      throw new Error(
        `Selected images (${formatMegabytes(totalOriginalBytes)}) exceed remaining hourly allowance (${formatMegabytes(cloudAdminState.usage.remainingBytes)}).`
      );
    }

    setUploadProgress(true, 'Creating anonymous cloud album...', 5);
    const created = await apiJson('./api/albums', { method: 'POST' });
    const albumId = created.album.id;
    const uploadToken = created.uploadToken;

    // Upload in chronological upload order (oldest staged first)
    const ordered = [...items].reverse();
    for (let i = 0; i < ordered.length; i++) {
      const item = ordered[i];
      const originalBlob = await getOriginalBlob(item.id);
      if (!originalBlob) {
        throw new Error(`Original file for "${item.name}" is unavailable in local IndexedDB.`);
      }

      const pct = 10 + ((i + 0.5) / ordered.length) * 80;
      setUploadProgress(true, `Uploading ${i + 1}/${ordered.length}: ${item.name}`, pct);

      const uploadRes = await fetch(`./api/albums/${encodeURIComponent(albumId)}/images`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Authorization: `Bearer ${uploadToken}`,
          'Content-Type': item.type,
          'X-Image-Filename': item.name
        },
        body: originalBlob
      });

      const uploadJson = await uploadRes.json().catch(() => null);
      if (!uploadRes.ok || !uploadJson?.ok) {
        throw new Error(uploadJson?.error?.message || `Upload failed for "${item.name}".`);
      }
      if (uploadJson.data?.usage) {
        renderHourlyUsage(uploadJson.data.usage);
      }
    }

    setUploadProgress(true, 'Publishing 1-hour share link...', 95);
    const published = await apiJson(`./api/albums/${encodeURIComponent(albumId)}/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uploadToken}`
      }
    });

    cloudAdminState.lastShareUrl = published.shareUrl;
    document.getElementById('cloud-share-url-input').value = published.shareUrl;
    document.getElementById('link-open-cloud-share').href = published.shareUrl;
    document.getElementById('cloud-share-expires-text').textContent =
      `Expires (UTC): ${new Date(published.expiresAt).toLocaleString()} (1 Hour)`;
    document.getElementById('cloud-share-result').classList.remove('hidden');

    await refreshHourlyUsage();
    showToast('Album published! Share link valid for 1 hour.');
  } catch (err) {
    showToast(err.message || 'Cloud publish failed.', true);
  } finally {
    cloudAdminState.isUploadingToCloud = false;
    publishBtn.disabled = false;
    setUploadProgress(false);
  }
}

export async function initCloudAndAdmin({ onSwitchView }) {
  await refreshHourlyUsage();

  // Check existing server-side Admin HttpOnly session
  if (navigator.onLine) {
    try {
      const sessionData = await apiJson('./api/admin/session', { method: 'GET' });
      cloudAdminState.isAdmin = Boolean(sessionData?.authenticated);
      updateAdminHeaderUI();
    } catch {
      cloudAdminState.isAdmin = false;
      updateAdminHeaderUI();
    }
  }

  document.getElementById('btn-cloud-publish-staged').addEventListener('click', handlePublishStagedToCloud);

  document.getElementById('btn-copy-cloud-share-url').addEventListener('click', async () => {
    const val = document.getElementById('cloud-share-url-input').value;
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      showToast('Share link copied.');
    } catch {
      showToast('Clipboard permission denied.', true);
    }
  });

  document.getElementById('btn-admin-entry').addEventListener('click', async () => {
    if (cloudAdminState.isAdmin) {
      onSwitchView('admin');
      await loadAdminDashboard(onSwitchView);
    } else {
      openAdminLoginModal();
    }
  });

  document.getElementById('btn-close-admin-login').addEventListener('click', closeAdminLoginModal);
  document.getElementById('admin-login-backdrop').addEventListener('click', closeAdminLoginModal);

  document.getElementById('admin-login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = document.getElementById('admin-code-input');
    const errEl = document.getElementById('admin-login-error');
    const submitBtn = document.getElementById('btn-admin-login-submit');
    const code = input.value;

    errEl.classList.add('hidden');
    errEl.textContent = '';
    submitBtn.disabled = true;

    try {
      await apiJson('./api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code })
      });
      cloudAdminState.isAdmin = true;
      updateAdminHeaderUI();
      closeAdminLoginModal();
      onSwitchView('admin');
      await loadAdminDashboard(onSwitchView);
      showToast('Admin authenticated.');
    } catch (err) {
      errEl.textContent = err.message || 'Invalid access code.';
      errEl.classList.remove('hidden');
    } finally {
      input.value = '';
      submitBtn.disabled = false;
    }
  });

  async function performLogout() {
    try {
      await apiJson('./api/admin/logout', { method: 'POST' });
    } catch {
      // Clear client state even if offline
    }
    cloudAdminState.isAdmin = false;
    updateAdminHeaderUI();
    onSwitchView('dashboard');
    showToast('Admin logged out.');
  }

  document.getElementById('btn-admin-logout').addEventListener('click', performLogout);
  document.getElementById('btn-admin-panel-logout').addEventListener('click', performLogout);
  document.getElementById('btn-admin-back').addEventListener('click', () => onSwitchView('dashboard'));
  document.getElementById('btn-admin-refresh').addEventListener('click', () => loadAdminDashboard(onSwitchView));

  document.getElementById('btn-admin-cleanup').addEventListener('click', async () => {
    const btn = document.getElementById('btn-admin-cleanup');
    btn.disabled = true;
    try {
      const res = await apiJson('./api/admin/cleanup', { method: 'POST' });
      showToast(`Cleanup complete: ${res.deletedAlbums} albums, ${res.deletedObjects} objects removed.`);
      await loadAdminDashboard(onSwitchView);
    } catch (err) {
      showToast(err.message || 'Cleanup failed.', true);
    } finally {
      btn.disabled = false;
    }
  });
}
