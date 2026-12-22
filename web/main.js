import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import catalog from '../catalog/windows.json';
import { icon } from './icons.js';
import { installDropdowns } from './dropdowns.js';
import { createNotificationStore, notificationTargets } from './notifications.js';
import { createMonitor } from './monitor.js';
import { authenticate, validateCredentials, signOutLocally } from './credentials.js';
import { updateMascot } from './mascot-widget.js';
import { cloud, checked } from './cloud.js';
import { readSelections, applyFilters } from './configs.js';
import { categories, dictionary, englishCategory } from './locale.js';
import { createSocial } from './social.js';
import { socialLocale } from './social.locale.js';
import { createAssistant } from './assistant.js';
import { assistantLocale } from './assistant.locale.js';
import { fallbackVersion } from './version.js';
import announcements from '../announcements.json';
import translations from './catalog.pt-BR.json';

const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const noticeStack = document.querySelector('#notice-stack');
const desktop = '__TAURI_INTERNALS__' in window;
const windowHandle = desktop ? getCurrentWindow() : null;
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const narrowWindow = matchMedia('(max-width:800px)');
const catalogSections = ['apps', 'tweaks', 'features', 'appx', 'tools'];
const itemsById = new Map(catalog.items.map(item => [item.id, item]));
const knownIds = new Set(catalog.items.filter(item => !item.localOnly).map(item => item.id));
const reversible = item => Boolean((item.registry?.length || item.features?.length || item.services?.length)
  && (!item.operation || item.operation === 'hibernate') && !item.registry?.some(change => change.default == null));
const selectedConfigIds = () => [...state.selections].filter(id => knownIds.has(id));
const scanned = new Map();
const scansInProgress = new Set();
const queue = [];
const jobHistory = [];
let nextJobId = 1;
const state = {
  section: 'apps', query: '', category: '', language: localStorage.getItem('nuse.lang') ||
    (navigator.language.toLowerCase().startsWith('pt') ? 'pt' : 'en'),
  selections: new Set(), busy: false, session: null, authMode:'signIn', authEmail:'', remote: [], shares: [],
  sidebarOpen: localStorage.getItem('nuse.sidebar') === null ? !narrowWindow.matches : localStorage.getItem('nuse.sidebar') === 'open',
  signingOut:false, maximized:false, packageProgress:null, packageManager:'winget', deployments:[],
  theme: ['light','dark'].includes(localStorage.getItem('nuse.theme')) ? localStorage.getItem('nuse.theme') : 'system',
  version: desktop ? null : fallbackVersion, availableUpdate: null,
};
const messages = { ...dictionary, ...socialLocale, ...assistantLocale };
const notifications = createNotificationStore(localStorage, new Set(Object.keys(messages)));
const toasts = new Map();
const t = key => messages[key]?.[state.language === 'pt' ? 1 : 0] ?? key;
const label = item => state.language === 'pt' ? translations[item.id] ?? item.title : item.title;
const categoryName = name => state.language === 'pt' ? categories[name] ?? englishCategory(name) : englishCategory(name);
const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
}[character]));
const button = (action, text, glyph = '', classes = '', extra = '') =>
  `<button type="button" data-action="${action}" class="${classes}" ${extra}>${glyph ? icon(glyph) : ''}${esc(text)}</button>`;
const heading = (key, trailing = '') => `<div class="heading"><h1>${t(key)}</h1>${trailing}</div>`;
const disabled = value => value ? 'disabled' : '';
const countBadge = () => `<i class="notification-count" data-notification-count ${notifications.unread() ? '' : 'hidden'}>${Math.min(99,notifications.unread())}${notifications.unread() > 99 ? '+' : ''}</i>`;
const navButton = section => `<button data-section="${section}" aria-label="${t(section)}" title="${t(section)}"
  ${state.section === section || (section === 'settings' && ['announcements','notifications'].includes(state.section)) ? 'aria-current="page"' : ''}>${icon(section)}<span>${t(section)}</span>${section === 'settings' ? countBadge() : ''}</button>`;
const bottomNav = () => [...(state.session ? ['friends'] : []), 'account','settings'].map(navButton).join('');
const successNotices = new Set(['done','loaded','copied','revoked','saved','passwordSaved','profileSaved',
  'pcSaved','photoSaved','requestSent','friendSent','aiApplied','aiSaved','aiDeleted','aiModelsReady','current']);
function noticeKind(key) {
  if (successNotices.has(key)) return 'success';
  return /error|fail(?:ed|ure)|invalid|missing|unavailable|off$|needed|busy|limit|cannot|notfound|nativeonly|selection/i.test(key) ? 'error' : 'info';
}
function noticeTarget(key) {
  if (['updateAvailable','updateError','current','installing'].includes(key) || key.startsWith('aiModels')) return 'settings';
  if (key.startsWith('ai')) return ['aiMissingKey','aiInvalidModel','aiSaved'].includes(key) ? 'settings' : 'assistant';
  if (['saved','loaded','copied','revoked','importInvalid','missing'].includes(key)) return 'configs';
  if (['profileSaved','photoSaved','pcSaved','passwordSaved'].includes(key)) return 'account';
  if (['requestSent','friendSent','friendNotFound','noFriends','friendExists','shareUnavailable'].includes(key)) return 'friends';
  return notificationTargets.has(state.section) ? state.section : 'settings';
}
function refreshNotificationCounts() {
  const count = notifications.unread();
  document.querySelectorAll('[data-notification-count]').forEach(badge => {
    badge.hidden = !count;
    badge.textContent = count > 99 ? '99+' : String(count);
  });
}
function dismissToast(id) {
  const toast = toasts.get(id);
  if (!toast) return;
  clearTimeout(toast.timer);
  toast.element.remove();
  toasts.delete(id);
}
function showToast(entry) {
  dismissToast(entry.id);
  while (toasts.size >= 3) dismissToast(toasts.keys().next().value);
  const element = document.createElement('div');
  element.className = 'notice-card';
  element.innerHTML = `<button class="notice-open" data-action="notification-open" data-id="${esc(entry.id)}">
    ${icon(entry.kind === 'success' ? 'check' : entry.kind === 'error' ? 'alert' : 'bell')}<span>${esc(t(entry.key))}</span></button>
    <button class="notice-dismiss" data-action="notification-dismiss" data-id="${esc(entry.id)}"
      aria-label="${t('dismiss')}" title="${t('dismiss')}">${icon('close',16)}</button>`;
  noticeStack.append(element);
  const toast = { element, timer:null };
  const schedule = () => { clearTimeout(toast.timer); toast.timer = setTimeout(() => dismissToast(entry.id), 7000); };
  const pause = () => clearTimeout(toast.timer);
  element.addEventListener('pointerenter', pause);
  element.addEventListener('pointerleave', () => { if (!element.contains(document.activeElement)) schedule(); });
  element.addEventListener('focusin', pause);
  element.addEventListener('focusout', event => { if (!element.contains(event.relatedTarget) && !element.matches(':hover')) schedule(); });
  toasts.set(entry.id, toast);
  schedule();
}
const notify = key => {
  if (!Object.hasOwn(messages,key)) key = 'cloudError';
  const entry = notifications.add(key, noticeTarget(key), noticeKind(key));
  if (!entry) return;
  refreshNotificationCounts();
  if (state.section === 'notifications') renderView();
  else showToast(entry);
};
const errorKey = error => {
  const key = typeof error === 'string' ? error : error?.message;
  return Object.hasOwn(messages, key) ? key : 'cloudError';
};
const localConfigurations = () => {
  try { return JSON.parse(localStorage.getItem('nuse.configs') ?? '[]'); }
  catch { return []; }
};
const writeLocal = configurations => localStorage.setItem('nuse.configs', JSON.stringify(configurations));
const social = createSocial({
  cloud, session: () => state.session, t, esc, button, heading, dialog, notify, confirm:confirmAction,
  invoke, loadSelection, goAccount: () => navigate('account'),
  render: () => {
    if (['account','friends'].includes(state.section)) renderView();
  },
});
const assistant = createAssistant({
  invoke, cloud, getSession: () => state.session, pt: () => state.language === 'pt',
  desktop, t, esc, button, heading, notify, confirm:confirmAction, navigate, loadSelection, catalog,
  render: () => {
    if (['assistant','settings'].includes(state.section)) renderView();
  },
});
const monitor = createMonitor({
  invoke, desktop, t, esc, button, heading,
  locale: () => state.language === 'pt' ? 'pt-BR' : 'en',
  render: () => { if (state.section === 'monitor') renderView(); },
});

