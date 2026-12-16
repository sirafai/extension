// A one-line confirmation drawn over the page a capture happened on. The same
// pill the x.com overlay shows, for the Instagram orchestrator (ADR-0054);
// kept apart from `x-orchestrator.content.ts` so that file is untouched.
import { direction } from './i18n';

export function showToast(text: string): void {
  const el = document.createElement('div');
  el.dir = direction();
  el.textContent = text;
  el.setAttribute('role', 'status');
  Object.assign(el.style, {
    position: 'fixed',
    bottom: '24px',
    insetInlineStart: '50%',
    transform: 'translateX(-50%) translateY(8px)',
    zIndex: '2147483647',
    background: '#15181c',
    color: '#fff',
    padding: '10px 16px',
    borderRadius: '9999px',
    font: '500 13px/1.2 system-ui, -apple-system, sans-serif',
    boxShadow: '0 6px 20px rgba(0,0,0,.35)',
    opacity: '0',
    transition: 'opacity .2s ease, transform .2s ease',
    pointerEvents: 'none',
  });
  document.body?.appendChild(el);
  requestAnimationFrame(() => {
    el.style.opacity = '1';
    el.style.transform = 'translateX(-50%) translateY(0)';
  });
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 250);
  }, 2200);
}
