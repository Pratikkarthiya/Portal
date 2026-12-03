// Shared UI Motion & Stagger Enhancements for KP Cyber Portal
(() => {
  function applyStagger() {
    const groups = [
      '.stats-grid .stat-card',
      '.kp-hero-grid .kp-card',
      '.app-list .app-card',
      '.hero-features .hero-feature-card'
    ];
    groups.forEach((selector) => {
      document.querySelectorAll(selector).forEach((el, idx) => {
        if (!el.dataset.staggered) {
          el.dataset.staggered = '1';
          el.style.animationDelay = `${Math.min(idx * 55, 360)}ms`;
        }
      });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    applyStagger();

    // Re-apply stagger cleanly when dynamic cards/lists render
    const observer = new MutationObserver(() => applyStagger());
    observer.observe(document.body, { childList: true, subtree: true });
  });
})();
