(function () {
  'use strict';

  const { t } = window.I18N;
  const Api = window.Api;
  const Excel = window.Excel;
  const Clean = Excel.Clean;
  const { el, store, load, toast, hideToast, openModal, confirmBox, errMsg, fmtPrice, avatar, field, pinInput } = window.UI;

  const LS = { session: 'xmas.session', code: 'xmas.passcode', hideClaimed: 'xmas.hideClaimed' };
  const root = document.getElementById('app');

  // ------------------------------------------------------------------
  // Session
  // ------------------------------------------------------------------

  // { token, member: {id, name, is_admin, email, notify_email}, family: {id, name}, families: [...] }
  let session = load(LS.session);
  if (session) Api.setToken(session.token);

  function saveSession(s) {
    session = s;
    store(LS.session, s);
    Api.setToken(s ? s.token : null);
  }

  // Merge fresh info from the server (get_session / switch_family / update_my_account).
  function refreshSession(info) {
    if (!session || !info) return;
    saveSession(Object.assign({}, session, info));
  }

  async function logOut() {
    await Api.logout();
    saveSession(null);
    location.hash = '';
    render();
  }

  function forceLogout() {
    saveSession(null);
    if (!location.hash.startsWith('#/invite/')) location.hash = '';
    render().then(() => toast(t('errors.E_SESSION'), 'error'));
  }

  // Run an action with a busy button and friendly errors. Returns the result or undefined.
  async function act(button, fn) {
    if (button) { button.disabled = true; button.classList.add('busy'); }
    try {
      return await fn();
    } catch (err) {
      if (err && err.code === 'E_SESSION') { forceLogout(); return undefined; }
      toast(errMsg(err), 'error');
      return undefined;
    } finally {
      if (button) { button.disabled = false; button.classList.remove('busy'); }
    }
  }

  function langButton(extraClass) {
    const list = window.I18N.AVAILABLE;
    if (list.length < 2) return null;
    const next = list[(list.indexOf(window.I18N.lang) + 1) % list.length];
    return el('button', { type: 'button', class: 'lang ' + (extraClass || ''), lang: next,
      'aria-label': t('switchLanguage'), text: next.toUpperCase(),
      onclick: () => { window.I18N.setLang(next); render(); } });
  }

  // ------------------------------------------------------------------
  // Login: family code -> name -> PIN
  // ------------------------------------------------------------------

  function loginShell(...content) {
    document.title = t('appTitle');
    root.replaceChildren(el('div', { class: 'login' },
      el('div', { class: 'login-top' }, langButton('on-dark')),
      el('div', { class: 'login-brand' },
        el('div', { class: 'brand-tag', 'aria-hidden': 'true' }, el('span', { class: 'brand-hole' })),
        el('h1', { text: t('appTitle') }),
        el('p', { text: t('appTagline') })),
      el('div', { class: 'login-card' }, content)));
  }

  function errorLine() { return el('p', { class: 'form-error', role: 'alert' }); }

  async function renderLogin() {
    const code = load(LS.code);
    if (code) {
      loginShell(el('p', { class: 'muted center', text: t('loading') }));
      try {
        return renderPickName(code, await Api.findFamily(code));
      } catch (err) {
        if (err.code === 'E_BAD_PASSCODE') store(LS.code, null);
        else return renderCode(errMsg(err));
      }
    }
    renderCode();
  }

  function renderCode(errorText) {
    const input = el('input', { type: 'text', id: 'code', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '8',
                                autocomplete: 'off', class: 'code-input', required: true });
    const error = errorLine();
    error.textContent = errorText || '';
    const button = el('button', { type: 'submit', class: 'btn primary block', text: t('continue') });
    const form = el('form', { onsubmit: async (e) => {
      e.preventDefault();
      const code = input.value.replace(/\s/g, '');
      if (!code) { input.focus(); return; }
      error.textContent = '';
      button.disabled = true;
      try {
        const fam = await Api.findFamily(code);
        store(LS.code, code);
        renderPickName(code, fam);
      } catch (err) {
        error.textContent = errMsg(err);
        button.disabled = false;
        input.select();
      }
    } },
      el('h2', { text: t('codeTitle') }),
      el('p', { class: 'muted', text: t('codeIntro') }),
      field('code', t('codeLabel'), input),
      error, button);
    loginShell(form);
    input.focus();
  }

  function renderPickName(code, fam) {
    let members = fam.members;
    let chosen = null;
    const error = errorLine();
    const people = el('div', { class: 'name-grid', role: 'radiogroup', 'aria-label': t('whoTitle') });
    const pinArea = el('div', { class: 'pin-area' });

    function drawPeople() {
      people.replaceChildren(...members.map((m) => el('button', {
        type: 'button', role: 'radio', 'aria-checked': String(chosen === m),
        class: 'name-chip' + (chosen === m ? ' selected' : ''),
        onclick: () => { chosen = m; drawPeople(); drawPin(); },
      }, avatar(m.name, 'sm'), el('span', { text: m.name }))));
    }

    let pin, pin2, button;
    function drawPin() {
      error.textContent = '';
      if (!chosen) { pinArea.replaceChildren(); return; }
      pin = pinInput('pin');
      pin2 = chosen.has_pin ? null : pinInput('pin2');
      button = el('button', { type: 'submit', class: 'btn primary block',
                              text: chosen.has_pin ? t('logIn') : t('setPinAndLogIn') });
      pinArea.replaceChildren(
        chosen.has_pin
          ? field('pin', t('pinLabel', { name: chosen.name }), pin, t('forgotPin'))
          : el('div', null,
              el('p', { class: 'note', text: t('pinNewIntro') }),
              el('div', { class: 'field-row' },
                field('pin', t('pinNewLabel'), pin),
                field('pin2', t('pinConfirmLabel'), pin2))),
        error, button);
      pin.focus();
    }

    const form = el('form', { onsubmit: async (e) => {
      e.preventDefault();
      if (!chosen) return;
      const p = (pin.value || '').trim();
      if (!/^\d{4}$/.test(p)) { error.textContent = t('pinMustBe4'); pin.focus(); return; }
      if (pin2 && pin2.value.trim() !== p) { error.textContent = t('pinMismatch'); pin2.value = ''; pin2.focus(); return; }
      button.disabled = true;
      try {
        const s = chosen.has_pin ? await Api.login(code, chosen.id, p) : await Api.setPin(code, chosen.id, p);
        saveSession(s);
        location.hash = '#/list';
        render();
      } catch (err) {
        button.disabled = false;
        if (err.code === 'E_BAD_PASSCODE') { store(LS.code, null); return renderCode(errMsg(err)); }
        if (['E_PIN_ALREADY_SET', 'E_NO_PIN', 'E_NO_MEMBER'].includes(err.code)) {
          // Something changed meanwhile (PIN set elsewhere, person removed): reload the names.
          const msg = errMsg(err);
          try { members = (await Api.findFamily(code)).members; } catch (e2) { /* keep old list */ }
          chosen = members.find((m) => chosen && m.id === chosen.id) || null;
          drawPeople(); drawPin();
          error.textContent = msg;
          return;
        }
        error.textContent = err.code === 'E_BAD_PIN' ? t('badPinLeft', { n: err.data.attempts_left }) : errMsg(err);
        pin.value = '';
        if (pin2) pin2.value = '';
        pin.focus();
      }
    } },
      el('p', { class: 'family-kicker', text: t('familyOf', { name: fam.family.name }) }),
      el('h2', { text: t('whoTitle') }),
      people, pinArea,
      el('button', { type: 'button', class: 'link-btn', text: t('differentCode'),
                     onclick: () => { store(LS.code, null); renderCode(); } }));
    drawPeople();
    loginShell(form);
  }

  // Invite link: #/invite/<token>
  async function renderInvite(invite) {
    loginShell(el('p', { class: 'muted center', text: t('loading') }));
    let info;
    try {
      info = await Api.inviteInfo(invite);
    } catch (err) {
      return loginShell(el('div', null,
        el('h2', { text: t('inviteInvalidTitle') }),
        el('p', { text: errMsg(err) }),
        el('button', { class: 'btn primary block', text: t('goToLogin'),
                       onclick: () => { location.hash = ''; render(); } })));
    }
    const pin = pinInput('pin');
    const pin2 = info.has_pin ? null : pinInput('pin2');
    const error = errorLine();
    const button = el('button', { type: 'submit', class: 'btn primary block',
                                  text: info.has_pin ? t('logIn') : t('setPinAndLogIn') });
    const form = el('form', { onsubmit: async (e) => {
      e.preventDefault();
      const p = pin.value.trim();
      if (!/^\d{4}$/.test(p)) { error.textContent = t('pinMustBe4'); pin.focus(); return; }
      if (pin2 && pin2.value.trim() !== p) { error.textContent = t('pinMismatch'); pin2.value = ''; pin2.focus(); return; }
      button.disabled = true;
      try {
        if (session) await Api.logout();
        saveSession(await Api.acceptInvite(invite, p));
        location.hash = '#/list';
        render();
        toast(t('welcome', { name: session.member.name }));
      } catch (err) {
        button.disabled = false;
        error.textContent = err.code === 'E_BAD_PIN' ? t('badPinLeft', { n: err.data.attempts_left }) : errMsg(err);
        pin.value = '';
        if (pin2) pin2.value = '';
        pin.focus();
      }
    } },
      el('p', { class: 'family-kicker', text: t('familyOf', { name: info.family_name }) }),
      el('h2', { text: t('inviteHello', { name: info.member_name }) }),
      info.has_pin
        ? field('pin', t('pinLabel', { name: info.member_name }), pin, t('forgotPin'))
        : el('div', null,
            el('p', { class: 'note', text: t('pinNewIntro') }),
            el('div', { class: 'field-row' }, field('pin', t('pinNewLabel'), pin), field('pin2', t('pinConfirmLabel'), pin2))),
      error, button);
    loginShell(form);
    pin.focus();
  }

  // ------------------------------------------------------------------
  // App shell + routing
  // ------------------------------------------------------------------

  const ROUTES = [
    { hash: '#/list', label: 'navMyList', icon: 'list', view: viewMyList },
    { hash: '#/family', label: 'navFamily', icon: 'people', view: viewFamily },
    { hash: '#/claims', label: 'navClaims', icon: 'gift', view: viewClaims },
    { hash: '#/account', label: 'navAccount', icon: 'person', view: viewAccount, hidden: true },
    { hash: '#/admin', label: 'navAdmin', icon: 'gear', view: viewAdmin, admin: true },
  ];

  const ICONS = {
    list: 'M5 6h14M5 12h14M5 18h9',
    people: 'M8.5 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7-1a2.5 2.5 0 1 0 0-5M3 19c0-3 2.5-5 5.5-5s5.5 2 5.5 5M16 14c2.5 0 4.5 1.8 4.5 4.5',
    gift: 'M4 10h16v10H4zM3 7h18v3H3zM12 7v13M12 7c-1.5-3-5-3.5-5-1.5S10 7 12 7Zm0 0c1.5-3 5-3.5 5-1.5S14 7 12 7Z',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14.5 3h-4l-.4 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z',
    person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 8c0-3.5 3-6 7-6s7 2.5 7 6',
  };
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'icon');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  function familySwitcher() {
    const fams = session.families || [];
    const current = session.family || {};
    if (fams.length < 2) return el('span', { class: 'family-name', text: t('familyOf', { name: current.name || '' }) });
    const select = el('select', { class: 'family-select', 'aria-label': t('switchFamily') },
      fams.map((f) => el('option', { value: String(f.id), text: t('familyOf', { name: f.name }) })));
    select.value = String(current.id);
    select.addEventListener('change', async () => {
      const info = await act(null, () => Api.switchFamily(Number(select.value)));
      if (info) {
        refreshSession(info);
        if (location.hash.startsWith('#/family/')) location.hash = '#/family';
        render();
        toast(t('switchedFamily', { name: info.family.name }));
      } else {
        select.value = String(current.id);
      }
    });
    return select;
  }

  function renderShell(activeHash) {
    const header = el('header', { class: 'top' },
      el('div', { class: 'top-inner' },
        el('div', { class: 'top-left' },
          el('a', { class: 'brand', href: '#/list' },
            el('span', { class: 'brand-tag sm', 'aria-hidden': 'true' }, el('span', { class: 'brand-hole' })),
            el('span', { class: 'brand-text', text: t('appTitleShort') })),
          familySwitcher()),
        el('div', { class: 'top-right' },
          langButton('on-dark'),
          el('a', { class: 'me' + (activeHash === '#/account' ? ' active' : ''), href: '#/account', 'aria-label': t('navAccount') },
            avatar(session.member.name, 'sm'), el('span', { class: 'me-name', text: session.member.name })))));

    const nav = el('nav', { class: 'tabs', 'aria-label': t('mainNav') },
      el('div', { class: 'tabs-inner' },
        ROUTES.filter((r) => !r.hidden && (!r.admin || session.member.is_admin)).map((r) =>
          el('a', { href: r.hash, class: 'tab' + (r.hash === activeHash ? ' active' : ''),
                    'aria-current': r.hash === activeHash ? 'page' : null },
            icon(r.icon), el('span', { class: 'tab-label', text: t(r.label) })))));

    const main = el('main', { id: 'main' });
    root.replaceChildren(header, nav, main);
    return main;
  }

  function loadingInto(main) {
    main.replaceChildren(el('p', { class: 'muted center pad', text: t('loading') }));
  }

  function errorInto(main, err, retry) {
    if (err && err.code === 'E_SESSION') return forceLogout();
    main.replaceChildren(el('div', { class: 'panel center' },
      el('p', { text: errMsg(err) }),
      el('button', { class: 'btn primary', onclick: retry, text: t('tryAgain') })));
  }

  let renderSeq = 0;
  let sessionChecked = false;
  async function render() {
    const seq = ++renderSeq;
    document.documentElement.lang = window.I18N.lang;
    const inv = location.hash.match(/^#\/invite\/([0-9a-f]{20,})$/i);
    if (inv) return renderInvite(inv[1]);
    if (!session) return renderLogin();

    // Once per page load, pick up family changes made by the admin.
    if (!sessionChecked) {
      sessionChecked = true;
      try { refreshSession(await Api.getSession()); }
      catch (err) { if (err.code === 'E_SESSION') return forceLogout(); }
      if (seq !== renderSeq) return;
    }

    let hash = location.hash || '#/list';
    let route = ROUTES.find((r) => hash === r.hash || hash.startsWith(r.hash + '/'));
    if (!route || (route.admin && !session.member.is_admin)) { hash = '#/list'; route = ROUTES[0]; }
    document.title = t(route.label) + ' · ' + t('appTitle');
    const main = renderShell(route.hash);
    const param = hash.slice(route.hash.length + 1) || null;
    loadingInto(main);
    const stillCurrent = () => seq === renderSeq;
    try {
      await route.view(main, param, stillCurrent);
    } catch (err) {
      if (stillCurrent()) errorInto(main, err, render);
    }
  }

  window.addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });

  function pageHead(title, intro, ...extra) {
    return el('section', { class: 'page-head' },
      el('h1', { text: title }),
      intro ? el('p', { class: 'lede', text: intro }) : null,
      extra);
  }

  // ------------------------------------------------------------------
  // Gift tags (shared item display)
  // ------------------------------------------------------------------

  function priorityMark(p) {
    if (!p) return null;
    return el('span', { class: 'prio prio-' + p, text: t('priority_' + p) });
  }

  function tagBody(item) {
    const href = Excel.safeHref(item.link);
    const price = fmtPrice(item.price);
    return el('div', { class: 'tag-body' },
      el('div', { class: 'tag-head' },
        el('h3', { class: 'tag-title', text: item.name }),
        priorityMark(item.priority)),
      (price || item.size_color) ? el('p', { class: 'tag-meta' },
        price ? el('span', { class: 'price', text: price }) : null,
        item.size_color ? el('span', { class: 'size', text: item.size_color }) : null) : null,
      item.notes ? el('p', { class: 'tag-notes', text: item.notes }) : null,
      href ? el('a', { class: 'tag-link', href, target: '_blank', rel: 'noopener noreferrer', text: t('viewLink') }) : null);
  }

  function giftTag(item, { state, ribbon, actions } = {}) {
    return el('li', { class: 'tag' + (state ? ' is-' + state : '') },
      el('div', { class: 'tag-paper' },
        el('span', { class: 'tag-hole', 'aria-hidden': 'true' }),
        ribbon ? el('span', { class: 'stamp', text: ribbon }) : null,
        tagBody(item),
        actions ? el('div', { class: 'tag-actions' }, actions) : null));
  }

  // ------------------------------------------------------------------
  // My list
  // ------------------------------------------------------------------

  async function viewMyList(main, _param, stillCurrent) {
    const items = await Api.getMyList();
    if (!stillCurrent()) return;
    drawMyList(main, items);
  }

  function drawMyList(main, items) {
    const fileInput = el('input', { type: 'file', accept: '.xlsx,.xls,.csv', class: 'visually-hidden', id: 'upload' });
    fileInput.addEventListener('change', () => {
      const f = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (f) startUpload(main, items, f);
    });
    const downloadBtn = el('button', { type: 'button', class: 'btn quiet', text: t('downloadExcel') });
    downloadBtn.addEventListener('click', () => act(downloadBtn, () => Excel.downloadTemplate(items, session.member.name)));

    main.replaceChildren(
      pageHead(t('myListTitle'), t('myListIntro'),
        el('div', { class: 'actions-row' },
          el('button', { class: 'btn primary', onclick: () => itemForm(main, null), text: t('addItem') }))),
      items.length
        ? el('ul', { class: 'tags' }, items.map((item) => giftTag(item, { actions: [
            el('button', { class: 'btn quiet small', onclick: () => itemForm(main, item), text: t('edit') }),
            el('button', { class: 'btn ghost small danger-text', text: t('delete'), onclick: async (e) => {
              const btn = e.currentTarget;
              if (!(await confirmBox(t('deleteItemConfirm', { name: item.name }), { okLabel: t('delete'), danger: true }))) return;
              const list = await act(btn, () => Api.deleteItem(item.id));
              if (list) { drawMyList(main, list); toast(t('itemDeleted')); }
            } }),
          ] })))
        : el('div', { class: 'empty' }, el('p', { text: t('emptyMyList') })),
      el('section', { class: 'panel excel' },
        el('h2', { text: t('excelTitle') }),
        el('p', { class: 'muted', text: t('excelHelp') }),
        el('div', { class: 'actions-row' },
          downloadBtn,
          el('label', { class: 'btn quiet', for: 'upload', tabindex: '0', role: 'button', text: t('uploadExcel'),
                        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } } }),
          fileInput)));
  }

  function itemForm(main, item) {
    const v = item || {};
    const f = {
      name: el('input', { type: 'text', maxlength: '200', value: v.name || '', required: true }),
      link: el('input', { type: 'url', inputmode: 'url', maxlength: '2000', value: v.link || '',
                          placeholder: 'https://', autocapitalize: 'none', autocorrect: 'off' }),
      price: el('input', { type: 'text', inputmode: 'decimal', value: v.price == null ? '' : String(v.price) }),
      size_color: el('input', { type: 'text', maxlength: '200', value: v.size_color || '' }),
      priority: el('select', null,
        ['', 'high', 'medium', 'low'].map((p) => el('option', { value: p, text: p ? t('priority_' + p) : t('priorityNone') }))),
      notes: el('textarea', { rows: '3', maxlength: '1000' }),
    };
    f.priority.value = v.priority || '';
    f.notes.value = v.notes || '';
    const error = errorLine();

    openModal({
      title: item ? t('editItemTitle') : t('addItemTitle'),
      body: el('div', null,
        field('f-name', t('fItem'), f.name, t('fItemHint')),
        field('f-link', t('fLink'), f.link, t('fLinkHint')),
        el('div', { class: 'field-row' }, field('f-price', t('fPrice'), f.price), field('f-prio', t('fPriority'), f.priority)),
        field('f-size', t('fSizeColor'), f.size_color),
        field('f-notes', t('fNotes'), f.notes),
        error),
      actions: [
        { label: t('cancel'), onClick: (e, close) => close() },
        { label: item ? t('save') : t('addItem'), kind: 'primary', submit: true, onClick: async (e, close, btn) => {
          const data = Clean.item({
            name: f.name.value, link: f.link.value, price: f.price.value,
            size_color: f.size_color.value, priority: f.priority.value, notes: f.notes.value,
          });
          if (!data.name) { error.textContent = t('errors.E_NAME_REQUIRED'); f.name.focus(); return; }
          error.textContent = '';
          if (btn) btn.disabled = true;
          try {
            const list = item ? await Api.updateItem(item.id, data) : await Api.addItem(data);
            close();
            drawMyList(main, list);
            toast(item ? t('itemSaved') : t('itemAdded'));
          } catch (err) {
            if (btn) btn.disabled = false;
            if (err.code === 'E_SESSION') { close(); return forceLogout(); }
            if (err.code === 'E_NOT_FOUND') { close(); render(); toast(errMsg(err), 'error'); return; }
            error.textContent = errMsg(err);
          }
        } },
      ],
    });
  }

  async function startUpload(main, current, file) {
    toast(t('uploadReading'));
    let parsed;
    try {
      parsed = await Excel.parseFile(file);
    } catch (err) {
      toast(errMsg(err), 'error');
      return;
    }
    hideToast();
    const d = Excel.diff(current, parsed.rows);
    const section = (label, list) => list.length
      ? el('details', { class: 'diff' },
          el('summary', { text: `${label} (${list.length})` }),
          el('ul', null, list.map((i) => el('li', { text: i.name }))))
      : null;
    const nothing = !d.added.length && !d.updated.length && !d.removed.length;
    openModal({
      title: t('uploadPreviewTitle'),
      body: el('div', null,
        el('p', { class: 'diff-summary', text: t('uploadPreviewSummary',
          { added: d.added.length, updated: d.updated.length, removed: d.removed.length }) }),
        d.unchanged ? el('p', { class: 'muted small', text: t('uploadUnchanged', { n: d.unchanged }) }) : null,
        parsed.skipped ? el('p', { class: 'note', text: t(parsed.skipped === 1 ? 'uploadSkippedOne' : 'uploadSkipped', { n: parsed.skipped }) }) : null,
        !parsed.rows.length && current.length ? el('p', { class: 'note warn', text: t('uploadAllRemovedWarn') }) : null,
        nothing ? el('p', { class: 'muted', text: t('uploadNothing') }) : null,
        section(t('uploadNew'), d.added),
        section(t('uploadUpdated'), d.updated),
        section(t('uploadRemoved'), d.removed)),
      actions: nothing
        ? [{ label: t('close'), kind: 'primary', submit: true, onClick: (e, close) => close() }]
        : [
            { label: t('cancel'), onClick: (e, close) => close() },
            { label: t('uploadConfirm'), kind: 'primary', submit: true, onClick: async (e, close, btn) => {
              const list = await act(btn, () => Api.upsertMyList(parsed.rows));
              if (list) { close(); drawMyList(main, list); toast(t('uploadDone')); }
            } },
          ],
    });
  }

  // ------------------------------------------------------------------
  // Family
  // ------------------------------------------------------------------

  const countText = (n) => (n === 0 ? t('itemCountZero') : n === 1 ? t('itemCountOne') : t('itemCount', { n }));

  async function viewFamily(main, param, stillCurrent) {
    if (param) return viewPerson(main, Number(param), stillCurrent);
    const members = await Api.getMembers();
    if (!stillCurrent()) return;
    main.replaceChildren(
      pageHead(t('familyTitle', { name: session.family.name }), t('familyIntro')),
      members.length
        ? el('ul', { class: 'people' }, members.map((m) => el('li', null,
            el('a', { class: 'person', href: '#/family/' + m.id },
              avatar(m.name),
              el('span', { class: 'person-text' },
                el('span', { class: 'person-name', text: m.name }),
                el('span', { class: 'person-meta', text: countText(m.item_count) })),
              m.item_count
                ? el('span', { class: 'progress', title: t('claimedOf', { n: m.claimed_count, total: m.item_count }),
                               'aria-label': t('claimedOf', { n: m.claimed_count, total: m.item_count }) },
                    el('span', { class: 'progress-bar', style: { width: Math.round(100 * m.claimed_count / m.item_count) + '%' } }))
                : null))))
        : el('div', { class: 'empty' }, el('p', { text: t('familyEmpty') })));
  }

  async function viewPerson(main, memberId, stillCurrent) {
    if (memberId === session.member.id) { location.hash = '#/list'; return; }
    const data = await Api.getFamilyList(memberId);
    if (!stillCurrent()) return;
    drawPerson(main, data);
  }

  function drawPerson(main, data) {
    const hide = !!load(LS.hideClaimed);
    const reload = async () => {
      try { drawPerson(main, await Api.getFamilyList(data.member.id)); }
      catch (err) { errorInto(main, err, render); }
    };
    const ownerName = data.member.name;
    const visible = data.items.filter((i) => !hide || !i.claimed || i.claimed_by_me || i.removed);
    const open = data.items.filter((i) => !i.claimed && !i.removed).length;

    async function doClaim(btn, item) {
      btn.disabled = true;
      try {
        await Api.claimItem(item.id);
        toast(t('claimedToast', { item: item.name }));
      } catch (err) {
        if (err.code === 'E_SESSION') return forceLogout();
        if (err.code === 'E_ALREADY_CLAIMED') {
          toast(err.data.claimed_by_me ? t('alreadyClaimedByYou')
            : err.data.claimer_name ? t('alreadyClaimed', { name: err.data.claimer_name }) : t('alreadyClaimedOther'), 'error');
        } else {
          toast(errMsg(err), 'error');
        }
      }
      reload();
    }
    async function doUnclaim(btn, item) {
      if (await act(btn, () => Api.unclaimItem(item.id))) toast(t('unclaimedToast'));
      reload();
    }

    function tagFor(item) {
      if (item.removed) {
        return giftTag(item, { state: 'removed', ribbon: t('ribbonRemoved'), actions: [
          el('p', { class: 'tag-status', text: t('removedAfterClaim', { name: ownerName }) }),
          el('button', { class: 'btn quiet small', text: t('unclaim'), onclick: (e) => doUnclaim(e.currentTarget, item) })] });
      }
      if (item.claimed_by_me) {
        return giftTag(item, { state: 'mine', ribbon: t('ribbonMine'), actions: [
          el('button', { class: 'btn quiet small', text: t('unclaim'), onclick: (e) => doUnclaim(e.currentTarget, item) })] });
      }
      if (item.claimed) {
        return giftTag(item, { state: 'taken',
          ribbon: item.claimer_name ? t('ribbonTakenBy', { name: item.claimer_name }) : t('ribbonTakenOther'),
          actions: session.member.is_admin ? [
            el('button', { class: 'btn ghost small', text: t('adminClearClaim'), onclick: async (e) => {
              const btn = e.currentTarget;
              if (!(await confirmBox(t('adminClearClaimConfirm', { item: item.name }), { danger: true }))) return;
              if (await act(btn, () => Api.adminClearClaim(item.id))) { toast(t('claimCleared')); reload(); }
            } })] : null });
      }
      return giftTag(item, { actions: [
        el('button', { class: 'btn primary claim', text: t('claim'), onclick: (e) => doClaim(e.currentTarget, item) })] });
    }

    const toggle = el('label', { class: 'switch' },
      el('input', { type: 'checkbox', checked: hide, onchange: (e) => { store(LS.hideClaimed, e.target.checked); drawPerson(main, data); } }),
      el('span', { class: 'switch-track', 'aria-hidden': 'true' }),
      el('span', { text: t('hideClaimed') }));

    let listNode;
    if (!data.items.length) listNode = el('div', { class: 'empty' }, el('p', { text: t('emptyFamilyList', { name: ownerName }) }));
    else if (!visible.length) listNode = el('div', { class: 'empty' }, el('p', { text: t('allClaimedHidden') }));
    else listNode = el('ul', { class: 'tags' }, visible.map(tagFor));

    main.replaceChildren(
      el('a', { class: 'back-link', href: '#/family', text: t('backToFamily') }),
      el('section', { class: 'page-head person-head' },
        avatar(ownerName, 'lg'),
        el('div', null,
          el('h1', { text: t('listOf', { name: ownerName }) }),
          el('p', { class: 'lede', text: data.items.length ? t('stillOpen', { n: open }) : '' })),
        data.items.length ? toggle : null),
      listNode);
  }

  // ------------------------------------------------------------------
  // My gifts (claims)
  // ------------------------------------------------------------------

  async function viewClaims(main, _param, stillCurrent) {
    const claims = await Api.getMyClaims();
    if (!stillCurrent()) return;
    drawClaims(main, claims);
  }

  function drawClaims(main, claims) {
    if (!claims.length) {
      main.replaceChildren(pageHead(t('claimsTitle'), t('claimsIntro')),
        el('div', { class: 'empty' }, el('p', { text: t('claimsEmpty') }),
          el('a', { class: 'btn primary', href: '#/family', text: t('seeFamilyLists') })));
      return;
    }
    const sum = (list) => list.reduce((s, c) => s + (c.price == null ? 0 : Number(c.price)), 0);
    const bought = claims.filter((c) => c.bought).length;
    const groups = new Map();
    for (const c of claims) {
      if (!groups.has(c.owner_id)) groups.set(c.owner_id, { name: c.owner_name, items: [] });
      groups.get(c.owner_id).items.push(c);
    }
    const total = sum(claims);

    main.replaceChildren(
      pageHead(t('claimsTitle'), t('claimsIntro'),
        el('div', { class: 'tally' },
          el('div', null, el('strong', { text: String(claims.length) }), el('span', { text: t('tallyClaimed') })),
          el('div', null, el('strong', { text: String(bought) }), el('span', { text: t('tallyBought') })),
          total ? el('div', null, el('strong', { text: fmtPrice(total) }), el('span', { text: t('tallyTotal') })) : null)),
      ...[...groups.values()].map((g) => {
        const sub = sum(g.items);
        return el('section', { class: 'claim-group' },
          el('h2', null, avatar(g.name, 'sm'), el('span', { text: t('forName', { name: g.name }) }),
            sub ? el('span', { class: 'muted small', text: fmtPrice(sub) }) : null),
          el('ul', { class: 'tags' }, g.items.map((c) => {
            const box = el('input', { type: 'checkbox', id: 'b-' + c.claim_id, checked: c.bought });
            box.addEventListener('change', async () => {
              const want = box.checked;
              box.disabled = true;
              const ok = await act(null, () => Api.setBought(c.claim_id, want));
              box.disabled = false;
              if (ok) { c.bought = want; drawClaims(main, claims); }
              else box.checked = !want;
            });
            return giftTag(c, {
              state: c.removed ? 'removed' : c.bought ? 'bought' : null,
              ribbon: c.removed ? t('ribbonRemoved') : c.bought ? t('ribbonBought') : null,
              actions: [
                c.removed ? el('p', { class: 'tag-status', text: t('removedAfterClaim', { name: g.name }) }) : null,
                el('label', { class: 'check', for: 'b-' + c.claim_id }, box, el('span', { text: t('bought') })),
                el('button', { class: 'btn ghost small', text: t('unclaim'), onclick: async (e) => {
                  if (await act(e.currentTarget, () => Api.unclaimItem(c.item_id))) {
                    toast(t('unclaimedToast'));
                    drawClaims(main, claims.filter((x) => x !== c));
                  }
                } })],
            });
          })));
      }));
  }

  // ------------------------------------------------------------------
  // Account
  // ------------------------------------------------------------------

  async function viewAccount(main) {
    const m = session.member;
    const email = el('input', { type: 'email', autocomplete: 'email', maxlength: '200', value: m.email || '' });
    const notify = el('input', { type: 'checkbox', checked: m.notify_email !== false });
    const emailForm = el('form', { class: 'panel', onsubmit: async (e) => {
      e.preventDefault();
      const info = await act(e.submitter, () => Api.updateMyAccount(email.value.trim(), notify.checked));
      if (info) { refreshSession(info); toast(t('accountSaved')); }
    } },
      el('h2', { text: t('emailTitle') }),
      el('p', { class: 'muted', text: t('emailIntro') }),
      field('acc-email', t('emailLabel'), email),
      el('label', { class: 'check' }, notify, el('span', { text: t('notifyLabel') })),
      el('div', { class: 'actions-row' }, el('button', { type: 'submit', class: 'btn primary', text: t('save') })));

    const oldPin = pinInput('old-pin');
    const newPin = pinInput('new-pin');
    const newPin2 = pinInput('new-pin2');
    const pinError = errorLine();
    const pinForm = el('form', { class: 'panel', onsubmit: async (e) => {
      e.preventDefault();
      pinError.textContent = '';
      if (!/^\d{4}$/.test(newPin.value)) { pinError.textContent = t('pinMustBe4'); newPin.focus(); return; }
      if (newPin.value !== newPin2.value) { pinError.textContent = t('pinMismatch'); newPin2.focus(); return; }
      const btn = e.submitter;
      btn.disabled = true;
      try {
        await Api.changePin(oldPin.value, newPin.value);
        oldPin.value = newPin.value = newPin2.value = '';
        toast(t('pinChanged'));
      } catch (err) {
        if (err.code === 'E_SESSION') return forceLogout();
        pinError.textContent = err.code === 'E_BAD_PIN' ? t('badPinLeft', { n: err.data.attempts_left }) : errMsg(err);
      } finally {
        btn.disabled = false;
      }
    } },
      el('h2', { text: t('changePinTitle') }),
      el('div', { class: 'field-row three' },
        field('old-pin', t('oldPin'), oldPin), field('new-pin', t('pinNewLabel'), newPin), field('new-pin2', t('pinConfirmLabel'), newPin2)),
      pinError,
      el('div', { class: 'actions-row' }, el('button', { type: 'submit', class: 'btn primary', text: t('changePin') })));

    main.replaceChildren(
      el('section', { class: 'page-head person-head' }, avatar(m.name, 'lg'),
        el('div', null, el('h1', { text: m.name }),
          el('p', { class: 'lede', text: (session.families || []).map((f) => t('familyOf', { name: f.name })).join(', ') }))),
      emailForm, pinForm,
      el('div', { class: 'actions-row' }, el('button', { class: 'btn ghost', onclick: logOut, text: t('logOut') })));
  }

  // ------------------------------------------------------------------
  // Admin
  // ------------------------------------------------------------------

  let adminFilter = 'all';

  async function viewAdmin(main, _param, stillCurrent) {
    const data = await Api.adminOverview();
    if (!stillCurrent()) return;
    drawAdmin(main, data);
  }

  function drawAdmin(main, data) {
    const redraw = (d) => { if (d) drawAdmin(main, d); };
    const famName = (id) => (data.families.find((f) => f.id === id) || {}).name || '?';

    // ---- families ----
    const familyRow = (f) => el('li', { class: 'row' },
      el('div', { class: 'row-main' },
        el('strong', { text: f.name }),
        el('span', { class: 'code-chip', title: t('codeLabel'), text: f.code }),
        el('span', { class: 'muted small', text: f.member_count === 1 ? t('peopleOne') : t('peopleCount', { n: f.member_count }) })),
      el('div', { class: 'row-actions' },
        el('button', { class: 'btn ghost small', text: t('edit'), onclick: () => familyForm(f, redraw) }),
        f.id === data.current_family_id ? null : el('button', { class: 'btn ghost small danger-text', text: t('delete'),
          onclick: async (e) => {
            const btn = e.currentTarget;
            if (!(await confirmBox(t('deleteFamilyConfirm', { name: f.name }), { okLabel: t('delete'), danger: true }))) return;
            redraw(await act(btn, () => Api.adminDeleteFamily(f.id)));
          } })));

    // ---- people ----
    const shown = data.members.filter((m) => adminFilter === 'all' ? true
      : adminFilter === 'none' ? !m.family_ids.length : m.family_ids.includes(Number(adminFilter)));
    const filterChips = el('div', { class: 'chips', role: 'group', 'aria-label': t('filterByFamily') },
      [['all', t('filterAll')], ...data.families.map((f) => [String(f.id), f.name]),
       ...(data.members.some((m) => !m.family_ids.length) ? [['none', t('filterNoFamily')]] : [])]
        .map(([v, label]) => el('button', { type: 'button', class: 'chip' + (adminFilter === v ? ' on' : ''),
          'aria-pressed': String(adminFilter === v), text: label,
          onclick: () => { adminFilter = v; drawAdmin(main, data); } })));

    const memberRow = (m) => el('li', { class: 'row' },
      el('div', { class: 'row-main' },
        avatar(m.name, 'sm'),
        el('div', { class: 'row-text' },
          el('div', { class: 'row-title' },
            el('strong', { text: m.name }),
            m.is_me ? el('span', { class: 'badge', text: t('badgeYou') }) : null,
            m.is_admin ? el('span', { class: 'badge brass', text: t('badgeAdmin') }) : null,
            !m.has_pin ? el('span', { class: 'badge muted-badge', text: t('badgeNoPin') }) : null,
            m.locked ? el('span', { class: 'badge red', text: t('badgeLocked') }) : null),
          el('div', { class: 'row-sub' },
            el('span', { class: m.email ? '' : 'muted', text: m.email || t('noEmail') }),
            ...m.family_ids.map((id) => el('span', { class: 'fam-chip', text: famName(id) })),
            el('span', { class: 'muted', text: countText(m.item_count) })))),
      el('div', { class: 'row-actions' },
        el('button', { class: 'btn ghost small', text: t('edit'), onclick: () => memberForm(data, m, redraw) }),
        m.email && m.family_ids.length ? el('button', { class: 'btn ghost small', text: t('sendInvite'),
          onclick: (e) => sendInvite(e.currentTarget, data, m, redraw) }) : null,
      ));

    // ---- emails ----
    const em = data.emails;
    const emailRows = em.recent.map((x) => el('li', { class: 'row compact' },
      el('div', { class: 'row-main' },
        el('span', { class: 'status-dot ' + x.status, title: t('emailStatus_' + x.status) }),
        el('div', { class: 'row-text' },
          el('div', { class: 'row-title' }, el('span', { text: x.to }),
            el('span', { class: 'muted small', text: t('emailKind_' + x.kind) })),
          el('div', { class: 'row-sub' },
            el('span', { text: t('emailStatus_' + x.status) }),
            el('span', { class: 'muted', text: new Date(x.sent_at || x.created_at).toLocaleString(window.I18N.lang === 'fr' ? 'fr-CA' : 'en-CA',
              { dateStyle: 'medium', timeStyle: 'short' }) }),
            x.error ? el('span', { class: 'danger-text', text: x.error }) : null)))));

    // ---- new year ----
    const seasonInput = el('input', { type: 'number', inputmode: 'numeric', min: '2000', max: '2200', value: String(data.season + 1) });
    const newYear = async (btn, mode) => {
      const season = parseInt(seasonInput.value, 10);
      const ok = mode === 'archive'
        ? await confirmBox(t('archiveConfirm', { season, old: data.season }), { okLabel: t('confirm'), danger: true })
        : await confirmBox(t('wipeConfirm', { season }), { okLabel: t('wipe'), danger: true, typeWord: t('wipeWord') });
      if (!ok) return;
      const d = await act(btn, () => Api.adminNewYear(mode, season));
      if (d) { redraw(d); toast(t('seasonChanged', { season: d.season })); }
    };

    main.replaceChildren(
      pageHead(t('adminTitle'), t('adminIntro', { season: data.season })),

      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('h2', { text: t('familiesTitle') }),
          el('button', { class: 'btn quiet small', text: t('addFamily'), onclick: () => familyForm(null, redraw) })),
        el('p', { class: 'muted small', text: t('familiesIntro') }),
        el('ul', { class: 'rows' }, data.families.map(familyRow))),

      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('h2', { text: t('peopleTitle') }),
          el('button', { class: 'btn primary small', text: t('addPerson'), onclick: () => memberForm(data, null, redraw) })),
        filterChips,
        shown.length ? el('ul', { class: 'rows' }, shown.map(memberRow)) : el('p', { class: 'muted', text: t('nobodyHere') })),

      el('section', { class: 'panel' },
        el('div', { class: 'panel-head' },
          el('h2', { text: t('emailsTitle') }),
          em.failed ? el('button', { class: 'btn quiet small', text: t('retryFailed'),
            onclick: async (e) => { const d = await act(e.currentTarget, () => Api.adminRetryEmails()); if (d) { redraw(d); toast(t('retryQueued')); } } }) : null),
        el('p', { class: 'muted small', text: t('emailsSummary', { queued: em.queued, failed: em.failed }) }),
        em.recent.length ? el('ul', { class: 'rows' }, emailRows) : el('p', { class: 'muted', text: t('noEmailsYet') })),

      el('section', { class: 'panel' },
        el('h2', { text: t('newYearTitle') }),
        el('p', { class: 'muted small', text: t('newYearIntro') }),
        field('season', t('newSeasonLabel'), seasonInput),
        el('div', { class: 'actions-row' },
          el('button', { class: 'btn quiet', text: t('archive'), onclick: (e) => newYear(e.currentTarget, 'archive') }),
          el('button', { class: 'btn ghost danger-text', text: t('wipe'), onclick: (e) => newYear(e.currentTarget, 'wipe') }))));
  }

  function familyForm(f, redraw) {
    const name = el('input', { type: 'text', maxlength: '60', value: f ? f.name : '' });
    const code = el('input', { type: 'text', inputmode: 'numeric', pattern: '[0-9]*', maxlength: '8', class: 'code-input',
                               value: f ? f.code : String(Math.floor(1000 + Math.random() * 9000)) });
    const error = errorLine();
    openModal({
      title: f ? t('editFamilyTitle') : t('addFamilyTitle'),
      body: el('div', null,
        field('fam-name', t('familyNameLabel'), name, t('familyNameHint')),
        field('fam-code', t('codeLabel'), code, t('familyCodeHint')),
        error),
      actions: [
        { label: t('cancel'), onClick: (e, close) => close() },
        { label: t('save'), kind: 'primary', submit: true, onClick: async (e, close, btn) => {
          error.textContent = '';
          btn.disabled = true;
          try {
            const d = await Api.adminSaveFamily(f ? f.id : null, name.value, code.value);
            close(); redraw(d); toast(t('saved'));
          } catch (err) {
            btn.disabled = false;
            if (err.code === 'E_SESSION') { close(); return forceLogout(); }
            error.textContent = errMsg(err);
          }
        } },
      ],
    });
  }

  function memberForm(data, m, redraw) {
    const name = el('input', { type: 'text', maxlength: '60', value: m ? m.name : '', autocomplete: 'off' });
    const email = el('input', { type: 'email', maxlength: '200', value: m ? m.email || '' : '', autocomplete: 'off' });
    const checks = data.families.map((f) => {
      const box = el('input', { type: 'checkbox', value: String(f.id),
        checked: m ? m.family_ids.includes(f.id) : (adminFilter !== 'all' && adminFilter !== 'none' ? Number(adminFilter) === f.id : f.id === data.current_family_id) });
      return { f, box };
    });
    const invite = el('input', { type: 'checkbox', checked: true });
    const error = errorLine();
    let closeForm = () => {};
    closeForm = openModal({
      title: m ? t('editPersonTitle', { name: m.name }) : t('addPersonTitle'),
      body: el('div', null,
        field('p-name', t('personNameLabel'), name, t('personNameHint')),
        field('p-email', t('emailLabel'), email, t('personEmailHint')),
        el('fieldset', { class: 'field' },
          el('legend', { text: t('familiesTitle') }),
          el('div', { class: 'check-list' }, checks.map(({ f, box }) =>
            el('label', { class: 'check' }, box, el('span', { text: f.name }))))),
        el('label', { class: 'check invite-check' }, invite, el('span', { text: m ? t('inviteNewFamilies') : t('inviteNow') })),
        error,
        m ? el('div', { class: 'more-actions' },
          m.has_pin ? el('button', { type: 'button', class: 'btn ghost small', text: t('resetPin'), onclick: async (e) => {
            const btn = e.currentTarget;
            if (!(await confirmBox(t('resetPinConfirm', { name: m.name })))) return;
            const d = await act(btn, () => Api.adminResetPin(m.id));
            if (d) { closeForm(); redraw(d); toast(t('pinReset', { name: m.name })); }
          } }) : null,
          m.is_me ? null : el('button', { type: 'button', class: 'btn ghost small', text: m.is_admin ? t('removeAdmin') : t('makeAdmin'),
            onclick: async (e) => { const d = await act(e.currentTarget, () => Api.adminSetAdmin(m.id, !m.is_admin)); if (d) { closeForm(); redraw(d); toast(t('saved')); } } }),
          m.is_me ? null : el('button', { type: 'button', class: 'btn ghost small danger-text', text: t('remove'), onclick: async (e) => {
            const btn = e.currentTarget;
            if (!(await confirmBox(t('removeMemberConfirm', { name: m.name }), { okLabel: t('remove'), danger: true }))) return;
            const d = await act(btn, () => Api.adminRemoveMember(m.id));
            if (d) { closeForm(); redraw(d); }
          } })) : null),
      actions: [
        { label: t('cancel'), onClick: (e, close) => close() },
        { label: m ? t('save') : t('addPerson'), kind: 'primary', submit: true, onClick: async (e, close, btn) => {
          error.textContent = '';
          const ids = checks.filter((c) => c.box.checked).map((c) => c.f.id);
          if (!name.value.trim()) { error.textContent = t('errors.E_NAME_REQUIRED'); name.focus(); return; }
          if (!ids.length && !(await confirmBox(t('noFamilyConfirm')))) return;
          btn.disabled = true;
          try {
            const d = await Api.adminSaveMember(m ? m.id : null, name.value, email.value.trim(), ids, invite.checked);
            close(); redraw(d);
            toast(d.invites_sent ? t('savedAndInvited', { n: d.invites_sent }) : t('saved'));
          } catch (err) {
            btn.disabled = false;
            if (err.code === 'E_SESSION') { close(); return forceLogout(); }
            error.textContent = errMsg(err);
          }
        } },
      ],
    });
  }

  async function sendInvite(btn, data, m, redraw) {
    let familyId = m.family_ids[0];
    if (m.family_ids.length > 1) {
      familyId = await new Promise((resolve) => {
        const select = el('select', null, m.family_ids.map((id) =>
          el('option', { value: String(id), text: (data.families.find((f) => f.id === id) || {}).name })));
        openModal({
          title: t('sendInvite'),
          body: field('inv-fam', t('inviteWhichFamily', { name: m.name }), select),
          actions: [
            { label: t('cancel'), onClick: (e, close) => { close(); resolve(null); } },
            { label: t('sendInvite'), kind: 'primary', submit: true, onClick: (e, close) => { close(); resolve(Number(select.value)); } },
          ],
        });
      });
      if (!familyId) return;
    }
    const d = await act(btn, () => Api.adminSendInvite(m.id, familyId));
    if (d) { redraw(d); toast(t('inviteQueued', { email: m.email })); }
  }

  // ------------------------------------------------------------------

  if (!Api.configured()) {
    root.replaceChildren(el('div', { class: 'panel center pad' }, el('p', { text: t('errors.E_CONFIG') })));
  } else {
    render();
  }
})();