function updateTheme() {
  const dark = state.theme === 'system' ? systemDark.matches : state.theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  if (desktop) invoke('tray_appearance', { dark }).catch(() => {});
}

function dropdown(caption, options) {
  return `<details class="dropdown"><summary>${esc(caption)} ${icon('down', 14)}</summary>
    <div class="dropdown-menu" popover="manual">${options.join('')}</div></details>`;
}

function applySidebar() {
  app.dataset.sidebar = state.sidebarOpen ? 'open' : 'hidden';
  const toggle = document.querySelector('[data-action="toggle-sidebar"]');
  const label = t(state.sidebarOpen ? 'collapseSidebar' : 'expandSidebar');
  toggle.setAttribute('aria-expanded', String(state.sidebarOpen));
  toggle.setAttribute('aria-label',label);
  toggle.title = label;
  toggle.innerHTML = icon(state.sidebarOpen ? 'sidebarClose' : 'sidebarOpen', 16);
}

function updateMaximizeButton() {
  const control = document.querySelector('[data-window="maximize"]');
  if (!control) return;
  const symbol = state.maximized ? 'restore' : 'maximize';
  const label = t(symbol);
  control.innerHTML = icon(symbol, 15);
  control.title = label;
  control.setAttribute('aria-label',label);
}

async function syncMaximized() {
  state.maximized = await windowHandle.isMaximized();
  updateMaximizeButton();
}

function renderShell() {
  document.documentElement.lang = state.language === 'pt' ? 'pt-BR' : 'en';
  const windowButton = action => `<button data-window="${action}" title="${t(action)}" aria-label="${t(action)}">${icon(action, 15)}</button>`;
  app.innerHTML = `<header class="titlebar" data-tauri-drag-region>
    <div class="title-start" data-tauri-drag-region>
    <button type="button" class="sidebar-toggle" data-action="toggle-sidebar" aria-controls="nuse-sidebar"></button>
    <div class="brand" aria-label="Nuse">
      <img class="brand-symbol brand-dark" src="/brand/mark-dark.svg" alt="">
      <img class="brand-symbol brand-light" src="/brand/mark-light.svg" alt="">
      <img class="brand-name brand-dark" src="/brand/wordmark-dark.png" alt="Nuse">
      <img class="brand-name brand-light" src="/brand/wordmark-light.png" alt="Nuse">
    </div>
    </div>
    <div class="window-actions">${desktop ? ['minimize','maximize','close'].map(windowButton).join('') : ''}</div></header>
    <nav class="rail" id="nuse-sidebar" aria-label="Nuse"><div class="rail-content">
      ${[...catalogSections, 'monitor', 'configs','assistant'].map(navButton).join('')}
      <div class="rail-bottom">${bottomNav()}</div>
    </div></nav>
    <main class="workspace"><div class="scroll"><div class="content" id="view"></div></div><footer class="statusbar" id="status"></footer></main>`;
  applySidebar();
  updateMaximizeButton();
  renderView();
}

function renderView() {
  const content = document.querySelector('#view');
  content.classList.toggle('assistant-content', state.section === 'assistant');
  content.classList.toggle('monitor-content', state.section === 'monitor');
  if (catalogSections.includes(state.section)) {
    renderCatalog(content);
  } else {
    content.innerHTML = ({ queue: jobsView, media: mediaView, offline: offlineView, configs: configurationsView, account: accountView, friends: social.page,
      settings: settingsView, announcements: announcementsView, notifications: notificationsView, monitor:monitor.page, assistant:assistant.page })[state.section]();
  }
  updateMascot(content.querySelector('[data-ai-mascot]'));
  refreshStatus();
}

function renderCatalog(content) {
  const categoriesForView = [...new Set(catalog.items.filter(item => item.section === state.section)
    .map(item => item.category))].filter(Boolean).sort((a, b) => categoryName(a).localeCompare(categoryName(b)));
  const filters = dropdown(state.category ? categoryName(state.category) : t('all'),
    ['', ...categoriesForView].map(category => button('category', category ? categoryName(category) : t('all'), '', '',
      `data-value="${esc(category)}" ${category === state.category ? 'aria-current="true"' : ''}`)));
  const names = state.section === 'tweaks' ? ['Standard','Minimal','Advanced'] : state.section === 'appx' ? ['AppxDefault'] : [];
  const presets = names.length ? dropdown(t('presets'),
    names.map(name => button('preset', t(name), '', '', `data-value="${esc(name)}"`))) : '';
  const actions = [button('job-queue', t('jobs'), '', 'quiet')];
  if (state.section === 'tools') {
    actions.push(button('open-media', t('setupMedia'), '', 'quiet'), button('open-offline', t('offlineImage'), '', 'quiet'),
      button('logs', t('activity'), '', 'quiet'));
  }
  if (state.section === 'apps') actions.push(button('upgrade', t('upgrade'), '', 'quiet'));
  if (['apps','tweaks','appx'].includes(state.section)) {
    actions.push(button('scan-catalog', t(scansInProgress.has(state.section) ? 'scanRunning'
      : state.section === 'tweaks' ? 'scanTweaks' : 'scanApps'), '', 'quiet', disabled(scansInProgress.has(state.section) || state.busy)));
  }
  const headerAction = `<div class="actions">${actions.join('')}</div>`;
  const packageSource = state.section === 'apps' ? dropdown(t(state.packageManager === 'winget' ? 'wingetName' : 'chocoName'),
    ['winget','choco'].map(value => button('package-manager', t(value + 'Name'), '', '', `data-value="${value}"`))) : '';
  content.innerHTML = `${heading(state.section, headerAction)}
    <div class="controls"><label class="search">${icon('search',16)}
      <input id="search" type="search" value="${esc(state.query)}" placeholder="${t('search')}" aria-label="${t('search')}">
    </label>${filters}${presets}${packageSource}</div>
    <div id="rows" class="group"></div>`;
  renderRows();
}

