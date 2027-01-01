// Realtime > Inspector: join a channel, listen over our own WebSocket with a short-lived session
// token, subscribe to database changes, send broadcasts, filter and inspect messages.
import { api, post, qs } from '../api.js';
import { el, button, select, textInput, field, toast, emptyState, useStyle } from '../ui.js';
import { rolePicker } from './role-picker.js';
import { fmt, oneLine, openMessageSheet, joinDialog, buildPromo } from './realtime-parts.js';

const MAX_MESSAGES = 500;
const MAX_SHOWN = 200;

export default {
  id: 'realtime/inspector',
  css: '/assets/screens/realtime.css',
  mount(ctx) {
    useStyle('/assets/screens/role.css');
    let alive = true;
    let channel = null;
    let listening = false;
    let starting = false;
    let ws = null;
    let token = '';
    let tokenTtl = 120;
    let gen = 0;
    let joined = false;
    let refCount = 0;
    let pending = new Map();
    let messages = [];
    let filter = '';
    let heartbeat = 0;
    let refreshTimer = 0;
    let roleState = { role: 'service_role', userId: '', label: '' };
    let restartTimer = 0;
    let schemas = [];
    let tables = [];
    let sub = { enabled: false, schema: 'public', table: '', event: '*' };

    const role = rolePicker({
      initialRole: 'service_role',
      onChange: (value) => {
        const changed = value.role !== roleState.role || value.userId !== roleState.userId;
        roleState = value;
        if (changed && listening) scheduleRestart();
      }
    });
    const joinBtn = button('Join a channel', openJoinDialog, { class: 'primary' });
    const channelChip = el('span', { class: 'rt-channel', hidden: true });
    const listenBtn = button('Start listening', toggleListen, {});
    const filterInput = textInput({ type: 'search', placeholder: 'Filter messages', 'aria-label': 'Filter messages' });
    const status = el('div', { class: 'rt-status', role: 'status', 'aria-live': 'polite' });
    const subCheck = el('input', { type: 'checkbox', 'aria-label': 'Listen to database changes' });
    const schemaSelect = select(['public'], { 'aria-label': 'Schema' });
    const tableSelect = select([{ value: '', label: 'Choose a table' }], { 'aria-label': 'Table' });
    const eventSelect = select([{ value: '*', label: 'All events (INSERT, UPDATE, DELETE)' }, { value: 'INSERT', label: 'INSERT' }, { value: 'UPDATE', label: 'UPDATE' }, { value: 'DELETE', label: 'DELETE' }], { 'aria-label': 'Events' });
    const subError = el('div', { class: 'field-hint rt-sub-error', role: 'status' });
    const toolbar = el('div', { class: 'rt-toolbar' }, joinBtn, role.button, channelChip, listenBtn, filterInput);
    const subbar = el('div', { class: 'rt-subbar' },
      el('label', { class: 'check rt-check' }, subCheck, el('span', { text: 'Listen to database changes' })),
      schemaSelect, tableSelect, eventSelect, subError);
    const workspace = el('div', { class: 'rt-workspace', hidden: true });
    const promo = el('div', { class: 'rt-promo' });
    const list = el('div', { class: 'rt-messages', role: 'log', 'aria-label': 'Realtime messages' });
    const count = el('span', { class: 'muted rt-count' });
    const eventInput = textInput({ placeholder: 'Event name', value: 'message', 'aria-label': 'Event name', maxlength: '100' });
    const payloadInput = el('textarea', { class: 'textarea mono', rows: '3', spellcheck: 'false', 'aria-label': 'Broadcast payload', placeholder: '{"hello":"world"}' });
    payloadInput.value = '{}';
    const sendError = el('span', { class: 'field-error', role: 'alert' });
    const sendBtn = button('Send broadcast', sendBroadcast, { class: 'primary' });
    const sendCard = el('section', { class: 'rt-card rt-send', 'aria-label': 'Send a broadcast' },
      el('h2', { class: 'state-title', text: 'Send a broadcast' }),
      el('div', { class: 'row rt-send-row' }, field('Event', eventInput), field('Payload (JSON)', payloadInput)), sendError, sendBtn);
    const messagesCard = el('section', { class: 'rt-card rt-log', 'aria-label': 'Messages' }, el('div', { class: 'row between rt-log-head' }, el('h2', { class: 'state-title', text: 'Messages' }), count), list);
    workspace.append(sendCard, messagesCard);
    ctx.main.append(el('div', { class: 'page rt-page' },
      el('h1', { class: 'sr-only', text: 'Realtime Inspector' }), toolbar, subbar, status, promo, workspace));
    listenBtn.disabled = true;

    function openJoinDialog() {
      joinDialog(channel, (picked) => {
        channel = picked;
        if (listening || starting) stopListening();
        draw();
      }, () => ctx.go('realtime/policies'));
    }

    filterInput.addEventListener('input', () => { filter = filterInput.value.trim().toLowerCase(); renderMessages(); });
    subCheck.addEventListener('change', () => { sub.enabled = subCheck.checked; if (listening) scheduleRestart(); drawSub(); });
    schemaSelect.addEventListener('change', () => { sub.schema = schemaSelect.value; sub.table = ''; loadTables(sub.schema); });
    tableSelect.addEventListener('change', () => { sub.table = tableSelect.value; if (listening && sub.enabled) scheduleRestart(); });
    eventSelect.addEventListener('change', () => { sub.event = eventSelect.value; if (listening && sub.enabled) scheduleRestart(); });
    eventInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendBroadcast(); } });

    function nextRef() { refCount += 1; return String(refCount); }
    function setStatus(text, kind = '') { status.textContent = text || ''; status.className = `rt-status ${kind}`; }

    function scheduleRestart() {
      clearTimeout(restartTimer);
      restartTimer = setTimeout(async () => {
        if (!listening && !starting) return;
        stopListening();
        await startListening();
      }, 350);
    }

    function addMessage(item) {
      messages.unshift({ id: ++refCount, at: Date.now(), ...item });
      if (messages.length > MAX_MESSAGES) messages.length = MAX_MESSAGES;
      renderMessages();
    }

    const openMessage = openMessageSheet;

    function renderMessages() {
      const want = filter;
      const shown = messages.filter((m) => !want || `${m.event} ${m.type} ${fmt(m.payload)}`.toLowerCase().includes(want)).slice(0, MAX_SHOWN);
      count.textContent = messages.length ? `Showing ${shown.length} of ${messages.length} (latest ${MAX_MESSAGES} kept)` : '';
      if (!channel) { list.replaceChildren(); return; }
      if (!shown.length) {
        list.replaceChildren(emptyState(messages.length ? 'Nothing matches' : 'No messages yet',
          messages.length ? 'No message with this filter was found.' : (listening ? 'Messages on this channel will appear here.' : 'Start listening to receive messages on this channel.')));
        return;
      }
      list.replaceChildren(...shown.map((m) => el('button', {
        type: 'button', class: 'rt-message', onClick: (e) => { e.stopPropagation(); openMessage(m); }
      }, el('span', { class: 'rt-time mono', text: new Date(m.at).toLocaleTimeString() }),
      el('span', { class: `badge ${m.type === 'system' ? 'warn' : m.type === 'postgres_changes' ? 'accent' : 'ok'}`, text: m.type }),
      el('span', { class: 'mono rt-event truncate', text: m.event }),
      el('span', { class: 'rt-preview truncate', text: oneLine(m.payload, 160) }))));
    }

    function drawSub() {
      const choose = sub.enabled && !sub.table;
      subError.textContent = choose ? 'Choose a table to listen to database changes.' : '';
      sendBtn.disabled = !listening || !joined;
      sendBtn.title = sendBtn.disabled ? 'Start listening first' : '';
      subbar.hidden = !channel;
    }

    function draw() {
      if (!alive) return;
      joinBtn.textContent = channel ? 'Change channel' : 'Join a channel';
      listenBtn.disabled = !channel;
      listenBtn.textContent = listening || starting ? 'Stop listening' : 'Start listening';
      channelChip.hidden = !channel;
      channelChip.textContent = channel ? `realtime:${channel.name}${channel.private ? ' (private)' : ''}` : '';
      promo.hidden = !!channel || messages.length > 0;
      workspace.hidden = !channel;
      filterInput.disabled = !channel;
      subCheck.checked = sub.enabled;
      schemaSelect.value = sub.schema;
      eventSelect.value = sub.event;
      drawSub();
      promo.replaceChildren(...buildPromo(openJoinDialog, () => ctx.go('realtime/policies')));
      renderMessages();
    }

    async function loadSchemas() {
      schemaSelect.disabled = true;
      schemaSelect.replaceChildren(el('option', { value: '', text: 'Loading…' }));
      try {
        const found = await api('/api/schemas');
        if (!alive) return;
        schemas = found.schemas || [];
        schemaSelect.replaceChildren(...schemas.map((s) => el('option', { value: s, text: s })));
        if (!schemas.includes(sub.schema)) sub.schema = schemas.includes('public') ? 'public' : (schemas[0] || 'public');
        schemaSelect.value = sub.schema;
        schemaSelect.disabled = false;
        subError.textContent = '';
        await loadTables(sub.schema);
      } catch (err) {
        if (!alive) return;
        schemaSelect.replaceChildren(el('option', { value: sub.schema, text: sub.schema }));
        subError.replaceChildren(el('span', { text: `Schemas not loaded: ${err.message} ` }), button('Try again', loadSchemas, { class: 'sm ghost' }));
      }
    }

    async function loadTables(schema) {
      tableSelect.disabled = true;
      tableSelect.replaceChildren(el('option', { value: '', text: 'Loading…' }));
      try {
        const found = await api(`/api/tables${qs({ schema })}`);
        if (!alive || schema !== sub.schema) return;
        tables = found.tables || [];
        tableSelect.replaceChildren(el('option', { value: '', text: 'Choose a table' }),
          ...tables.map((t) => el('option', { value: t.name, text: t.name })));
        tableSelect.value = sub.table;
        tableSelect.disabled = false;
        subError.textContent = '';
      } catch (err) {
        if (!alive) return;
        tableSelect.replaceChildren(el('option', { value: '', text: 'Choose a table' }));
        tableSelect.disabled = false;
        subError.replaceChildren(el('span', { text: `Tables not loaded: ${err.message} ` }), button('Try again', () => loadTables(schema), { class: 'sm ghost' }));
      }
    }

    function clearTimers() {
      clearInterval(heartbeat);
      clearTimeout(refreshTimer);
      clearTimeout(restartTimer);
      heartbeat = 0;
      refreshTimer = 0;
    }

    function stopListening() {
      gen += 1;
      clearTimers();
      if (ws) {
        const old = ws;
        ws = null;
        try { old.close(); } catch (_) { /* already closed */ }
      }
      listening = false;
      starting = false;
      joined = false;
      token = '';
      pending.clear();
      setStatus(channel ? 'Not listening' : '');
      draw();
    }

    async function toggleListen() {
      if (listening || starting) { stopListening(); return; }
      await startListening();
    }

    async function startListening() {
      if (!channel || starting || listening) return;
      if (sub.enabled && !sub.table) {
        setStatus('Choose a table to listen to database changes.', 'error');
        subError.textContent = 'Choose a table to listen to database changes.';
        return;
      }
      starting = true;
      const myGen = ++gen;
      setStatus('Connecting…');
      draw();
      let minted;
      try {
        minted = await post('/api/realtime/token', { role: roleState.role, user_id: roleState.userId });
      } catch (err) {
        if (myGen === gen && alive) { starting = false; setStatus(err.message || 'The token request failed.', 'error'); draw(); }
        return;
      }
      if (!alive || myGen !== gen) return;
      token = minted.token;
      tokenTtl = minted.expires_in || 120;
      const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
      const url = `${scheme}://${location.host}/realtime/v1/websocket?apikey=${encodeURIComponent(token)}&vsn=1.0.0`;
      let socket;
      try { socket = new WebSocket(url); } catch (_) {
        starting = false; setStatus('The browser could not open a WebSocket.', 'error'); draw(); return;
      }
      ws = socket;
      socket.onopen = () => {
        if (myGen !== gen || ws !== socket) { socket.close(); return; }
        starting = false;
        listening = true;
        joined = false;
        setStatus(`Joining realtime:${channel.name}…`);
        joinChannel(socket);
        heartbeat = setInterval(() => {
          if (ws === socket && socket.readyState === 1) {
            socket.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: nextRef() }));
          }
        }, 25000);
        scheduleRefresh();
        draw();
      };
      socket.onmessage = (ev) => { if (myGen === gen && ws === socket) handleServer(ev.data); };
      socket.onerror = () => {
        if (myGen === gen && ws === socket) setStatus('The realtime server could not be reached.', 'error');
      };
      socket.onclose = () => {
        if (myGen !== gen || ws !== socket) return;
        ws = null;
        clearTimers();
        starting = false;
        listening = false;
        joined = false;
        if (status.textContent !== 'The realtime server could not be reached.') setStatus('The realtime connection closed.', 'error');
        draw();
      };
    }

    function joinChannel(socket) {
      if (!channel) return;
      const ref = nextRef();
      pending.set(ref, 'join');
      const config = {
        broadcast: { ack: true, self: true },
        private: !!channel.private,
        presence: { enabled: false }
      };
      if (sub.enabled && sub.table) config.postgres_changes = [{ event: sub.event, schema: sub.schema, table: sub.table }];
      socket.send(JSON.stringify({ topic: `realtime:${channel.name}`, event: 'phx_join', payload: { config, access_token: token }, ref }));
    }

    function scheduleRefresh() {
      clearTimeout(refreshTimer);
      const wait = Math.max(15000, (tokenTtl - 20) * 1000);
      refreshTimer = setTimeout(async () => {
        if (!listening || !ws || !channel || !alive) return;
        try {
          const next = await post('/api/realtime/token', { role: roleState.role, user_id: roleState.userId });
          if (!listening || !ws || ws.readyState !== 1) return;
          token = next.token;
          tokenTtl = next.expires_in || 120;
          ws.send(JSON.stringify({ topic: `realtime:${channel.name}`, event: 'access_token', payload: { access_token: token }, ref: nextRef() }));
          scheduleRefresh();
        } catch (_) { /* keep the old token until the server asks again */ }
      }, wait);
    }

    function handleServer(raw) {
      let msg;
      try { msg = JSON.parse(raw); } catch (_) { return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
      const event = typeof msg.event === 'string' ? msg.event : '';
      const payload = msg.payload;
      if (event === 'phx_reply') {
        const kind = pending.get(msg.ref);
        pending.delete(msg.ref);
        const ok = payload?.status === 'ok';
        if (kind === 'join') {
          if (ok) {
            joined = true;
            setStatus(`Listening on realtime:${channel.name}`, 'ok');
            drawSub();
          } else {
            const reason = payload?.response?.reason || payload?.response?.error || 'The channel refused the join.';
            stopListening();
            setStatus(reason, 'error');
          }
        } else if (kind === 'broadcast' && !ok) {
          toast(payload?.response?.error || payload?.response?.reason || 'The broadcast was refused.', 'error', 8000);
        }
        return;
      }
      if (event === 'broadcast') {
        addMessage({ type: 'broadcast', event: typeof payload?.event === 'string' ? payload.event : 'broadcast', payload: payload?.payload ?? payload });
        return;
      }
      if (event === 'postgres_changes') {
        addMessage({ type: 'postgres_changes', event: typeof payload?.event === 'string' ? payload.event : 'postgres_changes', payload });
        return;
      }
      if (event === 'system') {
        addMessage({ type: 'system', event: 'system', payload });
        if (payload?.status === 'error') {
          const message = typeof payload.message === 'string' ? payload.message : 'The realtime server reported an error.';
          setStatus(message, 'error');
          toast(message, 'error', 8000);
        }
        return;
      }
      if (event === 'phx_error') { setStatus('The realtime channel reported an error.', 'error'); return; }
      if (event === 'phx_close') {
        if (listening) { stopListening(); setStatus('The channel was closed.', 'error'); }
      }
    }

    function sendBroadcast() {
      sendError.textContent = '';
      if (!channel) return;
      if (!listening || !joined || !ws || ws.readyState !== 1) {
        sendError.textContent = 'Start listening before sending a broadcast.';
        return;
      }
      const eventName = eventInput.value.trim();
      if (!eventName) { sendError.textContent = 'Enter an event name.'; eventInput.focus(); return; }
      let payload;
      try { payload = JSON.parse(payloadInput.value.trim() || 'null'); } catch (_) {
        sendError.textContent = 'The payload must be valid JSON.'; payloadInput.focus(); return;
      }
      if (payload === null) { sendError.textContent = 'Enter a JSON payload.'; payloadInput.focus(); return; }
      const ref = nextRef();
      pending.set(ref, 'broadcast');
      ws.send(JSON.stringify({ topic: `realtime:${channel.name}`, event: 'broadcast', payload: { type: 'broadcast', event: eventName, payload }, ref }));
    }

    loadSchemas();
    draw();

    return {
      destroy() {
        alive = false;
        gen += 1;
        stopListening();
      }
    };
  }
};
