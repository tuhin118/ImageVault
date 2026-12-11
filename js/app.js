import {
  saveStagedImage,
  getAllStagedImages,
  getPreviewBlob,
  getOriginalBlob,
  deleteStagedImage,
  clearAllStagedImages
} from './db.js';
import { processImageForStaging } from './image-processor.js';
import { calculateRealStorageStats, formatBytes } from './storage-stats.js';
import { loadSettings, saveSettings, applyPerformanceMode } from './settings.js';
import {
  showToast,
  updateNetworkBadge,
  renderStorageStats,
  renderMediaCollections,
  openDetailModal,
  closeDetailModal,
  setUploadProgress,
  showUpdateBanner
} from './ui.js';
import {
  initCloudAndAdmin,
  isAdminAuthenticated,
  loadAdminDashboard,
  refreshHourlyUsage
} from './cloud-admin.js';

const state = {
  items: [],
  selectedItem: null,
  currentView: 'dashboard',
  searchQuery: '',
  settings: loadSettings(),
  deferredInstallPrompt: null,
  swRegistration: null,
  waitingWorker: null,
  activeJobs: 0,
  pendingAutoUpdate: false,
  pendingReload: false,
  updateTimerId: null
};

function enforceTopLevelWindow() {
  if (window.self === window.top) return true;
  try {
    window.top.location.replace(window.self.location.href);
    return false;
  } catch {
    const shell = document.querySelector('.app-shell');
    if (shell) shell.remove();
    const notice = document.createElement('main');
    notice.className = 'frame-blocked-notice';
    notice.textContent = 'Security Notice: ImageVault cannot run inside an embedded frame.';
    document.body.appendChild(notice);
    return false;
  }
}

function switchView(viewName) {
  const target = viewName === 'admin' && !isAdminAuthenticated() ? 'dashboard' : viewName;
  state.currentView = target;
  const views = ['dashboard', 'gallery', 'settings', 'admin'];

  for (const name of views) {
    const el = document.getElementById(`view-${name}`);
    el.classList.toggle('hidden', name !== target);
    el.classList.toggle('is-active', name === target);
  }

  document.querySelectorAll('.nav-btn[data-view]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === target);
  });

  if (window.location.hash !== `#${target}`) {
    history.replaceState(null, '', `#${target}`);
  }
}

async function refreshVaultData() {
  try {
    state.items = await getAllStagedImages();
    const stats = await calculateRealStorageStats(state.items);
    renderStorageStats(stats);
    renderMediaCollections(
      state.items,
      state.searchQuery,
      state.settings.galleryView,
      handleSelectItem
    );
  } catch (err) {
    showToast(err.message || 'Failed to load local vault data.', true);
  }
}

async function handleSelectItem(item) {
  state.selectedItem = item;
  try {
    let displayBlob = null;
    if (item.isAnimatedGif) {
      displayBlob = await getOriginalBlob(item.id);
    } else {
      displayBlob = await getPreviewBlob(item.id);
      if (!displayBlob) {
        displayBlob = await getOriginalBlob(item.id);
      }
    }

    if (!state.selectedItem || state.selectedItem.id !== item.id) return;
    openDetailModal(item, displayBlob || item.thumbBlob);
  } catch (err) {
    showToast(err.message || 'Unable to load image preview.', true);
  }
}

function flushDeferredUpdateIfIdle() {
  if (state.activeJobs > 0) return;

  if (state.pendingReload) {
    state.pendingReload = false;
    window.location.reload();
    return;
  }

  if (state.pendingAutoUpdate && state.waitingWorker) {
    state.pendingAutoUpdate = false;
    showUpdateBanner('Processing finished. Applying app update now...', false);
    state.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
  }
}

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  state.activeJobs++;
  if (state.updateTimerId) {
    window.clearTimeout(state.updateTimerId);
    state.updateTimerId = null;
    if (state.waitingWorker) {
      state.pendingAutoUpdate = true;
      showUpdateBanner('Update paused safely until image processing completes...', false);
    }
  }

  let stagedCount = 0;
  let errorCount = 0;

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const progress = ((i + 0.5) / files.length) * 100;
      setUploadProgress(true, `Staging ${i + 1}/${files.length}: ${file.name}`, progress);

      try {
        const bundle = await processImageForStaging(file, state.settings.thumbQuality);
        await saveStagedImage(bundle);
        stagedCount++;
      } catch (err) {
        errorCount++;
        showToast(err.message || `Failed to stage "${file.name}".`, true);
      }
    }

    setUploadProgress(true, 'Finalizing local vault...', 100);
    await refreshVaultData();
    setUploadProgress(false);

    if (stagedCount > 0) {
      showToast(
        `Staged ${stagedCount} ${stagedCount === 1 ? 'image' : 'images'} locally. Ready for Gallery or 1h Cloud Publish.`
      );
    } else if (errorCount > 0) {
      showToast('No images were staged.', true);
    }
  } finally {
    state.activeJobs = Math.max(0, state.activeJobs - 1);
    setUploadProgress(false);
    flushDeferredUpdateIfIdle();
  }
}

