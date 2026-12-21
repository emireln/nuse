import { icon } from './icons.js';
import { chartPaths, createHistory, formatBytes } from './monitor-data.js';

const interval = 1000;
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

export function createMonitor({ invoke, desktop, t, esc, button, heading, locale, render }) {
  const history = createHistory();
  let active = false, paused = false, running = false, failed = false;
  let sample = null, inventory = null, inventoryState = 'idle';
  const shouldRun = () => desktop && active && !paused && !document.hidden;
  const bytes = (value, rate = false) => formatBytes(value,locale(),rate);
  const percent = value => Number.isFinite(value)
    ? `${new Intl.NumberFormat(locale(),{ maximumFractionDigits:0 }).format(value)}%` : '—';
  const number = value => Number.isFinite(value) ? new Intl.NumberFormat(locale()).format(value) : '—';
  const line = (key, max = 100, secondary = '') => {
    const primary = chartPaths(history.get(key),max);
    const second = secondary ? chartPaths(history.get(secondary),max) : null;
    return `<div class="monitor-plot"><div class="monitor-chart-label"><span>${t('lastMinute')}</span>
      <span>${secondary ? esc(bytes(max,true)) : '100%'}</span></div>
      <svg class="monitor-chart" viewBox="0 0 300 76" preserveAspectRatio="none" aria-hidden="true">
      <path class="monitor-gridlines" d="M0 19H300 M0 38H300 M0 57H300 M0 75H300"/>
      <path class="monitor-area" d="${primary.area}"/><path class="monitor-line" d="${primary.line}"/>
      ${second ? `<path class="monitor-line secondary" d="${second.line}"/>` : ''}
    </svg></div>`;
  };
  const details = pairs => `<dl class="monitor-stats">${pairs.map(([label,value]) =>
    `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
  const card = (glyph, title, name, value, caption, chart, pairs) => `<article class="monitor-card">
    <header><span class="monitor-icon">${icon(glyph,20)}</span><div><h2>${esc(title)}</h2>
      ${name ? `<p>${esc(name)}</p>` : ''}</div></header>
    <div class="monitor-value"><strong>${esc(value)}</strong><span>${esc(caption)}</span></div>
    ${chart}${details(pairs)}</article>`;
  function liveCards() {
    if (!desktop) return `<p class="empty">${t('nativeOnly')}</p>`;
    if (!sample) return `<p class="empty" role="status">${t(failed ? 'monitorFailed' : 'monitorLoading')}</p>`;
    const used = Math.max(0,sample.memoryTotal - sample.memoryAvailable);
    const ram = sample.memoryTotal ? 100 * used / sample.memoryTotal : null;
    const cpuDetails = [[t('cores'),number(inventory?.cores)], [t('threads'),number(inventory?.threads)],
      [t('clock'),Number.isFinite(sample.cpuMhz) ? `${new Intl.NumberFormat(locale(),{maximumFractionDigits:2}).format(sample.cpuMhz / 1000)} GHz` : '—']];
    const cards = [
      card('cpu','CPU',inventory?.cpu,percent(sample.cpu),t('utilization'),line('cpu'),cpuDetails),
      ...sample.gpus.map(gpu => {
        const dedicated = gpu.dedicatedTotal > 0;
        const memory = [
          [t(dedicated ? 'dedicatedMemory' : 'sharedMemory'), `${bytes(dedicated ? gpu.dedicatedUsed : gpu.sharedUsed)} / ${bytes(dedicated ? gpu.dedicatedTotal : gpu.sharedTotal)}`],
        ];
        if (dedicated && gpu.sharedTotal > 0) memory.push([t('sharedMemory'), `${bytes(gpu.sharedUsed)} / ${bytes(gpu.sharedTotal)}`]);
        return card('gpu','GPU',gpu.name,percent(gpu.utilization),t('utilization'),line(`gpu:${gpu.id}`),memory);
      }),
      ...(!sample.gpus.length ? [card('gpu','GPU','', '—',t('monitorUnavailable'),line('gpu:none'),[])] : []),
      card('memory','RAM','',percent(ram),t('memoryUsed'),line('ram'),[
        [t('used'),bytes(used)],[t('available'),bytes(sample.memoryAvailable)],[t('total'),bytes(sample.memoryTotal)],
      ]),
      ...sample.volumes.map(volume => card('drive',volume.drive,volume.name || t('localDisk'),
        percent(volume.active),t('diskActivity'),line(`disk:${volume.drive}`),[
          [t('used'),`${bytes(volume.total - volume.free)} / ${bytes(volume.total)}`],
          [t('read'),bytes(volume.readRate,true)],[t('write'),bytes(volume.writeRate,true)],
        ])),
    ];
    const rates = [sample.receiveRate,sample.sendRate].filter(Number.isFinite);
    const max = Math.max(1024 * 1024,...history.get('receive').filter(Number.isFinite),...history.get('send').filter(Number.isFinite));
    cards.push(card('network',t('network'),'',rates.length ? bytes(rates.reduce((a,b) => a+b,0),true) : '—',
      t('networkTraffic'),line('receive',max,'send'),[
        [t('download'),bytes(sample.receiveRate,true)],[t('upload'),bytes(sample.sendRate,true)],
      ]));
    return `<div class="monitor-grid">${cards.join('')}</div>`;
  }
  function hardware() {
    if (!inventory) return '';
    const disks = Array.isArray(inventory.disks) ? inventory.disks.filter(Boolean) : [];
    return `<section class="monitor-hardware"><h2>${t('hardwareDetails')}</h2>
      <dl class="monitor-inventory">
        <div><dt>${t('motherboard')}</dt><dd>${esc(inventory.board || '—')}</dd></div>
        <div><dt>Windows</dt><dd>${esc(inventory.os || '—')}</dd></div>
        ${disks.map(disk => `<div><dt>${esc(disk.name || t('physicalDrive'))}</dt><dd>
          ${esc(['SSD','HDD','SCM'].includes(disk.media) ? disk.media : t('unknownMedia'))} · ${esc(bytes(disk.size))}</dd></div>`).join('')}
      </dl></section>`;
  }
  function status() {
    return t(!desktop ? 'monitorUnavailable' : paused ? 'monitorPaused' : failed ? 'monitorUnavailable' : sample ? 'monitorLive' : 'monitorConnecting');
  }
  function page() {
    return heading('monitor',`<div class="monitor-controls"><span id="monitor-status" class="monitor-status" data-paused="${paused}" data-failed="${failed}">${status()}</span>
      ${desktop ? button('monitor-toggle',t(paused ? 'resume' : 'pause'),paused ? 'play' : 'pause','quiet') : ''}</div>`) +
      `<div id="monitor-live">${liveCards()}</div><div id="monitor-inventory">${hardware()}</div>`;
  }
  function paint(includeInventory = false) {
    if (!active) return;
    const live = document.querySelector('#monitor-live');
    const details = document.querySelector('#monitor-inventory');
    const indicator = document.querySelector('#monitor-status');
    if (live) live.innerHTML = liveCards();
    if (details && includeInventory) details.innerHTML = hardware();
    if (indicator) {
      indicator.textContent = status();
      indicator.dataset.paused = String(paused);
      indicator.dataset.failed = String(failed);
    }
  }
  function record(data) {
    history.push('cpu',data.cpu);
    history.push('ram',data.memoryTotal ? 100 * (data.memoryTotal-data.memoryAvailable)/data.memoryTotal : null);
    for (const gpu of data.gpus) history.push(`gpu:${gpu.id}`,gpu.utilization);
    for (const volume of data.volumes) history.push(`disk:${volume.drive}`,volume.active);
    history.push('receive',data.receiveRate);
    history.push('send',data.sendRate);
  }
  function loadInventory() {
    if (inventoryState !== 'idle') return;
    inventoryState = 'loading';
    invoke('monitor_inventory').then(data => { inventory = data; inventoryState = 'ready'; paint(true); })
      .catch(() => { inventoryState = 'failed'; });
  }
  async function run() {
    if (running || !shouldRun()) return;
    running = true;
    loadInventory();
    try {
      while (shouldRun()) {
        try {
          const data = await invoke('monitor_sample');
          if (shouldRun()) { sample = data; failed = false; record(data); paint(); }
        } catch {
          if (shouldRun()) { failed = true; paint(); }
        }
        if (shouldRun()) await delay(interval);
      }
    } finally {
      try { await invoke('monitor_stop'); } catch { /* The window may be closing. */ }
      running = false;
      if (shouldRun()) run();
    }
  }
  function setActive(value) {
    active = value;
    if (!active) { history.clear(); sample = null; failed = false; }
    if (active && inventoryState === 'failed') inventoryState = 'idle';
    if (shouldRun()) run();
  }
  function toggle() {
    paused = !paused;
    if (shouldRun()) run();
    render();
  }
  document.addEventListener('visibilitychange', () => { if (shouldRun()) run(); });
  return { page, setActive, toggle };
}
