export function createToast(getEl) {
  let timer = null;
  return {
    show(message, isError = false, { durationMs = 4600 } = {}) {
      const el = typeof getEl === 'function' ? getEl() : getEl;
      if (!el) return;
      el.textContent = message;
      el.classList.toggle('is-error', Boolean(isError));
      el.classList.remove('hidden');
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => el.classList.add('hidden'), durationMs);
    },
  };
}
