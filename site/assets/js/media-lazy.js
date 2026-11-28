/* 背景视频延迟加载：首屏先把静态图与文字渲染出来，空闲后再補上光层视频。
   窄屏与「减少动态」用户只保留静态图，不下载 MB 级视频。 */
(function () {
  'use strict';

  function init() {
    var videos = [].slice.call(document.querySelectorAll('video[data-src], video[data-video-src]'));
    if (!videos.length) return;

    var reduced = document.documentElement.getAttribute('data-motion') === 'reduced' ||
      (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    var conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    var frugal = conn && (conn.saveData || /(^|-)2g$/.test(conn.effectiveType || ''));
    if (reduced || frugal || window.innerWidth <= 900) return;

    function start() {
      videos.forEach(function (v) {
        var src = v.getAttribute('data-src') || v.getAttribute('data-video-src');
        if (!src || v.getAttribute('src')) return;
        v.setAttribute('src', src);
        v.removeAttribute('data-src');
        v.removeAttribute('data-video-src');
        v.load();
        var p = v.play();
        if (p && p.catch) p.catch(function () {});
      });
    }

    /* 视频不该占用首屏带宽：等用户第一次动手（点/滚/按键）再加载，
       完全不动的话 7 秒后再补，避免一直停在静态图。 */
    var kicked = false;
    function kick() { if (kicked) return; kicked = true; start(); }
    ['pointerdown', 'touchstart', 'keydown', 'wheel', 'scroll'].forEach(function (ev) {
      window.addEventListener(ev, kick, { passive: true, once: true });
    });
    window.setTimeout(kick, 7000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
