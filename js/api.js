// Thin wrapper around the Supabase RPC functions in supabase/schema.sql.
// Every call throws an Error with a `.code` (e.g. 'E_BAD_PIN') on failure,
// and `.data` holding any extra info the server sent back.
window.Api = (function () {
  'use strict';

  let client = null;
  let token = null;

  function configured() {
    const c = window.CONFIG || {};
    return !!(c.SUPABASE_URL && c.SUPABASE_ANON_KEY && !/YOUR-/.test(c.SUPABASE_URL + c.SUPABASE_ANON_KEY));
  }

  function getClient() {
    if (!client) {
      if (!configured() || !window.supabase) throw codeError('E_CONFIG');
      client = window.supabase.createClient(window.CONFIG.SUPABASE_URL, window.CONFIG.SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
    }
    return client;
  }

  function codeError(code, data) {
    const e = new Error(code);
    e.code = code;
    e.data = data || {};
    return e;
  }

  async function rpc(fn, args) {
    let res;
    try {
      res = await getClient().rpc(fn, args || {});
    } catch (err) {
      if (err && err.code) throw err;
      throw codeError('E_NETWORK');
    }
    if (res.error) {
      const msg = String(res.error.message || '');
      const m = msg.match(/E_[A-Z_]+/);
      if (m) throw codeError(m[0]);
      if (/fetch|network|load failed|timeout/i.test(msg) || !res.status || res.status >= 500) {
        throw codeError('E_NETWORK');
      }
      console.error('RPC error', fn, res.error);
      throw codeError('E_UNKNOWN');
    }
    const data = res.data;
    if (data && typeof data === 'object' && !Array.isArray(data) && data.error) {
      throw codeError(data.error, data);
    }
    return data;
  }

  const authed = (fn) => (extra) => rpc(fn, Object.assign({ p_token: token }, extra || {}));

  return {
    configured,
    setToken(t) { token = t; },

    // Login
    findFamily: (code) => rpc('find_family', { p_passcode: code }),
    login: (code, memberId, pin) => rpc('login', { p_passcode: code, p_member_id: memberId, p_pin: pin }),
    setPin: (code, memberId, pin) => rpc('set_pin', { p_passcode: code, p_member_id: memberId, p_pin: pin }),
    inviteInfo: (invite) => rpc('invite_info', { p_invite: invite }),
    acceptInvite: (invite, pin) => rpc('accept_invite', { p_invite: invite, p_pin: pin }),
    logout: () => (token ? rpc('logout', { p_token: token }).catch(() => {}) : Promise.resolve()),
    getSession: () => authed('get_session')(),
    switchFamily: (familyId) => authed('switch_family')({ p_family_id: familyId }),

    // Account
    changePin: (oldPin, newPin) => authed('change_pin')({ p_old_pin: oldPin, p_new_pin: newPin }),
    updateMyAccount: (email, notify) => authed('update_my_account')({ p_email: email, p_notify_email: notify }),

    // Own list
    getMembers: () => authed('get_members')(),
    getMyList: () => authed('get_my_list')(),
    upsertMyList: (items) => authed('upsert_my_list')({ p_items: items }),
    addItem: (item) => authed('add_item')({ p_item: item }),
    updateItem: (id, item) => authed('update_item')({ p_item_id: id, p_item: item }),
    deleteItem: (id) => authed('delete_item')({ p_item_id: id }),

    // Family lists + claims
    getFamilyList: (memberId) => authed('get_family_list')({ p_target_member_id: memberId }),
    claimItem: (itemId) => authed('claim_item')({ p_item_id: itemId }),
    unclaimItem: (itemId) => authed('unclaim_item')({ p_item_id: itemId }),
    getMyClaims: () => authed('get_my_claims')(),
    setBought: (claimId, bought) => authed('set_bought')({ p_claim_id: claimId, p_bought: bought }),

    // Admin
    adminOverview: () => authed('admin_overview')(),
    adminSaveFamily: (id, name, code) => authed('admin_save_family')({ p_family_id: id, p_name: name, p_code: code }),
    adminDeleteFamily: (id) => authed('admin_delete_family')({ p_family_id: id }),
    adminSaveMember: (id, name, email, familyIds, sendInvites) => authed('admin_save_member')({
      p_member_id: id, p_name: name, p_email: email, p_family_ids: familyIds, p_send_invites: sendInvites }),
    adminSendInvite: (memberId, familyId) => authed('admin_send_invite')({ p_member_id: memberId, p_family_id: familyId }),
    adminRemoveMember: (id) => authed('admin_remove_member')({ p_member_id: id }),
    adminResetPin: (id) => authed('admin_reset_pin')({ p_member_id: id }),
    adminSetAdmin: (id, isAdmin) => authed('admin_set_admin')({ p_member_id: id, p_is_admin: isAdmin }),
    adminClearClaim: (itemId) => authed('admin_clear_claim')({ p_item_id: itemId }),
    adminRetryEmails: () => authed('admin_retry_emails')(),
    adminNewYear: (mode, season) => authed('admin_new_year')({ p_mode: mode, p_season: season }),
  };
})();