function renderRows() {
  const visible = state.section === 'apps' && state.packageManager === 'choco'
    ? catalog.items.filter(item => item.choco) : catalog.items;
  const items = applyFilters(visible, state.section, state.category, state.query, label)
    .sort((a, b) => state.section === 'apps' ? label(a).localeCompare(label(b)) : 0);
  document.querySelector('#rows').innerHTML = items.length ? items.map(item => {
    const title = esc(label(item));
    const found = scanned.get(state.section)?.has(item.id);
    return `<div class="row"><span class="item-icon">${icon(state.section, 15)}</span>
      <label class="item-text" for="pick-${esc(item.id)}">${title}
        ${found ? `<small> · ${t(state.section === 'tweaks' ? 'detectedTweak' : 'installed')}</small>` : ''}</label>
      ${button('technical', t('technical'), '', 'quiet', `data-id="${esc(item.id)}"`)}
      <input id="pick-${esc(item.id)}" class="switch" type="checkbox" data-select="${esc(item.id)}"
        ${state.selections.has(item.id) ? 'checked' : ''}></div>`;
  }).join('') : `<p class="empty">${t('none')}</p>`;
}

function refreshStatus() {
  const status = document.querySelector('#status');
  status.hidden = !catalogSections.includes(state.section);
  if (status.hidden) return;
  const selection = [...state.selections].filter(id => itemsById.get(id)?.section === state.section);
  const active = state.selections.size;
  const useChoco = state.section === 'apps' && state.packageManager === 'choco';
  const selectedApps = useChoco ? selection.filter(id => itemsById.get(id).choco) : selection;
  const actions = [
    button('clear', t('clear'), '', 'quiet', disabled(!active)),
    ...(state.section === 'apps' ? [
      button('upgrade-selected', t('upgrade-selected'), '', '', disabled(!selectedApps.length)),
      button('uninstall', t('uninstall'), '', '', disabled(!selectedApps.length)),
    ] : []),
    ...(['tweaks','features'].includes(state.section) ? [
      button('undo', t('undo'), '', '', disabled(!selection.some(id => reversible(itemsById.get(id))))),
    ] : []),
    ...(state.section === 'appx' ? [
      button('reinstall', t('reinstall'), '', '', disabled(!selection.some(id => itemsById.get(id).store))),
      button('deprovision', t('deprovision'), '', '', disabled(!selection.length)),
    ] : []),
    button('apply', t(useChoco || active === selection.length && state.section === 'apps' ? 'install'
      : active === selection.length && state.section === 'appx' ? 'removeStore' : 'apply'), 'arrow', 'primary', disabled(useChoco ? !selectedApps.length : !active)),
  ];
  const progress = state.busy && state.packageProgress;
  const statusText = progress
    ? `${progress.index}/${progress.total} · ${label(itemsById.get(progress.id))}`
    : `${active} ${t('selected')}`;
  status.innerHTML = `<output aria-live="polite">${esc(statusText)}</output><div class="actions">${actions.join('')}</div>`;
}

function jobsView() {
  const jobs = [...queue, ...jobHistory];
  return heading('jobs', button('open-tools', t('tools'), 'back', 'quiet')) +
    `<div class="group">${jobs.length ? jobs.map((job, index) => `<div class="row">
      <span class="item-text">${esc(t(job.label))} · ${esc(t(job.status))}
        ${job.ids.length ? `<small> · ${job.ids.map(id => esc(label(itemsById.get(id)))).join(', ')}</small>` : ''}
      </span>${job.status === 'queued' ? `${button('move-job', t('moveUp'), '', 'quiet',
        `data-id="${job.id}" ${disabled(index < 2)}`)}
      ${button('cancel-job', t('cancel'), '', 'quiet', `data-id="${job.id}"`)}` : ''}
      </div>`).join('') : `<p class="empty">${t('noJobs')}</p>`}</div>`;
}

function mediaView() {
  const zone = (value, key) => `<option value="${esc(value)}">${esc(t(key))}</option>`;
  const tweaks = setupTweakIds();
  return heading('setupMedia', button('open-tools', t('tools'), 'back', 'quiet')) +
    `<form id="setup-media" class="auth-fields">
      <label>${t('setupMode')}<select name="mode">
        ${zone('xml','setupXml')}${zone('iso','setupIso')}${zone('usb','setupUsb')}
      </select></label>
      <label data-media-source hidden>${t('sourceIso')}<input name="source" maxlength="240" spellcheck="false" autocomplete="off"></label>
      <label data-media-image hidden>${t('offlineOverride')}<input name="imageOverride" maxlength="240" spellcheck="false" autocomplete="off"></label>
      <label><span data-media-destination>${t('outputXml')}</span><input name="destination" maxlength="240" spellcheck="false" autocomplete="off" required></label>
      <label>${t('setupLocale')}<select name="setupLocale">
        <option value="en-US">English (United States)</option><option value="pt-BR">Português (Brasil)</option>
      </select></label>
      <label>${t('computerName')}<input name="computerName" maxlength="15" pattern="[A-Za-z0-9\\-]{1,15}" spellcheck="false"></label>
      <label>${t('imageIndex')}<input type="number" name="imageIndex" min="1" max="65535" step="1"></label>
      <label>${t('setupTimeZone')}<select name="timeZone">
        ${zone('','setupDefault')}${zone('UTC','zoneUtc')}${zone('E. South America Standard Time','zoneBrazil')}
        ${zone('Eastern Standard Time','zoneEastern')}${zone('Pacific Standard Time','zonePacific')}
      </select></label>
      ${tweaks.length ? `<label class="setup-tweaks"><input type="checkbox" name="includeTweaks">
        <span>${t('setupTweaks')} · ${tweaks.length}</span></label>` : ''}
      <p class="muted" data-media-help>${t('setupXmlHelp')}</p>
      <div class="actions"><button class="primary" ${disabled(state.busy)}> ${t(state.busy ? 'slow' : 'review')}</button></div>
    </form>`;
}

function setupTweakIds() {
  return [...state.selections].filter(id => {
    const item = itemsById.get(id);
    return item.section === 'tweaks' && !item.operation && !item.services?.length && item.registry?.length
      && item.registry.every(change => change.path.startsWith('HKCU:'))
      && item.registry.some(change => change.value !== '<RemoveEntry>');
  });
}

function offlineSelection() {
  return [...state.selections].filter(id => {
    const item = itemsById.get(id);
    return item.package || item.features?.length || (!item.localOnly && !item.operation && !item.services?.length &&
      item.registry?.length && item.registry.every(change => /^(HKCU:\\|HKLM:\\SOFTWARE\\)/i.test(change.path)));
  });
}

