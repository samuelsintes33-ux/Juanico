'use strict';
/* shareimg.js — Imágenes legibles del catálogo para enviar por WhatsApp.
   En lugar de UNA imagen gigantesca (que se reduce y se pixela), se genera una colección:
   una o varias imágenes por categoría, todas del mismo ancho (1080 px) y con letra grande.
   Cada imagen mide como máximo ~2000 px de alto; si una categoría no cabe, se divide en
   imágenes numeradas («1/3», «2/3»…). Solo contiene texto: nunca fotos de productos. */
(function () {
  const W = 1080, PAD = 48, MAX_H = 2000;
  /* Colores por subcategoría (marca): fondo suave + color fuerte para el título + color oscuro para el texto. */
  const PALETTE = [
    { bg: '#dbeafe', strong: '#1d4ed8', dark: '#0b2a6b' }, { bg: '#dcfce7', strong: '#15803d', dark: '#064e2b' },
    { bg: '#fef3c7', strong: '#b45309', dark: '#5a2d06' }, { bg: '#ffe4e6', strong: '#be123c', dark: '#6b0f29' },
    { bg: '#ede9fe', strong: '#6d28d9', dark: '#2e1065' }, { bg: '#ccfbf1', strong: '#0f766e', dark: '#064e49' },
    { bg: '#ffedd5', strong: '#c2410c', dark: '#5a1d05' }, { bg: '#e0f2fe', strong: '#0369a1', dark: '#073a5a' },
    { bg: '#ecfccb', strong: '#4d7c0f', dark: '#233a07' }, { bg: '#fae8ff', strong: '#a21caf', dark: '#4a0d52' },
    { bg: '#e2e8f0', strong: '#334155', dark: '#0f172a' }, { bg: '#e0e7ff', strong: '#4338ca', dark: '#1e1b4b' },
  ];
  const hashIdx = (s) => { let h = 7; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h % PALETTE.length; };
  /* Una marca entera cabe en 1 a 3 imágenes: si no entra en 3 normales, las imágenes se hacen un poco más altas. */
  const BRAND_MAX_H = 2600, BRAND_HEAD_H = 270;
  const FONT = '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
  const NAME_FS = 40, DETAIL_FS = 30, LINE = 50, DLINE = 38;

  function wrap(ctx, text, maxW) {
    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const w of words) {
      const t = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(t).width <= maxW || !cur) cur = t; else { lines.push(cur); cur = w; }
    }
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  /* structure: [{ catId, catName, subName, rows:[{ name, detail, qty, price }] }] (ya ordenado)
     opts: { showQty, showPrice, subtitle } */
  async function render(structure, opts) {
    const o = opts || {};
    const colored = o.colors !== false;
    const measure = document.createElement('canvas').getContext('2d');
    const qW = o.showQty ? 250 : 0;
    const pW = o.showPrice ? 220 : 0;
    const nameW = W - PAD * 2 - qW - pW - (qW || pW ? 20 : 0);

    // 1) Agrupar por categoría (y dentro, por subcategoría) y medir cada fila
    const HEAD_H = 190, FOOT_H = 70, BAND_H = 70, CATBAND_H = 74;
    const cats = [];
    for (const g of structure) {
      let cat = cats[cats.length - 1];
      if (!cat || cat.id !== g.catId) { cat = { id: g.catId, name: g.catName, blocks: [], h: 0 }; cats.push(cat); }
      const blk = { band: g.subName || '', items: [], h: g.subName ? BAND_H : 0, ci: hashIdx(g.subName || g.catName) };
      for (const r of g.rows) {
        measure.font = `${colored ? 700 : 600} ${NAME_FS}px ${FONT}`;
        const nl = wrap(measure, r.name, nameW);
        measure.font = `${DETAIL_FS}px ${FONT}`;
        const dl = r.detail ? wrap(measure, r.detail, nameW).slice(0, 2) : [];
        const it = { row: r, nl, dl, h: nl.length * LINE + dl.length * DLINE + 26 };
        blk.items.push(it); blk.h += it.h;
      }
      cat.blocks.push(blk); cat.h += blk.h;
    }

    /* 2) Repartir en imágenes:
       - categorías pequeñas se juntan en una misma imagen (con su franja de categoría);
       - en una categoría grande, cada subcategoría grande va sola (nunca dos marcas grandes seguidas);
         las subcategorías pequeñas se juntan entre sí. */
    const SMALL = Math.round(MAX_H * 0.62), LARGE = Math.round(MAX_H * 0.4);
    const pages = [];
    let cur = null;
    const open = (cat, small) => { cur = { cats: [cat], items: [], h: HEAD_H + FOOT_H, small, bands: new Set() }; pages.push(cur); return cur; };
    const addBlock = (cat, blk, rows) => {
      const key = cat.id + '|' + blk.band;
      if (!cur.cmap) cur.cmap = new Map();
      if (!cur.cmap.has(key)) {
        let ci = blk.ci; if (cur.lastCi === ci) ci = (ci + 1) % PALETTE.length;
        cur.cmap.set(key, ci); cur.lastCi = ci;
      }
      const col = PALETTE[cur.cmap.get(key)];
      if (blk.band && !cur.bands.has(key)) { cur.items.push({ band: blk.band, col }); cur.bands.add(key); cur.h += BAND_H; }
      for (const it of rows) { it.col = col; cur.items.push(it); cur.h += it.h; }
    };
    const addRowsSplit = (cat, blk) => {
      // reparte las filas en imágenes parejas (no una llena y otra con 3 productos)
      const room = BRAND_MAX_H - BRAND_HEAD_H - FOOT_H;
      const sum = blk.items.reduce((a, x) => a + x.h, 0);
      const n = Math.min(3, Math.max(1, Math.ceil(sum / room)));   // una marca: 1, 2 o 3 imágenes
      const target = sum / n; const maxRow = Math.max(...blk.items.map((x) => x.h));
      let acc = 0; let part = 1;
      for (const it of blk.items) {
        if (acc + it.h > target + maxRow * 0.5 && acc > 0 && part < n) { open(cat, false); acc = 0; part++; }
        addBlock(cat, blk, [it]); acc += it.h;
      }
    };
    for (const cat of cats) {
      if (cat.h <= SMALL) {
        if (!(cur && cur.small && cur.h + cat.h + CATBAND_H * (cur.cats.length === 1 ? 2 : 1) <= MAX_H)) open(cat, true);
        else cur.cats.push(cat);
        cur.items.push({ catband: cat.name }); cur.h += CATBAND_H;
        for (const blk of cat.blocks) addBlock(cat, blk, blk.items);
        continue;
      }
      cur = null;
      for (const blk of cat.blocks) {
        if (blk.h > LARGE) { open(cat, false); addRowsSplit(cat, blk); cur = null; continue; }
        if (!(cur && !cur.small && cur.cats[0] === cat && cur.h + blk.h <= MAX_H)) open(cat, false);
        addBlock(cat, blk, blk.items);
      }
      cur = null;
    }
    for (const pg of pages) { // una sola categoría: no hace falta su franja
      if (pg.cats.length === 1) { const i = pg.items.findIndex((x) => x.catband); if (i >= 0) { pg.items.splice(i, 1); pg.h -= CATBAND_H; } }
      pg.title = pg.cats.map((c) => c.name).join(' + ');
      /* Página de una sola marca: el nombre de la marca va ENORME en el encabezado y toda la imagen toma su color. */
      const bandNames = [...new Set(pg.items.filter((x) => x.band).map((x) => x.band))];
      if (pg.cats.length === 1 && bandNames.length === 1 && !pg.items.some((x) => x.catband)) {
        pg.brand = bandNames[0]; pg.col = pg.items.find((x) => x.band).col;
        const i = pg.items.findIndex((x) => x.band); pg.items.splice(i, 1); pg.h -= BAND_H;
        pg.h += BRAND_HEAD_H - HEAD_H; pg.head = BRAND_HEAD_H;
      }
    }
    /* Numeración «1/2»: por marca (si la página es de una sola marca) o por categoría. */
    const keyOf = (pg) => (pg.brand ? `b|${pg.cats[0].id}|${pg.brand}` : (pg.cats.length === 1 ? `c|${pg.cats[0].id}` : null));
    const perKey = new Map();
    pages.forEach((p) => { const k = keyOf(p); if (k) perKey.set(k, (perKey.get(k) || 0) + 1); });
    const seen = new Map();

    // 3) Dibujar
    const out = [];
    for (const pg of pages) {
      const k = keyOf(pg);
      const n = k ? (seen.get(k) || 0) + 1 : 1;
      if (k) seen.set(k, n);
      const total = k ? perKey.get(k) : 1;
      const head = pg.head || HEAD_H;
      const cv = document.createElement('canvas');
      cv.width = W; cv.height = pg.h + 20;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = colored && pg.col ? pg.col.bg : '#ffffff'; ctx.fillRect(0, 0, W, cv.height);
      ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'left';
      const colHeads = () => {
        if (!(o.showQty || o.showPrice)) return;
        ctx.textAlign = 'right'; ctx.font = `700 26px ${FONT}`;
        if (o.showPrice) ctx.fillText('PRECIO', W - PAD, head - 24);
        if (o.showQty) ctx.fillText('EXISTENCIA', W - PAD - pW, head - 24);
        ctx.textAlign = 'left';
      };
      if (pg.brand) {
        /* Encabezado de marca: nombre enorme, categoría pequeña arriba, parte «1 de 2» a la derecha. */
        const strong = colored ? pg.col.strong : '#0f766e';
        ctx.fillStyle = colored ? strong : '#ffffff'; ctx.fillRect(0, 0, W, head);
        ctx.fillStyle = colored ? 'rgba(0,0,0,.22)' : '#0f766e'; ctx.fillRect(0, head - (colored ? 8 : 12), W, colored ? 8 : 12);
        const fg = colored ? '#ffffff' : '#0f172a'; const soft = colored ? 'rgba(255,255,255,.88)' : '#475569';
        ctx.fillStyle = soft; ctx.font = `700 32px ${FONT}`;
        ctx.fillText(pg.cats[0].name.toLocaleUpperCase('es'), PAD, 54);
        const brand = pg.brand.toLocaleUpperCase('es');
        const room = W - PAD * 2 - (total > 1 ? 210 : 0);
        let fs = 128; ctx.font = `900 ${fs}px ${FONT}`;
        while (ctx.measureText(brand).width > room && fs > 56) { fs -= 6; ctx.font = `900 ${fs}px ${FONT}`; }
        ctx.fillStyle = fg; ctx.fillText(brand, PAD, 54 + fs * 0.98);
        if (total > 1) {
          ctx.textAlign = 'right'; ctx.fillStyle = colored ? 'rgba(255,255,255,.2)' : '#e2e8f0';
          ctx.beginPath(); ctx.roundRect(W - PAD - 170, 24, 170, 62, 31); ctx.fill();
          ctx.fillStyle = fg; ctx.font = `800 34px ${FONT}`; ctx.fillText(`${n} de ${total}`, W - PAD - 24, 67); ctx.textAlign = 'left';
        }
        ctx.fillStyle = soft; ctx.font = `${DETAIL_FS - 2}px ${FONT}`; ctx.fillText(o.subtitle || '', PAD, head - 24);
        ctx.fillStyle = soft; colHeads();
      } else {
        /* Colores: categoría = encabezado verde azulado con letra blanca. */
        if (colored) { ctx.fillStyle = '#0f766e'; ctx.fillRect(0, 0, W, HEAD_H - 4); ctx.fillStyle = '#115e59'; ctx.fillRect(0, HEAD_H - 4, W, 6); }
        else { ctx.fillStyle = '#0f766e'; ctx.fillRect(0, 0, W, 14); }
        let y0 = 40;
        ctx.fillStyle = colored ? '#ffffff' : '#0f172a'; ctx.font = `800 56px ${FONT}`;
        const title = total > 1 ? `${pg.title} (${n}/${total})` : pg.title;
        wrap(ctx, title, W - PAD * 2).slice(0, 2).forEach((ln, i) => { ctx.fillText(ln, PAD, y0 + 56 + i * 62); });
        y0 = 40 + 62 + 10;
        ctx.fillStyle = colored ? '#ccfbf1' : '#475569'; ctx.font = `${DETAIL_FS}px ${FONT}`;
        ctx.fillText(o.subtitle || '', PAD, y0 + 36);
        ctx.fillStyle = colored ? '#ccfbf1' : '#64748b'; colHeads();
        if (!colored) { ctx.strokeStyle = '#0f766e'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(PAD, HEAD_H - 10); ctx.lineTo(W - PAD, HEAD_H - 10); ctx.stroke(); }
      }
      let y = head;
      let stripe = false;
      for (const it of pg.items) {
        if (it.catband) {
          ctx.fillStyle = colored ? '#0f766e' : '#0f172a'; ctx.fillRect(0, y + 6, W, CATBAND_H - 10);
          ctx.fillStyle = '#ffffff'; ctx.font = `800 38px ${FONT}`; ctx.textAlign = 'left';
          ctx.fillText(it.catband.toLocaleUpperCase('es'), PAD, y + 54);
          y += CATBAND_H; stripe = false; continue;
        }
        if (it.band) {
          /* Subcategoría pequeña dentro de una imagen compartida: franja de su propio color. */
          ctx.fillStyle = colored ? it.col.strong : '#d6f2ed'; ctx.fillRect(0, y + 4, W, BAND_H - 8);
          ctx.fillStyle = colored ? '#ffffff' : '#0f4f49'; ctx.font = `800 40px ${FONT}`; ctx.textAlign = 'left';
          ctx.fillText(it.band.toLocaleUpperCase('es'), PAD, y + 52);
          y += BAND_H; stripe = false; continue;
        }
        if (colored && it.col) { ctx.fillStyle = it.col.bg; ctx.fillRect(0, y, W, it.h); }
        if (stripe) { ctx.fillStyle = colored ? 'rgba(255,255,255,.62)' : '#f1f5f9'; ctx.fillRect(0, y, W, it.h); }
        stripe = !stripe;
        ctx.textAlign = 'left';
        let ty = y + 13;
        ctx.fillStyle = colored && it.col ? it.col.dark : '#0f172a'; ctx.font = `${colored ? 700 : 600} ${NAME_FS}px ${FONT}`;
        it.nl.forEach((ln) => { ty += LINE; ctx.fillText(ln, PAD, ty - 12); });
        ctx.fillStyle = '#475569'; ctx.font = `${DETAIL_FS}px ${FONT}`;
        it.dl.forEach((ln) => { ty += DLINE; ctx.fillText(ln, PAD, ty - 10); });
        ctx.textAlign = 'right'; ctx.font = `700 ${NAME_FS - 4}px ${FONT}`;
        const by = y + 13 + LINE - 12;
        if (o.showPrice) { ctx.fillStyle = it.row.price ? (colored ? '#065f46' : '#0f172a') : '#94a3b8'; ctx.fillText(it.row.price || '—', W - PAD, by); }
        if (o.showQty) { ctx.fillStyle = colored ? '#1e3a8a' : '#0f172a'; ctx.fillText(it.row.qty || '—', W - PAD - pW, by); }
        y += it.h;
      }
      ctx.textAlign = 'left'; ctx.fillStyle = colored && pg.col ? pg.col.dark : '#94a3b8'; ctx.globalAlpha = 0.6; ctx.font = `${24}px ${FONT}`;
      ctx.fillText(`Imagen ${out.length + 1} de ${pages.length}`, PAD, cv.height - 22); ctx.globalAlpha = 1;
      const blob = await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('No se pudo crear la imagen.'))), 'image/png'));
      const label = pg.brand ? `${pg.cats[0].name} ${pg.brand}` : pg.title;
      out.push({ name: `${label}${total > 1 ? ` ${n}-${total}` : ''}`, blob, w: cv.width, h: cv.height });
    }
    return out;
  }

  const slug = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

  /* Comparte todas las imágenes juntas con el menú de Android; si no se puede, las descarga una por una. */
  async function share(images, title) {
    const files = images.map((im, i) => new File([im.blob], `${String(i + 1).padStart(2, '0')}-${slug(im.name)}.png`, { type: 'image/png' }));
    if (navigator.canShare && navigator.share) {
      let ok = false;
      try { ok = navigator.canShare({ files }); } catch (_) { ok = false; }
      if (ok) {
        try { await navigator.share({ files, title }); return 'shared'; } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
      }
    }
    files.forEach((f, i) => setTimeout(() => UI.download(f, f.name), i * 400));
    return 'downloaded';
  }

  globalThis.ShareImg = { render, share };
})();
