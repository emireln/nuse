let mascot = null;
let host = null;

export function updateMascot(container) {
  if (!container) {
    mascot?.dispose();
    mascot = null;
    host = null;
    return;
  }
  if (host && host !== container) {
    container.replaceWith(host);
    return;
  }
  if (host) return;
  host = container;
  import('./mascot.js').then(({ NuseMascot }) => {
    if (host !== container || !container.isConnected) return;
    try {
      mascot = new NuseMascot(container);
      container.dataset.ready = 'true';
    } catch {
      container.querySelector('canvas')?.remove();
    }
  }).catch(() => {});
}
