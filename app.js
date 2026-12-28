(function () {
  'use strict';

  const SUPABASE_URL = 'https://mysite-xi-khaki.vercel.app';
  const SUPABASE_KEY = 'sb_publishable_SIu2sD7Zm3njo4pF46GzZQ_HwfLBz7z';

  const params = new URLSearchParams(location.search);
  const SLUG = (params.get('s') || 'graphite').toLowerCase().trim() || 'graphite';
  const TOKEN_KEY = 'booking_token_' + SLUG;
  const SESSION_KEY = 'sb_session_v1';
  const PIN_KEY = 'owner_pin_ok_' + SLUG;

  let TZ = 'Europe/Moscow';
  let RAW = null; // сырые данные config (для форм, сравнений, .ics)
  let BIZ = null; // экранированная копия config (для вставки в HTML)

  const state = {
    tab: 'home',
    busy: [],
    busyLoadedAt: 0,
    days: [],
    serviceId: '',
    dateKey: '',
    hour: null,
    name: '',
    phone: '',
    phoneError: false,
    car: '',
    attemptToken: '',
    submitting: false,
    myBooking: null,
    chat: [],
    chatBusy: false,
    aiActive: false,
    aiLabel: '',
    owner: {
      authMode: 'login',
      subTab: 'bookings',
      filter: 'all',
      isOwner: null,
      loading: false,
      bookings: [],
      clientBookings: [],
      clientBookingsSupported: true,
      pinRequired: false,
      pinUnlocked: (() => { try { return sessionStorage.getItem(PIN_KEY) === '1'; } catch (_) { return false; } })(),
      pinSupported: true,
      pinError: '',
      error: '',
      emailInput: '',
      passInput: '',
      draft: null,
      savingCfg: false
    }
  };

  /* ───────────────────────── Утилиты ───────────────────────── */

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeConfig(cfg) {
    const rawSv = Array.isArray(cfg.sv) ? cfg.sv : [];
    const rawCards = Array.isArray(cfg.cards) ? cfg.cards : [];
    return {
      name: esc(cfg.name || ''),
      tag: esc(cfg.tag || ''),
      phone: esc(cfg.phone || ''),
      addr: esc(cfg.addr || ''),
      open: Number(cfg.open ?? 10),
      close: Number(cfg.close ?? 20),
      boxes: Math.max(1, Number(cfg.boxes ?? 1)),
      accent: /^#[0-9a-fA-F]{6}$/.test(cfg.accent || '') ? cfg.accent : '#4690FF',
      hero: /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(cfg.hero || '') ? cfg.hero : '',
      cards: rawCards.slice(0, 3).map(esc),
      sv: rawSv.map((s) => ({
        id: esc(s.id),
        rawId: String(s.id || ''),
        n: esc(s.n),
        p: Math.max(0, Number(s.p || 0)),
        m: Math.max(15, Number(s.m || 60)),
        b: Math.max(0, Number(s.b || 0)),
        k: String(s.k || '')
      }))
    };
  }

  function applyAccent(hex, hasCustomHero) {
    let safe = /^#[0-9a-fA-F]{6}$/.test(hex || '') ? hex : '#e87342';
    // Для дефолтной иллюстрации hero.jpg заменяем старый синий дефолт на тёплый терракотовый тон фото
    if (!hasCustomHero && safe.toLowerCase() === '#4690ff') {
      safe = '#e87342';
    }
    const r = parseInt(safe.slice(1, 3), 16);
    const g = parseInt(safe.slice(3, 5), 16);
    const b = parseInt(safe.slice(5, 7), 16);
    document.documentElement.style.setProperty('--accent', safe);
    document.documentElement.style.setProperty('--accent-rgb', `${r}, ${g}, ${b}`);
  }

  function fmtPrice(n) {
    return Number(n || 0).toLocaleString('ru-RU') + ' ₽';
  }

  function fmtDur(mins) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h && m) return `${h} ч ${m} мин`;
    if (h) return `${h} ч`;
    return `${m} мин`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function genToken() {
    const arr = new Uint8Array(24);
    crypto.getRandomValues(arr);
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function showToast(msg, kind) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.className = 'toast'; }, 3200);
  }

  /* ───────────────────────── Время в TZ студии ───────────────────────── */

  function getTzParts(date, tz) {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23'
    });
    const parts = {};
    for (const p of dtf.formatToParts(date)) {
      parts[p.type] = p.value;
    }
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour),
      minute: Number(parts.minute),
      second: Number(parts.second),
      weekday: parts.weekday
    };
  }

  function getTzOffsetMs(ts, tz) {
    const p = getTzParts(new Date(ts), tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    return asUtc - ts;
  }

  // Переводит локальное время студии (YYYY, M, D, H, m) в UTC timestamp (мс)
  function localToUtcMs(year, month, day, hour, minute, tz) {
    const guess = Date.UTC(year, month - 1, day, hour, minute || 0, 0);
    const off1 = getTzOffsetMs(guess, tz);
    const utc1 = guess - off1;
    const off2 = getTzOffsetMs(utc1, tz);
    return guess - off2;
  }

  const DW_RU = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
  const MON_RU = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const MON_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];

  function buildWorkDays() {
    const nowP = getTzParts(new Date(), TZ);
    const out = [];
    let offset = 0;
    while (out.length < 10 && offset < 25) {
      const ref = new Date(Date.UTC(nowP.year, nowP.month - 1, nowP.day + offset, 12, 0, 0));
      const dow = ref.getUTCDay();
      if (dow !== 0) {
        const y = ref.getUTCFullYear();
        const m = ref.getUTCMonth() + 1;
        const d = ref.getUTCDate();
        const key = `${y}-${pad2(m)}-${pad2(d)}`;
        out.push({
          key,
          year: y,
          month: m,
          day: d,
          dow,
          dwLabel: offset === 0 ? 'Сегодня' : (offset === 1 ? 'Завтра' : DW_RU[dow]),
          dmLabel: MON_RU[m - 1],
          fullLabel: `${d} ${MON_GEN[m - 1]}`
        });
      }
      offset++;
    }
    return out;
  }

  function fmtDateTime(iso) {
    const d = new Date(iso);
    const p = getTzParts(d, TZ);
    return `${p.day} ${MON_GEN[p.month - 1]}, ${pad2(p.hour)}:${pad2(p.minute)}`;
  }

  /* ───────────────────────── Телефон ───────────────────────── */

  function sanitizePhone(val) {
    let s = String(val || '').replace(/[^\d+]/g, '');
    if (!s) return '';
    const hasPlus = s.startsWith('+');
    let digits = s.replace(/\D/g, '');
    if (!digits) return hasPlus ? '+' : '';
    if (hasPlus) {
      if (digits.startsWith('7')) return '+7' + digits.slice(1, 11);
      if (digits.startsWith('8')) return '8' + digits.slice(1, 11);
      if (digits.startsWith('9')) return '+79' + digits.slice(1, 10);
      return '+' + digits.slice(0, 11);
    }
    if (digits.startsWith('7')) return '+7' + digits.slice(1, 11);
    if (digits.startsWith('9')) return '+79' + digits.slice(1, 10);
    if (digits.startsWith('8')) return '8' + digits.slice(1, 11);
    return digits.slice(0, 11);
  }

  function isValidPhone(val) {
    return /^(\+7|8)\d{10}$/.test(val || '');
  }

  /* ───────────────────────── Supabase RPC ───────────────────────── */

  async function rpc(fn, body, bearer) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 10000) : null;
    let res;
    try {
      res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_KEY,
          Authorization: 'Bearer ' + (bearer || SUPABASE_KEY)
        },
        body: JSON.stringify(body || {}),
        signal: ctrl ? ctrl.signal : undefined
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw new Error('timeout');
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      const msg = (data && (data.message || data.error)) || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.code = data && data.code;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function loadBusy(force) {
    if (!force && state.busyLoadedAt && Date.now() - state.busyLoadedAt < 20000) return;
    if (!state.days.length) return;
    const first = state.days[0];
    const last = state.days[state.days.length - 1];
    const fromIso = new Date(localToUtcMs(first.year, first.month, first.day, 0, 0, TZ)).toISOString();
    const toIso = new Date(localToUtcMs(last.year, last.month, last.day, 23, 59, TZ) + 60000).toISOString();
    const rows = await rpc('get_busy', { p_slug: SLUG, p_from: fromIso, p_to: toIso });
    state.busy = Array.isArray(rows)
      ? rows.map((r) => ({ box: Number(r.box), s: Date.parse(r.s), e: Date.parse(r.e) }))
      : [];
    state.busyLoadedAt = Date.now();
  }

  /* ───────────────────────── Проверка слотов ───────────────────────── */

  function getService(id) {
    const list = (RAW && RAW.sv) || [];
    return list.find((s) => String(s.id) === String(id)) || null;
  }

  function isSlotAvailable(day, hour, svc) {
    const open = Number(RAW.open ?? 10);
    const close = Number(RAW.close ?? 20);
    const boxes = Math.max(1, Number(RAW.boxes ?? 1));
    const dur = Number(svc.m || 60);
    const buf = Number(svc.b || 0);

    if (hour < open || hour * 60 + dur > close * 60) {
      return { ok: false, reason: 'closed' };
    }
    const startMs = localToUtcMs(day.year, day.month, day.day, hour, 0, TZ);
    if (startMs <= Date.now()) {
      return { ok: false, reason: 'past' };
    }
    const endMs = startMs + (dur + buf) * 60000;
    for (let box = 1; box <= boxes; box++) {
      let clash = false;
      for (const b of state.busy) {
        if (b.box === box && b.s < endMs && b.e > startMs) {
          clash = true;
          break;
        }
      }
      if (!clash) return { ok: true, box, startMs };
    }
    return { ok: false, reason: 'busy' };
  }

  function findNextSlot(svc) {
    const service = svc || (RAW.sv && RAW.sv[0]);
    if (!service) return null;
    const open = Number(RAW.open ?? 10);
    const close = Number(RAW.close ?? 20);
    for (const day of state.days) {
      for (let h = open; h < close; h++) {
        const res = isSlotAvailable(day, h, service);
        if (res.ok) return { day, hour: h, service };
      }
    }
    return null;
  }

  /* ───────────────────────── Навигация ───────────────────────── */

  function switchTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    const target = document.getElementById('view-' + tab);
    if (target) target.classList.add('active');
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      const bTab = btn.dataset.tab;
      btn.classList.toggle('active', bTab === tab || (tab === 'my' && bTab === 'owner'));
    });
    window.scrollTo({ top: 0, behavior: 'instant' });

    if (tab === 'book') {
      renderBook();
      loadBusy(true).then(() => { if (state.tab === 'book') renderBook(); }).catch(() => {});
    } else if (tab === 'my') {
      renderMyBooking();
      fetchMyBooking();
    } else if (tab === 'help') {
      ensureChatInit();
      renderHelp();
    } else if (tab === 'owner') {
      renderOwner();
      loadOwnerData();
    }
  }

  /* ───────────────────────── Главная ───────────────────────── */

  function serviceIconSvg(name, keywords) {
    const t = String((name || '') + ' ' + (keywords || '')).toLowerCase();
    if (/(мойк|мыть|душ|вода|пен)/.test(t)) {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3s6 6.5 6 11a6 6 0 1 1-12 0c0-4.5 6-11 6-11Z"/></svg>';
    }
    if (/(полиров|блеск|шлиф)/.test(t)) {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Zm7 12 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/></svg>';
    }
    if (/(керам|покрыт|защит|пленк)/.test(t)) {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4 6v6c0 5 3.4 8.3 8 9 4.6-.7 8-4 8-9V6l-8-3Z"/><path d="m9 12 2 2 4-4"/></svg>';
    }
    if (/(химчист|салон|сиден|кож)/.test(t)) {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-5Zm2-5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v5H7V7Z"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17v3h3l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.4-2.4 1.7-2.9Z"/></svg>';
  }

  function renderHome() {
    const el = document.getElementById('view-home');
    const heroSrc = BIZ.hero || 'hero.jpg';
    const rawTel = String(RAW.phone || '').replace(/[^\d+]/g, '');

    const openBooking = () => {
      if (!state.serviceId && RAW.sv[0]) state.serviceId = String(RAW.sv[0].id);
      if (!state.dateKey && state.days[0]) state.dateKey = state.days[0].key;
      switchTab('book');
    };

    el.innerHTML = `
      <header class="top-bar">
        <div>
          <div class="brand-name">${BIZ.name}</div>
          <div class="brand-sub">Онлайн-запись · Пн–Сб ${pad2(BIZ.open)}:00–${pad2(BIZ.close)}:00</div>
        </div>
        <div class="top-meta">
          ${BIZ.addr ? `<div><div class="meta-label">Наш адрес</div><div class="meta-val">${BIZ.addr}</div></div>` : ''}
          ${BIZ.phone ? `<div><div class="meta-label">Телефон</div><a class="meta-phone" href="tel:${esc(rawTel)}">${BIZ.phone}</a></div>` : ''}
        </div>
      </header>

      <div class="hero">
        <img class="hero-img" src="${heroSrc}" alt="${BIZ.name}">
        <div class="hero-overlay">
          <div class="hero-badge"><span class="dot"></span> ${BIZ.boxes} ${BIZ.boxes === 1 ? 'бокс' : (BIZ.boxes < 5 ? 'бокса' : 'боксов')} · Свободные окна онлайн</div>
          <h1 class="hero-title">${BIZ.name}</h1>
          ${BIZ.tag ? `<p class="hero-tag">${BIZ.tag}</p>` : ''}
          <button type="button" class="btn btn-glass hero-cta" id="hero-book-btn">Записаться онлайн</button>
        </div>
      </div>

      <section class="home-band">
        <h2 class="band-heading">Наши услуги</h2>
        <div class="services-grid">
          ${BIZ.sv.map((s) => `
            <button type="button" class="sv-card" data-sv="${s.id}">
              <div class="sv-card-icon">${serviceIconSvg(s.n, s.k)}</div>
              <div class="sv-card-body">
                <div class="sv-card-name">${s.n}</div>
                <div class="sv-card-price">${fmtPrice(s.p)}</div>
                <div class="sv-card-meta">Длительность: ${fmtDur(s.m)}</div>
              </div>
            </button>
          `).join('')}
        </div>
      </section>

      ${BIZ.cards.length ? `
        <section class="home-band home-band-alt">
          <h2 class="band-heading">Преимущества</h2>
          <div class="cards-grid">
            ${BIZ.cards.map((c) => `
              <div class="adv-card">
                <div class="adv-icon">✓</div>
                <div>${c}</div>
              </div>
            `).join('')}
          </div>
          <div class="band-cta-wrap">
            <button type="button" class="btn btn-primary" id="adv-book-btn">Выбрать время</button>
          </div>
        </section>
      ` : ''}

      <section class="home-band">
        <h2 class="band-heading">Контакты</h2>
        <div class="card">
          ${BIZ.addr ? `<div class="contact-row"><span class="muted">Адрес</span><span>${BIZ.addr}</span></div>` : ''}
          ${BIZ.phone ? `<div class="contact-row"><span class="muted">Телефон</span><a href="tel:${esc(rawTel)}">${BIZ.phone}</a></div>` : ''}
          <div class="contact-row"><span class="muted">График</span><span>Пн–Сб, ${pad2(BIZ.open)}:00–${pad2(BIZ.close)}:00</span></div>
          <div class="contact-row"><span class="muted">Боксов</span><span>${BIZ.boxes}</span></div>
        </div>
      </section>
    `;

    document.getElementById('hero-book-btn').onclick = openBooking;
    const advBtn = document.getElementById('adv-book-btn');
    if (advBtn) advBtn.onclick = openBooking;

    el.querySelectorAll('.sv-card').forEach((btn) => {
      btn.onclick = () => {
        state.serviceId = btn.dataset.sv;
        state.hour = null;
        if (!state.dateKey && state.days[0]) state.dateKey = state.days[0].key;
        switchTab('book');
      };
    });
  }

  /* ───────────────────────── Запись ───────────────────────── */

  function renderBook() {
    const el = document.getElementById('view-book');
    if (!state.serviceId && RAW.sv[0]) state.serviceId = String(RAW.sv[0].id);
    if (!state.dateKey && state.days[0]) state.dateKey = state.days[0].key;

    const svc = getService(state.serviceId) || RAW.sv[0];
    const day = state.days.find((d) => d.key === state.dateKey) || state.days[0];
    const open = Number(RAW.open ?? 10);
    const close = Number(RAW.close ?? 20);

    const slotsHtml = [];
    for (let h = open; h < close; h++) {
      if (h * 60 + Number(svc.m || 60) > close * 60) continue;
      const avail = isSlotAvailable(day, h, svc);
      const selected = avail.ok && state.hour === h;
      slotsHtml.push(`
        <button type="button"
          class="slot-btn ${avail.ok ? '' : 'busy'} ${selected ? 'selected' : ''}"
          data-hour="${h}" ${avail.ok ? '' : 'disabled'}>
          ${pad2(h)}:00
        </button>
      `);
    }

    const phoneValid = isValidPhone(state.phone);
    const showPhoneErr = state.phoneError && !phoneValid;
    const formReady = Boolean(
      svc && day && state.hour !== null &&
      state.name.trim().length >= 2 &&
      state.car.trim().length >= 2 &&
      !state.submitting
    );

    el.innerHTML = `
      <div class="view-header">
        <h2>Онлайн-запись</h2>
        <button type="button" class="back-btn" id="book-back">← Назад</button>
      </div>

      <div class="section-title" style="margin-top:4px">1. Услуга</div>
      <div class="services-list">
        ${BIZ.sv.map((s) => `
          <button type="button" class="service-item ${String(s.rawId) === String(svc.id) ? 'selected' : ''}" data-sv="${s.id}">
            <div>
              <div class="service-name">${s.n}</div>
              <div class="service-meta">${fmtDur(s.m)}</div>
            </div>
            <div class="service-price">${fmtPrice(s.p)}</div>
          </button>
        `).join('')}
      </div>

      <div class="section-title">2. Дата</div>
      <div class="dates-row">
        ${state.days.map((d) => `
          <button type="button" class="date-chip ${d.key === day.key ? 'selected' : ''}" data-date="${d.key}">
            <div class="dw">${d.dwLabel}</div>
            <div class="dd">${d.day}</div>
            <div class="dm">${d.dmLabel}</div>
          </button>
        `).join('')}
      </div>

      <div class="section-title">3. Время</div>
      <div class="slots-grid">
        ${slotsHtml.length ? slotsHtml.join('') : '<p class="muted small" style="grid-column:1/-1">В этот день услуга не помещается в рабочие часы.</p>'}
      </div>

      <div class="section-title">4. Ваши данные</div>
      <div class="card">
        <div class="summary-box">
          <span>${esc(svc.n)} · ${esc(day.fullLabel)}${state.hour !== null ? ', ' + pad2(state.hour) + ':00' : ''}</span>
          <strong>${fmtPrice(svc.p)}</strong>
        </div>

        <div class="form-group">
          <label for="f-name">Имя</label>
          <input id="f-name" class="input" type="text" placeholder="Александр" value="${esc(state.name)}" autocomplete="name">
        </div>

        <div class="form-group">
          <label for="f-phone">Телефон</label>
          <input id="f-phone" class="input" type="tel" inputmode="tel" placeholder="+79991234567" value="${esc(state.phone)}" autocomplete="tel">
          <div id="phone-hint" class="input-hint ${showPhoneErr ? 'err' : ''}">
            ${showPhoneErr ? 'Нужно 11 цифр: +7XXXXXXXXXX или 8XXXXXXXXXX' : 'Формат: +7… или 8… (11 цифр)'}
          </div>
        </div>

        <div class="form-group">
          <label for="f-car">Автомобиль</label>
          <input id="f-car" class="input" type="text" placeholder="BMW X5, чёрный" value="${esc(state.car)}">
        </div>

        <button type="button" id="submit-booking" class="btn btn-primary mt-16" ${formReady ? '' : 'disabled'}>
          ${state.submitting ? 'Записываем…' : 'Подтвердить запись'}
        </button>
      </div>
    `;

    document.getElementById('book-back').onclick = () => switchTab('home');

    el.querySelectorAll('.service-item').forEach((b) => {
      b.onclick = () => {
        state.serviceId = b.dataset.sv;
        state.hour = null;
        state.attemptToken = '';
        renderBook();
      };
    });

    el.querySelectorAll('.date-chip').forEach((b) => {
      b.onclick = () => {
        state.dateKey = b.dataset.date;
        state.hour = null;
        state.attemptToken = '';
        renderBook();
      };
    });

    el.querySelectorAll('.slot-btn:not(:disabled)').forEach((b) => {
      b.onclick = () => {
        state.hour = Number(b.dataset.hour);
        state.attemptToken = '';
        renderBook();
      };
    });

    const fName = document.getElementById('f-name');
    const fPhone = document.getElementById('f-phone');
    const fCar = document.getElementById('f-car');
    const submitBtn = document.getElementById('submit-booking');
    const phoneHint = document.getElementById('phone-hint');

    function updateReady() {
      const okPhone = isValidPhone(state.phone);
      const showErr = state.phoneError && !okPhone;
      const ok = Boolean(
        svc && day && state.hour !== null &&
        state.name.trim().length >= 2 &&
        state.car.trim().length >= 2 &&
        !state.submitting
      );
      submitBtn.disabled = !ok;
      phoneHint.className = 'input-hint' + (showErr ? ' err' : '');
      phoneHint.textContent = showErr
        ? 'Нужно 11 цифр: +7XXXXXXXXXX или 8XXXXXXXXXX'
        : 'Формат: +7… или 8… (11 цифр)';
    }

    fName.oninput = () => { state.name = fName.value; updateReady(); };
    fCar.oninput = () => { state.car = fCar.value; updateReady(); };
    fPhone.oninput = () => {
      const clean = sanitizePhone(fPhone.value);
      state.phone = clean;
      if (state.phoneError) state.phoneError = false;
      if (fPhone.value !== clean) fPhone.value = clean;
      updateReady();
    };

    submitBtn.onclick = submitBooking;
  }

  async function submitBooking() {
    if (state.submitting) return;
    const svc = getService(state.serviceId);
    const day = state.days.find((d) => d.key === state.dateKey);
    if (!svc || !day || state.hour === null) return;
    if (!isValidPhone(state.phone)) {
      state.phoneError = true;
      const hint = document.getElementById('phone-hint');
      if (hint) {
        hint.className = 'input-hint err';
        hint.textContent = 'Нужно 11 цифр: +7XXXXXXXXXX или 8XXXXXXXXXX';
      }
      const fPhone = document.getElementById('f-phone');
      if (fPhone) fPhone.focus();
      return;
    }
    state.phoneError = false;

    if (!state.attemptToken) state.attemptToken = genToken();
    const token = state.attemptToken;
    const startIso = new Date(localToUtcMs(day.year, day.month, day.day, state.hour, 0, TZ)).toISOString();

    state.submitting = true;
    const btn = document.getElementById('submit-booking');
    if (btn) { btn.disabled = true; btn.textContent = 'Записываем…'; }

    try {
      const authToken = getSession() ? await ensureToken().catch(() => null) : null;
      const res = await rpc('create_booking', {
        p_slug: SLUG,
        p_service_id: String(svc.id),
        p_start: startIso,
        p_name: state.name.trim(),
        p_phone: state.phone,
        p_car: state.car.trim(),
        p_token: token
      }, authToken || undefined);
      if (!res || !res.id) throw new Error('bad_response');

      localStorage.setItem(TOKEN_KEY, token);
      state.attemptToken = '';
      state.hour = null;
      state.busyLoadedAt = 0;
      showToast(`Запись подтверждена! Бокс №${res.box}`, 'ok');
      switchTab('my');
    } catch (err) {
      const msg = String(err.message || '');
      if (msg.includes('slot_taken')) {
        showToast('Это время только что заняли. Выберите другое.', 'error');
        state.hour = null;
        state.attemptToken = '';
        await loadBusy(true).catch(() => {});
      } else if (msg.includes('past')) {
        showToast('Нельзя записаться на прошедшее время.', 'error');
        state.hour = null;
      } else if (msg.includes('bad_phone')) {
        showToast('Проверьте номер телефона.', 'error');
      } else if (msg.includes('bad_name')) {
        showToast('Введите имя (не менее 2 символов).', 'error');
      } else if (msg.includes('bad_car')) {
        showToast('Укажите автомобиль.', 'error');
      } else {
        showToast('Не удалось создать запись. Попробуйте ещё раз.', 'error');
      }
    } finally {
      state.submitting = false;
      if (state.tab === 'book') renderBook();
    }
  }

  /* ───────────────────────── Моя запись ───────────────────────── */

  async function fetchMyBooking() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) { state.myBooking = null; renderMyBooking(); return; }
    try {
      const b = await rpc('get_my_booking', { p_token: token });
      state.myBooking = b || null;
    } catch (_) {
      showToast('Не удалось загрузить запись', 'error');
    }
    if (state.tab === 'my') renderMyBooking();
  }

  function renderMyBooking() {
    const el = document.getElementById('view-my');
    const token = localStorage.getItem(TOKEN_KEY);
    const b = state.myBooking;

    if (!token || !b) {
      el.innerHTML = `
        <div class="view-header"><h2>Моя запись</h2></div>
        <div class="card empty-state">
          <div class="empty-icon">📅</div>
          <h3>Пока нет активной записи</h3>
          <p class="muted small">Выберите услугу и удобное время в пару кликов.</p>
          <button type="button" class="btn btn-primary mt-8" id="my-go-book">Записаться</button>
        </div>
      `;
      document.getElementById('my-go-book').onclick = () => switchTab('book');
      return;
    }

    const svc = getService(b.service_id);
    const svcName = svc ? svc.n : 'Удалённая услуга';
    const isFuture = Date.parse(b.start) > Date.now();
    const canCancel = b.status === 'new' && isFuture;
    const statusMap = {
      new: ['status-new', 'Подтверждена'],
      done: ['status-done', 'Выполнена'],
      cancelled: ['status-cancelled', 'Отменена']
    };
    const [stClass, stText] = statusMap[b.status] || ['status-new', b.status];

    el.innerHTML = `
      <div class="view-header">
        <h2>Моя запись</h2>
        <span class="status-badge ${stClass}">${esc(stText)}</span>
      </div>

      <div class="card">
        <h3>${esc(svcName)}</h3>
        <div class="kv-list">
          <div class="kv-row"><span>Студия</span><span>${esc(b.studio || RAW.name)}</span></div>
          <div class="kv-row"><span>Дата и время</span><span>${esc(fmtDateTime(b.start))}</span></div>
          <div class="kv-row"><span>Бокс</span><span>№${esc(b.box)}</span></div>
          <div class="kv-row"><span>Стоимость</span><span>${fmtPrice(b.price)}</span></div>
          <div class="kv-row"><span>Имя</span><span>${esc(b.name)}</span></div>
          <div class="kv-row"><span>Телефон</span><span>${esc(b.phone)}</span></div>
          <div class="kv-row"><span>Автомобиль</span><span>${esc(b.car)}</span></div>
          ${b.addr ? `<div class="kv-row"><span>Адрес</span><span>${esc(b.addr)}</span></div>` : ''}
        </div>

        <div class="actions-row">
          <button type="button" class="btn btn-secondary" id="dl-ics">Добавить в календарь (.ics)</button>
          ${canCancel ? `<button type="button" class="btn btn-danger" id="cancel-btn">Отменить запись</button>` : ''}
          <button type="button" class="btn btn-primary" id="new-booking-btn">Новая запись</button>
        </div>
      </div>
    `;

    document.getElementById('dl-ics').onclick = () => downloadIcs(b, svcName);
    document.getElementById('new-booking-btn').onclick = () => switchTab('book');

    const cancelBtn = document.getElementById('cancel-btn');
    if (cancelBtn) {
      cancelBtn.onclick = async () => {
        if (!confirm('Отменить эту запись?')) return;
        cancelBtn.disabled = true;
        try {
          const res = await rpc('cancel_my_booking', { p_token: token });
          if (res && res.ok) {
            showToast('Запись отменена', 'ok');
            state.busyLoadedAt = 0;
            await fetchMyBooking();
          } else {
            showToast('Эту запись нельзя отменить.', 'error');
            cancelBtn.disabled = false;
          }
        } catch (_) {
          showToast('Ошибка при отмене записи.', 'error');
          cancelBtn.disabled = false;
        }
      };
    }
  }

  function icsDate(iso) {
    return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }

  function icsEsc(s) {
    return String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  }

  function downloadIcs(b, svcName) {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Detailing Booking//RU',
      'BEGIN:VEVENT',
      'UID:' + b.id + '@detailing-booking',
      'DTSTAMP:' + icsDate(new Date().toISOString()),
      'DTSTART:' + icsDate(b.start),
      'DTEND:' + icsDate(b.end),
      'SUMMARY:' + icsEsc(`${svcName} — ${b.studio || RAW.name}`),
      'LOCATION:' + icsEsc(b.addr || ''),
      'DESCRIPTION:' + icsEsc(`Авто: ${b.car}. Бокс №${b.box}. Сумма: ${b.price} ₽`),
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');
    const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'booking.ics';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ───────────────────────── Помощник (правила, без ИИ) ───────────────────────── */

  function ensureChatInit() {
    if (state.chat.length) return;
    state.chat.push({
      role: 'bot',
      text: `Привет! Я помощник ${RAW.name}. Подскажу цены, адрес, телефон или ближайшее свободное окно.`
    });
  }

  function replyHelp(query) {
    const q = String(query || '').toLowerCase();

    // Поиск услуги по ключевым словам
    const matchedSv = (RAW.sv || []).filter((s) => {
      const keys = String(s.k || '').toLowerCase().split('|').map((x) => x.trim()).filter(Boolean);
      keys.push(String(s.n || '').toLowerCase());
      return keys.some((k) => k && q.includes(k));
    });

    if (/(ближайш|свободн|окн|когда|время)/.test(q)) {
      const targetSv = matchedSv[0] || RAW.sv[0];
      const next = findNextSlot(targetSv);
      if (!next) {
        return { text: 'В ближайшие 10 рабочих дней свободных окон нет. Позвоните нам — попробуем помочь.' };
      }
      return {
        text: `Ближайшее окно на «${next.service.n}»: ${next.day.fullLabel}, ${pad2(next.hour)}:00 (${fmtPrice(next.service.p)}).`,
        action: { label: 'Записаться на это время', svId: String(next.service.id), dateKey: next.day.key, hour: next.hour }
      };
    }

    if (matchedSv.length && !/(адрес|телефон|график)/.test(q)) {
      const s = matchedSv[0];
      const next = findNextSlot(s);
      let text = `${s.n}: ${fmtPrice(s.p)}, длительность ${fmtDur(s.m)}.`;
      if (next) text += `\nБлижайшее окно: ${next.day.fullLabel}, ${pad2(next.hour)}:00.`;
      return {
        text,
        action: next
          ? { label: `Записаться (${next.day.dwLabel}, ${pad2(next.hour)}:00)`, svId: String(s.id), dateKey: next.day.key, hour: next.hour }
          : { label: 'Перейти к записи', svId: String(s.id) }
      };
    }

    if (/(цен|стоим|скольк|прайс|услуг)/.test(q)) {
      const lines = (RAW.sv || []).map((s) => `• ${s.n} — ${fmtPrice(s.p)} (${fmtDur(s.m)})`);
      return { text: 'Наши услуги и цены:\n' + lines.join('\n') };
    }

    if (/(адрес|где|наход|ехать|локац)/.test(q)) {
      return { text: `Адрес: ${RAW.addr || 'не указан'}.\nЧасы работы: Пн–Сб, ${pad2(RAW.open)}:00–${pad2(RAW.close)}:00.` };
    }

    if (/(телефон|номер|позвон|связ|контакт)/.test(q)) {
      return { text: `Телефон для связи: ${RAW.phone || 'не указан'}.` };
    }

    if (/(график|часы|работа|воскрес)/.test(q)) {
      return { text: `Работаем с понедельника по субботу, ${pad2(RAW.open)}:00–${pad2(RAW.close)}:00. Воскресенье — выходной.` };
    }

    if (/(запис)/.test(q)) {
      return {
        text: 'Можно записаться прямо здесь — выберите услугу, дату и свободное время.',
        action: { label: 'Открыть запись', svId: RAW.sv[0] ? String(RAW.sv[0].id) : '' }
      };
    }

    return {
      text: 'Могу подсказать ближайшее свободное окно, цены на услуги, адрес, график или телефон. Выберите быстрый вопрос ниже.'
    };
  }

  function renderHelp() {
    const el = document.getElementById('view-help');
    el.innerHTML = `
      <div class="view-header">
        <h2>Помощник</h2>
      </div>
      <div class="chat-wrap">
        <div class="chat-log" id="chat-log">
          ${state.chat.map((m, i) => `<div class="msg ${m.role === 'user' ? 'msg-user' : 'msg-bot'}"><div class="msg-text">${esc(m.text.trim())}</div>${m.action ? `<div class="msg-action"><button type="button" class="btn btn-primary btn-sm" data-act="${i}">${esc(m.action.label)}</button></div>` : ''}</div>`).join('')}
          ${state.chatBusy ? '<div class="msg msg-bot msg-typing">Печатает…</div>' : ''}
        </div>

        <div class="chips">
          <button type="button" class="chip" data-q="Ближайшее окно">Ближайшее окно</button>
          <button type="button" class="chip" data-q="Цены и услуги">Цены</button>
          <button type="button" class="chip" data-q="Адрес">Адрес</button>
          <button type="button" class="chip" data-q="Телефон">Телефон</button>
        </div>

        <form class="chat-form" id="chat-form">
          <input id="chat-input" class="input" type="text" placeholder="Спросите про цену, уход или окно…" ${state.chatBusy ? 'disabled' : ''}>
          <button type="submit" class="btn btn-primary" ${state.chatBusy ? 'disabled' : ''}>Спросить</button>
        </form>
      </div>
    `;

    const log = document.getElementById('chat-log');
    log.scrollTop = log.scrollHeight;

    el.querySelectorAll('[data-act]').forEach((btn) => {
      btn.onclick = () => {
        const m = state.chat[Number(btn.dataset.act)];
        if (!m || !m.action) return;
        if (m.action.svId) state.serviceId = m.action.svId;
        if (m.action.dateKey) state.dateKey = m.action.dateKey;
        if (typeof m.action.hour === 'number') state.hour = m.action.hour;
        switchTab('book');
      };
    });

    const ask = async (text) => {
      const q = String(text || '').trim();
      if (!q || state.chatBusy) return;
      const history = state.chat.slice(-6).map((m) => ({ role: m.role, text: m.text }));
      state.chat.push({ role: 'user', text: q });
      state.chatBusy = true;
      renderHelp();

      let botMsg = null;
      try {
        const res = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug: SLUG, message: q, history })
        });
        if (res.ok) {
          const data = await res.json();
          if (data && data.reply) {
            // При необходимости прикрепляем удобную кнопку записи из локальной проверки слотов
            const localHint = replyHelp(q);
            botMsg = { role: 'bot', text: data.reply.trim(), action: localHint.action || null };
          }
        }
      } catch (_) {
        // Фоллбэк на локального помощника ниже
      }

      if (!botMsg) {
        await loadBusy(false).catch(() => {});
        const ans = replyHelp(q);
        botMsg = { role: 'bot', text: ans.text, action: ans.action || null };
      }

      state.chat.push(botMsg);
      state.chatBusy = false;
      if (state.tab === 'help') renderHelp();
    };

    el.querySelectorAll('.chip').forEach((c) => {
      c.onclick = () => ask(c.dataset.q);
    });

    document.getElementById('chat-form').onsubmit = (e) => {
      e.preventDefault();
      const inp = document.getElementById('chat-input');
      const v = inp.value;
      inp.value = '';
      ask(v);
    };
  }

  /* ───────────────────────── Кабинет владельца ───────────────────────── */

  function getSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const s = JSON.parse(raw);
      return (s && s.access_token && s.refresh_token) ? s : null;
    } catch (_) {
      return null;
    }
  }

  function saveSession(data, fallbackEmail) {
    const expiresAt = data.expires_at
      ? Number(data.expires_at)
      : Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
    const s = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: expiresAt,
      email: (data.user && data.user.email) || fallbackEmail || ''
    };
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    return s;
  }

  function clearSession() {
    localStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem(PIN_KEY);
    state.owner.isOwner = null;
    state.owner.bookings = [];
    state.owner.clientBookings = [];
    state.owner.pinRequired = false;
    state.owner.pinUnlocked = false;
    state.owner.pinError = '';
    state.owner.draft = null;
    state.owner.error = '';
  }

  async function refreshSession() {
    const s = getSession();
    if (!s || !s.refresh_token) return null;
    try {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY },
        body: JSON.stringify({ refresh_token: s.refresh_token })
      });
      if (!res.ok) {
        clearSession();
        return null;
      }
      const data = await res.json();
      if (!data || !data.access_token) {
        clearSession();
        return null;
      }
      return saveSession(data, s.email);
    } catch (_) {
      return null;
    }
  }

  async function ensureToken() {
    const s = getSession();
    if (!s) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!s.expires_at || s.expires_at - nowSec < 60) {
      const fresh = await refreshSession();
      return fresh ? fresh.access_token : null;
    }
    return s.access_token;
  }

  async function ownerRpc(fn, body) {
    let token = await ensureToken();
    if (!token) throw new Error('unauthorized');
    try {
      return await rpc(fn, body, token);
    } catch (err) {
      const msg = String(err.message || '');
      if (msg.includes('HTTP 401') || msg.toLowerCase().includes('jwt')) {
        const fresh = await refreshSession();
        if (!fresh) throw new Error('unauthorized');
        return await rpc(fn, body, fresh.access_token);
      }
      throw err;
    }
  }

  function translateAuthError(raw, fallback) {
    const m = String(raw || '').toLowerCase();
    if (!m) return fallback;
    if (m.includes('invalid login credentials') || m.includes('invalid_grant') || m.includes('invalid credentials')) {
      return 'Неверная почта или пароль';
    }
    if (m.includes('email not confirmed')) {
      return 'Почта ещё не подтверждена — перейдите по ссылке из письма';
    }
    if (m.includes('already registered') || m.includes('already exists') || m.includes('email_exists')) {
      return 'Аккаунт с такой почтой уже существует — перейдите на вкладку «Вход»';
    }
    if (m.includes('signups not allowed') || m.includes('disabled')) {
      return 'Регистрация временно отключена';
    }
    if (m.includes('password should be at least') || m.includes('weak password') || m.includes('short')) {
      return 'Пароль должен быть не короче 6 символов';
    }
    if (m.includes('unable to validate email') || m.includes('invalid email') || m.includes('valid email')) {
      return 'Введите корректный адрес почты';
    }
    if (m.includes('rate limit') || m.includes('too many requests') || m.includes('for security purposes')) {
      return 'Слишком много попыток — подождите минуту и попробуйте снова';
    }
    if (m.includes('timeout') || m.includes('failed to fetch') || m.includes('network')) {
      return 'Ошибка соединения с сервером';
    }
    return fallback;
  }

  async function signIn(email, password) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY },
      body: JSON.stringify({ email, password })
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok || !data || !data.access_token) {
      const raw = data && (data.error_description || data.msg || data.error);
      throw new Error(translateAuthError(raw, 'Неверная почта или пароль'));
    }
    return saveSession(data, email);
  }

  async function signUp(email, password) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY },
      body: JSON.stringify({ email, password })
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!res.ok) {
      const raw = data && (data.msg || data.error_description || data.error);
      throw new Error(translateAuthError(raw, 'Не удалось зарегистрироваться'));
    }
    if (data && data.access_token) {
      return { session: saveSession(data, email), confirmRequired: false };
    }
    return { session: null, confirmRequired: true };
  }

  async function loadOwnerData() {
    const s = getSession();
    if (!s) {
      state.owner.isOwner = null;
      state.owner.loading = false;
      if (state.tab === 'owner') renderOwner();
      return;
    }
    state.owner.loading = true;
    state.owner.error = '';
    if (state.tab === 'owner') renderOwner();

    try {
      const ok = await ownerRpc('is_owner', { p_slug: SLUG });
      state.owner.isOwner = Boolean(ok);
      if (state.owner.isOwner) {
        // Проверяем, задан ли PIN-код панели владельца (если миграция v2 применена)
        try {
          const hasPin = await ownerRpc('has_owner_pin', { p_slug: SLUG });
          state.owner.pinSupported = true;
          state.owner.pinRequired = Boolean(hasPin);
        } catch (pinErr) {
          const m = String(pinErr.message || '');
          if (m.includes('HTTP 404') || m.toLowerCase().includes('could not find')) {
            state.owner.pinSupported = false;
            state.owner.pinRequired = false;
          } else {
            throw pinErr;
          }
        }

        if (!state.owner.pinRequired || state.owner.pinUnlocked) {
          const res = await ownerRpc('owner_list', { p_slug: SLUG });
          if (res && res.error === 'forbidden') {
            state.owner.isOwner = false;
          } else {
            state.owner.bookings = (res && Array.isArray(res.bookings)) ? res.bookings : [];
          }
        }
      } else {
        // Загружаем список всех записей авторизованного клиента
        try {
          const list = await ownerRpc('my_bookings', { p_slug: SLUG });
          state.owner.clientBookingsSupported = true;
          state.owner.clientBookings = Array.isArray(list) ? list : [];
        } catch (cbErr) {
          const m = String(cbErr.message || '');
          if (m.includes('HTTP 404') || m.toLowerCase().includes('could not find')) {
            state.owner.clientBookingsSupported = false;
            state.owner.clientBookings = [];
          }
        }
      }
    } catch (err) {
      if (String(err.message || '').includes('unauthorized')) {
        clearSession();
      } else {
        state.owner.error = 'Не удалось загрузить данные кабинета.';
      }
    } finally {
      state.owner.loading = false;
      if (state.tab === 'owner') renderOwner();
    }
  }

  function cloneDraftFromRaw() {
    const cards = Array.isArray(RAW.cards) ? RAW.cards.slice(0, 3) : [];
    while (cards.length < 3) cards.push('');
    const sv = (Array.isArray(RAW.sv) ? RAW.sv : []).map((s) => ({
      id: String(s.id || ''),
      n: String(s.n || ''),
      p: Number(s.p || 0),
      m: Number(s.m || 60),
      b: Number(s.b || 0),
      k: String(s.k || '')
    }));
    return {
      name: String(RAW.name || ''),
      tag: String(RAW.tag || ''),
      phone: String(RAW.phone || ''),
      addr: String(RAW.addr || ''),
      open: Number(RAW.open ?? 10),
      close: Number(RAW.close ?? 20),
      boxes: Number(RAW.boxes ?? 1),
      accent: /^#[0-9a-fA-F]{6}$/.test(RAW.accent || '') ? RAW.accent : '#4690FF',
      hero: String(RAW.hero || ''),
      cards,
      sv
    };
  }

  function compressBannerFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('read_failed'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('img_failed'));
        img.onload = () => {
          const maxW = 1200;
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxW) {
            h = Math.round((h * maxW) / w);
            w = maxW;
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);

          let q = 0.82;
          let dataUrl = canvas.toDataURL('image/jpeg', q);
          while (dataUrl.length > 700 * 1024 && q > 0.4) {
            q -= 0.1;
            dataUrl = canvas.toDataURL('image/jpeg', q);
          }
          resolve(dataUrl);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function renderOwner() {
    const el = document.getElementById('view-owner');
    const s = getSession();

    if (!s) {
      const isReg = state.owner.authMode === 'register';
      el.innerHTML = `
        <div class="view-header"><h2>Кабинет</h2></div>
        <div class="sub-tabs">
          <button type="button" class="sub-tab ${!isReg ? 'active' : ''}" data-auth="login">Вход</button>
          <button type="button" class="sub-tab ${isReg ? 'active' : ''}" data-auth="register">Регистрация</button>
        </div>
        <div class="card">
          <p class="muted small">${isReg
            ? 'Создайте личный кабинет для доступа к своим записям.'
            : 'Войдите в свой личный кабинет.'}</p>
          <form id="owner-login-form">
            <div class="form-group">
              <label for="o-email">Почта</label>
              <input id="o-email" class="input" type="email" autocomplete="username" placeholder="you@example.com" value="${esc(state.owner.emailInput)}" required>
            </div>
            <div class="form-group">
              <label for="o-pass">Пароль</label>
              <input id="o-pass" class="input" type="password" autocomplete="${isReg ? 'new-password' : 'current-password'}" placeholder="Минимум 6 символов" value="${esc(state.owner.passInput)}" required>
            </div>
            ${state.owner.error ? `<div class="input-hint err mt-8">${esc(state.owner.error)}</div>` : ''}
            <button type="submit" id="owner-login-btn" class="btn btn-primary mt-16">${isReg ? 'Зарегистрироваться' : 'Войти'}</button>
          </form>
        </div>
      `;

      el.querySelectorAll('[data-auth]').forEach((btn) => {
        btn.onclick = () => {
          state.owner.authMode = btn.dataset.auth;
          state.owner.error = '';
          renderOwner();
        };
      });

      const form = document.getElementById('owner-login-form');
      const eInp = document.getElementById('o-email');
      const pInp = document.getElementById('o-pass');
      eInp.oninput = () => { state.owner.emailInput = eInp.value; };
      pInp.oninput = () => { state.owner.passInput = pInp.value; };
      form.onsubmit = async (e) => {
        e.preventDefault();
        const btn = document.getElementById('owner-login-btn');
        const email = eInp.value.trim();
        const pass = pInp.value;
        if (isReg && pass.length < 6) {
          state.owner.error = 'Пароль должен быть не короче 6 символов';
          renderOwner();
          return;
        }
        btn.disabled = true;
        btn.textContent = isReg ? 'Создаём аккаунт…' : 'Входим…';
        state.owner.error = '';
        try {
          if (isReg) {
            const res = await signUp(email, pass);
            state.owner.passInput = '';
            if (res.confirmRequired) {
              state.owner.authMode = 'login';
              showToast('Проверьте почту для подтверждения аккаунта', 'ok');
              renderOwner();
              return;
            }
            showToast('Аккаунт создан!', 'ok');
          } else {
            await signIn(email, pass);
            state.owner.passInput = '';
            showToast('Вход выполнен', 'ok');
          }
          await loadOwnerData();
        } catch (err) {
          state.owner.error = String(err.message || (isReg ? 'Не удалось зарегистрироваться' : 'Не удалось войти'));
          renderOwner();
        }
      };
      return;
    }

    if (state.owner.loading && state.owner.isOwner === null) {
      el.innerHTML = `
        <div class="view-header"><h2>Кабинет владельца</h2></div>
        <div class="card empty-state"><div class="spinner"></div><p class="muted small mt-8">Проверяем доступ…</p></div>
      `;
      return;
    }

    if (state.owner.isOwner === false) {
      const list = state.owner.clientBookings || [];
      const rowsHtml = list.length
        ? list.map((b) => {
            const svc = getService(b.service_id);
            const svcName = svc ? svc.n : `Удалённая услуга (${b.service_id})`;
            const stCls = b.status === 'done' ? 'status-done' : (b.status === 'cancelled' ? 'status-cancelled' : 'status-new');
            const stLbl = b.status === 'done' ? 'Выполнена' : (b.status === 'cancelled' ? 'Отменена' : 'Активна');
            const dtStr = fmtDateTime(b.start);
            return `
              <div class="booking-row">
                <div class="booking-top">
                  <div>
                    <div class="booking-name">${esc(svcName)}</div>
                    <div class="muted small">${esc(dtStr)} · Бокс №${Number(b.box)}</div>
                  </div>
                  <span class="status-badge ${stCls}">${esc(stLbl)}</span>
                </div>
                <div class="booking-meta small">
                  <span>${esc(b.car)}</span>
                  <span>${fmtPrice(b.price)}</span>
                </div>
                ${b.can_cancel ? `
                  <div class="booking-actions">
                    <button type="button" class="btn btn-danger btn-sm" data-client-cancel="${esc(b.id)}">Отменить запись</button>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('')
        : `
          <div class="card empty-state">
            <div class="empty-icon" style="display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;margin:0 auto 12px;border-radius:16px;background:rgba(var(--accent-rgb),0.14);color:var(--accent);">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>
            </div>
            <h3>Записей пока нет</h3>
            <p class="muted small">Здесь появятся ваши записи.</p>
          </div>
        `;

      el.innerHTML = `
        <div class="view-header">
          <div>
            <h2>Мой кабинет</h2>
            <div class="muted small">${esc(s.email)}</div>
          </div>
          <button type="button" class="back-btn" id="owner-logout">Выйти</button>
        </div>
        ${state.owner.clientBookingsSupported ? rowsHtml : `
          <div class="card empty-state">
            <div class="empty-icon" style="display:inline-flex;align-items:center;justify-content:center;width:56px;height:56px;margin:0 auto 12px;border-radius:16px;background:rgba(var(--accent-rgb),0.14);color:var(--accent);">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>
            </div>
            <h3>Ваши записи в «${BIZ.name}»</h3>
            <p class="muted small">Здесь появятся ваши записи.</p>
          </div>
        `}
        <div class="actions-row mt-16" style="width:100%">
          <button type="button" class="btn btn-secondary" id="client-open-my">Моя запись</button>
          <button type="button" class="btn btn-primary" id="client-open-book">Записаться</button>
        </div>
      `;
      document.getElementById('owner-logout').onclick = () => {
        clearSession();
        renderOwner();
      };
      document.getElementById('client-open-my').onclick = () => switchTab('my');
      document.getElementById('client-open-book').onclick = () => switchTab('book');
      el.querySelectorAll('[data-client-cancel]').forEach((btn) => {
        btn.onclick = async () => {
          const id = btn.dataset.clientCancel;
          btn.disabled = true;
          btn.textContent = 'Отменяем…';
          try {
            const res = await ownerRpc('cancel_user_booking', { p_id: id });
            if (res && res.ok) {
              showToast('Запись отменена', 'ok');
              state.busyLoadedAt = 0;
              await loadOwnerData();
            } else {
              showToast('Нельзя отменить эту запись', 'error');
              btn.disabled = false;
              btn.textContent = 'Отменить запись';
            }
          } catch (_) {
            showToast('Ошибка отмены записи', 'error');
            btn.disabled = false;
            btn.textContent = 'Отменить запись';
          }
        };
      });
      return;
    }

    if (state.owner.isOwner === true && state.owner.pinRequired && !state.owner.pinUnlocked) {
      el.innerHTML = `
        <div class="view-header">
          <div>
            <h2>Панель владельца</h2>
            <div class="muted small">${esc(s.email || BIZ.name)}</div>
          </div>
          <button type="button" class="back-btn" id="owner-logout">Выйти</button>
        </div>
        <div class="card">
          <p class="muted small">Введите PIN-код владельца для входа в управление студией.</p>
          <form id="owner-pin-form">
            <div class="form-group">
              <label for="o-pin">PIN-код</label>
              <input id="o-pin" class="input" type="password" inputmode="numeric" autocomplete="off" placeholder="Минимум 4 символа" required>
            </div>
            ${state.owner.pinError ? `<div class="input-hint err mt-8">${esc(state.owner.pinError)}</div>` : ''}
            <button type="submit" id="owner-pin-btn" class="btn btn-primary mt-16">Открыть панель</button>
          </form>
        </div>
      `;
      document.getElementById('owner-logout').onclick = () => {
        clearSession();
        renderOwner();
      };
      document.getElementById('owner-pin-form').onsubmit = async (e) => {
        e.preventDefault();
        const pin = document.getElementById('o-pin').value;
        const btn = document.getElementById('owner-pin-btn');
        btn.disabled = true;
        btn.textContent = 'Проверяем…';
        state.owner.pinError = '';
        try {
          const ok = await ownerRpc('verify_owner_pin', { p_slug: SLUG, p_pin: pin });
          if (ok) {
            state.owner.pinUnlocked = true;
            sessionStorage.setItem(PIN_KEY, '1');
            showToast('Доступ открыт', 'ok');
            await loadOwnerData();
          } else {
            state.owner.pinError = 'Неверный PIN-код';
            renderOwner();
          }
        } catch (_) {
          state.owner.pinError = 'Не удалось проверить PIN-код';
          renderOwner();
        }
      };
      return;
    }

    el.innerHTML = `
      <div class="view-header">
        <div>
          <h2>Кабинет</h2>
          <div class="muted small">${esc(s.email || BIZ.name)}</div>
        </div>
        <button type="button" class="back-btn" id="owner-logout">Выйти</button>
      </div>

      <div class="sub-tabs">
        <button type="button" class="sub-tab ${state.owner.subTab === 'bookings' ? 'active' : ''}" data-sub="bookings">Записи</button>
        <button type="button" class="sub-tab ${state.owner.subTab === 'settings' ? 'active' : ''}" data-sub="settings">Настройки</button>
      </div>

      <div id="owner-sub-body"></div>
    `;

    document.getElementById('owner-logout').onclick = () => {
      clearSession();
      renderOwner();
    };

    el.querySelectorAll('.sub-tab').forEach((btn) => {
      btn.onclick = () => {
        state.owner.subTab = btn.dataset.sub;
        if (state.owner.subTab === 'settings' && !state.owner.draft) {
          state.owner.draft = cloneDraftFromRaw();
        }
        renderOwner();
      };
    });

    const body = document.getElementById('owner-sub-body');
    if (state.owner.subTab === 'bookings') {
      renderOwnerBookings(body);
    } else {
      if (!state.owner.draft) state.owner.draft = cloneDraftFromRaw();
      renderOwnerSettings(body);
    }
  }

  function renderOwnerBookings(container) {
    const all = state.owner.bookings || [];
    const activeCount = all.filter((b) => b.status === 'new').length;
    const doneCount = all.filter((b) => b.status === 'done').length;
    const revenue = all
      .filter((b) => b.status !== 'cancelled')
      .reduce((sum, b) => sum + Number(b.price || 0), 0);

    const filter = state.owner.filter;
    const list = filter === 'all' ? all : all.filter((b) => b.status === filter);

    const statusMap = {
      new: ['status-new', 'Новая'],
      done: ['status-done', 'Готово'],
      cancelled: ['status-cancelled', 'Отменена']
    };

    container.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-val">${activeCount}</div>
          <div class="kpi-lbl">Новых</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${doneCount}</div>
          <div class="kpi-lbl">Готово</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${Number(revenue).toLocaleString('ru-RU')} ₽</div>
          <div class="kpi-lbl">Сумма</div>
        </div>
      </div>

      <div class="filter-row">
        <button type="button" class="filter-chip ${filter === 'all' ? 'active' : ''}" data-f="all">Все (${all.length})</button>
        <button type="button" class="filter-chip ${filter === 'new' ? 'active' : ''}" data-f="new">Новые</button>
        <button type="button" class="filter-chip ${filter === 'done' ? 'active' : ''}" data-f="done">Готово</button>
        <button type="button" class="filter-chip ${filter === 'cancelled' ? 'active' : ''}" data-f="cancelled">Отменены</button>
        <button type="button" class="filter-chip" id="owner-refresh">↻ Обновить</button>
      </div>

      ${state.owner.error ? `<div class="card empty-state"><p class="input-hint err">${esc(state.owner.error)}</p></div>` : ''}

      ${list.length === 0 ? `
        <div class="card empty-state">
          <div class="empty-icon">📋</div>
          <h3>Записей нет</h3>
          <p class="muted small">Здесь появятся заявки клиентов.</p>
        </div>
      ` : list.map((b) => {
        const svc = getService(b.service_id);
        const svcName = svc ? svc.n : 'Удалённая услуга';
        const [stCls, stLbl] = statusMap[b.status] || ['status-new', b.status];
        const rawTel = String(b.phone || '').replace(/[^\d+]/g, '');
        return `
          <div class="booking-card">
            <div class="booking-head">
              <div>
                <div class="booking-title">${esc(svcName)} · ${fmtPrice(b.price)}</div>
                <div class="booking-sub">${esc(fmtDateTime(b.start))} · Бокс №${esc(b.box)}</div>
              </div>
              <span class="status-badge ${stCls}">${esc(stLbl)}</span>
            </div>
            <div class="kv-list" style="margin-top:10px; gap:6px;">
              <div class="kv-row"><span>Клиент</span><span>${esc(b.name)}</span></div>
              <div class="kv-row"><span>Телефон</span><span><a href="tel:${esc(rawTel)}" style="color:var(--accent);text-decoration:none;">${esc(b.phone)}</a></span></div>
              <div class="kv-row"><span>Авто</span><span>${esc(b.car)}</span></div>
            </div>
            ${b.status === 'new' ? `
              <div class="booking-actions">
                <button type="button" class="btn btn-primary" data-st-id="${esc(b.id)}" data-st-val="done">Готово</button>
                <button type="button" class="btn btn-danger" data-st-id="${esc(b.id)}" data-st-val="cancelled">Отмена</button>
              </div>
            ` : ''}
          </div>
        `;
      }).join('')}
    `;

    container.querySelectorAll('[data-f]').forEach((btn) => {
      btn.onclick = () => {
        state.owner.filter = btn.dataset.f;
        renderOwnerBookings(container);
      };
    });

    const refBtn = document.getElementById('owner-refresh');
    if (refBtn) refBtn.onclick = () => loadOwnerData();

    container.querySelectorAll('[data-st-id]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.dataset.stId;
        const val = btn.dataset.stVal;
        if (val === 'cancelled' && !confirm('Отменить запись клиента?')) return;
        btn.disabled = true;
        try {
          const res = await ownerRpc('owner_set_status', { p_id: id, p_status: val });
          if (!res || !res.ok) throw new Error((res && res.error) || 'error');
          state.busyLoadedAt = 0;
          showToast(val === 'done' ? 'Отмечено: Готово' : 'Запись отменена', 'ok');
          await loadOwnerData();
        } catch (err) {
          showToast('Не удалось изменить статус', 'error');
          btn.disabled = false;
        }
      };
    });
  }

  function renderOwnerSettings(container) {
    const d = state.owner.draft;
    const validHero = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(d.hero || '');

    container.innerHTML = `
      <div class="card">
        <h3>Баннер</h3>
        <div class="mt-8">
          ${validHero
            ? `<img class="banner-preview" src="${d.hero}" alt="Баннер студии">`
            : `<div class="banner-empty">Баннер не загружен — отображается схематичная иллюстрация.</div>`}
        </div>
        <input id="cfg-hero-file" type="file" accept="image/*" style="display:none">
        <div class="booking-actions">
          <button type="button" class="btn btn-secondary" id="cfg-hero-pick">Загрузить фото</button>
          ${validHero ? `<button type="button" class="btn btn-danger" id="cfg-hero-del">Убрать</button>` : ''}
        </div>
        <div class="input-hint mt-8">Фото автоматически сжимается до 1200 px (JPEG).</div>
      </div>

      <div class="card mt-12">
        <h3>Основные данные</h3>
        <div class="form-group">
          <label for="cfg-name">Название студии</label>
          <input id="cfg-name" class="input" type="text" value="${esc(d.name)}">
        </div>
        <div class="form-group">
          <label for="cfg-tag">Слоган</label>
          <input id="cfg-tag" class="input" type="text" value="${esc(d.tag)}">
        </div>
        <div class="form-group">
          <label for="cfg-phone">Телефон</label>
          <input id="cfg-phone" class="input" type="text" value="${esc(d.phone)}">
        </div>
        <div class="form-group">
          <label for="cfg-addr">Адрес</label>
          <input id="cfg-addr" class="input" type="text" value="${esc(d.addr)}">
        </div>
        <div class="grid-3 mt-12">
          <div class="form-group" style="margin-top:0">
            <label for="cfg-open">С (ч)</label>
            <input id="cfg-open" class="input" type="number" min="0" max="23" value="${esc(d.open)}">
          </div>
          <div class="form-group" style="margin-top:0">
            <label for="cfg-close">До (ч)</label>
            <input id="cfg-close" class="input" type="number" min="1" max="24" value="${esc(d.close)}">
          </div>
          <div class="form-group" style="margin-top:0">
            <label for="cfg-boxes">Боксов</label>
            <input id="cfg-boxes" class="input" type="number" min="1" max="10" value="${esc(d.boxes)}">
          </div>
        </div>
        <div class="form-group">
          <label for="cfg-accent">Цвет акцента</label>
          <div class="color-row">
            <input id="cfg-accent-pick" class="color-picker" type="color" value="${/^#[0-9a-fA-F]{6}$/.test(d.accent) ? d.accent : '#4690FF'}">
            <input id="cfg-accent" class="input" type="text" placeholder="#4690FF" value="${esc(d.accent)}">
          </div>
        </div>
      </div>

      <div class="card mt-12">
        <h3>Преимущества (до 3)</h3>
        ${[0, 1, 2].map((i) => `
          <div class="form-group">
            <input class="input" data-card-i="${i}" type="text" placeholder="Преимущество ${i + 1}" value="${esc(d.cards[i] || '')}">
          </div>
        `).join('')}
      </div>

      <div class="card mt-12">
        <div class="sv-edit-head">
          <h3>Услуги (${d.sv.length}/30)</h3>
          <button type="button" class="btn btn-secondary btn-sm" id="cfg-sv-add" ${d.sv.length >= 30 ? 'disabled' : ''}>+ Добавить</button>
        </div>

        ${d.sv.map((sv, i) => `
          <div class="sv-edit-card">
            <div class="sv-edit-head">
              <span class="muted small">Услуга ${i + 1}</span>
              <button type="button" class="btn btn-danger btn-sm" data-sv-del="${i}" ${d.sv.length <= 1 ? 'disabled' : ''}>Удалить</button>
            </div>
            <div class="form-group">
              <label>Название</label>
              <input class="input" data-sv-i="${i}" data-sv-f="n" type="text" value="${esc(sv.n)}">
            </div>
            <div class="grid-3 mt-8">
              <div class="form-group" style="margin-top:0">
                <label>Цена ₽</label>
                <input class="input" data-sv-i="${i}" data-sv-f="p" type="number" min="0" value="${esc(sv.p)}">
              </div>
              <div class="form-group" style="margin-top:0">
                <label>Мин.</label>
                <input class="input" data-sv-i="${i}" data-sv-f="m" type="number" min="15" max="960" value="${esc(sv.m)}">
              </div>
              <div class="form-group" style="margin-top:0">
                <label>Буфер</label>
                <input class="input" data-sv-i="${i}" data-sv-f="b" type="number" min="0" value="${esc(sv.b)}">
              </div>
            </div>
            <div class="form-group">
              <label>Ключевые слова для помощника (через |)</label>
              <input class="input" data-sv-i="${i}" data-sv-f="k" type="text" placeholder="мойка|комплекс" value="${esc(sv.k)}">
            </div>
          </div>
        `).join('')}
      </div>

      <button type="button" id="cfg-save" class="btn btn-primary mt-16" ${state.owner.savingCfg ? 'disabled' : ''}>
        ${state.owner.savingCfg ? 'Сохраняем…' : 'Сохранить настройки'}
      </button>

      ${state.owner.pinSupported ? `
        <div class="card mt-16">
          <h3>PIN-код панели владельца</h3>
          <p class="muted small mt-4">${state.owner.pinRequired
            ? 'Дополнительный PIN-код включён. Оставьте новый PIN пустым, чтобы отключить его.'
            : 'Установите второй пароль / PIN-код для дополнительной защиты входа в панель владельца.'}</p>
          ${state.owner.pinRequired ? `
            <div class="form-group mt-8">
              <label for="cfg-pin-cur">Текущий PIN-код</label>
              <input id="cfg-pin-cur" class="input" type="password" inputmode="numeric" autocomplete="off" placeholder="Текущий PIN">
            </div>
          ` : ''}
          <div class="form-group mt-8">
            <label for="cfg-pin-new">${state.owner.pinRequired ? 'Новый PIN-код (или пусто для отключения)' : 'Новый PIN-код (от 4 символов)'}</label>
            <input id="cfg-pin-new" class="input" type="password" inputmode="numeric" autocomplete="off" placeholder="Например, 4829">
          </div>
          <button type="button" id="cfg-pin-save" class="btn btn-secondary mt-8">
            ${state.owner.pinRequired ? 'Обновить PIN-код' : 'Включить PIN-код'}
          </button>
        </div>
      ` : ''}
    `;

    // Привязка баннера
    const fileInp = document.getElementById('cfg-hero-file');
    document.getElementById('cfg-hero-pick').onclick = () => fileInp.click();
    fileInp.onchange = async () => {
      const f = fileInp.files && fileInp.files[0];
      if (!f) return;
      try {
        showToast('Сжимаем фото…');
        d.hero = await compressBannerFile(f);
        renderOwnerSettings(container);
        showToast('Фото готово — нажмите «Сохранить настройки»', 'ok');
      } catch (_) {
        showToast('Не удалось обработать фото', 'error');
      }
    };
    const delHero = document.getElementById('cfg-hero-del');
    if (delHero) {
      delHero.onclick = () => {
        d.hero = '';
        renderOwnerSettings(container);
      };
    }

    // Привязка основных полей
    const bindVal = (id, key, isNum) => {
      const inp = document.getElementById(id);
      if (!inp) return;
      inp.oninput = () => { d[key] = isNum ? Number(inp.value) : inp.value; };
    };
    bindVal('cfg-name', 'name', false);
    bindVal('cfg-tag', 'tag', false);
    bindVal('cfg-phone', 'phone', false);
    bindVal('cfg-addr', 'addr', false);
    bindVal('cfg-open', 'open', true);
    bindVal('cfg-close', 'close', true);
    bindVal('cfg-boxes', 'boxes', true);

    const aPick = document.getElementById('cfg-accent-pick');
    const aText = document.getElementById('cfg-accent');
    aPick.oninput = () => { d.accent = aPick.value; aText.value = aPick.value; };
    aText.oninput = () => {
      d.accent = aText.value.trim();
      if (/^#[0-9a-fA-F]{6}$/.test(d.accent)) aPick.value = d.accent;
    };

    // Преимущества
    container.querySelectorAll('[data-card-i]').forEach((inp) => {
      inp.oninput = () => { d.cards[Number(inp.dataset.cardI)] = inp.value; };
    });

    // Услуги
    container.querySelectorAll('[data-sv-i]').forEach((inp) => {
      inp.oninput = () => {
        const i = Number(inp.dataset.svI);
        const f = inp.dataset.svF;
        d.sv[i][f] = (f === 'p' || f === 'm' || f === 'b') ? Number(inp.value) : inp.value;
      };
    });

    container.querySelectorAll('[data-sv-del]').forEach((btn) => {
      btn.onclick = () => {
        if (d.sv.length <= 1) return;
        d.sv.splice(Number(btn.dataset.svDel), 1);
        renderOwnerSettings(container);
      };
    });

    document.getElementById('cfg-sv-add').onclick = () => {
      if (d.sv.length >= 30) return;
      d.sv.push({
        id: 's' + Date.now().toString(36).slice(-5),
        n: 'Новая услуга',
        p: 3000,
        m: 60,
        b: 0,
        k: ''
      });
      renderOwnerSettings(container);
    };

    document.getElementById('cfg-save').onclick = saveOwnerSettings;

    const pinBtn = document.getElementById('cfg-pin-save');
    if (pinBtn) {
      pinBtn.onclick = async () => {
        const curInp = document.getElementById('cfg-pin-cur');
        const newInp = document.getElementById('cfg-pin-new');
        const curPin = curInp ? curInp.value : '';
        const newPin = newInp ? newInp.value.trim() : '';
        if (newPin && (newPin.length < 4 || newPin.length > 32)) {
          return showToast('PIN-код должен быть от 4 до 32 символов', 'error');
        }
        pinBtn.disabled = true;
        pinBtn.textContent = 'Сохраняем…';
        try {
          const res = await ownerRpc('owner_set_pin', {
            p_slug: SLUG,
            p_current_pin: curPin,
            p_new_pin: newPin
          });
          if (!res || !res.ok) {
            const err = (res && res.error) || 'error';
            if (err === 'wrong_pin') return showToast('Неверный текущий PIN-код', 'error');
            if (err === 'bad_pin') return showToast('PIN-код должен быть от 4 до 32 символов', 'error');
            return showToast('Не удалось обновить PIN-код', 'error');
          }
          state.owner.pinRequired = Boolean(res.enabled);
          if (res.enabled) {
            state.owner.pinUnlocked = true;
            sessionStorage.setItem(PIN_KEY, '1');
            showToast('PIN-код включён', 'ok');
          } else {
            state.owner.pinUnlocked = false;
            sessionStorage.removeItem(PIN_KEY);
            showToast('PIN-код отключён', 'ok');
          }
          renderOwnerSettings(container);
        } catch (_) {
          showToast('Ошибка при сохранении PIN-кода', 'error');
        } finally {
          pinBtn.disabled = false;
        }
      };
    }
  }

  async function saveOwnerSettings() {
    const d = state.owner.draft;
    if (!d) return;
    const payload = {
      name: String(d.name || '').trim(),
      tag: String(d.tag || '').trim(),
      phone: String(d.phone || '').trim(),
      addr: String(d.addr || '').trim(),
      open: Math.trunc(Number(d.open)),
      close: Math.trunc(Number(d.close)),
      boxes: Math.trunc(Number(d.boxes)),
      accent: String(d.accent || '').trim(),
      hero: String(d.hero || ''),
      cards: (d.cards || []).map((c) => String(c || '').trim()).filter(Boolean).slice(0, 3),
      sv: (d.sv || []).map((s) => ({
        id: String(s.id || '').trim() || ('s' + Math.random().toString(36).slice(2, 7)),
        n: String(s.n || '').trim(),
        p: Math.trunc(Number(s.p)),
        m: Math.trunc(Number(s.m)),
        b: Math.max(0, Math.trunc(Number(s.b || 0))),
        k: String(s.k || '').trim()
      }))
    };

    if (payload.name.length < 2) return showToast('Название должно быть не короче 2 символов', 'error');
    if (payload.boxes < 1 || payload.boxes > 10) return showToast('Боксов должно быть от 1 до 10', 'error');
    if (payload.open < 0 || payload.open >= payload.close || payload.close > 24) return showToast('Проверьте часы работы', 'error');
    if (!/^#[0-9a-fA-F]{6}$/.test(payload.accent)) return showToast('Цвет должен быть в формате #RRGGBB', 'error');
    if (payload.hero && !/^data:image\/(jpeg|png|webp);base64,/.test(payload.hero)) return showToast('Некорректный формат баннера', 'error');
    if (payload.sv.length < 1 || payload.sv.length > 30) return showToast('Услуг должно быть от 1 до 30', 'error');
    for (const sv of payload.sv) {
      if (sv.n.length < 2 || sv.p < 0 || sv.m < 15 || sv.m > 960) {
        return showToast(`Проверьте услугу «${sv.n || '?'}» (название ≥2, цена ≥0, 15–960 мин)`, 'error');
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
    if (bytes >= 900 * 1024) return showToast('Настройки слишком большие (≥900 КБ). Уменьшите баннер.', 'error');

    state.owner.savingCfg = true;
    const btn = document.getElementById('cfg-save');
    if (btn) { btn.disabled = true; btn.textContent = 'Сохраняем…'; }

    try {
      const res = await ownerRpc('owner_update_config', { p_slug: SLUG, p_config: payload });
      if (!res || !res.ok) throw new Error((res && res.error) || 'bad_config');

      const tenant = await rpc('get_tenant', { p_slug: SLUG });
      if (tenant && tenant.config) {
        TZ = tenant.tz || TZ;
        RAW = tenant.config;
        BIZ = sanitizeConfig(RAW);
        applyAccent(BIZ.accent, Boolean(BIZ.hero));
        document.title = RAW.name || 'Онлайн-запись';
        renderHome();
      }
      state.owner.draft = cloneDraftFromRaw();
      state.busyLoadedAt = 0;
      showToast('Настройки сохранены', 'ok');
    } catch (err) {
      showToast('Ошибка сохранения: ' + String(err.message || ''), 'error');
    } finally {
      state.owner.savingCfg = false;
      if (state.tab === 'owner') renderOwner();
    }
  }

  /* ───────────────────────── Старт ───────────────────────── */

  async function init() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.onclick = () => switchTab(btn.dataset.tab);
    });

    try {
      const tenant = await rpc('get_tenant', { p_slug: SLUG });
      if (!tenant || !tenant.config) throw new Error('not_found');

      TZ = tenant.tz || 'Europe/Moscow';
      RAW = tenant.config;
      BIZ = sanitizeConfig(RAW);
      applyAccent(BIZ.accent, Boolean(BIZ.hero));
      document.title = RAW.name || 'Онлайн-запись';

      state.days = buildWorkDays();
      if (RAW.sv && RAW.sv[0]) state.serviceId = String(RAW.sv[0].id);
      if (state.days[0]) state.dateKey = state.days[0].key;

      renderHome();
      loadBusy(true).catch(() => {});
      document.getElementById('loading').classList.add('hidden');
    } catch (err) {
      document.getElementById('loading').classList.add('hidden');
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      const et = document.getElementById('error-title');
      const ed = document.getElementById('error-desc');
      const m = String((err && err.message) || '');
      if (m === 'not_found') {
        if (et) et.textContent = 'Студия не найдена';
        if (ed) ed.textContent = 'Проверьте ссылку или попробуйте обновить страницу.';
      } else if (m === 'timeout') {
        if (et) et.textContent = 'Нет ответа от сервера';
        if (ed) ed.textContent = 'Запрос к базе данных превысил 10 секунд. Попробуйте обновить страницу или сменить сеть.';
      } else {
        if (et) et.textContent = 'Не удалось загрузить';
        if (ed) ed.textContent = 'Ошибка соединения с сервером. Проверьте интернет и попробуйте снова.';
      }
      const es = document.getElementById('error-screen');
      if (es) es.classList.add('active');
    }
  }

  init();
})();
