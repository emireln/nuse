export const historyLength = 60;

export function createHistory() {
  const values = new Map();
  return {
    push(key, value) {
      const series = values.get(key) ?? [];
      series.push(Number.isFinite(value) && value >= 0 ? value : null);
      if (series.length > historyLength) series.shift();
      values.set(key,series);
    },
    get: key => values.get(key) ?? [],
    clear: () => values.clear(),
  };
}

// Gaps remain visible when a Windows counter is unavailable.
export function chartPaths(values, maximum, width = 300, height = 76) {
  const max = Math.max(1, maximum);
  const segments = [];
  let segment = [];
  const start = historyLength - Math.min(values.length,historyLength);
  values.slice(-historyLength).forEach((value,index) => {
    if (value === null || !Number.isFinite(value)) {
      if (segment.length) segments.push(segment);
      segment = [];
      return;
    }
    const x = (start + index) / (historyLength - 1) * width;
    const y = height - Math.min(max,Math.max(0,value)) / max * (height - 4) - 2;
    segment.push([Number(x.toFixed(2)),Number(y.toFixed(2))]);
  });
  if (segment.length) segments.push(segment);
  const line = segments.map(points => {
    const path = points.map(([x,y],i) => `${i ? 'L' : 'M'}${x} ${y}`).join(' ');
    return points.length === 1 ? `${path} l0.01 0` : path;
  }).join(' ');
  const area = segments.filter(points => points.length > 1).map(points =>
    `M${points[0][0]} ${height} ${points.map(([x,y]) => `L${x} ${y}`).join(' ')} L${points.at(-1)[0]} ${height} Z`).join(' ');
  return { line, area };
}

export function formatBytes(bytes, locale, rate = false) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B','KiB','MiB','GiB','TiB','PiB'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  const number = new Intl.NumberFormat(locale,{ maximumFractionDigits:unit ? 1 : 0 }).format(value);
  return `${number} ${units[unit]}${rate ? '/s' : ''}`;
}