function offlineView() {
  const ids = offlineSelection();
  return heading('offlineImage', button('open-tools', t('tools'), 'back', 'quiet')) +
    `<form id="offline-image" class="auth-fields">
      <label>${t('offlineSource')}<input name="source" maxlength="240" spellcheck="false" required></label>
      <label>${t('offlineDestination')}<input name="destination" maxlength="240" spellcheck="false" required></label>
      <label>${t('offlineIndex')}<input name="imageIndex" type="number" min="1" max="65535" step="1" value="1" required></label>
      <label>${t('offlineDrivers')}<input name="driverFolder" maxlength="240" spellcheck="false"></label>
      <label class="setup-tweaks"><input type="checkbox" name="includeSystemDrivers"><span>${t('offlineSystemDrivers')}</span></label>
      <label>${t('offlineUpdates')}<textarea name="updates" rows="3" maxlength="5000" spellcheck="false"></textarea></label>
      ${ids.length ? `<label class="setup-tweaks"><input type="checkbox" name="includeSelection"><span>${t('offlineSelection')} · ${ids.length}</span></label>` : ''}
      <label class="setup-tweaks"><input type="checkbox" name="cleanup"><span>${t('offlineCleanup')}</span></label>
      <p>${t('offlineHelp')}</p>
      <button class="primary" ${disabled(state.busy)}>${t(state.busy ? 'slow' : 'review')}</button>
    </form>`;
}

function showTechnical(item) {
  const registryValue = value => value === '<RemoveEntry>' ? t('removeRegistryValue') : value;
  const changes = (item.registry ?? []).map(change => {
    const initial = change.default == null ? '' : ` · ${t('defaultValue')} ${registryValue(change.default)}`;
    return `${change.path} · ${change.name || t('defaultValue')} · ${change.type} → ${registryValue(change.value)}${initial}`;
  });
  const values = [...changes,
    ...(item.services ?? []).map(service => `${service.name} → ${t(service.value)} · ${t('defaultValue')} ${t(service.default)}`),
    ...(item.features ?? []), ...(item.dns ?? []),
    ...[item.winget, item.choco, item.package, item.store, item.panel].filter(Boolean),
  ];
  dialog.innerHTML = `<form method="dialog"><h2>${esc(label(item))}</h2>
    ${values.length ? `<ul class="technical-list">${values.map(value => `<li>${esc(value)}</li>`).join('')}</ul>` : ''}
    <p>${t(item.admin || item.features?.length || item.services?.length ||
      item.registry?.some(change => !change.path.startsWith('HKCU:')) ? 'admin' : 'currentUserJob')}</p>
    <div class="actions"><button autofocus>${t('closeDetails')}</button></div></form>`;
  dialog.showModal();
}

function configurationRows(configurations, remote = false) {
  if (!configurations.length) return `<p class="empty">${t('empty')}</p>`;
  return '<div class="group">' + configurations.map(config => {
    const attr = `data-id="${esc(config.id)}" data-remote="${remote}"`;
    const share = state.shares.find(record => record.configuration_id === config.id);
    return `<div class="row"><span class="item-icon">${icon('configs',15)}</span>
      <span class="item-text">${esc(config.name)} <small>${config.selections.length}</small></span>
      <div class="actions">
        ${button('load', t('use'), '', '', attr)}
        ${remote ? button('social-send-config', t('shareFriend'), 'friends', 'quiet', attr) : ''}
        ${remote ? button('share', t('share'), '', 'quiet', attr) : ''}
        ${share ? button('revoke', t('revoke'), '', 'quiet', attr) : ''}
        ${button('delete', t('delete'), '', 'quiet danger', attr)}
      </div></div>`;
  }).join('') + '</div>';
}

function configurationsView() {
  return heading('configs', `<div class="actions">
    <input id="import" type="file" accept=".json,application/json" hidden>
    ${button('import', t('import'))}${button('export', t('export'), '', '', disabled(!state.selections.size))}</div>`)
    + `<section class="section"><h2>${t('local')}</h2>
      <form id="save-local" class="actions"><input name="name" required maxlength="80" placeholder="${t('name')}" aria-label="${t('name')}">
      <button class="primary" ${disabled(!state.selections.size)}>${t('save')}</button></form>
      ${configurationRows(localConfigurations())}</section>
    <section class="section"><h2>${t('cloud')}</h2>
      ${state.session ? `<form id="save-cloud" class="actions"><input name="name" required maxlength="80" placeholder="${t('name')}" aria-label="${t('name')}">
        <button ${disabled(!state.selections.size)}>${t('save')}</button></form>
        <form id="receive" class="actions"><input name="code" required maxlength="36" placeholder="${t('code')}" aria-label="${t('code')}">
        <button>${t('receive')}</button></form>${configurationRows(state.remote, true)}` : cloud
        ? button('account', t('signIn'), 'account') : `<p class="empty">${t('cloudOff')}</p>`}
    </section>${desktop ? `<section class="section"><h2>${t('deployments')}</h2>
      <form id="approve-deployment" class="actions">
        <input name="name" required maxlength="48" pattern="[a-z0-9\\-]+" aria-label="${t('deployNameLabel')}" placeholder="${t('deployNameLabel')}">
        <button ${disabled(!selectedConfigIds().length)}>${t('deployApprove')}</button>
      </form>
      ${state.deployments.map(name => `<div class="row"><code class="item-text">nuse.exe --deploy ${esc(name)}</code>
        ${button('revoke-deployment',t('revoke'),'', 'quiet',`data-id="${esc(name)}"`)}</div>`).join('')}</section>` : ''}`;
}

function accountView() {
  if (state.session) {
    return heading('account') + social.account() + `<div class="row"><span class="item-icon">${icon('account',15)}</span>
      <span class="item-text">${esc(state.session.user.email)}</span>
      ${button('set-password',t('setPassword'),'','quiet')}${button('signOut',t('signOut'))}</div>`;
  }
  if (!cloud) return heading('account') + `<p class="empty">${t('cloudOff')}</p>`;
  const signup = state.authMode === 'signUp';
  const title = t(signup ? 'signUp' : 'signIn');
  return `<section class="auth-screen" aria-labelledby="auth-title">
    <img class="auth-mark brand-dark" src="/brand/mark-dark.svg" alt="">
    <img class="auth-mark brand-light" src="/brand/mark-light.svg" alt="">
    <h1 id="auth-title">${title}</h1>
    <form id="credentials" class="auth-fields" data-mode="${state.authMode}">
      <label>${t('email')}<input name="email" type="email" required autocomplete="email" maxlength="254"
        value="${esc(state.authEmail)}"></label>
      ${passwordField('password','password',signup ? 'new-password' : 'current-password')}
      ${signup ? passwordField('confirmPassword','confirmPassword','new-password') : ''}
      <p class="auth-error" role="alert" hidden></p>
      <button class="primary" type="submit" ${disabled(state.signingOut)}>${title}</button>
    </form>
    ${button('auth-mode',t(signup ? 'signIn' : 'signUp'),'','quiet',disabled(state.signingOut))}
  </section>`;
}

function passwordField(name, label, autocomplete) {
  return `<div class="password-field"><label for="auth-${name}">${t(label)}</label>
    <div class="password-control">
      <input id="auth-${name}" name="${name}" type="password" required autocomplete="${autocomplete}">
      <button type="button" data-action="show-password" data-id="auth-${name}" class="password-eye"
        aria-label="${t('showPassword')}" title="${t('showPassword')}" aria-pressed="false">${icon('eye',17)}</button>
    </div></div>`;
}

