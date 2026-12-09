import {
  saveStagedImage,
  getAllStagedImages,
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
  setUploadProgress
} from './ui.js';

const state = {
  items: [],
  selectedItem: null,
  currentView: 'dashboard',
  searchQuery: '',
  settings: loadSettings(),
  deferredInstallPrompt: null,
  swRegistration: null,
  waitingWorker: null
};

function switchView(viewName) {
  state.currentView = viewName;
  const views = ['dashboard', 'gallery', 'settings'];

  for (const name of views) {
    const el = document.getElementById(`view-${name}`);
    el.classList.toggle('hidden', name !== viewName);
    el.classList.toggle('is-active', name === viewName);
  }

  document.querySelectorAll('.nav-btn[data-view]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === viewName);
  });

  if (window.location.hash !== `#${viewName}`) {
    history.replaceState(null, '', `#${viewName}`);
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

function handleSelectItem(item) {
  state.selectedItem = item;
  openDetailModal(item);
}

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  let stagedCount = 0;
  let errorCount = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const progress = ((i + 0.5) / files.length) * 100;
    setUploadProgress(true, `Staging ${i + 1}/${files.length}: ${file.name}`, progress);

    try {
      const record = await processImageForStaging(file, state.settings.thumbQuality);
      await saveStagedImage(record);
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
      `Staged ${stagedCount} ${stagedCount === 1 ? 'image' : 'images'} locally (Cloud sync in Phase 2).`
    );
  } else if (errorCount > 0) {
    showToast('No images were staged.', true);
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

  document.getElementById('btn-copy-meta').addEventListener('click', async () => {
    if (!state.selectedItem) return;
    const item = state.selectedItem;
    const summary = [
      `File: ${item.name}`,
      `Dimensions: ${item.width}x${item.height}`,
      `Original Size: ${formatBytes(item.originalSize)}`,
      `Format: ${item.type}`,
      `Status: Local Staging Only (Cloud Sync Phase 2 Pending)`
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
      showToast('Removed from local staging.');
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
    if (state.items.length === 0) {
      showToast('Local staging cache is already empty.');
      return;
    }
    try {
      await clearAllStagedImages();
      await refreshVaultData();
      showToast('Cleared all locally staged previews.');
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
  const updateBanner = document.getElementById('sw-update-banner');
  const applyUpdateBtn = document.getElementById('btn-apply-update');

  if (!('serviceWorker' in navigator)) {
    swStatusText.textContent = 'Service Worker not supported in this browser.';
    return;
  }

  let refreshing = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  function activateWaitingWorker(worker) {
    if (!worker) return;
    state.waitingWorker = worker;
    updateBanner.classList.remove('hidden');
    // Automatic Update Support: seamlessly activate waiting worker after brief visual notice
    window.setTimeout(() => {
      worker.postMessage({ type: 'SKIP_WAITING' });
    }, 1200);
  }

  applyUpdateBtn.addEventListener('click', () => {
    if (state.waitingWorker) {
      state.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    }
  });

  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('./sw.js', { scope: './' });
      state.swRegistration = registration;
      swStatusText.textContent = 'Active • Offline App Shell Ready (v1.0.0)';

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

      // Automatic background update check when returning to app
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && navigator.onLine) {
          registration.update().catch(() => {});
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
  updateNetworkBadge();
  window.addEventListener('online', updateNetworkBadge);
  window.addEventListener('offline', updateNetworkBadge);

  const initialHash = window.location.hash.replace('#', '');
  if (['dashboard', 'gallery', 'settings'].includes(initialHash)) {
    switchView(initialHash);
  }

  bindNavigationAndGallery();
  bindUploadEvents();
  bindModalEvents();
  bindSettingsEvents();
  setupInstallPrompt();
  setupServiceWorker();

  await refreshVaultData();
}

init();
