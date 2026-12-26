/* DIMENSION ANCHOR · 独立云客户端（Vercel 新后端 + 旧通道自愈回退）
   ------------------------------------------------------------------
   目标：登录鉴权与用户数据全部走本站 /api/da-v2（新库 Neon），
   一旦新通道异常，自动回退旧 WorkBuddy 通道，站点不会因为迁移而中断。

   切换要点：
   1) 数据类请求（余额、编码、发放、信件）优先新后端，失败回退旧通道；
   2) 登录类请求默认仍走旧通道（等腾讯云短信凭证就绪再开 newAuth）；
   3) 存量用户首次打开时用旧会话换发新 JWT，无需重新收验证码；
   4) 会话键与旧 SDK 一致，切换过程中登录态不丢。 */
(function () {
  'use strict';

  var cfg = window.DA_CLOUD_CONFIG || {};
  var legacy = null, newSession = null;

  function sessionKey() {
    return 'workbuddy-cloud.session.' + (cfg.legacyPublishableKey || cfg.publishableKey || 'da-v2');
  }
  function readSession() {
    try {
      var s = JSON.parse(localStorage.getItem(sessionKey()) || 'null');
      return s && s.accessToken ? s : null;
    } catch (e) { return null; }
  }
  function writeSession(s) {
    try {
      if (s) localStorage.setItem(sessionKey(), JSON.stringify(s));
      else localStorage.removeItem(sessionKey());
    } catch (e) {}
  }
  function legacyClient() {
    if (legacy) return legacy;
    var ep = cfg.legacyEndpoint || 'https://hall-of-constellations.app.workbuddy.host';
    var pk = cfg.legacyPublishableKey || cfg.publishableKey;
    try {
      if (!window.WorkBuddyCloud) return null;
      legacy = window.WorkBuddyCloud.createWorkBuddyCloud({
        endpoint: ep,
        oauthRelayBaseUrl: cfg.oauthRelayBaseUrl || '',
        publishableKey: pk
      });
    } catch (e) { legacy = null; }
    return legacy;
  }

  function apiOnce(route, body, opts) {
    opts = opts || {};
    var s = readSession();
    var headers = { 'content-type': 'application/json' };
    if (s && s.accessToken) headers.authorization = 'Bearer ' + s.accessToken;
    var init = { method: body === null ? 'GET' : 'POST', headers: headers, cache: 'no-store' };
    if (body !== null) init.body = JSON.stringify(body);
    var ctrl = null, timer = null;
    if (opts.timeout && typeof AbortController !== 'undefined') {
      ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(function () { ctrl.abort(); }, opts.timeout);
    }
    return fetch('/api/da-v2?r=' + encodeURIComponent(route), init).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.text().then(function (t) {
        var j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = { message: t }; }
        if (!r.ok) {
          var e = new Error((j && j.message) || ('HTTP ' + r.status));
          e.status = r.status; e.code = j && j.code;
          throw e;
        }
        return { data: j };
      });
    }, function (e) { if (timer) clearTimeout(timer); throw e; });
  }

  /* 静默续期：access 过期时用 refresh 换一个新的，用户全程无感 */
  var refreshing = null;
  function refreshSession() {
    if (refreshing) return refreshing;
    var s = readSession();
    if (!s || !s.refreshToken) return Promise.resolve(null);
    refreshing = apiOnce('auth.refresh', { refreshToken: s.refreshToken }, { timeout: 12000 }).then(function (r) {
      refreshing = null;
      var p = r && r.data ? r.data : null;
      if (!p || !p.access_token) return null;
      var ns = {
        accessToken: p.access_token, refreshToken: p.refresh_token || s.refreshToken,
        expiresAt: Date.now() + (Number(p.expires_in) || 3600) * 1000,
        v2: true, user: s.user || {}
      };
      writeSession(ns);
      return ns;
    }, function () { refreshing = null; return null; });
    return refreshing;
  }

  function api(route, body, opts) {
    return apiOnce(route, body, opts).catch(function (e) {
      if (!e || e.status !== 401) throw e;
      return refreshSession().then(function (ns) {
        if (!ns) throw e;
        return apiOnce(route, body, opts);
      });
    });
  }

  function norm(r) {
    if (r && r.error) return { data: null, error: { message: r.error.message || '请求失败', code: r.error.code || '' } };
    return { data: r ? r.data : null, error: null };
  }
  function err(e) { return { data: null, error: { message: (e && e.message) || '请求失败', code: (e && e.code) || '' } }; }

  /* ── 数据查询构造（对齐旧 SDK 的 from().select() 形状） ── */
  /* from() 收到的是表名字符串（旧 SDK 形状）：from('letters')。
     早前误按对象读 t.table，导致 table 恒为 undefined、
     请求体不带 table → 后端回「不允许访问该表」。这里两种形状都认。 */
  function Query(t) {
    var tbl = (typeof t === 'string') ? t : (t && t.table);
    this._t = {
      table: tbl, op: null, filters: [], order: [], limit: 0,
      rows: null, patch: null, maybeSingle: false
    };
    var self = this;
    this.eq = function (c, v) { self._t.filters.push({ col: c, op: 'eq', value: v }); return self; };
    this.neq = function (c, v) { self._t.filters.push({ col: c, op: 'neq', value: v }); return self; };
    this.is = function (c, v) { self._t.filters.push({ col: c, op: 'is', value: v }); return self; };
    this.in = function (c, v) { self._t.filters.push({ col: c, op: 'in', value: v }); return self; };
    this.gte = function (c, v) { self._t.filters.push({ col: c, op: 'gte', value: v }); return self; };
    this.lte = function (c, v) { self._t.filters.push({ col: c, op: 'lte', value: v }); return self; };
    this.like = function (c, v) { self._t.filters.push({ col: c, op: 'like', value: v }); return self; };
    this.order = function (c, o) { self._t.order.push({ col: c, desc: !!(o && o.ascending === false) }); return self; };
    this.limit = function (n) { self._t.limit = Number(n) || 0; return self; };
    this.range = function (a, b) { self._t.limit = Number(b) - Number(a) + 1; return self; };
    /* select() 在旧 SDK 里是「取结果集」，可以跟在 insert/update/delete 后面
       （旧语义是「插入并返回」）。所以这里不能把 op 改回 select ——
       一旦改成 select，请求体带着 rows 发出，后端按查询处理，
       看起来 200 返回一行，实际什么都没写入（草稿保存失败的真凶）。
       改成：只在还没设置过写操作时，才把 op 定为 select。 */
    this.select = function () { if (!self._t.op) self._t.op = 'select'; return self; };
    this.insert = function (rows) { self._t.op = 'insert'; self._t.rows = rows; return self; };
    this.update = function (patch) { self._t.op = 'update'; self._t.patch = patch; return self; };
    this.delete = function () { self._t.op = 'delete'; return self; };
    this.single = function () { self._t.maybeSingle = false; return self; };
    this.maybeSingle = function () { self._t.maybeSingle = true; return self; };
    this.throwOnError = function () { return self; };
    this.then = function (ok, fail) {
      var t = self._t;
      var deviceId = '';
      try { deviceId = localStorage.getItem('DA2_DEVICE_ID') || ''; } catch (e) {}
      return api('data.table', {
        table: t.table, op: t.op, filters: t.filters, order: t.order, limit: t.limit,
        rows: t.rows, patch: t.patch, maybeSingle: t.maybeSingle, deviceId: deviceId
      }, { timeout: 12000 }).then(function (r) {
        var v = r.data && Object.prototype.hasOwnProperty.call(r.data, 'data') ? r.data.data : r.data;
        return { data: v, error: null };
      }).catch(function () {
        /* 新后端不可用 → 回退旧通道，保证站点不中断 */
        var lg = legacyClient();
        if (!lg) return err(new Error('新通道与旧通道都不可用'));
        try {
          var q = lg.database.from(t.table);
          if (t.op === 'insert') q = q.insert(t.rows);
          else if (t.op === 'update') q = q.update(t.patch);
          else if (t.op === 'delete') q = q.delete();
          else q = q.select('*');
          t.filters.forEach(function (f) {
            if (f.op === 'eq') q = q.eq(f.col, f.value);
            else if (f.op === 'is') q = q.is(f.col, f.value);
            else if (f.op === 'in') q = q.in(f.col, f.value);
          });
          if (t.order.length) q = q.order(t.order[0].col, { ascending: !t.order[0].desc });
          if (t.limit) q = q.limit(t.limit);
          return q.then(function (r2) { return { data: r2 && r2.data, error: null }; });
        } catch (e2) { return err(e2); }
      }).then(ok, fail);
    };
    /* Query 必须同时像 Promise 一样能用：da-sync.js 等地方会直接
       .then(...).catch(...)，或者先 .catch(...) 再 .then(...)。
       缺 catch 时会抛 "p.catch is not a function"，
       整个上云同步（线程/解读/档案/设备登记）就静默失败。 */
    this.catch = function (fail) {
      return new Promise(function (resolve, reject) {
        self.then(function (v) { resolve(v); }, function (e) {
          try { resolve(fail ? fail(e) : undefined); }
          catch (e2) { reject(e2); }
        });
      });
    };
    this.finally = function (fn) {
      return this.then(
        function (v) { try { fn(); } catch (e) {} return v; },
        function (e) { try { fn(); } catch (e2) {} throw e; }
      );
    };
  }

  /* ── 客户端 ── */
  function createClient() {
    var subs = [], exchangeTried = false;

    function emit(ev, s) { subs.slice().forEach(function (fn) { try { fn(ev, s || null); } catch (e) {} }); }

    function toSession(p) {
      if (!p || !p.access_token) return null;
      return {
        accessToken: p.access_token, refreshToken: p.refresh_token,
        expiresAt: Date.now() + (Number(p.expires_in) || 3600) * 1000,
        v2: true,
        user: {
          id: p.sub || '', phone: p.phone_number || '', phoneNumber: p.phone_number || '',
          email: p.email || '', name: p.name || '', avatar_url: p.avatar_url || '',
          isAnonymous: false, raw: p
        },
        raw: p
      };
    }

    /* 旧会话 → 新会话：换发成功即以后只用新库 */
    function tryExchange() {
      if (exchangeTried) return Promise.resolve(null);
      var s = readSession();
      if (!s || s.v2) return Promise.resolve(null);
      exchangeTried = true;
      return api('auth.exchange', {}, { timeout: 12000 }).then(function (r) {
        var ns = toSession(r.data);
        if (!ns) return null;
        writeSession(ns);
        newSession = ns;
        emit('SIGNED_IN', ns);
        return ns;
      }, function () { return null; });
    }

    var auth = {
      getSession: function () {
        var s = readSession();
        if (!s) return Promise.resolve({ data: null, error: null });
        if (s.v2) { newSession = s; return Promise.resolve({ data: s, error: null }); }
        return tryExchange().then(function (ns) {
          return { data: ns || s, error: null };
        });
      },
      getUser: function () {
        var s = readSession();
        if (!s) return Promise.resolve({ data: null, error: { message: '未登录' } });
        return api('auth.me', null, { timeout: 10000 }).then(function (r) {
          var u = r.data && r.data.user ? r.data.user : null;
          if (u) return { data: u, error: null };
          var lg = legacyClient();
          if (!lg) return err(new Error('未登录'));
          return lg.auth.getUser();
        }).catch(function () {
          var lg = legacyClient();
          if (!lg) return err(new Error('未登录'));
          return lg.auth.getUser();
        });
      },
      onAuthStateChange: function (fn) {
        subs.push(fn);
        try { fn('INITIAL_SESSION', readSession()); } catch (e) {}
        return { unsubscribe: function () { subs = subs.filter(function (f) { return f !== fn; }); } };
      },
      signOut: function () {
        writeSession(null);
        newSession = null;
        emit('SIGNED_OUT', null);
        var lg = legacyClient();
        if (lg && lg.auth.signOut) return lg.auth.signOut().catch(function () {});
        return Promise.resolve({ error: null });
      },
      /* 登录：统一走新后端（它内部再决定用腾讯云短信还是旧通道桥接），
         万一新后端异常，再回退旧 SDK，站点不会因为迁移而中断。 */
      sendOtp: function (args) {
        var channel = args && args.phone ? 'phone' : 'email';
        var target = args && (args.phone || args.email);
        return api('auth.send', { channel: channel, target: target }, { timeout: 20000 })
          .then(function (r) {
            var d = r.data || {};
            return { data: { verificationId: d.verification_id, isExistingUser: !!d.is_user }, error: null };
          })
          .catch(function (e) {
            var lg = legacyClient();
            if (!lg) return err(e);
            return lg.auth.sendOtp(args);
          });
      },
      verifyOtp: function (args) {
        return api('auth.verify', { verificationId: args.verificationId, token: args.token }, { timeout: 20000 })
          .then(function (r) {
            var ns = toSession(r.data);
            if (!ns) return err(new Error('登录没有完成，请再试一次'));
            writeSession(ns);
            emit('SIGNED_IN', ns);
            return { data: ns, error: null };
          })
          .catch(function (e) {
            var lg = legacyClient();
            if (!lg) return err(e);
            return lg.auth.verifyOtp(args).then(function (r) {
              if (r && r.data) writeSession(r.data);
              return r;
            });
          });
      }
    };

    function rpc(name, args) {
      return api('data.rpc', { name: name, args: args || {} }, { timeout: 12000 }).then(function (r) {
        var j = r.data || {};
        return { data: Object.prototype.hasOwnProperty.call(j, 'data') ? j.data : j, error: null };
      }).catch(function () {
        var lg = legacyClient();
        if (!lg) return err(new Error('新通道与旧通道都不可用'));
        return lg.database.rpc(name, args || {});
      });
    }

    function streamNew(opts) {
      var s = readSession();
      var headers = { 'content-type': 'application/json' };
      if (s && s.accessToken) headers.authorization = 'Bearer ' + s.accessToken;
      return fetch('/api/da-v2?r=llm.chat', {
        method: 'POST', headers: headers,
        body: JSON.stringify({
          messages: opts.messages || [], model: opts.model,
          temperature: opts.temperature, max_tokens: opts.max_tokens, stream: true
        })
      }).then(function (res) {
        if (!res.ok || !res.body) throw new Error('新模型通道 ' + res.status);
        return res;
      });
    }

    return {
      auth: auth,
      account: {
        /* 绑定邮箱：登录态已证明身份，不需要短信 */
        bindEmail: function (email) {
          return api('account.bind-email', { email: email }, { timeout: 12000 }).then(function (r) {
            var u = (r && r.data) || {};
            var s = readSession();
            if (s && u.email) { s.user = Object.assign({}, s.user || {}, { email: u.email }); writeSession(s); }
            return u;
          });
        },
        /* 昵称与头像存到账号行，换设备也保留 */
        profile: function (patch) {
          return api('account.profile', patch || {}, { timeout: 12000 }).then(function (r) {
            return (r && r.data) || {};
          });
        }
      },
      database: {
        from: function (t) { return new Query(t); },
        rpc: rpc
      },
      llm: {
        models: {
          list: function () {
            return api('llm.models', null, { timeout: 8000 }).then(function (r) {
              var list = Array.isArray(r.data) ? r.data : (r.data && r.data.data) || [];
              if (!list.length) throw new Error('模型目录为空');
              return list;
            }).catch(function () {
              var lg = legacyClient();
              if (!lg) throw new Error('模型通道未接通');
              return lg.llm.models.list();
            });
          }
        },
        chat: {
          completions: {
            create: function (opts) {
              opts = opts || {};
              if (!opts.stream) {
                return api('llm.chat', {
                  messages: opts.messages || [], model: opts.model,
                  temperature: opts.temperature, max_tokens: opts.max_tokens, stream: false
                }, { timeout: 60000 }).then(function (r) {
                  var j = r.data || {};
                  return j && j.choices ? j : (j.data || j);
                }).catch(function () {
                  var lg = legacyClient();
                  if (!lg) throw new Error('模型通道未接通');
                  return lg.llm.chat.completions.create(opts);
                });
              }
              /* 流式：优先新通道，失败回退旧通道 */
              var lg = legacyClient();
              var p = streamNew(opts);
              return {
                async *[Symbol.asyncIterator]() {
                  var res;
                  try { res = await p; }
                  catch (e) {
                    if (!lg) throw e;
                    for await (const chunk of lg.llm.chat.completions.create(opts)) yield chunk;
                    return;
                  }
                  var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
                  for (;;) {
                    var x = await reader.read();
                    if (x.done) break;
                    buf += dec.decode(x.value, { stream: true });
                    var idx;
                    while ((idx = buf.indexOf('\n\n')) >= 0) {
                      var part = buf.slice(0, idx); buf = buf.slice(idx + 2);
                      var line = part.split('\n').find(function (l) { return l.indexOf('data:') === 0; });
                      if (!line) continue;
                      var data = line.slice(5).trim();
                      if (!data || data === '[DONE]') continue;
                      try { yield JSON.parse(data); } catch (e) {}
                    }
                  }
                }
              };
            }
          }
        }
      },
      storage: null
    };
  }

  window.DACloudV2 = { createWorkBuddyCloud: createClient, createClient: createClient };
})();