function showSetPassword() {
  dialog.innerHTML = `<form id="set-account-password" class="auth-fields">
    <h2>${t('setPassword')}</h2>
    ${passwordField('password','password','new-password')}
    <div class="actions">${button('cancel-password',t('cancel'),'','quiet')}
    <button type="submit" class="primary">${t('savePassword')}</button></div></form>`;
  dialog.showModal();
}

function authError(code) {
  return ({
    invalid_credentials:'badCredentials', email_not_confirmed:'confirmAccountEmail',
    weak_password:'weakPassword', user_already_exists:'accountExists',
    over_request_rate_limit:'authRateLimit', over_email_send_rate_limit:'authRateLimit',
    reauthentication_needed:'reauthenticate', same_password:'samePassword',
    signup_disabled:'authSignupDisabled', email_provider_disabled:'authEmailDisabled',
    email_address_invalid:'authInvalidEmail',
  })[code] ?? (Object.hasOwn(messages,code) ? code : 'cloudError');
}

function displayAuthError(form, key) {
  const status = form.querySelector('.auth-error');
  status.textContent = t(authError(key));
  status.hidden = false;
}

function settingsView() {
  const themes = { system:'systemTheme', dark:'darkTheme', light:'lightTheme' };
  return heading('settings') + `<section class="section"><div class="row">
    <span class="item-text">${t('language')}</span>${dropdown(state.language === 'pt' ? 'Português (Brasil)' : 'English',
    [button('language','English','','','data-value="en"'), button('language','Português (Brasil)','','','data-value="pt"')])}</div>
    <div class="row"><span class="item-text">${t('theme')}</span>${dropdown(t(themes[state.theme]),
    Object.entries(themes).map(([value, label]) => button('theme',t(label),'','',`data-value="${value}" ${state.theme === value ? 'aria-current="true"' : ''}`)))}</div>
    <div class="row"><span class="item-text">Nuse <small>${state.version ? `v${esc(state.version)}` : '—'}</small></span>
      ${button(state.availableUpdate ? 'updateInstall' : 'update', t(state.availableUpdate ? 'updateInstall' : 'update'))}</div>
    <div class="row"><span class="item-text">${t('support')}</span>${button('support', t('support'), 'heart', 'quiet')}</div>
    <button class="row settings-link" data-action="notifications"><span class="item-text">${t('notifications')}</span>
      ${countBadge()}${icon('forward')}</button>
    <div class="row"><span class="item-text">${t('announcements')}</span>
      ${button('announcements','','forward','quiet',`aria-label="${t('announcements')}" title="${t('announcements')}"`)}</div>
    </section>${assistant.settings()}`;
}

function notificationsView() {
  const locale = state.language === 'pt' ? 'pt-BR' : 'en';
  const formatTime = new Intl.DateTimeFormat(locale, { dateStyle:'medium', timeStyle:'short' });
  const entries = notifications.list();
  return `<div class="announcements-back">${button('settings-home',t('settings'),'back','quiet')}</div>` +
    heading('notifications',button('notifications-read-all',t('markAllRead'),'check','quiet',disabled(!notifications.unread()))) +
    (entries.length ? `<div class="notification-list">${entries.map(entry => `
      <article class="notification-item" ${entry.read ? '' : 'data-unread'}>
        <button class="notification-open" data-action="notification-open" data-id="${esc(entry.id)}">
          ${icon(entry.kind === 'success' ? 'check' : entry.kind === 'error' ? 'alert' : 'bell')}
          <span class="notification-copy"><span>${esc(t(entry.key))}</span>
            <time datetime="${new Date(entry.time).toISOString()}">${esc(formatTime.format(entry.time))}</time></span>
        </button>
        ${button('notification-toggle-read','',entry.read ? 'bell' : 'check','read-toggle',
          `data-id="${esc(entry.id)}" aria-label="${t(entry.read ? 'markUnread' : 'markRead')}" title="${t(entry.read ? 'markUnread' : 'markRead')}"`)}
      </article>`).join('')}</div>` : `<p class="empty">${t('noNotifications')}</p>`);
}

function announcementsView() {
  const locale = state.language === 'pt' ? 'pt-BR' : 'en';
  const formatDate = new Intl.DateTimeFormat(locale, { dateStyle:'medium', timeZone:'UTC' });
  return `<div class="announcements-back">${button('settings-home',t('settings'),'back','quiet')}</div>` +
    heading('announcements') + `<div class="announcements">${announcements.map(release => `
      <article class="announcement-release">
        <header><h2>v${esc(release.version)}</h2><time datetime="${esc(release.date)}">${esc(formatDate.format(new Date(`${release.date}T00:00:00Z`)))}</time></header>
        <ul>${release.items.map(item => `<li>${esc(item[state.language])}</li>`).join('')}</ul>
      </article>`).join('')}</div><div class="actions">${button('releases',t('releases'),'external','quiet')}</div>`;
}

function navigate(section) {
  social.resetVisit();
  state.section = section === 'friends' && !state.session ? 'account' : section;
  state.category = state.query = '';
  renderShell();
  monitor.setActive(section === 'monitor');
  if (section === 'configs' && state.session) refreshCloud().catch(error => notify(errorKey(error)));
  if (section === 'configs' && desktop) refreshDeployments().catch(error => notify(errorKey(error)));
  if (['friends','account'].includes(section) && state.session) social.refresh().catch(error => notify(errorKey(error)));
  if (section === 'assistant') assistant.enter().catch(error => notify(errorKey(error)));
  if (section === 'settings') assistant.settingsEnter();
}

async function refreshDeployments() {
  state.deployments = await invoke('list_deployments');
  if (state.section === 'configs') renderView();
}

async function submitMediaJob(submit, invokeJob) {
  state.busy = true;
  submit.disabled = true;
  submit.textContent = t('slow');
  try {
    await invokeJob();
    notify('mediaSaved');
  } catch (error) { notify(errorKey(error)); }
  finally {
    state.busy = false;
    submit.disabled = false;
    submit.textContent = t('review');
    if (state.section === 'queue') renderView(); else refreshStatus();
    void runQueue();
  }
}

function confirmAction(title, description, items = []) {
  dialog.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2>${description ? `<p>${esc(description)}</p>` : ''}
    ${items.length ? `<ul>${items.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : ''}
    <div class="actions"><button value="cancel" autofocus>${t('cancel')}</button><button class="primary" value="confirm">${t('confirm')}</button></div></form>`;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once:true }));
}

