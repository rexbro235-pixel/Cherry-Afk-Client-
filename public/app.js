/* Cherry AFK Client - dashboard UI.
 * Every piece of text from the server is inserted with textContent (never innerHTML),
 * so account names, server names, MOTDs and chat lines cannot inject markup. */
(() => {
  'use strict';

  const ACTIVE = ['connecting', 'authenticating', 'online', 'reconnecting'];
  const VIEWS = ['dashboard', 'accounts', 'servers', 'connections', 'console'];
  const STATUS_LABEL = {
    online: 'Online',
    connecting: 'Connecting',
    authenticating: 'Waiting for sign-in',
    reconnecting: 'Reconnecting',
    disconnected: 'Disconnected',
    error: 'Error',
  };
  const MAX_LOGS = 1000;

  const state = {
    authed: false,
    view: 'dashboard',
    accounts: [],
    servers: [],
    connections: [],
    pendingAuth: [],
    limits: { maxAccounts: 50, maxServers: 50, maxConnections: 3, reconnectMaxAttempts: 5 },
    serverStatus: {},
    serverStatusAt: 0,
    serverStatusLoading: false,
    logs: [],
    ws: 'offline',
    ui: { connectAccount: '', connectServer: '', connectAuto: false, logFilter: 'all' },
  };

  // ------------------------------------------------------------------ helpers
  const $ = (sel, root = document) => root.querySelector(sel);

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    let deferredValue;
    for (const [key, val] of Object.entries(props || {})) {
      if (val === undefined || val === null || val === false) continue;
      if (key === 'class') el.className = val;
      else if (key === 'text') el.textContent = val;
      else if (key === 'value') deferredValue = val;
      else if (key === 'checked') el.checked = Boolean(val);
      else if (key.startsWith('on') && typeof val === 'function') el.addEventListener(key.slice(2), val);
      else if (val === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(val));
    }
    const add = (child) => {
      if (child === null || child === undefined || child === false) return;
      if (Array.isArray(child)) child.forEach(add);
      else el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    };
    children.forEach(add);
    if (deferredValue !== undefined) el.value = deferredValue; // after <option>s exist
    return el;
  }

  const pad = (n) => String(n).padStart(2, '0');
  function fmtTime(ts, seconds = false) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`;
  }
  function fmtDate(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTime(ts)}`;
  }

  function toast(message, kind = 'info') {
    const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status', text: message });
    const box = $('#toasts');
    box.append(el);
    while (box.childElementCount > 3) box.firstChild.remove();
    setTimeout(() => el.remove(), kind === 'error' ? 7000 : 4000);
  }

  async function api(method, url, body) {
    const opts = { method, credentials: 'same-origin', headers: { 'X-Requested-With': 'cherry-client' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(`/api${url}`, opts);
    } catch {
      throw new Error('Cannot reach the server. Check your internet connection.');
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* empty or non-JSON body */
    }
    if (res.status === 401 && state.authed) showLogin('Your session has expired. Please sign in again.');
    if (!res.ok) {
      const err = new Error((data && data.error) || `Request failed (${res.status}).`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /** Run an async action; toast errors; returns the result or null on failure. */
  async function act(fn, { button, success } = {}) {
    if (button) button.disabled = true;
    try {
      const result = await fn();
      if (success) toast(success, 'ok');
      return result === undefined ? {} : result;
    } catch (err) {
      toast(err.message, 'error');
      return null;
    } finally {
      if (button) button.disabled = false;
    }
  }

  const accountById = (id) => state.accounts.find((a) => a.id === id);
  const serverById = (id) => state.servers.find((s) => s.id === id);
  const connectionFor = (accountId) => state.connections.find((c) => c.accountId === accountId);
  const isActive = (c) => c && ACTIVE.includes(c.status);

  function typeBadge(type) {
    return h('span', { class: `badge t-${type}`, text: type === 'microsoft' ? 'Microsoft' : 'Offline' });
  }
  function statusBadge(status) {
    return h('span', { class: `badge s-${status}`, text: STATUS_LABEL[status] || status });
  }

  // -------------------------------------------------------------------- modal
  let closeModal = null;
  function openModal(title, content, actions) {
    if (closeModal) closeModal();
    const previous = document.activeElement;
    const dialog = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h2', { text: title }), content, actions.length ? h('div', { class: 'modal-actions' }, actions) : null);
    const backdrop = h('div', { class: 'modal-backdrop', onmousedown: (e) => { if (e.target === backdrop) close(); } }, dialog);
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    function close() {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      closeModal = null;
      if (previous && previous.focus) previous.focus();
    }
    document.addEventListener('keydown', onKey);
    $('#modal-root').append(backdrop);
    closeModal = close;
    const first = dialog.querySelector('input:not([disabled]), select:not([disabled])');
    if (first) first.focus();
    return close;
  }

  function confirmDialog({ title, message, confirmLabel = 'Delete', danger = true }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        close();
        resolve(value);
      };
      const close = openModal(
        title,
        h('p', { class: 'muted', text: message }),
        [
          h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => done(false) }),
          h('button', { class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, type: 'button', text: confirmLabel, onclick: () => done(true) }),
        ]
      );
    });
  }

  // -------------------------------------------------------------- data loading
  async function loadState() {
    const s = await api('GET', '/state');
    state.accounts = s.accounts;
    state.servers = s.servers;
    state.connections = s.connections;
    state.pendingAuth = s.pendingAuth;
    state.limits = s.limits;
    render();
  }

  async function loadLogs() {
    const { logs } = await api('GET', '/logs?limit=500');
    state.logs = logs;
    if (state.view === 'console') renderConsoleLines();
  }

  async function refreshServerStatus(force = false) {
    if (state.serverStatusLoading || state.servers.length === 0) return;
    state.serverStatusLoading = true;
    state.serverStatusAt = Date.now(); // also set on failure, so a broken check is not retried in a tight loop
    render();
    try {
      const { statuses } = await api('GET', `/servers/status${force ? '?force=1' : ''}`);
      state.serverStatus = statuses;
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      state.serverStatusLoading = false;
      render();
    }
  }

  function maybeRefreshStatus() {
    if (state.servers.length && !state.serverStatusLoading && Date.now() - state.serverStatusAt > 60_000) {
      setTimeout(() => refreshServerStatus(false), 0); // after the current render has finished
    }
  }

  // ---------------------------------------------------------------- websocket
  let ws = null;
  let wsTimer = null;
  let wsRetry = 0;

  function setWs(status) {
    state.ws = status;
    const label = { live: 'Live updates on', connecting: 'Connecting...', offline: 'Live updates off - retrying' }[status];
    $('#ws-label').textContent = label;
    for (const id of ['#ws-dot', '#ws-dot-top']) $(id).className = `dot ${status}`;
  }

  function connectWs() {
    clearTimeout(wsTimer);
    if (!state.authed) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    setWs('connecting');
    ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.onopen = () => {
      wsRetry = 0;
      setWs('live');
      loadState().catch(() => {});
      loadLogs().catch(() => {});
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleMessage(msg);
    };
    ws.onclose = () => {
      setWs('offline');
      if (!state.authed) return;
      api('GET', '/session').then((s) => {
        if (!s.authenticated) showLogin('Your session has expired. Please sign in again.');
      }).catch(() => {});
      wsRetry += 1;
      wsTimer = setTimeout(connectWs, Math.min(15000, 1000 * 2 ** Math.min(wsRetry, 4)));
    };
    ws.onerror = () => {};
  }

  function closeWs() {
    clearTimeout(wsTimer);
    if (ws) {
      ws.onclose = null;
      ws.close();
      ws = null;
    }
    setWs('offline');
  }

  function handleMessage(msg) {
    switch (msg.type) {
      case 'log':
        addLog(msg.entry);
        break;
      case 'logs_cleared':
        state.logs = [];
        if (state.view === 'console') renderConsoleLines();
        break;
      case 'connection': {
        const i = state.connections.findIndex((c) => c.accountId === msg.connection.accountId);
        if (i === -1) state.connections.push(msg.connection);
        else state.connections[i] = msg.connection;
        if (state.view !== 'console') render();
        break;
      }
      case 'removed':
        state.connections = state.connections.filter((c) => c.accountId !== msg.accountId);
        if (state.view !== 'console') render();
        break;
      case 'auth':
        state.pendingAuth = state.pendingAuth.filter((p) => p.accountId !== msg.accountId);
        if (msg.pending) state.pendingAuth.push(msg.pending);
        renderBanner();
        if (msg.result) {
          toast(msg.result.message, msg.result.ok ? 'ok' : 'error');
          loadState().catch(() => {});
        }
        break;
      case 'data_changed':
        loadState().catch(() => {});
        break;
      default:
        break;
    }
  }

  // --------------------------------------------------------- auth banner (MSA)
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Code copied.', 'ok');
    } catch {
      toast('Copy is not available here. Select the code and copy it manually.', 'error');
    }
  }

  function renderBanner() {
    const root = $('#auth-banner');
    const now = Date.now();
    const items = state.pendingAuth.filter((p) => p.expiresAt > now).map((p) => {
      const safeUri = /^https:\/\//i.test(p.verificationUri) ? p.verificationUri : 'https://www.microsoft.com/link';
      const cancelBtn = h('button', {
        class: 'btn btn-sm', type: 'button', text: 'Cancel',
        onclick: (e) => act(
          () => (p.source === 'signin'
            ? api('POST', `/accounts/${p.accountId}/signin/cancel`)
            : api('DELETE', `/connections/${p.accountId}`)),
          { button: e.currentTarget }
        ),
      });
      return h('section', { class: 'banner', 'aria-live': 'polite' },
        h('h2', {}, 'Microsoft sign-in for ', h('strong', { text: p.accountName })),
        h('ol', {},
          h('li', {}, 'Open ', h('a', { href: safeUri, target: '_blank', rel: 'noopener noreferrer', text: safeUri.replace(/^https:\/\//, '') }), ' (Microsoft\'s own page).'),
          h('li', {}, 'Enter this code: ', h('span', { class: 'code', text: p.userCode })),
          h('li', {}, 'Sign in with the Microsoft account that owns Minecraft: Java Edition and approve.')),
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: 'Copy code', onclick: () => copyText(p.userCode) }),
          h('a', { class: 'btn btn-sm', href: safeUri, target: '_blank', rel: 'noopener noreferrer', text: 'Open Microsoft page' }),
          cancelBtn,
          h('span', { class: 'muted small', text: `Code expires at ${fmtTime(p.expiresAt)}.` })),
        h('p', { class: 'help', text: 'Only ever type your Microsoft password on Microsoft\'s own page, never in this dashboard.' }));
    });
    root.replaceChildren(...items);
  }

  // ----------------------------------------------------------------- shared UI
  function connectionDetail(c) {
    switch (c.status) {
      case 'online':
        return { text: `In game as ${c.username || c.accountName} since ${fmtTime(c.since)}.`, err: false };
      case 'connecting':
        return { text: 'Waiting for the server to accept the login...', err: false };
      case 'authenticating':
        return { text: 'Finish the Microsoft sign-in in the box at the top of the page.', err: false };
      case 'reconnecting':
        return { text: `${c.error || 'Connection lost.'} Retry ${c.attempt}/${c.maxAttempts} at ${fmtTime(c.nextRetryAt, true)}.`, err: true };
      default:
        return { text: c.error || '', err: true };
    }
  }

  function connectionItem(c) {
    const active = isActive(c);
    const detail = connectionDetail(c);
    const buttons = active
      ? [h('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Disconnect',
          onclick: (e) => act(() => api('DELETE', `/connections/${c.accountId}`), { button: e.currentTarget }) })]
      : [
        h('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Reconnect',
          onclick: (e) => connectNow(c.accountId, c.serverId, c.autoReconnect, e.currentTarget) }),
        h('button', { class: 'btn btn-sm', type: 'button', text: 'Dismiss',
          onclick: (e) => act(() => api('DELETE', `/connections/${c.accountId}`), { button: e.currentTarget }) }),
      ];
    return h('div', { class: 'item' },
      h('div', { class: 'item-main' },
        h('div', { class: 'item-title' }, c.accountName, typeBadge(c.accountType)),
        h('div', { class: 'item-sub', text: `${c.serverName} - ${c.host}:${c.port}${c.autoReconnect ? ' - auto-reconnect on' : ''}` }),
        detail.text ? h('div', { class: `item-detail${detail.err ? ' err' : ''}`, text: detail.text }) : null),
      h('div', { class: 'item-side' }, statusBadge(c.status), buttons));
  }

  async function connectNow(accountId, serverId, autoReconnect, button) {
    const r = await act(() => api('POST', '/connections', { accountId, serverId, autoReconnect: Boolean(autoReconnect) }), { button });
    if (r) {
      const i = state.connections.findIndex((c) => c.accountId === accountId);
      if (i === -1) state.connections.push(r.connection);
      else state.connections[i] = r.connection;
      render();
    }
    return r;
  }

  function serverStatusBadge(server) {
    const st = state.serverStatus[server.id];
    if (!st) return h('span', { class: 'badge s-unknown', text: state.serverStatusLoading ? 'Checking...' : 'Not checked' });
    return h('span', { class: `badge ${st.online ? 's-online' : 's-error'}`, text: st.online ? 'Online' : 'Unreachable' });
  }

  function serverStatusDetail(server) {
    const st = state.serverStatus[server.id];
    if (!st) return '';
    if (!st.online) return st.error || 'No response.';
    const parts = [];
    if (st.playersOnline !== null) parts.push(`${st.playersOnline}/${st.playersMax ?? '?'} players`);
    if (st.version) parts.push(st.version);
    if (st.latencyMs !== null) parts.push(`${Math.round(st.latencyMs)} ms`);
    if (st.motd) parts.push(st.motd);
    return parts.join(' - ');
  }

  async function checkOneServer(server, button) {
    const r = await act(() => api('GET', `/servers/${server.id}/status?force=1`), { button });
    if (r && r.status) {
      state.serverStatus[server.id] = r.status;
      render();
    }
  }

  // -------------------------------------------------------------------- views
  function viewDashboard() {
    maybeRefreshStatus();
    const total = state.accounts.length;
    const online = state.connections.filter((c) => c.status === 'online').length;
    const pending = state.connections.filter((c) => isActive(c) && c.status !== 'online').length;
    const offline = Math.max(0, total - online - pending);
    const statuses = state.servers.map((s) => state.serverStatus[s.id]).filter(Boolean);
    const reachable = statuses.filter((s) => s.online).length;

    const stat = (label, value, sub) => h('div', { class: 'stat' },
      h('div', { class: 'label', text: label }), h('div', { class: 'value', text: String(value) }), h('div', { class: 'sub', text: sub }));

    return h('div', {},
      h('div', { class: 'page-head' },
        h('h1', { text: 'Dashboard' }),
        h('div', { class: 'actions' },
          h('button', { class: 'btn btn-primary', type: 'button', text: 'Add account', onclick: () => openAccountForm() }),
          h('button', { class: 'btn', type: 'button', text: 'Add server', onclick: () => openServerForm() }),
          h('a', { class: 'btn', href: '#/connections', text: 'New connection' }))),
      h('div', { class: 'stats' },
        stat('Saved accounts', total, `of ${state.limits.maxAccounts} allowed`),
        stat('Active connections', online, pending ? `${pending} connecting` : `limit ${state.limits.maxConnections}`),
        stat('Offline accounts', offline, 'not connected'),
        stat('Servers reachable', state.servers.length ? `${reachable}/${state.servers.length}` : '0', statuses.length ? 'from live status pings' : 'no status yet')),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', { text: 'Connections' }),
          h('a', { href: '#/connections', class: 'small', text: 'Manage' })),
        state.connections.length
          ? state.connections.map(connectionItem)
          : h('p', { class: 'empty', text: 'No connections yet. Add an account and a server, then connect from the Connections page.' })),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', { text: 'Server status' }),
          h('button', { class: 'btn btn-sm', type: 'button', text: state.serverStatusLoading ? 'Checking...' : 'Refresh',
            disabled: state.serverStatusLoading || state.servers.length === 0, onclick: () => refreshServerStatus(true) })),
        state.servers.length
          ? state.servers.map((s) => h('div', { class: 'item' },
            h('div', { class: 'item-main' },
              h('div', { class: 'item-title', text: s.name }),
              h('div', { class: 'item-sub', text: `${s.host}:${s.port}` }),
              serverStatusDetail(s) ? h('div', { class: `item-detail${state.serverStatus[s.id] && !state.serverStatus[s.id].online ? ' err' : ''}`, text: serverStatusDetail(s) }) : null),
            h('div', { class: 'item-side' }, serverStatusBadge(s))))
          : h('p', { class: 'empty', text: 'No servers saved yet.' })),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', { text: 'Account management' }),
          h('a', { href: '#/accounts', class: 'small', text: 'Open accounts' })),
        state.accounts.length
          ? state.accounts.slice(0, 5).map((a) => h('div', { class: 'item' },
            h('div', { class: 'item-main' }, h('div', { class: 'item-title' }, a.name, typeBadge(a.type)),
              a.type === 'microsoft' ? h('div', { class: 'item-sub', text: microsoftState(a) }) : null),
            connectionFor(a.id) ? h('div', { class: 'item-side' }, statusBadge(connectionFor(a.id).status)) : null))
          : h('p', { class: 'empty', text: 'No accounts saved yet.' }),
        state.accounts.length > 5 ? h('p', { class: 'help', text: `Showing 5 of ${state.accounts.length}.` }) : null));
  }

  function microsoftState(a) {
    if (a.profileName) return `Signed in as ${a.profileName}${a.authenticatedAt ? ` (${fmtDate(a.authenticatedAt)})` : ''}`;
    if (a.authCache) return 'Cached login found - connect to verify it';
    return 'Not signed in yet';
  }

  function viewAccounts() {
    const signingIn = (id) => state.pendingAuth.some((p) => p.accountId === id);
    return h('div', {},
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', { text: 'Accounts' }), h('span', { class: 'muted small', text: `${state.accounts.length} of ${state.limits.maxAccounts} saved` })),
        h('div', { class: 'actions' },
          h('button', { class: 'btn btn-primary', type: 'button', text: 'Add account', onclick: () => openAccountForm(),
            disabled: state.accounts.length >= state.limits.maxAccounts }))),
      h('section', { class: 'card' },
        state.accounts.length
          ? state.accounts.map((a) => {
            const conn = connectionFor(a.id);
            const busy = isActive(conn) || signingIn(a.id);
            const buttons = [];
            if (a.type === 'microsoft') {
              if (signingIn(a.id)) {
                buttons.push(h('button', { class: 'btn btn-sm', type: 'button', text: 'Cancel sign-in',
                  onclick: (e) => act(() => api('POST', `/accounts/${a.id}/signin/cancel`), { button: e.currentTarget }) }));
              } else {
                buttons.push(h('button', { class: 'btn btn-sm', type: 'button', text: a.profileName ? 'Sign in again' : 'Sign in',
                  disabled: busy,
                  onclick: (e) => act(() => api('POST', `/accounts/${a.id}/signin`), { button: e.currentTarget }) }));
              }
              if (a.profileName || a.authCache) {
                buttons.push(h('button', { class: 'btn btn-sm', type: 'button', text: 'Sign out', disabled: busy,
                  onclick: async (e) => {
                    const ok = await confirmDialog({ title: 'Sign out?', message: `This deletes the cached Microsoft login for "${a.name}" from the server. You can sign in again at any time.`, confirmLabel: 'Sign out', danger: false });
                    if (ok) act(() => api('POST', `/accounts/${a.id}/signout`), { button: e.target, success: 'Signed out.' });
                  } }));
              }
            }
            buttons.push(
              h('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Connect',
                disabled: busy, onclick: () => { state.ui.connectAccount = a.id; location.hash = '#/connections'; } }),
              h('button', { class: 'btn btn-sm', type: 'button', text: 'Edit', disabled: busy, onclick: () => openAccountForm(a) }),
              h('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Delete', disabled: busy,
                onclick: async () => {
                  const ok = await confirmDialog({ title: 'Delete account?', message: `"${a.name}" and any cached login for it will be permanently removed.` });
                  if (ok) act(() => api('DELETE', `/accounts/${a.id}`), { success: 'Account deleted.' }).then(() => loadState().catch(() => {}));
                } }));
            return h('div', { class: 'item' },
              h('div', { class: 'item-main' },
                h('div', { class: 'item-title' }, a.name, typeBadge(a.type), conn ? statusBadge(conn.status) : null),
                a.type === 'microsoft' ? h('div', { class: 'item-sub', text: microsoftState(a) }) : null,
                a.note ? h('div', { class: 'item-sub', text: a.note }) : null),
              h('div', { class: 'item-side' }, buttons));
          })
          : h('p', { class: 'empty', text: 'No accounts yet. Add an offline account, or a Microsoft account that you sign in to through Microsoft\'s device-code page.' })));
  }

  function viewServers() {
    maybeRefreshStatus();
    return h('div', {},
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', { text: 'Servers' }), h('span', { class: 'muted small', text: `${state.servers.length} of ${state.limits.maxServers} saved` })),
        h('div', { class: 'actions' },
          h('button', { class: 'btn', type: 'button', text: state.serverStatusLoading ? 'Checking...' : 'Check all',
            disabled: state.serverStatusLoading || state.servers.length === 0, onclick: () => refreshServerStatus(true) }),
          h('button', { class: 'btn btn-primary', type: 'button', text: 'Add server', onclick: () => openServerForm(),
            disabled: state.servers.length >= state.limits.maxServers }))),
      h('section', { class: 'card' },
        state.servers.length
          ? state.servers.map((s) => {
            const used = state.connections.some((c) => c.serverId === s.id && isActive(c));
            const detail = serverStatusDetail(s);
            return h('div', { class: 'item' },
              h('div', { class: 'item-main' },
                h('div', { class: 'item-title' }, s.name, serverStatusBadge(s)),
                h('div', { class: 'item-sub', text: `${s.host}:${s.port}${s.version ? ` - Minecraft ${s.version}` : ' - version auto-detect'}` }),
                detail ? h('div', { class: `item-detail${state.serverStatus[s.id] && !state.serverStatus[s.id].online ? ' err' : ''}`, text: detail }) : null),
              h('div', { class: 'item-side' },
                h('button', { class: 'btn btn-sm', type: 'button', text: 'Check', onclick: (e) => checkOneServer(s, e.currentTarget) }),
                h('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Connect',
                  onclick: () => { state.ui.connectServer = s.id; location.hash = '#/connections'; } }),
                h('button', { class: 'btn btn-sm', type: 'button', text: 'Edit', disabled: used, onclick: () => openServerForm(s) }),
                h('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Delete', disabled: used,
                  onclick: async () => {
                    const ok = await confirmDialog({ title: 'Delete server?', message: `"${s.name}" (${s.host}:${s.port}) will be removed from your saved servers.` });
                    if (ok) act(() => api('DELETE', `/servers/${s.id}`), { success: 'Server deleted.' }).then(() => loadState().catch(() => {}));
                  } })));
          })
          : h('p', { class: 'empty', text: 'No servers yet. Add the IP and port of a server you are allowed to connect to.' })));
  }

  function viewConnections() {
    const accountsFree = state.accounts;
    const activeCount = state.connections.filter(isActive).length;
    const accountSelect = h('select', {
      class: 'input', id: 'c-account', value: state.ui.connectAccount,
      onchange: (e) => { state.ui.connectAccount = e.target.value; },
    }, h('option', { value: '', text: 'Select an account...' }),
    accountsFree.map((a) => h('option', { value: a.id, text: `${a.name} (${a.type === 'microsoft' ? 'Microsoft' : 'offline'})` })));
    const serverSelect = h('select', {
      class: 'input', id: 'c-server', value: state.ui.connectServer,
      onchange: (e) => { state.ui.connectServer = e.target.value; },
    }, h('option', { value: '', text: 'Select a server...' }),
    state.servers.map((s) => h('option', { value: s.id, text: `${s.name} (${s.host}:${s.port})` })));
    const auto = h('input', { type: 'checkbox', id: 'c-auto', checked: state.ui.connectAuto,
      onchange: (e) => { state.ui.connectAuto = e.target.checked; } });
    const connectBtn = h('button', { class: 'btn btn-primary btn-block', type: 'submit', text: 'Connect' });

    const form = h('form', {
      class: 'card',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!state.ui.connectAccount || !state.ui.connectServer) return toast('Choose an account and a server first.', 'error');
        const r = await connectNow(state.ui.connectAccount, state.ui.connectServer, state.ui.connectAuto, connectBtn);
        return r;
      },
    },
    h('div', { class: 'card-head' }, h('h2', { text: 'New connection' }),
      h('span', { class: `muted small`, text: `${activeCount} of ${state.limits.maxConnections} connection slots in use` })),
    h('label', { for: 'c-account', text: 'Account' }), accountSelect,
    h('label', { for: 'c-server', text: 'Server' }), serverSelect,
    h('label', { class: 'check', for: 'c-auto' }, auto,
      h('span', {}, `Reconnect automatically if the connection drops (up to ${state.limits.reconnectMaxAttempts} tries with increasing delays). Not used after bans or AFK/idle kicks.`)),
    h('div', { class: 'modal-actions' }, connectBtn));

    return h('div', {},
      h('div', { class: 'page-head' }, h('h1', { text: 'Connections' })),
      state.accounts.length && state.servers.length
        ? form
        : h('section', { class: 'card' }, h('p', { class: 'empty', text: 'Add at least one account and one server first.' })),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', { text: 'Status' })),
        state.connections.length
          ? state.connections.map(connectionItem)
          : h('p', { class: 'empty', text: 'No connections.' })));
  }

  // ------------------------------------------------------------------ console
  function logMatches(entry) {
    const f = state.ui.logFilter;
    if (f === 'all') return true;
    if (f === 'system') return !entry.accountId;
    return entry.accountId === f;
  }

  function logLine(entry) {
    return h('div', { class: `line l-${entry.level}` },
      h('span', { class: 'ts', text: fmtTime(entry.ts, true) }),
      h('span', { class: 'src', text: entry.source }),
      h('span', { class: 'msg', text: entry.message }));
  }

  function renderConsoleLines() {
    const box = $('#console-box');
    if (!box) return;
    const lines = state.logs.filter(logMatches);
    box.replaceChildren(...lines.map(logLine));
    if (lines.length === 0) box.append(h('div', { class: 'line l-info' }, h('span', { class: 'msg muted', text: 'No log lines yet.' })));
    box.scrollTop = box.scrollHeight;
  }

  function addLog(entry) {
    state.logs.push(entry);
    if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);
    if (state.view !== 'console' || !logMatches(entry)) return;
    const box = $('#console-box');
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    if (box.firstChild && box.firstChild.firstChild && box.firstChild.firstChild.className === 'msg muted') box.replaceChildren();
    box.append(logLine(entry));
    while (box.childElementCount > MAX_LOGS) box.firstChild.remove();
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  function viewConsole() {
    const filter = h('select', {
      class: 'input', 'aria-label': 'Filter log lines', value: state.ui.logFilter,
      onchange: (e) => { state.ui.logFilter = e.target.value; renderConsoleLines(); },
    },
    h('option', { value: 'all', text: 'All sources' }),
    h('option', { value: 'system', text: 'System only' }),
    state.accounts.map((a) => h('option', { value: a.id, text: a.name })));
    const view = h('div', {},
      h('div', { class: 'page-head' }, h('h1', { text: 'Live console' })),
      h('div', { class: 'toolbar' }, filter,
        h('button', { class: 'btn', type: 'button', text: 'Clear logs',
          onclick: (e) => act(() => api('DELETE', '/logs'), { button: e.currentTarget, success: 'Logs cleared.' }) })),
      h('div', { class: 'console', id: 'console-box', role: 'log', 'aria-live': 'off', tabindex: '0' }),
      h('p', { class: 'help', text: 'Lines come from real connection events. Clearing removes them for everyone using this dashboard.' }));
    setTimeout(renderConsoleLines, 0);
    return view;
  }

  // -------------------------------------------------------------------- forms
  function field(labelText, input, helpText) {
    return [h('label', { for: input.id, text: labelText }), input, helpText ? h('p', { class: 'help', text: helpText }) : null];
  }

  function openAccountForm(existing) {
    const isEdit = Boolean(existing);
    const type = h('select', { class: 'input', id: 'f-type', disabled: isEdit, value: existing ? existing.type : 'offline' },
      h('option', { value: 'offline', text: 'Offline-mode account' }),
      h('option', { value: 'microsoft', text: 'Microsoft / Minecraft Java account' }));
    const name = h('input', { class: 'input', id: 'f-name', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', value: existing ? existing.name : '' });
    const note = h('input', { class: 'input', id: 'f-note', maxlength: '100', autocomplete: 'off', value: existing ? existing.note : '', placeholder: 'Optional' });
    const nameLabel = h('label', { for: 'f-name' });
    const help = h('p', { class: 'help' });
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });

    function sync() {
      const offline = type.value === 'offline';
      nameLabel.textContent = offline ? 'Minecraft username' : 'Label';
      name.maxLength = offline ? 16 : 32;
      name.placeholder = offline ? 'Steve_AFK' : 'My main account';
      help.textContent = offline
        ? '3-16 letters, numbers or underscores. Offline accounts only work on servers that allow offline-mode logins.'
        : 'Just a name so you can recognise it. No password is entered here: after saving, press Sign in and approve the login on Microsoft\'s own device-code page.';
    }
    type.addEventListener('change', sync);
    sync();

    const save = h('button', { class: 'btn btn-primary', type: 'submit', text: isEdit ? 'Save changes' : 'Add account' });
    const cancel = h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => closeModal && closeModal() });
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        error.hidden = true;
        save.disabled = true;
        try {
          const payload = { type: type.value, name: name.value, note: note.value };
          if (isEdit) await api('PUT', `/accounts/${existing.id}`, payload);
          else await api('POST', '/accounts', payload);
          closeModal();
          toast(isEdit ? 'Account updated.' : 'Account added.', 'ok');
          await loadState();
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
        } finally {
          save.disabled = false;
        }
      },
    }, field('Account type', type), nameLabel, name, help, field('Note', note), error,
    h('div', { class: 'modal-actions' }, cancel, save));
    // openModal renders `content` and `actions` separately; here the form owns its buttons.
    openModal(isEdit ? 'Edit account' : 'Add account', form, []);
  }

  function openServerForm(existing) {
    const isEdit = Boolean(existing);
    const name = h('input', { class: 'input', id: 's-name', maxlength: '40', autocomplete: 'off', value: existing ? existing.name : '', placeholder: 'My survival server' });
    const host = h('input', { class: 'input', id: 's-host', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', value: existing ? existing.host : '', placeholder: 'play.example.com' });
    const port = h('input', { class: 'input', id: 's-port', type: 'number', inputmode: 'numeric', min: '1', max: '65535', value: existing ? String(existing.port) : '25565' });
    const version = h('input', { class: 'input', id: 's-version', autocomplete: 'off', value: existing && existing.version ? existing.version : '', placeholder: 'Auto-detect (recommended)' });
    const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const save = h('button', { class: 'btn btn-primary', type: 'submit', text: isEdit ? 'Save changes' : 'Add server' });
    const cancel = h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => closeModal && closeModal() });
    const form = h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        error.hidden = true;
        save.disabled = true;
        try {
          const payload = { name: name.value, host: host.value, port: port.value, version: version.value };
          if (isEdit) await api('PUT', `/servers/${existing.id}`, payload);
          else await api('POST', '/servers', payload);
          closeModal();
          toast(isEdit ? 'Server updated.' : 'Server added.', 'ok');
          state.serverStatusAt = 0;
          await loadState();
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
        } finally {
          save.disabled = false;
        }
      },
    },
    field('Server name', name),
    field('Server IP or hostname', host, 'Only the address, for example play.example.com or 203.0.113.10.'),
    field('Port', port),
    field('Minecraft version (optional)', version, 'Leave empty to detect it from the server. Set it (for example 1.20.4) only if auto-detect fails.'),
    error, h('div', { class: 'modal-actions' }, cancel, save));
    openModal(isEdit ? 'Edit server' : 'Add server', form, []);
  }

  // ------------------------------------------------------------------ routing
  function render() {
    for (const a of document.querySelectorAll('#nav a')) a.classList.toggle('active', a.dataset.view === state.view);
    renderBanner();
    const views = { dashboard: viewDashboard, accounts: viewAccounts, servers: viewServers, connections: viewConnections, console: viewConsole };
    $('#view').replaceChildren(views[state.view]());
  }

  function route() {
    const name = (location.hash.replace(/^#\/?/, '') || 'dashboard').split('/')[0];
    state.view = VIEWS.includes(name) ? name : 'dashboard';
    setNav(false);
    if (state.authed) render();
    window.scrollTo(0, 0);
  }

  function setNav(open) {
    $('#app').classList.toggle('nav-open', open);
    $('#backdrop').hidden = !open;
    $('#nav-toggle').setAttribute('aria-expanded', String(open));
  }

  // --------------------------------------------------------------- login/logout
  function showLogin(message) {
    state.authed = false;
    closeWs();
    if (closeModal) closeModal();
    $('#app').hidden = true;
    $('#login').hidden = false;
    const err = $('#login-error');
    err.hidden = !message;
    err.textContent = message || '';
    $('#login-password').value = '';
    $('#login-password').focus();
  }

  async function boot() {
    state.authed = true;
    $('#login').hidden = true;
    $('#app').hidden = false;
    await loadState();
    await loadLogs().catch(() => {});
    connectWs();
    route();
  }

  function init() {
    $('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('#login-submit');
      const err = $('#login-error');
      err.hidden = true;
      btn.disabled = true;
      try {
        await api('POST', '/login', { password: $('#login-password').value });
        $('#login-password').value = '';
        await boot();
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });
    $('#logout-btn').addEventListener('click', async () => {
      try { await api('POST', '/logout'); } catch { /* ignore */ }
      showLogin('');
    });
    $('#nav-toggle').addEventListener('click', () => setNav(!$('#app').classList.contains('nav-open')));
    $('#backdrop').addEventListener('click', () => setNav(false));
    // Tapping the link for the page you are already on does not change the hash, so close the menu here too.
    $('#nav').addEventListener('click', (e) => { if (e.target.closest('a')) setNav(false); });
    window.addEventListener('hashchange', route);

    api('GET', '/session')
      .then((s) => (s.authenticated ? boot() : showLogin('')))
      .catch(() => showLogin('Could not reach the server. Reload the page to retry.'));
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

  init();
})();
