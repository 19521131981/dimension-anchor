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

  /* 云端返回的 id 集合 = 「属于我的」的权威清单。
     ★ 判据是「不在清单里」，不是「ownerId 不对」——
     漏洞期间误拉进来的记录既没有 ownerId 也没有在清单里，
     只看 ownerId 会漏掉它们（这是第一版清理逻辑没生效的原因）。
     不在清单里的本机记录就是外来数据（用户自己的记录 push 时已上云，会在清单里）。 */
  var mineIds = { threads: {}, readings: {}, profiles: {} };

  function sweepAll(st, me) {
    if (!st || !me) return 0;
    var gone = 0;
    ['threads', 'readings', 'profiles'].forEach(function (kind) {
      var bucket = st[kind];
      if (!bucket || !bucket.list || !bucket.remove) return;
      var set = mineIds[kind];
      var arr = (bucket.list() || []).slice();
      arr.forEach(function (r) {
        if (!r || !r.id) return;
        if (r.local) return;                         /* 本机新建的 → 保留 */
        if (set[r.id]) return;                       /* 在云端清单里 → 是我的 */
        if (r.ownerId && r.ownerId === me) return;   /* 明确是我的 */
        /* 剩下的：既没有 local 标记、又不在我的云端清单里
           = 漏洞期间从全站误拉进来的他人记录 → 删 */
        try { bucket.remove(r.id); gone++; } catch (e) {}
      });
    });
    return gone;
  }

  function pull() {
    var c = client(), st = S();
    if (!c || !c.database || !st) return Promise.resolve(0);
    var au = window.DA_AUTH;
    var me = (au && au.uid) ? au.uid() : '';
    var n = 0;
    mineIds.threads = {}; mineIds.readings = {}; mineIds.profiles = {};

    return c.database.from('da_threads').select('*').then(function (r) {
      ((r && r.data) || []).forEach(function (t) {
        if (!t || !t.id) return;
        /* 只接受属于自己的行 */
        if (t.user_id && me && t.user_id !== me) return;
        mineIds.threads[t.id] = 1;
        if (st.threads.upsert) st.threads.upsert({
          id: t.id, title: t.title || '', profileId: t.profile_id || '',
          readingId: t.reading_id || '', link: t.link || {}, messages: t.messages || [],
          note: t.note || '', at: t.at || 0, updatedAt: t.updated_at || t.at || 0,
          ownerId: t.user_id || me || ''
        });
        n++;
      });
      return c.database.from('da_readings').select('*');
    }).then(function (r) {
      ((r && r.data) || []).forEach(function (x) {
        if (!x || !x.id || !st.readings.save) return;
        if (x.user_id && me && x.user_id !== me) return;
        mineIds.readings[x.id] = 1;
        st.readings.save(Object.assign({}, x.payload || {}, { id: x.id, at: x.at || 0, ownerId: x.user_id || me || '' }));
        n++;
      });
      return c.database.from('da_profiles').select('*');
    }).then(function (r) {
      ((r && r.data) || []).forEach(function (x) {
        if (!x || !x.id || !st.profiles.save) return;
        if (x.user_id && me && x.user_id !== me) return;
        mineIds.profiles[x.id] = 1;
        st.profiles.save(Object.assign({}, x.payload || {}, { id: x.id, ownerId: x.user_id || me || '' }));
        n++;
      });
      return n;
    }).catch(function () { return 0; });
  }

  function push() {
    var c = client(), st = S();
    if (!c || !c.database || !st) return Promise.resolve(0);
    var au = window.DA_AUTH;
    var me = (au && au.uid) ? au.uid() : '';
    /* 只推属于自己的。
       判据：①本机新建的（local 标记）②在云端 id 清单里的（说明是我的）。
       没有 local 标记又不在清单里的 = 漏洞期间误拉进来的外来数据，
       既不能推（会把别人的聊天写进云端）也不能留（sweep 会删掉）。 */
    function mine(r) {
      if (!me) return false;
      if (r.local) return true;
      if (r.ownerId) return r.ownerId === me;
      return !!mineIds.threads[r.id];
    }
    var t = (st.threads.list() || []).filter(mine).map(function (x) {
      return {
        id: x.id, title: x.title || '', profile_id: x.profileId || '', reading_id: x.readingId || '',
        link: x.link || {}, messages: x.messages || [], note: x.note || '',
        at: x.at || 0, updated_at: x.updatedAt || x.at || 0
      };
    });
    var rd = (st.readings.list() || []).filter(function (r) {
      if (!me) return false;
      if (r.local) return true;
      if (r.ownerId) return r.ownerId === me;
      return !!mineIds.readings[r.id];
    }).map(function (x) {
      return { id: x.id, payload: x, at: x.at || 0 };
    });
    var pf = (st.profiles.list() || []).filter(function (r) {
      if (!me) return false;
      if (r.local) return true;
      if (r.ownerId) return r.ownerId === me;
      return !!mineIds.profiles[r.id];
    }).map(function (x) {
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
    var st = S();
    var au = window.DA_AUTH;
    var me = (au && au.uid) ? au.uid() : '';
    /* 先 push 再 pull：
       用户刚在本机新建的记录先上云，pull 的「云端 id 清单」才会包含它，
       否则会被当成外来数据清掉。 */
    return device().then(push).then(pull).then(function (n) {
      busy = false; lastPush = Date.now();
      /* 清理本机里不属于当前账号的记录（漏洞期间误拉进来的）。
         放在 push + pull 之后：此时云端 id 清单才是可靠的判据。
         只有云端确实返回了我的数据时才清扫 ——
         万一 pull 失败拿到空清单，清扫会把用户自己的本机记录也删掉。 */
      var gone = 0;
      try {
        var gotMine = (mineIds.threads && Object.keys(mineIds.threads).length) ||
                      (mineIds.profiles && Object.keys(mineIds.profiles).length) ||
                      (mineIds.readings && Object.keys(mineIds.readings).length);
        if (gotMine) gone = sweepAll(st, me);
      } catch (e) {}
      if (gone) {
        try {
          console.warn('[da-sync] 已清理本机里属于其他账号的记录 ' + gone + ' 条');
          window.dispatchEvent(new CustomEvent('da:purged', { detail: { removed: gone } }));
        } catch (e) {}
      }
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