async function execute(action) {
  if (!desktop) return notify('nativeOnly');
  const section = state.section;
  const useChoco = section === 'apps' && state.packageManager === 'choco';
  const ids = action === 'upgrade' ? [] : [...state.selections].filter(id => {
    const item = itemsById.get(id);
    if (useChoco) return item.section === 'apps' && Boolean(item.choco);
    if (action === 'apply') return true;
    if (item.section !== section) return false;
    if (action === 'undo') return reversible(item);
    if (action === 'reinstall') return Boolean(item.store);
    if (action === 'deprovision') return Boolean(item.package);
    return item.section === 'apps' && Boolean(item.winget);
  });
  if (!ids.length && action !== 'upgrade') return notify('selection');
  if (queue.length >= 10) return notify('queueFull');
  const jobLabel = action === 'apply' && ids.every(id => itemsById.get(id).section === 'appx') ? 'removeStore'
    : action === 'apply' && ids.every(id => itemsById.get(id).section === 'apps') ? 'install' : action;
  const description = useChoco ? 'chocoReview' : action === 'undo' ? 'undoDefaults' : action === 'deprovision'
    ? 'deprovisionReview' : ids.some(id => itemsById.get(id).operation === 'ssh')
    ? 'sshReview' : ids.some(id => itemsById.get(id).operation?.startsWith('dns')) ? 'dnsReview' : 'admin';
  if (!await confirmAction(t(jobLabel), t(description), ids.map(id => label(itemsById.get(id))))) return;
  const command = useChoco ? { apply:'choco-install', uninstall:'choco-uninstall', 'upgrade-selected':'choco-upgrade', upgrade:'choco-all' }[action] : action;
  queue.push({ id:nextJobId++, label:jobLabel, status:'queued', action:command, ids });
  if (state.section === 'queue') renderView();
  void runQueue();
}

async function runQueue() {
  if (state.busy || !queue.length) return;
  state.busy = true;
  const job = queue[0];
  job.status = 'slow';
  if (state.section === 'queue') renderView(); else refreshStatus();
  try {
    const result = await invoke('run_job', { action:job.action, ids:job.ids });
    job.status = result.restartRequired ? 'restartRequired' : 'done';
    for (const section of new Set(job.ids.map(id => itemsById.get(id).section))) scanned.delete(section);
    if (job.action === 'upgrade' || job.action === 'choco-all') scanned.delete('apps');
    notify(job.status);
  } catch (error) {
    job.status = errorKey(error);
    notify(job.status);
  } finally {
    queue.shift();
    jobHistory.unshift(job);
    jobHistory.splice(20);
    state.busy = false;
    state.packageProgress = null;
    if (state.section === 'queue' || catalogSections.includes(state.section)) renderView();
    void runQueue();
  }
}

function selectItem(id) {
  const choice = itemsById.get(id)?.choice;
  if (choice) {
    for (const selected of state.selections) {
      if (itemsById.get(selected)?.choice === choice) state.selections.delete(selected);
    }
  }
  state.selections.add(id);
}

async function scanCatalog() {
  if (!desktop) return notify('nativeOnly');
  if (state.busy) return notify('busy');
  const section = state.section;
  if (scansInProgress.has(section)) return;
  scansInProgress.add(section);
  renderView();
  try {
    const ids = await invoke('scan_catalog', { section });
    scanned.set(section, new Set(ids));
    if (section === 'tweaks' && state.section === section) {
      for (const id of ids) selectItem(id);
    }
    notify(ids.length ? 'scanDone' : 'scanEmpty');
  } finally {
    scansInProgress.delete(section);
    if (state.section === section) renderView();
  }
}
function loadSelection(selections) {
  state.selections = new Set(readSelections(selections, knownIds));
  const item = itemsById.get(state.selections.values().next().value);
  navigate(item.section);
  notify('loaded');
}

async function refreshCloud() {
  const user = state.session?.user.id;
  if (!user) return;
  const [configs, shares] = await Promise.all([
    cloud.from('configurations').select('id,name,selections').order('created_at', { ascending:false }),
    cloud.from('configuration_shares').select('code,configuration_id'),
  ]);
  if (state.session?.user.id !== user) return;
  state.remote = checked(configs);
  state.shares = checked(shares);
  if (state.section === 'configs') renderView();
}

async function shareConfiguration(id) {
  let share = state.shares.find(record => record.configuration_id === id);
  if (!share) {
    const result = await cloud.from('configuration_shares').insert({ configuration_id:id })
      .select('code,configuration_id').single();
    if (result.error?.code === '23505') {
      share = checked(await cloud.from('configuration_shares').select('code,configuration_id')
        .eq('configuration_id', id).single());
    } else {
      share = checked(result);
    }
  }
  try { await navigator.clipboard.writeText(share.code); notify('copied'); }
  catch {
    dialog.innerHTML = `<form method="dialog"><h2>${t('code')}</h2><input readonly value="${esc(share.code)}" aria-label="${t('code')}">
      <div class="actions"><button>${t('confirm')}</button></div></form>`;
    dialog.showModal();
    dialog.querySelector('input').select();
  }
  await refreshCloud();
}

async function checkUpdate(manual = false) {
  if (!desktop) return manual && notify('nativeOnly');
  try {
    state.availableUpdate = await check({ timeout: 12000 });
    if (state.availableUpdate) notify('updateAvailable');
    else if (manual) notify('current');
    if (state.section === 'settings') renderView();
  } catch {
    if (manual) notify('updateError');
  }
}

async function installUpdate() {
  if (state.busy) return notify('busy');
  if (!state.availableUpdate || !await confirmAction(t('updateInstall'), '')) return;
  state.busy = true;
  try {
    notify('installing');
    await state.availableUpdate.downloadAndInstall();
    await relaunch();
  } finally { state.busy = false; }
}

