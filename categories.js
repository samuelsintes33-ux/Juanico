'use strict';
/* categories.js — Categorías, subcategorías y precios generales.
   Modelo: una sola colección con dos niveles (categoría → subcategoría).
   Los productos guardan solo los identificadores; los nombres se leen siempre de aquí,
   así renombrar o mover una categoría actualiza al instante inventario y galería. */
(function () {
  const { AppError, DB, Inventory } = globalThis;
  const R = (r) => DB.req(r);
  const norm = (s) => Inventory.norm(s);
  const NAME_MAX = 60;

  const fail = (msg, field) => { throw new AppError('VALIDATION', msg, { field }); };

  function cleanName(name) {
    const s = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
    if (!s) fail('Escribe un nombre.', 'name');
    if (s.length > NAME_MAX) fail(`El nombre no puede tener más de ${NAME_MAX} caracteres.`, 'name');
    return s;
  }

  function sortCategories(list) {
    return list.slice().sort((a, b) => (a.order - b.order) || Inventory.collator.compare(a.name, b.name));
  }
  const rootsOf = (list) => sortCategories(list.filter((c) => !c.parentId));
  const childrenOf = (list, id) => sortCategories(list.filter((c) => c.parentId === id));

  /* ---------------- Operaciones de datos ---------------- */

  function create(name, parentId) {
    const clean = cleanName(name);
    return DB.tx(['categories'], 'readwrite', async (S) => {
      const all = await R(S.categories.getAll());
      if (parentId) {
        const parent = all.find((c) => c.id === parentId);
        if (!parent || parent.parentId) fail('La categoría principal ya no existe.');
      }
      const sibs = all.filter((c) => (c.parentId || null) === (parentId || null));
      if (sibs.some((s) => norm(s.name) === norm(clean))) {
        fail(parentId ? 'Ya existe una subcategoría con ese nombre en esta categoría.' : 'Ya existe una categoría con ese nombre.', 'name');
      }
      const now = Date.now();
      const rec = {
        id: DB.uuid(), name: clean, parentId: parentId || null,
        order: sibs.reduce((m, s) => Math.max(m, s.order), -1) + 1,
        generalPrice: null, createdAt: now, updatedAt: now,
      };
      await R(S.categories.put(rec));
      return rec;
    });
  }

  function rename(id, name) {
    const clean = cleanName(name);
    return DB.tx(['categories'], 'readwrite', async (S) => {
      const all = await R(S.categories.getAll());
      const cat = all.find((c) => c.id === id);
      if (!cat) throw new AppError('NOT_FOUND', 'La categoría ya no existe.');
      const sibs = all.filter((c) => c.id !== id && (c.parentId || null) === (cat.parentId || null));
      if (sibs.some((s) => norm(s.name) === norm(clean))) fail('Ya existe otra con ese nombre.', 'name');
      cat.name = clean;
      cat.updatedAt = Date.now();
      await R(S.categories.put(cat));
      return cat;
    });
  }

  /* dir: -1 sube, +1 baja dentro de su grupo. */
  function move(id, dir) {
    return DB.tx(['categories'], 'readwrite', async (S) => {
      const all = await R(S.categories.getAll());
      const cat = all.find((c) => c.id === id);
      if (!cat) throw new AppError('NOT_FOUND', 'La categoría ya no existe.');
      const sibs = sortCategories(all.filter((c) => (c.parentId || null) === (cat.parentId || null)));
      const i = sibs.findIndex((c) => c.id === id);
      const j = i + dir;
      if (j < 0 || j >= sibs.length) return false;
      [sibs[i], sibs[j]] = [sibs[j], sibs[i]];
      for (let k = 0; k < sibs.length; k++) {
        if (sibs[k].order !== k) {
          sibs[k].order = k;
          await R(S.categories.put(sibs[k]));
        }
      }
      return true;
    });
  }

  /* price vacío/null quita el precio general.
     opts.applyToProducts: además pone ese mismo precio a TODOS los productos de la categoría/subcategoría
     (sustituye el precio propio que tuvieran). Todo en una sola transacción. Devuelve { cat, changed }. */
  function setGeneralPrice(id, rawPrice, opts) {
    const p = Inventory.parseDecimal(rawPrice);
    if (p.invalid) fail('Escribe un precio válido (por ejemplo 500 o 12,50).', 'price');
    if (!p.empty && p.value < 0) fail('El precio no puede ser negativo.', 'price');
    if (!p.empty && p.value > 1e9) fail('El precio es demasiado grande.', 'price');
    const value = p.empty ? null : Inventory.round2(p.value);
    const apply = !!(opts && opts.applyToProducts) && value !== null;
    return DB.tx(['categories', 'products'], 'readwrite', async (S) => {
      const cat = await R(S.categories.get(id));
      if (!cat) throw new AppError('NOT_FOUND', 'La categoría ya no existe.');
      const now = Date.now();
      cat.generalPrice = value;
      cat.updatedAt = now;
      await R(S.categories.put(cat));
      let changed = 0;
      if (apply) {
        const all = await R(S.products.getAll());
        for (const pr of all) {
          if (pr.archived) continue;
          const inScope = cat.parentId ? pr.subcategoryId === cat.id : pr.categoryId === cat.id;
          if (!inScope || pr.price === value) continue;
          pr.price = value; pr.updatedAt = now;
          await R(S.products.put(pr));
          changed++;
        }
      }
      return Object.assign(cat, { _changed: changed });
    });
  }

  /* ---- «Misma línea»: todos los productos de la subcategoría comparten marca, presentación, capacidad, unidad y precio;
     solo cambian el nombre y el color. line = null la desactiva. price (opcional) es el precio general de la subcategoría.
     applyExisting: iguala también los productos que ya existen en ella. ---- */
  /* Oculta (o vuelve a mostrar) una categoría o subcategoría en los listados que se comparten. */
  function setHidden(id, hidden) {
    return DB.tx(['categories'], 'readwrite', async (S) => {
      const cat = await R(S.categories.get(id));
      if (!cat) throw new AppError('NOT_FOUND', 'La categoría ya no existe.');
      if (hidden) cat.hideInLists = true; else delete cat.hideInLists;
      cat.updatedAt = Date.now();
      await R(S.categories.put(cat));
      return cat;
    });
  }

  function setLine(id, line, opts) {
    const o = opts || {};
    const t = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const clean = line ? { brand: t(line.brand, 60), presentation: t(line.presentation, 80), capacity: t(line.capacity, 60), unit: t(line.unit, 20) } : null;
    const hasPrice = o.price !== undefined;
    let value = null;
    if (hasPrice) {
      const p = Inventory.parseDecimal(o.price);
      if (p.invalid || (!p.empty && (p.value < 0 || p.value > 1e9))) fail('Escribe un precio válido (por ejemplo 500 o 12,50).', 'price');
      value = p.empty ? null : Inventory.round2(p.value);
    }
    return DB.tx(['categories', 'products'], 'readwrite', async (S) => {
      const cat = await R(S.categories.get(id));
      if (!cat || !cat.parentId) throw new AppError('NOT_FOUND', 'La subcategoría ya no existe.');
      const now = Date.now();
      if (clean) cat.line = clean; else delete cat.line;
      if (hasPrice) cat.generalPrice = value;
      cat.updatedAt = now;
      await R(S.categories.put(cat));
      let changed = 0;
      if (clean && o.applyExisting) {
        for (const pr of await R(S.products.getAll())) {
          if (pr.archived || pr.subcategoryId !== id) continue;
          const next = { brand: clean.brand, presentation: clean.presentation, capacity: clean.capacity, unit: clean.unit };
          if (hasPrice && value !== null) next.price = value;
          if (Object.keys(next).every((k) => (pr[k] === undefined || pr[k] === null ? '' : pr[k]) === next[k])) continue;
          Object.assign(pr, next, { updatedAt: now });
          await R(S.products.put(pr));
          changed++;
        }
      }
      return Object.assign(cat, { _changed: changed });
    });
  }

  /* Valores más repetidos entre los productos de una subcategoría (para proponerlos al activar «misma línea»). */
  function suggestLine(products, subId) {
    const mode = (key) => {
      const m = new Map();
      for (const p of products) if (!p.archived && p.subcategoryId === subId && p[key]) m.set(p[key], (m.get(p[key]) || 0) + 1);
      return [...m.entries()].sort((a, b) => b[1] - a[1])[0] ? [...m.entries()].sort((a, b) => b[1] - a[1])[0][0] : '';
    };
    return { brand: mode('brand'), presentation: mode('presentation'), capacity: mode('capacity'), unit: mode('unit') };
  }

  /* Elimina una categoría o subcategoría SIN borrar nunca productos.
     Si tiene productos hay que indicar un destino: opts.target = { categoryId|null, subcategoryId|null }. */
  function remove(id, opts) {
    const target = opts && opts.target;
    return DB.tx(['categories', 'products'], 'readwrite', async (S) => {
      const all = await R(S.categories.getAll());
      const cat = all.find((c) => c.id === id);
      if (!cat) throw new AppError('NOT_FOUND', 'La categoría ya no existe.');
      const subs = cat.parentId ? [] : all.filter((c) => c.parentId === id);
      const doomed = new Set([id, ...subs.map((s) => s.id)]);
      const products = (await R(S.products.getAll())).filter((p) => (cat.parentId ? p.subcategoryId === id : p.categoryId === id));

      if (products.length) {
        if (!target) throw new AppError('NEEDS_TARGET', 'Esta categoría tiene productos: elige a dónde moverlos.');
        if (target.categoryId) {
          const tc = all.find((c) => c.id === target.categoryId);
          if (!tc || tc.parentId || doomed.has(tc.id)) fail('El destino elegido no es válido.');
          if (target.subcategoryId) {
            const ts = all.find((c) => c.id === target.subcategoryId);
            if (!ts || ts.parentId !== tc.id || doomed.has(ts.id)) fail('La subcategoría de destino no es válida.');
          }
        }
        for (const p of products) {
          p.categoryId = target.categoryId || null;
          p.subcategoryId = target.categoryId ? target.subcategoryId || null : null;
          p.updatedAt = Date.now();
          await R(S.products.put(p));
        }
      }
      for (const did of doomed) await R(S.categories.delete(did));
      return { movedProducts: products.length, removedSubcategories: subs.length };
    });
  }

  /* Mueve todos los productos de una categoría/subcategoría a otro destino (sin borrar nada). */
  function moveAllProducts(id, target) {
    return DB.tx(['categories', 'products'], 'readwrite', async (S) => {
      const all = await R(S.categories.getAll());
      const cat = all.find((c) => c.id === id);
      if (!cat) throw new AppError('NOT_FOUND', 'La categoría ya no existe.');
      if (target.categoryId) {
        const tc = all.find((c) => c.id === target.categoryId);
        if (!tc || tc.parentId) fail('El destino elegido no es válido.');
        if (target.subcategoryId) {
          const ts = all.find((c) => c.id === target.subcategoryId);
          if (!ts || ts.parentId !== tc.id) fail('La subcategoría de destino no es válida.');
        }
      }
      const products = (await R(S.products.getAll())).filter((p) => (cat.parentId ? p.subcategoryId === id : p.categoryId === id));
      for (const p of products) {
        p.categoryId = target.categoryId || null;
        p.subcategoryId = target.categoryId ? target.subcategoryId || null : null;
        p.updatedAt = Date.now();
        await R(S.products.put(p));
      }
      return products.length;
    });
  }

  /* ---------------- Consultas (sobre datos ya cargados) ---------------- */

  function productCount(products, cat) {
    let n = 0;
    for (const p of products) if (cat.parentId ? p.subcategoryId === cat.id : p.categoryId === cat.id) n++;
    return n;
  }

  /* Prioridad: precio del producto → subcategoría → categoría → sin precio. */
  function resolvePrice(product, byId) {
    if (product.price !== null && product.price !== undefined) return { value: product.price, source: 'product', name: '' };
    const sub = product.subcategoryId ? byId.get(product.subcategoryId) : null;
    if (sub && sub.generalPrice !== null && sub.generalPrice !== undefined) return { value: sub.generalPrice, source: 'subcategory', name: sub.name };
    const cat = product.categoryId ? byId.get(product.categoryId) : null;
    if (cat && cat.generalPrice !== null && cat.generalPrice !== undefined) return { value: cat.generalPrice, source: 'category', name: cat.name };
    return { value: null, source: null, name: '' };
  }

  function pathNames(product, byId) {
    const cat = product.categoryId ? byId.get(product.categoryId) : null;
    const sub = product.subcategoryId ? byId.get(product.subcategoryId) : null;
    return { category: cat ? cat.name : '', subcategory: sub ? sub.name : '' };
  }

  function pathText(product, byId) {
    const p = pathNames(product, byId);
    if (p.category && p.subcategory) return `${p.category} › ${p.subcategory}`;
    return p.category || p.subcategory || '';
  }

  /* ---------------- Interfaz: administrador de categorías ---------------- */

  const esc = (s) => UI.esc(s);
  const money = (v) => UI.money(v);

  /* Selector de destino para mover productos. Devuelve { categoryId, subcategoryId } o null si se cancela. */
  function askTarget(o) {
    const st = App.state;
    const excluded = new Set(o.excludeIds || []);
    const roots = rootsOf(st.categories).filter((c) => !excluded.has(c.id));
    const catOptions = [`<option value="">— Sin categoría —</option>`]
      .concat(roots.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`)).join('');
    let result = null;
    const html = `
      <div class="stack">
        <p>${o.intro || ''}</p>
        <label class="field"><span>Categoría de destino</span><select id="tg-cat">${catOptions}</select></label>
        <label class="field"><span>Subcategoría de destino</span><select id="tg-sub"></select></label>
      </div>`;
    return UI.modal({
      title: o.title,
      cls: 'center-dlg',
      html,
      actions: [{ id: 'cancel', label: 'Cancelar', kind: 'ghost' }, { id: 'ok', label: o.okLabel || 'Aceptar', kind: o.danger ? 'danger' : 'primary' }],
      onOpen(d) {
        const catSel = d.body.querySelector('#tg-cat');
        const subSel = d.body.querySelector('#tg-sub');
        const fillSubs = () => {
          const subs = catSel.value ? childrenOf(st.categories, catSel.value).filter((s) => !excluded.has(s.id)) : [];
          subSel.innerHTML = `<option value="">— Sin subcategoría —</option>` + subs.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
          subSel.disabled = !catSel.value || subs.length === 0;
        };
        catSel.addEventListener('change', fillSubs);
        if (o.defaultCategoryId && roots.some((c) => c.id === o.defaultCategoryId)) catSel.value = o.defaultCategoryId;
        fillSubs();
        if (o.defaultSubId) subSel.value = o.defaultSubId;
      },
      onAction(id, body) {
        if (id === 'ok') {
          result = { categoryId: body.querySelector('#tg-cat').value || null, subcategoryId: body.querySelector('#tg-sub').value || null };
        }
      },
    }).then((id) => (id === 'ok' ? result : null));
  }

  async function removeFlow(cat) {
    const st = App.state;
    const subs = childrenOf(st.categories, cat.id);
    const count = productCount(st.products, cat);
    try {
      if (count === 0) {
        const extra = subs.length ? ` También se eliminarán sus ${subs.length} subcategorías (vacías).` : '';
        const ok = await UI.confirm({ title: `Eliminar «${cat.name}»`, message: `Esta ${cat.parentId ? 'subcategoría' : 'categoría'} no tiene productos.${extra}`, okLabel: 'Eliminar', danger: true });
        if (!ok) return false;
        await remove(cat.id);
      } else {
        const subTxt = subs.length ? ` y ${subs.length} subcategorías` : '';
        const target = await askTarget({
          title: `Eliminar «${cat.name}»`,
          intro: `Contiene <b>${count} producto${count === 1 ? '' : 's'}</b>${subTxt}. Los productos <b>no se borran</b>: elige a dónde moverlos.`,
          excludeIds: [cat.id, ...subs.map((s) => s.id)],
          defaultCategoryId: cat.parentId || '',
          okLabel: 'Mover y eliminar',
          danger: true,
        });
        if (!target) return false;
        await remove(cat.id, { target });
      }
      UI.toast(`«${cat.name}» eliminada. Ningún producto se perdió.`, 'ok');
      return true;
    } catch (e) {
      UI.toast(DB.friendlyError(e), 'error');
      return false;
    }
  }

  function priceDialog(cat) {
    const cur = App.state.settings.currency;
    const scoped = App.state.products.filter((x) => !x.archived && (cat.parentId ? x.subcategoryId === cat.id : x.categoryId === cat.id));
    const nProd = scoped.length;
    const nOwn = scoped.filter((x) => x.price !== null && x.price !== undefined).length;
    const html = `
      <div class="stack">
        <p class="muted">Precio para los productos de «${esc(cat.name)}».</p>
        <label class="field"><span>Precio general (${esc(cur)})</span>
          <input id="gp-input" inputmode="decimal" autocomplete="off" value="${cat.generalPrice === null || cat.generalPrice === undefined ? '' : esc(Inventory.fmtNum(cat.generalPrice))}" placeholder="Sin precio general"></label>
        <label class="switch"><span class="sw-text">Aplicarlo a todos los productos de «${esc(cat.name)}» (${nProd})<small>${nOwn ? `${nOwn} tienen un precio propio distinto: se sustituirá. ` : ''}Si lo desactivas, solo vale para los productos que no tengan precio propio.</small></span><input type="checkbox" id="gp-apply" ${cat.parentId ? 'checked' : ''}></label>
        <div class="field-error" id="gp-err" role="alert"></div>
      </div>`;
    const actions = [{ id: 'cancel', label: 'Cancelar', kind: 'ghost' }];
    if (cat.generalPrice !== null && cat.generalPrice !== undefined) actions.push({ id: 'clear', label: 'Quitar precio', kind: 'secondary' });
    actions.push({ id: 'ok', label: 'Guardar', kind: 'primary' });
    return UI.modal({
      title: `Precio general — ${cat.name}`, cls: 'center-dlg', html, actions,
      async onAction(id, body) {
        const err = body.querySelector('#gp-err');
        try {
          if (id === 'clear') await setGeneralPrice(cat.id, null);
          else {
            const v = body.querySelector('#gp-input').value;
            const ap = body.querySelector('#gp-apply').checked;
            const r = await setGeneralPrice(cat.id, v, { applyToProducts: ap });
            await App.refresh();
            if (ap && r._changed) UI.toast(`Precio actualizado en ${r._changed} producto${r._changed === 1 ? '' : 's'}.`, 'ok');
          }
        } catch (e) {
          err.textContent = DB.friendlyError(e);
          return false;
        }
      },
    });
  }

  /* Activar / editar «misma línea» de una subcategoría. */
  async function lineDialog(cat) {
    const st = App.state;
    const cur = cat.line || suggestLine(st.products, cat.id);
    const uniq = (key) => [...new Set(st.products.map((x) => x[key]).filter(Boolean))].sort((a, b) => Inventory.collator.compare(a, b));
    const nExisting = st.products.filter((p) => !p.archived && p.subcategoryId === cat.id).length;
    const html = `<div class="stack">
      <p class="muted">En una subcategoría «de la misma línea» todos los productos comparten marca, presentación, capacidad, unidad y precio. Solo cambia el <b>nombre y el color</b>. Así, cuando llegue un color nuevo solo escribes eso.</p>
      <label class="switch"><span class="sw-text">Todos los productos de «${esc(cat.name)}» son de la misma línea</span><input type="checkbox" id="ln-on" ${cat.line ? 'checked' : ''}></label>
      <div id="ln-fields" class="stack">
        <div class="row2"><label class="field"><span>Marca</span><input id="ln-brand" maxlength="60" list="dl-ln-b" value="${esc(cur.brand)}"></label>
          <label class="field"><span>Presentación</span><input id="ln-pres" maxlength="80" list="dl-ln-p" value="${esc(cur.presentation)}" placeholder="Ej. Tubo"></label></div>
        <div class="row2"><label class="field"><span>Capacidad / contenido</span><input id="ln-cap" maxlength="60" list="dl-ln-c" value="${esc(cur.capacity)}" placeholder="Ej. 60 ml"></label>
          <label class="field"><span>Unidad</span><input id="ln-unit" maxlength="20" value="${esc(cur.unit)}" placeholder="Ej. tubos"></label></div>
        <label class="field"><span>Precio (${esc(st.settings.currency)})</span><input id="ln-price" inputmode="decimal" value="${cat.generalPrice === null || cat.generalPrice === undefined ? '' : esc(Inventory.fmtNum(cat.generalPrice))}" placeholder="Sin precio"><span class="hint">Es el precio general de la subcategoría: lo usan todos los productos que no tengan un precio propio.</span></label>
        ${nExisting ? `<label class="switch"><span class="sw-text">Igualar también los ${nExisting} productos que ya hay<small>Les pone esta marca, presentación, capacidad, unidad y precio. Nombre, color y existencias no se tocan.</small></span><input type="checkbox" id="ln-apply"></label>` : ''}
      </div>
      <datalist id="dl-ln-b">${uniq('brand').map((x) => `<option value="${esc(x)}">`).join('')}</datalist><datalist id="dl-ln-p">${uniq('presentation').map((x) => `<option value="${esc(x)}">`).join('')}</datalist><datalist id="dl-ln-c">${uniq('capacity').map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <div class="field-error" id="ln-err" role="alert"></div></div>`;
    return UI.modal({
      title: `Misma línea — ${cat.name}`, cls: 'sheet', html,
      actions: [{ id: 'cancel', label: 'Cancelar', kind: 'ghost' }, { id: 'ok', label: 'Guardar', kind: 'primary' }],
      onOpen(d) {
        const sync = () => { d.body.querySelector('#ln-fields').hidden = !d.body.querySelector('#ln-on').checked; };
        d.body.querySelector('#ln-on').addEventListener('change', sync); sync();
      },
      async onAction(id, body) {
        if (id !== 'ok') return;
        const q = (s) => body.querySelector(s);
        try {
          if (!q('#ln-on').checked) { await setLine(cat.id, null); UI.toast('Subcategoría sin «misma línea»: los productos ya creados no cambian.', 'ok'); }
          else {
            const r = await setLine(cat.id, { brand: q('#ln-brand').value, presentation: q('#ln-pres').value, capacity: q('#ln-cap').value, unit: q('#ln-unit').value },
              { price: q('#ln-price').value, applyExisting: !!(q('#ln-apply') && q('#ln-apply').checked) });
            UI.toast(r._changed ? `Línea guardada. ${r._changed} producto${r._changed === 1 ? '' : 's'} igualado${r._changed === 1 ? '' : 's'}.` : 'Línea guardada.', 'ok');
          }
          await App.refresh();
        } catch (e) { q('#ln-err').textContent = DB.friendlyError(e); return false; }
      },
    });
  }

  /* Alta rápida de productos de una subcategoría «de la misma línea»: solo nombre y color. */
  function quickNew(sub) {
    const st = App.state;
    const line = sub.line;
    if (!line) return lineDialog(sub);
    const top = st.catById.get(sub.parentId);
    const sum = [line.brand, line.presentation, line.capacity].filter(Boolean).join(' · ');
    const html = `<div class="stack">
      <div class="notice info">Línea «${esc(sub.name)}»${sum ? `: ${esc(sum)}` : ''}${sub.generalPrice !== null && sub.generalPrice !== undefined ? ` · ${esc(money(sub.generalPrice))}` : ''}. Se copia sola.</div>
      <label class="field"><span>Nombre *</span><input id="qn-name" maxlength="120" autocomplete="off" value="${esc(sub.name)} " placeholder="Ej. ${esc(sub.name)} 7.1"></label>
      <label class="field"><span>Color</span><input id="qn-color" maxlength="60" autocomplete="off" placeholder="Ej. Rubio ceniza"></label>
      <label class="field"><span>Cantidad inicial (opcional)</span><input id="qn-qty" inputmode="decimal" autocomplete="off" placeholder="Sin registrar"><span class="hint">Déjala vacía si aún no la sabes: vacío no es 0.</span></label>
      <div class="field-error" id="qn-err" role="alert"></div><div class="muted small-text" id="qn-done"></div></div>`;
    let made = 0;
    return UI.modal({
      title: `Nuevo en ${sub.name}`, cls: 'sheet', html,
      actions: [{ id: 'cancel', label: 'Cerrar', kind: 'ghost' }, { id: 'more', label: 'Crear y añadir otro', kind: 'secondary' }, { id: 'ok', label: 'Crear', kind: 'primary' }],
      onOpen(d) { setTimeout(() => { const i = d.body.querySelector('#qn-name'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }, 80); },
      async onAction(id, body) {
        if (id !== 'ok' && id !== 'more') return;
        const q = (s) => body.querySelector(s);
        q('#qn-err').textContent = '';
        try {
          const name = q('#qn-name').value.trim();
          if (!name || Inventory.norm(name) === Inventory.norm(sub.name)) { q('#qn-err').textContent = 'Escribe el nombre completo del producto (por ejemplo «' + sub.name + ' 7.1»).'; return false; }
          const dup = st.products.find((p) => p.subcategoryId === sub.id && Inventory.norm(p.name) === Inventory.norm(name));
          if (dup) { q('#qn-err').textContent = `Ya existe «${dup.name}» en esta subcategoría.`; return false; }
          const r = await Inventory.createProduct({
            name, color: q('#qn-color').value, brand: line.brand, presentation: line.presentation, capacity: line.capacity, unit: line.unit,
            categoryId: top ? top.id : null, subcategoryId: sub.id, price: null, quantity: q('#qn-qty').value, quantityStatus: 'confirmed',
          });
          made++;
          await App.refresh();
          if (id === 'more') {
            q('#qn-name').value = `${sub.name} `; q('#qn-color').value = ''; q('#qn-qty').value = '';
            q('#qn-done').textContent = `✔ Creado «${r.product.name}». Llevas ${made} en esta sesión.`;
            q('#qn-name').focus();
            return false;
          }
          UI.toast(`Creado «${r.product.name}».`, 'ok');
        } catch (e) { q('#qn-err').textContent = DB.friendlyError(e); return false; }
      },
    });
  }

  function openManager() {
    const st = App.state;
    const d = UI.dialog({ title: 'Categorías y precios', cls: 'sheet', html: '' });
    d.setFoot(`<button type="button" class="btn" data-a="new-cat">+ Nueva categoría</button>`);

    const rowHtml = (c, isSub) => {
      const n = productCount(st.products, c);
      const subs = isSub ? 0 : childrenOf(st.categories, c.id).length;
      const price = c.generalPrice !== null && c.generalPrice !== undefined ? ` · precio general ${esc(money(c.generalPrice))}` : '';
      const info = `${n} producto${n === 1 ? '' : 's'}${subs ? ` · ${subs} subcategoría${subs === 1 ? '' : 's'}` : ''}${price}${c.line ? ' · misma línea' : ''}${c.hideInLists ? ' · oculta al compartir' : ''}`;
      return `<div class="cat-row${isSub ? ' sub' : ''}" data-id="${c.id}">
        <div class="cat-main"><b>${esc(c.name)}</b><span class="muted">${info}</span></div>
        <div class="cat-ctl">
          <button type="button" class="icon-btn" data-a="up" aria-label="Subir ${esc(c.name)}">▲</button>
          <button type="button" class="icon-btn" data-a="down" aria-label="Bajar ${esc(c.name)}">▼</button>
          <button type="button" class="btn small secondary" data-a="menu" aria-label="Opciones de ${esc(c.name)}">Opciones</button>
        </div></div>`;
    };

    const render = () => {
      const roots = rootsOf(st.categories);
      if (!roots.length) {
        d.body.innerHTML = `<div class="empty"><h3>Aún no hay categorías</h3><p>Crea categorías (y subcategorías) para organizar tus productos y tus fotos. Son opcionales.</p></div>`;
        return;
      }
      d.body.innerHTML = `<p class="muted small-text" style="margin-bottom:10px">Las fotos de la galería se organizan solas según estas categorías.</p>
        <div class="list">${roots.map((c) => rowHtml(c, false) + childrenOf(st.categories, c.id).map((s) => rowHtml(s, true)).join('')).join('')}</div>`;
    };
    render();

    const refresh = async () => { await App.refresh(); render(); };
    const guard = (fn) => async (...a) => {
      try { await fn(...a); } catch (e) { UI.toast(DB.friendlyError(e), 'error'); }
    };

    const addCategory = guard(async (parent) => {
      let made = null;
      const name = await UI.prompt({
        title: parent ? `Nueva subcategoría en «${parent.name}»` : 'Nueva categoría',
        label: 'Nombre', placeholder: parent ? 'Ej. Stereo' : 'Ej. Tintes', okLabel: 'Crear', maxlength: NAME_MAX,
        submit: async (v) => { made = await create(v, parent ? parent.id : null); },
      });
      if (name !== null) {
        await refresh();
        if (parent && made) {
          const same = await UI.confirm({ title: '¿Misma línea?', message: `¿Todos los productos de «${made.name}» serán de la misma línea (misma marca, presentación, capacidad y precio, y solo cambian nombre y color)? Así podrás crear productos nuevos escribiendo solo nombre y color. Se puede cambiar después.`, okLabel: 'Sí, misma línea', cancelLabel: 'No' });
          if (same) { await lineDialog(st.catById.get(made.id) || made); await refresh(); }
        }
      }
    });

    const openMenu = guard(async (cat) => {
      const isSub = !!cat.parentId;
      const items = [{ id: 'view', label: 'Ver sus productos' }, { id: 'rename', label: 'Cambiar nombre' }, { id: 'price', label: 'Precio general' }];
      if (!isSub) items.push({ id: 'addsub', label: 'Añadir subcategoría' });
      if (isSub) { if (cat.line) items.push({ id: 'quick', label: 'Nuevo producto de esta línea (nombre y color)' }); items.push({ id: 'line', label: cat.line ? 'Editar «misma línea»' : 'Activar «misma línea» (solo cambia nombre y color)' }); }
      items.push({ id: 'hide', label: cat.hideInLists ? 'Volver a mostrar en el inventario compartido' : 'No mostrar en el inventario compartido' });
      items.push({ id: 'moveall', label: 'Mover todos sus productos a…' });
      items.push({ id: 'delete', label: isSub ? 'Eliminar subcategoría' : 'Eliminar categoría', danger: true });
      const choice = await UI.actionSheet(cat.name, items);
      if (!choice) return;
      if (choice === 'view') {
        d.close();
        App.showCategory(cat);
      } else if (choice === 'rename') {
        const v = await UI.prompt({ title: 'Cambiar nombre', label: 'Nombre', value: cat.name, okLabel: 'Guardar', maxlength: NAME_MAX, submit: (x) => rename(cat.id, x) });
        if (v !== null) { UI.toast('Nombre actualizado. Productos y galería ya lo reflejan.', 'ok'); await refresh(); }
      } else if (choice === 'hide') {
        await setHidden(cat.id, !cat.hideInLists);
        UI.toast(cat.hideInLists ? `«${cat.name}» vuelve a salir en los listados compartidos.` : `«${cat.name}» ya no sale en los listados compartidos (en la app se sigue viendo).`, 'ok');
        await refresh();
      } else if (choice === 'line') {
        await lineDialog(cat);
        await refresh();
      } else if (choice === 'quick') {
        d.close();
        await quickNew(cat);
      } else if (choice === 'price') {
        await priceDialog(cat);
        await refresh();
      } else if (choice === 'addsub') {
        await addCategory(cat);
      } else if (choice === 'moveall') {
        const n = productCount(st.products, cat);
        if (!n) { UI.toast('Esta categoría no tiene productos que mover.'); return; }
        const sub = cat.parentId ? '' : ' (incluidos los de sus subcategorías)';
        const target = await askTarget({
          title: `Mover productos de «${cat.name}»`,
          intro: `Se moverán <b>${n} producto${n === 1 ? '' : 's'}</b>${sub}. Sus fotos pasarán al álbum de destino.`,
          excludeIds: [cat.id], defaultCategoryId: cat.parentId || '', okLabel: 'Mover',
        });
        if (!target) return;
        const moved = await moveAllProducts(cat.id, target);
        UI.toast(`${moved} producto${moved === 1 ? '' : 's'} movido${moved === 1 ? '' : 's'}.`, 'ok');
        await refresh();
      } else if (choice === 'delete') {
        if (await removeFlow(cat)) await refresh();
      }
    });

    d.el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-a]');
      if (!btn) return;
      const a = btn.dataset.a;
      if (a === 'new-cat') { addCategory(null); return; }
      const row = btn.closest('.cat-row');
      const cat = row && st.catById.get(row.dataset.id);
      if (!cat) return;
      if (a === 'up' || a === 'down') guard(async () => { await move(cat.id, a === 'up' ? -1 : 1); await refresh(); })();
      else if (a === 'menu') openMenu(cat);
    });
    return d;
  }

  /* ===== Precios por grupo: misma marca + misma presentación/tamaño (sin importar color, código ni volumen) ===== */
  function priceGroups(products, byId) {
    const nz = (x) => String(x || '').trim().toLowerCase();
    const map = new Map();
    for (const p of products) {
      if (p.archived) continue;
      const key = [p.subcategoryId || p.categoryId || '', nz(p.brand), nz(p.presentation), nz(p.capacity), nz(p.unit)].join('|');
      if (!map.has(key)) map.set(key, { key, items: [], p0: p });
      map.get(key).items.push(p);
    }
    const groups = [...map.values()].map((g) => {
      const p = g.p0;
      const sub = byId.get(p.subcategoryId) || byId.get(p.categoryId);
      const top = byId.get(p.categoryId);
      const label = [p.brand, p.presentation, p.capacity].filter(Boolean).join(' · ') || (sub ? sub.name : 'Sin marca');
      const prices = g.items.map((x) => (x.price === null || x.price === undefined ? null : x.price));
      const known = [...new Set(prices.filter((x) => x !== null))].sort((a, b) => a - b);
      return { key: g.key, items: g.items, label, where: [top && top.name, sub && sub !== top ? sub.name : ''].filter(Boolean).join(' › '),
        unit: p.unit, known, missing: prices.filter((x) => x === null).length, order: (top ? top.order : 0) * 1000 + (sub ? sub.order || 0 : 0) };
    });
    groups.sort((a, b) => a.order - b.order || a.where.localeCompare(b.where, 'es') || a.label.localeCompare(b.label, 'es'));
    return groups;
  }

  function openPriceGroups() {
    const st = App.state;
    const cur = st.settings.currency;
    const d = UI.dialog({ title: 'Cambiar precios', cls: 'sheet', html: '' });
    d.setFoot('<button type="button" class="btn secondary" data-a="close">Cerrar</button>');
    let q = '';
    let mode = 'groups';              // 'groups' | 'free'
    const open = new Set();           // grupos desplegados
    const unchecked = new Set();      // productos desmarcados dentro de un grupo
    const freeSel = new Set();        // selección libre
    const byIdCats = () => new Map(st.categories.map((c) => [c.id, c]));
    const pTxt = (p) => [p.name, p.color, p.code].filter(Boolean).join(' ');
    const priceTxt = (p) => (p.price === null || p.price === undefined ? 'sin precio' : money(p.price));
    const prodRow = (p, checked, attr) => `<label class="pg-p" style="display:flex;gap:8px;align-items:center;padding:6px 0;min-height:40px">
      <input type="checkbox" ${attr} value="${p.id}" ${checked ? 'checked' : ''} style="width:22px;height:22px;flex:none">
      <span style="flex:1;min-width:0"><b>${esc(p.name)}</b>${p.color && !p.name.includes(p.color) ? ` <span class="muted">${esc(p.color)}</span>` : ''}</span>
      <span class="muted" style="flex:none">${esc(priceTxt(p))}</span></label>`;
    const priceBar = (cls) => `<div style="display:flex;gap:8px;align-items:center;margin-top:8px">
      <input class="pg-in ${cls}" inputmode="decimal" autocomplete="off" aria-label="Precio (${esc(cur)})" placeholder="Precio" style="flex:1 1 90px;min-width:0">
      <button type="button" class="btn small" data-a="apply-sel">Aplicar a los marcados</button></div>`;

    const render = () => {
      const byId = byIdCats();
      const head = `<div style="display:flex;gap:6px;margin-bottom:10px">
        <button type="button" class="btn small ${mode === 'groups' ? '' : 'secondary'}" data-a="mode-groups">Por grupo</button>
        <button type="button" class="btn small ${mode === 'free' ? '' : 'secondary'}" data-a="mode-free">Elegir productos</button></div>
        <label class="field"><span>Buscar</span><input id="pg-q" type="search" value="${esc(q)}" placeholder="${mode === 'free' ? 'Producto, color, marca…' : 'Marca, categoría…'}" autocomplete="off"></label>`;
      let body;
      if (mode === 'groups') {
        const gs = priceGroups(st.products, byId).filter((g) => !q || (g.label + ' ' + g.where).toLowerCase().includes(q));
        body = `<p class="muted small-text" style="margin-bottom:8px">Misma marca, presentación y tamaño van juntos (el color, el código y el volumen no cuentan). Escribe el precio y pulsa «Aplicar a todos», o pulsa «Elegir» para marcar solo los que quieras (por ejemplo, dejar fuera los rojos).</p>
          <div class="list">${gs.map((g) => {
    const uniform = g.known.length === 1 && !g.missing;
    const state = uniform ? `Todos a ${esc(money(g.known[0]))}`
      : g.known.length ? `Precios distintos: ${esc(money(g.known[0]))}${g.known.length > 1 ? ' – ' + esc(money(g.known[g.known.length - 1])) : ''}${g.missing ? ` · ${g.missing} sin precio` : ''}`
        : 'Sin precio';
    const isOpen = open.has(g.key);
    return `<div class="cat-row" data-k="${esc(g.key)}" style="flex-wrap:wrap;gap:8px">
          <div class="cat-main" style="flex:1 1 100%"><b>${esc(g.label)}</b><span class="muted">${esc(g.where)} · ${g.items.length} producto${g.items.length === 1 ? '' : 's'} · ${esc(state)}</span></div>
          <input class="pg-in pg-g" inputmode="decimal" autocomplete="off" aria-label="Precio (${esc(cur)}) para ${esc(g.label)}" placeholder="Precio" value="${uniform ? esc(Inventory.fmtNum(g.known[0])) : ''}" style="flex:1 1 90px;min-width:0">
          <button type="button" class="btn small" data-a="apply-all">${isOpen ? 'Aplicar a los marcados' : 'Aplicar a todos'}</button>
          <button type="button" class="btn small secondary" data-a="toggle">${isOpen ? 'Ocultar' : 'Elegir…'}</button>
          ${isOpen ? `<div style="flex:1 1 100%;border-top:1px solid var(--line,#ddd);margin-top:4px">${g.items.map((p) => prodRow(p, !unchecked.has(p.id), 'data-g')).join('')}</div>` : ''}</div>`;
  }).join('') || '<div class="empty"><p>No hay grupos que coincidan.</p></div>'}</div>`;
      } else {
        const list = st.products.filter((p) => !p.archived && (!q || (pTxt(p) + ' ' + (p.brand || '')).toLowerCase().includes(q)));
        const groups = new Map();
        for (const p of list) { const c = byId.get(p.subcategoryId) || byId.get(p.categoryId); const k = c ? c.id : ''; if (!groups.has(k)) groups.set(k, { c, items: [] }); groups.get(k).items.push(p); }
        const arr = [...groups.values()].sort((x, y) => ((x.c && x.c.name) || '').localeCompare((y.c && y.c.name) || '', 'es'));
        const n = freeSel.size;
        body = `<p class="muted small-text" style="margin-bottom:8px">Marca los productos que quieras (de cualquier marca o categoría), escribe el precio y aplícalo. Usa el buscador para encontrarlos rápido.</p>
          <div style="display:flex;gap:6px;margin-bottom:6px"><button type="button" class="btn small secondary" data-a="sel-visible">Marcar los visibles (${list.length})</button><button type="button" class="btn small secondary" data-a="sel-none">Quitar marcas</button></div>
          ${arr.map((g) => `<div style="margin:8px 0 2px"><b>${esc(g.c ? g.c.name : 'Sin categoría')}</b></div>${g.items.map((p) => prodRow(p, freeSel.has(p.id), 'data-f')).join('')}`).join('') || '<div class="empty"><p>No hay productos que coincidan.</p></div>'}
          <div style="position:sticky;bottom:0;background:var(--bg,#fff);padding:8px 0"><span class="muted small-text" id="pg-count">${n} marcado${n === 1 ? '' : 's'}</span>${priceBar('pg-free')}</div>`;
      }
      d.body.innerHTML = head + body;
      const inp = d.body.querySelector('#pg-q');
      inp.addEventListener('input', () => { q = inp.value.trim().toLowerCase(); const pos = inp.selectionStart; render(); const nn = d.body.querySelector('#pg-q'); nn.focus(); nn.setSelectionRange(pos, pos); });
    };
    render();

    const run = async (ids, raw, btn, mixedMsg) => {
      try {
        if (!ids.length) { UI.toast('No hay productos marcados.', 'error'); return; }
        if (String(raw).trim() === '') { UI.toast('Escribe un precio.', 'error'); return; }
        const prices = new Set(ids.map((id) => { const p = st.products.find((x) => x.id === id); return p && p.price !== null && p.price !== undefined ? p.price : null; }));
        const hasOther = [...prices].some((x) => x !== null);
        if (mixedMsg && hasOther && prices.size > 1) {
          const ok = await UI.confirm({ title: 'Cambiar precios', message: `Estos ${ids.length} productos tienen precios distintos. Todos pasarán a ${String(raw).trim()} ${cur}.`, okLabel: 'Aplicar' });
          if (!ok) return;
        }
        btn.disabled = true;
        const r = await Inventory.setPrices(ids, raw);
        await App.refresh();
        UI.toast(r.changed ? `Precio actualizado en ${r.changed} producto${r.changed === 1 ? '' : 's'}.` : 'Ya tenían ese precio.', 'ok');
        render();
      } catch (err) { btn.disabled = false; UI.toast(DB.friendlyError(err), 'error'); }
    };
    d.body.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('input[data-g]')) { if (t.checked) unchecked.delete(t.value); else unchecked.add(t.value); }
      else if (t.matches('input[data-f]')) {
        if (t.checked) freeSel.add(t.value); else freeSel.delete(t.value);
        const el = d.body.querySelector('#pg-count'); if (el) el.textContent = `${freeSel.size} marcado${freeSel.size === 1 ? '' : 's'}`;
      }
    });
    d.body.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-a]');
      if (!b || b.disabled) return;
      const a = b.dataset.a;
      if (a === 'mode-groups' || a === 'mode-free') { mode = a === 'mode-free' ? 'free' : 'groups'; q = ''; render(); return; }
      if (a === 'sel-none') { freeSel.clear(); render(); return; }
      if (a === 'sel-visible') { d.body.querySelectorAll('input[data-f]').forEach((i) => freeSel.add(i.value)); render(); return; }
      const row = b.closest('[data-k]');
      if (a === 'toggle') { const k = row.dataset.k; if (open.has(k)) open.delete(k); else open.add(k); render(); return; }
      if (a === 'apply-all') {
        const g = priceGroups(st.products, byIdCats()).find((x) => x.key === row.dataset.k);
        if (!g) return;
        const ids = g.items.filter((p) => !open.has(g.key) || !unchecked.has(p.id)).map((p) => p.id);
        await run(ids, row.querySelector('.pg-g').value, b, true);
      } else if (a === 'apply-sel') {
        await run([...freeSel], d.body.querySelector('.pg-free').value, b, true);
      }
    });
    d.foot.addEventListener('click', (e) => { if (e.target.closest('[data-a=close]')) d.close(); });
  }

  globalThis.Categories = {
    NAME_MAX, sortCategories, rootsOf, childrenOf,
    create, rename, move, setGeneralPrice, remove, moveAllProducts,
    productCount, resolvePrice, pathNames, pathText,
    askTarget, openManager, openPriceGroups, priceGroups, setLine, setHidden, suggestLine, lineDialog, quickNew,
  };
})();
