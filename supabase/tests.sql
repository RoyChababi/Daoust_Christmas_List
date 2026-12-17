-- =====================================================================
-- Automated checks for the database rules.
--
-- Run AFTER schema.sql, in Supabase > SQL Editor. It creates test families
-- and people named "zz Test …", runs the checks, then UNDOES everything.
--
-- Result: an error saying "ALL TESTS PASSED (all test data rolled back)"
-- means success. The error is on purpose: it is what rolls the test data
-- back. Any other message starting with "TEST FAILED" names the problem.
-- =====================================================================

do $tests$
declare
  fam_a bigint; fam_b bigint;
  alice bigint; bob bigint; carol bigint; dave bigint; admin bigint;
  ta text; tb text; tc text; td text; tadmin text;
  r jsonb;
  item_a bigint; item_b bigint; item_c bigint;
  n int;
  tok text;

  procedure_ok boolean;
begin
  -- ---------- setup: two families; Carol is in both ----------
  insert into families (name, code) values ('zz Test Family A', '987650') returning id into fam_a;
  insert into families (name, code) values ('zz Test Family B', '987651') returning id into fam_b;
  insert into members (name, email) values ('zz Test Alice', 'zz.alice@example.com') returning id into alice;
  insert into members (name, email) values ('zz Test Bob',   'zz.bob@example.com')   returning id into bob;
  insert into members (name, email) values ('zz Test Carol', 'zz.carol@example.com') returning id into carol;
  insert into members (name)        values ('zz Test Dave')                          returning id into dave;
  insert into members (name, is_admin) values ('zz Test Admin', true)                returning id into admin;
  insert into family_members (family_id, member_id) values
    (fam_a, alice), (fam_a, bob), (fam_a, carol), (fam_a, admin),
    (fam_b, carol), (fam_b, dave);

  -- ---------- codes ----------
  r := public.find_family('987650');
  if r->'family'->>'name' <> 'zz Test Family A' or jsonb_array_length(r->'members') <> 4 then
    raise exception 'TEST FAILED: find_family returned %', r;
  end if;
  if public.find_family('000000')->>'error' <> 'E_BAD_PASSCODE' then raise exception 'TEST FAILED: bad code accepted'; end if;
  if jsonb_typeof(public.list_members('987651')) <> 'array' then raise exception 'TEST FAILED: legacy list_members'; end if;

  -- first login sets a PIN; only family members can log in through a code
  ta := public.set_pin('987650', alice, '1111')->>'token';
  tb := public.set_pin('987650', bob,   '2222')->>'token';
  tc := public.set_pin('987650', carol, '3333')->>'token';
  tadmin := public.set_pin('987650', admin, '9999')->>'token';
  if ta is null or tb is null or tc is null or tadmin is null then raise exception 'TEST FAILED: set_pin did not return tokens'; end if;
  if public.set_pin('987650', alice, '1234')->>'error' <> 'E_PIN_ALREADY_SET' then raise exception 'TEST FAILED: PIN set twice'; end if;
  if public.set_pin('987650', dave, '4444')->>'error' <> 'E_NO_MEMBER' then raise exception 'TEST FAILED: Dave set a PIN through family A'; end if;
  if public.set_pin('987651', alice, '1111')->>'error' <> 'E_NO_MEMBER' then raise exception 'TEST FAILED: Alice logged into family B'; end if;
  td := public.set_pin('987651', dave, '4444')->>'token';

  -- tokens are stored hashed
  if exists (select 1 from sessions where token_hash = ta) then raise exception 'TEST FAILED: token stored in clear'; end if;

  -- wrong PIN: counted, then locked
  r := public.login('987650', alice, '0000');
  if r->>'error' <> 'E_BAD_PIN' or (r->>'attempts_left')::int <> 4 then raise exception 'TEST FAILED: bad PIN %', r; end if;
  for n in 1..3 loop perform public.login('987650', alice, '0000'); end loop;
  r := public.login('987650', alice, '0000');
  if r->>'error' <> 'E_LOCKED' then raise exception 'TEST FAILED: no lock after 5 bad PINs: %', r; end if;
  if public.login('987650', alice, '1111')->>'error' <> 'E_LOCKED' then raise exception 'TEST FAILED: locked person logged in'; end if;
  update members set locked_until = null where id = alice;
  if public.login('987650', alice, '1111')->>'token' is null then raise exception 'TEST FAILED: good PIN refused'; end if;
  if (select lock_count from members where id = alice) <> 0 then raise exception 'TEST FAILED: lock_count not reset'; end if;
  delete from auth_throttle;

  -- ---------- sessions and families ----------
  r := public.get_session(tc);
  if (r->'family'->>'id')::bigint <> fam_a or jsonb_array_length(r->'families') <> 2 then
    raise exception 'TEST FAILED: Carol session %', r;
  end if;
  begin
    perform public.switch_family(ta, fam_b);
    raise exception 'TEST FAILED: Alice switched into family B';
  exception when others then if sqlerrm <> 'E_NOT_FOUND' then raise; end if;
  end;

  -- get_members shows only the current family
  select count(*) into n from jsonb_array_elements(public.get_members(ta));
  if n <> 3 then raise exception 'TEST FAILED: Alice sees % people, expected 3', n; end if;

  -- ---------- lists and claims ----------
  perform public.add_item(ta, '{"name":"zz Scarf","price":"24,99","priority":"haute"}');
  perform public.add_item(ta, '{"name":"zz Book"}');
  perform public.add_item(ta, '{"name":"zz Lamp"}');
  select id into item_a from items where owner_id = alice and name = 'zz Scarf';
  select id into item_b from items where owner_id = alice and name = 'zz Book';
  select id into item_c from items where owner_id = alice and name = 'zz Lamp';
  if (select price from items where id = item_a) <> 24.99 then raise exception 'TEST FAILED: French price'; end if;

  -- Dave (family B only) cannot see or claim Alice's items
  begin
    perform public.get_family_list(td, alice);
    raise exception 'TEST FAILED: Dave saw Alice''s list';
  exception when others then if sqlerrm <> 'E_NOT_FOUND' then raise; end if;
  end;
  begin
    perform public.claim_item(td, item_a);
    raise exception 'TEST FAILED: Dave claimed Alice''s item';
  exception when others then if sqlerrm <> 'E_NOT_FOUND' then raise; end if;
  end;

  -- Bob claims; second claim loses; owner sees nothing
  if public.claim_item(tb, item_a)->>'ok' is null then raise exception 'TEST FAILED: Bob claim'; end if;
  if public.claim_item(tc, item_a)->>'error' <> 'E_ALREADY_CLAIMED' then raise exception 'TEST FAILED: double claim'; end if;
  if public.get_my_list(ta)::text ~ 'claim' then raise exception 'TEST FAILED: owner sees claim data'; end if;
  perform public.claim_item(tc, item_b);
  perform public.set_bought(tc, (select id from claims where item_id = item_b), true);

  -- claimer names: visible inside the family, hidden from another family
  select x into r from jsonb_array_elements(public.get_family_list(tc, alice)->'items') x where (x->>'id')::bigint = item_a;
  if r->>'claimer_name' <> 'zz Test Bob' then raise exception 'TEST FAILED: claimer name missing: %', r; end if;
  -- Carol in family B; Alice joins B: Carol now views Alice from B, where Bob is not a member
  insert into family_members (family_id, member_id) values (fam_b, alice);
  perform public.switch_family(tc, fam_b);
  select x into r from jsonb_array_elements(public.get_family_list(tc, alice)->'items') x where (x->>'id')::bigint = item_a;
  if r->>'claimed' <> 'true' or r->>'claimer_name' is not null then raise exception 'TEST FAILED: cross-family claimer shown: %', r; end if;
  perform public.switch_family(tc, fam_a);

  -- ---------- removal emails ----------
  delete from email_outbox;
  perform public.delete_item(ta, item_a);           -- claimed by Bob (not bought)
  perform public.upsert_my_list(ta, '[{"name":"zz Lamp"}]');   -- drops Book (claimed + bought by Carol)
  if (select count(*) from email_outbox where kind = 'item_removed') <> 2 then
    raise exception 'TEST FAILED: expected 2 removal emails, got %', (select count(*) from email_outbox);
  end if;
  if (select payload->>'bought' from email_outbox where to_email = 'zz.carol@example.com') <> 'true' then
    raise exception 'TEST FAILED: bought flag missing in email';
  end if;
  if not exists (select 1 from items where id = item_a and removed_by_owner) then raise exception 'TEST FAILED: claimed item deleted'; end if;
  if public.get_my_list(ta)::text ~ 'zz Scarf' then raise exception 'TEST FAILED: owner still sees removed item'; end if;
  -- removing an unclaimed item sends nothing; opted-out people get nothing
  delete from email_outbox;
  perform public.delete_item(ta, item_c);
  update members set notify_email = false where id = bob;
  perform public.add_item(ta, '{"name":"zz Scarf"}');           -- re-add restores the claim
  if not exists (select 1 from claims where item_id = item_a) then raise exception 'TEST FAILED: re-add lost claim'; end if;
  perform public.delete_item(ta, item_a);
  if exists (select 1 from email_outbox) then raise exception 'TEST FAILED: email sent when not wanted'; end if;

  -- ---------- invites ----------
  delete from email_outbox;
  r := public.admin_save_member(tadmin, null, 'zz Test Erin', 'ZZ.Erin@Example.com ', array[fam_b], true);
  if (r->>'invites_sent')::int <> 1 then raise exception 'TEST FAILED: invite not queued: %', r->>'invites_sent'; end if;
  select payload->>'token' into tok from email_outbox where kind = 'invite' and to_email = 'zz.erin@example.com';
  if tok is null then raise exception 'TEST FAILED: invite email missing token'; end if;
  r := public.invite_info(tok);
  if r->>'family_name' <> 'zz Test Family B' or r->>'has_pin' <> 'false' then raise exception 'TEST FAILED: invite_info %', r; end if;
  r := public.accept_invite(tok, '5555');
  if r->>'token' is null or (r->'family'->>'id')::bigint <> fam_b then raise exception 'TEST FAILED: accept_invite %', r; end if;
  if public.accept_invite(tok, '0000')->>'error' <> 'E_BAD_PIN' then raise exception 'TEST FAILED: invite skipped the PIN'; end if;
  if public.invite_info('nope')->>'error' <> 'E_INVITE_INVALID' then raise exception 'TEST FAILED: fake invite'; end if;
  -- the worker scrubs the token once sent
  perform public.email_mark((select id from email_outbox where kind = 'invite'), true, null);
  if exists (select 1 from email_outbox where payload ? 'token') then raise exception 'TEST FAILED: token not scrubbed'; end if;

  -- ---------- admin ----------
  begin
    perform public.admin_overview(ta);
    raise exception 'TEST FAILED: non-admin saw admin overview';
  exception when others then if sqlerrm <> 'E_NOT_ADMIN' then raise; end if;
  end;
  begin
    perform public.admin_save_family(tadmin, null, 'zz Test Family C', '987650');
    raise exception 'TEST FAILED: duplicate code allowed';
  exception when others then if sqlerrm <> 'E_CODE_TAKEN' then raise; end if;
  end;
  begin
    perform public.admin_save_family(tadmin, null, 'zz Test Family C', '12a4');
    raise exception 'TEST FAILED: bad code allowed';
  exception when others then if sqlerrm <> 'E_CODE_FORMAT' then raise; end if;
  end;
  begin
    perform public.admin_save_member(tadmin, admin, 'zz Test Admin', null, array[fam_b], false);
    raise exception 'TEST FAILED: admin removed self from current family';
  exception when others then if sqlerrm <> 'E_SELF' then raise; end if;
  end;
  -- removing Carol from family A logs out her family-A sessions
  perform public.admin_save_member(tadmin, carol, 'zz Test Carol', 'zz.carol@example.com', array[fam_b], false);
  begin
    perform public.get_session(tc);
    raise exception 'TEST FAILED: removed member still logged into family A';
  exception when others then if sqlerrm <> 'E_SESSION' then raise; end if;
  end;

  -- ---------- permissions ----------
  if has_function_privilege('anon', 'public.email_claim_batch(int)', 'execute') then
    raise exception 'TEST FAILED: anon can run the email worker';
  end if;
  if has_table_privilege('anon', 'public.members', 'select') or has_table_privilege('anon', 'public.email_outbox', 'select') then
    raise exception 'TEST FAILED: anon can read tables';
  end if;

  raise exception 'ALL TESTS PASSED (all test data rolled back)';
end $tests$;