document.addEventListener('input', event => {
  if (event.target.matches('[data-ai-form="message"] textarea')) assistant.setDraft(event.target.value);
  const authStatus = event.target.closest('#credentials')?.querySelector('.auth-error');
  if (authStatus) authStatus.hidden = true;
  if (event.target.id === 'search') {
    state.query = event.target.value;
    renderRows();
  }
});
document.addEventListener('keydown', event => {
  if (event.ctrlKey && event.key.toLowerCase() === 'f' && catalogSections.includes(state.section) && !dialog.open) {
    event.preventDefault();
    const search = document.querySelector('#search');
    search.focus();
    search.select();
    return;
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing ||
      !event.target.matches('[data-ai-form="message"] textarea')) return;
  event.preventDefault();
  const form = event.target.form;
  const send = form.querySelector('button[type="submit"], button.primary');
  if (send && !send.disabled) form.requestSubmit(send);
});
document.addEventListener('change', async event => {
  const input = event.target;
  if (input.name === 'mode' && input.form?.id === 'setup-media') {
    const fields = input.form;
    const mode = input.value;
    fields.querySelector('[data-media-source]').hidden = mode === 'xml';
    fields.querySelector('[data-media-image]').hidden = mode === 'xml';
    fields.elements.source.required = mode !== 'xml';
    fields.querySelector('[data-media-destination]').textContent = t({ xml:'outputXml', iso:'outputIso', usb:'outputUsb' }[mode]);
    fields.querySelector('[data-media-help]').textContent = t({ xml:'setupXmlHelp', iso:'setupIsoHelp', usb:'setupUsbHelp' }[mode]);
  } else if ('aiSync' in input.dataset) {
    try { await assistant.toggleSync(input.checked); }
    catch (error) { notify(errorKey(error)); }
  } else if (input.id === 'ai-attachment-input' && input.files.length) {
    await assistant.addFiles([...input.files]);
    input.value = '';
  } else if (input.dataset.select) {
    if (input.checked) selectItem(input.dataset.select);
    else state.selections.delete(input.dataset.select);
    for (const control of document.querySelectorAll('[data-select]')) {
      control.checked = state.selections.has(control.dataset.select);
    }
    refreshStatus();
  } else if (input.id === 'avatar-file' && input.files[0]) {
    try { await social.editPhoto(input.files[0]); }
    catch (error) { notify(errorKey(error)); }
    input.value = '';
  } else if (input.id === 'import' && input.files[0]) {
    try {
      if (input.files[0].size > 100000) throw new Error('importInvalid');
      const bytes = new Uint8Array(await input.files[0].arrayBuffer());
      const encoding = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le' : 'utf-8';
      loadSelection(JSON.parse(new TextDecoder(encoding).decode(bytes)));
    } catch { notify('importInvalid'); }
    input.value = '';
  }
});
document.addEventListener('click', async event => {
  const control = event.target.closest('button');
  if (!control) return;
  const { action, section, value, id, remote } = control.dataset;
  try {
    if (section) return navigate(section);
    if (action?.startsWith('ai-')) return await assistant.action(action.slice(3),control);
    if (action?.startsWith('social-')) return await social.handleAction(action.slice(7), control);
    if (control.dataset.window) {
      return await ({ minimize: () => windowHandle.minimize(), maximize: async () => {
          await windowHandle.toggleMaximize();
          await syncMaximized();
        },
        close: () => windowHandle.close() })[control.dataset.window]();
    }
    if (action === 'toggle-sidebar') {
      state.sidebarOpen = !state.sidebarOpen;
      localStorage.setItem('nuse.sidebar',state.sidebarOpen ? 'open' : 'hidden');
      applySidebar();
      return;
    }
    if (action === 'announcements') return navigate('announcements');
    if (action === 'settings-home') return navigate('settings');
    if (action === 'notifications') return navigate('notifications');
    if (action === 'monitor-toggle') return monitor.toggle();
    if (action === 'notification-dismiss') return dismissToast(id);
    if (action === 'notification-open') {
      const entry = notifications.get(id);
      if (!entry) return;
      notifications.mark(id,true);
      dismissToast(id);
      refreshNotificationCounts();
      return navigate(entry.target);
    }
    if (action === 'notification-toggle-read') {
      const entry = notifications.get(id);
      if (!entry) return;
      notifications.mark(id,!entry.read);
      if (!entry.read) dismissToast(id);
      refreshNotificationCounts();
      renderView();
      [...document.querySelectorAll('[data-action="notification-toggle-read"]')]
        .find(button => button.dataset.id === id)?.focus();
      return;
    }
    if (action === 'notifications-read-all') {
      notifications.markAll();
      for (const id of toasts.keys()) dismissToast(id);
      refreshNotificationCounts();
      renderView();
      return;
    }
    if (['apply','undo','uninstall','upgrade','upgrade-selected','reinstall','deprovision'].includes(action)) return await execute(action);
    if (action === 'scan-catalog') return await scanCatalog();
    if (action === 'technical') return showTechnical(itemsById.get(id));
    if (action === 'job-queue') return navigate('queue');
    if (action === 'open-tools') return navigate('tools');
    if (action === 'open-media') return navigate('media');
    if (action === 'open-offline') return navigate('offline');
    if (action === 'revoke-deployment') {
      if (!await confirmAction(t('revoke'), t('deployments'), [id])) return;
      await invoke('revoke_deployment', { name:id });
      await refreshDeployments();
      return notify('revoked');
    }
    if (action === 'package-manager') {
      state.packageManager = value;
      return renderView();
    }
    if (action === 'cancel-job' || action === 'move-job') {
      const index = queue.findIndex(job => job.id === Number(id) && job.status === 'queued');
      if (index > 0 && action === 'cancel-job') queue.splice(index, 1);
      if (index > 1 && action === 'move-job') [queue[index - 1], queue[index]] = [queue[index], queue[index - 1]];
      return renderView();
    }
    if (['support','releases','logs'].includes(action)) {
      if (!desktop) return action === 'support' ? window.open('https://buymeacoffee.com/emireln', '_blank', 'noopener') : notify('nativeOnly');
      return await invoke('open_link', { kind:action });
    }
    if (action === 'category') { state.category = value; renderView(); }
    if (action === 'preset') {
      catalog.presets[value].forEach(selectItem);
      renderView();
    }
    if (action === 'clear') { state.selections.clear(); renderView(); }
    if (action === 'language') {
      state.language = value;
      for (const id of toasts.keys()) dismissToast(id);
      localStorage.setItem('nuse.lang', value);
      renderShell();
      if (desktop) await invoke('tray_language', { pt:value === 'pt' });
    }
    if (action === 'theme') {
      state.theme = value;
      localStorage.setItem('nuse.theme',value);
      updateTheme();
      renderView();
    }
    if (action === 'import') document.querySelector('#import').click();
    if (action === 'export' && selectedConfigIds().length) {
      const blob = new Blob([JSON.stringify(selectedConfigIds(), null, 2)], { type:'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'nuse-configuration.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    if (action === 'account') navigate('account');
    if (action === 'show-password') {
      const field = control.closest('form')?.querySelector(`#${id}`);
      if (!field) return;
      const show = field.type === 'password';
      field.type = show ? 'text' : 'password';
      const label = t(show ? 'hidePassword' : 'showPassword');
      control.title = label;
      control.setAttribute('aria-label',label);
      control.setAttribute('aria-pressed',String(show));
      control.innerHTML = icon(show ? 'eyeOff' : 'eye',17);
      return;
    }
    if (action === 'auth-mode') {
      state.authEmail = document.querySelector('#credentials input[name="email"]')?.value ?? '';
      state.authMode = state.authMode === 'signIn' ? 'signUp' : 'signIn';
      renderView();
      document.querySelector('#credentials input[name="email"]')?.focus();
    }
    if (action === 'set-password' && state.session) showSetPassword();
    if (action === 'cancel-password') dialog.close();
    if (action === 'signOut' && cloud && state.session && !state.signingOut) {
      state.signingOut = true;
      const pending = signOutLocally(cloud.auth, localStorage);
      applyAuthSession(null);
      try { await pending; }
      finally {
        state.signingOut = false;
        if (state.section === 'account') renderView();
      }
    }
    if (action === 'update') await checkUpdate(true);
    if (action === 'updateInstall') await installUpdate();
    if (action === 'load') loadSelection((remote === 'true' ? state.remote : localConfigurations()).find(row => row.id === id).selections);
    if (action === 'share') await shareConfiguration(id);
    if (action === 'revoke') {
      if (!await confirmAction(t('revoke'), '')) return;
      checked(await cloud.from('configuration_shares').delete().eq('configuration_id', id));
      await refreshCloud();
      notify('revoked');
    }
    if (action === 'delete') {
      if (!await confirmAction(t('delete'), '')) return;
      if (remote === 'true') {
        checked(await cloud.from('configurations').delete().eq('id', id));
        await refreshCloud();
      } else {
        writeLocal(localConfigurations().filter(row => row.id !== id));
        renderView();
      }
    }
  } catch (error) { notify(errorKey(error)); }
});
document.addEventListener('submit', async event => {
  if (event.target.closest('dialog') && !event.target.dataset.socialForm &&
      event.target.id !== 'set-account-password') return;
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  const submit = event.submitter ?? form.querySelector('button');
  if (form.id === 'offline-image') {
    if (!desktop) return notify('nativeOnly');
    if (state.busy) return notify('busy');
    const source = data.get('source').trim();
    const destination = data.get('destination').trim();
    const updates = data.get('updates').split(/\r?\n/).map(path => path.trim()).filter(Boolean);
    const options = { source, imageIndex:Number(data.get('imageIndex')), driverFolder:data.get('driverFolder').trim() || null,
      includeSystemDrivers:data.has('includeSystemDrivers'),
      updates, ids:data.has('includeSelection') ? offlineSelection() : [], cleanup:data.has('cleanup') };
    const items = [source, destination, `${t('offlineIndex')} · ${options.imageIndex}`];
    if (options.driverFolder) items.push(options.driverFolder);
    if (options.includeSystemDrivers) items.push(t('offlineSystemDrivers'));
    items.push(...updates, ...options.ids.map(id => label(itemsById.get(id))));
    if (options.cleanup) items.push(t('offlineCleanup'));
    if (!await confirmAction(t('offlineImage'), t('offlineHelp'), items)) return;
    await submitMediaJob(submit, () => invoke('service_image', { options, destination }));
    return;
  }
  if (form.id === 'setup-media') {
    if (!desktop) return notify('nativeOnly');
    if (state.busy) return notify('busy');
    const mode = data.get('mode');
    const source = data.get('source').trim();
    const destination = data.get('destination').trim();
    const imageOverride = data.get('imageOverride').trim() || null;
    const options = { locale:data.get('setupLocale'), computerName:data.get('computerName').trim(),
      imageIndex:data.get('imageIndex') ? Number(data.get('imageIndex')) : null, timeZone:data.get('timeZone'),
      tweaks:data.has('includeTweaks') ? setupTweakIds() : [] };
    const items = mode === 'xml' ? [destination] : [source, destination];
    if (mode !== 'xml' && imageOverride) items.push(imageOverride);
    items.push(...options.tweaks.map(id => label(itemsById.get(id))));
    const mediaHelp = t({ xml:'setupXmlHelp', iso:'setupIsoHelp', usb:'setupUsbHelp' }[mode]);
    const description = options.tweaks.length ? `${mediaHelp} ${t('setupTweaksReview')}` : mediaHelp;
    if (!await confirmAction(t('setupMedia'), description, items)) return;
    await submitMediaJob(submit, () => mode === 'xml' ? invoke('save_answer_file', { options, destination })
      : invoke('build_setup_media', { options, source, destination, usb:mode === 'usb', imageOverride }));
    return;
  }
  if (submit?.disabled) return;
  if (submit) submit.disabled = true;
  try {
    if (form.dataset.socialForm) return await social.submit(form);
    if (form.dataset.aiForm) return await assistant.submit(form);
    if (form.id === 'approve-deployment') {
      const name = data.get('name').trim();
      const ids = selectedConfigIds();
      if (!ids.length) return notify('selection');
      if (!await confirmAction(t('deployApprove'), t('deployReview'), [name, ...ids.map(id => label(itemsById.get(id)))])) return;
      await invoke('approve_deployment', { name, ids });
      await refreshDeployments();
      return notify('deployApproved');
    }
    if (form.id === 'credentials') {
      const signup = form.dataset.mode === 'signUp';
      const { credentials, error } = validateCredentials(data, signup);
      if (error) {
        displayAuthError(form,error);
        form.elements.namedItem('confirmPassword').focus();
        return;
      }
      const switcher = document.querySelector('[data-action="auth-mode"]');
      if (switcher) switcher.disabled = true;
      try {
        const result = await authenticate(cloud.auth, form.dataset.mode, credentials);
        if (result.error) return displayAuthError(form,result.error);
        form.reset();
        state.authEmail = '';
        state.authMode = 'signIn';
        applyAuthSession(result.session);
      } catch {
        displayAuthError(form,'authConnection');
      } finally {
        if (switcher) switcher.disabled = false;
      }
      return;
    }
    if (form.id === 'set-account-password') {
      if (!state.session) return;
      const result = await cloud.auth.updateUser({ password:String(data.get('password')) });
      if (result.error) return notify(authError(result.error.code));
      form.reset();
      dialog.close();
      notify('passwordSaved');
      return;
    }
    if (form.id.startsWith('save-')) {
      const name = data.get('name').trim();
      const selections = selectedConfigIds();
      if (!name || !selections.length) return notify('selection');
      const row = { name, selections };
      if (form.id === 'save-cloud') {
        checked(await cloud.from('configurations').insert(row));
        await refreshCloud();
      } else {
        writeLocal([{ ...row, id:crypto.randomUUID() }, ...localConfigurations()]);
        renderView();
      }
      notify('saved');
    }
    if (form.id === 'receive') {
      const code = data.get('code').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(code)) return notify('missing');
      const [config] = checked(await cloud.rpc('open_configuration_share', { share_code:code }));
      if (!config) return notify('missing');
      loadSelection(config.selections);
    }
  } catch (error) { notify(errorKey(error)); }
  finally { if (submit) submit.disabled = false; }
});

systemDark.addEventListener('change', updateTheme);
narrowWindow.addEventListener('change', () => {
  if (localStorage.getItem('nuse.sidebar') !== null) return;
  state.sidebarOpen = !narrowWindow.matches;
  applySidebar();
});
installDropdowns();
updateTheme();
renderShell();
function applyAuthSession(session) {
  const changed = state.session?.user.id !== session?.user.id;
  state.session = session;
  if (!changed) return;
  state.remote = []; state.shares = []; social.clear();
  if (!session && state.section === 'friends') {
    navigate('account');
    return;
  }
  const nav = document.querySelector('.rail-bottom');
  if (nav) nav.innerHTML = bottomNav();
  if (changed && ['account','configs','friends'].includes(state.section)) renderView();
  if (changed && session && state.section === 'configs') setTimeout(() => refreshCloud().catch(error => notify(errorKey(error))), 0);
  if (changed && session && ['account','friends'].includes(state.section)) {
    setTimeout(() => social.refresh().catch(error => notify(errorKey(error))),0);
  }
  if (changed && state.section === 'assistant') {
    setTimeout(() => assistant.enter().catch(error => notify(errorKey(error))),0);
  }
  if (changed && state.section === 'settings') renderView();
}
if (cloud) cloud.auth.onAuthStateChange((_event, session) => {
  if (state.signingOut && session) return;
  applyAuthSession(session);
});
if (desktop) {
  listen('nuse-package-progress', ({ payload }) => {
    if (!state.busy || !itemsById.has(payload.id)) return;
    state.packageProgress = payload;
    refreshStatus();
  }).catch(() => {});
  const syncWindow = () => syncMaximized().catch(() => {});
  syncWindow();
  windowHandle.onResized(syncWindow).catch(() => {});
  invoke('app_version').then(version => {
    state.version = version;
    if (state.section === 'settings') renderView();
  }).catch(() => {});
  invoke('tray_language', { pt:state.language === 'pt' }).catch(() => {});
  setTimeout(checkUpdate, 2500);
  setInterval(checkUpdate, 6 * 60 * 60 * 1000);
}
