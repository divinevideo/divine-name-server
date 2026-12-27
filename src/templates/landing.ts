// ABOUTME: Landing page template for names.divine.video
// ABOUTME: Hero section + real-time username availability search

import { layout } from './layout'

export function landingPage(): string {
  const body = `
    <div class="text-center mt-8 mb-12">
      <h1 class="text-4xl sm:text-5xl font-bold mb-4">
        Claim your <span class="text-divine">@name</span>.divine.video
      </h1>
      <p class="text-lg text-gray-400 max-w-xl mx-auto">
        Get your unique Nostr identity on Divine. Use it as your NIP-05 address, profile URL, and more.
      </p>
    </div>

    <div class="max-w-lg mx-auto">
      <!-- Search -->
      <div class="relative mb-2">
        <input
          id="name-input"
          type="text"
          placeholder="Search for a name..."
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          class="w-full px-4 py-3 bg-gray-900 border border-gray-700 rounded-lg text-white text-lg
                 placeholder-gray-500 focus:outline-none focus:border-divine focus:ring-1 focus:ring-divine
                 transition-colors"
        >
        <div id="search-spinner" class="hidden absolute right-3 top-1/2 -translate-y-1/2">
          <svg class="animate-spin h-5 w-5 text-gray-400" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"></path>
          </svg>
        </div>
      </div>

      <!-- Result -->
      <div id="check-result" class="mb-6"></div>

      <!-- Claim guidance -->
      <div class="bg-gray-900 border border-gray-800 rounded-lg p-6 text-sm text-gray-400">
        <p class="text-gray-200 font-medium mb-2">How to claim your name</p>
        <p class="mb-4">
          Names are claimed directly with your Divine account &mdash; no separate signup form or payment step needed.
        </p>
        <a href="https://divine.video"
           class="inline-block px-4 py-2 bg-divine hover:bg-divine-600 text-white font-semibold rounded-lg transition-colors">
          Open Divine
        </a>
      </div>
    </div>
  `

  const scripts = `<script>
(function() {
  const nameInput = document.getElementById('name-input');
  const spinner = document.getElementById('search-spinner');
  const checkResult = document.getElementById('check-result');

  let debounceTimer = null;

  nameInput.addEventListener('input', function() {
    const val = nameInput.value.trim();
    clearTimeout(debounceTimer);

    if (!val) {
      spinner.classList.add('hidden');
      checkResult.innerHTML = '';
      return;
    }

    spinner.classList.remove('hidden');
    debounceTimer = setTimeout(function() { checkName(val); }, 300);
  });

  async function checkName(name) {
    if (name === '.' || name === '..') {
      spinner.classList.add('hidden');
      checkResult.innerHTML =
        '<div class="flex items-center gap-2 text-red-400 fade-in py-2">' +
          '<svg class="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">' +
            '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>' +
          '</svg>' +
          '<span><strong>' + escapeHtml(name) + '</strong> &mdash; is unavailable</span>' +
        '</div>';
      return;
    }

    try {
      const res = await fetch('/api/username/check/' + encodeURIComponent(name));
      const data = res.ok ? await res.json() : null;

      // If user typed something else while we were fetching, ignore stale response
      if (nameInput.value.trim() !== name) return;
      spinner.classList.add('hidden');

      if (!res.ok || !data || data.ok !== true) {
        throw new Error('Check failed');
      }

      if (data.available) {
        checkResult.innerHTML =
          '<div class="flex items-center gap-2 text-divine fade-in py-2">' +
            '<svg class="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">' +
              '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/>' +
            '</svg>' +
            '<span><strong>@' + escapeHtml(data.canonical || name) + '.divine.video</strong> is available! Claim it in the Divine app.</span>' +
          '</div>';
      } else {
        checkResult.innerHTML =
          '<div class="flex items-center gap-2 text-red-400 fade-in py-2">' +
            '<svg class="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">' +
              '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>' +
            '</svg>' +
            '<span><strong>' + escapeHtml(data.canonical || name) + '</strong> ' +
            (data.reason ? '&mdash; ' + escapeHtml(data.reason) : 'is unavailable') + '</span>' +
          '</div>';
      }
    } catch (err) {
      if (nameInput.value.trim() !== name) return;
      spinner.classList.add('hidden');
      checkResult.innerHTML =
        '<div class="text-red-400 py-2 fade-in">Error checking name. Please try again.</div>';
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
})();
</script>`

  return layout({ title: 'Divine Names — Claim your @name.divine.video', body, scripts })
}
