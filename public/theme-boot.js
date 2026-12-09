// Theme, font, safe-area and standalone flags applied before first paint. Kept as a file (not inline in index.html)
// so the page can run under a Content-Security-Policy without 'unsafe-inline' scripts.
(function () {
  try {
    var saved = localStorage.getItem('notion_pwa_theme') || 'system';
    var isDark = saved === 'dark' || (saved === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', isDark);
    var meta = document.getElementById('mynotion-theme-color');
    if (meta) meta.setAttribute('content', isDark ? '#191919' : '#F9F9F8');
    var fontMap = {
      system: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", "Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei", sans-serif',
      rounded: 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
      serif: 'ui-serif, "New York", "Songti SC", "STSong", Georgia, "Noto Serif SC", "SimSun", serif',
      kaiti: '"Baskerville", "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", Georgia, serif',
      mono: 'ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "PingFang SC", Consolas, monospace'
    };
    var sizeMap = { sm: '0.9', md: '1', lg: '1.12', xl: '1.24' };
    var savedFont = localStorage.getItem('notion_pwa_font_family') || 'system';
    var savedSize = localStorage.getItem('notion_pwa_font_size') || 'md';
    if (fontMap[savedFont]) {
      document.documentElement.dataset.fontFamily = savedFont;
      document.documentElement.style.setProperty('--app-font-family', fontMap[savedFont]);
    }
    if (sizeMap[savedSize]) {
      document.documentElement.dataset.fontSize = savedSize;
      document.documentElement.style.setProperty('--font-scale', sizeMap[savedSize]);
    }
    var ua = navigator.userAgent || '';
    var isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints || 0) > 2);
    var standalone = navigator.standalone === true || Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    var envTop = 0;
    if (isIOS) {
      document.documentElement.setAttribute('data-ios', '');
      // Dynamic Type: native Notion follows the iPhone text size, so the lists do too.
      var probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;top:0;left:0;visibility:hidden;pointer-events:none;font:-apple-system-body;padding-top:env(safe-area-inset-top,0px)';
      document.documentElement.appendChild(probe);
      var probeStyle = window.getComputedStyle(probe);
      var bodySize = parseFloat(probeStyle.fontSize) || 17;
      envTop = parseFloat(probeStyle.paddingTop) || 0;
      document.documentElement.removeChild(probe);
      document.documentElement.style.setProperty('--dt-scale', Math.min(1.35, Math.max(0.82, bodySize / 17)).toFixed(3));
    }
    if (isIOS && standalone) {
      // Installs made while the page still asked for black-translucent draw under the status bar.
      var remembered = localStorage.getItem('mynotion_statusbar') === 'translucent';
      if (envTop > 20) localStorage.setItem('mynotion_statusbar', 'translucent');
      var translucent = envTop > 20 || remembered;
      document.documentElement.setAttribute('data-standalone', '');
      document.documentElement.setAttribute('data-statusbar', translucent ? 'translucent' : 'opaque');
      var portrait = !(window.matchMedia && window.matchMedia('(orientation: landscape)').matches);
      var sh = window.screen ? Math.max(window.screen.width || 0, window.screen.height || 0) : 0;
      var deficit = sh - window.innerHeight;
      if (translucent && portrait && deficit > 10 && deficit <= 110) {
        document.documentElement.style.setProperty('--app-height', sh + 'px');
      }
    }
  } catch (e) {}
})();