function bindUploadEvents() {
  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('file-input');
  const selectBtn = document.getElementById('btn-select-files');

  selectBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    fileInput.click();
  });

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput.click();
    }
  });

  fileInput.addEventListener('change', () => {
    handleFiles(fileInput.files);
    fileInput.value = '';
  });

  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-dragover');
  });

  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (event.dataTransfer && event.dataTransfer.files) {
      handleFiles(event.dataTransfer.files);
    }
  });
}

function bindModalEvents() {
  document.getElementById('btn-close-modal').addEventListener('click', () => {
    state.selectedItem = null;
    closeDetailModal();
  });

  document.getElementById('modal-backdrop').addEventListener('click', () => {
    state.selectedItem = null;
    closeDetailModal();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.selectedItem) {
      state.selectedItem = null;
      closeDetailModal();
    }
  });

  document.getElementById('btn-copy-cloud-link').addEventListener('click', async () => {
    if (!state.selectedItem?.cloudUrl) return;
    try {
      await navigator.clipboard.writeText(state.selectedItem.cloudUrl);
      showToast('Share URL copied.');
    } catch {
      showToast('Clipboard permission denied by browser.', true);
    }
  });

  document.getElementById('btn-copy-meta').addEventListener('click', async () => {
    if (!state.selectedItem) return;
    const item = state.selectedItem;
    const summary = [
      `File: ${item.name}`,
      `Dimensions: ${item.width}x${item.height}`,
      `Original Size: ${formatBytes(item.originalSize)}`,
      `Format: ${item.type}`,
      `Original Preserved: ${item.originalStored === false ? 'No (v1 legacy)' : 'Yes (IndexedDB)'}`
    ].join('\n');

    try {
      await navigator.clipboard.writeText(summary);
      showToast('Verified local metadata copied.');
    } catch {
      showToast('Clipboard permission denied by browser.', true);
    }
  });

  document.getElementById('btn-delete-item').addEventListener('click', async () => {
    if (!state.selectedItem) return;
    const id = state.selectedItem.id;
    try {
      await deleteStagedImage(id);
      state.selectedItem = null;
      closeDetailModal();
      await refreshVaultData();
      showToast('Removed original and previews from local staging.');
    } catch (err) {
      showToast(err.message || 'Delete failed.', true);
    }
  });
}

function bindSettingsEvents() {
  const perfToggle = document.getElementById('setting-perf-mode');
  const qualitySelect = document.getElementById('setting-thumb-quality');
  const viewSelect = document.getElementById('setting-gallery-view');

  perfToggle.checked = state.settings.perfMode;
  qualitySelect.value = String(state.settings.thumbQuality);
  viewSelect.value = state.settings.galleryView;
  applyPerformanceMode(state.settings.perfMode);

  perfToggle.addEventListener('change', () => {
    state.settings.perfMode = perfToggle.checked;
    applyPerformanceMode(state.settings.perfMode);
    saveSettings(state.settings);
    showToast(state.settings.perfMode ? 'Performance Mode enabled.' : 'Glassmorphism enabled.');
  });

  qualitySelect.addEventListener('change', () => {
    state.settings.thumbQuality = Number(qualitySelect.value);
    saveSettings(state.settings);
    showToast(`Preview compression set to ${Math.round(state.settings.thumbQuality * 100)}%.`);
  });

  viewSelect.addEventListener('change', () => {
    state.settings.galleryView = viewSelect.value === 'list' ? 'list' : 'grid';
    saveSettings(state.settings);
    renderMediaCollections(
      state.items,
      state.searchQuery,
      state.settings.galleryView,
      handleSelectItem
    );
  });

  document.getElementById('btn-clear-staging').addEventListener('click', async () => {
    if (state.activeJobs > 0) {
      showToast('Wait for active image processing to finish before clearing cache.', true);
      return;
    }
    if (state.items.length === 0) {
      showToast('Local staging cache is already empty.');
      return;
    }
    try {
      await clearAllStagedImages();
      await refreshVaultData();
      showToast('Cleared all locally staged originals and previews.');
    } catch (err) {
      showToast(err.message || 'Failed to clear cache.', true);
    }
  });

  document.getElementById('btn-check-update').addEventListener('click', async () => {
    if (!state.swRegistration) {
      showToast('Service Worker is not active in this environment.', true);
      return;
    }
    try {
      await state.swRegistration.update();
      showToast('Checked for PWA updates.');
    } catch {
      showToast('Unable to check updates while offline.', true);
    }
  });
}

