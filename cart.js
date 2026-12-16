'use strict';
/* cart.js — Carritos de salida y de entrada.
   Se arman tocando botones rápidos sobre los productos y se confirman de una vez, como un pedido
   (con el nombre del cliente o proveedor). Al confirmar, TODOS los movimientos se guardan en una
   sola transacción: o se registra el pedido completo o no cambia nada. */
(function () {
  const { Inventory, AppError, DB } = globalThis;
  const esc = (s) => UI.esc(s);
  const fmt = Inventory.fmtNum;
  const LABEL = {
    salida: { name: 'Salida', cart: 'Carrito de salida', party: 'Cliente (a quién se le lleva)', ph: 'Ej. María Pérez', ok: 'Confirmar salida' },
    entrada: { name: 'Entrada', cart: 'Carrito de entrada', party: 'Proveedor o procedencia (opcional)', ph: 'Ej. Proveedor Habana', ok: 'Confirmar entrada' },
    apartar: { name: 'Apartado', cart: 'Pedido apartado', party: 'Cliente (para quién se aparta)', ph: 'Ej. María Pérez', ok: 'Guardar pedido apartado' },
    baja: { name: 'Baja', cart: 'Carrito de baja (pérdida o retiro)', party: 'Quién retira o reporta (opcional)', ph: 'Ej. Papá', ok: 'Confirmar baja' },
  };

  const blankCart = () => ({ items: {}, prices: {}, party: '', note: '', reason: '', date: '', heldId: null, opId: DB.uuid() });
  const TYPES = ['salida', 'entrada', 'baja', 'apartar'];
  let carts = { salida: blankCart(), entrada: blankCart(), baja: blankCart(), apartar: blankCart() };
  let mode = 'ver'; // ver | salida | entrada
  let saveTimer = null;

  const S = () => App.state;
  const steps = () => (S().settings.quickSteps && S().settings.quickSteps.length ? S().settings.quickSteps : [1, 5, 10, 12, 50]);
  const productOf = (id) => S().products.find((p) => p.id === id);

  function load() {
    const raw = S().settings.carts;
    if (raw && typeof raw === 'object') {
      for (const t of TYPES) {
        const c = raw[t];
        if (c && typeof c === 'object') {
          carts[t] = { items: Object.assign({}, c.items || {}), prices: Object.assign({}, c.prices || {}), party: String(c.party || ''), note: String(c.note || ''), reason: String(c.reason || ''), date: String(c.date || ''), heldId: typeof c.heldId === 'string' ? c.heldId : null, opId: typeof c.opId === 'string' && c.opId ? c.opId : DB.uuid() };
        }
      }
    }
    prune();
  }

  /* Quita del carrito productos que ya no existen o fueron archivados. */
  function prune() {
    for (const t of TYPES) {
      for (const id of Object.keys(carts[t].items)) {
        const p = productOf(id);
        if (!p || p.archived) delete carts[t].items[id];
      }
    }
  }

  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { Settings.set('carts', carts).catch(() => {}); }, 300);
  }

  const cartOf = (t) => carts[t];
  const qty = (t, id) => carts[t].items[id] || 0;
  const count = (t) => Object.keys(carts[t].items).length;
  const total = (t) => Object.values(carts[t].items).reduce((a, b) => a + b, 0);

  const listPrice = (p) => { const r = Categories.resolvePrice(p, S().catById); return r.value; };
  /* Precio que se usará en el pedido: el que escribas en el carrito, o el del producto/subcategoría/categoría. */
  function effPrice(t, p) {
    if (t !== 'salida' && t !== 'apartar') return null;
    const o = carts[t].prices[p.id];
    if (o !== undefined && o !== null) return o;
    const lp = listPrice(p);
    return lp === undefined ? null : lp;
  }
  function money(v) { return `${fmt(Inventory.round2(v))} ${S().settings.currency}`; }
  function orderTotal(t) {
    let sum = 0; let missing = 0;
    for (const [id, n] of Object.entries(carts[t].items)) {
      const p = productOf(id); if (!p) continue;
      const pr = effPrice(t, p);
      if (pr === null) missing++; else sum += n * pr;
    }
    return { sum: Inventory.round2(sum), missing };
  }

  /* Existencia realmente disponible para este carrito. Si se edita un pedido apartado, lo que ya tiene reservado
     está descontado del almacén pero sigue siendo suyo: se suma para no avisar de falta de existencia. */
  function availFor(t, p) {
    if (p.quantity === null || p.quantity === undefined) return p.quantity;
    if (t === 'apartar' && carts.apartar.heldId) {
      const o = heldAll().find((x) => x.id === carts.apartar.heldId);
      if (o && o.items && o.items[p.id]) return Inventory.round6(p.quantity + o.items[p.id]);
    }
    return p.quantity;
  }

  function maxFor(t, p) {
    return Infinity; // si supera la existencia se avisa y se puede registrar como discrepancia
  }

  /* Cambia la cantidad de un producto en el carrito. Devuelve la cantidad final. */
  function setQty(t, id, n) {
    const p = productOf(id);
    if (!p) return 0;
    if ((p.quantity === null || p.quantity === undefined) && t === 'entrada') {
      UI.toast(`«${p.name}» no tiene existencia registrada. Establécela primero con «Ajustar existencia».`, 'error');
      return qty(t, id);
    }
    n = Inventory.round6(Number(n));
    if (!Number.isFinite(n) || n < 0) n = 0;
    const max = maxFor(t, p);
    if (n <= 0) delete carts[t].items[id]; else carts[t].items[id] = n;
    persist();
    return n;
  }

  /* ---- Botones sobre cada producto ---- */
  function controlsHtml(p) {
    if (mode === 'ver' || p.archived) return '';
    const t = mode;
    const unknown = p.quantity === null || p.quantity === undefined;
    if (unknown && t === 'entrada') return `<div class="cart-row" data-pid="${p.id}"><span class="muted small-text">Sin existencia registrada: ajústala primero para poder registrar una entrada.</span></div>`;
    const q = qty(t, p.id);
    const over = t !== 'entrada' && q > 0 && (unknown || (!S().settings.allowOversell && q > availFor(t, p)));
    return `<div class="cart-row ${t}" data-pid="${p.id}">
      ${over ? `<div class="field-error" style="flex:1 0 100%">${unknown ? 'Existencia sin confirmar: se registrará como discrepancia' : `Solo hay ${esc(fmt(availFor(t, p)))}: se registrará como discrepancia`}</div>` : ''}
      <div class="cart-step"><button type="button" class="btn secondary small" data-c="add" data-n="-1" aria-label="Quitar uno">−</button>
        <input class="cq" inputmode="decimal" value="${q ? esc(fmt(q)) : ''}" placeholder="0" aria-label="Cantidad de ${esc(p.name)}">
        <button type="button" class="btn secondary small" data-c="add" data-n="1" aria-label="Añadir uno">+</button></div>
      <div class="cart-quick">${steps().filter((n) => n !== 1).map((n) => `<button type="button" class="btn small" data-c="add" data-n="${n}">+${esc(fmt(n))}</button>`).join('')}${q ? '<button type="button" class="btn ghost small" data-c="clear">Quitar</button>' : ''}</div></div>`;
  }

  let busy = false;
  function refreshCard(id) {
    if (busy) return;
    busy = true;
    try { refreshCard2(id); } finally { busy = false; }
  }

  function refreshCard2(id) {
    const card = document.querySelector(`#product-list .product[data-id="${id}"]`);
    const p = productOf(id);
    if (card && p) {
      const old = card.querySelector('.cart-row');
      if (old && !old.isConnected) return;
      if (old && document.activeElement && old.contains(document.activeElement)) document.activeElement.blur();
      const html = controlsHtml(p);
      if (old) old.outerHTML = html; else card.insertAdjacentHTML('beforeend', html);
      card.classList.toggle('in-cart', qty(mode, id) > 0);
    }
    renderBar();
    renderModeSeg();
  }

  /* Devuelve true si el clic era de un botón del carrito. */
  function handleClick(e) {
    const b = e.target.closest('[data-c]');
    if (!b) return !!e.target.closest('.cart-row');
    const row = b.closest('.cart-row');
    const id = row.dataset.pid;
    if (b.dataset.c === 'add') {
      const p = productOf(id);
      const cur = qty(mode, id);
      const delta = Number(b.dataset.n);
      // Si el valor tecleado todavía no se confirmó, se toma el del campo.
      const typed = row.querySelector('.cq').value.trim();
      const base = typed !== '' && Number.isFinite(Number(typed.replace(',', '.'))) ? Number(typed.replace(',', '.')) : cur;
      setQty(mode, id, base + delta);
      if (p) refreshCard(id);
    } else if (b.dataset.c === 'clear') {
      setQty(mode, id, 0);
      refreshCard(id);
    }
    return true;
  }

  function handleChange(e) {
    const inp = e.target.closest('.cq');
    if (!inp) return false;
    if (!inp.isConnected || busy) return true;
    const id = inp.closest('.cart-row').dataset.pid;
    const raw = inp.value.trim().replace(',', '.');
    setQty(mode, id, raw === '' ? 0 : Number(raw));
    refreshCard(id);
    return true;
  }

  /* ---- Selector de modo y barra del carrito ---- */
  function renderModeSeg() {
    const el = document.getElementById('mode-seg');
    if (!el) return;
    el.innerHTML = [['ver', 'Consultar', 0], ['salida', 'Salida', count('salida')], ['entrada', 'Entrada', count('entrada')], ['baja', 'Baja', count('baja')], ['apartar', 'Apartar', count('apartar')], ['pedidos', 'Pedidos', heldActive().length], ['facturas', 'Facturas', 0]]
      .map(([v, l, n]) => `<button type="button" data-mode="${v}" aria-pressed="${mode === v && v !== 'pedidos' && v !== 'facturas'}">${l}${n ? ` <span class="badge-n">${n}</span>` : ''}</button>`).join('');
  }

  function renderBar() {
    const el = document.getElementById('cart-bar');
    if (!el) return;
    if (mode === 'ver') { el.hidden = true; el.innerHTML = ''; document.body.classList.remove('cart-on'); return; }
    const n = count(mode);
    el.hidden = false;
    document.body.classList.add('cart-on');
    el.className = `cart-bar ${mode}`;
    el.innerHTML = n
      ? `<div class="cb-text"><b>${LABEL[mode].cart}</b><span>${n} producto${n === 1 ? '' : 's'} · ${esc(fmt(total(mode)))} unidades</span></div><button type="button" class="btn" data-cb="open">Ver y confirmar</button>`
      : `<div class="cb-text"><b>${LABEL[mode].cart} vacío</b><span>Toca + en los productos para añadirlos</span></div>`;
  }

  function setMode(m) {
    mode = m;
    document.getElementById('fab-add').hidden = m !== 'ver' || S().tab !== 'almacen';
    renderModeSeg();
    renderBar();
    App.renderProducts();
  }

  function refreshUI() {
    prune();
    renderModeSeg();
    renderBar();
    if (S().tab === 'almacen') App.renderProducts();
  }

  /* ---- Ventana del carrito ---- */
  async function knownParties() {
    try {
      const mv = await DB.getAll('movements');
      const seen = new Map();
      for (const m of mv) if (m.party) seen.set(m.party, Math.max(seen.get(m.party) || 0, m.createdAt));
      return [...seen.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]).slice(0, 60);
    } catch (_) { return []; }
  }

  async function open(t) {
    t = t || mode;
    if (!LABEL[t] || t === 'ver') return;
    const L = LABEL[t];
    const parties = await knownParties();
    const c = () => carts[t];
    const body = () => {
      const items = Object.entries(c().items).map(([id, n]) => ({ p: productOf(id), n })).filter((x) => x.p);
      items.sort((a, b) => Inventory.collator.compare(a.p.name, b.p.name));
      return items.length ? items.map(({ p, n }) => {
        const unk = p.quantity === null || p.quantity === undefined;
        const over = t !== 'entrada' && (unk || (!S().settings.allowOversell && n > availFor(t, p)));
        return `<div class="ci" data-pid="${p.id}">
          <div class="ci-main"><b>${esc(p.name)}</b><div class="muted small-text">${esc([p.color, p.presentation].filter(Boolean).join(' · '))}${p.quantity !== null ? ` · Hay ${esc(Inventory.qtyText(p.quantity, p.unit))}` : ''}</div>${over ? `<div class="field-error">${unk ? 'Existencia sin confirmar' : 'Supera la existencia'}: se registrará como discrepancia</div>` : ''}</div>
          <div class="cart-step"><button type="button" class="btn secondary small" data-ci="dec" aria-label="Quitar uno">−</button>
            <input class="cq" inputmode="decimal" value="${esc(fmt(n))}" aria-label="Cantidad">
            <button type="button" class="btn secondary small" data-ci="inc" aria-label="Añadir uno">+</button>
            <button type="button" class="btn danger-ghost small" data-ci="rm" aria-label="Quitar del carrito">✕</button></div>
          ${(t === 'salida' || t === 'apartar') ? `<div class="ci-price"><label>Precio c/u <input class="cp" inputmode="decimal" placeholder="${listPrice(p) === null || listPrice(p) === undefined ? 'Sin precio' : esc(fmt(listPrice(p)))}" value="${c().prices[p.id] !== undefined ? esc(fmt(c().prices[p.id])) : ''}" aria-label="Precio de ${esc(p.name)}"></label>
            <span class="ci-sub">${effPrice(t, p) === null ? '—' : esc(money(n * effPrice(t, p)))}</span></div>` : ''}</div>`;
      }).join('') : '<div class="empty">El carrito está vacío.</div>';
    };
    const html = `<div class="stack">
      <div id="ci-list">${body()}</div>
      <div id="ci-total" class="muted small-text"></div>
      ${t === 'baja' ? `<label class="field"><span>Motivo *</span><select id="ci-reason"><option value="">Elige el motivo…</option>${reasonList().map((x) => `<option value="${esc(x)}" ${c().reason === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></label>
      <label class="field"><span>Fecha del movimiento</span><input id="ci-date" type="date" max="${todayStr()}" value="${esc(c().date || todayStr())}"></label>
      <p class="muted small-text">Una baja descuenta existencias pero <b>no es una venta</b> ni genera ingresos. Para corregir tras contar usa «Ajustar existencia».</p>` : ''}
      <label class="field"><span>${esc(L.party)}</span><input id="ci-party" maxlength="80" list="dl-parties" autocomplete="off" placeholder="${esc(L.ph)}" value="${esc(c().party)}"></label>
      <datalist id="dl-parties">${parties.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <label class="field"><span>Nota (opcional)</span><input id="ci-note" maxlength="300" autocomplete="off" value="${esc(c().note)}"></label>
      <div class="field-error" id="ci-err" role="alert"></div></div>`;

    let confirmed = null; let savedHeld = null;
    await UI.modal({
      title: t === 'apartar' && c().heldId ? `${heldOf(c().heldId) && heldOf(c().heldId).reopened ? 'Corrigiendo factura' : 'Editando pedido apartado'}${heldOf(c().heldId) ? ' n.º ' + heldOf(c().heldId).num : ''}` : L.cart, html, cls: 'sheet',
      actions: [{ id: 'cancel', label: 'Seguir añadiendo', kind: 'ghost' }, { id: 'clear', label: 'Vaciar', kind: 'danger-ghost' }, { id: 'ok', label: L.ok, kind: 'primary' }],
      onOpen(d) {
        const q = (s) => d.body.querySelector(s);
        const redraw = () => {
          q('#ci-list').innerHTML = body();
          const ot = (t === 'salida' || t === 'apartar') ? orderTotal(t) : null;
          q('#ci-total').innerHTML = `${count(t)} producto${count(t) === 1 ? '' : 's'} · ${fmt(total(t))} unidades` + (ot ? `<div class="ci-grand">Total: <b>${esc(money(ot.sum))}</b>${ot.missing ? ` <span class="muted small-text">(${ot.missing} sin precio, no incluido${ot.missing === 1 ? '' : 's'})</span>` : ''}</div>` : '');
          d.foot.querySelector('[data-act=ok]').disabled = !count(t);
          d.foot.querySelector('[data-act=clear]').disabled = !count(t);
        };
        redraw();
        d.body.addEventListener('click', (e) => {
          const b = e.target.closest('[data-ci]');
          if (!b) return;
          const id = b.closest('.ci').dataset.pid;
          const cur = qty(t, id);
          if (b.dataset.ci === 'inc') setQty(t, id, cur + 1);
          else if (b.dataset.ci === 'dec') setQty(t, id, cur - 1);
          else setQty(t, id, 0);
          redraw();
        });
        d.body.addEventListener('change', (e) => {
          if (e.target.id === 'ci-reason') { c().reason = e.target.value; persist(); return; }
          if (e.target.id === 'ci-date') { c().date = e.target.value; persist(); return; }
          const pin = e.target.closest('.cp');
          if (pin) {
            const id = pin.closest('.ci').dataset.pid;
            const v = pin.value.trim().replace(',', '.');
            if (v === '') delete c().prices[id]; else if (Number.isFinite(Number(v)) && Number(v) >= 0) c().prices[id] = Number(v); else UI.toast('Escribe un precio válido.', 'error');
            persist(); redraw(); return;
          }
          const inp = e.target.closest('.cq');
          if (inp) { const id = inp.closest('.ci').dataset.pid; setQty(t, id, Number(inp.value.replace(',', '.')) || 0); redraw(); }
        });
        d.body.addEventListener('input', (e) => {
          if (e.target.id === 'ci-party') { c().party = e.target.value; persist(); }
          if (e.target.id === 'ci-note') { c().note = e.target.value; persist(); }
          if (e.target.id === 'ci-date') { c().date = e.target.value; persist(); }
        });
      },
      async onAction(id, bodyEl) {
        const err = bodyEl.querySelector('#ci-err');
        err.textContent = '';
        if (id === 'clear') {
          if (!(await UI.confirm({ title: 'Vaciar el carrito', message: 'Se quitarán todos los productos del carrito. No se cambia ninguna existencia.', okLabel: 'Vaciar', danger: true }))) return false;
          carts[t] = blankCart(); persist();
          return;
        }
        if (id !== 'ok') return;
        if (t === 'salida' && !c().party.trim()) {
          if (!(await UI.confirm({ title: 'Sin nombre de cliente', message: 'No escribiste a quién se le lleva. ¿Registrar la salida sin cliente?', okLabel: 'Registrar igual' }))) {
            bodyEl.querySelector('#ci-party').focus();
            return false;
          }
        }
        if (t === 'apartar') {
          try {
            const prices = {};
            for (const pid of Object.keys(c().items)) { const pr = effPrice(t, productOf(pid)); if (pr !== null) prices[pid] = pr; }
            const r = await Inventory.saveHeldOrder({ id: c().heldId || undefined, items: c().items, prices, party: c().party, note: c().note, opId: c().opId });
            savedHeld = r.order;
            carts[t] = blankCart(); persist();
            return;
          } catch (e) { err.textContent = DB.friendlyError(e); return false; }
        }
        if (t === 'baja' && !c().reason) { err.textContent = 'Elige el motivo de la baja.'; bodyEl.querySelector('#ci-reason').focus(); return false; }
        try {
          const items = Object.entries(c().items).map(([productId, amount]) => ({ productId, amount, price: effPrice(t, productOf(productId)) }));
          const snapshot = items.map((it) => ({ p: productOf(it.productId), n: it.amount, price: it.price }));
          const call = (allow) => Inventory.registerBatch({ type: t, items, party: c().party, note: c().note, opId: c().opId, reason: c().reason, occurredAt: t === 'baja' ? dayMs(c().date) : null, allowDiscrepancy: allow });
          let out;
          try { out = await call(false); } catch (e) {
            if (!(e && e.code === 'DISCREPANCY' || (e && e.extra && e.extra.discrepancy))) throw e;
            const ok = await UI.confirm({
              title: 'Discrepancia de inventario',
              html: `<p>No se puede descontar con seguridad:</p><ul>${(e.extra.problems || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul><p>Puedes registrar el movimiento como <b>discrepancia para revisión</b>: queda en el historial, pero <b>no cambia la existencia</b> de esos productos (no se inventa ninguna cantidad). Los demás productos sí se descuentan.</p>`,
              okLabel: 'Registrar discrepancia', cancelLabel: 'Volver',
            });
            if (!ok) return false;
            out = await call(true);
          }
          confirmed = { t, party: c().party.trim(), note: c().note.trim(), snapshot, out, currency: S().settings.currency, discrepancies: out.discrepancies || 0, reason: c().reason };
          carts[t] = blankCart(); persist();
        } catch (e) {
          err.textContent = DB.friendlyError(e);
          return false;
        }
      },
    });
    if (savedHeld) await Settings.load();
    await App.refresh();
    refreshUI();
    if (savedHeld) {
      setMode('ver');
      if (savedHeld.reopened) {
        const o = heldOf(savedHeld.id) || savedHeld;
        try { if (!(await invoiceHeld(o))) UI.toast('Cambios guardados. Queda como «Corrección de factura» en Pedidos; fácturala cuando quieras.', 'ok'); } catch (er) { UI.toast(DB.friendlyError(er), 'error'); }
      } else UI.toast(`Pedido apartado guardado: ${Object.keys(savedHeld.items).length} producto${Object.keys(savedHeld.items).length === 1 ? '' : 's'} descontados del almacén. Se factura desde «Pedidos».`, 'ok');
    }
    if (confirmed) await showDone(confirmed);
  }

  /* ---- Pedidos apartados ---- */
  const heldAll = () => (Array.isArray(S().settings.heldOrders) ? S().settings.heldOrders : []);
  const heldActive = () => heldAll().filter((o) => o.status === 'apartado');
  const heldOf = (id) => heldAll().find((o) => o.id === id);
  function heldPrice(o, p) {
    const v = o.prices && o.prices[p.id];
    if (v !== undefined && v !== null) return v;
    const lp = listPrice(p);
    return lp === undefined ? null : lp;
  }
  function heldSnapshot(o) {
    return Object.entries(o.items || {}).map(([pid, n]) => ({ p: productOf(pid), n, price: null })).filter((x) => x.p).map((x) => Object.assign(x, { price: heldPrice(o, x.p) }));
  }
  const heldTotal = (o) => Inventory.round2(heldSnapshot(o).reduce((a, x) => a + (x.price === null ? 0 : x.n * x.price), 0));

  async function openHeld() {
    let showClosed = false;
    const html = () => {
      const list = heldAll().filter((o) => (showClosed ? o.status !== 'apartado' : o.status === 'apartado')).sort((a, b) => b.updatedAt - a.updatedAt);
      return `<p class="muted small-text">Los productos de un pedido apartado <b>ya salieron del almacén</b>, pero el pedido todavía no se factura. Puedes seguir editándolo (sumar o restar); al facturar se genera el recibo.</p>
        <div class="seg" style="margin-bottom:8px"><button type="button" data-hv="open" aria-pressed="${!showClosed}">Apartados (${heldActive().length})</button><button type="button" data-hv="closed" aria-pressed="${showClosed}">Facturados / cancelados</button></div>
        ${list.length ? list.map((o) => {
    const snap = heldSnapshot(o);
    const units = Object.values(o.items || {}).reduce((a, b) => a + b, 0);
    const tot = heldTotal(o);
    return `<div class="card" data-oid="${o.id}" style="margin-bottom:8px"><b>${o.reopened && o.status === 'apartado' ? 'Corrección de factura' : 'Pedido'} n.º ${o.num}${o.party ? ` — ${esc(o.party)}` : ''}</b>
      <div class="muted small-text">${snap.length} producto${snap.length === 1 ? '' : 's'} · ${esc(fmt(units))} unidades${tot ? ` · ${esc(money(tot))}` : ''} · ${o.status === 'apartado' ? (o.dispatchedAt ? 'DESPACHADO · sin facturar' : (o.dispatched && Object.keys(o.dispatched).length ? `Despachando (${Object.keys(o.dispatched).length}/${snap.length})` : 'Apartado')) : o.status === 'facturado' ? 'Facturado' : 'Cancelado'}</div>
      <div class="muted small-text">${snap.slice(0, 4).map((x) => esc(`${fmt(x.n)} × ${nameOf(x.p)}`)).join('<br>')}${snap.length > 4 ? `<br>… y ${snap.length - 4} más` : ''}</div>
      ${o.status === 'apartado' ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px"><button type="button" class="btn small" data-hv="dispatch">${o.dispatchedAt ? 'Ver despacho' : (o.dispatched && Object.keys(o.dispatched).length ? 'Seguir despachando' : 'Empezar a despachar')}</button><button type="button" class="btn small secondary" data-hv="edit">Editar</button><button type="button" class="btn small secondary" data-hv="invoice">Facturar</button><button type="button" class="btn small danger-ghost" data-hv="cancel">Cancelar pedido</button></div>` : ''}</div>`;
  }).join('') : `<div class="empty"><p>${showClosed ? 'Aún no hay pedidos cerrados.' : 'No hay pedidos apartados. Usa el modo «Apartar» para crear uno.'}</p></div>`}`;
    };
    const d = UI.dialog({ title: 'Pedidos apartados', cls: 'sheet', html: html() });
    d.setFoot('<button type="button" class="btn secondary" data-hv="close">Cerrar</button>');
    const redraw = () => { d.body.innerHTML = html(); };
    const handler = async (e) => {
      const b = e.target.closest('[data-hv]');
      if (!b) return;
      const act = b.dataset.hv;
      if (act === 'close') { d.close(); return; }
      if (act === 'open' || act === 'closed') { showClosed = act === 'closed'; redraw(); return; }
      const oid = b.closest('[data-oid]').dataset.oid;
      const o = heldOf(oid);
      if (!o) return;
      try {
        if (act === 'dispatch') {
          await openDispatch(o.id); redraw();
        } else if (act === 'edit') {
          if (!(await editHeld(o))) return;
          await d.close(); setMode('apartar'); await open('apartar');
        } else if (act === 'invoice') {
          if (!(await invoiceHeld(o))) return;
          redraw();
        } else if (act === 'cancel') {
          if (!(await UI.confirm({ title: o.reopened ? 'Anular la factura' : 'Cancelar el pedido apartado', message: o.reopened ? 'Este pedido venía de una factura. Si lo cancelas, TODOS sus productos vuelven al almacén y la factura queda anulada (queda en el historial). Esto no se puede deshacer.' : 'Los productos del pedido vuelven al almacén (queda en el historial). Esto no se puede deshacer.', okLabel: o.reopened ? 'Anular factura' : 'Cancelar pedido', cancelLabel: 'Volver', danger: true }))) return;
          await Inventory.cancelHeldOrder(o.id);
          await Settings.load(); await App.refresh(); refreshUI();
          redraw();
          UI.toast('Pedido cancelado: los productos volvieron al almacén.', 'ok');
        }
      } catch (er) { UI.toast(DB.friendlyError(er), 'error'); }
    };
    d.body.addEventListener('click', handler);
    d.foot.addEventListener('click', handler);
  }

  /* ---- Despacho: lista de lo que pidió el cliente, con casilla para ir marcando lo entregado.
     Desde aquí mismo se puede cambiar la cantidad, editar un producto, añadir otro al pedido o crear uno nuevo. ---- */
  async function openDispatch(oid) {
    const byId = S().catById;
    const groupName = (p) => { const sc = p.subcategoryId && byId.get(p.subcategoryId); const c = p.categoryId && byId.get(p.categoryId); return (sc && sc.name) || (c && c.name) || 'Sin categoría'; };
    const build = () => {
      const o = heldOf(oid); if (!o) return null;
      const rows = Object.entries(o.items || {}).map(([pid, n]) => ({ p: productOf(pid), n })).filter((x) => x.p)
        .sort((a, b) => Inventory.collator.compare(groupName(a.p), groupName(b.p)) || Inventory.collator.compare(a.p.name, b.p.name));
      return { o, rows };
    };
    const first = build(); if (!first) return;
    const d = UI.dialog({ title: `Despachar pedido n.º ${first.o.num}${first.o.party ? ' — ' + first.o.party : ''}`, cls: 'sheet', html: '' });
    const reload = async () => { await Settings.load(); await App.refresh(); };
    /* Cambia el pedido (cantidades o productos) con la misma lógica de «Editar pedido»: ajusta lo apartado en el almacén. */
    const changeOrder = async (mutate) => {
      const o = heldOf(oid); if (!o) return false;
      const items = Object.assign({}, o.items || {});
      mutate(items);
      try {
        await Inventory.saveHeldOrder({ id: oid, party: o.party, note: o.note, items, prices: o.prices || {} });
        await reload(); draw(); return true;
      } catch (er) { UI.toast(DB.friendlyError(er), 'error'); return false; }
    };
    const draw = () => {
      const b = build(); if (!b) { d.close(); return; }
      const { o, rows } = b;
      const done = !!o.dispatchedAt;
      const dsp = o.dispatched || {};
      let last = null;
      const body = rows.map((x) => {
        const g = groupName(x.p); const head = g !== last ? `<div class="dsp-group">${esc(g)}</div>` : ''; last = g;
        const on = !!dsp[x.p.id];
        return `${head}<div class="dsp-row ${on ? 'on' : ''}"><label class="dsp-chk"><input type="checkbox" data-dp="${x.p.id}" ${on ? 'checked' : ''} ${done ? 'disabled' : ''}><span class="dsp-name">${esc(nameOf(x.p))}</span></label>
          <div class="dsp-ctl">${done ? '' : `<button type="button" class="dsp-b" data-dq="-" data-pid="${x.p.id}" aria-label="Quitar uno">−</button>`}<button type="button" class="dsp-qty" ${done ? 'disabled' : `data-dqe="${x.p.id}"`} aria-label="Cambiar cantidad">${esc(fmt(x.n))}<small>${esc(Inventory.unitText(x.p.unit, x.n))}</small></button>${done ? '' : `<button type="button" class="dsp-b" data-dq="+" data-pid="${x.p.id}" aria-label="Añadir uno">+</button>`}</div>
          ${done ? '' : `<button type="button" class="dsp-ed" data-de="${x.p.id}" aria-label="Editar producto" title="Editar producto">✎</button>`}</div>`;
      }).join('');
      const nDone = rows.filter((x) => dsp[x.p.id]).length;
      const uDone = rows.filter((x) => dsp[x.p.id]).reduce((a, x) => a + x.n, 0);
      const uAll = rows.reduce((a, x) => a + x.n, 0);
      d.body.innerHTML = `${done ? '<div class="notice info"><span><b>Despachado, sin facturar.</b> Cuando quieras, factúralo desde «Pedidos».</span></div>' : '<button type="button" class="btn secondary small" data-dv="add" style="margin-bottom:6px">＋ Añadir producto al pedido</button>'}${body}
        <div class="dsp-total"><b>Despachados: ${nDone} de ${rows.length} productos</b><br><span class="muted">Unidades: ${esc(fmt(uDone))} de ${esc(fmt(uAll))}${nDone < rows.length ? ` · faltan ${rows.length - nDone}` : ' · ¡todo listo!'}</span></div>`;
      d.setFoot(done
        ? '<button type="button" class="btn secondary" data-dv="undo">Quitar «despachado»</button><button type="button" class="btn" data-dv="close">Cerrar</button>'
        : '<button type="button" class="btn secondary" data-dv="close">Cerrar</button><button type="button" class="btn" data-dv="done">Despachar</button>');
    };
    /* Elegir un producto para añadirlo al pedido (o crear uno nuevo y añadirlo). */
    const addProduct = () => {
      const pk = UI.dialog({ title: 'Añadir al pedido', cls: 'full', html: `<div class="stack"><input type="search" id="dp-q" placeholder="Buscar producto" autocomplete="off" aria-label="Buscar producto"><button type="button" class="btn secondary small" data-pk="new">＋ Crear producto nuevo</button><div class="pick-list" id="dp-list"></div></div>` });
      const q = pk.body.querySelector('#dp-q'); const listEl = pk.body.querySelector('#dp-list');
      const paint = () => {
        const t = Inventory.norm(q.value);
        const ps = S().products.filter((p) => !p.archived && (!t || Inventory.norm(`${p.name} ${p.color || ''} ${p.brand || ''}`).includes(t))).sort((a, b) => Inventory.collator.compare(a.name, b.name)).slice(0, 60);
        listEl.innerHTML = ps.map((p) => `<button type="button" class="pick-row" data-add="${p.id}" style="display:flex;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:10px;border:1px solid var(--border,#e2e8f0);border-radius:10px;margin-bottom:6px;background:transparent;color:inherit"><b>${esc(nameOf(p))}</b><span class="muted">${typeof p.quantity === 'number' ? esc(fmt(p.quantity)) : '—'}</span></button>`).join('') || '<p class="muted">No hay productos con ese nombre.</p>';
      };
      paint(); q.addEventListener('input', paint);
      pk.body.addEventListener('click', async (e) => {
        const a = e.target.closest('[data-add]');
        if (a) { const pid = a.dataset.add; pk.close(); await changeOrder((it) => { it[pid] = Inventory.round6((Number(it[pid]) || 0) + 1); }); return; }
        if (e.target.closest('[data-pk=new]')) {
          const before = new Set(S().products.map((p) => p.id));
          pk.close();
          App.openForm(null, async () => {
            const np = S().products.find((p) => !before.has(p.id));
            if (np) await changeOrder((it) => { it[np.id] = 1; });
          });
        }
      });
    };
    draw();
    const onChange = async (e) => {
      const cb = e.target.closest('[data-dp]'); if (!cb) return;
      const o = heldOf(oid); if (!o) return;
      const dsp = Object.assign({}, o.dispatched || {});
      if (cb.checked) dsp[cb.dataset.dp] = true; else delete dsp[cb.dataset.dp];
      try { await Inventory.setHeldDispatch(oid, { dispatched: dsp }); await Settings.load(); } catch (er) { UI.toast(DB.friendlyError(er), 'error'); }
      draw();
    };
    const onBodyClick = async (e) => {
      const dq = e.target.closest('[data-dq]');
      if (dq) {
        const pid = dq.dataset.pid; const delta = dq.dataset.dq === '+' ? 1 : -1;
        const cur = Number((heldOf(oid).items || {})[pid]) || 0;
        if (delta < 0 && cur <= 1) {
          const p = productOf(pid);
          if (!(await UI.confirm({ title: 'Quitar del pedido', message: `¿Quitar «${p ? nameOf(p) : 'este producto'}» del pedido? Vuelve al almacén.`, okLabel: 'Quitar', danger: true }))) return;
          await changeOrder((it) => { delete it[pid]; }); return;
        }
        await changeOrder((it) => { it[pid] = Inventory.round6(cur + delta); }); return;
      }
      const qe = e.target.closest('[data-dqe]');
      if (qe) {
        const pid = qe.dataset.dqe; const cur = Number((heldOf(oid).items || {})[pid]) || 0; const p = productOf(pid);
        const v = await UI.prompt({ title: 'Cantidad pedida', label: p ? nameOf(p) : 'Cantidad', value: String(cur), okLabel: 'Guardar', maxlength: 12, inputmode: 'decimal',
          submit: async (x) => {
            const n = Inventory.parseDecimal(x);
            if (n.empty || n.invalid || n.value <= 0) throw new Error('Escribe una cantidad mayor que 0.');
            const o = heldOf(oid); const items = Object.assign({}, o.items); items[pid] = Inventory.round6(n.value);
            await Inventory.saveHeldOrder({ id: oid, party: o.party, note: o.note, items, prices: o.prices || {} });
          } });
        if (v !== null) { await reload(); draw(); }
        return;
      }
      const ed = e.target.closest('[data-de]');
      if (ed) { const p = productOf(ed.dataset.de); if (p) App.openForm(p, async () => { await reload(); draw(); }); return; }
      if (e.target.closest('[data-dv=add]')) addProduct();
    };
    const onClick = async (e) => {
      const b = e.target.closest('[data-dv]'); if (!b) return;
      const act = b.dataset.dv;
      if (act === 'close') { d.close(); return; }
      try {
        if (act === 'undo') { await Inventory.setHeldDispatch(oid, { done: false }); await Settings.load(); draw(); return; }
        if (act === 'done') {
          const { o, rows } = build();
          const missing = rows.filter((x) => !(o.dispatched || {})[x.p.id]).length;
          if (missing && !(await UI.confirm({ title: 'Despachar el pedido', message: `Todavía tienes ${missing} producto${missing === 1 ? '' : 's'} sin marcar. ¿Despachar el pedido de todas formas?`, okLabel: 'Despachar', cancelLabel: 'Volver' }))) return;
          await Inventory.setHeldDispatch(oid, { done: true }); await Settings.load();
          UI.toast('Pedido despachado. Queda en «Pedidos» como despachado, sin facturar.', 'ok');
          d.close();
        }
      } catch (er) { UI.toast(DB.friendlyError(er), 'error'); }
    };
    d.body.addEventListener('change', onChange);
    d.body.addEventListener('click', onBodyClick);
    d.foot.addEventListener('click', onClick);
    await d.promise;
  }

  /* Carga un pedido apartado en el carrito de «Apartar» para editarlo. Devuelve false si el usuario se arrepiente. */
  async function editHeld(o) {
    if (count('apartar') && carts.apartar.heldId !== o.id && !(await UI.confirm({ title: 'Reemplazar el pedido en curso', message: 'Hay un pedido apartado sin guardar. Si editas este, se descartará lo que tenías sin guardar.', okLabel: 'Editar este' }))) return false;
    carts.apartar = Object.assign(blankCart(), { items: Object.assign({}, o.items), prices: Object.assign({}, o.prices || {}), party: o.party || '', note: o.note || '', heldId: o.id });
    persist();
    return true;
  }

  /* Factura un pedido apartado (también sirve para facturar de nuevo una corrección). */
  async function invoiceHeld(o) {
    const snap = heldSnapshot(o); const tot = heldTotal(o);
    const fix = !!o.reopened;
    if (!(await UI.confirm({ title: fix ? 'Facturar la corrección' : 'Facturar el pedido', message: `Pedido n.º ${o.num}${o.party ? ' de ' + o.party : ''}: ${snap.length} producto${snap.length === 1 ? '' : 's'}${tot ? `, total ${money(tot)}` : ''}. Ya está descontado del almacén; al facturar se genera el recibo${fix ? ' corregido' : ''} y ya no se podrá editar (si hace falta, se puede volver a corregir desde «Facturas»).`, okLabel: 'Facturar' }))) return false;
    const fp = {}; for (const x of snap) if (x.price !== null) fp[x.p.id] = x.price;
    await Inventory.invoiceHeldOrder(o.id, fp);
    await Settings.load(); await App.refresh(); refreshUI();
    await showDone({ t: 'salida', party: o.party || '', note: o.note || '', snapshot: snap, out: {}, currency: S().settings.currency, discrepancies: 0, reason: '', at: Date.now() });
    return true;
  }

  /* ---- Historial de facturas ---- */
  const dayLabel = (ts) => new Date(ts).toLocaleDateString('es', { day: '2-digit', month: '2-digit', year: 'numeric' });
  async function loadInvoices() {
    const mv = await DB.getAll('movements');
    const held = heldAll();
    const heldIds = new Set(held.map((o) => o.id));
    const out = [];
    for (const o of held) {
      if (o.status !== 'facturado') continue;
      const snapshot = Object.entries(o.items || {}).map(([pid, n]) => ({ p: productOf(pid), n, price: o.prices && o.prices[pid] !== undefined ? o.prices[pid] : null })).filter((x) => x.p);
      out.push({ id: o.id, num: o.num, party: o.party || '', note: o.note || '', at: o.invoicedAt || o.updatedAt, corrected: o.reopened || 0, snapshot });
    }
    const groups = new Map();
    for (const m of mv) {
      if (m.type !== 'salida' || !m.orderId || m.held || m.heldId || heldIds.has(m.orderId)) continue;
      if (!groups.has(m.orderId)) groups.set(m.orderId, []);
      groups.get(m.orderId).push(m);
    }
    for (const [oid, list] of groups) {
      const per = new Map();
      for (const m of list) {
        const cur = per.get(m.productId) || { n: 0, price: null, m, disc: false };
        cur.n = Inventory.round6(cur.n + m.quantity);
        if (typeof m.price === 'number') cur.price = m.price;
        if (m.discrepancy) cur.disc = true;
        per.set(m.productId, cur);
      }
      const snapshot = [...per.entries()].map(([pid, x]) => ({
        p: productOf(pid) || { id: pid, name: x.m.productName, color: '', brand: x.m.brand || '', unit: x.m.unit || '', categoryId: null, subcategoryId: null },
        n: x.n, price: x.price, disc: x.disc,
      }));
      const first = list.slice().sort((a, b) => a.createdAt - b.createdAt)[0];
      const note = String(first.note || '');
      out.push({ id: oid, num: null, party: first.party || '', note: /^Pedido (facturado|apartado)/.test(note) ? '' : note, at: first.createdAt, corrected: 0, snapshot });
    }
    return out.sort((a, b) => b.at - a.at);
  }
  const invUnits = (iv) => iv.snapshot.reduce((a, x) => a + x.n, 0);
  const invTotal = (iv) => Inventory.round2(iv.snapshot.reduce((a, x) => a + (x.price === null || x.price === undefined ? 0 : x.n * x.price), 0));
  const invHasPrice = (iv) => iv.snapshot.some((x) => x.price !== null && x.price !== undefined);

  async function openInvoices() {
    let all = await loadInvoices();
    let q = ''; let shown = 40;
    const filtered = () => {
      const tokens = Inventory.norm(q).split(/\s+/).filter(Boolean);
      if (!tokens.length) return all;
      return all.filter((iv) => {
        const hay = Inventory.norm(`${iv.party} ${iv.note} ${dayLabel(iv.at)} ${dateText(iv.at)} ${iv.snapshot.map((x) => nameOf(x.p)).join(' ')}`);
        return tokens.every((t) => hay.includes(t));
      });
    };
    const listHtml = () => {
      const list = filtered();
      if (!all.length) return '<div class="empty"><p>Aún no hay facturas. Cada salida que confirmes con cliente aparecerá aquí.</p></div>';
      if (!list.length) return '<div class="empty"><p>No hay facturas que coincidan con la búsqueda.</p></div>';
      return `<div class="muted small-text" style="margin-bottom:6px">${list.length} factura${list.length === 1 ? '' : 's'}</div>` + list.slice(0, shown).map((iv) => `<div class="card" data-inv="${esc(iv.id)}" style="margin-bottom:8px;cursor:pointer" role="button" tabindex="0">
        <b>${esc(iv.party || 'Sin cliente')}</b>${iv.corrected ? ' <span class="badge arch">Corregida</span>' : ''}
        <div class="muted small-text">${esc(dateText(iv.at))} · ${iv.snapshot.length} producto${iv.snapshot.length === 1 ? '' : 's'} · ${esc(fmt(invUnits(iv)))} unidades${invHasPrice(iv) ? ` · <b>${esc(money(invTotal(iv)))}</b>` : ''}</div>
        <div class="muted small-text">${iv.snapshot.slice(0, 3).map((x) => esc(`${fmt(x.n)} × ${nameOf(x.p)}`)).join('<br>')}${iv.snapshot.length > 3 ? `<br>… y ${iv.snapshot.length - 3} más` : ''}</div></div>`).join('')
        + (list.length > shown ? '<button type="button" class="btn secondary" data-iv="more">Mostrar más</button>' : '');
    };
    const d = UI.dialog({ title: 'Facturas', cls: 'full', html: `<div class="stack"><input type="search" id="iv-q" placeholder="Buscar por cliente, producto o fecha" autocomplete="off" aria-label="Buscar facturas"><div id="iv-list">${listHtml()}</div></div>` });
    d.setFoot('<button type="button" class="btn secondary" data-iv="close">Cerrar</button>');
    const redraw = () => { d.body.querySelector('#iv-list').innerHTML = listHtml(); };
    d.body.querySelector('#iv-q').addEventListener('input', (e) => { q = e.target.value; shown = 40; redraw(); });
    const detail = async (iv) => {
      const wp = invHasPrice(iv);
      const html = `<div class="stack">
        <div class="notice info"><b>${esc(iv.party || 'Sin cliente')}</b> · ${esc(dateText(iv.at))}${iv.corrected ? ` · corregida ${iv.corrected} vez${iv.corrected === 1 ? '' : 'es'}` : ''}</div>
        ${iv.snapshot.map((x) => `<div class="ci-line"><b>${esc(nameOf(x.p))}</b><div class="muted small-text">${esc(fmt(x.n))} ${esc(Inventory.unitText(x.p.unit, x.n))}${x.price !== null && x.price !== undefined ? ` × ${esc(fmt(x.price))} = ${esc(money(x.n * x.price))}` : ' · sin precio'}${x.disc ? ' · sin descontar (discrepancia)' : ''}</div></div>`).join('')}
        <div class="ci-grand">${esc(fmt(invUnits(iv)))} unidades${wp ? ` · Total <b>${esc(money(invTotal(iv)))}</b>` : ''}</div>
        ${iv.note ? `<div class="muted small-text">Nota: ${esc(iv.note)}</div>` : ''}
        <p class="muted small-text"><b>Corregir pedido</b>: la factura vuelve a «pedido apartado» (sus productos siguen reservados, no se cuentan dos veces). Cambias lo que haga falta y la facturas otra vez; el recibo nuevo reemplaza al anterior.</p></div>`;
      return UI.modal({
        title: 'Factura', html, cls: 'sheet',
        actions: [{ id: 'cancel', label: 'Cerrar', kind: 'ghost' }, { id: 'receipt', label: 'Ver recibo', kind: 'secondary' }, { id: 'fix', label: 'Corregir pedido', kind: 'primary' }],
        async onAction(id) {
          if (id === 'receipt') {
            await showDone({ t: 'salida', party: iv.party, note: iv.note, snapshot: iv.snapshot, out: {}, currency: S().settings.currency, discrepancies: 0, reason: '', at: iv.at, reprint: true });
            return false;
          }
          if (id !== 'fix') return;
          if (!(await UI.confirm({ title: 'Corregir este pedido', message: 'La factura se abrirá como pedido apartado para que le agregues o quites productos. Las existencias no cambian hasta que modifiques cantidades. ¿Continuar?', okLabel: 'Corregir' }))) return false;
          try {
            const r = await Inventory.reopenInvoice(iv.id);
            await Settings.load(); await App.refresh(); refreshUI();
            if (!(await editHeld(heldOf(r.order.id) || r.order))) return false;
            if (r.skipped) UI.toast(`${r.skipped} producto${r.skipped === 1 ? '' : 's'} con discrepancia no se incluye${r.skipped === 1 ? '' : 'n'} porque nunca descontaron existencias.`);
            fixId = r.order.id;
          } catch (er) { UI.toast(DB.friendlyError(er), 'error'); return false; }
        },
      });
    };
    let fixId = null;
    const handler = async (e) => {
      const b = e.target.closest('[data-iv]');
      if (b) { if (b.dataset.iv === 'close') d.close(); else if (b.dataset.iv === 'more') { shown += 40; redraw(); } return; }
      const card = e.target.closest('[data-inv]');
      if (!card) return;
      const iv = all.find((x) => x.id === card.dataset.inv);
      if (!iv) return;
      await detail(iv);
      if (fixId) { await d.close(); setMode('apartar'); await open('apartar'); }
    };
    d.body.addEventListener('click', handler);
    d.foot.addEventListener('click', handler);
    d.body.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-inv]')) { e.preventDefault(); handler(e); } });
  }

  function reasonList() { return [...Inventory.BAJA_REASONS, ...((S().settings.customReasons) || [])]; }
  const todayStr = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  const dayMs = (v) => { if (!v) return null; const [y, m, d] = v.split('-').map(Number); const ts = new Date(y, m - 1, d, 12, 0, 0).getTime(); return Number.isFinite(ts) ? ts : null; };

  const hasPrices = (r) => r.t === 'salida' && r.snapshot.some((x) => x.price !== null && x.price !== undefined);
  const lineTotal = (x) => (x.price === null || x.price === undefined ? null : Inventory.round2(x.n * x.price));
  const noPrice = (r) => r.snapshot.filter((x) => x.price === null || x.price === undefined).length;
  const noPriceNote = (n) => `${n} producto${n === 1 ? '' : 's'} sin precio: no ${n === 1 ? 'está incluido' : 'están incluidos'} en el total`;
  const grand = (r) => Inventory.round2(r.snapshot.reduce((a, x) => a + (lineTotal(x) || 0), 0));
  /* Fiado: líneas (por posición) que el cliente no paga ahora. Solo afecta al recibo; no se guarda. */
  const isUnpaid = (o, i) => !!(o.unpaid && o.unpaid.includes(i));
  function paySplit(r, o) {
    let pend = 0; let n = 0;
    r.snapshot.forEach((x, i) => { const lt = lineTotal(x); if (lt !== null && isUnpaid(o, i)) { pend += lt; n++; } });
    pend = Inventory.round2(pend);
    return { any: n > 0, pending: pend, paid: Inventory.round2(grand(r) - pend) };
  }
  const nameOf = (p) => `${p.name}${p.color && !Inventory.norm(p.name).includes(Inventory.norm(p.color)) ? ` (${p.color})` : ''}`;
  const dateText = (ts) => new Date(ts || Date.now()).toLocaleDateString('es', { dateStyle: 'long' });

  /* Cuántas unidades salen de cada categoría y, dentro de ella, de cada subcategoría
     (p. ej. «Tintes capilares: 40 tubos» y debajo «Stereo: 17 tubos»). */
  function groupTotals(r) {
    const byId = S().catById;
    const unitsText = (m) => [...m.entries()].map(([u, n]) => `${fmt(n)} ${Inventory.unitText(u, n)}`).join(' + ');
    const add = (m, u, n) => m.set(u, Inventory.round6((m.get(u) || 0) + n));
    const tops = new Map();
    for (const x of r.snapshot) {
      const top = x.p.categoryId && byId.get(x.p.categoryId);
      const sub = x.p.subcategoryId && byId.get(x.p.subcategoryId);
      const tn = top ? top.name : (sub ? sub.name : 'Sin categoría');
      const u = (x.p.unit || 'unidades').trim() || 'unidades';
      const t = tops.get(tn) || { name: tn, units: new Map(), subs: new Map(), order: top ? (top.order || 0) : 9999 };
      add(t.units, u, x.n);
      if (sub && top) { const sg = t.subs.get(sub.name) || { name: sub.name, units: new Map(), order: sub.order || 0 }; add(sg.units, u, x.n); t.subs.set(sub.name, sg); }
      tops.set(tn, t);
    }
    return [...tops.values()].sort((a, b) => a.order - b.order).map((t) => {
      const rest = new Map(t.units);
      for (const sg of t.subs.values()) for (const [u, n] of sg.units) rest.set(u, Inventory.round6((rest.get(u) || 0) - n));
      for (const [u, n] of [...rest]) if (n <= 0) rest.delete(u);
      return {
        name: t.name, text: unitsText(t.units), rest: rest.size ? unitsText(rest) : '',
        subs: [...t.subs.values()].sort((a, b) => a.order - b.order).map((sg) => ({ name: sg.name, text: unitsText(sg.units) })),
      };
    });
  }

  /* Filas de totales según lo elegido: categorías con sus subcategorías debajo, solo categorías,
     o solo subcategorías (lista plana: útil si solo interesa saber cuántos Stereo, cuántos Oggy…). */
  function totalsRows(r, o) {
    const tree = groupTotals(r);
    if (o.cats) {
      const rows = [];
      for (const g of tree) { rows.push({ name: g.name, text: g.text, ind: 0, bold: true }); if (o.subs) for (const sg of g.subs) rows.push({ name: sg.name, text: sg.text, ind: 1, bold: false }); }
      return { title: 'TOTAL POR CATEGORÍA', rows };
    }
    if (!o.subs) return { title: '', rows: [] };
    const rows = [];
    for (const g of tree) {
      if (g.subs.length) {
        for (const sg of g.subs) rows.push({ name: sg.name, text: sg.text, ind: 0, bold: true });
        if (g.rest) rows.push({ name: g.name, text: g.rest, ind: 0, bold: true });
      } else rows.push({ name: g.name, text: g.text, ind: 0, bold: true });
    }
    return { title: 'TOTAL POR SUBCATEGORÍA', rows };
  }

  /* Opciones del recibo (se recuerdan): compacto/completo, precios, totales por categoría y por subcategoría, total de unidades, fecha. */
  const RDEF = { compact: false, prices: true, cats: true, subs: true, units: true, date: true, color: true, split: false };
  const rprefs = () => Object.assign({}, RDEF, S().settings.receiptPrefs && typeof S().settings.receiptPrefs === 'object' ? S().settings.receiptPrefs : {});
  const ropts = (r, o) => { const x = Object.assign({}, rprefs(), o && typeof o === 'object' ? o : (typeof o === 'boolean' ? { prices: o } : {})); x.prices = x.prices !== false && hasPrices(r); return x; };
  const itemName = (p, o) => (o.color ? nameOf(p) : p.name);

  /* Texto: completo = cada producto en 2 líneas cortas; compacto = una línea por producto.
     bold: pone los nombres entre asteriscos (WhatsApp los muestra en negrita). */
  function summaryText(r, withPrices, bold) {
    const o = ropts(r, withPrices);
    const B = (s) => (bold ? `*${s}*` : s);
    const head = `${r.t === 'salida' ? 'PEDIDO' : 'ENTRADA'}${r.party ? ` — ${r.party}` : ''}`;
    const BAR = '━━━━━━━━━━━━━━';
    const lines = o.compact ? [B(o.date ? `${head} · ${dateText(r.at)}` : head), BAR] : [B(head), ...(o.date ? [bold ? `_${dateText(r.at)}_` : dateText(r.at)] : []), BAR, ''];
    r.snapshot.forEach((x, i) => {
      const lt = lineTotal(x);
      const un = Inventory.unitText(x.p.unit, x.n);
      const fi = o.prices && lt !== null && isUnpaid(o, i) ? ' — PENDIENTE' : '';
      if (o.compact) lines.push(o.prices && lt !== null ? `${fmt(x.n)} × ${B(itemName(x.p, o))} = ${fmt(lt)}${fi}` : `${fmt(x.n)} × ${B(itemName(x.p, o))}${o.prices ? ' (sin precio)' : ''}`);
      else {
        lines.push(B(itemName(x.p, o)));
        lines.push(o.prices && lt !== null ? `   ${fmt(x.n)} × ${fmt(x.price)} = ${fmt(lt)} ${r.currency}${fi}` : `   ${fmt(x.n)} ${un}${o.prices ? ' — sin precio' : ''}`, '');
      }
    });
    const tr = totalsRows(r, o);
    lines.push(BAR);
    if (tr.rows.length) {
      lines.push(o.compact ? (o.cats ? 'Por categoría:' : 'Por subcategoría:') : B(tr.title));
      for (const g of tr.rows) lines.push(`${g.ind ? '   ' : ''}${g.name}: ${g.text}`);
    }
    if (o.units) lines.push(...(o.compact && !tr.rows.length ? [] : ['']), `Total: ${fmt(r.snapshot.reduce((a, x) => a + x.n, 0))} unidades`);
    if (o.prices) lines.push(B(`TOTAL A PAGAR: ${fmt(grand(r))} ${r.currency}`));
    if (o.prices) { const ps = paySplit(r, o); if (ps.any) lines.push(B(`PAGADO: ${fmt(ps.paid)} ${r.currency}`), B(`PENDIENTE: ${fmt(ps.pending)} ${r.currency}`)); }
    if (o.prices && noPrice(r)) lines.push(`(${noPriceNote(noPrice(r))})`);
    if (r.note) lines.push('', r.note);
    return lines.join('\n');
  }

  /* Dibuja en una imagen (PNG) con letra grande y ancho fijo: en WhatsApp se ve completa, sin cortes. */
  function canvasFor(draw, W) {
    W = W || 760; const PAD = Math.round(W * 0.047);
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d');
    const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const wrap = (text, font, maxW) => {
      ctx.font = font;
      const words = String(text).split(/\s+/); const out = []; let cur = '';
      for (const w of words) {
        const t = cur ? `${cur} ${w}` : w;
        if (ctx.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t;
      }
      if (cur) out.push(cur);
      return out;
    };
    const marks = [];
    const H = draw(ctx, { W, PAD, FONT, wrap, dry: true, marks });
    cv.width = W; cv.height = Math.ceil(H); cv._marks = marks.slice();
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, W, cv.height);
    draw(ctx, { W, PAD, FONT, wrap, dry: false, marks: [] });
    return cv;
  }
  const toBlob = (cv) => new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('No se pudo crear la imagen.'))), 'image/png'));

  function receiptCanvas(r, withPrices) {
    const o = ropts(r, withPrices);
    const k = o.compact ? 0.78 : 1;          // factor de tamaño: el recibo compacto es más estrecho y de letra más pequeña
    const f = (n) => Math.round(n * k);
    const cv = canvasFor((ctx, { W, PAD, FONT, wrap, dry, marks }) => {
      let y = PAD * (o.compact ? 0.6 : 1);
      const txt = (s, font, color, x, align) => { if (dry) return; ctx.font = font; ctx.fillStyle = color; ctx.textAlign = align || 'left'; ctx.textBaseline = 'alphabetic'; ctx.fillText(s, x, y); };
      const rule = (light) => { if (!dry) { ctx.strokeStyle = light ? '#e2e8f0' : '#cbd5e1'; ctx.lineWidth = o.compact ? 1 : 2; ctx.beginPath(); ctx.moveTo(PAD, y); ctx.lineTo(W - PAD, y); ctx.stroke(); } };
      const LH = f(40);
      y += f(34); txt(r.t === 'salida' ? 'PEDIDO' : 'ENTRADA', `800 ${f(38)}px ${FONT}`, '#0f766e', PAD);
      if (o.compact && (r.party || o.date)) {
        const l = [r.party, o.date ? dateText(r.at) : ''].filter(Boolean).join(' · ');
        for (const t of wrap(l, `600 ${f(28)}px ${FONT}`, W - 2 * PAD)) { y += f(36); txt(t, `600 ${f(28)}px ${FONT}`, '#334155', PAD); }
        y += f(12);
      } else {
        y += 14;
        if (r.party) for (const l of wrap(r.party, `800 ${f(34)}px ${FONT}`, W - 2 * PAD)) { y += f(42); txt(l, `800 ${f(34)}px ${FONT}`, '#0f172a', PAD); }
        if (o.date) { y += f(36); txt(dateText(r.at), `500 ${f(26)}px ${FONT}`, '#475569', PAD); }
        y += 22;
      }
      rule(); y += o.compact ? 4 : 10;
      const NAME = '#0b1220'; const SOFT = '#475569';
      if (o.compact) {
        /* Compacto: una fila por producto; el nombre en negrita a la izquierda y «cantidad × precio» y total a la derecha. */
        const priceW = o.prices ? f(150) : 0;
        const qx = W - PAD - priceW;
        const qW = f(150);
        for (const [i, x] of r.snapshot.entries()) {
          const lt = lineTotal(x);
          const qtxt = o.prices && lt !== null ? `${fmt(x.n)} × ${fmt(x.price)}` : `${fmt(x.n)}`;
          const lines = wrap(itemName(x.p, o), `800 ${f(31)}px ${FONT}`, (o.prices ? qx - PAD - qW - 2 : W - 2 * PAD - qW));
          const top = y; const LHc = LH - 4;
          lines.forEach((l) => { y += LHc; txt(l, `800 ${f(31)}px ${FONT}`, NAME, PAD); });
          const saved = y; y = top + LHc;
          txt(qtxt, `600 ${f(28)}px ${FONT}`, SOFT, o.prices ? qx + 10 : W - PAD, 'right');
          if (o.prices) txt(lt !== null ? fmt(lt) : '—', `800 ${f(30)}px ${FONT}`, lt !== null && isUnpaid(o, i) ? '#c2410c' : NAME, W - PAD, 'right');
          y = saved + 6; marks.push(y);
        }
        rule(); y += 4;
      } else {
        /* Completo: el nombre grande y en negrita en su propia línea; debajo, «cantidad × precio» a la izquierda y el total a la derecha. */
        for (const [i, x] of r.snapshot.entries()) {
          const lt = lineTotal(x);
          const un_ = lt !== null && isUnpaid(o, i);
          const lines = wrap(itemName(x.p, o), `800 ${f(34)}px ${FONT}`, W - 2 * PAD);
          y += 8;
          lines.forEach((l) => { y += f(42); txt(l, `800 ${f(34)}px ${FONT}`, NAME, PAD); });
          y += f(38);
          if (o.prices && lt !== null) {
            txt(`${fmt(x.n)} × ${fmt(x.price)}`, `600 ${f(28)}px ${FONT}`, SOFT, PAD);
            txt(fmt(lt), `800 ${f(32)}px ${FONT}`, un_ ? '#c2410c' : '#0f766e', W - PAD, 'right');
            if (un_) { ctx.font = `600 ${f(28)}px ${FONT}`; const w0 = dry ? 0 : ctx.measureText(`${fmt(x.n)} × ${fmt(x.price)}`).width; txt('· PENDIENTE', `800 ${f(24)}px ${FONT}`, '#c2410c', PAD + w0 + 14); }
          } else {
            txt(`${fmt(x.n)} ${Inventory.unitText(x.p.unit, x.n)}`, `700 ${f(30)}px ${FONT}`, '#0f766e', PAD);
            if (o.prices) txt('sin precio', `600 ${f(26)}px ${FONT}`, '#b45309', W - PAD, 'right');
          }
          y += 14; rule(true); y += 4; marks.push(y);
        }
      }
      const tr = totalsRows(r, o);
      if (tr.rows.length) {
        y += f(o.compact ? 30 : 44); txt(tr.title, `800 ${f(26)}px ${FONT}`, '#0f766e', PAD);
        const row = (name, text, ind, bold) => {
          const f1 = `${bold ? 800 : 500} ${f(28)}px ${FONT}`; const f2 = `700 ${f(28)}px ${FONT}`;
          const gl = wrap(text, f2, W * 0.45);
          const top = y;
          wrap(name, f1, W - 2 * PAD - W * 0.47 - ind).forEach((l) => { y += f(38); txt(l, f1, bold ? '#0f172a' : '#334155', PAD + ind); });
          const end = y; y = top;
          gl.forEach((l) => { y += f(38); txt(l, f2, bold ? '#0f172a' : '#334155', W - PAD, 'right'); });
          y = Math.max(y, end);
        };
        for (const g of tr.rows) row(g.name, g.text, g.ind ? f(28) : 0, g.bold);
        y += 8; rule();
      }
      if (o.units) { y += f(o.compact ? 34 : 36); txt(`Total: ${fmt(r.snapshot.reduce((a, x) => a + x.n, 0))} unidades`, `600 ${f(28)}px ${FONT}`, '#334155', PAD); }
      if (o.prices) { y += f(o.compact ? 44 : 56); txt('TOTAL A PAGAR', `800 ${f(32)}px ${FONT}`, '#0f172a', PAD); txt(`${fmt(grand(r))} ${r.currency}`, `800 ${f(38)}px ${FONT}`, '#0f766e', W - PAD, 'right'); }
      if (o.prices) { const ps = paySplit(r, o); if (ps.any) {
        y += f(o.compact ? 38 : 46); txt('PAGADO', `800 ${f(30)}px ${FONT}`, '#047857', PAD); txt(`${fmt(ps.paid)} ${r.currency}`, `800 ${f(34)}px ${FONT}`, '#047857', W - PAD, 'right');
        y += f(o.compact ? 38 : 46); txt('PENDIENTE', `800 ${f(30)}px ${FONT}`, '#c2410c', PAD); txt(`${fmt(ps.pending)} ${r.currency}`, `800 ${f(34)}px ${FONT}`, '#c2410c', W - PAD, 'right');
      } }
      if (o.prices && noPrice(r)) for (const l of wrap(`* ${noPriceNote(noPrice(r))}`, `500 ${f(24)}px ${FONT}`, W - 2 * PAD)) { y += f(34); txt(l, `500 ${f(24)}px ${FONT}`, '#b45309', PAD); }
      if (r.note) for (const l of wrap(r.note, `500 ${f(26)}px ${FONT}`, W - 2 * PAD)) { y += f(38); txt(l, `500 ${f(26)}px ${FONT}`, '#475569', PAD); }
      return y + PAD * (o.compact ? 0.7 : 1);
    }, o.compact ? 600 : 760);
    return cv;
  }
  const receiptImage = (r, o) => toBlob(receiptCanvas(r, o));

  /* Recibo en varias fotos cuando es largo: se corta entre productos (nunca por la mitad de uno),
     cada foto lleva «Parte n de N» y las siguientes repiten el encabezado. Devuelve una lista de imágenes. */
  const RECEIPT_MAX_H = 2000;
  async function receiptImages(r, withPrices) {
    const cv = receiptCanvas(r, withPrices);
    const H = cv.height; const marks = (cv._marks || []).filter((m) => m > 120 && m < H - 120);
    const o0 = ropts(r, withPrices);
    const n = Math.max(Math.ceil(H / RECEIPT_MAX_H), o0.split ? 2 : 1);
    if (n <= 1 || !marks.length) return [await toBlob(cv)];
    const cuts = [];
    for (let i = 1; i < n; i++) {
      const target = (H * i) / n; let best = null;
      for (const m of marks) if (m > (cuts[cuts.length - 1] || 0) + 200 && (best === null || Math.abs(m - target) < Math.abs(best - target))) best = m;
      if (best !== null) cuts.push(best);
    }
    const edges = [0, ...cuts, H]; const N = edges.length - 1;
    const o = ropts(r, withPrices); const W = cv.width; const PAD = Math.round(W * 0.047);
    const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    const out = [];
    for (let i = 0; i < N; i++) {
      const sh = edges[i + 1] - edges[i]; const top = i ? 90 : 0; const bot = 56;
      const p = document.createElement('canvas'); p.width = W; p.height = sh + top + bot;
      const x = p.getContext('2d'); x.fillStyle = '#ffffff'; x.fillRect(0, 0, W, p.height);
      x.drawImage(cv, 0, edges[i], W, sh, 0, top, W, sh);
      x.textBaseline = 'alphabetic';
      if (i) {
        x.font = `800 30px ${FONT}`; x.fillStyle = '#0f766e'; x.textAlign = 'left'; x.fillText(r.t === 'salida' ? 'PEDIDO' : 'ENTRADA', PAD, 52);
        if (r.party) { x.font = `700 26px ${FONT}`; x.fillStyle = '#334155'; x.textAlign = 'right'; x.fillText(r.party.length > 28 ? `${r.party.slice(0, 27)}…` : r.party, W - PAD, 52); }
        x.strokeStyle = '#cbd5e1'; x.lineWidth = 2; x.beginPath(); x.moveTo(PAD, 70); x.lineTo(W - PAD, 70); x.stroke();
      }
      x.font = `700 24px ${FONT}`; x.fillStyle = '#64748b'; x.textAlign = 'right'; x.fillText(`Parte ${i + 1} de ${N}${i < N - 1 ? ' · sigue' : ''}`, W - PAD, sh + top + 38);
      out.push(await toBlob(p));
    }
    return out;
  }

  /* Convierte cualquier texto (por ejemplo un listado) en una imagen legible. */
  function textImage(lines) {
    const cv = canvasFor((ctx, { W, PAD, FONT, wrap, dry }) => {
      let y = PAD;
      for (const raw of lines) {
        const head = raw && raw === raw.toLocaleUpperCase('es') && !raw.startsWith('-') && raw.length > 2;
        const font = head ? `800 30px ${FONT}` : `500 28px ${FONT}`;
        if (!raw) { y += 22; continue; }
        for (const l of wrap(raw, font, W - 2 * PAD)) { y += head ? 44 : 38; if (!dry) { ctx.font = font; ctx.fillStyle = head ? '#0f766e' : '#0f172a'; ctx.textAlign = 'left'; ctx.fillText(l, PAD, y); } }
      }
      return y + PAD;
    });
    return toBlob(cv);
  }

  async function shareBlob(blob, name, type, title) {
    const file = new File([blob], name, { type });
    if (navigator.canShare && navigator.share) {
      let ok = false;
      try { ok = navigator.canShare({ files: [file] }); } catch (_) { /* nada */ }
      if (ok) {
        try { await navigator.share({ files: [file], title }); return 'shared'; } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
      }
    }
    UI.download(blob, name);
    return 'downloaded';
  }

  /* Comparte varias imágenes a la vez (WhatsApp las recibe juntas); si no se puede, las descarga todas. */
  async function shareBlobs(items, type, title) {
    const files = items.map((x) => new File([x.blob], x.name, { type }));
    if (navigator.canShare && navigator.share) {
      let ok = false;
      try { ok = navigator.canShare({ files }); } catch (_) { /* nada */ }
      if (ok) {
        try { await navigator.share({ files, title }); return 'shared'; } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
      }
    }
    for (const x of items) UI.download(x.blob, x.name);
    return 'downloaded';
  }

  async function showBajaDone(r) {
    const totalU = r.snapshot.reduce((a, x) => a + x.n, 0);
    return UI.alert({
      title: 'Baja registrada',
      html: `<div class="stack"><div class="issue ok"><b>Listo.</b> ${esc(r.reason)} · ${r.snapshot.length} producto${r.snapshot.length === 1 ? '' : 's'}, ${fmt(totalU)} unidades${r.party ? ` · ${esc(r.party)}` : ''}. No se contabiliza como venta.</div>
        ${r.discrepancies ? `<div class="notice">${r.discrepancies} producto${r.discrepancies === 1 ? '' : 's'} quedó como <b>discrepancia pendiente de revisión</b> (no cambió su existencia). Revísalo en Movimientos › Discrepancias.</div>` : ''}</div>`,
    });
  }

  async function showDone(r) {
    if (r.t === 'baja') return showBajaDone(r);
    const totalU = r.snapshot.reduce((a, x) => a + x.n, 0);
    const wp = hasPrices(r);
    const pf = rprefs();
    const sw = (id, label, on, hint) => `<label class="switch"><span class="sw-text">${label}${hint ? `<small>${hint}</small>` : ''}</span><input type="checkbox" id="${id}" ${on ? 'checked' : ''}></label>`;
    const html = `<div class="stack"><div class="issue ok"><b>${r.reprint ? 'Recibo de la factura.' : 'Listo.'}</b> ${r.snapshot.length} producto${r.snapshot.length === 1 ? '' : 's'}, ${fmt(totalU)} unidades${r.party ? ` · ${esc(r.party)}` : ''}${wp ? `<br>Total: <b>${esc(money(grand(r)))}</b>` : ''}.${r.reprint ? '' : ' Las existencias ya se actualizaron y el pedido quedó en Movimientos.'}</div>
      <div class="seg" id="dn-fmt"><button type="button" data-f="full" aria-pressed="${!pf.compact}">Completa</button><button type="button" data-f="compact" aria-pressed="${pf.compact}">Compacta</button></div>
      <details class="card" ${''}><summary><b>Qué incluir en el recibo</b></summary><div class="stack" style="margin-top:8px">
        ${wp ? sw('dn-prices', 'Precios y total a pagar', pf.prices) : ''}
        ${sw('dn-cats', 'Totales por categoría', pf.cats)}
        ${sw('dn-subs', 'Totales por subcategoría', pf.subs, 'Puedes elegir solo este: ejemplo «Stereo: 17 tubos», sin los totales de toda la categoría')}
        ${sw('dn-units', 'Total de unidades', pf.units)}
        ${sw('dn-date', 'Fecha', pf.date)}
        ${sw('dn-color', 'Color junto al nombre del producto', pf.color)}
        ${sw('dn-split', 'Dividir la foto en 2 partes', pf.split, 'Útil para que se vea más grande en WhatsApp. Si el recibo es muy largo, se divide solo aunque esto esté apagado.')}</div></details>
      ${wp ? `<details class="card"><summary><b>Fiado: productos que no paga ahora</b></summary><div class="stack" style="margin-top:8px"><p class="muted small-text">Marca lo que queda pendiente. El recibo mostrará «Pagado» y «Pendiente». Esto no se guarda en el historial: solo sirve para este recibo.</p>${r.snapshot.map((x, i) => lineTotal(x) === null ? '' : `<label class="switch"><span class="sw-text">${esc(nameOf(x.p))}<small>${fmt(x.n)} × ${fmt(x.price)} = ${fmt(lineTotal(x))}</small></span><input type="checkbox" class="dn-un" data-i="${i}"></label>`).join('')}</div></details>` : ''}
      <div style="text-align:center"><img id="dn-prev" alt="Vista previa del recibo" style="max-width:100%;max-height:220px;border:1px solid var(--border,#ddd);border-radius:8px"></div>
      <p id="dn-parts" class="muted small-text" style="text-align:center;margin:0"></p>
      <button type="button" class="btn" data-dn="img">Compartir recibo (imagen)</button>
      <button type="button" class="btn secondary" data-dn="txt">Compartir como texto</button>
      <button type="button" class="btn secondary" data-dn="file">Compartir archivo de texto (.txt)</button>
      <p class="muted small-text">La imagen se ve completa en WhatsApp. Tus opciones se recuerdan para el próximo recibo.</p></div>`;
    return UI.modal({
      title: r.reprint ? 'Recibo' : `${LABEL[r.t].name} registrada`, cls: 'center-dlg', html,
      actions: [{ id: 'cancel', label: 'Cerrar', kind: 'ghost' }],
      onOpen(d) {
        const q = (s) => d.body.querySelector(s);
        const cur = () => ({ compact: q('#dn-fmt [data-f=compact]').getAttribute('aria-pressed') === 'true', prices: q('#dn-prices') ? q('#dn-prices').checked : pf.prices, cats: q('#dn-cats').checked, subs: q('#dn-subs').checked, units: q('#dn-units').checked, date: q('#dn-date').checked, color: q('#dn-color').checked, split: q('#dn-split').checked, unpaid: [...d.body.querySelectorAll('.dn-un:checked')].map((c) => Number(c.dataset.i)) });
        let url = null; let tk = 0;
        const preview = async () => {
          const my = ++tk;
          const o = cur();
          Settings.set('receiptPrefs', Object.assign({}, o, { unpaid: undefined })).catch(() => {});
          try { const bls = await receiptImages(r, o); if (my !== tk) return; if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(bls[0]); q('#dn-prev').src = url; q('#dn-parts').textContent = bls.length > 1 ? `Se enviará en ${bls.length} fotos para que se vean bien.` : ''; } catch (_) { /* sin vista previa */ }
        };
        preview();
        d.body.addEventListener('change', (e) => { if (e.target.matches('input[type=checkbox]')) preview(); });
        d.body.addEventListener('click', async (e) => {
          const fb = e.target.closest('#dn-fmt [data-f]');
          if (fb) { d.body.querySelectorAll('#dn-fmt [data-f]').forEach((x) => x.setAttribute('aria-pressed', String(x === fb))); preview(); return; }
          const b = e.target.closest('[data-dn]');
          if (!b) return;
          const o = cur();
          const base = `${r.t === 'salida' ? 'pedido' : 'entrada'}${r.party ? '-' + r.party.toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, '-').replace(/^-|-$/g, '') : ''}`;
          try {
            if (b.dataset.dn === 'img') {
              const imgs = await receiptImages(r, o);
              const res = await shareBlobs(imgs.map((bl, i) => ({ blob: bl, name: imgs.length > 1 ? `${base}-parte${i + 1}.png` : `${base}.png` })), 'image/png', 'Recibo');
              if (res === 'downloaded') UI.toast(imgs.length > 1 ? `Se guardaron ${imgs.length} imágenes en tu teléfono. Envíalas juntas desde WhatsApp › adjuntar › galería.` : 'Se guardó la imagen en tu teléfono. Envíala desde WhatsApp › adjuntar › galería.');
            } else if (b.dataset.dn === 'file') {
              const res = await shareBlob(new Blob([summaryText(r, o, false)], { type: 'text/plain' }), `${base}.txt`, 'text/plain', 'Recibo');
              if (res === 'downloaded') UI.toast('Se guardó el archivo en tu teléfono.');
            } else {
              const text = summaryText(r, o, true);
              if (navigator.share) { try { await navigator.share({ text }); } catch (er) { if (!er || er.name !== 'AbortError') UI.toast('No se pudo abrir el menú de compartir.', 'error'); } }
              else { const ok = await UI.copyText(text); UI.toast(ok ? 'Resumen copiado. Pégalo en WhatsApp.' : 'No se pudo copiar el resumen.', ok ? 'ok' : 'error'); }
            }
          } catch (er) { UI.toast(DB.friendlyError(er), 'error'); }
        });
      },
    });
  }

  function reload() {
    carts = { salida: blankCart(), entrada: blankCart(), baja: blankCart(), apartar: blankCart() };
    load();
    refreshUI();
  }

  function init() {
    load();
    document.getElementById('mode-seg').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b) return;
      if (b.dataset.mode === 'pedidos') openHeld(); else if (b.dataset.mode === 'facturas') openInvoices(); else setMode(b.dataset.mode);
    });
    document.getElementById('cart-bar').addEventListener('click', (e) => { if (e.target.closest('[data-cb=open]')) open(mode); });
    renderModeSeg();
    renderBar();
  }

  globalThis.Cart = { _test: { openDispatch, summaryText, receiptImage, receiptImages, showDone, groupTotals, totalsRows: (r, o) => totalsRows(r, o) }, openHeld, openInvoices, init, reload, addToCart(t, id, n) { setQty(t, id, n); }, textImage, shareBlob, controlsHtml, handleClick, handleChange, setMode, refreshUI, open, get mode() { return mode; }, qty, count, total };
})();
