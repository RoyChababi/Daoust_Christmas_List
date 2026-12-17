// Shared UI helpers: DOM builder, storage, toast, modal, confirm, formatting.
window.UI = (function () {
  'use strict';
  const { t } = window.I18N;

  function store(key, val) {
    try {
      if (val == null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(val));
    } catch (e) { /* storage blocked: the app still works for this visit */ }
  }
  function load(key) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : null; } catch (e) { return null; }
  }

  // el('div', {class: 'x', onclick: fn}, child, 'text', [more])
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'text') n.textContent = v;
        else if (k === 'value') n.value = v;
        else if (k === 'checked') n.checked = !!v;
        else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
        else if (v === true) n.setAttribute(k, '');
        else n.setAttribute(k, String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return n;
  }

  function fmtPrice(p) {
    if (p == null || p === '') return null;
    const loc = window.I18N.lang === 'fr' ? 'fr-CA' : 'en-CA';
    return new Intl.NumberFormat(loc, { style: 'currency', currency: 'CAD' }).format(Number(p));
  }

  function errMsg(err) {
    const code = (err && err.code) || 'E_UNKNOWN';
    const vars = Object.assign({ next: new Date().getFullYear() + 1 }, (err && err.data) || {});
    const msg = t('errors.' + code, vars);
    return msg === 'errors.' + code ? t('errors.E_UNKNOWN') : msg;
  }

  // Stable colour for a person's initial.
  const AVATAR_TONES = ['spruce', 'cranberry', 'brass', 'pine', 'plum', 'slate'];
  function avatar(name, size) {
    const s = String(name || '?').trim();
    let h = 0;
    for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return el('span', { class: 'avatar tone-' + AVATAR_TONES[h % AVATAR_TONES.length] + (size ? ' avatar-' + size : ''),
                        'aria-hidden': 'true', text: (s[0] || '?').toUpperCase() });
  }

  // ---- toast ----
  let toastTimer = null;
  function toast(msg, kind) {
    let box = document.getElementById('toast');
    if (!box) {
      box = el('div', { id: 'toast', role: 'status', 'aria-live': 'polite' });
      document.body.append(box);
    }
    box.textContent = msg;
    box.className = 'toast show ' + (kind || 'ok');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.className = 'toast'; }, kind === 'error' ? 6000 : 3000);
  }
  function hideToast() {
    const box = document.getElementById('toast');
    if (box) box.className = 'toast';
  }

  // ---- modal ----
  // actions: [{label, kind, submit, onClick(event, close, button)}]
  function openModal({ title, body, actions }) {
    const prevFocus = document.activeElement;
    const overlay = el('div', { class: 'modal-overlay' });
    const panel = el('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
    const close = () => {
      overlay.remove();
      document.body.classList.remove('no-scroll');
      if (prevFocus && prevFocus.focus) prevFocus.focus();
    };
    const footer = el('div', { class: 'modal-actions' },
      (actions || []).map((a) => el('button', {
        type: a.submit ? 'submit' : 'button',
        class: 'btn ' + (a.kind || 'quiet'),
        onclick: a.submit ? null : (e) => a.onClick(e, close),
        text: a.label,
      })));
    const form = el('form', { novalidate: true, onsubmit: (e) => {
      e.preventDefault();
      const submit = (actions || []).find((a) => a.submit);
      if (submit) submit.onClick(e, close, footer.querySelector('button[type=submit]'));
    } }, el('h2', { text: title }), body, footer);
    panel.append(form);
    overlay.append(panel);
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    document.body.append(overlay);
    document.body.classList.add('no-scroll');
    const first = panel.querySelector('input:not([type=checkbox]), select, textarea');
    (first || panel.querySelector('button')).focus();
    return close;
  }

  function confirmBox(message, { okLabel, danger, typeWord } = {}) {
    return new Promise((resolve) => {
      const input = typeWord ? el('input', { type: 'text', autocomplete: 'off', autocapitalize: 'characters',
                                              'aria-label': t('typeToConfirm', { word: typeWord }) }) : null;
      openModal({
        title: t('confirm'),
        body: el('div', null, el('p', { text: message }),
          typeWord ? el('p', { class: 'muted small', text: t('typeToConfirm', { word: typeWord }) }) : null, input),
        actions: [
          { label: t('cancel'), onClick: (e, close) => { close(); resolve(false); } },
          { label: okLabel || t('yes'), kind: danger ? 'danger' : 'primary', submit: true,
            onClick: (e, close) => {
              if (typeWord && input.value.trim().toUpperCase() !== typeWord) { input.focus(); return; }
              close(); resolve(true);
            } },
        ],
      });
    });
  }

  // A labelled form field.
  function field(id, label, input, hint) {
    input.id = input.id || id;
    return el('div', { class: 'field' },
      el('label', { for: id, text: label }), input,
      hint ? el('p', { class: 'hint', text: hint }) : null);
  }

  // 4-digit PIN input that shows dots and a numeric keypad on phones.
  function pinInput(id, label) {
    return el('input', { type: 'password', id, inputmode: 'numeric', pattern: '[0-9]*', maxlength: '4',
                         autocomplete: 'off', class: 'pin', 'aria-label': label || null });
  }

  return { store, load, el, fmtPrice, errMsg, avatar, toast, hideToast, openModal, confirmBox, field, pinInput };
})();