function setupInstallPrompt() {
  const topInstallBtn = document.getElementById('btn-install-pwa');
  const settingsInstallBtn = document.getElementById('btn-settings-install');
  const installStatusText = document.getElementById('install-status-text');

  const isStandalone = window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;

  if (isStandalone) {
    settingsInstallBtn.disabled = true;
    settingsInstallBtn.textContent = 'Installed';
    installStatusText.textContent = 'Running in standalone PWA mode.';
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.deferredInstallPrompt = event;
    topInstallBtn.classList.remove('hidden');
    settingsInstallBtn.disabled = false;
    settingsInstallBtn.textContent = 'Install PWA';
  });

  async function triggerInstall() {
    if (!state.deferredInstallPrompt) {
      showToast('Use your browser menu -> "Add to Home screen" / "Install app".');
      return;
    }
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    if (outcome === 'accepted') {
      topInstallBtn.classList.add('hidden');
      showToast('ImageVault installed.');
    }
  }

  topInstallBtn.addEventListener('click', triggerInstall);
  settingsInstallBtn.addEventListener('click', triggerInstall);

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    topInstallBtn.classList.add('hidden');
    settingsInstallBtn.disabled = true;
    settingsInstallBtn.textContent = 'Installed';
    installStatusText.textContent = 'ImageVault is installed on this device.';
  });
}

function setupServiceWorker() {
  const swStatusText = document.getElementById('sw-status-text');
  const applyUpdateBtn = document.getElementById('btn-apply-update');

  if (!('serviceWorker' in navigator)) {
    swStatusText.textContent = 'Service Worker not supported in this browser.';
    return;
  }

  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshing) return;
    if (state.activeJobs > 0) {
      state.pendingReload = true;
      showUpdateBanner('Update activated. Reloading safely as soon as processing completes...', false);
      return;
    }
    refreshing = true;
    window.location.reload();
  });

  function activateWaitingWorker(worker) {
    if (!worker) return;
    state.waitingWorker = worker;

    if (state.activeJobs > 0) {
      state.pendingAutoUpdate = true;
      showUpdateBanner('App update ready — waiting for current image processing to finish...', false);
      return;
    }

    showUpdateBanner('New app update detected. Updating automatically...', true);
    if (state.updateTimerId) {
      window.clearTimeout(state.updateTimerId);
    }

    state.updateTimerId = window.setTimeout(() => {
      state.updateTimerId = null;
      if (state.activeJobs > 0) {
        state.pendingAutoUpdate = true;
        showUpdateBanner('App update ready — waiting for current image processing to finish...', false);
        return;
      }
      worker.postMessage({ type: 'SKIP_WAITING' });
    }, 1500);
  }

  applyUpdateBtn.addEventListener('click', () => {
    if (state.activeJobs > 0) {
      showToast('Cannot reload while image processing is active. Update will apply automatically after completion.');
      return;
    }
    if (state.updateTimerId) {
      window.clearTimeout(state.updateTimerId);
      state.updateTimerId = null;
    }
    if (state.waitingWorker) {
      state.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    }
  });

  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('./sw.js', {
        scope: './',
        updateViaCache: 'none'
      });
      state.swRegistration = registration;
      swStatusText.textContent = 'Active • Offline App Shell Ready (v1.1.0)';

      if (registration.waiting) {
        activateWaitingWorker(registration.waiting);
      }

      registration.addEventListener('updatefound', () => {
        const newWorker = registration.installing;
        if (!newWorker) return;
        newWorker.addEventListener('statechange', () => {
          if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
            activateWaitingWorker(newWorker);
          }
        });
      });

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && navigator.onLine) {
          registration.update().catch(() => {});
          refreshHourlyUsage();
        }
      });
    } catch (err) {
      swStatusText.textContent = `Registration failed: ${err.message}`;
    }
  });
}

function bindNavigationAndGallery() {
  document.querySelectorAll('.nav-btn[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.getElementById('btn-view-all-gallery').addEventListener('click', () => {
    switchView('gallery');
  });

  document.getElementById('btn-empty-upload').addEventListener('click', () => {
    switchView('dashboard');
  });

  document.getElementById('gallery-search').addEventListener('input', (event) => {
    state.searchQuery = event.target.value;
    renderMediaCollections(
      state.items,
      state.searchQuery,
      state.settings.galleryView,
      handleSelectItem
    );
  });

  document.getElementById('btn-toggle-layout').addEventListener('click', () => {
    state.settings.galleryView = state.settings.galleryView === 'list' ? 'grid' : 'list';
    document.getElementById('setting-gallery-view').value = state.settings.galleryView;
    saveSettings(state.settings);
    renderMediaCollections(
      state.items,
      state.searchQuery,
      state.settings.galleryView,
      handleSelectItem
    );
  });
}

async function init() {
  if (!enforceTopLevelWindow()) return;

  updateNetworkBadge();
  window.addEventListener('online', () => {
    updateNetworkBadge();
    refreshHourlyUsage();
  });
  window.addEventListener('offline', updateNetworkBadge);

  bindNavigationAndGallery();
  bindUploadEvents();
  bindModalEvents();
  bindSettingsEvents();
  setupInstallPrompt();
  setupServiceWorker();

  await refreshVaultData();
  await initCloudAndAdmin({ onSwitchView: switchView });

  const initialHash = window.location.hash.replace('#', '');
  if (initialHash === 'admin' && isAdminAuthenticated()) {
    switchView('admin');
    await loadAdminDashboard(switchView);
  } else if (['dashboard', 'gallery', 'settings'].includes(initialHash)) {
    switchView(initialHash);
  }
}

init();
