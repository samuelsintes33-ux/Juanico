'use strict';
/* inventory.js — Productos, existencias y movimientos.
   Toda operación que cambia existencias se hace en UNA transacción:
   se valida, se actualiza la cantidad y se guarda el movimiento, o no se hace nada. */
(function () {
  const { AppError, DB } = globalThis;
  const MOVEMENT_TYPES = ['entrada', 'salida', 'ajuste', 'baja'];
  /* Motivos de baja integrados. Se pueden añadir otros en Configuración. «Ajuste de inventario» se hace con «Ajustar existencia». */
  const BAJA_REASONS = ['Pérdida', 'Producto dañado', 'Retiro de mercancía'];
  const LIMITS = { name: 120, brand: 60, code: 60, unit: 20, notes: 1000, note: 300, color: 60, presentation: 80, capacity: 60, fieldName: 40, fieldValue: 300, maxFields: 30 };
  const R = (r) => DB.req(r);
  let lastTs = 0;

  /* Marca de tiempo estrictamente creciente: el orden del historial nunca es ambiguo. */
  function nextTs() {
    const n = Date.now();
    lastTs = n > lastTs ? n : lastTs + 1;
    return lastTs;
  }

  function norm(s) {
    return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  }
  const round6 = (n) => Math.round((n + Number.EPSILON) * 1e6) / 1e6;
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  function fmtNum(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '';
    return Number(n).toLocaleString('es', { useGrouping: false, maximumFractionDigits: 3 });
  }
  function fmtSigned(n) {
    if (n === null || n === undefined) return '';
    const s = fmtNum(Math.abs(n));
    return (n > 0 ? '+' : n < 0 ? '−' : '') + s;
  }

  /* Unidad en singular o plural según la cantidad: «1 tubo», «12 tubos», «1 unidad».
     Solo se singulariza una palabra suelta en plural; símbolos como ml, kg o L no cambian. */
  function singularUnit(u) {
    if (!/^[A-Za-zÁÉÍÓÚáéíóúÑñ]{4,}$/.test(u)) return u;
    if (/dades$/i.test(u)) return u.slice(0, -2);
    if (/s$/i.test(u)) return u.slice(0, -1);
    return u;
  }
  function unitText(unit, q) {
    const u = String(unit == null ? '' : unit).trim();
    if (!u) return Math.abs(q) === 1 ? 'unidad' : 'unidades';
    return Math.abs(q) === 1 ? singularUnit(u) : u;
  }
  const qtyText = (q, unit) => `${fmtNum(q)} ${unitText(unit, q)}`;

  /* Interpreta texto numérico: vacío ≠ 0. Acepta coma o punto decimal. */
  function parseDecimal(raw) {
    if (raw === null || raw === undefined) return { empty: true };
    if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw } : { invalid: true };
    const s = String(raw).trim().replace(/\s/g, '').replace(',', '.');
    if (s === '') return { empty: true };
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return { invalid: true };
    const v = Number(s);
    return Number.isFinite(v) ? { value: v } : { invalid: true };
  }

  const fail = (field, msg) => { throw new AppError('VALIDATION', msg, { field }); };

  function cleanText(v, max, field, label, required) {
    const s = (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();
    if (required && !s) fail(field, `${label} es obligatorio.`);
    if (s.length > max) fail(field, `${label} no puede tener más de ${max} caracteres.`);
    return s;
  }

  /* Campos personalizados: lista de { name, value }. Se descartan las filas totalmente vacías.
     Un valor vacío es válido: significa «sin definir / pendiente de confirmar». */
  function cleanFields(list) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) fail('fields', 'Los campos personalizados no son válidos.');
    const out = [];
    const seen = new Set();
    for (const f of list) {
      const name = cleanText(f && f.name, LIMITS.fieldName, 'fields', 'El nombre del campo', false);
      const value = cleanText(f && f.value, LIMITS.fieldValue, 'fields', `El valor del campo «${name}»`, false);
      if (!name && !value) continue;
      if (!name) fail('fields', 'Escribe el nombre del campo o quita la fila vacía.');
      const key = norm(name);
      if (seen.has(key)) fail('fields', `El campo «${name}» está repetido.`);
      seen.add(key);
      out.push({ name, value });
    }
    if (out.length > LIMITS.maxFields) fail('fields', `Puedes tener como máximo ${LIMITS.maxFields} campos personalizados.`);
    return out;
  }

  /* Valida y normaliza los datos de un producto. La cantidad solo se admite al crear. */
  function validateProductInput(input, creating) {
    const c = {};
    c.name = cleanText(input.name, LIMITS.name, 'name', 'El nombre del producto', true);
    c.brand = cleanText(input.brand, LIMITS.brand, 'brand', 'La marca', false);
    c.code = cleanText(input.code, LIMITS.code, 'code', 'El código', false);
    c.unit = cleanText(input.unit, LIMITS.unit, 'unit', 'La unidad', false);
    c.color = cleanText(input.color, LIMITS.color, 'color', 'El color', false);
    c.presentation = cleanText(input.presentation, LIMITS.presentation, 'presentation', 'La presentación', false);
    c.capacity = cleanText(input.capacity, LIMITS.capacity, 'capacity', 'La capacidad', false);
    c.fields = cleanFields(input.fields);
    c.quantityStatus = input.quantityStatus === 'estimated' ? 'estimated' : 'confirmed';
    const notes = (input.notes == null ? '' : String(input.notes)).trim();
    if (notes.length > LIMITS.notes) fail('notes', `Las notas no pueden tener más de ${LIMITS.notes} caracteres.`);
    c.notes = notes;
    c.hideInLists = !!input.hideInLists;

    const pr = parseDecimal(input.price);
    if (pr.invalid) fail('price', 'El precio debe ser un número válido (por ejemplo 500 o 12,50).');
    if (pr.empty) c.price = null;
    else {
      if (pr.value < 0) fail('price', 'El precio no puede ser negativo.');
      if (pr.value > 1e9) fail('price', 'El precio es demasiado grande.');
      c.price = round2(pr.value);
    }

    c.quantity = null;
    if (creating) {
      const q = parseDecimal(input.quantity);
      if (q.invalid) fail('quantity', 'La cantidad debe ser un número válido (puedes usar decimales).');
      if (!q.empty) {
        if (q.value < 0) fail('quantity', 'La cantidad no puede ser negativa.');
        if (q.value > 1e9) fail('quantity', 'La cantidad es demasiado grande.');
        c.quantity = round6(q.value);
      }
    }

    c.categoryId = input.categoryId ? String(input.categoryId) : null;
    c.subcategoryId = input.subcategoryId ? String(input.subcategoryId) : null;
    if (c.subcategoryId && !c.categoryId) fail('categoryId', 'Elige primero la categoría de la subcategoría.');
    return c;
  }

  /* La subcategoría debe existir y pertenecer a la categoría indicada. */
  async function checkCategoryRefs(S, categoryId, subcategoryId) {
    if (!categoryId) return;
    const cat = await R(S.categories.get(categoryId));
    if (!cat || cat.parentId) throw new AppError('VALIDATION', 'La categoría elegida ya no existe.', { field: 'categoryId' });
    if (subcategoryId) {
      const sub = await R(S.categories.get(subcategoryId));
      if (!sub || sub.parentId !== categoryId) {
        throw new AppError('VALIDATION', 'La subcategoría elegida no pertenece a esa categoría.', { field: 'subcategoryId' });
      }
    }
  }

  async function snapshotNames(S, product) {
    let categoryName = '';
    let subcategoryName = '';
    if (product.categoryId) {
      const c = await R(S.categories.get(product.categoryId));
      if (c) categoryName = c.name;
    }
    if (product.subcategoryId) {
      const s = await R(S.categories.get(product.subcategoryId));
      if (s) subcategoryName = s.name;
    }
    return { categoryName, subcategoryName };
  }

  /* El historial guarda una "foto" del producto para identificarlo aunque cambie o se archive. */
  async function buildMovement(S, product, f) {
    const names = await snapshotNames(S, product);
    return {
      id: f.id,
      productId: product.id,
      productName: product.name,
      brand: product.brand || '',
      code: product.code || '',
      categoryName: names.categoryName,
      subcategoryName: names.subcategoryName,
      type: f.type,
      quantity: f.quantity,
      before: f.before,
      after: f.after,
      unit: product.unit || '',
      note: f.note || '',
      initial: !!f.initial,
      estimated: !!f.estimated,
      orderId: f.orderId || null,
      price: typeof f.price === 'number' && Number.isFinite(f.price) ? f.price : null,
      party: f.party || '',
      reason: f.reason || '',
      discrepancy: !!f.discrepancy,
      resolved: !!f.resolved,
      held: !!f.held,
      heldId: f.heldId || null,
      occurredAt: typeof f.occurredAt === 'number' ? f.occurredAt : null,
      createdAt: f.createdAt,
    };
  }

  /* ---------------- Productos ---------------- */

  /* photo: { blob, thumb } opcional (ya procesada). input.id permite crear sin duplicar si se repite la acción. */
  async function createProduct(input, photo) {
    const c = validateProductInput(input, true);
    const id = input.id || DB.uuid();
    const now = nextTs();
    return DB.tx(['products', 'categories', 'movements', 'photos'], 'readwrite', async (S) => {
      const existing = await R(S.products.get(id));
      if (existing) return { product: existing, duplicate: true };
      await checkCategoryRefs(S, c.categoryId, c.subcategoryId);
      const product = {
        id, name: c.name, brand: c.brand, code: c.code,
        categoryId: c.categoryId, subcategoryId: c.categoryId ? c.subcategoryId : null,
        color: c.color, presentation: c.presentation, capacity: c.capacity, fields: c.fields,
        quantity: c.quantity, quantityStatus: c.quantity !== null ? c.quantityStatus : 'confirmed',
        unit: c.unit, price: c.price, notes: c.notes, hideInLists: c.hideInLists,
        hasPhoto: !!photo, thumb: photo ? photo.thumb : null, photoUpdatedAt: photo ? now : null,
        archived: false, archivedAt: null, createdAt: now, updatedAt: now,
      };
      await R(S.products.put(product));
      if (photo) {
        await R(S.photos.put({ productId: id, blob: photo.blob, type: photo.blob.type || 'image/jpeg', width: photo.width || 0, height: photo.height || 0, updatedAt: now }));
      }
      if (c.quantity !== null) {
        /* La existencia inicial queda registrada como ajuste: el historial siempre explica la cantidad. */
        const mv = await buildMovement(S, product, {
          id: DB.uuid(), type: 'ajuste', quantity: null, before: null, after: c.quantity,
          note: 'Existencia inicial', initial: true, estimated: product.quantityStatus === 'estimated', createdAt: nextTs(),
        });
        await R(S.movements.put(mv));
      }
      return { product };
    });
  }

  /* photoChange: undefined = conservar, null = quitar, {blob, thumb} = reemplazar. La cantidad NO se edita aquí. */
  async function updateProduct(id, input, photoChange) {
    const c = validateProductInput(input, false);
    return DB.tx(['products', 'categories', 'photos'], 'readwrite', async (S) => {
      const p = await R(S.products.get(id));
      if (!p) throw new AppError('NOT_FOUND', 'El producto ya no existe.');
      await checkCategoryRefs(S, c.categoryId, c.subcategoryId);
      const now = Date.now();
      p.name = c.name; p.brand = c.brand; p.code = c.code; p.unit = c.unit; p.price = c.price; p.notes = c.notes; p.hideInLists = c.hideInLists;
      p.color = c.color; p.presentation = c.presentation; p.capacity = c.capacity; p.fields = c.fields;
      p.categoryId = c.categoryId;
      p.subcategoryId = c.categoryId ? c.subcategoryId : null;
      p.updatedAt = now;
      await applyPhotoChange(S, p, photoChange, now);
      await R(S.products.put(p));
      return p;
    });
  }

  async function applyPhotoChange(S, p, photoChange, now) {
    if (photoChange === undefined) return;
    if (photoChange === null) {
      await R(S.photos.delete(p.id));
      p.hasPhoto = false; p.thumb = null; p.photoUpdatedAt = null;
    } else {
      await R(S.photos.put({ productId: p.id, blob: photoChange.blob, type: photoChange.blob.type || 'image/jpeg', width: photoChange.width || 0, height: photoChange.height || 0, updatedAt: now }));
      p.hasPhoto = true; p.thumb = photoChange.thumb; p.photoUpdatedAt = now;
    }
  }

  /* Cambia los mismos datos en varios productos a la vez (nunca el nombre ni el color).
     changes: { brand, presentation, capacity, unit, price, notes, category:{categoryId,subcategoryId} } — solo las claves presentes. */
  async function bulkUpdate(ids, changes) {
    const keys = ['brand', 'presentation', 'capacity', 'unit', 'price', 'notes'].filter((k) => k in changes);
    const moveCat = changes.category && changes.category.categoryId !== undefined;
    if (!ids.length) throw new AppError('VALIDATION', 'No hay productos elegidos.');
    if (!keys.length && !moveCat) throw new AppError('VALIDATION', 'No marcaste ningún dato para cambiar.');
    return DB.tx(['products', 'categories'], 'readwrite', async (S) => {
      let n = 0; const now = Date.now();
      if (moveCat) await checkCategoryRefs(S, changes.category.categoryId || null, changes.category.subcategoryId || null);
      for (const id of ids) {
        const p = await R(S.products.get(id));
        if (!p) continue;
        const input = { name: p.name, brand: p.brand, code: p.code, unit: p.unit, color: p.color, presentation: p.presentation, capacity: p.capacity, fields: p.fields, notes: p.notes, hideInLists: p.hideInLists, price: p.price, categoryId: p.categoryId, subcategoryId: p.subcategoryId };
        for (const k of keys) input[k] = changes[k];
        if (moveCat) { input.categoryId = changes.category.categoryId || null; input.subcategoryId = changes.category.subcategoryId || null; }
        const c = validateProductInput(input, false);
        for (const k of keys) p[k] = c[k];
        if (moveCat) { p.categoryId = c.categoryId; p.subcategoryId = c.categoryId ? c.subcategoryId : null; }
        p.updatedAt = now;
        await R(S.products.put(p));
        n++;
      }
      return { changed: n };
    });
  }

  function setPhoto(id, photoChange) {
    return DB.tx(['products', 'photos'], 'readwrite', async (S) => {
      const p = await R(S.products.get(id));
      if (!p) throw new AppError('NOT_FOUND', 'El producto ya no existe.');
      const now = Date.now();
      await applyPhotoChange(S, p, photoChange, now);
      p.updatedAt = now;
      await R(S.products.put(p));
      return p;
    });
  }

  function setArchived(id, archived) {
    return DB.tx(['products'], 'readwrite', async (S) => {
      const p = await R(S.products.get(id));
      if (!p) throw new AppError('NOT_FOUND', 'El producto ya no existe.');
      p.archived = !!archived;
      p.archivedAt = archived ? Date.now() : null;
      p.updatedAt = Date.now();
      await R(S.products.put(p));
      return p;
    });
  }

  function countMovements(productId) {
    return DB.tx(['movements'], 'readonly', (S) => R(S.movements.index('productId').count(IDBKeyRange.only(productId))));
  }

  /* Sin historial se borra directamente. Con historial hay que decidir expresamente (withHistory)
     y se elimina también el historial de ese producto, para no dejar registros huérfanos. */
  function deleteProduct(id, opts) {
    const withHistory = !!(opts && opts.withHistory);
    return DB.tx(['products', 'movements', 'photos'], 'readwrite', async (S) => {
      const p = await R(S.products.get(id));
      if (!p) return { deleted: false, movements: 0 };
      const keys = await R(S.movements.index('productId').getAllKeys(IDBKeyRange.only(id)));
      if (keys.length && !withHistory) {
        throw new AppError('HAS_HISTORY', 'Este producto tiene movimientos en el historial. Archívalo para conservarlos.');
      }
      for (const k of keys) await R(S.movements.delete(k));
      await R(S.photos.delete(id));
      await R(S.products.delete(id));
      return { deleted: true, movements: keys.length };
    });
  }

  /* Duplicar copia los datos de la ficha. NO copia cantidad (no hay entrada que la respalde) ni foto. */
  function duplicateProduct(id) {
    return DB.tx(['products'], 'readwrite', async (S) => {
      const p = await R(S.products.get(id));
      if (!p) throw new AppError('NOT_FOUND', 'El producto ya no existe.');
      const now = nextTs();
      const copy = {
        ...p, id: DB.uuid(), name: `${p.name} (copia)`.slice(0, LIMITS.name),
        fields: (p.fields || []).map((f) => ({ name: f.name, value: f.value })),
        quantity: null, quantityStatus: 'confirmed', hasPhoto: false, thumb: null, photoUpdatedAt: null,
        archived: false, archivedAt: null, createdAt: now, updatedAt: now,
      };
      await R(S.products.put(copy));
      return copy;
    });
  }

  function moveProducts(ids, categoryId, subcategoryId) {
    return DB.tx(['products', 'categories'], 'readwrite', async (S) => {
      await checkCategoryRefs(S, categoryId || null, categoryId ? subcategoryId || null : null);
      let n = 0;
      for (const id of ids) {
        const p = await R(S.products.get(id));
        if (!p) continue;
        p.categoryId = categoryId || null;
        p.subcategoryId = categoryId ? subcategoryId || null : null;
        p.updatedAt = Date.now();
        await R(S.products.put(p));
        n++;
      }
      return n;
    });
  }

  /* ---------------- Existencias ---------------- */

  /* input: { productId, type, amount | newQuantity, quantityStatus, note, opId }
     opId identifica la operación: si llega repetida (doble pulsación) no se duplica.
     quantityStatus ('confirmed' | 'estimated') solo se usa en los ajustes: una entrada o una salida
     no cambian si la cantidad es confirmada o aproximada. */
  async function registerMovement(input) {
    const type = input.type;
    if (!MOVEMENT_TYPES.includes(type)) throw new AppError('VALIDATION', 'Tipo de movimiento no válido.');
    const opId = input.opId || DB.uuid();
    let note = String(input.note || '').trim().slice(0, LIMITS.note);
    const wantedStatus = input.quantityStatus === 'estimated' ? 'estimated' : input.quantityStatus === 'confirmed' ? 'confirmed' : null;
    let amount = null;
    let newQty = null;
    if (type === 'ajuste') {
      const p = parseDecimal(input.newQuantity);
      if (p.empty) fail('amount', 'Escribe la cantidad correcta. Si todavía no la conoces, no hace falta ajustar.');
      if (p.invalid) fail('amount', 'La cantidad debe ser un número válido (puedes usar decimales).');
      if (p.value < 0) fail('amount', 'La cantidad corregida no puede ser negativa.');
      if (p.value > 1e9) fail('amount', 'La cantidad es demasiado grande.');
      newQty = round6(p.value);
    } else {
      const p = parseDecimal(input.amount);
      if (p.empty) fail('amount', 'Escribe la cantidad.');
      if (p.invalid) fail('amount', 'La cantidad debe ser un número válido (puedes usar decimales).');
      if (p.value <= 0) fail('amount', 'La cantidad debe ser mayor que cero.');
      if (p.value > 1e9) fail('amount', 'La cantidad es demasiado grande.');
      amount = round6(p.value);
    }

    return DB.tx(['products', 'categories', 'movements', 'settings'], 'readwrite', async (S) => {
      const dup = await R(S.movements.get(opId));
      if (dup) return { movement: dup, duplicate: true };
      const product = await R(S.products.get(input.productId));
      if (!product) throw new AppError('NOT_FOUND', 'El producto ya no existe.');
      if (product.archived) throw new AppError('ARCHIVED', 'Este producto está archivado. Restáuralo para registrar movimientos.');

      const before = product.quantity === undefined ? null : product.quantity;
      const beforeStatus = product.quantityStatus === 'estimated' ? 'estimated' : 'confirmed';
      let afterStatus = beforeStatus;
      let after;
      let qty;
      if (type === 'entrada' || type === 'salida') {
        if (before === null) {
          throw new AppError('UNKNOWN_QTY', 'La existencia de este producto todavía no está registrada. Primero establécela con «Ajustar existencia».');
        }
        if (type === 'entrada') {
          after = round6(before + amount);
        } else {
          after = round6(before - amount);
          if (after < 0) {
            const row = await R(S.settings.get('allowOversell'));
            if (!(row && row.value === true)) {
              throw new AppError('INSUFFICIENT', `No hay suficientes existencias: solo hay ${fmtNum(before)} y quieres sacar ${fmtNum(amount)}.`, { field: 'amount' });
            }
          }
        }
        qty = amount;
      } else {
        after = newQty;
        qty = before === null ? null : round6(after - before);
        afterStatus = wantedStatus || (before === null ? 'confirmed' : beforeStatus);
        if (before !== null && qty === 0 && afterStatus === beforeStatus) {
          throw new AppError('NO_CHANGE', `La existencia ya es ${fmtNum(before)}; no hay nada que ajustar. Si solo quieres cambiar entre «confirmada» y «aproximada», cambia esa opción.`, { field: 'amount' });
        }
        if (!note && before !== null && afterStatus !== beforeStatus) {
          note = afterStatus === 'estimated' ? 'Cantidad marcada como aproximada' : 'Cantidad confirmada';
        }
      }

      const mv = await buildMovement(S, product, { id: opId, type, quantity: qty, before, after, note, estimated: afterStatus === 'estimated', createdAt: nextTs() });
      await R(S.movements.put(mv));
      product.quantity = after;
      product.quantityStatus = afterStatus;
      product.updatedAt = Date.now();
      await R(S.products.put(product));
      return { movement: mv, product };
    });
  }

  /* Pedido: varias entradas o salidas a la vez, en UNA transacción (todo o nada).
     input: { type:'entrada'|'salida', items:[{productId, amount}], party, note, opId }
     opId identifica el pedido: si llega repetido (doble pulsación) no se duplica. */
  async function registerBatch(input) {
    const type = input.type;
    if (type !== 'entrada' && type !== 'salida' && type !== 'baja') throw new AppError('VALIDATION', 'Tipo de pedido no válido.');
    const opId = input.opId || DB.uuid();
    const party = String(input.party || '').trim().slice(0, 80);
    const note = String(input.note || '').trim().slice(0, LIMITS.note);
    const reason = type === 'baja' ? String(input.reason || '').trim().slice(0, 60) : '';
    if (type === 'baja' && !reason) throw new AppError('VALIDATION', 'Elige el motivo de la baja.', { field: 'reason' });
    const occurredAt = type === 'baja' && typeof input.occurredAt === 'number' && Number.isFinite(input.occurredAt) ? input.occurredAt : null;
    const merged = new Map();
    const prices = new Map();
    for (const it of input.items || []) {
      if (type === 'salida' && it.price !== null && it.price !== undefined && it.price !== '') {
        const pp = Number(it.price);
        if (!Number.isFinite(pp) || pp < 0 || pp > 1e9) throw new AppError('VALIDATION', 'Hay un precio no válido en el carrito.');
        prices.set(it.productId, round2(pp));
      }
      const p = parseDecimal(it.amount);
      if (p.empty || p.invalid || p.value <= 0 || p.value > 1e9) throw new AppError('VALIDATION', 'Hay un producto con una cantidad no válida. Revisa el carrito.');
      merged.set(it.productId, round6((merged.get(it.productId) || 0) + p.value));
    }
    if (!merged.size) throw new AppError('VALIDATION', 'El carrito está vacío.');
    return DB.tx(['products', 'categories', 'movements', 'settings'], 'readwrite', async (S) => {
      const first = await R(S.movements.get(`${opId}:0`));
      if (first) return { duplicate: true, movements: [first], orderId: opId };
      const row = await R(S.settings.get('allowOversell'));
      const oversell = !!(row && row.value === true);
      const work = [];
      const problems = [];
      for (const [productId, amount] of merged) {
        const product = await R(S.products.get(productId));
        if (!product) throw new AppError('NOT_FOUND', 'Un producto del carrito ya no existe. Quítalo y vuelve a intentarlo.');
        if (product.archived) throw new AppError('ARCHIVED', `«${product.name}» está archivado. Quítalo del carrito.`);
        const before = product.quantity === undefined ? null : product.quantity;
        if (before === null) {
          if (type === 'entrada') throw new AppError('UNKNOWN_QTY', `«${product.name}» no tiene existencia registrada. Establécela primero con «Ajustar existencia».`);
          problems.push(`«${product.name}»: la existencia no está confirmada`);
          work.push({ product, amount, before, after: null, discrepancy: true });
          continue;
        }
        const after = type === 'entrada' ? round6(before + amount) : round6(before - amount);
        if (after < 0 && !oversell) {
          problems.push(`«${product.name}»: solo hay ${fmtNum(before)} y se retiran ${fmtNum(amount)}`);
          work.push({ product, amount, before, after: before, discrepancy: true });
          continue;
        }
        work.push({ product, amount, before, after });
      }
      if (problems.length && !input.allowDiscrepancy) {
        throw new AppError('DISCREPANCY', `Hay productos sin existencia suficiente o sin confirmar:\n${problems.join('\n')}`, { discrepancy: true, problems });
      }
      const out = [];
      let i = 0;
      for (const w of work) {
        const mv = await buildMovement(S, w.product, {
          id: `${opId}:${i++}`, type, quantity: w.amount, before: w.before, after: w.after, note,
          estimated: w.product.quantityStatus === 'estimated', orderId: opId, party, reason, occurredAt,
          discrepancy: !!w.discrepancy, resolved: false,
          price: type === 'salida' && prices.has(w.product.id) ? prices.get(w.product.id) : null, createdAt: nextTs(),
        });
        await R(S.movements.put(mv));
        if (!w.discrepancy) {
          w.product.quantity = w.after;
          w.product.updatedAt = Date.now();
          await R(S.products.put(w.product));
        }
        out.push(mv);
      }
      return { movements: out, orderId: opId, discrepancies: out.filter((m) => m.discrepancy).length };
    });
  }

  /* Discrepancia: el movimiento se guardó pero NO cambió la existencia (porque no estaba confirmada o no alcanzaba).
     Cuando se revisa y se corrige con un Ajuste, se marca como revisada. */
  function resolveDiscrepancy(id, note) {
    const clean = String(note || '').trim().slice(0, LIMITS.note);
    return DB.tx(['movements'], 'readwrite', async (S) => {
      const m = await R(S.movements.get(id));
      if (!m) throw new AppError('NOT_FOUND', 'El movimiento ya no existe.');
      if (!m.discrepancy) throw new AppError('VALIDATION', 'Este movimiento no tiene discrepancia.');
      m.resolved = true;
      m.resolvedAt = Date.now();
      if (clean) m.note = m.note ? `${m.note} · Revisión: ${clean}` : `Revisión: ${clean}`;
      await R(S.movements.put(m));
      return m;
    });
  }

  function pendingDiscrepancies() {
    return DB.tx(['movements'], 'readonly', async (S) => (await R(S.movements.getAll())).filter((m) => m.discrepancy && !m.resolved));
  }

  /* Resumen de bajas: cuánto se perdió o retiró, de qué producto y por qué motivo.
     Las bajas con discrepancia no se suman (no cambiaron la existencia): se cuentan aparte. */
  function summarizeBajas(filter) {
    const f = filter || {};
    return DB.tx(['movements'], 'readonly', async (S) => {
      const all = (await R(S.movements.getAll())).filter((m) => m.type === 'baja');
      const rows = new Map();
      for (const m of all) {
        const when = m.occurredAt || m.createdAt;
        if (f.from && when < f.from) continue;
        if (f.to && when > f.to) continue;
        if (f.reason && m.reason !== f.reason) continue;
        const key = `${m.productId}|${m.reason}`;
        const r = rows.get(key) || { productId: m.productId, productName: m.productName, unit: m.unit, reason: m.reason, total: 0, count: 0, pending: 0 };
        if (m.discrepancy && !m.resolved) r.pending += m.quantity; else r.total = round6(r.total + m.quantity);
        r.count++;
        rows.set(key, r);
      }
      return [...rows.values()].sort((a, b) => collator.compare(a.productName, b.productName));
    });
  }

  /* Los movimientos no se editan ni se borran (no se podría reconciliar de forma segura las existencias);
     solo se puede corregir la nota. Una equivocación se corrige con un Ajuste. */
  function updateMovementNote(id, note) {
    const clean = String(note || '').trim().slice(0, LIMITS.note);
    return DB.tx(['movements'], 'readwrite', async (S) => {
      const m = await R(S.movements.get(id));
      if (!m) throw new AppError('NOT_FOUND', 'El movimiento ya no existe.');
      m.note = clean;
      await R(S.movements.put(m));
      return m;
    });
  }

  /* filter: { productId, type, from, to (ms), q }. Más recientes primero. */
  function listMovements(filter, limit, offset) {
    const f = filter || {};
    const tokens = norm(f.q).split(/\s+/).filter(Boolean);
    const match = (m) => {
      if (f.productId && m.productId !== f.productId) return false;
      if (f.type && m.type !== f.type) return false;
      if (f.reason && m.reason !== f.reason) return false;
      if (f.discrepancy === 'pending' && !(m.discrepancy && !m.resolved)) return false;
      if (f.orderId && m.orderId !== f.orderId) return false;
      const when = m.occurredAt || m.createdAt;
      if (f.from && when < f.from) return false;
      if (f.to && when > f.to) return false;
      if (tokens.length) {
        const hay = norm(`${m.productName} ${m.brand} ${m.code} ${m.categoryName} ${m.subcategoryName} ${m.note} ${m.party || ''} ${m.reason || ''}`);
        if (!tokens.every((t) => hay.includes(t))) return false;
      }
      return true;
    };
    return DB.tx(['movements'], 'readonly', async (S) => {
      const items = [];
      let skipped = 0;
      await new Promise((resolve, reject) => {
        const r = S.movements.index('createdAt').openCursor(null, 'prev');
        r.onsuccess = () => {
          const cur = r.result;
          if (!cur || items.length > limit) { resolve(); return; }
          if (match(cur.value)) {
            if (skipped < offset) skipped++;
            else items.push(cur.value);
          }
          cur.continue();
        };
        r.onerror = () => reject(r.error);
      });
      const hasMore = items.length > limit;
      if (hasMore) items.pop();
      return { items, hasMore };
    });
  }

  /* ---------------- Búsqueda y orden (datos ya cargados en memoria) ---------------- */

  const searchCache = new WeakMap();
  function searchText(p) {
    let s = searchCache.get(p);
    if (s === undefined) {
      s = norm(`${p.name} ${p.brand} ${p.code} ${p.color || ''}`);
      searchCache.set(p, s);
    }
    return s;
  }
  const collator = new Intl.Collator('es', { sensitivity: 'base', numeric: true });

  /* f: { query, categoryId ('' todas, '__none' sin categoría, id), subcategoryId, status, sort } */
  function filterProducts(products, f, catById) {
    const tokens = norm(f.query).split(/\s+/).filter(Boolean);
    const out = products.filter((p) => {
      if (f.status === 'active' && p.archived) return false;
      if (f.status === 'archived' && !p.archived) return false;
      if (f.categoryId === '__none') { if (p.categoryId) return false; }
      else if (f.categoryId && p.categoryId !== f.categoryId) return false;
      if (f.subcategoryId && p.subcategoryId !== f.subcategoryId) return false;
      if (tokens.length) {
        const hay = searchText(p);
        for (const t of tokens) if (!hay.includes(t)) return false;
      }
      return true;
    });
    const order = (id) => {
      const c = id ? catById.get(id) : null;
      return c ? c.order : Infinity;
    };
    switch (f.sort) {
      case 'brand':
        out.sort((a, b) => (!a.brand - !b.brand) || collator.compare(a.brand, b.brand) || collator.compare(a.name, b.name));
        break;
      case 'category':
        out.sort((a, b) => (order(a.categoryId) - order(b.categoryId)) || (order(a.subcategoryId) - order(b.subcategoryId)) || collator.compare(a.name, b.name));
        break;
      case 'created':
        out.sort((a, b) => b.createdAt - a.createdAt);
        break;
      default:
        out.sort((a, b) => collator.compare(a.name, b.name));
    }
    return out;
  }

  /* Producto activo con el mismo nombre, marca y código (aviso de posible duplicado). */
  function findSimilar(products, data, excludeId) {
    const n = norm(data.name);
    const b = norm(data.brand);
    const c = norm(data.code);
    return products.find((p) => p.id !== excludeId && !p.archived && norm(p.name) === n && norm(p.brand) === b && norm(p.code) === c) || null;
  }

  /* ---------------- Pedidos apartados ----------------
     Un pedido apartado descuenta las existencias YA (los productos salen del almacén y quedan reservados
     para ese cliente), pero todavía no se factura. Se puede seguir editando (sumar o restar) y al final se
     factura o se cancela (los productos vuelven al almacén). Todo en una sola transacción. */
  async function saveHeldOrder(input) {
    const id = input.id || DB.uuid();
    const opId = input.opId || DB.uuid();
    const wanted = new Map();
    for (const [pid, raw] of Object.entries(input.items || {})) {
      const p = parseDecimal(raw);
      if (p.empty || p.invalid || p.value < 0 || p.value > 1e9) throw new AppError('VALIDATION', 'Hay un producto con una cantidad no válida. Revisa el pedido.');
      if (p.value > 0) wanted.set(pid, round6(p.value));
    }
    if (!wanted.size) throw new AppError('VALIDATION', 'El pedido está vacío. Si quieres anularlo, usa «Cancelar pedido».');
    const prices = {};
    for (const [pid, v] of Object.entries(input.prices || {})) { const n = Number(v); if (wanted.has(pid) && Number.isFinite(n) && n >= 0 && n <= 1e9) prices[pid] = round2(n); }
    const party = String(input.party || '').trim().slice(0, 80);
    const note = String(input.note || '').trim().slice(0, LIMITS.note);
    return DB.tx(['products', 'categories', 'movements', 'settings'], 'readwrite', async (S) => {
      const row = await R(S.settings.get('heldOrders'));
      const list = Array.isArray(row && row.value) ? row.value.slice() : [];
      let order = list.find((o) => o.id === id);
      if (order && order.status !== 'apartado') throw new AppError('HELD_CLOSED', 'Este pedido ya fue facturado o cancelado y no se puede editar.');
      if (await R(S.movements.get(`${opId}:0`))) return { duplicate: true, order, changed: 0 };
      const cur = new Map();
      for (const m of await R(S.movements.getAll())) {
        if (m.held && m.heldId === id) cur.set(m.productId, round6((cur.get(m.productId) || 0) + (m.type === 'salida' ? m.quantity : -m.quantity)));
      }
      const orow = await R(S.settings.get('allowOversell'));
      const oversell = !!(orow && orow.value === true);
      const work = []; const problems = [];
      for (const pid of new Set([...cur.keys(), ...wanted.keys()])) {
        const delta = round6((wanted.get(pid) || 0) - (cur.get(pid) || 0));
        if (!delta) continue;
        const product = await R(S.products.get(pid));
        if (!product) throw new AppError('NOT_FOUND', 'Un producto del pedido ya no existe.');
        const before = product.quantity === undefined ? null : product.quantity;
        if (delta > 0) {
          if (product.archived) throw new AppError('ARCHIVED', `«${product.name}» está archivado. Quítalo del pedido.`);
          if (before === null) { problems.push(`«${product.name}»: la existencia no está confirmada`); continue; }
          if (round6(before - delta) < 0 && !oversell) { problems.push(`«${product.name}»: solo hay ${fmtNum(before)} y el pedido necesita ${fmtNum(delta)} más`); continue; }
        } else if (before === null) throw new AppError('UNKNOWN_QTY', `«${product.name}» no tiene existencia registrada; no se puede devolver al almacén.`);
        work.push({ product, delta, before });
      }
      if (problems.length) throw new AppError('INSUFFICIENT', `No se puede apartar:\n${problems.join('\n')}`, { problems });
      let i = 0;
      for (const w of work) {
        const type = w.delta > 0 ? 'salida' : 'entrada';
        const qty = Math.abs(w.delta);
        const after = round6(type === 'salida' ? w.before - qty : w.before + qty);
        const mv = await buildMovement(S, w.product, {
          id: `${opId}:${i++}`, type, quantity: qty, before: w.before, after, party,
          note: type === 'salida' ? 'Pedido apartado (aún sin facturar)' : 'Pedido apartado: se devolvió al almacén',
          estimated: w.product.quantityStatus === 'estimated', orderId: id, held: true, heldId: id, createdAt: nextTs(),
        });
        await R(S.movements.put(mv));
        w.product.quantity = after; w.product.updatedAt = Date.now();
        await R(S.products.put(w.product));
      }
      const now = Date.now();
      if (!order) { order = { id, num: list.reduce((a, o) => Math.max(a, o.num || 0), 0) + 1, createdAt: now }; list.push(order); }
      const keptDsp = {}; for (const pid of wanted.keys()) if (order.dispatched && order.dispatched[pid]) keptDsp[pid] = true;
      Object.assign(order, { party, note, items: Object.fromEntries(wanted), prices, status: 'apartado', updatedAt: now, dispatched: keptDsp, dispatchedAt: null });
      await R(S.settings.put({ key: 'heldOrders', value: list }));
      return { order, changed: work.length };
    });
  }

  /* Factura el pedido apartado: los movimientos dejan de estar «apartados» y pasan a ser una salida normal con su precio. */
  function invoiceHeldOrder(id, finalPrices) {
    return DB.tx(['movements', 'settings'], 'readwrite', async (S) => {
      const row = await R(S.settings.get('heldOrders'));
      const list = Array.isArray(row && row.value) ? row.value.slice() : [];
      const order = list.find((o) => o.id === id);
      if (!order) throw new AppError('NOT_FOUND', 'El pedido ya no existe.');
      if (order.status !== 'apartado') throw new AppError('HELD_CLOSED', 'Este pedido ya fue facturado o cancelado.');
      const fp = {};
      for (const [pid, v] of Object.entries(finalPrices || {})) { const n = Number(v); if (Number.isFinite(n) && n >= 0 && n <= 1e9) fp[pid] = round2(n); }
      for (const m of await R(S.movements.getAll())) {
        if (m.heldId !== id || !m.held) continue;
        m.held = false;
        if (m.type === 'salida' && fp[m.productId] !== undefined) m.price = fp[m.productId];
        m.note = m.type === 'salida' ? 'Pedido facturado' : m.note;
        await R(S.movements.put(m));
      }
      if (order.reopened && order.invoicedAt && !order.firstInvoicedAt) order.firstInvoicedAt = order.invoicedAt;
      Object.assign(order, { status: 'facturado', invoicedAt: Date.now(), prices: fp, updatedAt: Date.now() });
      await R(S.settings.put({ key: 'heldOrders', value: list }));
      return order;
    });
  }

  /* Despacho de un pedido apartado: marca qué productos ya se entregaron (no toca existencias ni factura).
     patch: { dispatched?: { productId: true }, done?: boolean } */
  function setHeldDispatch(id, patch) {
    return DB.tx(['settings'], 'readwrite', async (S) => {
      const row = await R(S.settings.get('heldOrders'));
      const list = Array.isArray(row && row.value) ? row.value.slice() : [];
      const order = list.find((o) => o.id === id);
      if (!order) throw new AppError('NOT_FOUND', 'El pedido ya no existe.');
      if (order.status !== 'apartado') throw new AppError('HELD_CLOSED', 'Este pedido ya fue facturado o cancelado.');
      if (patch.dispatched) {
        const d = {}; for (const pid of Object.keys(order.items || {})) if (patch.dispatched[pid]) d[pid] = true;
        order.dispatched = d;
      }
      if (patch.done === true) order.dispatchedAt = Date.now();
      if (patch.done === false) order.dispatchedAt = null;
      order.updatedAt = Date.now();
      await R(S.settings.put({ key: 'heldOrders', value: list }));
      return order;
    });
  }

  /* Cancela el pedido apartado: todo lo apartado vuelve al almacén (queda en el historial). */
  function cancelHeldOrder(id) {
    return DB.tx(['products', 'categories', 'movements', 'settings'], 'readwrite', async (S) => {
      const row = await R(S.settings.get('heldOrders'));
      const list = Array.isArray(row && row.value) ? row.value.slice() : [];
      const order = list.find((o) => o.id === id);
      if (!order) throw new AppError('NOT_FOUND', 'El pedido ya no existe.');
      if (order.status !== 'apartado') throw new AppError('HELD_CLOSED', 'Este pedido ya fue facturado o cancelado.');
      const all = (await R(S.movements.getAll())).filter((m) => m.heldId === id && m.held);
      const cur = new Map();
      for (const m of all) cur.set(m.productId, round6((cur.get(m.productId) || 0) + (m.type === 'salida' ? m.quantity : -m.quantity)));
      const opId = DB.uuid(); let i = 0;
      for (const [pid, qty] of cur) {
        if (qty <= 0) continue;
        const product = await R(S.products.get(pid));
        if (!product) continue;
        const before = product.quantity === undefined || product.quantity === null ? 0 : product.quantity;
        const after = round6(before + qty);
        await R(S.movements.put(await buildMovement(S, product, { id: `${opId}:${i++}`, type: 'entrada', quantity: qty, before, after, party: order.party || '', note: 'Pedido apartado cancelado: vuelve al almacén', estimated: product.quantityStatus === 'estimated', orderId: id, held: false, heldId: id, createdAt: nextTs() })));
        product.quantity = after; product.updatedAt = Date.now();
        await R(S.products.put(product));
      }
      for (const m of all) { m.held = false; await R(S.movements.put(m)); }
      Object.assign(order, { status: 'cancelado', cancelledAt: Date.now(), updatedAt: Date.now() });
      await R(S.settings.put({ key: 'heldOrders', value: list }));
      return order;
    });
  }

  /* Corrección de una factura: el pedido vuelve a «apartado» (sus productos siguen descontados, es decir,
     «reservados» para ese cliente) para poder editarlo y facturarlo de nuevo. No se toca ninguna existencia:
     así nunca se cuenta dos veces. Sirve para facturas hechas desde el carrito y para pedidos ya facturados. */
  function reopenInvoice(orderId) {
    return DB.tx(['movements', 'settings'], 'readwrite', async (S) => {
      const row = await R(S.settings.get('heldOrders'));
      const list = Array.isArray(row && row.value) ? row.value.slice() : [];
      let order = list.find((o) => o.id === orderId);
      const all = (await R(S.movements.getAll())).filter((m) => m.orderId === orderId || m.heldId === orderId);
      const now = Date.now();
      if (order) {
        if (order.status !== 'facturado') throw new AppError('HELD_STATE', order.status === 'apartado' ? 'Este pedido ya está abierto para editar (míralo en «Pedidos»).' : 'Este pedido fue cancelado y no se puede corregir.');
        for (const m of all) { if (m.discrepancy) continue; m.held = true; m.heldId = orderId; await R(S.movements.put(m)); }
        Object.assign(order, { status: 'apartado', reopened: (order.reopened || 0) + 1, updatedAt: now });
        await R(S.settings.put({ key: 'heldOrders', value: list }));
        return { order, skipped: all.filter((m) => m.discrepancy).length };
      }
      const sal = all.filter((m) => m.type === 'salida' && !m.held && !m.heldId);
      const used = sal.filter((m) => !m.discrepancy);
      if (!sal.length) throw new AppError('NOT_FOUND', 'No se encontró esa factura.');
      if (!used.length) throw new AppError('VALIDATION', 'Esta factura solo tiene productos con discrepancia (no descontaron existencias); no hay nada que devolver.');
      const items = {}; const prices = {};
      for (const m of used) {
        items[m.productId] = round6((items[m.productId] || 0) + m.quantity);
        if (typeof m.price === 'number') prices[m.productId] = m.price;
        m.held = true; m.heldId = orderId;
        await R(S.movements.put(m));
      }
      const first = used.slice().sort((a, b) => a.createdAt - b.createdAt)[0];
      const noteRaw = String(first.note || '');
      order = {
        id: orderId, num: list.reduce((a, o) => Math.max(a, o.num || 0), 0) + 1, createdAt: first.createdAt,
        party: first.party || '', note: /^Pedido (facturado|apartado)/.test(noteRaw) ? '' : noteRaw,
        items, prices, status: 'apartado', reopened: 1, invoicedAt: first.createdAt, updatedAt: now,
      };
      list.push(order);
      await R(S.settings.put({ key: 'heldOrders', value: list }));
      return { order, skipped: sal.length - used.length };
    });
  }

  /* Pone el mismo precio a varios productos a la vez (una sola transacción). raw vacío = quitar precio. */
  function setPrices(ids, raw) {
    const pr = parseDecimal(raw);
    if (pr.invalid) throw new AppError('VALIDATION', 'El precio debe ser un número válido (por ejemplo 500 o 12,50).', { field: 'price' });
    let value = null;
    if (!pr.empty) {
      if (pr.value < 0 || pr.value > 1e9) throw new AppError('VALIDATION', 'El precio no es válido.', { field: 'price' });
      value = round2(pr.value);
    }
    return DB.tx(['products'], 'readwrite', async (S) => {
      const now = Date.now();
      let n = 0;
      for (const id of ids) {
        const p = await R(S.products.get(id));
        if (!p || p.archived) continue;
        if ((p.price === undefined ? null : p.price) === value) continue;
        p.price = value; p.updatedAt = now;
        await R(S.products.put(p));
        n++;
      }
      return { changed: n, price: value };
    });
  }

  globalThis.Inventory = {
    saveHeldOrder, invoiceHeldOrder, cancelHeldOrder, reopenInvoice,
    setPrices,
    MOVEMENT_TYPES, BAJA_REASONS, LIMITS,
    norm, fmtNum, fmtSigned, unitText, qtyText, parseDecimal, round2, round6, nextTs, collator,
    validateProductInput, createProduct, updateProduct, bulkUpdate, setHeldDispatch, setPhoto, setArchived,
    deleteProduct, duplicateProduct, moveProducts, countMovements,
    registerMovement, registerBatch, resolveDiscrepancy, pendingDiscrepancies, summarizeBajas, updateMovementNote, listMovements,
    filterProducts, findSimilar,
  };
})();
