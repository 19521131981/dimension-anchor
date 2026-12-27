/* DIMENSION ANCHOR · 本机数据上云同步
   ------------------------------------------------------------------
   目标：清缓存 / 换设备后，档案室、传讯线程、解读记录、角色档案都不丢。

   做法（对现有代码零侵入）：
   1) 登录后把本机数据推上云；
   2) 把云端数据拉回并「合并进本机」——这样档案室、实时传讯页
      现有的读取代码不用改，就能看到云端那份；
   3) 记录「用户 ↔ 设备」关系，用于换设备后认领历史遗留信件。
*/
(function () {
  'use strict';

  function S() { return window.DA_STORE || null; }
  function client() {
    try { return (window.DA_AUTH && DA_AUTH.client) ? DA_AUTH.client() : null; } catch (e) { return null; }
  }
  function signedIn() {
    try { return !!(window.DA_AUTH && DA_AUTH.uid && DA_AUTH.uid()); } catch (e) { return false; }
  }
  /* 设备 ID 必须在这里也能生成：
     原来只有 da-mail.js（写信页）会写 DA2_DEVICE_ID，
     而 da-sync.js 挂在 index.html 上先加载 —— 用户没进过写信页就没有 ID，
     device() 直接 return，设备登记（换设备恢复历史）永远不发生。 */
  function deviceId() {
    try {
      var v = localStorage.getItem('DA2_DEVICE_ID');
      if (!v) {
        v = 'dv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        localStorage.setItem('DA2_DEVICE_ID', v);
      }
      return v;
    } catch (e) { return ''; }
  }

  var busy = false, lastRun = 0, lastPush = 0;

  function pull() {
    var c = client(), st = S();
    if (!c || !c.database || !st) return Promise.resolve(0);
    var n = 0;
    return c.database.from('da_threads').select('*').then(function (r) {
      ((r && r.data) || []).forEach(function (t) {
        if (!t || !t.id) return;
        if (st.threads.upsert) st.threads.upsert({
          id: t.id, title: t.title || '', profileId: t.profile_id || '',
          readingId: t.reading_id || '', link: t.link || {}, messages: t.messages || [],
          note: t.note || '', at: t.at || 0, updatedAt: t.updated_at || t.at || 0
        });
        n++;
      });
      return c.database.from('da_readings').select('*');
    }).then(function (r) {
      ((r && r.data) || []).forEach(function (x) {
        if (!x || !x.id || !st.readings.save) return;
        st.readings.save(Object.assign({}, x.payload || {}, { id: x.id, at: x.at || 0 }));
        n++;
      });
      return c.database.from('da_profiles').select('*');
    }).then(function (r) {
      ((r && r.data) || []).forEach(function (x) {
        if (!x || !x.id || !st.profiles.save) return;
        st.profiles.save(Object.assign({}, x.payload || {}, { id: x.id }));
        n++;
      });
      return n;
    }).catch(function () { return 0; });
  }

  function push() {
    var c = client(), st = S();
    if (!c || !c.database || !st) return Promise.resolve(0);
    var t = (st.threads.list() || []).map(function (x) {
      return {
        id: x.id, title: x.title || '', profile_id: x.profileId || '', reading_id: x.readingId || '',
        link: x.link || {}, messages: x.messages || [], note: x.note || '',
        at: x.at || 0, updated_at: x.updatedAt || x.at || 0
      };
    });
    var rd = (st.readings.list() || []).map(function (x) {
      return { id: x.id, payload: x, at: x.at || 0 };
    });
    var pf = (st.profiles.list() || []).map(function (x) {
      return { id: x.id, payload: x, at: x.createdAt || x.at || 0 };
    });
    var jobs = [];
    if (t.length) jobs.push(c.database.from('da_threads').insert(t).select());
    if (rd.length) jobs.push(c.database.from('da_readings').insert(rd).select());
    if (pf.length) jobs.push(c.database.from('da_profiles').insert(pf).select());
    if (!jobs.length) return Promise.resolve(0);
    return Promise.all(jobs.map(function (p) { return p.catch(function () {}); }))
      .then(function () { return t.length + rd.length + pf.length; });
  }

  function device() {
    var c = client(), id = deviceId();
    if (!c || !c.database || !id) return Promise.resolve();
    return c.database.from('da_user_devices').insert([{ device_id: id }]).select().catch(function () {});
  }

  /* 派发同步完成信号。
     必须在数据写回本机之后、并且延后一点再派：
     页面里的档案室等模块靠这个信号重画，而它们是同步脚本（解析时立即执行），
     而本文件是 defer —— 同步可能跑得比它们的监听器注册还早，
     事件早到就丢了，页面会一直停在「档案室的门还封着」。

     用 setTimeout 而不是 requestAnimationFrame：
     rAF 在页面不可见（切到别的标签页）时会被挂起，
     用户回来时信号就永远不来了。用定时器不受可见性影响。 */
  function announce() {
    var fire = function () {
      /* 必须用 document 派发：全站其它事件（da:authchange / da:claimed）
         都是 document.dispatchEvent + document.addEventListener 配对。
         用 window.dispatchEvent 的话，document 上的监听器收不到 ——
         事件只在 window 这一层触发，不会往下传到 document。 */
      try { document.dispatchEvent(new CustomEvent('da:sync', { detail: { at: Date.now() } })); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('da:sync', { detail: { at: Date.now() } })); } catch (e) {}
    };
    setTimeout(fire, 250);
    setTimeout(fire, 1500);
  }

  function run(force) {
    if (busy || !signedIn()) return Promise.resolve(0);
    if (!force && Date.now() - lastRun < 30000) return Promise.resolve(0);
    busy = true; lastRun = Date.now();
    return device().then(pull).then(push).then(function (n) {
      busy = false; lastPush = Date.now();
      announce();
      return n;
    }).catch(function () { busy = false; announce(); return 0; });
  }

  window.DA_SYNC = { pull: pull, push: push, run: run };

  /* 登录成功后自动同步一次；离开页面前再推一次，避免刚写的内容没上传 */
  document.addEventListener('da:authchange', function (e) {
    if (e && e.detail && e.detail.signedIn) setTimeout(function () { run(true); }, 1200);
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) run(true);
  });
  /* 实时传讯每写一条消息，隔一会儿就推一次 */
  setInterval(function () { run(false); }, 60000);

  /* 加载即补跑：da:authchange 只在登录态"变化"时派发。
     用户直接打开档案室/小屋这类页面时，登录态是从 localStorage 恢复的，
     事件可能在我们这个脚本落地之前就过去了 —— 于是页面一直等那 60 秒定时器，
     新设备或清过缓存的用户看到的档案室是空的。
     这里主动跑一次：登录态就绪后立刻把云端数据拉回本机。 */
  function kick() {
    var au = window.DA_AUTH;
    var ready = au && au.init ? au.init() : Promise.resolve(null);
    ready.then(function () {
      if (!signedIn()) return;
      run(true);
    }).catch(function () {});
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', kick);
  } else {
    kick();
  }
})();
