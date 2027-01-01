import { c } from '../../adapters/campus-data.js';
export function readImageAsDataUrl(file: File, maxDataLength: number): Promise<string> {
  if (!file.type.startsWith('image/')) {
    return Promise.reject(new Error(c.brandFileInvalid));
  }
  const maxBytes = Math.floor((maxDataLength * 3) / 4);
  if (file.size > maxBytes) {
    return Promise.reject(new Error(c.brandFileTooLarge));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const out = typeof reader.result === 'string' ? reader.result : '';
      if (!out || out.length > maxDataLength) reject(new Error(c.brandFileTooLarge));
      else resolve(out);
    };
    reader.onerror = () => reject(new Error(c.brandFileInvalid));
    reader.readAsDataURL(file);
  });
}
export function applyBrandTheme(theme: 'light' | 'dark') {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem('campus_theme', theme);
  } catch {
    // Private browsing can restrict storage. The live theme still applies.
    return;
  }
}
export function syncSelectors(main: HTMLElement, busy: boolean) {
  // Native controls update before dispatch. Keep the visible object and
  // request target together, including after a render during a pending save.
  for (const el of main.querySelectorAll('select')) {
    if (busy && !el.disabled) {
      el.dataset.busyLock = 'true';
      el.disabled = true;
    } else if (!busy && el.dataset.busyLock) {
      delete el.dataset.busyLock;
      el.disabled = false;
    }
  }
}
