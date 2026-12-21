const gap = 6;
const edge = 10;

export function menuPlacement(anchor, menu, viewport) {
  const leftEdge = viewport.left + edge;
  const rightEdge = viewport.left + viewport.width - edge;
  const topEdge = viewport.top + edge;
  const bottomEdge = viewport.top + viewport.height - edge;
  const floor = Math.max(0, bottomEdge - anchor.bottom - gap);
  const ceiling = Math.max(0, anchor.top - gap - topEdge);
  const above = menu.height > floor && ceiling > floor;
  const maxHeight = Math.min(menu.height, above ? ceiling : floor);
  const width = Math.min(Math.max(menu.width, anchor.width), Math.max(0, rightEdge - leftEdge));
  return {
    top: above ? anchor.top - gap - maxHeight : anchor.bottom + gap,
    left: Math.max(leftEdge, Math.min(anchor.left, rightEdge - width)),
    width,
    maxHeight,
    above,
  };
}

function position(details) {
  const anchor = details.querySelector('summary');
  const menu = details.querySelector('.dropdown-menu');
  if (!anchor || !menu?.matches(':popover-open')) return;
  const rect = anchor.getBoundingClientRect();
  const scroll = details.closest('.scroll')?.getBoundingClientRect();
  if (scroll && (rect.bottom <= scroll.top || rect.top >= scroll.bottom ||
      rect.left >= scroll.right || rect.right <= scroll.left)) {
    details.open = false;
    return;
  }
  const visual = window.visualViewport;
  const viewport = {
    width:visual?.width ?? document.documentElement.clientWidth,
    height:visual?.height ?? document.documentElement.clientHeight,
    left:visual?.offsetLeft ?? 0,
    top:visual?.offsetTop ?? 0,
  };
  // Measure intrinsic width before applying the viewport clamp. scrollHeight
  // remains the full content height after the cap is applied.
  menu.style.width = 'max-content';
  menu.style.maxWidth = `${Math.max(0, Math.min(340,viewport.width - 2*edge))}px`;
  menu.style.maxHeight = 'none';
  const placed = menuPlacement(rect, {
    width:menu.getBoundingClientRect().width,
    height:Math.min(320,menu.scrollHeight + 2),
  }, viewport);
  if (placed.maxHeight <= 12) {
    details.open = false;
    return;
  }
  menu.style.left = `${placed.left}px`;
  menu.style.top = `${placed.top}px`;
  menu.style.width = `${placed.width}px`;
  menu.style.maxHeight = `${placed.maxHeight}px`;
  menu.dataset.side = placed.above ? 'above' : 'below';
}

export function installDropdowns() {
  let pending = 0;
  const reflow = () => {
    if (pending) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      document.querySelectorAll('.dropdown[open]').forEach(position);
    });
  };
  document.addEventListener('toggle', event => {
    const details = event.target;
    if (!details.matches('details.dropdown')) return;
    const menu = details.querySelector('.dropdown-menu');
    if (!menu) return;
    if (details.open) {
      for (const other of document.querySelectorAll('.dropdown[open]')) {
        if (other !== details) other.open = false;
      }
      if (!menu.matches(':popover-open')) menu.showPopover();
      position(details);
    } else if (menu.matches(':popover-open')) {
      menu.hidePopover();
    }
  }, true);
  document.addEventListener('click', event => {
    document.querySelectorAll('.dropdown[open]').forEach(details => {
      if (!details.contains(event.target)) details.open = false;
    });
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const open = document.querySelector('.dropdown[open]');
    if (!open) return;
    event.preventDefault();
    open.open = false;
    open.querySelector('summary')?.focus();
  });
  document.addEventListener('scroll', reflow, true);
  window.addEventListener('resize', reflow);
  window.visualViewport?.addEventListener('resize', reflow);
  window.visualViewport?.addEventListener('scroll', reflow);
}
