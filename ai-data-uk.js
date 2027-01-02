/* ============================================================================
 * AgriInsights — Data Service  (ai-data.js)
 * Connects the front-end to Supabase, replacing localStorage for the FINANCE
 * CORE (transactions, accounts, categories, budgets, recurring).
 * Phase 1. Livestock / crops / workers / etc. hook in during Phase 2.
 * ----------------------------------------------------------------------------
 * SETUP (3 steps)
 *   1. Add the Supabase client to your page <head>, BEFORE this file:
 *        <script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2"></script>
 *        <script src="ai-data.js"></script>
 *   2. Fill in the two constants below from Supabase → Settings → API.
 *      (The anon key is safe in the client — RLS protects the data.)
 *   3. In Supabase: enable Email auth (Authentication → Providers) and create
 *      a private Storage bucket named 'Attachments' (case-sensitive — must match STORAGE_BUCKET below).
 * ----------------------------------------------------------------------------
 * INTEGRATION (how it slots into index.html)
 *   - On app start, after the user is signed in and a farm is active:
 *        const core = await AI.load.financeCore(AI.farm.active());
 *        ST.txns      = core.txns;        // existing render code keeps working
 *        ST.budgets   = core.budgets;
 *        ST.recurring = core.recurring;
 *        ACCOUNTS     = core.accounts;    // new multi-account list
 *        CATEGORIES   = core.categories;
 *   - Replace the localStorage write in saveState() with nothing (or keep it as
 *     an offline cache). Persist real changes via the write functions instead:
 *        after saveSale()/saveExpense() builds a txn -> await AI.txn.add(txn)
 *        on edit  -> await AI.txn.update(id, txn)
 *        on delete-> await AI.txn.remove(id)
 *   - Field mapping (app <-> db) is handled here; you pass/receive the app's
 *     existing txn shape: {id,date,amt,cat,type,desc,method,recur,batch,ref,note}
 * ========================================================================== */

(function (global) {
  'use strict';

  // ---- 1. CONFIG (fill these in) -------------------------------------------
  /* ⚠ UK BUILD — BACKEND NOT YET PROVISIONED.

     This file used to carry the SOUTH AFRICAN project's credentials, inherited when it
     was copied. They are gone: the UK build holds no address for the SA database and
     cannot reach it even by accident. Left connected, a UK farmer signing up would have
     created their farm inside the live SA database — their records alongside real
     customers', and the SA product serving rows it knows nothing about. That is a
     data-protection incident in both directions, not merely a wrong-environment bug.

     TO GO LIVE, three edits, in this order:
       1. Provision a UK Supabase project. Choose a UK region (London, eu-west-2) so
          that personal data stays in the UK — it is far easier to evidence for the
          ICO than explaining a transfer.
       2. Paste its Project URL and its PUBLISHABLE (anon) key below. Never the service
          role key: this file is served to every browser.
       3. Set UK_BACKEND_READY = true.
     Apply tools/schema-uk.sql to that project as well — the join table, the movement
     fingerprint and the finance column all sit behind capability probes and switch on
     when the columns exist.

     Until all three are done the app runs in demo mode only, which is exactly what
     pre-launch needs. Failing loudly here is the whole point: a silent connection is
     the failure mode that cannot be undone. */
  /* The UK project, provisioned 19 Aug 2026 in the London region (verified: the CDN
     answers from LHR), so UK personal data stays in the UK.

     The schema was applied on 19 August 2026: 60 tables, 66 policies, row-level
     security on every one of them, the tax year starting in April and the UK-only
     columns present. Sign-in is live from here. */
  const UK_BACKEND_READY  = true;       // schema applied 19 Aug 2026: 60 tables, 66 policies, RLS on all
  const SUPABASE_URL      = 'https://rjhwwikxikhivxhdyfwj.supabase.co';
  /* Both apps are served from one host, so they share one localStorage - and each keeps
     its own Supabase session under sb-<project>-auth-token. Anything hunting for "the"
     token has to say WHICH project, or it reads the other app's account (-331). */
  const PROJECT_REF       = 'rjhwwikxikhivxhdyfwj';
  const SUPABASE_ANON_KEY = 'sb_publishable_am9yz3INlCOdEFAdGnYg_A_qvczlNUt';  // publishable (anon) key
  /* Blocked unless the UK project is both configured AND declared ready. This is a
     stronger tripwire than the old one, which only checked for the SA address: an
     empty, half-filled or mistyped configuration now fails the same closed way. */
  const _UK_BACKEND_BLOCKED = (!UK_BACKEND_READY || !SUPABASE_URL || !SUPABASE_ANON_KEY);
  if (_UK_BACKEND_BLOCKED) {
    try {
      console.warn('[AgriInsights UK] Backend disabled: no UK Supabase project configured. ' +
                   'Set SUPABASE_URL, SUPABASE_ANON_KEY and UK_BACKEND_READY = true. Running demo-only.');
      window.__AI_BACKEND_BLOCKED = true;
    } catch (e) {}
  }
  // Magic-link return: derived from wherever the app is served (live OR test),
  // so the same file works on both without editing.
  const APP_URL = window.location.origin +
                  window.location.pathname.replace(/[^/]*$/, '');

  const ACTIVE_FARM_KEY = 'ai_uk_active_farm';

  let sb = null;
  let catMaps = { code2id: {}, id2code: {}, list: [] };

  function client() {
    if (sb) return sb;
    if (!global.supabase || !global.supabase.createClient) {
      throw new Error('supabase-js not loaded — add the CDN <script> before ai-data.js');
    }
    sb = global.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    /* Every write in this file passes through here, so the edit time cannot be
       forgotten at a call site - the way three separate whitelists once let
       Supplier and Reference sync as NULL. Only .upsert carries an edit time up:
       an .insert has no stored row to be stale against, and a .update patch that
       omits updated_at leaves the trigger to stamp server now().

       All three come back through here as well (-334). The row memory is what decides
       whether a row has been changed since this device last saw it, and a write moves
       the server's copy on: an accepted one is stamped now(), a refused one keeps a
       version this device has never seen. Filled only at load, the memory started
       lying the moment the app wrote anything - and a later save that matched those
       stale values was read as "unchanged", sent with an edit time the server left
       behind long ago, and thrown away with a 200. Proved on the live SA account on
       17 Sep 2026: amount 500 sent, 200 returned, the row still 650. So every write
       asks for the rows it wrote and the memory takes the answer. */
    try{
      var _rawFrom = sb.from.bind(sb);
      sb.from = function(table){
        var qb = _rawFrom(table);
        try{
          ['upsert','update','insert'].forEach(function(verb){
            var raw = qb[verb];
            if(typeof raw !== 'function') return;
            qb[verb] = function(vals, opts){
              var sent = (verb === 'upsert') ? _srvPrep(table, vals) : vals;
              return _srvWatch(table, verb, sent, raw.call(qb, sent, opts));
            };
          });
        }catch(e){}
        return qb;
      };
    }catch(e){}
    return sb;
  }

  // ---- 2. AUTH (email magic link) ------------------------------------------
  const auth = {
    async sendMagicLink(email) {
      const { error } = await client().auth.signInWithOtp({
        email,
        options: { emailRedirectTo: APP_URL }
      });
      if (error) throw error;
      return true; // user must click the link in their email
    },
    async signIn(email, password) {            // password sign-in — handy for testing (no email)
      const { data, error } = await client().auth.signInWithPassword({ email, password });
      if (error) throw error;
      return data.user;
    },
    /* Self-serve sign-up. Email confirmation is ON in the project, so this returns
       NO session — the farmer must click the link in their inbox first. The caller
       shows the "check your email" screen when needsConfirm is true.
       Supabase deliberately will not tell you an email is already registered
       (account enumeration). The one honest tell: for an existing account it
       returns a user whose identities array is EMPTY. We surface that as `already`
       so the UI can nudge toward signing in — without ever asserting the address
       is taken, which would leak exactly what the API is protecting. */
    async signUp(email, password) {
      const { data, error } = await client().auth.signUp({
        email: email,
        password: password,
        options: { emailRedirectTo: APP_URL }
      });
      if (error) throw error;
      const u = (data && data.user) || null;
      const already = !!(u && Array.isArray(u.identities) && u.identities.length === 0);
      return { user: u, session: (data && data.session) || null,
               needsConfirm: !(data && data.session), already: already };
    },
    /* Forgot password. The email lands the farmer back on APP_URL with a recovery
       session in the URL fragment (implicit flow — so opening the mail on a phone
       while signing up on a laptop still works, which PKCE would not allow).
       Like signUp, this never reveals whether the address is registered. */
    async resetPassword(email) {
      const { error } = await client().auth.resetPasswordForEmail(email, { redirectTo: APP_URL });
      if (error) throw error;
      return true;
    },
    /* Set the new password. Only valid while the recovery session from that link is
       live, which is why the UI must not sign the farmer into the app first. */
    async updatePassword(newPassword) {
      const { data, error } = await client().auth.updateUser({ password: newPassword });
      if (error) throw error;
      return (data && data.user) || null;
    },
    /* Re-send the confirmation email. Supabase rate-limits these server-side, so the
       UI also holds a cooldown — a farmer hammering the button would otherwise just
       collect errors. */
    async resendConfirm(email) {
      const { error } = await client().auth.resend({
        type: 'signup', email: email,
        options: { emailRedirectTo: APP_URL }
      });
      if (error) throw error;
      return true;
    },
    async signOut() { _srvForget(); await client().auth.signOut(); },
    async currentUser() {
      const { data } = await client().auth.getUser();
      return data ? data.user : null;
    },
    onAuth(cb) {
      client().auth.onAuthStateChange((_evt, session) => cb(session ? session.user : null));
    }
  };

  // ---- 3. FARM CONTEXT -----------------------------------------------------
  /* -489: a farm cleared on one device. farms.cleared_at (tools/uk-489-cleared-at.sql) is the time the database itself cleared it; the
     copy in this tab carries the time it was loaded under (__aiDataOwner.cleared). An empty list is never proof on its own. */
  let _noClearedAt = false;
  function _isNoCol(e){ return !!e && (e.code === '42703' || /cleared_at/.test(String(e.message || ''))); }
  const farm = {
    /* the time, null = never cleared, undefined = no answer */
    async clearedAt(farmId) {
      const fid = farmId || farm.active(); if (!fid || _noClearedAt) return undefined;
      try { const r = await client().from('farms').select('cleared_at').eq('id', fid).single();
        if (r.error) { if (_isNoCol(r.error)) _noClearedAt = true; return undefined; } return (r.data && r.data.cleared_at) || null; } catch (e) { return undefined; }
    },
    async mine() {
      // farms the signed-in user belongs to (RLS limits this automatically)
      const ask = (more) => selectAll(() => client()
        .from('farms').select('id,name,owner_name,region,farm_ha,farm_type,fy_start_month,lang' + more)
        .order('created_at', { ascending: true }));
      let { data, error } = await ask(_noClearedAt ? '' : ',cleared_at');   /* -489: when the farm's records were last cleared */
      if (error && !_noClearedAt && _isNoCol(error)) { _noClearedAt = true; ({ data, error } = await ask('')); }
      if (error) throw error;
      return data || [];
    },
    async create(name) {
      // SECURITY DEFINER RPC: inserts the farm + adds you as owner atomically
      const { data, error } = await client().rpc('create_farm', { p_name: name });
      if (error) throw error;
      farm.setActive(data);
      return data; // new farm uuid
    },
    setActive(id) { _srvForget(); try { localStorage.setItem(ACTIVE_FARM_KEY, id); } catch (e) {} },
    active() { try { return localStorage.getItem(ACTIVE_FARM_KEY); } catch (e) { return null; } },
    async clearData(farmId) {
      // SECURITY DEFINER RPC: deletes every farm-scoped row for this farm
      // (auto-discovers all public tables with a farm_id column), keeping the
      // farm itself so the user stays signed in with an empty farm.
      const fid = farmId || farm.active();
      if (!fid) return;
      const { error } = await client().rpc('clear_farm_data', { p_farm_id: fid });
      if (error) throw error;
      const at = await farm.clearedAt(fid); try { _clr.t = 0; if (at && global.__aiDataOwner) global.__aiDataOwner.cleared = at; } catch (e) {}   /* -489: this device did it */
      return true;
    }
  };

  // ---- 4. CATEGORY CACHE + MAPPING -----------------------------------------
  function norm(s){ return (s == null ? '' : String(s)).toLowerCase().replace(/[^a-z0-9]/g,''); }
  function toISO(d){
    if(!d) return null;
    var s = String(d);
    if(/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
    var dt = new Date(s); if (isNaN(dt.getTime())) return null;
    /* toISOString() renders UTC: a display date like "11 Aug 2026" parses at LOCAL
       midnight, so for any timezone ahead of UTC (all of South Africa, UTC+2) it
       became "2026-08-10" — every quick-add landed a day early on the server,
       crossing month ends into the wrong VAT period and financial year. Use the
       local calendar date the farmer actually picked. */
    var p = function(n){ return (n < 10 ? '0' : '') + n; };
    return dt.getFullYear() + '-' + p(dt.getMonth() + 1) + '-' + p(dt.getDate());
  }
  async function loadCats(farmId) {
    // system rows (farm_id null) + this farm's custom rows; RLS handles visibility
    const { data, error } = await selectAll(() => client()
      .from('categories').select('id,kind,code,label,is_system,sort,active')
      .or(`farm_id.is.null,farm_id.eq.${farmId}`)
      .eq('active', true).order('sort', { ascending: true }));
    if (error) throw error;
    catMaps = { code2id: {}, id2code: {}, list: data || [] };
    (data || []).forEach(c => {
      catMaps.code2id[norm(c.code)] = c.id;
      catMaps.code2id[norm(c.label)] = c.id;   // match ignoring case/spaces/&
      catMaps.id2code[c.id] = c.code;
    });
    return data || [];
  }
  /* -400: shared like the probe - the early reads wait on the same answer (see load.prefetch). */
  var _catsRun = null;
  function _catsFor(farmId){
    if (_catsRun) return _catsRun;
    var p = _catsRun = loadCats(farmId);
    p.then(function(){ if (_catsRun === p) _catsRun = null; }, function(){ if (_catsRun === p) _catsRun = null; });
    return p;
  }
  const catToId   = code => (code == null ? null : (catMaps.code2id[norm(code)] || null));
  const catToCode = id   => (id   == null ? null : (catMaps.id2code[id]   || null));
  async function ensureCats() { if (!catMaps.list.length) await loadCats(farm.active()); }

  // ---- 5. SHAPE MAPPING (app txn <-> db row) -------------------------------
  function appToDb(t, farmId) {
    const row = {
      farm_id:        farmId,
      account_id:     t.accountId || null,
      category_id:    catToId(t.cat),
      txn_date:       toISO(t.date) || toISO(new Date()),   // local "today" — the UTC form lost a day before 2am SAST
      type:           t.type,                       // 'income' | 'expense'
      amount:         Number(t.amt),
      description:    t.desc || null,
      payment_method: t.method || null,             // 'Cash' | 'Card' | 'EFT'
      reference:      t.ref || null,
      note:           t.note || null,
      quantity:       (t.qty != null && t.qty !== '') ? Number(t.qty) : null,
      unit:           t.unit || null,
      enterprise:     t.ent || null,
      source:         t.source || null,
      import_batch_id: t.batch || null,       // which import brought this row in
      client_uid:     t.cuid || null          // idempotency key for offline-safe retries
    };
    /* "Keep as is" needs a column that older databases don't have. Sending an unknown
       column makes PostgREST reject the whole write, which would break every save — so
       only include it once we've seen the column exist. */
    if (CAN_CAT_CONFIRM) row.cat_confirmed = !!t._catOk;
    /* Same rule as cat_confirmed: gate on the probe, or a database that has not had the
       para 12 migration rejects EVERY transaction write, not just this field. */
    /* One column, one link. A payment split across several assets (a new building is
       the usual case) keeps its FIRST link here and holds the rest locally, so a split
       does not survive a move to another device. Making that whole needs a
       transaction_assets join table — design it before the UK project is provisioned,
       because adding it under live farms is a migration rather than a decision. */
    if (CAN_TXN_ASSET) row.asset_id = _txAssetUuid(t);
    /* "No, it was tax" — a separate answer from _catOk/cat_confirmed on purpose.
       Settling where a cost is FILED is not the same as settling whether it comes off
       your tax, and conflating them is what let a bulk recategorise silence both. */
    if (CAN_TXN_DEDOK) row.ded_confirmed = !!t._dedOk;
    /* The receipt's STORAGE PATH only — never the image bytes. A base64 receipt that
       has not finished uploading stays on the device (t.receipt.data) and is sent on a
       later save, so a slow or offline upload never blocks the transaction itself. */
    /* Who the money came from / went to. `reference` already had a column and a
       display row — it was only ever the form that failed to read the box. */
    if (CAN_TXN_PARTY) row.counterparty = t.party || null;
    if (CAN_TXN_RECEIPT) {
      var _rc = t.receipt || null;
      row.receipt_path = (_rc && _rc.url && !/^data:/.test(_rc.url)) ? _rc.url : null;
      row.receipt_name = row.receipt_path ? (_rc.name || null) : null;
      row.receipt_kind = row.receipt_path ? (_rc.kind || null) : null;
    }
    return row;
  }
  /* The asset a transaction paid for, as the SERVER's id. The link is stored locally as
     a numeric ST_ASSETS id (matching how loans do it), so it has to be translated on the
     way out — and _assetUuid is honoured too, so a row that came from the server and was
     never re-linked on this device keeps its link instead of quietly losing it. */
  /* Which farm's asset register has actually been fetched this session. Set by
     load.assets; until it matches the active farm, nothing below may treat a missing
     machine as a sold one. */
  let _assetsSeenFor = null;
  function _txAssetUuid(t){
    if (!t) return null;
    const arr = (global.ST_ASSETS && global.ST_ASSETS.assets) || [];
    const seen = !!(_assetsSeenFor && _assetsSeenFor === farm.active());
    /* The register for this farm has arrived and this machine is not in it: it was sold
       or scrapped, and the server has already cleared its own copy of the tie (asset_id
       is ON DELETE SET NULL). Sending the id anyway was refused with 23503 on every later
       edit of the payment - permanently. Nor may the stale local number stand in for it:
       a new machine that took that number would inherit the payment on the server.
       Reproduced on the live UK account 16 Sep 2026 (-332). */
    if (t._assetUuid && seen){
      for (let j = 0; j < arr.length; j++){ if (arr[j] && arr[j]._aiId === t._assetUuid) return t._assetUuid; }
      return null;
    }
    if (t.assetId != null){
      try{
        for (let i = 0; i < arr.length; i++){
          if (String(arr[i].id) === String(t.assetId)) return arr[i]._aiId || null;
        }
      }catch(e){}
    }
    return t._assetUuid || null;      // assets not loaded yet — never downgrade to null
  }
  /* Set by probeCaps() on the first load; false until proven otherwise. */
  let CAN_CAT_CONFIRM  = false;
  let CAN_TXN_ASSET    = false;
  let CAN_TXN_DEDOK    = false;
  let CAN_ASSET_NOPAY  = false;
  let CAN_ASSET_GONE   = false;
/* E9 - the date a structure was first used. Its own probe: it arrives in a later
   migration than the disposal columns, and a database that has one but not the other
   must not have every asset write rejected. */
let CAN_ASSET_INUSE  = false;
let CAN_ASSET_FINANCE = false;
let CAN_TXN_ASSETS   = false;      /* the transaction_assets join table */
let CAN_MOVE_TXNREF  = false;      /* livestock_moves.txn_ref */
let CAN_MOVE_TB450  = false;      /* -450: livestock_moves.from_nation / from_tb_area / to_scotland (tools/uk-tb-450.sql) */
let CAN_BREED_LITTER = false;     /* -491: livestock_breedings.litter - singles, twins, triplets of a scan (tools/uk-ls1-breeding-litter.sql) */
  let CAN_LOAN_START  = false;      /* -469 (XC-08): loans.start_ym - the month a loan started, typed once (tools/uk-469-loan-start.sql) */
let CAN_TB450       = false;      /* -450: uk_tb_tests.group_local_id / group_name / read_date / booked / restriction_lifted */
/* E9 part two - a building still going up, and the kit that went into it. Same probe as
   first_used: they arrive together in the migration that makes projects work. */
  let CAN_FARM_CONSENT = false;
  let CAN_FARM_PARTNERS= false;
  let CAN_FARM_RAIN = false;   // farms.rain_* (tools/uk-rainfall-schema.sql)
  let CAN_TXN_RECEIPT  = false;
  let CAN_ORCH_DOCFILE = false;
  let CAN_TXN_PARTY    = false;
  let CAN_BUDGET_CATTGT= false;   /* farms.budget_cat_targets */
  let CAN_BUDGET_LOCK  = false;   /* farms.budget_locked - uk-batch5-step3.sql (UK -371): the bank copy lock */
  let CAN_BUDGET_CELLS = false;   /* budget_cells - tools/uk-budget-grid.sql (UK -399): the Spreadsheet's cells */
  let CAN_BUDGET_SCEN  = false;   /* budget_scenarios - the same file: one live budget a year */
  let CAN_BUDGET_YP    = false;   /* budget_scenarios.yp - tools/uk-budget-grid-b.sql (UK -401): yield x price per enterprise row */
  let CAN_BUDGET_FC    = false;   /* budget_cells.src + budget_scenarios.kind / approved_at / history - tools/uk-b8e-403.sql (UK -403): budget and forecast */
  let CAN_TAX_PAID     = false;   /* farms.tax_paid - uk-tax-paid.sql (UK -373): HMRC payments marked paid on the Tax home */
  let CAN_UPDATED_AT   = false;   /* tools/uk-relational-sync.sql */
  let CAN_CAT_RULES    = false;   /* the category_rules table */
  let CAN_RULE_HITS    = false;
  let CAN_ORCH_ATT     = false;   /* orchard_sprays.att - the mix sheet */   /* tools/uk-category-rules-hits.sql */
  /* The particulars Red Tractor CR.EC.8.b asks for and Article 67(1)'s time of day.
     One flag a table: tools/uk-spray-particulars.sql adds each table's columns in a
     single statement, so they arrive together or not at all. */
  let CAN_CROP_PARTS   = false;   /* crop_inputs.act/water_vol/wind/applied_time */
  let CAN_ORCH_PARTS   = false;   /* orchard_sprays + rate/batch/operator_cert too */
  /* Correcting and removing a spray or input (spray_corrections.sql, signed off 23 Sep).
     One flag a table. Until it has run the app REFUSES to remove: a removal the server
     cannot store would come straight back on the next load. */
  let CAN_ORCH_FIX     = false;   /* orchard_sprays: removed_at/removed_reason/removed_by/changes */
  let CAN_INPUT_FIX    = false;
  /* The phone app (UK in one app, phase 3 - 02-database/uk/uk-phone-pairing.sql in the SA repo,
     run on this project 13 Oct 2026). */
  let CAN_DEVICES      = false;   /* farm_devices: the phones added from Settings -> Your phone */
  let CAN_ANIMAL_REG   = false;   /* animals.registered_at / passport_at / passport */   /* crop_inputs:    the same four */
  let CAN_HARV_FIX      = false;   // orchard_harvest:      the same four (-467, pick_treatment_corrections.sql)
  let CAN_TREAT_FIX     = false;   // livestock_treatments: the same four
  let CAN_TREAT_WD      = false;
  let CAN_TREAT_DET     = false;   /* medicine B1: livestock_treatments.details (tools/uk-med-b1.sql) */
  let CAN_MED_BUY_PID   = false;
  let CAN_LS_R3         = false;   /* livestock_sold, livestock_sheets, animals.start_* (tools/uk-ls3-sales-profit.sql) */
  let CAN_LS_R4         = false;   /* livestock_tags (tools/uk-ls4-tags.sql) */
  let CAN_LS_R2         = false;   /* livestock_weights, livestock_births (tools/uk-ls2-weights-births.sql) */
  let CAN_MED_B4        = false;   /* medicine B4: livestock_med_buys.details, livestock_med_disposals.details, livestock_vet_visits, livestock_vet_reviews (tools/uk-med-b4.sql) */   /* -479a: livestock_med_buys.pid (tools/uk-479a-med-buy-pid.sql) */
  let CAN_MED_B1        = false;   /* medicine B1: livestock_med_buys + livestock_med_disposals (same script) */   /* -478: livestock_treatments.wd_basis (tools/uk-478-treat-wd-basis.sql) */
  /* The rest of the record (uk-spray-ni-record.sql, signed off 23 Sep 2026): growth stage,
     how it was applied, the buffer decision and the EAMU on each spray; the field number
     and crop code on each field and block. One flag a table, one ALTER a table. */
  let CAN_INPUT_NI     = false;   /* crop_inputs:    bbch/method/buffer_kind/buffer_m/lerap/eamu */
  let CAN_ORCH_NI      = false;   /* orchard_sprays: the same six */
  let CAN_LAND_NI      = false;   /* crop_lands:     field_ref/eppo/eppo_crop */
  let CAN_BLOCK_NI     = false;   /* orchard_blocks: field_ref/eppo */
  /* uk-spray-record-more.sql: where it was sprayed, finish time and weather on both spray
     tables, and the crop saved with each field application. */
  let CAN_INPUT_NI2    = false;   /* crop_inputs:    situation/time_end/weather/crop_at/eppo_at */
  let CAN_INPUT_NUT    = false;   /* crop_inputs:    n_pct/p2o5_pct/k2o_pct/qty/qty_unit/applied/area_ha/organic_kind/n_form (Sustainability Phase 2, tools/uk-sus2-schema.sql: one ALTER, so one column answers) */
  let CAN_ORCH_NI2     = false;   /* orchard_sprays: situation/time_end/weather */
  /* uk-workers-pay-fields.sql. The tax code, age, Wages Order grade, apprentice and visa
     flags - and now the pension opt-out - were captured on the worker form and never
     sent, so a signed-in farm's workers came back from the cloud on 1257L and the
     national minimum wage. */
  let CAN_WKR_PAY      = false;   /* workers: tax_code/age/awo_grade/apprentice/visa_worker/pension_out */
  /* uk-payroll-cumulative.sql (UK -367): per-worker lines on each pay run, the run's PAYE /
     employer NI / allowance used, and a starter's P45 - what cumulative PAYE and the
     Employment Allowance running total need to survive a reload from the cloud. */
  let CAN_PR_LINES     = false;   /* pay_runs.lines/paye/employer_ni/ea_used/employer_pension */
  let CAN_WKR_P45      = false;   /* workers.p45_year/p45_pay/p45_tax */
  /* -391 (B5-C17): worker_settings.contract_extra (text, in the schema since the workers
     tables were made, never written). It now carries each worker's contract rates for
     Sunday, bank holiday and overtime hours, and the contract builder's switches, as JSON.
     Probed like every late column, so a project without it still saves the rest. */
  let CAN_WKS_EXTRA    = false;
  /* -394 (pilot follow-up, tools/uk-pilot-followup-columns.sql - run and verified by the owner
     30 Sep 2026): the columns batches 4 and 5 were waiting on. Each is probed like every late
     column, so a project without one still saves everything else exactly as before. */
  let CAN_WKR_END       = false;   /* workers.end_date - the leaving date (last month paid by working days) */
  let CAN_PE_PARTDAYS   = false;   /* payroll_entries.part_days - a typed part-month day count (null = worked out / full month) */
  let CAN_BLOCK_SPACING = false;   /* orchard_blocks.spacing - row x tree, as text */
  let CAN_FARM_ALERTS   = false;   /* farms.price_alerts - Market price alerts on every device */
  let CAN_PLANEVT_FC    = false;   /* plan_events.in_forecast - a herd plan line not confirmed yet (null = in the forecast) */
  /* -404 (B10, tools/uk-b10-404.sql): Build my budget. herds.plan and plan_crops.plan (jsonb) keep the herd plan (every p* field and
     the answers) and a crop line's payment fields (payWhen, paySplit, sellMonth, c2, hedge) and answers, which the mappers dropped
     - a second device lost them. farms.country / tenure / vat_scheme / bmb_flags (one ALTER) keep the farm's answers and flags. */
  let CAN_HERD_PLAN     = false;   /* herds.plan */
  let CAN_PLANCROP_PLAN = false;   /* plan_crops.plan */
  let CAN_FARM_BMB      = false;   /* farms.country/tenure/vat_scheme/bmb_flags */
  /* -412 (tools/uk-412-orchard-pay.sql): the orchard block planner's fields (pick months, pay weeks, cost, tonnage, bearing,
     juice share, sales channel) as one jsonb. NOT orchard_blocks.plan - that is a boolean already ("replanted, not bearing"). */
  let CAN_ORCH_PAY      = false;   /* orchard_blocks.pay */
  /* -414 (tools/uk-414-tax-calendar.sql): the farm's VAT stagger - asked in onboarding and Settings, never saved (the UK farms
     table had no column; the owner's check query failed with 42703) - and the phone's HMRC list. */
  let CAN_FARM_VATCAT   = false;   /* farms.vat_category */
  let CAN_TAX_PLAN      = false;   /* farms.tax_plan */
  /* -415 (tools/uk-415-home-money.sql): the phone's money feed and how the farm pays PAYE */
  let CAN_HOME_MONEY    = false;   /* farms.home_money */
  let CAN_FARM_PAYEFREQ = false;   /* farms.paye_frequency */
  /* -442-sus7 (B7, tools/uk-sus7-phone.sql, NOT RUN): crop_compliance_readings.local_id + unique (farm_id, local_id). With it the
     water readings are saved by keyed upsert + keyed prune, so a reading another device (the phone) added is never deleted; without
     it the -441 replace-all runs exactly as before. */
  let CAN_CCR_KEYED     = false;   /* crop_compliance_readings.local_id */
  /* ---- what this database actually has, asked once ------------------------
     Ported from SA -438, same reasoning. Every late-added column is gated on a
     CAN_* flag, and each flag cost its own round trip in series on every
     finance-core load. Worse, `catch(e){ return false; }` read a dropped
     connection as "the column is not there" - and CAN_UPDATED_AT switching off
     disables the row memory, the write guard and the read-back across every
     table at once.

     Definitive answers are now cached for the session and never re-asked, so a
     column known to exist can never be un-learned by a bad moment on the line; a
     probe that could not reach the server is not an answer and is not stored.
     app_columns() settles the whole set in one request where it has been created,
     and the probes still work where it has not. See tools/uk-app-columns.sql. */
  var _colCache = Object.create(null);
  var _colRpcDead = false;

  async function _probeCol(table, col){
    try{
      const r = await client().from(table).select(col).limit(1);
      if(!r.error) return true;
      const code = String((r.error && r.error.code) || '');
      const msg  = String((r.error && r.error.message) || '');
      if(code === '42703' || code === 'PGRST204') return false;
      /* -399: a table that is not there answers PGRST205 ("Could not find the table ... in the schema cache") - a definite
         no as well. It read as "could not ask", so the probe ran again on every load (harmless, the flag stayed off). */
      if(code === 'PGRST205') return false;
      if(/does not exist|Could not find the/i.test(msg) && /column/i.test(msg)) return false;
      return null;                       // could not ask - not an answer
    }catch(e){ return null; }
  }

  async function _learnCols(pairs){
    const want = pairs.filter(function(p){ return !((p[0] + '.' + p[1]) in _colCache); });
    if(!want.length) return;
    if(!_colRpcDead){
      const tables = [];
      want.forEach(function(p){ if(tables.indexOf(p[0]) < 0) tables.push(p[0]); });
      let rows = null;
      try{
        const r = await client().rpc('app_columns', { p_tables: tables });
        if(!r.error && Array.isArray(r.data)) rows = r.data;
        else if(r.error) _colRpcDead = true;
      }catch(e){ _colRpcDead = true; }
      if(rows){
        const seen = Object.create(null);
        rows.forEach(function(row){ seen[String(row.t) + '.' + String(row.c)] = true; });
        want.forEach(function(p){ _colCache[p[0] + '.' + p[1]] = !!seen[p[0] + '.' + p[1]]; });
        return;
      }
    }
    const answers = await Promise.all(want.map(function(p){ return _probeCol(p[0], p[1]); }));
    want.forEach(function(p, i){
      if(answers[i] !== null) _colCache[p[0] + '.' + p[1]] = answers[i];
    });
  }

  var CAP_COLS = [
    ['transactions','cat_confirmed'], ['transactions','asset_id'], ['transactions','ded_confirmed'],
    ['transactions','receipt_path'], ['transactions','counterparty'], ['transactions','updated_at'],
    ['assets','no_payment'], ['assets','disposed_on'], ['assets','first_used'], ['assets','finance_kind'],
    ['farms','consent_version'], ['farms','partners'], ['farms','rain_prefs'], ['farms','budget_cat_targets'], ['farms','budget_locked'], ['farms','tax_paid'],
    ['orchard_block_docs','path'], ['transaction_assets','asset_id'], ['livestock_moves','txn_ref'],
    ['category_rules','match_text'], ['category_rules','hits'],
    ['orchard_sprays','att'], ['crop_inputs','act'], ['orchard_sprays','act'],
    ['orchard_sprays','removed_at'], ['crop_inputs','removed_at'],
    ['orchard_harvest','removed_at'], ['livestock_treatments','removed_at'], ['livestock_treatments','wd_basis'], ['livestock_treatments','details'], ['livestock_med_buys','local_id'], ['livestock_med_disposals','local_id'], ['livestock_med_buys','pid'], ['livestock_med_buys','details'], ['livestock_med_disposals','details'], ['livestock_vet_visits','local_id'], ['livestock_vet_reviews','local_id'],
    ['crop_inputs','bbch'], ['orchard_sprays','bbch'], ['crop_lands','field_ref'], ['orchard_blocks','field_ref'],
    ['crop_inputs','situation'], ['orchard_sprays','situation'],
    ['workers','tax_code'], ['pay_runs','lines'], ['workers','p45_pay'], ['worker_settings','contract_extra'],
    ['workers','end_date'], ['payroll_entries','part_days'], ['orchard_blocks','spacing'], ['farms','price_alerts'], ['plan_events','in_forecast'],
    ['budget_cells','ent_code'], ['budget_scenarios','is_live'],  /* -399 (8A) */
    ['budget_scenarios','yp'],   /* -401 (8B) */
    ['budget_cells','src'], ['budget_scenarios','kind'],   /* -403 (8E) */
    ['herds','plan'], ['plan_crops','plan'], ['farms','bmb_flags'],   /* -404 (B10) */
    ['orchard_blocks','pay'],   /* -412 */
    ['farms','vat_category'], ['farms','tax_plan'],   /* -414 */
    ['farms','home_money'], ['farms','paye_frequency'],   /* -415 */
    ['farm_devices','kind'], ['animals','registered_at'],   /* the phone app, phase 3 */
    ['crop_inputs','n_pct'],   /* Sustainability Phase 2 (-435-sus2) */
    ['crop_compliance_readings','local_id'],   /* -442-sus7 (B7) */
    ['uk_tb_tests','booked'], ['livestock_moves','from_nation'],   /* -450: one ALTER per table adds all their columns */
    ['loans','start_ym'],   /* -469 (XC-08) */
    ['livestock_breedings','litter'],   /* -491 */
    ['livestock_weights','local_id'], ['livestock_births','local_id'],   /* Livestock release 2 */
    ['livestock_sold','local_id'], ['livestock_sheets','local_id'], ['animals','start_value'],   /* Livestock release 3 */
    ['livestock_tags','local_id']   /* Livestock release 4 */
  ];

  async function probeCaps(farmId){
    if (!farmId) return;
    await _learnCols(CAP_COLS);
    _applyCaps();
  }
  /* -487: a column that has come back in a row exists, whatever the question above answered. A signal that dropped on that one
     question left its flag off for the session, and the next save then dropped what the column holds: a month the farmer had set to
     £0 in the Spreadsheet was deleted on the server, and Planning filled it in again. */
  function _capsFromRows(table, rows){
    var r=(rows||[])[0], n=0; if(!r || typeof r!=='object') return;
    CAP_COLS.forEach(function(p){ var k=p[0]+'.'+p[1]; if(p[0]===table && _colCache[k]!==true && (p[1] in r)){ _colCache[k]=true; n++; } });
    if(n) _applyCaps();
  }
  function _applyCaps(){
    /* Only a cached TRUE turns a flag on, and an unanswered probe leaves the flag
       exactly as it was. */
    const keep = function(cur, t, c){
      const k = t + '.' + c;
      return (k in _colCache) ? _colCache[k] === true : cur;
    };
    CAN_CAT_CONFIRM   = keep(CAN_CAT_CONFIRM,   'transactions','cat_confirmed');
    CAN_TXN_ASSET     = keep(CAN_TXN_ASSET,     'transactions','asset_id');
    CAN_TXN_DEDOK     = keep(CAN_TXN_DEDOK,     'transactions','ded_confirmed');
    CAN_ASSET_NOPAY   = keep(CAN_ASSET_NOPAY,   'assets','no_payment');
    CAN_ASSET_GONE    = keep(CAN_ASSET_GONE,    'assets','disposed_on');
    CAN_ASSET_INUSE   = keep(CAN_ASSET_INUSE,   'assets','first_used');
    CAN_ASSET_FINANCE = keep(CAN_ASSET_FINANCE, 'assets','finance_kind');
    CAN_FARM_CONSENT  = keep(CAN_FARM_CONSENT,  'farms','consent_version');
    CAN_FARM_PARTNERS = keep(CAN_FARM_PARTNERS, 'farms','partners');
    CAN_FARM_RAIN     = keep(CAN_FARM_RAIN,     'farms','rain_prefs');
    CAN_TXN_RECEIPT   = keep(CAN_TXN_RECEIPT,   'transactions','receipt_path');
    CAN_ORCH_DOCFILE  = keep(CAN_ORCH_DOCFILE,  'orchard_block_docs','path');
    CAN_TXN_PARTY     = keep(CAN_TXN_PARTY,     'transactions','counterparty');
    CAN_BUDGET_CATTGT = keep(CAN_BUDGET_CATTGT, 'farms','budget_cat_targets');
    CAN_BUDGET_LOCK   = keep(CAN_BUDGET_LOCK,   'farms','budget_locked');
    CAN_TAX_PAID      = keep(CAN_TAX_PAID,      'farms','tax_paid');
    CAN_BUDGET_CELLS  = keep(CAN_BUDGET_CELLS,  'budget_cells','ent_code');      /* -399 */
    CAN_BUDGET_SCEN   = keep(CAN_BUDGET_SCEN,   'budget_scenarios','is_live');   /* -399 */
    CAN_BUDGET_YP     = keep(CAN_BUDGET_YP,     'budget_scenarios','yp');        /* -401 */
    CAN_BUDGET_FC     = keep(CAN_BUDGET_FC,     'budget_cells','src') && keep(CAN_BUDGET_FC, 'budget_scenarios','kind');   /* -403 */
    /* A table probe, not a column probe: selecting a column off a table that does not
       exist errors the same way a missing column does, which is all we need to know. */
    CAN_TXN_ASSETS    = keep(CAN_TXN_ASSETS,    'transaction_assets','asset_id');
    CAN_MOVE_TXNREF   = keep(CAN_MOVE_TXNREF,   'livestock_moves','txn_ref');
    CAN_MOVE_TB450    = keep(CAN_MOVE_TB450,    'livestock_moves','from_nation');   /* -450 */
    CAN_TB450         = keep(CAN_TB450,         'uk_tb_tests','booked');            /* -450 */
    CAN_BREED_LITTER  = keep(CAN_BREED_LITTER,  'livestock_breedings','litter');   /* -491 */
    CAN_LOAN_START    = keep(CAN_LOAN_START,    'loans','start_ym');               /* -469 */
    /* The whole row-memory scheme rides on this one column. A project that has not
       run uk-relational-sync.sql keeps today's behaviour rather than having every
       write rejected - and one that HAS run it cannot lose the answer to a dropped
       packet. */
    CAN_UPDATED_AT    = keep(CAN_UPDATED_AT,    'transactions','updated_at');
    CAN_CAT_RULES     = keep(CAN_CAT_RULES,     'category_rules','match_text');
    /* Usage counts are their own question: the table was copied from SA, which does
       not track them, so a UK project without the hits migration must still sync
       rules rather than have every rule write rejected. */
    CAN_RULE_HITS     = keep(CAN_RULE_HITS,     'category_rules','hits');
    /* The mix sheet or operator record a grower attaches to a spray. orSaveSpray has
       always captured it and osToDb never sent it, so it lived on one device and was
       dropped on the next load - the column has sat on the table unused. */
    CAN_ORCH_ATT      = keep(CAN_ORCH_ATT,      'orchard_sprays','att');
    /* Probing one column a table is the whole answer here only because the migration
       adds each table's columns in one ALTER. PostgREST names just the FIRST unknown
       column in its error, so a partially-applied migration would otherwise be read
       as fully applied - which is why these must not be split across migrations. */
    CAN_CROP_PARTS    = keep(CAN_CROP_PARTS,    'crop_inputs','act');
    CAN_ORCH_PARTS    = keep(CAN_ORCH_PARTS,    'orchard_sprays','act');
    CAN_ORCH_FIX      = keep(CAN_ORCH_FIX,      'orchard_sprays','removed_at');
    CAN_INPUT_FIX     = keep(CAN_INPUT_FIX,     'crop_inputs','removed_at');
    CAN_DEVICES       = keep(CAN_DEVICES,       'farm_devices','kind');
    /* One ALTER per table in uk-phone-pairing.sql, so one column answers for all three. */
    CAN_ANIMAL_REG    = keep(CAN_ANIMAL_REG,    'animals','registered_at');
    CAN_HARV_FIX       = keep(CAN_HARV_FIX,      'orchard_harvest','removed_at');
    CAN_TREAT_FIX      = keep(CAN_TREAT_FIX,     'livestock_treatments','removed_at');
    CAN_TREAT_WD       = keep(CAN_TREAT_WD,      'livestock_treatments','wd_basis');
    CAN_TREAT_DET      = keep(CAN_TREAT_DET,     'livestock_treatments','details');
    /* Both tables come from one script: they are only used when both answer. */
    CAN_MED_B1         = keep(CAN_MED_B1,        'livestock_med_buys','local_id') && keep(CAN_MED_B1, 'livestock_med_disposals','local_id');
    CAN_MED_BUY_PID    = keep(CAN_MED_BUY_PID,   'livestock_med_buys','pid');
    /* B4: one script adds all four, so they are only used when all answer */
    CAN_MED_B4         = keep(CAN_MED_B4, 'livestock_med_buys','details') && keep(CAN_MED_B4, 'livestock_med_disposals','details') && keep(CAN_MED_B4, 'livestock_vet_visits','local_id') && keep(CAN_MED_B4, 'livestock_vet_reviews','local_id');
    CAN_LS_R2          = keep(CAN_LS_R2, 'livestock_weights','local_id') && keep(CAN_LS_R2, 'livestock_births','local_id');
    CAN_LS_R3          = keep(CAN_LS_R3, 'livestock_sold','local_id') && keep(CAN_LS_R3, 'livestock_sheets','local_id') && keep(CAN_LS_R3, 'animals','start_value');
    CAN_LS_R4          = keep(CAN_LS_R4, 'livestock_tags','local_id');
    CAN_INPUT_NI      = keep(CAN_INPUT_NI,      'crop_inputs','bbch');
    CAN_ORCH_NI       = keep(CAN_ORCH_NI,       'orchard_sprays','bbch');
    CAN_LAND_NI       = keep(CAN_LAND_NI,       'crop_lands','field_ref');
    CAN_BLOCK_NI      = keep(CAN_BLOCK_NI,      'orchard_blocks','field_ref');
    CAN_INPUT_NI2     = keep(CAN_INPUT_NI2,     'crop_inputs','situation');
    CAN_ORCH_NI2      = keep(CAN_ORCH_NI2,      'orchard_sprays','situation');
    CAN_WKR_PAY       = keep(CAN_WKR_PAY,       'workers','tax_code');
    CAN_PR_LINES      = keep(CAN_PR_LINES,      'pay_runs','lines');
    CAN_WKR_P45       = keep(CAN_WKR_P45,       'workers','p45_pay');
    CAN_WKS_EXTRA     = keep(CAN_WKS_EXTRA,     'worker_settings','contract_extra');
    CAN_WKR_END       = keep(CAN_WKR_END,       'workers','end_date');
    CAN_PE_PARTDAYS   = keep(CAN_PE_PARTDAYS,   'payroll_entries','part_days');
    CAN_BLOCK_SPACING = keep(CAN_BLOCK_SPACING, 'orchard_blocks','spacing');
    CAN_FARM_ALERTS   = keep(CAN_FARM_ALERTS,   'farms','price_alerts');
    CAN_PLANEVT_FC    = keep(CAN_PLANEVT_FC,    'plan_events','in_forecast');
    CAN_HERD_PLAN     = keep(CAN_HERD_PLAN,     'herds','plan');        /* -404 */
    CAN_PLANCROP_PLAN = keep(CAN_PLANCROP_PLAN, 'plan_crops','plan');   /* -404 */
    CAN_FARM_BMB      = keep(CAN_FARM_BMB,      'farms','bmb_flags');   /* -404 */
    CAN_ORCH_PAY      = keep(CAN_ORCH_PAY,      'orchard_blocks','pay');   /* -412 */
    CAN_FARM_VATCAT   = keep(CAN_FARM_VATCAT,   'farms','vat_category');   /* -414 */
    CAN_TAX_PLAN      = keep(CAN_TAX_PLAN,      'farms','tax_plan');       /* -414 */
    CAN_HOME_MONEY    = keep(CAN_HOME_MONEY,    'farms','home_money');     /* -415 */
    CAN_INPUT_NUT     = keep(CAN_INPUT_NUT,     'crop_inputs','n_pct');    /* Sustainability Phase 2 */
    CAN_FARM_PAYEFREQ = keep(CAN_FARM_PAYEFREQ, 'farms','paye_frequency'); /* -415 */
    CAN_CCR_KEYED     = keep(CAN_CCR_KEYED,     'crop_compliance_readings','local_id'); /* -442-sus7 (B7) */
  }
  /* -442-sus7 (B8): the server-side merges in tools/uk-sus7-phone.sql (NOT RUN). A function the project does not have answers
     PGRST202 ("Could not find the function ... in the schema cache"; 42883 from Postgres, 404 over HTTP): that is a definite
     "not there", remembered for the session, and the caller falls back to its -441 write. Anything else (a refused call, no
     connection) is an error the caller reports, so the save is retried and nothing is marked saved. */
  var _rpcGone = Object.create(null);
  function _rpcMissing(e){
    if(!e) return false;
    var code = String(e.code || ''), msg = String(e.message || '');
    return code === 'PGRST202' || code === '42883' || e.status === 404 || /Could not find the function/i.test(msg);
  }
  async function _mergeRpc(name, args){
    if(_rpcGone[name]) return { missing: true };
    var r = await client().rpc(name, args);
    if(r && r.error){ if(_rpcMissing(r.error)){ _rpcGone[name] = true; return { missing: true }; } return { error: r.error }; }
    return { data: r ? r.data : null };
  }
  probeCaps.reset = function(){ _colCache = Object.create(null); _colRpcDead = false; };
  probeCaps.seen  = function(){ return _colCache; };
  /* -400 (B9): one probe at a time. The finance-core load and the sign-in load's early reads
     (load.prefetch) both need the CAN_* answers; asking once and sharing the answer keeps it one
     round trip (and the answers are cached for the session after that anyway). */
  var _capsRun = null;
  function _capsFor(farmId){
    if (_capsRun) return _capsRun;
    var p = _capsRun = Promise.resolve().then(function(){ return probeCaps(farmId); });
    p.then(function(){ if (_capsRun === p) _capsRun = null; }, function(){ if (_capsRun === p) _capsRun = null; });
    return p;
  }

  /* ---- -394: values this device kept before their column existed ----------------------
     Orchard spacing and Market price alerts lived only in this browser. The first load after
     the column is known to exist carries this device's value onto the server's copy where the
     server has none, once per farm on this device (a marker in localStorage), and the areas it
     touched are named in load.healed() so the sign-in load saves them straight after it has
     applied the server's data - the same path the doubling clean-up uses. */
  var _MIGRATED = Object.create(null);
  function _migKey(what, fid){ return 'ai_uk_mig394_' + what + '_' + fid; }
  function _migDone(what, fid){ try{ return !!(fid && localStorage.getItem(_migKey(what, fid))); }catch(e){ return false; } }
  function _migMark(what, fid, n){ try{ if(fid) localStorage.setItem(_migKey(what, fid), JSON.stringify({ n:n||0, at:new Date().toISOString() })); }catch(e){} }
  /* Spacing is row x tree in metres ("3.2 m × 1 m"). A block saved before -392 may hold the old
     single number (3.2m x 1m read as 3.21); it is carried as it was typed, never re-guessed. */
  function _spParse(s){
    var n = String(s == null ? '' : s).replace(/,/g, '.').match(/\d+(\.\d+)?/g);
    if(!n || n.length !== 2) return null;
    var r = parseFloat(n[0]), t = parseFloat(n[1]);
    return (r > 0 && t > 0) ? { row:r, tree:t } : null;
  }
  function _obSpacingText(b){
    if(!b) return null;
    var r = Number(b.spaceRow), t = Number(b.spaceTree);
    if(r > 0 && t > 0) return r + ' m × ' + t + ' m';
    if(b.space != null && String(b.space).trim() !== '') return String(b.space).trim();
    return null;
  }
  function _migSpacing(server, local, fid){
    if(!CAN_BLOCK_SPACING || !fid || _migDone('spacing', fid)) return 0;
    var byId = {}; (local || []).forEach(function(b){ if(b && b.id != null) byId[String(b.id)] = b; });
    var n = 0;
    (server || []).forEach(function(b){
      if(!b || (b.space != null && b.space !== '')) return;
      var t = _obSpacingText(byId[String(b.id)]); if(!t) return;
      b.space = t; var sp = _spParse(t); if(sp){ b.spaceRow = sp.row; b.spaceTree = sp.tree; }
      n++;
    });
    _migMark('spacing', fid, n); if(n) _MIGRATED['orchard_blocks.spacing'] = n;
    return n;
  }
  /* -412 (UK -412 item 3, the class): the orchard block's own planner fields. obToDb / obFromDb dropped every one of them, so a
     reload from the server or a second device lost them:
       planPickStart / planPickEnd  Planning's pick months (its slots inside the plan window, kept as they are)
       planPayWeeks                 "paid about N weeks after each pick" - the forecast's fruit and veg lines and Build my budget
       planCost / planMatureTons    the grower's own growing cost and mature tonnage
       altBearing / altPhase        biennial bearing (the % and this year's phase)
       juicePct                     the share that goes for juice
       channel / markets / sprays   who the block sells to (the export share), its markets (certificates) and the spray flag
     They ride in ONE jsonb, orchard_blocks.pay, behind its probe. With the column the server's copy is the truth, except that
     the FIRST load after it exists carries this device's fields onto blocks the server holds none of (once per farm on this
     device - a marker - and never over a value the server has: idempotent, no duplicates), and names the table in
     load.healed() so the sign-in load saves the orchard once. Without the column: as before, and the hydrate keeps this
     device's fields (ai-auth _obKeepLocal) instead of wiping them. */
  var _OB_PAY_KEYS = ['planPickStart','planPickEnd','planPayWeeks','planCost','planMatureTons','altBearing','altPhase','juicePct','channel','markets','sprays'];
  function _obPayCl(v){ return (v != null && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v; }
  function _obPayOut(b){ var o = {}; if(!b) return null;
    _OB_PAY_KEYS.forEach(function(k){ var v = b[k]; if(v === undefined || v === null || v === '') return; o[k] = _obPayCl(v); });
    return Object.keys(o).length ? o : null; }
  function _obPayIn(b, v){ if(typeof v === 'string'){ try{ v = JSON.parse(v); }catch(e){ return b; } }
    if(!v || typeof v !== 'object' || Array.isArray(v)) return b;
    _OB_PAY_KEYS.forEach(function(k){ if(v[k] !== undefined && v[k] !== null) b[k] = v[k]; }); return b; }
  function _migOrchPay(server, local, fid){
    if(!CAN_ORCH_PAY || !fid || _migDone('orchpay', fid)) return 0;
    var byId = {}; (local || []).forEach(function(b){ if(b && b.id != null) byId[String(b.id)] = b; });
    var n = 0;
    (server || []).forEach(function(b){ var l = b && byId[String(b.id)]; if(!l) return; var any = false;
      _OB_PAY_KEYS.forEach(function(k){ if(b[k] != null || l[k] == null || l[k] === '') return; b[k] = _obPayCl(l[k]); any = true; });
      if(any) n++; });
    _migMark('orchpay', fid, n); if(n) _MIGRATED['orchard_blocks.pay'] = n;
    return n;
  }
  /* A price alert: what, above or below, the price, a note, and the day it was set. */
  function _alertsClean(v){
    if(typeof v === 'string'){ try{ v = JSON.parse(v); }catch(e){ v = null; } }
    if(!Array.isArray(v)) return [];
    return v.filter(function(a){ return a && typeof a === 'object' && a.commodity; }).map(function(a){
      return { commodity:String(a.commodity), direction:(a.direction === 'below') ? 'below' : 'above', price:Number(a.price) || 0,
               notes:a.notes ? String(a.notes) : '', triggered:!!a.triggered, set:a.set ? String(a.set) : '' }; });
  }
  function _alertKey(a){ return a.commodity + '|' + a.direction + '|' + a.price; }
  /* The server's list plus any alert only this device had; null when there is nothing to add. */
  function _migAlerts(server, local, fid){
    if(!CAN_FARM_ALERTS || !fid || _migDone('alerts', fid)) return null;
    var have = {}; (server || []).forEach(function(a){ have[_alertKey(a)] = 1; });
    var add = _alertsClean(local).filter(function(a){ return !have[_alertKey(a)]; });
    _migMark('alerts', fid, add.length);
    if(!add.length) return null;
    _MIGRATED['farms.price_alerts'] = add.length;
    return (server || []).concat(add);
  }
  /* Red Tractor had been kept under the South African 'siza' key. It has its own key now
     ('redtractor'); both are read - the new one first - so the app works before and after
     tools/uk-redtractor-key.sql moves the rows, and every write uses the new key. */
  function _complyRtKey(comply, titles){
    if(!comply || !comply.siza) return comply;
    var t = String((titles && titles.siza) || '');
    if(t && !/red\s*tractor/i.test(t)) return comply;
    var old = comply.siza;
    if(!comply.redtractor) comply.redtractor = old;
    else ['docs', 'checks', 'readings'].forEach(function(f){
      if(!Array.isArray(old[f]) || !old[f].length) return;
      var cur = comply.redtractor[f] = Array.isArray(comply.redtractor[f]) ? comply.redtractor[f] : [];
      var seen = {}; cur.forEach(function(x){ seen[JSON.stringify(x)] = 1; });
      old[f].forEach(function(x){ if(!seen[JSON.stringify(x)]) cur.push(x); });
    });
    delete comply.siza;
    return comply;
  }

  /* ================== ROW MEMORY - two-device safety ===========================
     Ported from the SA build (Mobile Phase 0, -373), live with it since 11 Sep.
     What this device actually LOADED from the server, per table.

     The desktop saves a module by upserting its whole in-memory state and then
     deleting "everything for this farm that I am not currently holding". That is
     safe on one device and destructive on two: a row written after this tab
     loaded was never in this tab's hands, so the prune removes it and the farmer
     never learns it existed. It does not take a phone - a second browser tab, or
     the same farm open on the office machine, is enough.

     Three jobs:
       1. updated_at. A row we have NOT changed is written back carrying the edit
          time we hold, so guard_updated_at keeps the newer stored row instead of
          letting our stale copy overwrite it. A row we HAVE changed carries no
          updated_at at all, so the trigger stamps server now() and the farmer's
          own edit always lands. This device's clock is never written into the
          database - only a timestamp the server itself produced.
       2. Prune. A delete may only name rows THIS device loaded.
       3. It degrades safely: with CAN_UPDATED_AT false every helper below falls
          back to today's behaviour rather than erroring.
     =========================================================================== */
  var _SRV = Object.create(null);

  /* What identifies a row inside its own table. Anything not listed is keyed on
     local_id - the app's own id, and the conflict target for most upserts. */
  var _SRV_KEY = {
    transactions:             ['client_uid'],
    herd_classes:             ['herd_local_id','class_key'],
    livestock_benchmarks:     ['bench_key'],
    orchard_pricing:          ['block_local_id'],
    orchard_compliance_items: ['item_key'],
    crop_compliance_areas:    ['area_key'],
    payroll_entries:          ['period_label','worker_local_id'],
    budget_months:            ['period_year','period_month','side'],
    /* -399 (8A): a cell is a category x enterprise x month of one budget; a scenario is keyed on its local_id */
    budget_cells:             ['scenario_local_id','period_year','period_month','side','category','ent_code']
  };
  function _srvKey(table,row){
    if(!row || typeof row!=='object') return null;
    var f=_SRV_KEY[table]||['local_id'], out=[], i, v;
    for(i=0;i<f.length;i++){
      v=row[f[i]];
      if(v===undefined||v===null||v==='') return null;   // no identity - cannot be tracked
      out.push(String(v));
    }
    return out.join('\u0001');
  }

  /* Called from every load with rows exactly as the server returned them.
     Replaces the table's memory outright: a fresh load is fresh truth. */
  function _srvNote(table,rows){
    _capsFromRows(table, rows);   /* -487 */
    var t={ rows:Object.create(null), ids:[], maxUa:null, loaded:true, raw:(rows||[]).map(function(r){ return _rawRow(table,r); }) };   // loaded: a real load filled this (-448); raw: the set as loaded (-469, replaceAllRows)
    (rows||[]).forEach(function(r){
      if(!r || typeof r!=='object') return;
      var k=_srvKey(table,r); if(k!=null) t.rows[k]=_srvKeep(r);
      /* Newest edit time the server gave us, used as the prune boundary. One row
         without it and the boundary is abandoned: a NULL would slip past an
         lte() filter and survive every replace, quietly doubling up. */
      if(t.maxUa !== false){
        if(!r.updated_at) t.maxUa = false;
        else if(!t.maxUa || r.updated_at > t.maxUa) t.maxUa = r.updated_at;
      }
      /* The server primary key, kept even for rows with no identity of their own:
         the replace-all children are positional, and their id is the only handle
         a scoped delete has. */
      if(r.id!=null) t.ids.push(r.id);
    });
    /* -485: kept until hydrate says whether this load was laid over the screen (_settleLoad). The oldest one wins: a load read early
       and then read again must not leave the first reading behind as "what the screen came from". */
    if(_AREA_OF[table] && !_SRV_PREV[table] && _SRV[table] && _SRV[table].loaded) _SRV_PREV[table]=_SRV[table];
    _SRV[table]=t; delete _PRIME[table];
    /* Every id is noted above, so the next save deletes all of them; what the app
       works with from here is the set with the repeats taken out. */
    if(_REPLACE_ALL[table] && Array.isArray(rows)){ var _n0=rows.length; _collapseRepeats(rows); if(rows.length<_n0) _HEALED[table]=_n0-rows.length; }
    return rows;
  }
  /* Tables saved by replaceAllRows (insert the new set, then delete the old ids). Until
     -368 a save that ran before its table had loaded - the start-up catch-up does exactly
     that - inserted a full copy on top of the server's, and the farm reloaded with
     everything twice. Found on the SA test farm (SA -448): 64 copies of every plan line and
     85,328 of one orchard document. The UK code is the same port. */
  var _HEALED=Object.create(null);   // table -> copies dropped on load, for the one clean-up save
  var _REPLACE_ALL={ plan_crops:1, plan_events:1, crop_compliance_docs:1, crop_compliance_log_photos:1,
    crop_compliance_logs:1, crop_compliance_readings:1, orchard_block_docs:1, orchard_compliance_checks:1,
    orchard_compliance_docs:1, orchard_compliance_readings:1, orchard_pricing_others:1, pay_run_applied:1,
    worker_docs:1, worker_leave_log:1, worker_ledger:1 };
  /* A row's content, without the server's bookkeeping or its position; numeric strings
     compared as numbers. cols limits it to the columns one side actually sends. */
  function _rowKey(r, cols){ var o={}; (cols || Object.keys(r)).slice().sort().forEach(function(k){ if(_SRV_SKIP[k] || k==='sort_idx') return; var v=r[k]; if(v===undefined) v=null; o[k]=(typeof v==='string' && /^-?\d+(\.\d+)?$/.test(v)) ? Number(v) : v; }); return JSON.stringify(_canon(o)); }
  /* Takes out WHOLE-SET repeats, in place. Rows identical apart from id / timestamps /
     position are grouped; each group keeps its size divided by the highest common factor
     of all the group sizes. A set copied 64 times goes back to one copy, and a farmer's
     two genuinely identical entries survive (in an uncopied set the factor is 1 and
     nothing is touched; in a copied one they come back as two). */
  function _collapseRepeats(rows){
    if(!rows || rows.length<2) return rows;
    var n=Object.create(null), keys=rows.map(function(r){ return _rowKey(r); });
    keys.forEach(function(k){ n[k]=(n[k]||0)+1; });
    var g=0; Object.keys(n).forEach(function(k){ var a=g, b=n[k]; while(b){ var t=a%b; a=b; b=t; } g=a; });
    if(g<2) return rows;
    var seen=Object.create(null), out=[];
    rows.forEach(function(r,i){ var k=keys[i]; seen[k]=(seen[k]||0)+1; if(seen[k]<=n[k]/g) out.push(r); });
    try{ console.warn('AgriInsights: '+rows.length+' rows loaded were the same '+out.length+' repeated '+g+' times - using one copy; the next save clears the rest.'); }catch(e){}
    rows.length=0; Array.prototype.push.apply(rows,out);
    return rows;
  }
  /* Sign-out, or a switch to another farm. Another farm's rows are not ours. */
  function _srvForget(){ _PRIME=Object.create(null); _SRV=Object.create(null); _SRV_ONE=Object.create(null); _SRV_PREV=Object.create(null); _ONE_PREV=Object.create(null); _ccrPrev=null; _lsFolded=Object.create(null); _lsFoldPrev=null; }
  /* -454 (UK-012, owner sign-off 28 Nov, option a): WRITE ONLY WHAT THE FARMER CHANGED. A table with one row per farm (no
     local_id, so _SRV cannot key it) is remembered as loaded here; its saver skips the upsert when the row it would send is
     the one the server already holds, or is untouched defaults the server never had. Live -450: opening Crops wrote 9 area
     rows and a settings row nobody chose, and saving a herd re-sent worker_settings and the 11 orchard items. */
  var _SRV_ONE=Object.create(null);
  function _srvOneNote(table, rows){ if(!_ONE_PREV[table] && _SRV_ONE[table]) _ONE_PREV[table]=_SRV_ONE[table]; _SRV_ONE[table]={ loaded:true, row:(rows&&rows.length)?rows[0]:null }; }
  function _srvOneSkip(table, row, defaultsRow){
    var m=_SRV_ONE[table]; if(!m || !m.loaded) return false;            /* never loaded here: write as before */
    if(m.row) return _srvSame(m.row, row);                                /* the same as the server's row */
    if(!defaultsRow) return false;                                        /* none on the server, and nothing chosen yet: */
    for(var k in row){ if(k==='farm_id' || _SRV_SKIP[k]) continue; var v=row[k];
      if(!(v===null || v===undefined || v==='' || v===false || v===0)) return false; }   /* every field still blank, off or 0 */
    return true;
  }
  function _srvOneWrote(table, row){ _SRV_ONE[table]={ loaded:true, row:row }; }

  /* ══ -484 DELETED-STAYS-DELETED-BEGIN ══════════════════════════════════════════════════════════════════════════════
     A record deleted on one device came back when another device had the app open: every save sent the WHOLE set of herds, moves,
     fields, sprays and the rest, so a tab that had not heard about the deletion wrote the record again. The same whole-set save stamped
     untouched herds as edited now, and a birth or sale recorded on the phone since then was read as already counted.
     So: a save sends only the rows changed on THIS device since it loaded or last sent them. */
  var _PRIME=Object.create(null);   // table -> {key: server row} read just before a catch-up save; never entitles a delete
  var _SRV_PREV=Object.create(null), _ONE_PREV=Object.create(null), _ccrPrev=null;   // the memory from before a load, until it is known whether that load reached the screen
  /* Every table each area loads. A load that is read but NOT laid (the area still has something unsent) must not become what this device
     is compared with: the screen shows the older copy, so every row another device changed or deleted would look like an edit made here,
     and in the tables saved whole, every row it added would look like one removed here. */
  var _AREA_T={ livestock:['livestock_fields','herds','herd_classes','livestock_benchmarks','livestock_moves','livestock_treatments','animals','livestock_health','livestock_breedings','livestock_med_buys','livestock_med_disposals','livestock_vet_visits','livestock_vet_reviews','livestock_weights','livestock_births','livestock_sold','livestock_sheets','livestock_tags'],
    crops:['crop_lands','crop_events','crop_inputs','crop_compliance_areas','crop_compliance_settings','crop_compliance_logs','crop_compliance_docs','crop_compliance_readings','crop_compliance_log_photos'],
    orchard:['orchard_blocks','orchard_block_docs','orchard_pricing','orchard_pricing_others','orchard_sprays','orchard_harvest','orchard_compliance_items','orchard_compliance_docs','orchard_compliance_checks','orchard_compliance_readings'],
    plan:['plan_crops','plan_events'], workers:['workers','worker_settings','worker_ledger','worker_leave_log','worker_docs','payroll_entries','pay_runs','pay_run_applied'], rules:['category_rules'] };
  var _AREA_OF=Object.create(null); Object.keys(_AREA_T).forEach(function(a){ _AREA_T[a].forEach(function(t){ _AREA_OF[t]=a; }); });
  /* Hydrate has laid its loads: an area with something unsent kept its own copy, so its earlier memory goes back. */
  function _settleLoad(){ Object.keys(_AREA_T).forEach(function(a){ var kept=sync.isUnsent(a);
      _AREA_T[a].forEach(function(t){ if(kept){ if(_SRV_PREV[t]) _SRV[t]=_SRV_PREV[t]; if(_ONE_PREV[t]) _SRV_ONE[t]=_ONE_PREV[t]; } delete _SRV_PREV[t]; delete _ONE_PREV[t]; });
      if(a==='crops'){ if(kept && _ccrPrev) _ccr=_ccrPrev; _ccrPrev=null; }
      if(a==='livestock'){ if(kept && _lsFoldPrev) _lsFolded=_lsFoldPrev; _lsFoldPrev=null; } }); }
  /* A background look (aiRepullShared) and the documents only ADD rows this tab has never seen; it keeps its own copy of the rest, so the
     rest of the memory stays as it was too. */
  function _srvSeenNew(table, rows){ if(_SRV[table]) _srvWrote(table, rows); else _srvNote(table, rows); }
  var _DT=/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/;
  function _dtMs(v){ v=String(v).replace(' ','T').replace(/(\.\d{3})\d+/,'$1'); return Date.parse(/(Z|[+-]\d\d(:?\d\d)?)$/.test(v) ? v.replace(/([+-]\d\d)$/,'$1:00') : v+'Z'); }
  function _canon(v){ if(Array.isArray(v)) return v.map(_canon); if(!v || typeof v!=='object') return v;
    var o={}; Object.keys(v).sort().forEach(function(k){ if(v[k]!==undefined) o[k]=_canon(v[k]); }); return o; }
  /* The memory's own copy. The app is handed the same nested objects (a herd's ages, an animal's calvings) and edits them in place,
     which would change the memory with them and hide the edit. */
  function _srvKeep(r){ if(!r || typeof r!=='object') return r; var c=null;
    for(var k in r){ if(r[k] && typeof r[k]==='object'){ if(!c) c=Object.assign({}, r); try{ c[k]=JSON.parse(JSON.stringify(r[k])); }catch(e){} } }
    return c || r; }
  /* A server row as this app would send it back untouched (empty becomes 0, and so on). */
  var _RT={
    livestock_fields:function(r,f){ return campToDb(campFromDb(r),f); }, herds:function(r,f){ return herdToDb(herdFromDb(r),f); },
    herd_classes:function(r,f){ return { farm_id:f, herd_local_id:String(r.herd_local_id), class_key:r.class_key, count:Number(r.count)||0, class_value:Number(r.class_value)||0 }; },
    livestock_moves:function(r,f){ return moveToDb(moveFromDb(r),f); }, livestock_treatments:function(r,f){ return treatToDb(treatFromDb(r),f); },
    animals:function(r,f){ return animalToDb(animalFromDb(r),f); }, livestock_breedings:function(r,f){ return breedingToDb(breedingFromDb(r),f); },
    livestock_med_buys:function(r,f){ return medBuyToDbP(medBuyFromDb(r),f); }, livestock_med_disposals:function(r,f){ return medDispToDbP(medDispFromDb(r),f); },
    livestock_vet_visits:function(r,f){ return vetVisitToDb(vetVisitFromDb(r),f); }, livestock_vet_reviews:function(r,f){ return vetReviewToDb(vetReviewFromDb(r),f); },
    livestock_weights:function(r,f){ return lsWeightToDb(lsWeightFromDb(r),f); }, livestock_births:function(r,f){ return lsBirthToDb(lsBirthFromDb(r),f); },
    livestock_tags:function(r,f){ return lsTagToDb(lsTagFromDb(r),f); },
    livestock_sold:function(r,f){ return lsSoldToDb(lsSoldFromDb(r),f); }, livestock_sheets:function(r,f){ return lsSheetToDb(lsSheetFromDb(r),f); },
    crop_lands:function(r,f){ return landToDb(landFromDb(r),f); }, crop_events:function(r,f){ return cevToDb(cevFromDb(r),f); }, crop_inputs:function(r,f){ return cinToDb(cinFromDb(r),f); },
    orchard_blocks:function(r,f){ return obToDb(obFromDb(r),f); }, orchard_pricing:function(r,f){ return opToDb(r.block_local_id,opFromDb(r,[]),f); },
    orchard_sprays:function(r,f){ var x=osFromDb(r); return osToDb(x,x.cropcat||null,f); }, orchard_harvest:function(r,f){ return ohToDb(ohFromDb(r),f); },
    fuel_issues:function(r,f){ return fuelToDb(fuelFromDb(r),f); }, farm_documents:function(r,f){ return docToDb(docFromDb(r),f); },
    category_rules:function(r,f){ return ruleToDb(ruleFromDb(r),f,r.sort_idx); },
    plan_crops:function(r,f){ return planCropToDb(planCropFromDb(r),f,r.sort_idx); }, plan_events:function(r,f){ return planEvtToDb(planEvtFromDb(r),f,r.sort_idx); }
  };
  /* A loaded row of a replace-all table, in the form this app would write it (its id kept), so an untouched plan is not rewritten. */
  function _rawRow(table, r){ r=_srvKeep(r); if(!_REPLACE_ALL[table] || !_RT[table]) return r; try{ return Object.assign({}, r, _RT[table](r, r.farm_id)); }catch(e){ return r; } }
  function _srvUntouched(table, held, row){ if(_srvSame(held,row)) return true;
    try{ return !!_RT[table] && _srvSame(_RT[table](held,row.farm_id), row); }catch(e){ return false; } }
  /* The rows this device has changed or added. Two rows sharing a key go up as before, so the server refuses them out loud. */
  function _srvChanged(table, rows){
    var t=_SRV[table], p=_PRIME[table]; if(!t && !p) return rows;
    var seen=Object.create(null);
    for(var i=0;i<rows.length;i++){ var k0=_srvKey(table,rows[i]); if(k0==null) continue; if(seen[k0]) return rows; seen[k0]=1; }
    return rows.filter(function(r){ var k=_srvKey(table,r); if(k==null) return true;
      if(t && t.echo && t.echo[k]) return !(_srvSame(t.echo[k],r) || (t.rows[k] && _srvSame(t.rows[k],r)));   /* sent this session: against what was last sent */
      var held=(t && t.rows[k]) || (p && p[k]); return !(held && _srvUntouched(table,held,r)); });
  }
  function _srvEcho(table, rows){ _srvWrote(table, rows); if(!CAN_UPDATED_AT) _srvSent(table, rows);
    var t=_SRV[table]; t.echo=t.echo||Object.create(null); rows.forEach(function(r){ var k=_srvKey(table,r); if(k!=null) t.echo[k]=_srvKeep(r); }); }
  async function _sendRows(table, rows, conflict){ if(!rows.length) return;
    const e=(await client().from(table).upsert(rows,{onConflict:conflict||'farm_id,local_id'})).error; if(e) throw e; _srvEcho(table, rows); }
  async function _sendChanged(table, rows, conflict){ return _sendRows(table, _srvChanged(table, rows), conflict); }

  /* The two cases a changed-rows save cannot settle on its own: the LAST record of its kind (the server's list is then empty, and an
     empty list never wipes a device - it can also mean a failed read), and a device with unsent changes from an earlier visit, which
     sends before it loads. Both ask the server which records somebody deleted (uk_deleted_rows, written by the database itself on every
     delete: tools/uk-484-deleted-rows.sql). No table, or no answer: nothing is dropped. */
  var _DEL={ livestock:['ST_LS',{ herds:'herd', livestock_fields:'fields', animals:'animals', livestock_moves:'moves' }],
    crops:['ST_CROP',{ crop_lands:'lands', crop_events:'events' }], orchard:['ST_FRUIT',{ orchard_blocks:'blocks' }], workers:['ST_WORK',{ workers:'workers' }] };
  var _DEL_TO={ herds:function(x,f){ return herdToDb(x,f); }, livestock_fields:function(x,f){ return campToDb(x,f); }, animals:function(x,f){ return animalToDb(x,f); },
    livestock_moves:function(x,f){ return moveToDb(x,f); }, crop_lands:function(x,f){ return landToDb(x,f); }, crop_events:function(x,f){ return cevToDb(x,f); }, orchard_blocks:function(x,f){ return obToDb(x,f); } };
  async function _delMarks(fid){ try{ const r=await selectAll(function(){ return client().from('uk_deleted_rows').select('table_name,local_id,was').eq('farm_id',fid).order('id'); });
      if(r.error) return null; var m=Object.create(null); (r.data||[]).forEach(function(x){ m[x.table_name+'|'+x.local_id]=x; }); return m; }catch(e){ return null; } }
  /* unsent: this device may hold an edit nobody has seen, so only a record exactly as it was when deleted is dropped. */
  function _delDrop(area, marks, fid, unsent){ var D=_DEL[area], st=D && global[D[0]], n=0; if(!st || !marks) return 0;
    Object.keys(D[1]).forEach(function(tb){ var p=D[1][tb]; if(!Array.isArray(st[p])) return;
      var keep=st[p].filter(function(x){ var m=x && x.id!=null && marks[tb+'|'+String(x.id)]; if(!m) return true; if(!unsent) return false;
        try{ return !(m.was && _DEL_TO[tb] && _srvUntouched(tb, m.was, _DEL_TO[tb](x,fid))); }catch(e){ return true; } });
      if(keep.length!==st[p].length){
        /* -485: a dropped field takes its linked planning line with it, or the crop stays in this device's forecast. Not while the plan
           holds an edit nobody has seen. */
        if(tb==='crop_lands' && global.ST_PLAN && Array.isArray(global.ST_PLAN.crops) && !sync.isUnsent('plan')){
          var off=Object.create(null); st[p].forEach(function(x){ if(keep.indexOf(x)<0 && x.planId) off[x.planId]=1; });
          global.ST_PLAN.crops=global.ST_PLAN.crops.filter(function(c){ return !(c && c.linkId && off[c.linkId]); }); }
        n+=st[p].length-keep.length; st[p]=keep; } });
    return n; }
  /* Just before a load is laid over the screen: got = {livestock, crops, orchard, workers} as the server returned them. */
  async function _settleDeleted(got){
    var fid=farm.active(), L=function(a){ return !!(a && a.length); }; if(!fid || !got) return 0;
    var empty={ livestock:got.livestock && !L(got.livestock.herds) && !L(got.livestock.fields) && !L(got.livestock.animals), crops:got.crops && !L(got.crops.lands) && !L(got.crops.events) && !L(got.crops.inputs),
      orchard:got.orchard && !L(got.orchard.blocks), workers:got.workers && !L(got.workers.workers) };
    var ask=Object.keys(empty).filter(function(a){ var st=global[_DEL[a][0]]; return empty[a] && !sync.isUnsent(a) && st && Object.keys(_DEL[a][1]).some(function(t){ return L(st[_DEL[a][1][t]]); }); });
    if(!ask.length) return 0;
    var marks=await _delMarks(fid), n=0; if(marks) ask.forEach(function(a){ n+=_delDrop(a, marks, fid, false); }); return n;
  }
  /* A catch-up save runs before anything has loaded: read what the server holds first, so untouched records are not sent. */
  var _PRIME_T={ livestock:['livestock_fields','herds','herd_classes','livestock_moves','livestock_treatments','animals','livestock_breedings','livestock_med_buys','livestock_med_disposals','livestock_vet_visits','livestock_vet_reviews','livestock_weights','livestock_births','livestock_sold','livestock_sheets','livestock_tags'],
    crops:['crop_lands','crop_events','crop_inputs'], orchard:['orchard_blocks','orchard_pricing','orchard_sprays','orchard_harvest'], fuel:['fuel_issues'], documents:['farm_documents'], rules:['category_rules'] };
  async function _catchPrime(area){
    var fid=farm.active(); if(!fid) return;
    try{
      var T=(_PRIME_T[area]||[]).filter(function(t){ return !(_SRV[t] && _SRV[t].loaded); });
      var got=await Promise.all([ _DEL[area] ? _delMarks(fid) : null ].concat(T.map(function(t){ return selectAll(function(){ return client().from(t).select('*').eq('farm_id',fid); }).catch(function(){ return null; }); })));
      T.forEach(function(t,i){ var r=got[i+1]; if(!r || r.error || !r.data) return; var m=_PRIME[t]=Object.create(null); r.data.forEach(function(x){ var k=_srvKey(t,x); if(k!=null) m[k]=x; }); });
      if(got[0]) _delDrop(area, got[0], fid, true);
    }catch(e){ try{ console.warn('catch-up check skipped', e); }catch(_){} }
  }
  /* ══ -484 DELETED-STAYS-DELETED-END ══ */

  /* Server bookkeeping, not content - never part of the changed/unchanged test. */
  var _SRV_SKIP={ updated_at:1, created_at:1, id:1 };
  function _srvSame(prev,row){
    if(!prev) return false;
    for(var k in row){
      if(!Object.prototype.hasOwnProperty.call(row,k) || _SRV_SKIP[k]) continue;
      var a=row[k], b=prev[k];
      if(a===b) continue;
      /* Empty is empty. Every *ToDb in this file writes `x || null`, so a column the
         server holds as '' and a row rebuilding it as null are the same fact.
         Deliberately NOT extended to false or 0, where absent and false differ. */
      var aE=(a===null||a===undefined||a===''), bE=(b===null||b===undefined||b==='');
      if(aE && bE) continue;
      if(aE !== bE) return false;
      if(typeof a==='object' || typeof b==='object'){
        try{ if(JSON.stringify(_canon(a))===JSON.stringify(_canon(b))) continue; }catch(e){}   /* -484: Postgres hands jsonb back with its keys in another order */
        return false;
      }
      /* Postgres hands numerics back as numbers or strings depending on the column
         type. Being wrong in this direction is safe: a row wrongly called changed
         is simply written the way it is written today. */
      if(String(a)===String(b)) continue;
      if(typeof a==='string' && typeof b==='string' && _DT.test(a) && _DT.test(b)){ if(_dtMs(a)===_dtMs(b)) continue; return false; }   /* -484: the same moment, written two ways */
      var na=Number(a), nb=Number(b);
      if(typeof a!=='boolean' && typeof b!=='boolean' &&
         a!=='' && b!=='' && !isNaN(na) && !isNaN(nb) && na===nb) continue;
      return false;
    }
    return true;
  }

  /* Carry the held edit time on a row we have not touched; say nothing about a row
     we have. Upserts only - a plain .insert() has no stored row to be stale
     against, and a .update() patch that omits updated_at already leaves the
     trigger to stamp server now(). */
  function _srvStamp(table,row){
    if(!CAN_UPDATED_AT || !row || typeof row!=='object') return row;
    if(Object.prototype.hasOwnProperty.call(row,'updated_at')) return row;   // caller decided
    var t=_SRV[table], k=_srvKey(table,row);
    var prev=(t && k!=null) ? t.rows[k] : null;
    if(prev && prev.updated_at && _srvSame(prev,row)) row.updated_at=prev.updated_at;
    return row;
  }
  function _srvPrep(table,vals){
    if(!CAN_UPDATED_AT) return vals;
    try{
      if(Array.isArray(vals)){ for(var i=0;i<vals.length;i++) _srvStamp(table,vals[i]); }
      else _srvStamp(table,vals);
    }catch(e){}
    return vals;
  }

  /* ---- what the server actually kept (-334) --------------------------------------
     _srvStamp above can only be as honest as the memory it reads. These three keep
     that memory equal to the server's own copy instead of to a snapshot taken when
     the table loaded. */
  var _srvKept = [];

  /* Ask for the rows back, then hand them to the memory. In this library a later
     .select() from the caller REPLACES this one, so a caller that wants its own
     columns still gets them, and one that only reads .error is unaffected. Every
     table either app writes was read as the signed-in farmer before this shipped
     (38 on SA, 35 on UK), so asking cannot turn a working save into a refusal. */
  function _srvWatch(table, verb, sent, b){
    if(!CAN_UPDATED_AT || !b || typeof b.then !== 'function') return b;
    try{
      if(typeof b.select === 'function') b.select();
      var _then = b.then;
      b.then = function(ok, no){
        return _then.call(b, function(r){
          try{ _srvSettled(table, verb, sent, r); }catch(e){}
          return ok ? ok(r) : r;
        }, no);
      };
    }catch(e){}
    return b;
  }

  /* A row the server hands back IS the server's copy, so it replaces whatever the
     memory held - never merged into it: a half-answer that kept old values for the
     columns it did not carry would be a memory that lies in the one direction that
     costs an edit. Replacing at worst forgets, and a forgotten row is simply written
     without an edit time, which always lands. */
  function _srvSettled(table, verb, sent, res){
    if(!res || res.error) return;
    var rows = res.data; if(!rows) return;
    if(!Array.isArray(rows)) rows = [rows];
    if(!rows.length) return;
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    var byKey = Object.create(null);
    rows.forEach(function(r){
      var k = _srvKey(table, r);
      if(k == null) return;
      byKey[k] = r; t.rows[k] = r;
    });
    if(verb !== 'upsert') return;
    /* What went up against what came back. They differ only when guard_updated_at
       kept the stored row - which now means one thing: this device sent values it
       had not changed and another device has edited that row since. Keeping theirs
       is right; saying nothing about it is how this went unseen for a month. */
    (Array.isArray(sent) ? sent : [sent]).forEach(function(row){
      if(!row || typeof row !== 'object') return;
      if(!Object.prototype.hasOwnProperty.call(row, 'updated_at')) return;
      var k = _srvKey(table, row); if(k == null) return;
      var got = byKey[k]; if(!got || _srvSame(got, row)) return;
      _srvKept.push({ table:table, key:k, at:Date.now() });
      if(_srvKept.length > 50) _srvKept.shift();
      try{ console.warn('AgriInsights: ' + table + ' - the server kept its own copy of a row this '
        + 'device sent unchanged. Another device has edited it since; taking the server version.'); }catch(e){}
    });
  }

  /* The identities of rows this device loaded from `table` that the farmer has
     since removed - the only rows a prune is entitled to delete.
       keep   : {identity: 1} the caller still holds
       field  : the column carrying the identity
       filter : optional, to scope to one parent (a herd's classes, say)
     Returns null when the table was never loaded: the caller must then prune
     nothing rather than guess. */
  function _srvGone(table,keep,field,filter){
    var t=_SRV[table];
    if(!t) return null;
    var out=[];
    Object.keys(t.rows).forEach(function(k){
      var r=t.rows[k];
      if(filter && !filter(r)) return;
      var v=r[field];
      if(v===undefined||v===null||v==='') return;
      v=String(v);
      if(!keep[v] && out.indexOf(v)<0) out.push(v);
    });
    return out;
  }
  /* Server primary keys this device loaded - the scope for a replace-all child
     table, whose rows are positional and have no identity of their own. */
  function _srvIds(table){ var t=_SRV[table]; return t ? t.ids.slice() : null; }
  /* -399 (8A): the keyed prune. The server ids of rows THIS device loaded (or wrote) from `table` whose identity
     (_SRV_KEY) is no longer in keepKeys - a cell the farmer cleared. _srvGone takes one field; a cell is identified by
     six. Returns null when the table was never loaded here: prune nothing rather than guess. */
  function _srvGoneIds(table, keepKeys, filter){
    var t=_SRV[table]; if(!t) return null; var out=[];
    Object.keys(t.rows).forEach(function(k){ var r=t.rows[k]; if(!r || r.id==null) return; if(filter && !filter(r)) return; if(!keepKeys[k]) out.push(r.id); });
    return out;
  }
  /* Rows THIS device wrote belong in its row memory too. The memory was only ever filled
     by a load, so a row added and then removed in the same session was never in it: the
     prune skipped it, the server kept it, and it came back on the next load - proven on
     both live test accounts with a filing rule (14 Sep 2026). Only rows the memory does
     not already hold are added: a loaded row keeps the server's copy, whose updated_at
     is what stops an unchanged row reading as freshly edited on the next save. Rows
     another device wrote are still never in here, so they are still never pruned. */
  function _srvWrote(table, rows){
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    (rows||[]).forEach(function(r){ var k = _srvKey(table, r); if(k != null && !(k in t.rows)) t.rows[k] = _srvKeep(r); });
  }
  /* -469 (XC-06): after an upsert, the rows sent ARE the server's now (_srvWrote keeps the first copy it saw). */
  function _srvSent(table, rows){
    var t = _SRV[table];
    if(!t){ t = _SRV[table] = { rows:Object.create(null), ids:[], maxUa:false }; }
    (rows||[]).forEach(function(r){ var k = _srvKey(table, r); if(k != null) t.rows[k] = _srvKeep(r); });
  }
  /* And a row the prune has deleted leaves the memory, so the next save does not try again. */
  function _srvForgetRows(table, field, values, filter){
    var t = _SRV[table]; if(!t || !values || !values.length) return;
    var gone = Object.create(null); values.forEach(function(v){ gone[String(v)] = 1; });
    Object.keys(t.rows).forEach(function(k){ var r = t.rows[k];
      if(filter && !filter(r)) return;
      if(gone[String(r[field])]){ delete t.rows[k]; if(t.echo) delete t.echo[k]; if(_PRIME[table]) delete _PRIME[table][k]; } });
  }
  /* After a replace-all save, the rows this device holds are the ones it just
     wrote. Without this the SECOND save of a session would still be pointing at
     the ids it loaded - already deleted by the first save - so the first save's
     rows would survive the prune and the second save would insert alongside
     them, doubling the table. */
  function _srvSetIds(table, ids){
    var t=_SRV[table];
    if(!t){ t=_SRV[table]={ rows:Object.create(null), ids:[], maxUa:false }; }
    t.ids=(ids||[]).slice();
  }

  /* The scoped form of "delete everything for this farm, then insert my copy".
     The only honest scope is time: delete what was already there when this device
     loaded, and leave anything written since alone. The boundary is the newest
     edit time the SERVER gave us, never this device's clock.

     Two deliberate fallbacks, both preferring a visible duplicate to a silent
     deletion:
       - table never loaded here: prune nothing, warn once.
       - no updated_at column (the migration not run): keep today's whole-table
         replace, because there is no way to tell new rows from old ones. */
  var _pruneWarned = Object.create(null);
  async function _pruneAll(table, fid){
    var t = _SRV[table];
    if(!t){
      if(!_pruneWarned[table]){
        _pruneWarned[table] = 1;
        console.warn('AgriInsights: ' + table + ' was never loaded on this device - '
          + 'leaving its rows alone rather than replacing what it cannot see.');
      }
      return null;
    }
    if(!t.ids.length) return null;                       // nothing was there to replace
    if(CAN_UPDATED_AT && t.maxUa){
      return (await client().from(table).delete().eq('farm_id', fid).lte('updated_at', t.maxUa)).error || null;
    }
    return (await client().from(table).delete().eq('farm_id', fid)).error || null;
  }
  function dbToApp(r) {
    return {
      id:       r.id,
      date:     r.txn_date,
      amt:      Number(r.amount),
      cat:      catToCode(r.category_id),
      type:     r.type,
      desc:     r.description || '',
      method:   r.payment_method || '',
      ref:      r.reference || '',
      note:     r.note || '',
      accountId: r.account_id || null,
      recur:    r.recurring_id || null,
      batch:    r.import_batch_id || null,
      qty:      (r.quantity != null) ? Number(r.quantity) : undefined,
      unit:     r.unit || undefined,
      ent:      r.enterprise || undefined,
      source:   r.source || undefined,
      cuid:     r.client_uid || undefined,
      party:    r.counterparty || undefined,
      /* Comes back as a path, not an image. The viewer swaps it for a short-lived
         signed URL on demand, the same way asset and worker documents work. */
      receipt:  r.receipt_path ? { url:r.receipt_path, name:r.receipt_name || 'receipt',
                                   kind:r.receipt_kind || 'image' } : undefined,
      /* When the row reached the farm account. Rows that arrived together came from the
         same import, which is how imports made before we recorded them are grouped. */
      _added:   r.created_at || undefined,
      /* Only set when true: _txNeedsLook treats any truthy value as "settled", and an
         explicit false would be indistinguishable from "never asked". */
      _catOk:   (r.cat_confirmed === true) ? true : undefined,
      /* The asset this payment bought, as the server's uuid. Deliberately NOT converted
         to a local ST_ASSETS id here: assets may not be loaded yet when transactions
         arrive, and the loans code already shows what happens then — loanFromDb sets
         _assetUuid with a comment saying it is "resolved to a local id after assets
         load", and nothing anywhere does that, so a loan's asset link is lost on every
         cloud round-trip. txLinkedAsset() resolves at the point of use instead, which
         cannot race the load order. */
      _assetUuid: r.asset_id || undefined,
      /* Only when true, matching _catOk: an explicit false is indistinguishable from
         never-asked, and would permanently suppress a question nobody answered. */
      _dedOk:     (r.ded_confirmed === true) ? true : undefined
    };
  }

  // ---- import batches -------------------------------------------------------
  /* The panel's record of "where did these rows come from". Ids are generated client-side
     as UUIDs so an import works offline and re-syncs without creating duplicates. */
  const importBatch = {
    async list(farmId) {
      const fid = farmId || farm.active(); if (!fid) return [];
      const { data, error } = await selectAll(() => client()
        .from('import_batches').select('*').eq('farm_id', fid)
        .order('imported_at', { ascending: false }));
      if (error) throw error;
      return (data || []).filter(b => b.status !== 'undone').map(b => ({
        id:     b.id,
        source: b.source || 'Import',
        rows:   (b.txn_count != null) ? Number(b.txn_count) : 0,
        when:   b.imported_at || null,
        kind:  (b.meta && b.meta.kind)  || 'file',
        span:  (b.meta && b.meta.span)  || '',
        note:  (b.meta && b.meta.note)  || ''
      }));
    },
    /* The id is minted on this device and is the row's key, so an upsert makes a
       retry write the same batch rather than fail on the key (-411). */
    async create(batch, farmId) {
      const fid = farmId || farm.active(); if (!fid || !batch) return null;
      const { data, error } = await client().from('import_batches').upsert({
        id:          batch.id,
        farm_id:     fid,
        source:      batch.source || 'Import',
        txn_count:   batch.rows || 0,
        status:      'active',
        imported_at: batch.when || new Date().toISOString(),
        meta:        { kind: batch.kind || 'file', span: batch.span || '', note: batch.note || '' }
      }, { onConflict: 'id' }).select().single();
      if (error) throw error;
      return data;
    },
    async remove(id) {
      if (!id) return;
      /* Mark rather than delete: the transactions carry this id as a foreign key, and a
         hard delete would either fail or orphan them depending on the constraint. */
      const { error } = await client().from('import_batches')
        .update({ status: 'undone' }).eq('id', id);
      if (error) throw error;
    }
  };

  // ---- 6. LOAD FINANCE CORE ------------------------------------------------
  /* PostgREST caps every select at `max-rows` (1000 on Supabase) — a farm with more rows
     than that silently loaded only the first 1000, understating every total, report and tax
     figure with no warning. selectAll() pages through with .range() until a short page comes
     back. buildQuery must return a FRESH builder each call (a builder can't be re-awaited).
     Returns the same {data, error} shape as a normal select, so call sites barely change. */
  /* Paged read. Two failure modes this guards against, both of which lose data
     SILENTLY - a short page is indistinguishable from "that is all of them":

     1. THE SERVER'S OWN CAP MAY BE SMALLER THAN OUR PAGE SIZE. PostgREST enforces a
        max-rows setting; if that is 500 while we ask for 1000, the old code saw
        500 < 1000, concluded it had reached the end, and returned a third of a large
        farm's transactions as though complete. Advancing by the number of rows we
        ACTUALLY received, and stopping only on an empty page, is correct whatever the
        server's cap turns out to be. It costs one extra round-trip at the end; that is
        the right trade against losing rows without anyone noticing. (-400: superseded
        by the exact total below; the empty-page rule is kept only where no total comes.)

     2. A QUERY THAT NEVER EMPTIES. If range is ignored by a proxy, every page comes
        back full and the loop never ends - it would hang the sign-in and grow memory
        until the tab dies. MAX_ROWS stops it and says so out loud, because a truncated
        read that announces itself can be investigated; one that does not, cannot. */
  /* -400 (B9, D1): ONE rule whatever the project's "Max rows" setting is. The first page asks for
     the exact total (Prefer: count=exact, answered in Content-Range) and the read stops when it
     has that many rows. A short page alone never ends it: if Max rows were below the page size,
     every page would be short and stopping there would lose rows without a word. The first page
     also shows how many rows the server will hand out at a time, so the rest are asked for
     together, in steps of exactly that size (a gap between two steps is impossible). If any
     step comes back short (rows removed while reading), the rest is read one page at a time
     from that point. If the server gives no total (an older proxy, a stand-in), the old rule
     stands: page on until an EMPTY page. Before this, every list read cost at least two round
     trips (the second only to see an empty page), about half of the sign-in waterfall. */
  const SELECT_ALL_MAX_ROWS = 200000;
  function _wantCount(q){
    try{
      const h = q && q.headers;
      if (h && typeof h.get === 'function' && typeof h.append === 'function') { if (!/count=/.test(h.get('Prefer') || '')) h.append('Prefer', 'count=exact'); }
      else if (h && typeof h === 'object') { if (!/count=/.test(h.Prefer || '')) h.Prefer = (h.Prefer ? h.Prefer + ',' : '') + 'count=exact'; }
    }catch(e){}
    return q;
  }
  async function _selectAllPaged(buildQuery, pageSize, out, from) {
    for (;;) {
      const r = await buildQuery().range(from, from + pageSize - 1);
      if (r.error) return { data: null, error: r.error };
      const rows = r.data || [];
      out = out.concat(rows);
      if (rows.length === 0) break;              // the only reliable end-of-data signal without a total
      from += rows.length;                       // advance by what arrived, not what we asked for
      if (out.length >= SELECT_ALL_MAX_ROWS) {
        try { console.error('[AgriInsights] selectAll stopped at ' + out.length +
              ' rows - this read is incomplete. Raise SELECT_ALL_MAX_ROWS or narrow the query.'); } catch (e) {}
        break;
      }
    }
    return { data: out, error: null };
  }
  async function selectAll(buildQuery, pageSize) {
    pageSize = pageSize || 1000;
    const r = await _wantCount(buildQuery().range(0, pageSize - 1));
    if (r.error) return { data: null, error: r.error };
    let out = (r.data || []).slice();
    const total = (typeof r.count === 'number' && isFinite(r.count) && r.count >= 0) ? r.count : null;
    if (total === null) {                        // no total from the server: the empty-page rule
      if (!out.length) return { data: out, error: null };
      return _selectAllPaged(buildQuery, pageSize, out, out.length);
    }
    if (out.length >= total || !out.length) return { data: out, error: null };
    const step = out.length;                     // what the server hands out at a time (its Max rows, or ours)
    const cap = Math.min(total, SELECT_ALL_MAX_ROWS);
    const starts = [];
    for (let f = step; f < cap; f += step) starts.push(f);
    const parts = await Promise.all(starts.map(function (f) { return buildQuery().range(f, f + step - 1); }));
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.error) return { data: null, error: p.error };
      const rows = p.data || [];
      out = out.concat(rows);
      const want = Math.min(step, total - starts[i]);
      if (rows.length < want) {                  // rows went while reading: finish one page at a time
        if (!rows.length) return { data: out, error: null };
        return _selectAllPaged(buildQuery, step, out, starts[i] + rows.length);
      }
    }
    if (total > SELECT_ALL_MAX_ROWS) {
      try { console.error('[AgriInsights] selectAll stopped at ' + out.length +
            ' rows - this read is incomplete. Raise SELECT_ALL_MAX_ROWS or narrow the query.'); } catch (e) {}
    }
    return { data: out, error: null };
  }

  const load = {
    async financeCore(farmId) {
      if (!farmId) throw new Error('No active farm');
      const _readAt = Date.now();   /* -468 (PH-023): when this read began, so the merge can tell a row deleted elsewhere from one synced during the read */
      /* -400 (B9): everything here starts at once, where its inputs allow. The ONE ordering rule
         kept: a read whose column list or whose very existence is decided by a CAN_* flag waits
         for the column probe - the farm's budget settings (budget_cat_targets / tax_paid /
         budget_locked), the Spreadsheet's two tables and transaction_assets. The categories,
         the import records and the four plain tables (select *) need nothing from each other or
         from the probe: the category maps are used when MAPPING rows (dbToApp, below), after
         every read is in, never to fetch them. Until -399 these were seven waits in a row
         (categories, probe, import records, the four tables, the grid, the asset links). */
      const catsP = _catsFor(farmId);
      const capsP = _capsFor(farmId);   // learn once whether cat_confirmed exists
      /* The import panel's records. Never fatal: a farm with no imports, or a database
         without the table, must still load its transactions. */
      const impP = importBatch.list(farmId).catch(function () { return []; });
      const plainP = Promise.all([
        selectAll(() => client().from('accounts').select('*').eq('farm_id', farmId).order('name')),
        selectAll(() => client().from('transactions').select('*').eq('farm_id', farmId).order('txn_date', { ascending: false })),
        client().from('budget_months').select('*').eq('farm_id', farmId),
        client().from('recurring').select('*').eq('farm_id', farmId).order('name')
      ]);
      /* -399 (8A): the Spreadsheet - one live budget a year (budget_scenarios) and its cells (budget_cells: category x
         enterprise x month), read with the PAGED reader (about 1,500 rows a year), this year and the two before. Never
         fatal: without the tables (or on a bad moment) bObj.grid stays unset and the device keeps its own copy. */
      const afterCapsP = capsP.then(function () {
        const fstP = client().from('farms').select('budget_income_pattern,budget_expense_pattern,budget_current_month' + (CAN_BUDGET_CATTGT ? ',budget_cat_targets' : '') + (CAN_TAX_PAID ? ',tax_paid' : '') + (CAN_BUDGET_LOCK ? ',budget_locked' : '')).eq('id', farmId).single();
        let gridP = Promise.resolve(null);
        if (CAN_BUDGET_CELLS && CAN_BUDGET_SCEN) {
          gridP = (async function () {
            try {
              var _fyNow = (typeof global.bgtFY === 'function') ? global.bgtFY() : new Date().getFullYear();
              const [gs, gc] = await Promise.all([
                client().from('budget_scenarios').select('*').eq('farm_id', farmId),
                selectAll(() => client().from('budget_cells').select('*').eq('farm_id', farmId).gte('period_year', _fyNow - 2).order('id'))
              ]);
              return (!gs.error && !gc.error) ? { scen: gs.data || [], rows: gc.data || [] } : null;
            } catch (e) { return null; }
          })();
        }
        /* The rest of every split, in one read. Never fatal (see below). */
        const linksP = CAN_TXN_ASSETS
          ? selectAll(() => client().from('transaction_assets').select('transaction_id,asset_id').eq('farm_id', farmId)).catch(function (e) { return { data: null, error: e || {} }; })
          : Promise.resolve(null);
        return Promise.all([fstP, gridP, linksP]);
      });
      const _all = await Promise.all([catsP, plainP, impP, afterCapsP]);
      const impBatches = _all[2] || [];
      const [acc, txn, bud, rec] = _all[1];
      const [fst, grid, links] = _all[3];
      for (const r of [acc, txn, bud, rec]) if (r.error) throw r.error;
      let gridRows = null, gridScen = null;
      if (grid) { gridScen = grid.scen; gridRows = grid.rows; _srvNote('budget_scenarios', gridScen); _srvNote('budget_cells', gridRows); }
      _srvNote('accounts', acc.data);      _srvNote('transactions', txn.data);
      _srvNote('budget_months', bud.data); _srvNote('recurring', rec.data);
      try { _budNoteLoaded(bud.data, fst && fst.data); } catch (e) {}   /* -398 F10: what the server holds, for "changed only" */

      var bObj = { monthlyIncome: {}, monthlyExpenses: {},
        incomePattern: (fst.data && fst.data.budget_income_pattern) || 'harvest',
        expensePattern: (fst.data && fst.data.budget_expense_pattern) || 'planting',
        currentMonth: (fst.data && fst.data.budget_current_month) || null };
      /* Per-category targets ("I want Crop Sales to make 120,000 this year"). These lived
         only in the browser: the app wrote them to ST.budgets.catTargets, showed its
         "Category budget added" toast, and nothing ever sent them. A farmer who set their
         targets and then opened the app anywhere else found them gone, with no error to
         explain it. Stored as jsonb on farms, next to the other budget settings. */
      if (fst.data && fst.data.budget_cat_targets != null) {
        try { bObj.catTargets = (typeof fst.data.budget_cat_targets === 'string')
                ? JSON.parse(fst.data.budget_cat_targets)
                : fst.data.budget_cat_targets; }
        catch (e) { bObj.catTargets = { income:{}, expense:{} }; }
      }
      /* -371: which financial years are locked as the bank copy. */
      if (fst.data && fst.data.budget_locked != null) {
        try { bObj.locked = (typeof fst.data.budget_locked === 'string') ? JSON.parse(fst.data.budget_locked) : fst.data.budget_locked; }
        catch (e) { bObj.locked = {}; }
      }
      /* -373: the HMRC payments marked paid on the Tax home. */
      var taxPaid = null;
      if (fst.data && fst.data.tax_paid != null) {
        try { taxPaid = (typeof fst.data.tax_paid === 'string') ? JSON.parse(fst.data.tax_paid) : fst.data.tax_paid; }
        catch (e) { taxPaid = null; }
      }
      if (gridRows && gridScen) { try { var _g = gridFromDb(gridScen, gridRows); bObj.grid = (typeof window !== 'undefined' && window.fcMergeYou && window.ST && window.ST.budgets) ? window.fcMergeYou(window.ST.budgets.grid, _g) : _g; } catch (e) {} }   /* -403: edge rule 8 */   /* -399: whitelist 1 of 3 */
      (bud.data || []).forEach(function (r) {
        var lbl = ymToLabel(r.period_year, r.period_month);
        if (r.side === 'income') bObj.monthlyIncome[lbl] = Number(r.amount);
        else bObj.monthlyExpenses[lbl] = Number(r.amount);
      });

      /* The rest of every split, in one read. Never fatal: a database without the
         join table loads exactly as it did before, with the first link only. */
      const _txns = (txn.data || []).map(dbToApp);
      if (links) {
        try {
          if (!links.error) {
            const byTxn = {};
            (links.data || []).forEach(function (l) {
              (byTxn[l.transaction_id] = byTxn[l.transaction_id] || []).push(l.asset_id);
            });
            _txns.forEach(function (t, i) {
              const id = txn.data[i] && txn.data[i].id;
              const us = id ? byTxn[id] : null;
              if (!us || !us.length) return;
              /* asset_id already supplied the first link. Anything else the join
                 table knows about goes alongside it, in the shape the app uses. */
              const first = t._assetUuid || us[0];
              t._assetUuid = first;
              const rest = us.filter(function (u) { return u !== first; });
              if (rest.length) t._assetUuids = rest;
            });
          }
        } catch (e) {
          console.warn('AgriInsights: could not read the asset links for these payments', e);
        }
      }
      return {
        readAt:     _readAt,
        accounts:   acc.data || [],
        categories: catMaps.list,
        batches:    impBatches,
        txns:       _txns,
        budgets:    bObj,
        taxPaid:    taxPaid,
        recurring:  (rec.data || []).map(r => ({
          id: (r.local_id != null && r.local_id !== '') ? r.local_id : r.id,
          name: r.name, type: r.type, amt: Number(r.amount),
          freq: r.frequency, category: catToCode(r.category_id),
          months: r.months || undefined,
          accountId: r.account_id, nextDate: r.next_date, active: r.active
        }))
      };
    },
    async assets(farmId) {
      farmId = farmId || farm.active();
      const { data, error } = await selectAll(() => client().from('assets').select('*').eq('farm_id', farmId).order('created_at'));
      if (error) throw error;
      _assetsSeenFor = farmId;          // this farm's register is now known (-332)
      _srvNote('assets', data);
      return (data || []).map(assetToApp);
    },
    async loans(farmId) {
      farmId = farmId || farm.active();
      const [l, o, c] = await Promise.all([
        selectAll(() => client().from('loans').select('*').eq('farm_id', farmId).order('created_at')),
        selectAll(() => client().from('overdrafts').select('*').eq('farm_id', farmId).order('created_at')),
        selectAll(() => client().from('coop_accounts').select('*').eq('farm_id', farmId).order('created_at'))
      ]);
      for (const r of [l, o, c]) if (r.error) throw r.error;
      _srvNote('loans', l.data); _srvNote('overdrafts', o.data); _srvNote('coop_accounts', c.data);
      const out = { loans: [], overdrafts: [], coopAccounts: [], archived: [] };
      (l.data || []).forEach(function (r) { var m = loanFromDb(r); if (r.archived) { m._kind = 'loan'; m.archived = true; out.archived.push(m); } else out.loans.push(m); });
      (o.data || []).forEach(function (r) { var m = odFromDb(r); if (r.archived) { m._kind = 'overdraft'; m.archived = true; out.archived.push(m); } else out.overdrafts.push(m); });
      (c.data || []).forEach(function (r) { var m = coopFromDb(r); if (r.archived) { m._kind = 'coop'; m.archived = true; out.archived.push(m); } else out.coopAccounts.push(m); });
      // Reconstruct the monthly paid-marks (ST_LOANS.confirmed) from the loan rows.
      var confMonth = null, confPaid = {};
      (l.data || []).forEach(function (r) { if (r.confirmed_off != null && r.confirmed_month) { confMonth = r.confirmed_month; confPaid[r.local_id] = Number(r.confirmed_off); } });
      out.confirmed = confMonth ? { month: confMonth, paid: confPaid } : null;
      return out;
    }
  };

  // ---- 7. WRITE: TRANSACTIONS ----------------------------------------------
  // client_uid is added by a migration; until it runs we fall back to a plain
  // insert so the app keeps working (no dedupe protection until the SQL is run).
  var _cuidUnsupported = false;
  function _isMissingCuid(err){
    if(!err) return false;
    var m = ((err.message||'') + ' ' + (err.details||'') + ' ' + (err.hint||'')).toLowerCase();
    var c = String(err.code||'');
    return m.indexOf('client_uid') >= 0 || c === 'pgrst204' || c === '42703' || c === '42p10';
  }
  function _warnCuid(err){
    if(_cuidUnsupported) return;
    _cuidUnsupported = true;
    console.warn('AgriInsights: transactions.client_uid not found \u2014 run the offline-outbox migration in Supabase for duplicate-safe sync. (' + ((err&&err.message)||err) + ')');
  }
  /* ── One payment, several assets ────────────────────────────────────────────
     transactions.asset_id holds the FIRST link and stays exactly as it was, so
     nothing that reads it has to change. The rest of a split lives here.

     Written as a replace: delete this payment's rows, insert the current set. A
     split is edited by re-choosing the whole set in the app (txSetAssetLinks does
     the same thing locally), so merging would leave links the farmer had removed.

     Silent when the table is absent — the app then behaves exactly as it does
     today, keeping the extra links on the device. */
  async function _syncTxnAssets(txnId, t, farmId) {
    if (!CAN_TXN_ASSETS || !txnId) return;
    let uuids = [];
    try {
      const g = global.txAssetUuids;
      if (typeof g === 'function') uuids = g(t) || [];
      else if (t && t._assetUuid) uuids = [t._assetUuid];
      /* Local ids that have a server uuid on the asset record. */
      const ids = (typeof global.txAssetIds === 'function') ? (global.txAssetIds(t) || []) : [];
      const arr = (global.ST_ASSETS && global.ST_ASSETS.assets) || [];
      ids.forEach(function (id) {
        for (let i = 0; i < arr.length; i++) {
          if (String(arr[i].id) === String(id) && arr[i]._aiId && uuids.indexOf(arr[i]._aiId) < 0) {
            uuids.push(arr[i]._aiId); return;
          }
        }
      });
    } catch (e) { return; }
    try {
      await client().from('transaction_assets').delete().eq('transaction_id', txnId);
      if (!uuids.length) return;
      const rows = uuids.map(function (u) {
        return { transaction_id: txnId, asset_id: u, farm_id: farmId };
      });
      await client().from('transaction_assets').insert(rows);
    } catch (e) {
      /* A link that fails to save must never fail the payment that owns it. */
      console.warn('AgriInsights: could not save the asset links for this payment', e);
    }
  }
  /* Bulk. Only the rows that actually carry a split are touched — an import of two
     thousand bank lines has none, and this must not become two thousand round-trips. */
  async function _syncTxnAssetsMany(saved, list, farmId) {
    if (!CAN_TXN_ASSETS || !saved || !list) return;
    for (let i = 0; i < saved.length && i < list.length; i++) {
      const t = list[i];
      const many = t && ((t.assetIds && t.assetIds.length) || (t._assetUuids && t._assetUuids.length));
      if (!many) continue;
      await _syncTxnAssets(saved[i] && saved[i].id, t, farmId);
    }
  }
  const txn = {
    async add(t) {
      const farmId = farm.active();
      await ensureCats();
      const row = appToDb(t, farmId);
      if (row.client_uid && !_cuidUnsupported) {
        const up = await client().from('transactions')
          .upsert(row, { onConflict: 'farm_id,client_uid' }).select().single();
        if (!up.error) {
          await _syncTxnAssets(up.data && up.data.id, t, farmId);
          return dbToApp(up.data);
        }
        if (!_isMissingCuid(up.error)) throw up.error;
        _warnCuid(up.error);                       // column missing -> fall through to insert
      }
      delete row.client_uid;
      const { data, error } = await client()
        .from('transactions').insert(row).select().single();
      if (error) throw error;
      await _syncTxnAssets(data && data.id, t, farmId);
      return dbToApp(data);
    },
    async addMany(list) {                       // bulk upsert (imports / outbox flush) — one round-trip
      if (!list || !list.length) return [];
      const farmId = farm.active();
      await ensureCats();
      const rows = list.map(function (t) { return appToDb(t, farmId); });
      const hasCuid = rows.some(function(r){ return r.client_uid; });
      if (hasCuid && !_cuidUnsupported) {
        const up = await client().from('transactions')
          .upsert(rows, { onConflict: 'farm_id,client_uid' }).select();
        if (!up.error) {
          await _syncTxnAssetsMany(up.data, list, farmId);
          return (up.data || []).map(dbToApp);
        }
        if (!_isMissingCuid(up.error)) throw up.error;
        _warnCuid(up.error);
      }
      rows.forEach(function(r){ delete r.client_uid; });
      const { data, error } = await client()
        .from('transactions').insert(rows).select();
      if (error) throw error;
      await _syncTxnAssetsMany(data, list, farmId);
      return (data || []).map(dbToApp);          // PostgREST preserves insert order
    },
    async update(id, t) {
      const farmId = farm.active();
      await ensureCats();
      const { data, error } = await client()
        .from('transactions').update(appToDb(t, farmId)).eq('id', id).select().single();
      if (error) throw error;
      await _syncTxnAssets(id, t, farmId);
      return dbToApp(data);
    },
    /* -483: the quantity alone, and only while the server still holds what this device saw. {ok:false,row} = changed elsewhere */
    async setQty(id, qty, unit, was) {
      let u = client().from('transactions').update({ quantity: Number(qty), unit: unit || null }).eq('id', id);
      u = (was == null) ? u.is('quantity', null) : u.eq('quantity', Number(was));
      const { data, error } = await u.select();
      if (error) throw error;
      if (data && data.length) return { ok: true, row: dbToApp(data[0]) };
      const r = await client().from('transactions').select('*').eq('id', id).maybeSingle();
      if (r.error) throw r.error;
      return { ok: false, row: r.data ? dbToApp(r.data) : null };
    },
    async remove(id) {
      const { error } = await client().from('transactions').delete().eq('id', id);
      if (error) throw error;
      return true;
    }
  };

  // ---- 8. WRITE: ACCOUNTS / BUDGETS / RECURRING ----------------------------
  const account = {
    async add(a) {
      const { data, error } = await client().from('accounts').insert({
        farm_id: farm.active(), name: a.name, kind: a.kind,
        opening_balance: Number(a.openingBalance || 0), is_default: !!a.isDefault
      }).select().single();
      if (error) throw error;
      return data;
    }
  };
  var MON_ABBR = ['','Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function labelToYM(label){ var p = String(label||'').trim().split(/\s+/); var m = MON_ABBR.indexOf(p[0]); return { month: m>0?m:null, year: parseInt(p[1],10) || null }; }
  function ymToLabel(y,m){ return MON_ABBR[m] + ' ' + y; }
  /* -398 (B7 F10): what the server holds for this farm's budget - the month rows by period and side, and the farm-row
     fields - as last loaded or last written by this device. budget.save sends only what differs from it. null: never
     loaded here (a first save, or a farm switched to), so everything is sent, as before. */
  var _BUD_SRV = null;
  function _budKey(y, m, side){ return y + '|' + m + '|' + side; }
  function _budJ(v){ try { return JSON.stringify(v == null ? null : v); } catch (e) { return String(v); } }
  function _budNoteLoaded(rows, f){
    var s = { fid: farm.active(), rows: {}, farm: {} };
    (rows || []).forEach(function (r) { if (r && r.period_year && r.period_month && r.side) s.rows[_budKey(r.period_year, r.period_month, r.side)] = Number(r.amount) || 0; });
    if (f) {
      s.farm.budget_income_pattern = f.budget_income_pattern || null; s.farm.budget_expense_pattern = f.budget_expense_pattern || null;
      s.farm.budget_current_month = f.budget_current_month || null;
      if ('budget_cat_targets' in f) s.farm.budget_cat_targets = _budJ(typeof f.budget_cat_targets === 'string' ? JSON.parse(f.budget_cat_targets) : f.budget_cat_targets);
      if ('budget_locked' in f) s.farm.budget_locked = _budJ(typeof f.budget_locked === 'string' ? JSON.parse(f.budget_locked) : f.budget_locked);
      if ('tax_paid' in f) s.farm.tax_paid = _budJ(typeof f.tax_paid === 'string' ? JSON.parse(f.tax_paid) : f.tax_paid);
    }
    _BUD_SRV = s;
  }
  function _budSrv(){ var s = _BUD_SRV; return (s && s.fid === farm.active()) ? s : null; }
  /* A farm-row field differs from what the server holds (or nothing is known). */
  function _budFarmDiffers(col, val){ var s = _budSrv(); if (!s || !(col in s.farm)) return true; return s.farm[col] !== (typeof val === 'string' || val === null ? val : _budJ(val)); }
  function _budFarmNote(col, val){ var s = _budSrv(); if (s) s.farm[col] = (typeof val === 'string' || val === null) ? val : _budJ(val); }
  /* -487: spending targets, approved budgets and tax payments marked paid each sit in one column on the farm, sent whole. Another
     device may have added to it since this one loaded, so read it first and put only this device's changes on top. */
  async function _budFarmMerge(fid, col, mine){
    var s = _budSrv(), b = (s && s.farm[col]) || null; if (!s && !Object.keys(mine || {}).length) return mine;   /* nothing loaded yet (changes made offline): both devices' entries are kept */
    try { var r = await client().from('farms').select(col).eq('id', fid).single(); if (r.error || !r.data) return mine;
      var f = r.data[col]; if (typeof f === 'string') f = JSON.parse(f); if (f == null) return mine;
      return _jcopy(_merge3(b ? JSON.parse(b) : null, mine, f)); } catch (e) { return mine; }
  }
  /* -399 (8A): the Spreadsheet to and from its rows. Only the farmer's own grid is stored (src 'farm'); a seed is
     today's budget split on the device and never sent. A cell row is kept while it holds money, a note or a formula. */
  function gridFromDb(scen, rows){
    var g = { v: 1, scen: {} };
    (scen || []).forEach(function (r) { if (!r || !r.local_id) return; g.scen[r.local_id] = { fy: +r.fy, name: r.name || 'Budget', live: !!r.is_live, sort: +r.sort_idx || 0, src: 'farm', cells: { income: {}, expense: {} }, fml: {}, notes: {}, yp: (r.yp && typeof r.yp === 'object') ? r.yp : {} };
      /* -403 (8E): the forecast's kind, approval, What changed and its link (Planning's figures for the farmer's cells, the
         market prices it last took, the budget it last saw); a cell's origin comes from budget_cells.src */
      var s0 = g.scen[r.local_id];
      if (r.kind) s0.kind = r.kind; else if (/^bud-/.test(r.local_id)) s0.kind = 'budget';
      if (r.approved_at) s0.approvedAt = r.approved_at;
      if (s0.kind === 'forecast') { var h = (r.history && typeof r.history === 'object') ? r.history : {}; s0.hist = Array.isArray(h.log) ? h.log : []; s0.pv = h.pv || {}; s0.lk = h.lk || {}; s0.bt = h.bt || { income: {}, expense: {} }; s0.org = {}; if (h.seedDay1) s0.seedDay1 = true; if (h.fx444) s0.fx444 = 1; } });
    (rows || []).forEach(function (r) {
      var s = g.scen[r.scenario_local_id]; if (!s || (r.side !== 'income' && r.side !== 'expense')) return;
      var L = ymToLabel(r.period_year, r.period_month), ent = r.ent_code || 'none', key = r.side + '|' + r.category + '|' + ent + '|' + L, v = Number(r.amount) || 0;
      if (ent !== '*' && v) { var c = s.cells[r.side][r.category] || (s.cells[r.side][r.category] = {}); (c[ent] || (c[ent] = {}))[L] = v; }
      if (r.note) s.notes[key] = r.note; if (r.formula) s.fml[key] = r.formula;
      if (r.src && s.org && (r.src === 'plan' || r.src === 'you')) s.org[key] = r.src;   /* -403 */
    });
    return g;
  }
  function gridToDb(g, fid){
    var scen = [], cells = [];
    Object.keys((g && g.scen) || {}).forEach(function (id) {
      var s = g.scen[id]; if (!s || s.src !== 'farm') return;
      var sr = { farm_id: fid, local_id: id, fy: +s.fy, name: s.name || 'Budget', is_live: !!s.live, sort_idx: Math.max(0, Math.round(+s.sort || 0)) };
      /* -401 (8B): yield x price per enterprise row, {'cat|ent': {y, p, unit, ...}} with its keys sorted (one spelling) */
      if (CAN_BUDGET_FC) { sr.kind = s.kind || (/^bud-/.test(id) ? 'budget' : 'forecast'); sr.approved_at = s.approvedAt || null;
        sr.history = (sr.kind === 'forecast') ? { log: (s.hist || []).slice(-200), pv: s.pv || {}, lk: { mkt: (s.lk && s.lk.mkt) || {}, at: (s.lk && s.lk.at) || null }, bt: s.bt || { income: {}, expense: {} }, seedDay1: !!s.seedDay1 } : {}; if (sr.kind === 'forecast' && s.fx444) sr.history.fx444 = 1; }   /* -444: the rent split rule it was made with */
      if (CAN_BUDGET_YP) { var yo = {}; Object.keys(s.yp || {}).sort().forEach(function (k) { var v = s.yp[k], o = {}; if (!v) return; Object.keys(v).sort().forEach(function (q) { o[q] = v[q]; }); yo[k] = o; }); sr.yp = yo; }
      scen.push(sr);
      var seen = {};
      var add = function (side, cat, ent, L) { var key = side + '|' + cat + '|' + ent + '|' + L; if (seen[key]) return; seen[key] = 1; var ym = labelToYM(L); if (!ym.month || !ym.year) return;
        var amt = (ent === '*') ? 0 : (Number((((s.cells[side] || {})[cat] || {})[ent] || {})[L]) || 0), note = (s.notes || {})[key] || null, f = (s.fml || {})[key] || null, sc = (CAN_BUDGET_FC && s.org && s.org[key]) || null;
        if (!amt && !note && !f && sc !== 'you') return;   /* -403: a farmer's 0 over Planning's figure is kept (it is his figure) */
        var row = { farm_id: fid, scenario_local_id: id, period_year: ym.year, period_month: ym.month, side: side, category: cat, ent_code: ent, amount: amt, note: note, formula: f };
        /* -403: a cell the farmer deliberately put back on Planning's figure goes as 'relink' - the server's trigger stores it as
           'plan' (an automatic Planning update from another device, sent as 'plan', never overwrites a farmer's 'you') */
        if (CAN_BUDGET_FC) row.src = (sc === 'plan' && s.relink && s.relink[key]) ? 'relink' : sc;
        cells.push(row); };
      ['income', 'expense'].forEach(function (side) { var cs = (s.cells && s.cells[side]) || {}; Object.keys(cs).forEach(function (cat) { Object.keys(cs[cat]).forEach(function (ent) { Object.keys(cs[cat][ent]).forEach(function (L) { add(side, cat, ent, L); }); }); }); });
      [s.fml || {}, s.notes || {}, (CAN_BUDGET_FC && s.org) || {}].forEach(function (m) { Object.keys(m).forEach(function (key) { var p = key.split('|'); add(p[0], p[1], p[2], p.slice(3).join('|')); }); });
    });
    return { scen: scen, cells: cells };
  }
  /* Only rows that differ from the server's copy as this device knows it (row memory); everything when it knows none. */
  function _gridChanged(table, rows){ var t = _SRV[table]; if (!t) return rows;
    /* -469: two rows with the same key send the whole set, so the server refuses it as before (never a silent overwrite of one row by the other) */
    var _seen = {}, _dup = rows.some(function (r) { var k = _srvKey(table, r); if (k == null) return false; if (_seen[k]) return true; _seen[k] = 1; return false; }); if (_dup) return rows;
    return rows.filter(function (r) { var k = _srvKey(table, r); return !(k != null && t.rows[k] && _srvSame(t.rows[k], r)); }); }
  const budget = {
    /* Persist the budget: the month rows and the settings on the farm row. -398 (B7 F10): ONLY what changed - a month
       row whose figure differs from the server's, a farm-row field whose value differs. Every call used to upsert every
       month row and make 2-4 farms updates, one call per keystroke of the annual box. The calls are debounced and merged
       below (one save per burst, the latest copy), and still run one at a time, in order, through the budget lane. The
       month rows go through client()'s _srvPrep/_srvWatch like every upsert (keyed period_year + period_month + side),
       and the server's answer refreshes the memory here. */
    async save(b) {
      if (!b) return;
      var fid = farm.active();
      /* -399 (8A): the Spreadsheet first, in this order - the scenarios, the cells that changed (through client()'s
         _srvPrep/_srvWatch: an unchanged row keeps its edit time, so another device's newer edit stands), then a KEYED
         prune of the cells this device loaded and the farmer has since cleared (never replaceAllRows: cells have an
         identity), and only then the month totals, which are the live budget's column sums. */
      if (CAN_BUDGET_CELLS && CAN_BUDGET_SCEN && b.grid && b.grid.scen) {
        var gd = gridToDb(b.grid, fid), keep = {};
        gd.cells.forEach(function (r) { var k = _srvKey('budget_cells', r); if (k != null) keep[k] = 1; });
        var sUp = _gridChanged('budget_scenarios', gd.scen);
        /* -401 (8C): one live budget a year is a unique index (farm_id, fy) where is_live, checked row by row: so the rows
           that stop being live go first, then the one that becomes live - clear, then set, in this one ordered job */
        var sOff = sUp.filter(function (r) { return !r.is_live; }), sOn = sUp.filter(function (r) { return r.is_live; });
        if (sOff.length) { var g0 = await client().from('budget_scenarios').upsert(sOff, { onConflict: 'farm_id,local_id' }); if (g0.error) throw g0.error; }
        if (sOn.length) { var g1 = await client().from('budget_scenarios').upsert(sOn, { onConflict: 'farm_id,local_id' }); if (g1.error) throw g1.error; }
        var cUp = _gridChanged('budget_cells', gd.cells);
        for (var ci = 0; ci < cUp.length; ci += 500) {
          var g2 = await client().from('budget_cells').upsert(cUp.slice(ci, ci + 500), { onConflict: 'farm_id,scenario_local_id,period_year,period_month,side,category,ent_code' });
          if (g2.error) throw g2.error;
          /* -403: the server has the re-link - forget it, so the cell is an ordinary linked cell from now on */
          cUp.slice(ci, ci + 500).forEach(function (r) { if (r.src !== 'relink') return; var sx = b.grid.scen[r.scenario_local_id]; if (sx && sx.relink) delete sx.relink[r.side + '|' + r.category + '|' + r.ent_code + '|' + ymToLabel(r.period_year, r.period_month)]; });
        }
        var gone = _srvGoneIds('budget_cells', keep);
        for (var gi = 0; gone && gi < gone.length; gi += 200) {
          var part = gone.slice(gi, gi + 200), g3 = await client().from('budget_cells').delete().eq('farm_id', fid).in('id', part);
          if (g3.error) throw g3.error;
          _srvForgetRows('budget_cells', 'id', part);
        }
      }
      var rows = [], srv = _budSrv();
      Object.keys(b.monthlyIncome || {}).forEach(function (lbl) {
        var ym = labelToYM(lbl);
        if (ym.month && ym.year) rows.push({ farm_id: fid, period_year: ym.year, period_month: ym.month, side: 'income', amount: Number(b.monthlyIncome[lbl]) || 0 });
      });
      Object.keys(b.monthlyExpenses || {}).forEach(function (lbl) {
        var ym = labelToYM(lbl);
        if (ym.month && ym.year) rows.push({ farm_id: fid, period_year: ym.year, period_month: ym.month, side: 'expense', amount: Number(b.monthlyExpenses[lbl]) || 0 });
      });
      if (srv) rows = rows.filter(function (r) { var k = _budKey(r.period_year, r.period_month, r.side); return !(k in srv.rows) || srv.rows[k] !== r.amount; });
      if (rows.length) {
        var r1 = await client().from('budget_months').upsert(rows, { onConflict: 'farm_id,period_year,period_month,side' });
        if (r1.error) throw r1.error;
        if (srv) rows.forEach(function (r) { srv.rows[_budKey(r.period_year, r.period_month, r.side)] = r.amount; });
      }
      /* This write moves the farm row's version, which is what every Settings save
         carries to prove it is not stale (-406). Live-tested 16 Sep 2026: writing the
         same three values back still moved it, in both apps. So read the new version
         back and hand it to Settings, or every budget edit sends the next Settings save
         down the refetch-merge-retry path for nothing (-411). */
      var _f2 = { budget_income_pattern: b.incomePattern || null, budget_expense_pattern: b.expensePattern || null, budget_current_month: b.currentMonth || null };
      if (Object.keys(_f2).some(function (c) { return _budFarmDiffers(c, _f2[c]); })) {
        var r2 = await _farmPart(fid, _f2);
        if (r2.error) throw r2.error;
        Object.keys(_f2).forEach(function (c) { _budFarmNote(c, _f2[c]); });
      }
      /* Its own statement, behind its own probe, on the same rule the profile save uses: a
         database that has not had the column added yet must still save the month figures
         rather than lose the whole budget to one missing field. */
      if (CAN_BUDGET_CATTGT && b.catTargets && _budFarmDiffers('budget_cat_targets', b.catTargets)) {
        { let was = _budJ(b.catTargets), m = await _budFarmMerge(fid, 'budget_cat_targets', _jcopy(b.catTargets)); b.catTargets = _merge3(JSON.parse(was), b.catTargets, m); }   /* -487: with anything typed meanwhile */
        var r3 = await _farmPart(fid, { budget_cat_targets: b.catTargets });
        if (r3.error) console.warn('Budgets: category targets not saved - add farms.budget_cat_targets. (' + (r3.error.message || r3.error) + ')');
        else _budFarmNote('budget_cat_targets', b.catTargets);
      }
      /* -371 D1: which financial years are locked as the bank copy. */
      if (CAN_BUDGET_LOCK && b.locked && typeof b.locked === 'object' && _budFarmDiffers('budget_locked', b.locked)) {
        { let was = _budJ(b.locked), m = await _budFarmMerge(fid, 'budget_locked', _jcopy(b.locked)); b.locked = _merge3(JSON.parse(was), b.locked, m); }   /* -487: with anything typed meanwhile */
        var r5 = await _farmPart(fid, { budget_locked: b.locked });
        if (r5.error) console.warn('Budgets: lock not saved - add farms.budget_locked. (' + (r5.error.message || r5.error) + ')');
        else _budFarmNote('budget_locked', b.locked);
      }
      /* -373: the HMRC payments the farmer has marked paid on the Tax home. */
      if (CAN_TAX_PAID && global.ST && global.ST.taxPaid && typeof global.ST.taxPaid === 'object' && _budFarmDiffers('tax_paid', global.ST.taxPaid)) {
        { let was = _budJ(global.ST.taxPaid), m = await _budFarmMerge(fid, 'tax_paid', _jcopy(global.ST.taxPaid)); global.ST.taxPaid = _merge3(JSON.parse(was), global.ST.taxPaid, m); }   /* -487: with anything typed meanwhile */
        var r6 = await _farmPart(fid, { tax_paid: global.ST.taxPaid });
        if (r6.error) console.warn('Tax: payments marked paid not saved - add farms.tax_paid. (' + (r6.error.message || r6.error) + ')');
        else _budFarmNote('tax_paid', global.ST.taxPaid);
      }
      return true;
    }
  };
  const recurring = {
    /* The bill keeps the name this device gave it (it was minted and then thrown away),
       so sending it again after a failure updates that row instead of adding a second
       bill (-411). */
    async add(r) {
      await ensureCats();
      const row = {
        farm_id: farm.active(), local_id: (r.id != null && r.id !== '') ? String(r.id) : null,
        name: r.name, type: r.type, amount: Number(r.amt),
        frequency: r.freq, category_id: catToId(r.category || r.cat),
        account_id: r.accountId || null, next_date: r.nextDate || null,
        months: r.months || null
      };
      const q = (row.local_id == null)
        ? client().from('recurring').insert(row)
        : client().from('recurring').upsert(row, { onConflict: 'farm_id,local_id' });
      const { data, error } = await q.select().single();
      if (error) throw error;
      return data;
    },
    async update(id, r) {
      await ensureCats();
      const payload = {
        name: r.name, type: r.type, amount: Number(r.amt),
        frequency: r.freq, category_id: catToId(r.category || r.cat),
        account_id: r.accountId || null, next_date: r.nextDate || null,
        months: r.months || null
      };
      /* By the device's own name where there is one, so an edit works on a bill whose
         first write never reached the server. */
      if (r && r.id != null && r.id !== '' && farm.active()) {
        const u = await client().from('recurring').update(payload)
          .eq('farm_id', farm.active()).eq('local_id', String(r.id)).select();
        if (u.error) throw u.error;
        if ((u.data || []).length) return u.data[0];
      }
      if (!id) return;
      const { data, error } = await client().from('recurring').update(payload).eq('id', id).select().single();
      if (error) throw error;
      return data;
    },
    async remove(id, localId) {
      if (localId != null && localId !== '' && farm.active()) {
        const d = await client().from('recurring').delete()
          .eq('farm_id', farm.active()).eq('local_id', String(localId));
        if (d.error) throw d.error;
        if (!id) return true;
      }
      if (!id) return true;
      const { error } = await client().from('recurring').delete().eq('id', id);
      if (error) throw error;
      return true;
    }
  };

  // ---- ASSETS --------------------------------------------------------------
  function assetToDb(a) {
    const row = {
      /* The device's own number for this asset, written down so it survives the round
         trip. Without it an asset had no name of its own until the server answered: a
         write that failed could never be sent again, and the numbers were dealt out
         fresh on every load - which is how a payment came to point at the wrong machine
         (proved 16 Sep 2026, fixed in -411). */
      local_id: (a.id != null && a.id !== '') ? String(a.id) : null,
      name: a.name, category: a.cat || null, subtype: a.subtype || null,
      purchase_date: a.date || null, price: Number(a.price) || 0,
      depr_type: a.deprType || null,
      life_years: (a.life != null && a.life !== '') ? parseInt(a.life, 10) : null,
      notes: a.notes || null,
      financed: !!a.financed, lender: a.lender || null,
      outstanding: (a.outstanding != null && a.outstanding !== '') ? Number(a.outstanding) : null,
      instalment: (a.instalment != null && a.instalment !== '') ? Number(a.instalment) : null,
      rate: (a.rate != null && a.rate !== '') ? Number(a.rate) : null,
      insured_value: (a.insuredValue != null && a.insuredValue !== '') ? Number(a.insuredValue) : null,
      insurer: a.insurer || null, renewal_date: a.renewalDate || null,
      // Persist doc METADATA + Storage path only — never the base64 blob.
      docs: (a.docs && a.docs.length) ? a.docs.map(function(d){ return { id:d.id||null, name:d.name||null, kind:d.kind||null, url:d.url||'' }; }) : null
    };
    /* The farmer's "there is no payment for this in my books". Without it syncing, the
       reconcile panel re-asks on every other device — and a question that comes back
       after you answered it is how a panel earns being ignored. */
    if (CAN_ASSET_NOPAY) row.no_payment = !!a._noPayment;
    /* E5 - the disposal. Gated on its own probe like every other added column, or a
       database that has not had the migration rejects EVERY asset write and not just
       this field. replaced_by carries the part-exchange trail: the asset this one was
       traded against. Design these four alongside transaction_assets and
       category_rules before the UK project is provisioned - see HANDOVER section 4. */
    if (CAN_ASSET_INUSE) {
      row.first_used        = a.inUse  || null;
      row.contract_date     = a.contractDate || null;
      row.under_construction = !!a.wip;
      row.part_of_asset     = (a.partOf != null && a.partOf !== '') ? String(a.partOf) : null;
    }
    /* How the machine is paid for decides whether it may claim at all, so this has
       to survive a device move: without it the same asset claims on one device and
       not on another. Its own probe - it is a later decision than the four above. */
    if (CAN_ASSET_FINANCE) row.finance_kind = a.finance || null;
    if (CAN_ASSET_GONE) {
      row.disposed_on    = a.gone    || null;
      row.disposal_type  = a.goneWhy || null;
      row.disposal_value = (a.goneFor != null && a.goneFor !== '') ? Number(a.goneFor) : null;
      row.replaced_by    = (a.goneTo  != null && a.goneTo  !== '') ? String(a.goneTo) : null;
      /* E5 step 4 - the family handover. Kept behind the SAME probe, because these
         arrive in the same migration as the four above; splitting them would mean two
         probes for one design decision. A handover that lost its deadline on a device
         move would be worse than useless - the whole feature is the date. */
      row.disposal_market_value = (a.goneMv != null && a.goneMv !== '') ? Number(a.goneMv) : null;
      row.succession       = !!a.goneTakeover;
      row.successor_name   = a.goneWho || null;
      row.election_due     = a.goneElectBy || null;
      row.election_done    = !!a.goneElectDone;
      /* E5 step 5 - the forward half of the part-exchange trail. `replaced_by` on the
         old asset points at the new one; this points back, so either end explains the
         gap between what a machine cost and what left the bank. */
      row.replaces_asset   = a.replacedId || null;
    }
    return row;
  }
  function assetToApp(r) {
    var a = {
      _aiId: r.id, name: r.name, cat: r.category, subtype: r.subtype || '',
      date: r.purchase_date || '', price: Number(r.price) || 0,
      deprType: r.depr_type || 'none', life: (r.life_years != null ? r.life_years : 0),
      notes: r.notes || '', docs: r.docs || []
    };
    a.financed = !!r.financed;
    if (r.finance_kind) a.finance = r.finance_kind;
    if (r.financed) { a.lender = r.lender || ''; a.outstanding = Number(r.outstanding) || 0; a.instalment = Number(r.instalment) || 0; a.rate = Number(r.rate) || 0; }
    if (r.insured_value != null) a.insuredValue = Number(r.insured_value);
    if (r.insurer) a.insurer = r.insurer;
    if (r.renewal_date) a.renewalDate = r.renewal_date;
    if (r.no_payment === true) a._noPayment = true;      // only when true, as above
    if (r.first_used)    a.inUse   = r.first_used;
    if (r.contract_date) a.contractDate = r.contract_date;
    if (r.under_construction === true) a.wip = true;
    if (r.part_of_asset) a.partOf = String(r.part_of_asset);
    if (r.disposed_on)   a.gone    = r.disposed_on;
    if (r.disposal_type) a.goneWhy = r.disposal_type;
    if (r.disposal_value != null) a.goneFor = Number(r.disposal_value);
    if (r.replaced_by)   a.goneTo  = r.replaced_by;
    if (r.disposal_market_value != null) a.goneMv = Number(r.disposal_market_value);
    if (r.succession === true)  a.goneTakeover = true;
    if (r.successor_name) a.goneWho = r.successor_name;
    if (r.election_due){ a.goneElect = true; a.goneElectBy = r.election_due; }
    if (r.election_done === true) a.goneElectDone = true;
    if (r.replaces_asset) a.replacedId = String(r.replaces_asset);
    /* Keep the number the device that registered it gave it. Rows written before the
       column existed have none; hydrate numbers those, and only those. */
    if (r.local_id != null && r.local_id !== '') { var _ln = Number(r.local_id); if (_ln === _ln) a.id = _ln; }
    return a;
  }
  /* Every write is keyed on the farm's own number for the asset, so the save queue can
     send the same one twice without registering a second tractor. The server's id is
     still honoured when it is all the caller has (rows from before the column). */
  const asset = {
    async add(a) {
      const row = Object.assign({ farm_id: farm.active() }, assetToDb(a));
      const q = (row.local_id == null)
        ? client().from('assets').insert(row)
        : client().from('assets').upsert(row, { onConflict: 'farm_id,local_id' });
      const { data, error } = await q.select().single();
      if (error) throw error;
      return data;
    },
    async update(id, a) {
      const row = assetToDb(a);
      if (row.local_id != null) {
        const { data, error } = await client().from('assets')
          .upsert(Object.assign({ farm_id: farm.active() }, row), { onConflict: 'farm_id,local_id' })
          .select().single();
        if (error) throw error;
        return data || true;
      }
      if (!id) return;
      const { error } = await client().from('assets').update(row).eq('id', id);
      if (error) throw error;
      return true;
    },
    async remove(id, localId) {
      var q = client().from('assets').delete();
      if (id) q = q.eq('id', id);
      else if (localId != null && localId !== '' && farm.active()) q = q.eq('farm_id', farm.active()).eq('local_id', String(localId));
      else return;
      const { error } = await q;
      if (error) throw error;
      return true;
    }
  };

  // ---- LOANS & DEBT --------------------------------------------------------
  // Loans/overdrafts/co-op accounts use their own stable string ids ('comb',
  // 'ln3', 'od1', 'oc1') so we key DB rows on that and sync the whole set.
  function loanToDb(l, extra) {
    extra = extra || {};
    return { local_id: l.id, icon: l.icon || null, name: l.name || null, lender: l.lender || null,
      type: l.type || null, borrowed: Number(l.borrowed) || 0, balance: Number(l.balance) || 0,
      rate: Number(l.rate) || 0, payment: Number(l.payment) || 0, next_label: l.next || null,
      funds_for: l.fundsFor || null, archived: !!l.archived,
      asset_id: extra.assetUuid || null,
      confirmed_off: (extra.confOff != null) ? Number(extra.confOff) : null,
      confirmed_month: extra.confMonth || null,
      ...(CAN_LOAN_START ? { start_ym: (l.startYM && /^\d{4}-\d{2}$/.test(l.startYM)) ? l.startYM : null } : {}) };   /* -469 (XC-08) */
  }
  function loanFromDb(r) {
    var m = { id: r.local_id, icon: r.icon || '\uD83C\uDFE6', name: r.name || '', lender: r.lender || '',
      type: r.type || 'Loan', assetId: null, borrowed: Number(r.borrowed) || 0, balance: Number(r.balance) || 0,
      rate: Number(r.rate) || 0, payment: Number(r.payment) || 0, next: r.next_label || 'next month',
      fundsFor: r.funds_for || undefined };
    if (r.asset_id) m._assetUuid = r.asset_id;          // resolved to a local id after assets load
    if (r.start_ym && /^\d{4}-\d{2}$/.test(r.start_ym)) m.startYM = r.start_ym;   /* -469 (XC-08) */
    if (r.confirmed_off != null) m._confOff = Number(r.confirmed_off);
    if (r.confirmed_month) m._confMonth = r.confirmed_month;
    return m;
  }
  function odToDb(o) {
    return { local_id: o.id, icon: o.icon || null, name: o.name || null, lender: o.lender || null,
      credit_limit: Number(o.limit) || 0, used: Number(o.used) || 0, rate_mode: o.rateMode || 'prime',
      prime: Number(o.prime) || 0, margin: Number(o.margin) || 0, flat_rate: Number(o.flatRate) || 0,
      funds_for: o.fundsFor || null, archived: !!o.archived };
  }
  function odFromDb(r) {
    return { id: r.local_id, icon: r.icon || '\uD83C\uDFE6', name: r.name || '', lender: r.lender || '',
      limit: Number(r.credit_limit) || 0, used: Number(r.used) || 0, rateMode: r.rate_mode || 'prime',
      prime: Number(r.prime) || 0, margin: Number(r.margin) || 0, flatRate: Number(r.flat_rate) || 0,
      fundsFor: r.funds_for || undefined };
  }
  function coopToDb(o) {
    return { local_id: o.id, icon: o.icon || null, name: o.name || null, coop: o.coop || null,
      lender: o.lender || null, credit_limit: Number(o.limit) || 0, used: Number(o.used) || 0,
      rate_mode: o.rateMode || 'prime', prime: Number(o.prime) || 0, margin: Number(o.margin) || 0,
      flat_rate: Number(o.flatRate) || 0, funds_for: o.fundsFor || null, archived: !!o.archived };
  }
  function coopFromDb(r) {
    return { id: r.local_id, icon: r.icon || '\uD83C\uDF3E', name: r.name || '', coop: r.coop || '',
      lender: r.lender || r.coop || '', limit: Number(r.credit_limit) || 0, used: Number(r.used) || 0,
      rateMode: r.rate_mode || 'prime', prime: Number(r.prime) || 0, margin: Number(r.margin) || 0,
      flatRate: Number(r.flat_rate) || 0, fundsFor: r.funds_for || undefined };
  }
  var _loanSnap = null;
  const loans = {
    // Upsert the whole loan/overdraft/co-op set. No-ops when nothing changed.
    async saveAll(st) {
      if (!st) return;
      const fid = farm.active(); if (!fid) return;
      const snap = JSON.stringify({ l: st.loans, o: st.overdrafts, c: st.coopAccounts, a: st.archived, cf: st.confirmed });
      if (snap === _loanSnap) return;
      const lList = (st.loans || []).slice();
      const oList = (st.overdrafts || []).slice();
      const cList = (st.coopAccounts || []).slice();
      (st.archived || []).forEach(function (it) {
        var k = it._kind || 'loan';
        if (k === 'overdraft') oList.push(it);
        else if (k === 'coop') cList.push(it);
        else lList.push(it);
      });
      function _assetUuidFor(localId) {
        try { var arr = (global.ST_ASSETS && global.ST_ASSETS.assets) || [];
          for (var i = 0; i < arr.length; i++) { if (String(arr[i].id) === String(localId)) return arr[i]._aiId || null; }
        } catch (e) {} return null;
      }
      var conf = (st.confirmed && st.confirmed.paid) ? st.confirmed : null;
      const lRows = lList.map(function (l) {
        var extra = {
          assetUuid: (l.assetId != null) ? _assetUuidFor(l.assetId) : null,
          confOff:   (conf && conf.paid[l.id] != null) ? conf.paid[l.id] : null,
          confMonth: (conf && conf.paid[l.id] != null) ? conf.month : null
        };
        return Object.assign({ farm_id: fid }, loanToDb(l, extra));
      });
      const oRows = oList.map(function (o) { return Object.assign({ farm_id: fid }, odToDb(o)); });
      const cRows = cList.map(function (o) { return Object.assign({ farm_id: fid }, coopToDb(o)); });
      /* -469 (XC-06, SA -531): only the rows that differ from the server's. renderLoans saves on every draw, and the snapshot
         starts empty, so opening Loans after a load re-sent every loan, overdraft and co-op account. */
      const lS = _gridChanged('loans', lRows), oS = _gridChanged('overdrafts', oRows), cS = _gridChanged('coop_accounts', cRows);
      if (lS.length) { const e = (await client().from('loans').upsert(lS, { onConflict: 'farm_id,local_id' })).error; if (e) throw e; _srvSent('loans', lS); }
      if (oS.length) { const e = (await client().from('overdrafts').upsert(oS, { onConflict: 'farm_id,local_id' })).error; if (e) throw e; _srvSent('overdrafts', oS); }
      if (cS.length) { const e = (await client().from('coop_accounts').upsert(cS, { onConflict: 'farm_id,local_id' })).error; if (e) throw e; _srvSent('coop_accounts', cS); }
      _loanSnap = snap;
      return true;
    },
    async remove(kind, localId) {
      const fid = farm.active(); if (!fid || !localId) return;
      const table = kind === 'overdrafts' ? 'overdrafts' : (kind === 'coop_accounts' ? 'coop_accounts' : 'loans');
      const e = (await client().from(table).delete().eq('farm_id', fid).eq('local_id', localId)).error;
      if (e) throw e;
      _loanSnap = null;
      return true;
    }
  };

  // ---- CO-OP SETTLEMENTS ---------------------------------------------------
  // Sidecar to transactions: stores what the co-op kept per delivery so the
  // "What your co-op kept" card survives reload. The income txn + any account
  // paydown are persisted separately (txn.addMany / loans.saveAll via renderLoans).
  function isoToDisp(s){
    if(!s) return '';
    var m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if(!m) return String(s);
    return parseInt(m[3],10) + ' ' + MON_ABBR[parseInt(m[2],10)] + ' ' + m[1];
  }
  function csToDb(s, farmId){
    return {
      farm_id:     farmId,
      settle_date: toISO(s.date),
      coop:        s.coop || null,
      commodity:   s.commodity || null,
      tons:        (s.tons   != null) ? Number(s.tons)   : null,
      gross:       (s.gross  != null) ? Number(s.gross)  : null,
      net:         (s.net    != null) ? Number(s.net)    : null,
      ded:         (s.ded    != null) ? Number(s.ded)    : null,
      ded_items:   s.dedItems || null,
      paid:        (s.paid   != null) ? Number(s.paid)   : null,
      to_bank:     (s.toBank != null) ? Number(s.toBank) : null,
      batch:       s.batch || null
    };
  }
  function csFromDb(r){
    return {
      id:        r.id,
      date:      isoToDisp(r.settle_date),
      coop:      r.coop || '',
      commodity: r.commodity || 'Delivery',
      tons:      Number(r.tons)  || 0,
      gross:     Number(r.gross) || 0,
      net:       Number(r.net)   || 0,
      ded:       Number(r.ded)   || 0,
      dedItems:  r.ded_items || {},
      paid:      Number(r.paid)    || 0,
      toBank:    Number(r.to_bank) || 0,
      batch:     r.batch || undefined
    };
  }
  load.coopSettlements = async function(farmId){
    farmId = farmId || farm.active();
    const { data, error } = await selectAll(() => client()
      .from('coop_settlements').select('*').eq('farm_id', farmId)
      .order('created_at', { ascending: false }));
    if (error) throw error;
    return (data || []).map(csFromDb);
  };
  const coopSettlement = {
    /* An import's rows all carry the same batch, so a replay clears that batch and
       writes it again: the same import sent twice can never double a delivery (-411).
       Rows with no batch are inserted as before. */
    async addMany(list){
      if(!list || !list.length) return [];
      const farmId = farm.active();
      const rows = list.map(function(s){ return csToDb(s, farmId); });
      const seen = {}, batches = [];
      rows.forEach(function(r){ if(r.batch && !seen[r.batch]){ seen[r.batch] = 1; batches.push(r.batch); } });
      for (var bi = 0; bi < batches.length; bi++) {
        const d = await client().from('coop_settlements').delete()
          .eq('farm_id', farmId).eq('batch', batches[bi]);
        if (d.error) throw d.error;
      }
      const { data, error } = await client()
        .from('coop_settlements').insert(rows).select();
      if (error) throw error;
      return (data || []).map(csFromDb);
    },
    async removeByBatch(batch){
      const fid = farm.active(); if(!fid || !batch) return;
      const { error } = await client()
        .from('coop_settlements').delete().eq('farm_id', fid).eq('batch', batch);
      if (error) throw error;
      return true;
    }
  };

  // ---- LIVESTOCK (camps, herds, herd_classes, benchmarks) — 3a-i ----------
  // ST_LS is the source of truth; DB is mirrored to it. Herd ids stay as
  // local_id text so 'ls:<id>' enterprise tags keep resolving. Classes and
  // benchmarks live in their own queryable tables (D1/D3). Camps/herds use
  // upsert + explicit remove (a flaky load must never delete farm data);
  // classes/benchmarks are pruned to mirror edits-in-place.
  function _numIf(s){ var n=parseInt(s,10); return (String(n)===String(s))?n:s; }
  /* Replace every row this farm holds in `table` with `rows`, in an order that cannot
     lose data.

     These saves used to delete first and insert second. PostgREST gives us no
     transaction, so anything that made the insert fail - an expired token, a dropped
     connection, one row the database rejected - left the farm's records deleted with
     nothing put back. It is not hypothetical: a farm's plan crops and orchard blocks
     were found missing from the server on 6 Sep 2026 while the device still held them.

     So: note which rows are already there, write the new ones, and only then remove
     the old. A failure at any step leaves the previous state intact and the next save
     simply tries again.

     An empty `rows` still clears the table. That is a farmer deleting their last
     record and it has to reach the server; the point of this helper is that a FAILED
     write no longer looks the same as an intentional one.

     Old ids are deleted in chunks because the filter travels in the query string, and
     a farm with thousands of log rows would otherwise build a URL no server accepts. */
  async function replaceAllRows(table, fid, rows){
    /* WHICH rows this save may remove. The row memory holds the ids THIS device
       loaded (or last wrote); anything added since - another tab, another device,
       the phone - was never ours to delete. Reading the table's ids here instead,
       as this used to, quietly swept up exactly those rows.
       A table this device never loaded is MERGED (-368): only the rows the server does
       not already hold are added, and nothing is deleted. */
    /* Only a LOAD entitles a prune. The write watcher (_srvSettled) also creates a memory
       for a table it sees a reply from - with no ids - and that read as "loaded, and
       empty": the next save inserted everything and deleted nothing (-368). */
    let oldIds = (_SRV[table] && _SRV[table].loaded) ? _srvIds(table) : null;
    if (oldIds === null){
      /* Never loaded here, so there is nothing this device is entitled to remove:
         deleting ids read NOW destroys rows another device wrote. This used to insert
         the whole set anyway ("at worst it doubles once and corrects itself") - but the
         start-up catch-up runs before the load on every open that follows an unsent
         save, the doubled set loads, and the next save writes it back. So: add only
         what the server lacks, compared on the columns this device sends (the server
         row carries others) and counted, so two identical entries stay two. */
      const cur = await selectAll(() => client().from(table).select('*').eq('farm_id', fid));
      if (cur.error) throw cur.error;
      const cm = Object.create(null); (rows||[]).forEach(function(r){ Object.keys(r).forEach(function(k){ cm[k]=1; }); });
      const cols = Object.keys(cm), have = Object.create(null);
      (cur.data || []).forEach(function(r){ const k=_rowKey(r, cols); have[k]=(have[k]||0)+1; });
      const add = (rows||[]).filter(function(r){ const k=_rowKey(r, cols); if(have[k]>0){ have[k]--; return false; } return true; });
      if (add.length){ const ins0 = await client().from(table).insert(add); if (ins0.error) throw ins0.error; }
      return;
    }
    /* -469 (XC-06, SA -531): one worker edit re-inserted and deleted every ledger, leave, document and pay-applied row. The set
       this device loaded (or last wrote) is remembered; an identical set is not written again. Compared on the columns sent. */
    { const T = _SRV[table];
      if (T && T.raw && T.raw.length === (rows||[]).length){
        const cm = Object.create(null); (rows||[]).forEach(function(r){ Object.keys(r).forEach(function(k){ cm[k]=1; }); });
        const cols = Object.keys(cm);
        const a = (rows||[]).map(function(r){ return _rowKey(r, cols); }).sort().join('\n'), b = T.raw.map(function(r){ return _rowKey(r, cols); }).sort().join('\n');
        if (a === b) return;
      } }
    /* -484: another device has rewritten or removed rows this one loaded (its ids are no longer there). Writing the whole set would
       bring back what was deleted there and double the rest, so only the lines added or removed HERE go: added = held now, not at the
       load; removed = the other way round. It stays that way until the next load brings both copies together. */
    { const T=_SRV[table]; let moved=!!T.moved;
      if (!moved && oldIds.length){ const c=await selectAll(() => client().from(table).select('id').eq('farm_id', fid)); if (c.error) throw c.error;
        const on=Object.create(null); (c.data||[]).forEach(function(r){ on[r.id]=1; }); moved=oldIds.some(function(id){ return !on[id]; }); }
      if (moved && T.raw){
        const cm=Object.create(null); (rows||[]).concat(rows && rows.length ? [] : T.raw).forEach(function(r){ Object.keys(r).forEach(function(k){ if(!_SRV_SKIP[k]) cm[k]=1; }); });
        const cols=Object.keys(cm), key=function(r){ return _rowKey(r, cols); };
        const less=function(a, b){ const n=Object.create(null); b.forEach(function(r){ const k=key(r); n[k]=(n[k]||0)+1; }); return a.filter(function(r){ const k=key(r); if(n[k]>0){ n[k]--; return false; } return true; }); };
        const add=less(rows||[], T.raw), off=less(T.raw, rows||[]);
        if (off.length){ const cur=await selectAll(() => client().from(table).select('*').eq('farm_id', fid)); if (cur.error) throw cur.error;
          const want=Object.create(null), ids=[], here=Object.create(null); (cur.data||[]).forEach(function(r){ here[r.id]=1; });
          off.forEach(function(r){ if(r.id!=null && here[r.id]){ ids.push(r.id); here[r.id]=0; return; } const k=key(r); want[k]=(want[k]||0)+1; });
          (cur.data||[]).forEach(function(r){ if(!here[r.id]) return; const k=key(_rawRow(table,r)); if(want[k]>0){ want[k]--; ids.push(r.id); } });
          if (add.length){ const e=(await client().from(table).insert(add)).error; if (e) throw e; }
          for (let i=0;i<ids.length;i+=100){ const e=(await client().from(table).delete().in('id', ids.slice(i, i+100))).error; if (e) throw e; }
        } else if (add.length){ const e=(await client().from(table).insert(add)).error; if (e) throw e; }
        T.raw=(rows||[]).map(_srvKeep); T.moved=true; return;
      } }
    /* Insert BEFORE deleting, so a failed write leaves the previous state intact -
       the 6 Sep 2026 behaviour this function was written for, kept exactly. */
    let newIds = [];
    if (rows && rows.length){
      const ins = await client().from(table).insert(rows).select('id');
      if (ins.error) throw ins.error;       // old rows still standing
      newIds = (ins.data || []).map(function(r){ return r.id; });
    }
    for (let i = 0; i < oldIds.length; i += 100){
      const e = (await client().from(table).delete().in('id', oldIds.slice(i, i + 100))).error;
      if (e) throw e;
    }
    /* What this device now holds, so a second save in the same session prunes its
       own previous rows rather than the ids it loaded. */
    _srvSetIds(table, newIds);
    if (_SRV[table]) _SRV[table].raw = (rows||[]).map(_srvKeep);   /* -469: what the server now holds */
  }

  function _inList(keep){ return '('+keep.map(function(k){return '"'+String(k).replace(/"/g,'')+'"';}).join(',')+')'; }
  function campToDb(c,fid){ return { farm_id:fid, local_id:String(c.id), name:c.name||null, ha:(c.ha!=null&&c.ha!=='')?Number(c.ha):null, since:c.since||null, notes:c.notes||null }; }
  function campFromDb(r){ return { id:r.local_id, name:r.name||'', ha:(r.ha!=null)?Number(r.ha):0, since:r.since||'', notes:r.notes||'' }; }
  function herdToDb(h,fid){ var row=_herdToDbBase(h,fid); if(CAN_HERD_PLAN) row.plan=_herdPlanOut(h); return row; }   /* -404 */
  /* -404: the herd plan (every p* field) and Build my budget's answers, as one jsonb */
  function _herdPlanOut(h){ var p={}, any=false; Object.keys(h||{}).forEach(function(k){ if(/^p[A-Z]/.test(k) && h[k]!==undefined){ p[k]=h[k]; any=true; } });
    var o={}; if(any) o.p=p; if(h && h.plan && h.plan.bmb) o.bmb=h.plan.bmb; if(h && h.plan && h.plan.bmbNext) o.bmbNext=h.plan.bmbNext; if(h && h.wAim) o.wAim=h.wAim; if(h && h.sellKeep) o.sellKeep=h.sellKeep;   /* release 3: the price offered and the days, for Sell now or keep going */   /* the weight and daily gain this group is aimed at */ return Object.keys(o).length ? o : null; }
  function _herdPlanIn(h, v){ if(!v) return h; if(typeof v==='string'){ try{ v=JSON.parse(v); }catch(e){ return h; } } if(!v || typeof v!=='object') return h;
    if(v.wAim && typeof v.wAim==='object') h.wAim=v.wAim; if(v.sellKeep && typeof v.sellKeep==='object') h.sellKeep=v.sellKeep;
    if(v.p && typeof v.p==='object') Object.keys(v.p).forEach(function(k){ if(/^p[A-Z]/.test(k)) h[k]=v.p[k]; }); if(v.bmb || v.bmbNext){ h.plan={}; if(v.bmb) h.plan.bmb=v.bmb; if(v.bmbNext) h.plan.bmbNext=v.bmbNext; } return h; }
  function _herdToDbBase(h,fid){ return { farm_id:fid, local_id:String(h.id), type:h.type||null, name:h.name||null, breed:h.breed||null,
    field:h.field||null, field_id:(h.campId!=null)?(h.campId||null):(h.fieldId||null), track:!!h.track, planned:!!h.planned, qty:(h.qty!=null)?parseInt(h.qty,10):0,
    buy:(h.buy!=null&&h.buy!=='')?Number(h.buy):null, feed:(h.feed!=null&&h.feed!=='')?Number(h.feed):null,
    vet:(h.vet!=null&&h.vet!=='')?Number(h.vet):null, sell:(h.sell!=null&&h.sell!=='')?Number(h.sell):null,
    months:(h.months!=null&&h.months!=='')?parseInt(h.months,10):null, notes:h.notes||null,
    ages:h.ages||null, removed:(h.removed!=null)?!!h.removed:null,
    in_planning:(h.inPlanning!=null)?!!h.inPlanning:null, plan_head:(h.planHead!=null)?parseInt(h.planHead,10):null,
    plan_month:h.planMonth||null, plan_classes:(h.planClasses&&h.planClasses.length)?h.planClasses:null }; }
  function herdFromDb(r){ var h={ id:_numIf(r.local_id), type:r.type||'', name:r.name||'', qty:Number(r.qty)||0,
    buy:Number(r.buy)||0, feed:Number(r.feed)||0, vet:Number(r.vet)||0, sell:Number(r.sell)||0,
    months:(r.months!=null)?Number(r.months):0, notes:r.notes||'', field:r.field||'', fieldId:r.field_id||'', track:!!r.track };
    if(r.field_id) h.campId=r.field_id;   /* -388: the field a herd is in (the app groups by campId) */
    if(r.planned) h.planned=true; if(r.breed) h.breed=r.breed;
    if(r.ages){ try{ h.ages=(typeof r.ages==='string'?JSON.parse(r.ages):r.ages); }catch(e){} }
    if(r.removed) h.removed=true;
    if(r.in_planning) h.inPlanning=true;
    if(r.plan_head!=null) h.planHead=Number(r.plan_head);
    if(r.plan_month) h.planMonth=r.plan_month;
    if(r.plan_classes){ try{ h.planClasses=(typeof r.plan_classes==='string'?JSON.parse(r.plan_classes):r.plan_classes); }catch(e){} }
    if(r.plan) _herdPlanIn(h, r.plan);   /* -404 */
    return h; }
  function classRows(h,fid){ return (h.classes||[]).map(function(c){ return { farm_id:fid, herd_local_id:String(h.id), class_key:c.k, count:(c.n!=null)?parseInt(c.n,10):0, class_value:(c.v!=null)?Number(c.v):0 }; }); }
  // 3a-ii — moves / treatments / animals (set-sync, append-only) + health (per-row)
  function moveToDb(m,fid){ var row = { farm_id:fid, local_id:String(m.id), herd_local_id:(m.herd!=null)?String(m.herd):null, reason:m.reason||null, qty:(m.qty!=null)?parseInt(m.qty,10):null, move_date:m.date||null, note:m.note||null, money:(m.money!=null)?Number(m.money):null, cls:m.cls||null, to_cls:m.toCls||null, leaving:(m.leaving!=null)?!!m.leaving:null, from_place:m.fromPlace||null, to_place:m.toPlace||null, transporter:m.transporter||null, veh_reg:m.vehReg||null, veh_make:m.vehMake||null };
    /* Same rule as every other probe-gated column: send it only once the column is
       known to exist, or a database without the migration rejects EVERY movement
       write rather than just this field. Set on the row, not in the literal - an
       undefined value in the literal relies on JSON.stringify dropping the key. */
    if(CAN_MOVE_TXNREF) row.txn_ref = m.txnRef || null;
    if(CAN_MOVE_TB450){ row.from_nation = _in(m.fromNation, ['eng','wal','sco','ni']); row.from_tb_area = _in(m.fromTbArea, ['HRA','Edge','LRA','unsure']); row.to_scotland = (m.toScotland === true) ? true : null; }   /* -450 (Q8, Q11) */
    return row;
  }
  function moveFromDb(r){ var m={ id:r.local_id, herd:_numIf(r.herd_local_id), reason:r.reason||'', qty:Number(r.qty)||0, date:r.move_date||'', note:r.note||'', money:Number(r.money)||0 }; if(r.txn_ref) m.txnRef=r.txn_ref; if(r.cls) m.cls=r.cls; if(r.to_cls) m.toCls=r.to_cls; if(r.leaving) m.leaving=true; if(r.from_place) m.fromPlace=r.from_place; if(r.to_place) m.toPlace=r.to_place; if(r.transporter) m.transporter=r.transporter; if(r.veh_reg) m.vehReg=r.veh_reg; if(r.veh_make) m.vehMake=r.veh_make; if(r.from_nation) m.fromNation=r.from_nation; if(r.from_tb_area) m.fromTbArea=r.from_tb_area; if(r.to_scotland === true) m.toScotland=true; return m; }
  /* -467: the four correction columns. A live row carries only its history; removed_at goes
     up ONLY on a removed row. Sent as null from a live row it un-removed an entry that
     another tab had removed - a stale tab resurrected it on its next save. */
  function _fixCols(row, x){
    row.changes = Array.isArray(x.changes) ? x.changes : [];   /* NOT NULL on the server: never send null */
    if(x.removed){ row.removed_at=x.removed.at||null; row.removed_reason=x.removed.reason||null; row.removed_by=x.removed.by||null; }
    return row; }
  function _fixRead(o, r){
    if(r.removed_at) o.removed={at:r.removed_at, reason:r.removed_reason||'', by:r.removed_by||''};
    if(Array.isArray(r.changes) && r.changes.length) o.changes=r.changes;
    return o; }
  /* Upserts live rows and removed rows apart: one PostgREST batch has one set of columns. */
  async function _upsertSplit(table, rows){
    rows=_srvChanged(table, rows);   /* -484: only what changed here */
    await _sendRows(table, rows.filter(function(r){ return !('removed_at' in r); }));
    await _sendRows(table, rows.filter(function(r){ return ('removed_at' in r); }));
  }
  function treatToDb(t,fid){ var row = { farm_id:fid, local_id:String(t.id), herd_local_id:(t.herd!=null)?String(t.herd):null, kind:t.kind||null, product:t.product||null, reg:t.reg||null, act:t.act||null, abx:(t.abx!=null)?!!t.abx:null, target:t.target||null, head:(t.head!=null)?parseInt(t.head,10):null, tags:t.tags||[], dose:t.dose||null, route:t.route||null, reason:t.reason||null, batch:t.batch||null, expiry:t.expiry||null, rx:t.rx||null, treat_date:t.date||null, by_who:t.by||null, cost:(t.cost!=null)?Number(t.cost):null, meat:(t.meat!=null)?parseInt(t.meat,10):null, milk:(t.milk!=null)?parseInt(t.milk,10):null }; if(CAN_TREAT_FIX) _fixCols(row,t); if(CAN_TREAT_WD) row.wd_basis=_treatWdBasis(t); if(CAN_TREAT_DET) row.details=_treatDetails(t); return row; }
  /* -478: how the withdrawal was worked out (the cascade kind and the label's own figures). Sent as null on a
     record that is not a cascade use, so taking the tick off on an edit clears it on the server too. */
  function _treatWdBasis(t){ if(!t) return null; var tm=/^\d{2}:\d{2}$/.test(t.time||'')?t.time:null; if(!t.cascade && !tm) return null;
    var o={}; if(t.cascade){ o.cascade=String(t.cascade); o.spcMeat=(t.spcMeat!=null)?(parseInt(t.spcMeat,10)||0):null; o.spcMilk=(t.spcMilk!=null)?(parseInt(t.spcMilk,10)||0):null; }
    if(tm) o.time=tm;   /* -478 (Q1): the time given; the withdrawal runs from it */
    return o; }
  /* Medicine B1: the treatment fields that have no column of their own. Null when none is set. */
  var _TREAT_DET_KEYS=['doseEach','doseUnit','site','lastDate','lastTime','marked','reasonKind','enteredOn','error','btvReported','dest',
    'milkH','milkUnit','milkLabel','spcMilkH','timeUnknown','vet','quarters','dry','ticks',
    'pid','spc','wdSrc','lblMeat','lblMilk','lblUnit','lblRev','abxCat','hpWhy','lblQ',
    'buy','amt','amtUnit','src','plan','together','visit','casVet','casNote','casMeat','casMilk','prev','hp','lambs','apart','holdOf','counted'];   /* -481: holdOf = the course a carried hold follows (BQ-2), counted = the count that already took it off (BQ-8) */   /* B4: cabinet batch and amount taken (B4.1), course plan (B4.4), given together (B4.5), vet visit (B4.3), cascade vet's own figures and note (B4.3), preventive antibiotic reason (B4.5), highest priority statement (B4.7), lambs (B4.6), kept apart (B4.6) */   /* medicine B2: milk in hours, time not known, cascade vet, quarters, dry cow tube, parlour ticks (no new SQL); B3: the UK list link, the label's figures as used, the antibiotic category and a category B reason */
  function _treatDetails(t){ if(!t) return null; var o={}, n=0;
    _TREAT_DET_KEYS.forEach(function(k){ var v=t[k]; if(v!=null && v!=='' && !(typeof v==='object' && !Object.keys(v).length)){ o[k]=v; n++; } });
    return n?o:null; }
  function _treatDetRead(t, d){ if(!d || typeof d!=='object') return t; _TREAT_DET_KEYS.forEach(function(k){ if(d[k]!=null && d[k]!=='') t[k]=d[k]; }); return t; }
  function treatFromDb(r){ var t={ id:r.local_id, herd:_numIf(r.herd_local_id), kind:r.kind||'', product:r.product||'', reg:r.reg||'', act:r.act||'', target:r.target||'', head:Number(r.head)||0, tags:r.tags||[], dose:r.dose||'', route:r.route||'', reason:r.reason||'', batch:r.batch||'', expiry:r.expiry||'', date:r.treat_date||'', by:r.by_who||'', cost:Number(r.cost)||0, meat:Number(r.meat)||0, milk:Number(r.milk)||0 }; if(r.abx) t.abx=true; if(r.rx) t.rx=r.rx;
    var wb=r.wd_basis; if(wb && typeof wb==='object' && wb.cascade){ t.cascade=String(wb.cascade); if(wb.spcMeat!=null) t.spcMeat=Number(wb.spcMeat)||0; if(wb.spcMilk!=null) t.spcMilk=Number(wb.spcMilk)||0; } if(wb && typeof wb==='object' && /^\d{2}:\d{2}$/.test(wb.time||'')) t.time=wb.time;   /* -478 */
    _treatDetRead(t, r.details);   /* medicine B1 */
    return _fixRead(t, r); }
  /* Medicine B1: medicines bought (VMR reg. 17 and 19(1)) and disposed of (reg. 19(3)). Append only: the app never deletes a
     row inside 5 years (reg. 20); a wrong one carries error {at, by, why}. */
  function medBuyToDb(b,fid){ return { farm_id:fid, local_id:String(b.id), product:b.product||null, reg:b.reg||null, act:b.act||null,
      batch:b.batch||null, expiry:b.expiry||null, qty:(b.qty!=null&&b.qty!=='')?Number(b.qty):null, unit:b.unit||null, bought_on:b.date||null,
      supplier:b.supplier||null, supplier_addr:b.supplierAddr||null, invoice_no:b.invoice||null, proof_path:b.proof||null,
      cost:(b.cost!=null&&b.cost!=='')?Number(b.cost):null, entered_on:b.enteredOn||null, used_up:b.usedUp||null, error:b.error||null,
      changes:Array.isArray(b.changes)?b.changes:[] }; }
  var _BUY_B4_KEYS=['packN','packSize','packUnit','inUse','bottles','checks','wholeGroup','abx','rxUntil','billLater','visit','notEmpty'];   /* B4.1-B4.3, B4.6, B4.7 */
  var _DISP_B4_KEYS=['amt','amtUnit','reason','counted'];   /* B4.1, B4.2 */
  function _b4Pick(x, keys){ var o={}, n=0; keys.forEach(function(k){ var v=x[k]; if(v!=null && v!=='' && !(Array.isArray(v)&&!v.length)){ o[k]=v; n++; } }); return n?o:null; }
  function _b4Read(x, d, keys){ if(d && typeof d==='object') keys.forEach(function(k){ if(d[k]!=null && d[k]!=='') x[k]=d[k]; }); return x; }
  function medBuyToDbP(b,fid){ var r=medBuyToDb(b,fid); if(CAN_MED_BUY_PID) r.pid=b.pid||null; if(CAN_MED_B4) r.details=_b4Pick(b,_BUY_B4_KEYS); return r; }
  function medDispToDbP(d,fid){ var r=medDispToDb(d,fid); if(CAN_MED_B4) r.details=_b4Pick(d,_DISP_B4_KEYS); return r; }
  /* B4.3 vet visits and B4.7 signed annual reviews (5 years, never deleted: error {at, by, why}) */
  function vetVisitToDb(v,fid){ return { farm_id:fid, local_id:String(v.id), visit_at:v.at||null, vet:v.vet||null, practice:v.practice||null, practice_addr:v.practiceAddr||null,
      bill_no:v.billNo||null, bill_path:v.bill||null, bill_later:!!v.billLater, total:(v.total!=null&&v.total!=='')?Number(v.total):null, entered_on:v.enteredOn||null,
      error:v.error||null, changes:Array.isArray(v.changes)?v.changes:[] }; }
  function vetVisitFromDb(r){ var v={ id:r.local_id, at:r.visit_at||'', vet:r.vet||'', practice:r.practice||'', practiceAddr:r.practice_addr||'', billNo:r.bill_no||'', bill:r.bill_path||'',
      billLater:!!r.bill_later, total:(r.total!=null)?Number(r.total):'', enteredOn:r.entered_on||'' }; if(r.error) v.error=r.error; if(Array.isArray(r.changes)&&r.changes.length) v.changes=r.changes; return v; }
  /* Livestock release 2: a weighing and a calving. removed_at = taken out by the farmer; the row stays so no other device brings it back. */
  function lsWeightToDb(w,fid){ return { farm_id:fid, local_id:String(w.id), animal_id:w.animal||null, tag:w.tag||null, herd_id:(w.herd!=null&&w.herd!=='')?String(w.herd):null, class:w.cls||null,
      weighed_on:w.on, kg:Number(w.kg), how:w.how||'scale', event:w.event||null, head:(w.head!=null&&w.head!=='')?parseInt(w.head,10):null, source:w.src||null, batch:w.batch||null, file_name:w.file||null,
      seq:parseInt(w.n,10)||0, removed_at:w.removedAt||null }; }
  function lsWeightFromDb(r){ var w={ id:r.local_id, n:Number(r.seq)||0, herd:_numIf(r.herd_id), on:r.weighed_on, kg:Number(r.kg), how:r.how||'scale' };
    if(r.animal_id) w.animal=r.animal_id; if(r.tag) w.tag=r.tag; if(r.class) w.cls=r.class; if(r.event) w.event=r.event; if(r.head!=null) w.head=Number(r.head);
    if(r.source) w.src=r.source; if(r.batch) w.batch=r.batch; if(r.file_name) w.file=r.file_name; if(r.removed_at) w.removedAt=r.removed_at; return w; }
  /* Livestock release 4: an electronic number an animal has or had. off = lost or replaced. */
  function lsTagToDb(t,fid){ return { farm_id:fid, local_id:String(t.id), animal_id:String(t.animal), eid:String(t.n), kind:t.k==='official'?'official':'management', added_on:t.on, off_on:t.off||null, removed_at:t.removedAt||null }; }
  function lsTagFromDb(r){ var t={ id:r.local_id, animal:r.animal_id, n:r.eid, k:r.kind, on:r.added_on }; if(r.off_on) t.off=r.off_on; if(r.removed_at) t.removedAt=r.removed_at; return t; }
  function lsBirthToDb(b,fid){ return { farm_id:fid, local_id:String(b.id), event:b.type||'calving', event_id:b.ev||null, herd_id:(b.herd!=null&&b.herd!=='')?String(b.herd):null, animal_id:b.animal||null, tag:b.tag||null,
      born_on:b.date, born_time:b.time||null, young:parseInt(b.young,10)||0, dead:parseInt(b.dead,10)||0, ease:b.ease||null, sire:b.sire||null, calves:Array.isArray(b.calves)?b.calves:[],
      dams:(b.dams!=null)?parseInt(b.dams,10):null, sets:Array.isArray(b.sets)?b.sets:null, note:b.note||null, removed_at:b.removedAt||null }; }
  function lsBirthFromDb(r){ var b={ id:r.local_id, type:r.event||'calving', ev:r.event_id||'', herd:_numIf(r.herd_id), animal:r.animal_id||'', tag:r.tag||'', date:r.born_on, time:r.born_time||'', young:Number(r.young)||0,
      dead:Number(r.dead)||0, ease:r.ease||'', sire:r.sire||'', calves:Array.isArray(r.calves)?r.calves:[], note:r.note||'' }; if(r.dams!=null) b.dams=Number(r.dams); if(Array.isArray(r.sets)) b.sets=r.sets;
    if(r.removed_at) b.removedAt=r.removed_at; return b; }
  function vetReviewToDb(v,fid){ return { farm_id:fid, local_id:String(v.id), review_date:v.date||null, period_from:v.from||null, period_to:v.to||null, vet:v.vet||null, practice:v.practice||null,
      file_path:v.file||null, entered_on:v.enteredOn||null, error:v.error||null }; }
  function vetReviewFromDb(r){ var v={ id:r.local_id, date:r.review_date||'', from:r.period_from||'', to:r.period_to||'', vet:r.vet||'', practice:r.practice||'', file:r.file_path||'', enteredOn:r.entered_on||'' }; if(r.error) v.error=r.error; return v; }   /* -479a: the list product the purchase is linked to */
  function medBuyFromDb(r){ var b={ id:r.local_id, product:r.product||'', reg:r.reg||'', act:r.act||'', batch:r.batch||'', expiry:r.expiry||'',
      qty:(r.qty!=null)?Number(r.qty):'', unit:r.unit||'', date:r.bought_on||'', supplier:r.supplier||'', supplierAddr:r.supplier_addr||'',
      invoice:r.invoice_no||'', proof:r.proof_path||'', cost:(r.cost!=null)?Number(r.cost):'', enteredOn:r.entered_on||'' };
    if(r.pid) b.pid=r.pid;   /* -479a */
    _b4Read(b, r.details, _BUY_B4_KEYS);   /* B4 */
    if(r.used_up) b.usedUp=r.used_up; if(r.error) b.error=r.error; if(Array.isArray(r.changes)&&r.changes.length) b.changes=r.changes; return b; }
  function medDispToDb(d,fid){ return { farm_id:fid, local_id:String(d.id), buy_local_id:(d.buy!=null&&d.buy!=='')?String(d.buy):null,
      product:d.product||null, batch:d.batch||null, qty_text:d.qty||null, disposed_on:d.date||null, how:d.how||null, where_to:d.where||null,
      note_path:d.note||null, entered_on:d.enteredOn||null, error:d.error||null, changes:Array.isArray(d.changes)?d.changes:[] }; }
  function medDispFromDb(r){ var d={ id:r.local_id, buy:r.buy_local_id||'', product:r.product||'', batch:r.batch||'', qty:r.qty_text||'',
      date:r.disposed_on||'', how:r.how||'', where:r.where_to||'', note:r.note_path||'', enteredOn:r.entered_on||'' };
    if(r.error) d.error=r.error; if(Array.isArray(r.changes)&&r.changes.length) d.changes=r.changes; _b4Read(d, r.details, _DISP_B4_KEYS); return d; }
  function animalToDb(a,fid){ return Object.assign({ farm_id:fid, local_id:String(a.id), herd_local_id:(a.herd!=null)?String(a.herd):null, tag:a.tag||null, name:a.name||null, sex:a.sex||null, breed:a.breed||null, cls:a.cls||null, dob:a.dob||null, dam:a.dam||null, sire:a.sire||null, repro:(a.repro&&a.repro.length)?a.repro:null, status:a.status||null, due_approx:a.dueApprox||null, parity:a.parity||null, weight:(a.weight!=null?a.weight:null) }, CAN_ANIMAL_REG ? {
      /* The passport the desktop always kept and never saved (found 13 Oct 2026: a second computer,
         or the phone, read every calf as unregistered), and the two dates the phone ticks: registered
         with BCMS / ScotEID / DAERA, and the passport in the post. */
      passport:a.passport||null, registered_at:a.registeredAt||null, passport_at:a.passportAt||null } : {}, CAN_LS_R3 ? { start_value:(a.start && a.start.v!=null && isFinite(a.start.v))?Number(a.start.v):null, start_on:(a.start && a.start.on)||null, start_kind:a.start?(a.start.bred?'weaned':'bought'):null } : {}); }
  function animalFromDb(r){ var a={ id:r.local_id, herd:_numIf(r.herd_local_id), tag:r.tag||'', sex:r.sex||'' }; if(r.name) a.name=r.name; if(r.breed) a.breed=r.breed; if(r.cls) a.cls=r.cls; if(r.dob) a.dob=r.dob; if(r.dam) a.dam=r.dam; if(r.sire) a.sire=r.sire; if(r.repro){ try{ a.repro=(typeof r.repro==='string'?JSON.parse(r.repro):r.repro); }catch(e){} } if(r.status) a.status=r.status; if(r.due_approx) a.dueApprox=r.due_approx; if(r.parity) a.parity=r.parity; if(r.weight!=null) a.weight=r.weight; if(r.start_kind){ a.start={ v:r.start_value!=null?Number(r.start_value):null, on:r.start_on||'', bred:r.start_kind==='weaned' }; } if(r.passport) a.passport=r.passport; if(r.registered_at) a.registeredAt=r.registered_at; if(r.passport_at) a.passportAt=r.passport_at; if(r.created_at) a.createdAt=r.created_at; return a; }
  /* Livestock release 3: an animal (or a lot with no tags) that was sold, and a kill sheet. mh = the sale money a head, until a sheet gives the real value. */
  function _pn(v){ return (v!=null && v!=='' && isFinite(v) && Number(v)>=0) ? Number(v) : null; }
  function _nn(v){ return (v!=null && v!=='' && isFinite(v)) ? Number(v) : null; }
  function lsSoldToDb(r,fid){ return { farm_id:fid, local_id:String(r.id), move_id:r.mv||null, sheet_id:r.sheet||null, animal_id:r.animal||null, herd_id:(r.herd!=null&&r.herd!=='')?String(r.herd):null, lot_id:r.lot||null,
      species:r.sp==='s'?'s':'c', head:Math.max(1,parseInt(r.n,10)||1), sold_on:r.on, sold_to:r.to||null, way:/^(dead|live|private)$/.test(r.way||'')?r.way:null,
      tag:r.tag||null, name:r.name||null, kind:r.kind||null, class:r.cls||null, sex:r.sex||null, breed:r.breed||null, group_name:r.group||null, sire:r.sire||null, dam:r.dam||null, dob:r.dob||null,
      story:{ wts:r.wts||[], meds:r.meds||[], gain:r.gain!=null?r.gain:null, vetN:r.vetN||0 },
      kill_no:r.kno||null, category:r.cat||null, conformation:r.conf||null, fat:r.fat||null, hot_kg:_pn(r.hot), cold_kg:_pn(r.cold), pay_kg:_pn(r.pay), ppkg:_pn(r.p), gross:_nn(r.gross), bonus_note:r.bt||null, findings:Array.isArray(r.find)?r.find:[],
      live_kg:_pn(r.live), live_on:r.liveOn||null, fees:_nn(r.fees), money_head:_nn(r.mh),
      start_value:_nn(r.start), start_on:r.inOn||null, start_kind:(r.start!=null||r.inOn)?(r.bred?'weaned':'bought'):(r.bred?'weaned':null), feed_month:_nn(r.feed), feed_real:r.feedReal===true, vet:_nn(r.vet), removed_at:r.removedAt||null }; }
  function lsSoldFromDb(r){ var st=(r.story && typeof r.story==='object' && !Array.isArray(r.story))?r.story:{}, o={ id:r.local_id, sp:r.species==='s'?'s':'c', n:Number(r.head)||1, on:r.sold_on, to:r.sold_to||'', herd:_numIf(r.herd_id), tag:r.tag||'', kind:r.kind||'', breed:r.breed||'', group:r.group_name||'',
      sire:r.sire||'', dam:r.dam||'', dob:r.dob||'', bred:r.start_kind==='weaned', wts:st.wts||[], meds:st.meds||[], vetN:st.vetN||0, feedReal:r.feed_real===true };
    [['mv','move_id'],['sheet','sheet_id'],['animal','animal_id'],['lot','lot_id'],['way','way'],['name','name'],['cls','class'],['sex','sex'],['kno','kill_no'],['cat','category'],['conf','conformation'],['fat','fat'],['bt','bonus_note'],['liveOn','live_on'],['inOn','start_on'],['removedAt','removed_at']].forEach(function(k){ if(r[k[1]]) o[k[0]]=r[k[1]]; });
    [['hot','hot_kg'],['cold','cold_kg'],['pay','pay_kg'],['p','ppkg'],['gross','gross'],['live','live_kg'],['fees','fees'],['mh','money_head'],['start','start_value'],['feed','feed_month'],['vet','vet']].forEach(function(k){ if(r[k[1]]!=null) o[k[0]]=Number(r[k[1]]); });
    if(st.gain!=null) o.gain=st.gain; if(Array.isArray(r.findings)&&r.findings.length) o.find=r.findings; return o; }
  function lsSheetToDb(s,fid){ return { farm_id:fid, local_id:String(s.id), move_id:s.mv||null, buyer:s.to||'Abattoir', killed_on:s.on, file_name:s.file||null, base_ppkg:(_pn(s.base)>0)?_pn(s.base):null, deductions:Array.isArray(s.ded)?s.ded:[],
      said_net:_nn(s.said), paid:_nn(s.paid), txn_id:s.txn||null, removed_at:s.removedAt||null }; }
  function lsSheetFromDb(r){ var s={ id:r.local_id, mv:r.move_id||'', to:r.buyer||'', on:r.killed_on, file:r.file_name||'', ded:Array.isArray(r.deductions)?r.deductions:[], base:r.base_ppkg!=null?Number(r.base_ppkg):null, said:r.said_net!=null?Number(r.said_net):null, paid:r.paid!=null?Number(r.paid):null, txn:r.txn_id||null };
    if(r.removed_at) s.removedAt=r.removed_at; return s; }
  function healthToDb(h,fid){ return { farm_id:fid, local_id:h.id?String(h.id):null, health_date:h.date||null, type:h.type||null, event:h.event||null, count:(h.count!=null)?parseInt(h.count,10):null, descr:h.desc||null, cost:(h.cost!=null)?Number(h.cost):null, supplier:h.supplier||null }; }
  /* A phone's health note names its herd (livestock_health.herd_local_id, added for the phone 13 Oct 2026). */
  function healthFromDb(r){ var h={ date:r.health_date||'', type:r.type||'', event:r.event||'', count:Number(r.count)||0, desc:r.descr||'', cost:Number(r.cost)||0, supplier:r.supplier||'' }; if(r.herd_local_id!=null) h.herd=_numIf(r.herd_local_id); if(r.local_id) h.id=r.local_id; return h; }
  // Breeding & calving (reproduction). Table livestock_breedings — see livestock_breeding_schema.sql.
  function breedingToDb(b,fid){ return { farm_id:fid, local_id:String(b.id), herd_local_id:(b.herd!=null)?String(b.herd):null, season:b.season||null, sire:b.sire||null, females:(b.females!=null)?parseInt(b.females,10):null, start_date:b.start||null, end_date:b.end||null, gestation:(b.gestation!=null)?parseInt(b.gestation,10):null, pd_date:b.pdDate||null, in_calf:(b.inCalf!=null)?parseInt(b.inCalf,10):null, empty:(b.empty!=null)?parseInt(b.empty,10):null, born:(b.born!=null)?parseInt(b.born,10):null, stillborn:(b.stillborn!=null)?parseInt(b.stillborn,10):null, weaned:(b.weaned!=null)?parseInt(b.weaned,10):null, wean_weight:(b.weanWeight!=null)?Number(b.weanWeight):null, wean_date:b.weanDate||null, status:b.status||null, ...(CAN_BREED_LITTER ? { litter:_litterOk(b.litter) } : {}) }; }
  /* counts only: {s,t,r,q} = ewes or does carrying one, two, three, four or more */
  function _litterOk(l){ if(!l || typeof l!=='object') return null; var o={}, n=0; ['s','t','r','q'].forEach(function(k){ var v=parseInt(l[k],10); o[k]=v>0?v:0; n+=o[k]; }); return n?o:null; }
  function breedingFromDb(r){ var b={ id:r.local_id, herd:_numIf(r.herd_local_id), season:r.season||'', sire:r.sire||'', females:(r.females!=null)?Number(r.females):null, start:r.start_date||'', end:r.end_date||'', gestation:Number(r.gestation)||283, pdDate:r.pd_date||'', inCalf:(r.in_calf!=null)?Number(r.in_calf):null, empty:(r.empty!=null)?Number(r.empty):null, born:Number(r.born)||0, stillborn:Number(r.stillborn)||0, weaned:(r.weaned!=null)?Number(r.weaned):0, status:r.status||'breeding' }; if(r.wean_weight!=null) b.weanWeight=Number(r.wean_weight); if(r.wean_date) b.weanDate=r.wean_date; var _l=_litterOk(r.litter); if(_l) b.litter=_l; return b; }

  /* ---- the phone's movements (UK in one app, phase 3 - a port of SA's mobile Phase 0, step 4) ----
     A herd's qty is not the sum of its moves (there is an opening number the farmer types), so the
     answerable question is narrower: which moves is the stored count NOT counting yet? A move created
     after its herd row was last written is one - a birth or a sale recorded on the phone at the gate,
     or on another computer. */
  /* -440 (R1): a move IN (the register's "Add", a split herd's new half, a transfer from another holding) is an arrival, the same as a
     birth or a purchase. It was missing here, so a reload took the added animals off again (stored 50, derived 48). */
  var _LS_ADDS    = { born:1, bought:1, moved_in:1 };
  var _LS_NEUTRAL = { promote:1 };
  var _LS_SAME_SAVE_MS = 30000, _LS_DESKTOP_ID = /^m(\d{13,16}|[0-9a-z]{8}\d{0,3}[ab]?)$/;
  function _lsPendingMoves(herdRows, moveRows){
    var writtenAt = {};
    (herdRows||[]).forEach(function(r){ if(r && r.local_id!=null) writtenAt[String(r.local_id)] = r.updated_at || null; });
    var out = {};
    (moveRows||[]).forEach(function(m){
      if(!m || m.herd_local_id==null) return;
      var reason = String(m.reason||'');
      if(_LS_NEUTRAL[reason]) return;
      var hid = String(m.herd_local_id), saved = writtenAt[hid];
      /* No timestamp either side and there is no way to tell - say nothing rather than
         double-count a move the stored figure already includes. */
      if(!saved || !m.created_at) return;
      if(!(m.created_at > saved)) return;            // already in the stored count
      /* -441 (rows written before -440): the desktop wrote a herd BEFORE the moves of the same save, so each such move is a few
         seconds newer than its herd and read as "not counted yet" - counted twice on every reload until the herd was saved again.
         Since -440 the desktop writes moves first, so a move with a desktop-minted id (lsRecordMove "m"+base-36 time, a split's
         "...a"/"...b", a plan sale "m"+time) created within _LS_SAME_SAVE_MS after its herd row is that legacy same-save case and is
         already in the count. A phone move ("m_c...") or any other id is still applied however soon it lands. */
      if(_LS_DESKTOP_ID.test(String(m.local_id||''))){ var _gap=Date.parse(m.created_at)-Date.parse(saved); if(isFinite(_gap) && _gap<=_LS_SAME_SAVE_MS) return; }
      var q = parseInt(m.qty,10)||0; if(q<=0) return;
      var signed = _LS_ADDS[reason] ? q : -q;
      var o = out[hid] || (out[hid] = { delta:0, n:0, cls:{} });
      o.delta += signed; o.n++;
      if(m.cls) o.cls[String(m.cls)] = (o.cls[String(m.cls)]||0) + signed;
      /* The ear tags that left are read from every move by _lsAnimalsOnFarm (-409), not from these. */
    });
    return out;
  }
  function _lsTagKey(t){ return String(t||'').replace(/\s+/g,'').toUpperCase(); }
  /* -409 (B10I item 3): EVERY "ID ..." part of the note, not only the first - a note the farmer began
     "ID checked at mart" put its own words where the tags were looked for, and the sold animal stayed on
     the list. Only things that read as tags count (UK + 6 or more digits, spaces stripped), so the
     farmer's words never become one. The phone's tagsInNote (de6de79) reads it the same way. */
  function _lsTagsInNote(note){
    var re = /(?:^|\u00b7\s*)ID\s+([^\u00b7]+)/g, x, out = [], s = String(note||'');
    while((x = re.exec(s))){
      x[1].split(/[,;]/).forEach(function(t){ var k=_lsTagKey(t); if(/^UK\d{6,}/.test(k) && out.indexOf(k)<0) out.push(k); });
    }
    return out;
  }
  /* A calendar date as YYYY-MM-DD from a server row ("2026-10-15", an ISO stamp) or the desktop's
     own "15 Oct 2026"; '' when unreadable. */
  function _lsISO(d){
    var t=String(d||'').trim(); if(!t) return '';
    if(/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0,10);
    var m=t.match(/^(\d{1,2})\s+([A-Za-z]{3})[A-Za-z.]*\s+(\d{4})$/);
    if(m){ var mi=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(m[2].toLowerCase()); if(mi>=0) return m[3]+'-'+String(mi+1).padStart(2,'0')+'-'+String(m[1]).padStart(2,'0'); }
    return '';
  }
  /* -409 (B10I item 3): a tag is for life - the LATEST move naming it wins. For each tag, the latest
     move that took it off the farm (a sale, death, theft) against the latest that brought it back (a
     purchase naming it, or the animal's row being made after the sale - a bought-back animal added
     again). Moves are {reason, date, note} (app or server shape). Returns {off:{tag:date}, back:{tag:date}}.
     Same rule as the phone's onFarm (cdc13d2). */
  function _lsTagMoves(moves){
    var off={}, back={}, offAt={};
    (moves||[]).forEach(function(m){
      if(!m) return;
      var reason=String(m.reason||''), isOn=(reason==='bought'||reason==='moved_in'), isOff=!_LS_ADDS[reason] && !_LS_NEUTRAL[reason] && !!reason;
      if(!isOn && !isOff) return;
      var d=_lsISO(m.move_date!=null?m.move_date:m.date); if(!d) return;
      var map=isOn?back:off, at=String(m.created_at||'');
      _lsTagsInNote(m.note).forEach(function(k){
        if(!map[k] || d>map[k]){ map[k]=d; if(isOff){ if(at) offAt[k]=at; else delete offAt[k]; } }
        else if(isOff && d===map[k] && at && offAt[k] && at>offAt[k]) offAt[k]=at;
      });
    });
    return { off:off, back:back, offAt:offAt };
  }
  /* Is this animal still on the farm, given _lsTagMoves? a = {tag, dob, created_at|createdAt}. */
  function _lsTagOnFarm(st, a){
    var k=_lsTagKey(a&&a.tag), d=st.off[k];
    if(!k || !d) return true;
    var dob=_lsISO(a.dob); if(dob && d<dob) return true;            // a move before it was born is not about it
    /* Made after the sale: against the moment the sale was RECORDED when the row says (a farmer setting
       up today who back-dates last week's sale must not see the animal kept), else the sale's date. */
    var b=st.back[k], madeAt=String(a.created_at||a.createdAt||''), at=st.offAt&&st.offAt[k];
    var madeAfter = at ? (!!madeAt && madeAt>at) : (!!_lsISO(madeAt) && _lsISO(madeAt)>d);
    return (!!b && b>d) || madeAfter;
  }
  /* The animals still on the farm, from ALL the moves (not only the ones the herd count has not caught
     up with): a sale the stored count already holds still keeps its animal off the list, so
     _lsSyncHerd's ratchet (qty = number of tagged animals) can never put the head back on a later load. */
  function _lsAnimalsOnFarm(animals, moves){
    var st=_lsTagMoves(moves);
    return (animals||[]).filter(function(a){ return _lsTagOnFarm(st, a); });
  }

  /* Counts a move this device had not seen into a herd it holds. Shared by the load and (-484) by a save. */
  function _lsFold(h, p){
      var stored=Number(h.qty)||0, derived=Math.max(0, stored+p.delta);
      if(derived===stored) return null;
      var was=_lsCountOf(h);
      h.qty=derived;
      if(h.classes){
        Object.keys(p.cls).forEach(function(k){
          var d=p.cls[k]; if(!d) return;
          var c=null;
          for(var i=0;i<h.classes.length;i++){ if(String(h.classes[i].k)===k){ c=h.classes[i]; break; } }
          /* -441: a class the phone adds is worth what a head of the herd already is (sell, else its classes' value per head), not £0 */
          if(!c){ if(d<=0) return; var _pv=Number(h.sell)||0; if(!(_pv>0)){ var _n=0,_s=0; h.classes.forEach(function(x){ var xn=Number(x.n)||0, xv=Number(x.v)||0; if(xn>0&&xv>0){ _n+=xn; _s+=xn*xv; } }); _pv=_n>0?Math.round(_s/_n*100)/100:0; } c={k:k,n:0,v:_pv}; h.classes.push(c); }
          c.n=Math.max(0,(Number(c.n)||0)+d);
        });
      }
      _lsCounted(h, was);
      return { herd:h.id, name:h.name||'', type:h.type||'', stored:stored, derived:derived, moves:p.n };
  }
  /* -485: counting another device's move into a herd is not an edit made here. The remembered rows move by the same number of head, so the
     herd is not sent for it, and a save made for another reason still asks for the moves recorded since. When such a herd IS sent, its
     whole class split goes with it (_lsFolded), because the server's class counts do not hold the move yet. */
  var _lsFolded=Object.create(null), _lsFoldPrev=null;
  function _lsCountOf(h){ var o={ qty:Number(h.qty)||0, cls:Object.create(null) }; (h.classes||[]).forEach(function(c){ o.cls[String(c.k)]=Number(c.n)||0; }); return o; }
  function _lsCounted(h, was){
    var fid=farm.active(), id=String(h.id), now=_lsCountOf(h);
    var shift=function(table, key, col, d){ var t=_SRV[table], k=_srvKey(table,key); if(!t || k==null || !d) return;
      [t.rows, t.echo].forEach(function(m){ if(m && m[k]){ var c={}; c[col]=Math.max(0,(Number(m[k][col])||0)+d); m[k]=Object.assign({}, m[k], c); } }); };
    shift('herds', {farm_id:fid,local_id:id}, 'qty', now.qty-was.qty);
    Object.keys(now.cls).forEach(function(c){ shift('herd_classes', {farm_id:fid,herd_local_id:id,class_key:c}, 'count', now.cls[c]-(was.cls[c]||0)); });
    _lsFolded[fid+'|'+id]=1;
  }
  /* -484: the phone recorded a birth or a sale while this page was open. Saving that herd from here would stamp it as edited after the
     move, and the next load would take the move as already counted. So read the moves made since this device last saw the herd and count
     them in first. A herd whose count was typed over by hand is left as typed: that is the farmer's own count. */
  async function _lsCatchMoves(stls, hrows, newMoves, fid){
    var held=(_SRV.herds && _SRV.herds.rows) || _PRIME.herds || {}, ask=[], since=null;   /* _PRIME: a save of what was typed offline, before anything has loaded */
    hrows.forEach(function(r){ var m=held[_srvKey('herds',r)]; if(!m || !m.updated_at || !(newMoves[r.local_id] || (Number(m.qty)||0)===(Number(r.qty)||0))) return; ask.push(m); if(!since || m.updated_at<since) since=m.updated_at; });
    if(!ask.length) return false;
    try{
      const q=await selectAll(function(){ return client().from('livestock_moves').select('*').eq('farm_id',fid).in('herd_local_id',ask.map(function(m){ return m.local_id; })).gt('created_at',since).order('created_at'); });
      if(q.error || !q.data || !q.data.length) return false;
      var mine=Object.create(null); (stls.moves||[]).forEach(function(m){ if(m) mine[String(m.id)]=1; });
      var seen=(_SRV.livestock_moves && _SRV.livestock_moves.rows) || {}, fresh=q.data.filter(function(r){ return !mine[r.local_id] && !(_srvKey('livestock_moves',r) in seen); });
      if(!fresh.length) return false;
      var pend=_lsPendingMoves(ask, fresh), any=false;
      (stls.herd||[]).forEach(function(h){ var p=pend[String(h.id)]; if(!p || !p.delta) return; var f=_lsFold(h,p); if(f){ any=true; stls._stockRecon=(stls._stockRecon||[]).concat([f]); } });
      stls.moves=fresh.map(moveFromDb).reverse().concat(stls.moves||[]); _srvWrote('livestock_moves', fresh);
      return any;
    }catch(e){ return false; }
  }
  /* opt.peek: a background look that lays nothing over the herds, so it must not move the memory they are compared with (-485) */
  load.livestock = async function(farmId, opt){
    farmId = farmId || farm.active(); const peek=!!(opt && opt.peek), note=peek?function(){}:_srvNote, noteNew=peek?_srvSeenNew:_srvNote;
    const [cp,hd,hc,bm,mv,tr,an,he] = await Promise.all([
      selectAll(() => client().from('livestock_fields').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('herds').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('herd_classes').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('livestock_benchmarks').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('livestock_moves').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('livestock_treatments').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('animals').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('livestock_health').select('*').eq('farm_id',farmId).order('created_at',{ascending:false}))
    ]);
    for(const r of [cp,hd,hc,bm,mv,tr,an,he]) if(r.error) throw r.error;
    if(!peek){ _lsSnap=null; if(!_lsFoldPrev) _lsFoldPrev=_lsFolded; _lsFolded=Object.create(null); }   /* -484: the next save is worked out against this load */
    note('livestock_fields', cp.data);          note('herds', hd.data);
    note('herd_classes', hc.data);              note('livestock_benchmarks', bm.data);
    noteNew('livestock_moves', mv.data);        noteNew('livestock_treatments', tr.data);
    noteNew('animals', an.data);                noteNew('livestock_health', he.data);
    var byHerd={};
    (hc.data||[]).forEach(function(r){ (byHerd[r.herd_local_id]=byHerd[r.herd_local_id]||[]).push({k:r.class_key,n:Number(r.count)||0,v:Number(r.class_value)||0}); });
    var herds=(hd.data||[]).map(function(r){ var h=herdFromDb(r); var cs=byHerd[r.local_id]; if(cs&&cs.length) h.classes=cs; return h; });
    var benchmarks={}; (bm.data||[]).forEach(function(r){ benchmarks[r.bench_key]=Number(r.bench_value); });
    /* Moves recorded since this herd's counts were last written - from the phone at a gate, or from
       another computer. Fold them in so the number on screen is the number the ledger supports, and
       hand back what changed so the farmer is told rather than quietly shown a different figure.
       (SA's mobile Phase 0, step 4 - the UK desktop never had it, so a phone's birth or sale never
       reached a UK herd count.) */
    var _lsPend=_lsPendingMoves(hd.data, mv.data), _lsRecon=[];
    herds.forEach(function(h){
      var p=_lsPend[String(h.id)];
      if(peek || !p) return;
      if(!p.delta) return;
      var _f=_lsFold(h,p); if(_f) _lsRecon.push(_f);
    });
    /* The animals a sale or death took off the farm, by ear tag - the latest move naming a tag wins
       (-409: a tag is for life; a sale then a later purchase of the same tag keeps the animal). */
    var _onRows=_lsAnimalsOnFarm(an.data||[], mv.data||[]), animalsOff=[];
    (an.data||[]).forEach(function(r){ if(_onRows.indexOf(r)<0) animalsOff.push(r.local_id); });
    var animalsOffRows=(an.data||[]).filter(function(r){ return animalsOff.indexOf(r.local_id)>=0; }).map(animalFromDb);   /* release 3: what a phone sale took off, so the sale can keep it */
    var animals=_onRows.map(animalFromDb);
    // Breeding — queried separately & resiliently: a farm whose Supabase hasn't run the
    // livestock_breeding migration must still load all its other livestock data.
    var breedings=[];
    try{ var bd=await selectAll(() => client().from('livestock_breedings').select('*').eq('farm_id',farmId).order('created_at')); if(!bd.error){ note('livestock_breedings', bd.data); breedings=(bd.data||[]).map(breedingFromDb);
        /* -491: until the column is there, this device keeps its own singles and twins while they still add up to the saved in lamb count */
        if(!CAN_BREED_LITTER){ var _lb=(global.ST_LS && global.ST_LS.breedings)||[]; breedings.forEach(function(b){ var m=_lb.filter(function(x){ return x && String(x.id)===String(b.id); })[0], l=m && _litterOk(m.litter); if(l && l.s+l.t+l.r+l.q===b.inCalf) b.litter=l; }); } } }
    catch(e){ /* table not migrated yet — ignore */ }
    /* Medicine B1: null (not []) when the tables are not there, so the device keeps its own copy.
       B4 (-480): the four medicine tables are asked for together, one round trip, not four one after another
       (uk-b9-400: at most 6 round trips from the token to the figures). */
    var medBuys=null, medDisposals=null, vetVisits=null, vetReviews=null;
    var _medQ=function(t){ return selectAll(() => client().from(t).select('*').eq('farm_id',farmId).order('created_at',{ascending:false})).catch(function(e){ return {error:e}; }); };
    var _med=await Promise.all([
      CAN_MED_B1?_medQ('livestock_med_buys'):null, CAN_MED_B1?_medQ('livestock_med_disposals'):null,
      CAN_MED_B4?_medQ('livestock_vet_visits'):null, CAN_MED_B4?_medQ('livestock_vet_reviews'):null,
      CAN_LS_R2?_medQ('livestock_weights'):null, CAN_LS_R2?_medQ('livestock_births'):null,
      CAN_LS_R3?_medQ('livestock_sold'):null, CAN_LS_R3?_medQ('livestock_sheets'):null,
      CAN_LS_R4?_medQ('livestock_tags'):null ]);
    /* weights and calvings: null when the tables did not answer, so the device keeps its own copy */
    var lsW=null, lsB=null, _w=_med[4], _b=_med[5];
    if(_w && !_w.error){ noteNew('livestock_weights', _w.data); lsW=(_w.data||[]).map(lsWeightFromDb); } else if(_w) console.warn('weights load', _w.error);
    if(_b && !_b.error){ noteNew('livestock_births', _b.data); lsB=(_b.data||[]).map(lsBirthFromDb); } else if(_b) console.warn('calving book load', _b.error);
    /* sold animals and kill sheets belong together, so both answer or this device keeps its own */
    var lsS=null, lsK=null, _so=_med[6], _ks=_med[7];
    if(_so && _ks && !_so.error && !_ks.error){ noteNew('livestock_sold', _so.data); noteNew('livestock_sheets', _ks.data); lsS=(_so.data||[]).map(lsSoldFromDb); lsK=(_ks.data||[]).map(lsSheetFromDb); } else if(_so) console.warn('sales load', _so.error||(_ks&&_ks.error));
    var lsT=null, _tg=_med[8]; if(_tg && !_tg.error){ noteNew('livestock_tags', _tg.data); lsT=(_tg.data||[]).map(lsTagFromDb); } else if(_tg) console.warn('tags load', _tg.error);
    var _live=function(x){ return !x.removedAt; }, _gone=function(x){ return !!x.removedAt; };
    if(CAN_MED_B1){ try{
      var mb=_med[0], md=_med[1];
      if(mb && md && !mb.error && !md.error){ note('livestock_med_buys', mb.data); note('livestock_med_disposals', md.data); medBuys=(mb.data||[]).map(medBuyFromDb); medDisposals=(md.data||[]).map(medDispFromDb); }
      else console.warn('medicine cabinet load', (mb&&mb.error)||(md&&md.error));
    }catch(e){ console.warn('medicine cabinet load', e); } }
    /* Medicine B4: vet visits and signed reviews; null when the tables are not there (the device keeps its copy) */
    if(CAN_MED_B4){ try{
      var vv=_med[2], vr=_med[3];
      if(vv && vr && !vv.error && !vr.error){ note('livestock_vet_visits', vv.data); note('livestock_vet_reviews', vr.data); vetVisits=(vv.data||[]).map(vetVisitFromDb); vetReviews=(vr.data||[]).map(vetReviewFromDb); }
    }catch(e){ console.warn('vet visits load', e); } }
    /* The table is livestock_fields, matching the app property `fields`. Renaming the
       column would need a migration for no benefit, so the mapping happens here. */
    return { fields:(cp.data||[]).map(campFromDb), herds:herds, benchmarks:benchmarks,
             moves:(mv.data||[]).map(moveFromDb),
             /* A removed treatment is held apart, so every hold, total and register that reads
                ST_LS.treatments is right without knowing removal exists (the phone does the same). */
             treatments:(tr.data||[]).filter(function(r){ return !r.removed_at; }).map(treatFromDb),
             removedTreatments:(tr.data||[]).filter(function(r){ return !!r.removed_at; }).map(treatFromDb),
             animals:animals, health:(he.data||[]).map(healthFromDb), breedings:breedings,
             stockRecon:_lsRecon, animalsOff:animalsOff, medBuys:medBuys, medDisposals:medDisposals, vetVisits:vetVisits, vetReviews:vetReviews,
             weights:lsW&&lsW.filter(_live), weightsOff:lsW&&lsW.filter(_gone), births:lsB&&lsB.filter(_live), birthsOff:lsB&&lsB.filter(_gone), tags:lsT&&lsT.filter(_live), tagsOff:lsT&&lsT.filter(_gone), tagsRaw:(peek&&lsT)?_tg.data:null,
             sold:lsS&&lsS.filter(_live), soldOff:lsS&&lsS.filter(_gone), sheets:lsK&&lsK.filter(_live), sheetsOff:lsK&&lsK.filter(_gone), salesRaw:(peek&&lsS)?[_so.data,_ks.data]:null, animalsOffRows:animalsOffRows };
  };

  /* ---- FUEL ISSUES (diesel rebate logbook) ---------------------------------
     One row per machine per week. Append-only in practice, but re-saving a week
     replaces that week's rows client-side, so upsert on (farm_id, local_id). */
  function fuelToDb(f,fid){ return { farm_id:fid, local_id:String(f.id),
      issue_date:f.date||null, asset_local_id:(f.asset!=null)?String(f.asset):null,
      machine:f.machine||null, litres:(f.litres!=null)?Number(f.litres):null,
      activity:f.activity||null, act_key:f.actKey||null,
      qualifies:(f.qualifies!=null)?!!f.qualifies:null }; }
  function fuelFromDb(r){ return { id:r.local_id, date:r.issue_date||'',
      asset:_numIf(r.asset_local_id), machine:r.machine||'',
      litres:Number(r.litres)||0, activity:r.activity||'', actKey:r.act_key||'',
      qualifies:!!r.qualifies }; }
  load.fuel = async function(farmId){
    farmId=farmId||farm.active();
    const r=await selectAll(() => client().from('fuel_issues').select('*').eq('farm_id',farmId).order('issue_date',{ascending:false}));
    if(r.error) throw r.error;
    _fuelSnap=null; _srvSeenNew('fuel_issues', r.data);   /* -485: only ever merged into the device's own */
    return (r.data||[]).map(fuelFromDb);
  };
  var _fuelSnap=null;
  const fuel = {
    async saveAll(issues){
      issues=issues||[]; const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify(issues); if(snap===_fuelSnap) return;
      if(issues.length){
        let e=null; try{ await _sendChanged('fuel_issues', issues.map(function(f){ return fuelToDb(f,fid); })); }catch(x){ e=x||{}; }
        if(e){ console.warn('Fuel log not saved online yet — run removal_certificate_schema.sql in Supabase. ('+(e.message||e)+')'); return false; }
      }
      _fuelSnap=snap; return true;
    },
    /* -484: logging a week again replaces its entries. The old ones stayed on the server and came back beside the new ones. */
    async remove(ids){ const fid=farm.active(); ids=(ids||[]).map(String); if(!fid||!ids.length) return true;
      for(let i=0;i<ids.length;i+=200){ const part=ids.slice(i,i+200), e=(await client().from('fuel_issues').delete().eq('farm_id',fid).in('local_id',part)).error; if(e) throw e; _srvForgetRows('fuel_issues','local_id',part); }
      _fuelSnap=null; return true; }
  };

  /* ══ RAINFALL-UK-SYNC-BEGIN ══════════════════════════════════════════════
     The rain book: gauges and readings, on the save lanes like every other
     writer (-320 onwards).  Readings are append-mostly and each one's id IS its
     gauge and day, so a correction overwrites its own row and nothing is ever
     deleted to be re-inserted.  Only rows that changed since this device last
     sent them go out.  Satellite and official-gauge figures are never stored
     on the server: only what a person read. */
  function rainGaugeToDb(g,fid){ return { farm_id:fid, local_id:String(g.id), name:g.name||null, where_at:g.where||null,
      is_default:!!g.isDefault, link_type:(g.link&&g.link.type)||null, link_local_id:(g.link&&g.link.id!=null)?String(g.link.id):null }; }
  function rainGaugeFromDb(r){ var g={ id:r.local_id, name:r.name||'', where:r.where_at||'', isDefault:!!r.is_default, link:{} };
    if(r.link_type){ g.link={ type:r.link_type }; if(r.link_local_id) g.link.id=r.link_local_id; } return g; }
  function rainReadToDb(x,fid){ return { farm_id:fid, local_id:String(x.id), read_date:String(x.date).slice(0,10),
      gauge_local_id:x.gaugeId?String(x.gaugeId):'farm', mm:Math.round((Number(x.mm)||0)*10)/10, source:'gauge',
      read_by:x.by||null, note:x.note||null }; }
  function rainReadFromDb(r){ return { id:r.local_id, date:String(r.read_date||'').slice(0,10), gaugeId:r.gauge_local_id||'farm',
      mm:Number(r.mm)||0, src:'gauge', by:r.read_by||'', note:r.note||'' }; }
  /* The tables not being there yet (migration not run) is not a failure to retry for ever. */
  function _rainMissing(e){ var c=e&&e.code; return c==='42P01'||c==='PGRST205'||/does not exist|schema cache/i.test(String((e&&e.message)||'')); }
  var _rainSent=Object.create(null), _rainGSent=Object.create(null);
  /* ── The housing log (Rainfall Tier 1, D21): when stock were turned out, housed or
     buffer fed.  Same pattern as the readings: an id is its day, herd and event, so
     a correction overwrites its own row; removals ride in state.goneHousing and go
     after the upserts; only rows that changed since this device last sent them go. */
  function houseToDb(x,fid){ return { farm_id:fid, local_id:String(x.id), herd_local_id:x.herd?String(x.herd):'all',
      event:x.ev, event_date:String(x.date).slice(0,10), note:x.note||null }; }
  function houseFromDb(r){ return { id:r.local_id, herd:r.herd_local_id||'all', ev:r.event, date:String(r.event_date||'').slice(0,10), note:r.note||'' }; }
  var _houseSent=Object.create(null), _houseWarned=false;
  async function _houseSave(state,fid){
    var own=(state.housing||[]).filter(function(x){ return x && x.id && x.date && x.ev; });
    var rows=[]; own.forEach(function(x){ var row=houseToDb(x,fid), j=JSON.stringify(row); if(_houseSent[x.id]!==j) rows.push([x.id,j,row]); });
    var have=Object.create(null); own.forEach(function(x){ have[String(x.id)]=1; });
    var gone=(state.goneHousing||[]).map(String).filter(function(id){ return !have[id]; });
    if(!rows.length && !gone.length) return true;
    if(rows.length){
      const e=(await client().from('livestock_housing').upsert(rows.map(function(t){ return t[2]; }),{onConflict:'farm_id,local_id'})).error;
      if(e){ if(_rainMissing(e)){ if(!_houseWarned){ _houseWarned=true; console.warn('Housing log not saved online yet — run tools/uk-rainfall-t1-schema.sql in Supabase.'); } return false; } throw e; }
      rows.forEach(function(t){ _houseSent[t[0]]=t[1]; });
    }
    if(gone.length){
      const e2=(await client().from('livestock_housing').delete().eq('farm_id',fid).in('local_id',gone)).error;
      if(e2){ if(_rainMissing(e2)) return false; throw e2; }
      var done=Object.create(null); gone.forEach(function(id){ done[id]=1; delete _houseSent[id]; });
      state.goneHousing=(state.goneHousing||[]).filter(function(id){ return !done[String(id)] && !have[String(id)]; });
    }
    return true;
  }
  load.rainfall = async function(farmId){
    farmId=farmId||farm.active();
    /* -400 (B9): the gauges, the readings and the housing log in ONE round trip, not three in a
       row (each a paged read - it was the longest chain of the whole sign-in load). Applied in the
       same order as before, with the same rules: a missing rain table means "no rain book here";
       the housing log is never fatal. */
    const _rg=await Promise.all([
      selectAll(() => client().from('rainfall_gauges').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('rainfall_readings').select('*').eq('farm_id',farmId).order('read_date',{ascending:false})),
      selectAll(() => client().from('livestock_housing').select('*').eq('farm_id',farmId)).catch(function(e){ return { data:null, error:e||{} }; })
    ]);
    const g=_rg[0], r=_rg[1], hh=_rg[2];
    if(g.error){ if(_rainMissing(g.error)) return null; throw g.error; }
    if(r.error){ if(_rainMissing(r.error)) return null; throw r.error; }
    var gauges=(g.data||[]).map(rainGaugeFromDb), log=(r.data||[]).map(rainReadFromDb);
    /* What the server holds is what this device need not send again. */
    gauges.forEach(function(x){ _rainGSent[x.id]=JSON.stringify(rainGaugeToDb(x,farmId)); });
    log.forEach(function(x){ _rainSent[x.id]=JSON.stringify(rainReadToDb(x,farmId)); });
    var housing=null;
    try{ if(hh && !hh.error){ housing=(hh.data||[]).map(houseFromDb); housing.forEach(function(x){ _houseSent[x.id]=JSON.stringify(houseToDb(x,farmId)); }); } }catch(e){}
    return { gauges:gauges, log:log, housing:housing };
  };
  const rain = {
    async saveAll(state){
      state=state||global.ST_RAIN; if(!state) return; const fid=farm.active(); if(!fid) return;
      /* The housing log rides the rain lane; a project without its table keeps the rain book saving. */
      try{ await _houseSave(state,fid); }catch(eH){ console.warn('Housing log not saved', eH); }
      var gs=(state.mode==='gauge')?(state.gauges||[]):[];
      var own=(state.log||[]).filter(function(x){ return x && x.src!=='sat' && x.id && x.date; });
      var gRows=[], rRows=[];
      gs.forEach(function(x){ var row=rainGaugeToDb(x,fid), j=JSON.stringify(row); if(_rainGSent[x.id]!==j) gRows.push([x.id,j,row]); });
      own.forEach(function(x){ var row=rainReadToDb(x,fid), j=JSON.stringify(row); if(_rainSent[x.id]!==j) rRows.push([x.id,j,row]); });
      /* Removals ride in the book itself (state.gone), so one that could not reach the
         server is sent again by the next save or the catch-up, never forgotten; an id
         that is back in the book (re-logged) is not deleted. They go AFTER the upserts. */
      var have=Object.create(null); own.forEach(function(x){ have[String(x.id)]=1; });
      var gone=(state.gone||[]).map(String).filter(function(id){ return !have[id]; });
      var gGone=(state.goneGauges||[]).map(String).filter(function(id){ return !gs.some(function(g){ return String(g.id)===id; }); });
      if(!gRows.length && !rRows.length && !gone.length && !gGone.length){ if(state.gone&&state.gone.length) state.gone=[]; return true; }
      const warn='Rainfall not saved online yet — run tools/uk-rainfall-schema.sql in Supabase.';
      if(gRows.length){
        const e=(await client().from('rainfall_gauges').upsert(gRows.map(function(t){ return t[2]; }),{onConflict:'farm_id,local_id'})).error;
        if(e){ if(_rainMissing(e)){ console.warn(warn+' ('+(e.message||e)+')'); return false; } throw e; }
        gRows.forEach(function(t){ _rainGSent[t[0]]=t[1]; });
      }
      for(var i=0;i<rRows.length;i+=500){
        var chunk=rRows.slice(i,i+500);
        const e2=(await client().from('rainfall_readings').upsert(chunk.map(function(t){ return t[2]; }),{onConflict:'farm_id,local_id'})).error;
        if(e2){ if(_rainMissing(e2)){ console.warn(warn+' ('+(e2.message||e2)+')'); return false; } throw e2; }
        chunk.forEach(function(t){ _rainSent[t[0]]=t[1]; });
      }
      for(var j=0;j<gone.length;j+=200){
        var part=gone.slice(j,j+200);
        const e3=(await client().from('rainfall_readings').delete().eq('farm_id',fid).in('local_id',part)).error;
        if(e3){ if(_rainMissing(e3)) return false; throw e3; }
        var done=Object.create(null); part.forEach(function(id){ done[id]=1; delete _rainSent[id]; });
        state.gone=(state.gone||[]).filter(function(id){ return !done[String(id)] && !have[String(id)]; });
      }
      if(state.gone&&state.gone.length) state.gone=state.gone.filter(function(id){ return !have[String(id)]; });
      for(var k=0;k<gGone.length;k++){
        if(!(await _rainRemoveGauge(gGone[k]))) return false;   /* raw: the lane is already held by this save */
        var gid=gGone[k]; state.goneGauges=(state.goneGauges||[]).filter(function(x){ return String(x)!==gid; });
      }
      return true;
    },
    /* Readings whose ids moved (a change of tracking mode). Queued after the save
       that wrote their replacements, in the same lane. */
    async remove(ids){
      const fid=farm.active(); if(!fid) return; ids=(ids||[]).map(String); if(!ids.length) return true;
      for(var i=0;i<ids.length;i+=200){
        var part=ids.slice(i,i+200);
        const e=(await client().from('rainfall_readings').delete().eq('farm_id',fid).in('local_id',part)).error;
        if(e){ if(_rainMissing(e)) return false; throw e; }
        part.forEach(function(id){ delete _rainSent[id]; });
      }
      return true;
    },
    /* A removed gauge takes its readings with it, on the server too. */
    async removeGauge(gid){ return _rainRemoveGauge(gid); }
  };
  async function _rainRemoveGauge(gid){
      const fid=farm.active(); if(!fid||!gid) return;
      const e=(await client().from('rainfall_readings').delete().eq('farm_id',fid).eq('gauge_local_id',String(gid))).error;
      if(e){ if(_rainMissing(e)) return false; throw e; }
      const e2=(await client().from('rainfall_gauges').delete().eq('farm_id',fid).eq('local_id',String(gid))).error;
      if(e2){ if(_rainMissing(e2)) return false; throw e2; }
      Object.keys(_rainSent).forEach(function(id){ if(/-/.test(id) && id.slice(id.indexOf('-')+1)===String(gid)) delete _rainSent[id]; });
      delete _rainGSent[String(gid)];
      return true;
  }
  /* ══ RAINFALL-UK-SYNC-END ══ */

  /* ---- STATUTORY DOCUMENTS -------------------------------------------------
     Removal certificates now; spray records and payslips later, hence a domain
     of its own rather than hanging off livestock. Append-only and immutable:
     a correction issues a NEW number and supersedes the old, so nothing here
     is ever updated in place except the status flip on being superseded. */
  function docToDb(d,fid){ return { farm_id:fid, local_id:String(d.no), doc_type:d.doc_type||d.type||'MD',
      doc_no:d.no||null, status:d.status||'issued', issued_at:d.issuedAt||null, doc_date:d.date||null,
      move_local_id:d.moveId?String(d.moveId):null, supersedes:d.supersedes||null,
      superseded_by:d.supersededBy||null, snapshot:d.snap||null }; }
  function docFromDb(r){ var d={ no:r.doc_no||r.local_id, type:r.doc_type||'MD', status:r.status||'issued',
      issuedAt:r.issued_at||'', date:r.doc_date||'', moveId:r.move_local_id||null };
    if(r.supersedes) d.supersedes=r.supersedes;
    if(r.superseded_by) d.supersededBy=r.superseded_by;
    if(r.snapshot){ try{ d.snap=(typeof r.snapshot==='string')?JSON.parse(r.snapshot):r.snapshot; }catch(e){ d.snap={}; } }
    return d; }
  /* ---- CATEGORY RULES ------------------------------------------------------
     "Anything from Mole Valley is Feed." The engine lives in index-uk.html and has
     always worked; it just had nowhere to put the rules, so they stayed on the one
     machine that made them. The table was provisioned with the rest of the UK schema.

     Rules are rewritten whole on every change: there are a handful of them, order is
     part of the data (first match wins), and a diff would have to reconcile order
     anyway. sort_idx is stamped from the array position rather than trusted from the
     row. */
  function ruleToDb(r,fid,i){
    var row = { farm_id:fid, local_id:String(r.id), match_text:String(r.match||''),
                cat_name:String(r.cat||''), rule_type:r.type||null, sort_idx:i,
                created_on:r.made||null };
    /* Usage is what the rules list actually shows the farmer ("used 14 times, last
       3 Sep"). Without the columns it is left on the device rather than sent as
       null, which would read back as "never used" and erase real history. */
    if(CAN_RULE_HITS){
      row.hits       = (r.hits!=null) ? Number(r.hits)||0 : 0;
      row.last_fired = r.lastFired || null;
    }
    return row;
  }
  function ruleFromDb(r){
    var o = { id:r.local_id, match:r.match_text||'', cat:r.cat_name||'',
              type:r.rule_type||'', made:r.created_on||'' };
    if(r.hits!=null)       o.hits=Number(r.hits)||0;
    if(r.last_fired)       o.lastFired=r.last_fired;
    return o;
  }
  load.rules = async function(farmId){
    farmId=farmId||farm.active();
    if(!CAN_CAT_RULES) return null;                 // no table: caller keeps what is on the device
    const r=await selectAll(function(){ return client().from('category_rules').select('*').eq('farm_id',farmId).order('sort_idx'); });
    if(r.error) throw r.error;
    _ruleSnap=null; _srvNote('category_rules', r.data);
    return (r.data||[]).map(ruleFromDb);
  };
  var _ruleSnap=null;
  const rules = {
    async saveAll(list){
      list=list||[]; const fid=farm.active(); if(!fid || !CAN_CAT_RULES) return;
      const snap=JSON.stringify(list); if(snap===_ruleSnap) return;
      if(list.length){
        await _sendChanged('category_rules', list.map(function(r,i){ return ruleToDb(r,fid,i); }));
      }
      /* A rule removed here has to disappear on the other devices too - but only a
         rule THIS device loaded may be dropped, or a rule written elsewhere since
         would go with it. Same row memory as every other prune in this file. */
      var keepRu={}; list.forEach(function(r){ keepRu[String(r.id)]=1; });
      var goneRu=_srvGone('category_rules',keepRu,'local_id');
      if(goneRu && goneRu.length){
        const e2=(await client().from('category_rules').delete().eq('farm_id',fid).in('local_id',goneRu)).error;
        if(e2) throw e2;
        _srvForgetRows('category_rules','local_id',goneRu);
      }
      _ruleSnap=snap;
      return true;
    }
  };

  load.documents = async function(farmId){
    farmId=farmId||farm.active();
    const r=await selectAll(() => client().from('farm_documents').select('*').eq('farm_id',farmId).order('issued_at',{ascending:false}));
    if(r.error) throw r.error;
    _docSnap=null; _srvSeenNew('farm_documents', r.data);   /* -485: the page keeps its own documents */
    return (r.data||[]).map(docFromDb);
  };
  var _docSnap=null;
  const documents = {
    async saveAll(docs){
      docs=docs||[]; const fid=farm.active(); if(!fid) return;
      /* -421: the phone's rows (its HMRC marks, FILING; PERMIT) are never written from here - see above */
      var own=docs.filter(function(d){ var t=String((d && (d.doc_type||d.type))||'MD'); return !!d && t!=='FILING' && t!=='PERMIT'; });
      const snap=JSON.stringify(own); if(snap===_docSnap) return;
      if(own.length){
        let e=null; try{ await _sendChanged('farm_documents', own.map(function(d){ return docToDb(d,fid); })); }catch(x){ e=x||{}; }
        /* A missing migration must not take the whole save down with it — the
           certificate is already on the device and can be re-pushed later. */
        if(e){ console.warn('Documents not saved online yet — run removal_certificate_schema.sql in Supabase. ('+(e.message||e)+')'); return false; }
      }
      _docSnap=snap; return true;
    }
  };

  var _lsSnap=null, _lsOwed=Object.create(null);   /* -484: herds whose movement reached the server and whose own row has not yet (a save cut off half way) */
  const livestock = {
    canFixTreat(){ return CAN_TREAT_FIX; },
    canMedB1(){ return CAN_MED_B1 && CAN_TREAT_DET; },
    canMedB4(){ return CAN_MED_B1 && CAN_TREAT_DET && CAN_MED_B4; },   /* B4: cabinet amounts, opened bottles, vet visits, signed reviews */
    async saveAll(stls){
      if(!stls) return;
      const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify({c:stls.fields,h:stls.herd,b:stls.benchmarks,m:stls.moves,t:stls.treatments,rt:stls.removedTreatments,a:stls.animals,br:stls.breedings,mb:stls.medBuys,md:stls.medDisposals,vv:stls.vetVisits,vr:stls.vetReviews,w:stls.weights,wo:stls.weightsOff,bi:stls.births,bo:stls.birthsOff,so:stls.sold,sx:stls.soldOff,ks:stls.sheets,kx:stls.sheetsOff,tg:stls.tags,tx:stls.tagsOff});
      if(snap===_lsSnap) return;
      const camps=(stls.fields||[]), herds=(stls.herd||[]), bench=(stls.benchmarks||{});
      const moves=(stls.moves||[]), treats=(stls.treatments||[]), animals=(stls.animals||[]);
      await _sendChanged('livestock_fields', camps.map(function(c){return campToDb(c,fid);}));
      /* -440 (R1): the moves go up BEFORE the herds. The load-time reconcile (_lsPendingMoves) counts a move as "not in the
         stored count yet" when its created_at is after its herd row's updated_at - true for a move recorded on the phone or another
         computer, but it was also true for a move saved in the SAME save as its herd (herds first, then moves), so every reload
         applied it a second time. Moves first: a move saved with its herd is always older than the herd's write.
         Append-only log: upsert by local_id, no prune (no delete UI except animals→removeAnimal). */
      var allClasses=[]; herds.forEach(function(h){ allClasses=allClasses.concat(classRows(h,fid)); });
      var mvOut=_srvChanged('livestock_moves', moves.map(function(m){return moveToDb(m,fid);})), hcOut=_srvChanged('herd_classes', allClasses);
      /* -484: a herd goes with its own NEW movement (or the reload would count that movement twice) and with a changed class
         (the class row needs its herd on the server), even when nothing on the herd itself changed. */
      var _hMem=(_SRV.livestock_moves && _SRV.livestock_moves.rows) || {}, _hPr=_PRIME.livestock_moves || {}, withHerd=Object.create(null), withMove=Object.create(null);
      mvOut.forEach(function(r){ var k=_srvKey('livestock_moves',r); if(r.herd_local_id!=null && !(k in _hMem) && !(k in _hPr)) withHerd[r.herd_local_id]=withMove[r.herd_local_id]=1; });
      Object.keys(_lsOwed).forEach(function(k){ if(k.indexOf(fid+'|')===0) withHerd[k.slice(fid.length+1)]=1; }); Object.keys(withMove).forEach(function(k){ _lsOwed[fid+'|'+k]=1; });
      hcOut.forEach(function(r){ withHerd[r.herd_local_id]=1; });
      var _hRows=function(){ var all=herds.map(function(h){return herdToDb(h,fid);}), ch=_srvChanged('herds',all); return all.filter(function(r){ return withHerd[r.local_id] || ch.indexOf(r)>=0; }); };
      var hrows=_hRows();
      if(await _lsCatchMoves(stls, hrows, withMove, fid)){ hrows=_hRows(); allClasses=[]; herds.forEach(function(h){ allClasses=allClasses.concat(classRows(h,fid)); }); hcOut=_srvChanged('herd_classes', allClasses); hcOut.forEach(function(r){ if(!withHerd[r.herd_local_id]){ withHerd[r.herd_local_id]=1; hrows=_hRows(); } }); }
      /* -485: a herd that had another device's move counted in goes with its whole class split */
      { const inHc=Object.create(null); hcOut.forEach(function(r){ inHc[r.herd_local_id+'|'+r.class_key]=1; });
        const fold=Object.create(null); hrows.forEach(function(r){ if(_lsFolded[fid+'|'+r.local_id]) fold[r.local_id]=1; });
        if(Object.keys(fold).length) hcOut=hcOut.concat(allClasses.filter(function(r){ return fold[r.herd_local_id] && !inHc[r.herd_local_id+'|'+r.class_key]; })); }
      await _sendRows('livestock_moves', mvOut);
      if(hrows.length){
        var he=(await client().from('herds').upsert(hrows,{onConflict:'farm_id,local_id'})).error;
        if(he){
          // Likely the ages/removed/planning columns aren't migrated yet — retry without them so the base herd still syncs.
          var hstripped=hrows.map(function(r){ var c={}; for(var k in r){ if(k!=='ages'&&k!=='removed'&&k!=='in_planning'&&k!=='plan_head'&&k!=='plan_month'&&k!=='plan_classes') c[k]=r[k]; } return c; });
          const he2=(await client().from('herds').upsert(hstripped,{onConflict:'farm_id,local_id'})).error;
          if(he2) throw he2;
          _srvEcho('herds', hstripped);
          console.warn('Herd age-bands/removed/planning fields not saved online yet — run the herds alter-table in livestock_breeding_schema.sql.');
        } else _srvEcho('herds', hrows);
        hrows.forEach(function(r){ delete _lsOwed[fid+'|'+r.local_id]; });
      }
      await _sendRows('herd_classes', hcOut, 'farm_id,herd_local_id,class_key');
      hrows.forEach(function(r){ delete _lsFolded[fid+'|'+r.local_id]; });
      for(const h of herds){ var keys=(h.classes||[]).map(function(c){return c.k;});
        /* Only the classes THIS device loaded for THIS herd, so a class added
           elsewhere since is not destroyed by a tab that never saw it. Never
           loaded (goneHc null) keeps the old whole-herd replace. */
        var keepHc={}; keys.forEach(function(k){ keepHc[String(k)]=1; });
        var hidHc=String(h.id);
        var goneHc=_srvGone('herd_classes',keepHc,'class_key',function(r){ return String(r.herd_local_id)===hidHc; });
        if(goneHc && goneHc.length){
          const e=(await client().from('herd_classes').delete().eq('farm_id',fid)
                .eq('herd_local_id',hidHc).in('class_key',goneHc)).error; if(e) throw e; _srvForgetRows('herd_classes','class_key',goneHc,function(r){ return String(r.herd_local_id)===hidHc; });
        } }
      var bkeys=Object.keys(bench);
      await _sendChanged('livestock_benchmarks', bkeys.map(function(k){return {farm_id:fid,bench_key:k,bench_value:Number(bench[k])};}), 'farm_id,bench_key');
      { var keepBm={}; bkeys.forEach(function(k){ keepBm[String(k)]=1; });
        var goneBm=_srvGone('livestock_benchmarks',keepBm,'bench_key');
        if(goneBm && goneBm.length){
          const e=(await client().from('livestock_benchmarks').delete()
                .eq('farm_id',fid).in('bench_key',goneBm)).error; if(e) throw e; _srvForgetRows('livestock_benchmarks','bench_key',goneBm);
        } }
      { var trRows=treats.map(function(t){return treatToDb(t,fid);});
        (stls.removedTreatments||[]).forEach(function(t){ if(t && t.id!=null) trRows.push(treatToDb(t,fid)); });
        if(trRows.length) await _upsertSplit('livestock_treatments', trRows); }
      var arows=_srvChanged('animals', animals.map(function(a){return animalToDb(a,fid);}));
      if(arows.length){
        var ae=(await client().from('animals').upsert(arows,{onConflict:'farm_id,local_id'})).error;
        if(ae){
          // Cascading retry so an un-migrated NEWER column never throws away an OLDER one that already syncs fine.
          // Tier 2 = "Dairy fast-start" (status/due_approx/parity/weight) — the newest additions, most likely absent.
          // Tier 3 = also drop Phase-2a/2b pedigree/repro (dob/dam/sire/repro) — for a farm with no migrations at all.
          function stripKeys(rows,keys){ return rows.map(function(r){ var c={}; for(var k in r){ if(keys.indexOf(k)<0) c[k]=r[k]; } return c; }); }
          var TIER2=['status','due_approx','parity','weight'];
          var TIER3=['dob','dam','sire','repro'].concat(TIER2);
          var e2=(await client().from('animals').upsert(stripKeys(arows,TIER2),{onConflict:'farm_id,local_id'})).error;
          if(!e2){
            console.warn('Animal weight/dairy-status fields (status/due_approx/parity/weight) not saved online yet — run the newest animals alter-table in livestock_breeding_schema.sql.');
          } else {
            const e3=(await client().from('animals').upsert(stripKeys(arows,TIER3),{onConflict:'farm_id,local_id'})).error;
            if(e3) throw e3;
            console.warn('Animal pedigree/repro/weight (dob/dam/sire/repro/status/due_approx/parity/weight) not saved online yet — run the animals alter-table in livestock_breeding_schema.sql.');
          }
        } else _srvEcho('animals', arows);
      }
      // Breeding — resilient: if the migration hasn't been run, keep the rest of the save working.
      var breedings=(stls.breedings||[]), _breedErr=null;
      if(breedings.length){ try{ await _sendChanged('livestock_breedings', breedings.map(function(b){return breedingToDb(b,fid);})); }
        catch(be){ _breedErr=be; console.warn('Breeding records not saved online yet — run livestock_breeding_schema.sql in Supabase. ('+(be&&be.message||be)+')'); } }
      /* Medicine B1: the cabinet. Upsert only, never a delete (5 years, VMR reg. 20). */
      if(CAN_MED_B1){
        var _mb=(stls.medBuys||[]).filter(function(b){ return b && b.id!=null; }), _md=(stls.medDisposals||[]).filter(function(d){ return d && d.id!=null; });
        await _sendChanged('livestock_med_buys', _mb.map(function(b){return medBuyToDbP(b,fid);}));
        await _sendChanged('livestock_med_disposals', _md.map(function(d){return medDispToDbP(d,fid);}));
      }
      /* Medicine B4: vet visits and signed reviews, upsert only (5 years) */
      if(CAN_MED_B4){
        var _vv=(stls.vetVisits||[]).filter(function(v){ return v && v.id!=null; }), _vr=(stls.vetReviews||[]).filter(function(v){ return v && v.id!=null; });
        await _sendChanged('livestock_vet_visits', _vv.map(function(v){return vetVisitToDb(v,fid);}));
        await _sendChanged('livestock_vet_reviews', _vr.map(function(v){return vetReviewToDb(v,fid);}));
      }
      /* Weights and the calving book go last: if one cannot be saved, the rest already has been, and it is tried again next time. */
      if(CAN_LS_R2){ try{
        const _ok=function(d){ return /^\d{4}-\d\d-\d\d$/.test(String(d||'')); };
        await _sendChanged('livestock_weights', (stls.weights||[]).concat(stls.weightsOff||[]).filter(function(w){ return w && w.id!=null && _ok(w.on) && w.kg>0 && w.kg<=1500; }).map(function(w){ return lsWeightToDb(w,fid); }));
        await _sendChanged('livestock_births', (stls.births||[]).concat(stls.birthsOff||[]).filter(function(b){ return b && b.id!=null && _ok(b.date); }).map(function(b){ return lsBirthToDb(b,fid); }));
      }catch(we){ _breedErr=_breedErr||we; console.warn('Weights or calvings not saved online yet', we); } }
      /* Sold animals and kill sheets: the sheets first, so an animal never points at one that is not there */
      if(CAN_LS_R3){ try{
        const _okd=function(d){ return /^\d{4}-\d\d-\d\d$/.test(String(d||'')); };
        await _sendChanged('livestock_sheets', (stls.sheets||[]).concat(stls.sheetsOff||[]).filter(function(s){ return s && s.id!=null && _okd(s.on); }).map(function(s){ return lsSheetToDb(s,fid); }));
        await _sendChanged('livestock_sold', (stls.sold||[]).concat(stls.soldOff||[]).filter(function(r){ return r && r.id!=null && _okd(r.on); }).map(function(r){ return lsSoldToDb(r,fid); }));
      }catch(ke){ _breedErr=_breedErr||ke; console.warn('Sales or kill sheets not saved online yet', ke); } }
      if(CAN_LS_R4){ try{
        await _sendChanged('livestock_tags', (stls.tags||[]).concat(stls.tagsOff||[]).filter(function(t){ return t && t.id!=null && t.animal!=null && /^\d{15}$/.test(String(t.n||'')) && t.on; }).map(function(t){ return lsTagToDb(t,fid); }));
      }catch(te){ _breedErr=_breedErr||te; console.warn('Electronic tags not saved online yet', te); } }
      /* Not marked saved: the rest went, the breeding records are sent again next time. */
      if(_breedErr) throw _breedErr;
      _lsSnap=snap;
      return true;
    },
    /* -485: a move the background look brought in has been counted into its herd (index-uk.html, _aiApplyMergedMove) */
    /* release 3: the sales and kill sheets a background look just read (got.salesRaw). When they differ from this tab's, they take their place and
       count as what the server holds, or this tab would send its older copy back over them. Compared as they would be sent, whatever order the fields are in. */
    sameSales(st, ls){ var srt=function(o){ return o && typeof o==='object' ? Array.isArray(o) ? o.map(srt) : Object.keys(o).sort().reduce(function(r,k){ if(o[k]!==undefined) r[k]=srt(o[k]); return r; },{}) : o; }, one=function(to,from){ return function(r){ return JSON.stringify(srt(to(from(to(r,'x')),'x'))); }; };
      var pk=function(o){ return (o.sold||[]).concat(o.soldOff||[]).map(one(lsSoldToDb,lsSoldFromDb)).sort().join('|')+'#'+(o.sheets||[]).concat(o.sheetsOff||[]).map(one(lsSheetToDb,lsSheetFromDb)).sort().join('|'); }; return pk(st)===pk(ls); },
    takeSales(st, ls){ if(!ls || !ls.salesRaw || AI.sync.isUnsent('livestock') || this.sameSales(st, ls)) return 0; ['sold','soldOff','sheets','sheetsOff'].forEach(function(k){ st[k]=ls[k]||[]; }); _srvNote('livestock_sold', ls.salesRaw[0]); _srvNote('livestock_sheets', ls.salesRaw[1]); return 1; },
    /* release 4: a tag taken off, or put on, on another device. The server's list takes the place of this tab's, unless this tab has something not sent */
    takeTags(st, ls){ if(!ls || !ls.tagsRaw || !ls.tags || AI.sync.isUnsent('livestock')) return 0; var k=function(o){ return (o.tags||[]).concat(o.tagsOff||[]).map(function(t){ return JSON.stringify(lsTagToDb(t,'x')); }).sort().join('|'); };
      if(k(st)===k(ls)) return 0; st.tags=ls.tags; st.tagsOff=ls.tagsOff||[]; _srvNote('livestock_tags', ls.tagsRaw); return 1; },
    countOf(h){ return _lsCountOf(h); }, countedIn(h, was){ _lsCounted(h, was); },
    async addHealth(h){ const fid=farm.active(); if(!fid||!h) return; const row=healthToDb(h,fid); /* local_id has always been sent; using it on the way in too means a retry writes the dosing once (-411). */ const q=(row.local_id!=null&&row.local_id!=='')?client().from('livestock_health').upsert(row,{onConflict:'farm_id,local_id'}):client().from('livestock_health').insert(row); const e=(await q).error; if(e) throw e; return true; },
    async removeAnimal(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('animals').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('animals','local_id',[String(localId)]); _lsSnap=null; return true; },
    /* -438-sus5r (U18): a "Register correction" is an ordinary movement and can be deleted, which puts the count back. Moves are
       append-only in saveAll (no prune), so the one the farmer deletes is removed here by key. */
    /* -491: a birth line taken out of a shared one is newer than its herd row, which would read as "not counted yet"; the herd is sent again */
    resendHerd(localId){ _srvForgetRows('herds','local_id',[String(localId)]); },
    /* -500: the tagged animals a death or sale took off, for taking it back after a reload (the list lives on this screen only until then). The database
       keeps every deleted record for 180 days: the ones of this group, noted at the moment this entry was saved, and never more than it took.
       [] = none had a tag. null = could not ask, or cannot tell which. */
    async removedWith(mv){ const fid=farm.active(); if(!fid||!mv||mv.id==null) return null;
      try{ const got=await Promise.all([ selectAll(function(){ return client().from('livestock_moves').select('local_id,herd_local_id,cls,created_at').eq('farm_id',fid).eq('herd_local_id',String(mv.herd)).order('id'); }),
          selectAll(function(){ return client().from('uk_deleted_rows').select('local_id,was,deleted_at').eq('farm_id',fid).eq('table_name','animals').order('id'); }) ]);
        if(got[0].error||got[1].error) return null;
        const M=got[0].data||[], me=String(mv.id); if(!M.some(function(m){ return String(m.local_id)===me; })) return null;
        /* each removed animal goes with the last entry saved before it (or in the few seconds after, a death takes the animal off first); naming the
           animals after a sale can take a few minutes */
        const L=(got[1].data||[]).filter(function(x){ if(!x.was || String(x.was.herd_local_id)!==String(mv.herd) || (mv.cls && x.was.cls && x.was.cls!==mv.cls)) return false;
          const t=Date.parse(x.deleted_at); let last=t-6e5, mine=false; M.forEach(function(m){ const c=Date.parse(m.created_at); if(c<=t+5000 && c>last){ last=c; mine=String(m.local_id)===me; } }); return mine; });
        return L.length>(+mv.qty||0) ? null : L.map(function(x){ return animalFromDb(x.was); }); }catch(e){ return null; } },
    async removeMove(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('livestock_moves').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('livestock_moves','local_id',[String(localId)]); _lsSnap=null; return true; },
    async removeHerd(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('herds').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('herds','local_id',[String(localId)]); _srvForgetRows('herd_classes','herd_local_id',[String(localId)]); _lsSnap=null; return true; },
    async removeCamp(localId){ const fid=farm.active(); if(!fid||localId==null) return; const e=(await client().from('livestock_fields').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; _srvForgetRows('livestock_fields','local_id',[String(localId)]); _lsSnap=null; return true; }
  };

  // ---- CROPS (lands, events, inputs) — 3b-i --------------------------------
  // ST_CROP is source of truth; DB mirrors it. Land ids stay as local_id text
  // so 'crop:<type>' tags + crop profit (keyed off land.crop/yields) keep working.
  // Lands edit-in-place (upsert); events/inputs append-only (upsert, no prune —
  // no delete UI). Config (prices/compliance/season) is 3b-ii.
  /* The four spray fields both tables share. buffer is {k, m, stars, dose, ww, by}:
     k and m are columns (DAERA's "Buffer Zone Applied" is a number), the LERAP details a
     jsonb, present only for a reduced buffer. */
  function _nxToDb(x, row){
    var b=x.buffer||null;
    row.bbch=x.bbch||null; row.method=x.method||null; row.eamu=x.eamu||null;
    row.buffer_kind=(b&&b.k)||null; row.buffer_m=(b&&b.m!=null&&b.m!=='')?Number(b.m):null;
    row.lerap=(b&&b.k==='lerap')?{stars:b.stars||0, dose:b.dose||1, ww:b.ww||'', by:b.by||''}:null;
    return row;
  }
  function _nx2ToDb(x, row, crop){
    row.situation=x.situation||null; row.time_end=x.timeEnd||null; row.weather=x.weather||null;
    if(crop){ row.crop_at=x.cropAt||null; row.eppo_at=x.eppoAt||null; }
    return row;
  }
  function _nxFromDb(r, o){
    if(r.situation) o.situation=r.situation;
    if(r.time_end) o.timeEnd=r.time_end;
    if(r.weather) o.weather=r.weather;
    if(r.crop_at) o.cropAt=r.crop_at;
    if(r.eppo_at) o.eppoAt=r.eppo_at;
    if(r.bbch) o.bbch=r.bbch;
    if(r.method) o.method=r.method;
    if(r.eamu) o.eamu=r.eamu;
    if(r.buffer_kind){ var b={k:r.buffer_kind}; if(r.buffer_m!=null) b.m=Number(r.buffer_m);
      if(r.lerap && typeof r.lerap==='object'){ b.stars=Number(r.lerap.stars)||0; b.dose=Number(r.lerap.dose)||1; b.ww=r.lerap.ww||''; if(r.lerap.by) b.by=r.lerap.by; }
      o.buffer=b; }
    return o;
  }
  function landToDb(l,fid){ var row = { farm_id:fid, local_id:String(l.id), name:l.name||null, area:(l.area!=null&&l.area!=='')?Number(l.area):null, crop:l.crop||null, cultivar:l.cultivar||null, gmo:!!l.gmo, irrigated:!!l.irrigated, planted:l.planted||null, harvest:l.harvest||null, stage:l.stage||null, target_yield:(l.targetYield!=null&&l.targetYield!=='')?Number(l.targetYield):null, actual_yield:(l.actualYield!=null&&l.actualYield!=='')?Number(l.actualYield):null, input_per_ha:(l.inputPerHa!=null&&l.inputPerHa!=='')?Number(l.inputPerHa):null, prev_crop:l.prevCrop||null, price:(l.price!=null&&l.price!=='')?Number(l.price):null, plan_link:l.planId||null };
    if(CAN_LAND_NI){ row.field_ref=l.fieldRef||null; row.eppo=l.eppo||null; row.eppo_crop=l.eppo?(l.eppoCrop||l.crop||null):null; }
    return row; }
  function landFromDb(r){ var l={ id:_numIf(r.local_id), name:r.name||'', area:Number(r.area)||0, crop:r.crop||'', cultivar:r.cultivar||'', gmo:!!r.gmo, irrigated:!!r.irrigated, planted:r.planted||'', harvest:r.harvest||'', stage:r.stage||'', targetYield:Number(r.target_yield)||0, actualYield:(r.actual_yield!=null)?Number(r.actual_yield):null, inputPerHa:Number(r.input_per_ha)||0, prevCrop:r.prev_crop||'' }; if(r.price) l.price=Number(r.price); if(r.plan_link) l.planId=r.plan_link; if(r.field_ref) l.fieldRef=r.field_ref; if(r.eppo){ l.eppo=r.eppo; l.eppoCrop=r.eppo_crop||''; } return l; }
  function cevToDb(e,fid){ return { farm_id:fid, local_id:String(e.id), land_local_id:(e.land!=null)?String(e.land):null, kind:e.kind||null, event_date:e.date||null, note:e.note||null, tons:(e.tons!=null)?Number(e.tons):null, yield_val:(e.yield!=null)?Number(e.yield):null, cert:e.cert||null }; }
  function cevFromDb(r){ var e={ id:r.local_id, land:_numIf(r.land_local_id), kind:r.kind||'', date:r.event_date||'', note:r.note||'' }; if(r.tons!=null) e.tons=Number(r.tons); if(r.yield_val!=null) e.yield=Number(r.yield_val); if(r.cert) e.cert=r.cert; return e; }
  function cinToDb(i,fid){ var row = { farm_id:fid, local_id:String(i.id), land_local_id:(i.land!=null)?String(i.land):null, input_date:i.date||null, product:i.product||null, reg:i.reg||null, kind:i.kind||null, rate:i.rate||null, batch:i.batch||null, by_who:i.by||null, operator_cert:i.operatorCert||null, target_for:i.targetFor||null, phi:(i.phi!=null)?parseInt(i.phi,10):null, cost_per_ha:(i.costPerHa!=null)?Number(i.costPerHa):null };
    if(CAN_CROP_PARTS){ row.act=i.act||null; row.water_vol=i.water||null; row.wind=i.wind||null; row.applied_time=i.time||null; }
    if(CAN_INPUT_FIX) _fixCols(row, i);
    if(CAN_INPUT_NI) _nxToDb(i,row);
    if(CAN_INPUT_NI2) _nx2ToDb(i,row,true);
    if(CAN_INPUT_NUT) _nutToDb(i,row);
    return row; }
  /* Sustainability Phase 2: the structured nutrient fields. rate stays text for display; the engine reads only these. */
  function _nutN(v){ var x=(v===''||v==null)?null:Number(v); return (typeof x==='number'&&isFinite(x))?x:null; }
  function _nutToDb(i,row){
    var pc=function(v){ var x=_nutN(v); return (x!==null&&x>=0&&x<=100)?x:null; };
    row.n_pct=pc(i.nPct); row.p2o5_pct=pc(i.p2o5Pct); row.k2o_pct=pc(i.k2oPct);
    var q=_nutN(i.qty); row.qty=(q!==null&&q>=0)?q:null;
    row.qty_unit=['kg/ha','t/ha','L/ha','m3/ha','kg','t','L','m3'].indexOf(i.qtyUnit)>=0?i.qtyUnit:null;
    row.applied=(i.applied===false)?false:(i.kind==='fertiliser'?true:null);
    var a=_nutN(i.areaHa); row.area_ha=(a!==null&&a>0)?a:null;
    row.organic_kind=['cattle_slurry','pig_slurry','cattle_fym','pig_fym','sheep_fym','horse_fym','duck_fym','poultry_litter','layer_manure','digestate'].indexOf(i.organicKind)>=0?i.organicKind:null;
    row.n_form=['urea_untreated','urea_protected','urea_liquid','other'].indexOf(i.nForm)>=0?i.nForm:null;
    if(CAN_SUS_COL['crop_inputs.closed_reason']){ row.closed_reason=['crop_exception','facts','organic','wales_18a','none'].indexOf(i.closedReason)>=0?i.closedReason:null; var av=_nutN(i.availPct); row.avail_pct=(av!==null&&av>=0&&av<=100)?av:null; }   /* -439-sus6 */
    return row; }
  function _nutFromDb(r,o){
    if(r.n_pct!=null) o.nPct=Number(r.n_pct); if(r.p2o5_pct!=null) o.p2o5Pct=Number(r.p2o5_pct); if(r.k2o_pct!=null) o.k2oPct=Number(r.k2o_pct);
    if(r.qty!=null) o.qty=Number(r.qty); if(r.qty_unit) o.qtyUnit=r.qty_unit; if(r.applied===false) o.applied=false;
    if(r.area_ha!=null) o.areaHa=Number(r.area_ha); if(r.organic_kind) o.organicKind=r.organic_kind; if(r.n_form) o.nForm=r.n_form;
    if(r.closed_reason) o.closedReason=r.closed_reason; if(r.avail_pct!=null) o.availPct=Number(r.avail_pct);   /* -439-sus6 */
    return o; }
  function cinFromDb(r){ return _nutFromDb(r, _nxFromDb(r, { id:r.local_id, land:_numIf(r.land_local_id), date:r.input_date||'', product:r.product||'', reg:r.reg||'', kind:r.kind||'', rate:r.rate||'', batch:r.batch||'', by:r.by_who||'', operatorCert:r.operator_cert||'', targetFor:r.target_for||'', phi:Number(r.phi)||0, costPerHa:Number(r.cost_per_ha)||0, act:r.act||undefined, water:r.water_vol||undefined, wind:r.wind||undefined, time:r.applied_time||undefined, removed:r.removed_at?{at:r.removed_at, reason:r.removed_reason||'', by:r.removed_by||''}:undefined,
    changes:(Array.isArray(r.changes)&&r.changes.length)?r.changes:undefined })); }

  // ---- crop compliance: relational (Option A) — settings row + areas + children
  // ST_CROP.compliance is one farm-level record: flat scalar settings, tracked{}/
  // cadence{} maps (per area) and logs{}/docs{} (per area) + waterReadings[].
  // Doc files (url) and log photos are base64 blobs — deferred to Storage; metadata persists.
  var CC_AREAS=['chem','water','gmo','invasive','seed','soil','ohs','diesel','export'];
  // [appKey, dbCol, type]  type: t=text n=number i=int b=bool
  var CC_SET=[['waterLicence','abstraction_licence','t'],['waterAuthorised','water_authorised','n'],['waterUsed','water_used','n'],['waterMetered','water_metered','b'],['invasiveRegister','invasive_register','b'],['invasiveOutstanding','invasive_outstanding','t'],['invasiveLastAction','invasive_last_action','t'],['seedCertified','seed_certified','b'],['retainedSeed','retained_seed','b'],['seedNote','seed_note','t'],['soilPractice','soil_practice','t'],['soilTest','soil_test','t'],['operatorsTrained','operators_trained','i'],['operatorsTotal','operators_total','i'],['ppeIssued','ppe_issued','b'],['firstAidKit','first_aid_kit','b'],['workerTraining','worker_training','t'],['sdsRegister','sds_register','b'],['containerDisposal','container_disposal','b'],['dieselLitres','diesel_litres','n'],['dieselLogbook','diesel_logbook','b'],['exportReady','export_ready','b'],['exportScheme','export_scheme','t']];
  function ccSettToDb(c,fid){ c=c||{}; var row={farm_id:fid}; CC_SET.forEach(function(f){ var v=c[f[0]]; if(v===undefined||v===null||v===''){ row[f[1]]=null; } else if(f[2]==='b'){ row[f[1]]=!!v; } else if(f[2]==='i'){ row[f[1]]=parseInt(v,10); } else if(f[2]==='n'){ row[f[1]]=Number(v); } else { row[f[1]]=String(v); } }); return row; }
  function ccSettFromDb(r){ var c={}; CC_SET.forEach(function(f){ var v=r?r[f[1]]:null; if(v==null){ c[f[0]]=(f[2]==='b')?false:((f[2]==='n'||f[2]==='i')?0:''); } else { c[f[0]]=(f[2]==='b')?!!v:((f[2]==='n'||f[2]==='i')?Number(v):String(v)); } }); return c; }

  load.crops = async function(farmId){
    farmId = farmId || farm.active();
    const [ld,ev,ip,cfg,cs,ca,cl,cd,cr,cp] = await Promise.all([
      selectAll(() => client().from('crop_lands').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('crop_events').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('crop_inputs').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      client().from('farms').select('crop_season').eq('id',farmId).single(),
      client().from('crop_compliance_settings').select('*').eq('farm_id',farmId),
      selectAll(() => client().from('crop_compliance_areas').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('crop_compliance_logs').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('crop_compliance_docs').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('crop_compliance_readings').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('crop_compliance_log_photos').select('*').eq('farm_id',farmId).order('sort_idx'))
    ]);
    for(const r of [ld,ev,ip]) if(r.error) throw r.error;
    for(const r of [cs,ca,cl,cd,cr,cp]) if(r&&r.error) throw r.error;
    _cropSnap=null;
    _srvNote('crop_lands', ld.data);   _srvNote('crop_events', ev.data);   _srvNote('crop_inputs', ip.data);
    _srvNote('crop_compliance_areas',      ca && ca.data);
    _srvOneNote('crop_compliance_settings', cs && cs.data);   /* -454 (UK-012) */
    _srvNote('crop_compliance_logs',       cl && cl.data);
    _srvNote('crop_compliance_docs',       cd && cd.data);
    _ccrNoteLoad(farmId, cr && cr.data);   /* -442-sus7 (B7): before _srvNote, which collapses repeats in place */
    _srvNote('crop_compliance_readings',   cr && cr.data);
    _srvNote('crop_compliance_log_photos', cp && cp.data);
    // compliance: reconstruct the farm-level record from its tables. Authoritative
    // only when the farm has saved before (settings row / any area rows); else null so
    // ai-auth keeps the app's default structure (tracked/cadence keys the UI needs).
    var settingsRow=(cs&&cs.data&&cs.data[0])||null;
    var areaRows=(ca&&ca.data)||[];
    var hasSaved=!!settingsRow || areaRows.length>0 ||
      ((cl&&cl.data&&cl.data.length)||(cd&&cd.data&&cd.data.length)||(cr&&cr.data&&cr.data.length));
    var compliance=null;
    if(hasSaved){
      var tracked={}, cadence={};
      areaRows.forEach(function(r){ tracked[r.area_key]=(r.tracked!==false); if(r.cadence_months!=null) cadence[r.area_key]=Number(r.cadence_months); });
      var logs={}; (cl.data||[]).forEach(function(r){ (logs[r.area_key]=logs[r.area_key]||[]).push({date:r.log_date||'',what:r.what||'',note:r.note||'',photos:[]}); });
      // attach log photos to their log by (area_key, log_idx)
      (cp&&cp.data||[]).forEach(function(r){ var arr=logs[r.area_key]; if(arr && arr[r.log_idx]){ arr[r.log_idx].photos.push({name:r.name||'',kind:r.kind||'',url:r.url||''}); } });
      var docs={}; (cd.data||[]).forEach(function(r){ (docs[r.area_key]=docs[r.area_key]||[]).push({name:r.name||'',kind:r.kind||'',expiry:r.expiry||'',added:r.added||'',url:r.url||''}); });
      /* -442-sus7 (B7): a keyed row brings its local_id back as the reading's id (only then: before the SQL the shape is unchanged) */
      var waterReadings=(cr.data||[]).map(function(r){ var o={date:r.reading_date||'',m3:(r.m3!=null?Number(r.m3):0)}; if(r.local_id!=null && r.local_id!=='') o.id=String(r.local_id); return o; });
      /* The scalars go FLAT, alongside tracked/cadence/logs/docs/waterReadings - not nested
         under a `settings` key. Both other sides of this contract are flat: the UI reads
         ST_CROP.compliance.waterLicence, and cropCfg's own save reads c[f[0]] off
         stc.compliance to build the row. Only this loader nested them, and nothing anywhere
         read compliance.settings - it was produced and never consumed. The effect: all 23
         compliance fields (abstraction licence, authorised and used volume, metered, invasive
         register, seed, soil, PPE, operator training) came back blank on any device that
         loaded from the server rather than from its own cache, because the flat keys the
         screens read did not exist on the object they were handed.
         Siblings applied last so a future settings key can never shadow one of them. */
      compliance = Object.assign({}, ccSettFromDb(settingsRow), {
        tracked:tracked, cadence:cadence, logs:logs, docs:docs, waterReadings:waterReadings });
    }
    return { lands:(ld.data||[]).map(landFromDb), events:(ev.data||[]).map(cevFromDb), inputs:(ip.data||[]).filter(function(r){return !r.removed_at;}).map(cinFromDb), removed:(ip.data||[]).filter(function(r){return !!r.removed_at;}).map(cinFromDb),
             season:(_cropSeasonSrv = JSON.stringify((cfg.data && cfg.data.crop_season) || null), (cfg.data && cfg.data.crop_season) || null),   /* -474 (FR-006): what the farm row holds */
             compliance:compliance };
  };

  /* -442-sus7 (B7): the water readings, keyed. What this device loaded or wrote (by local_id, the only rows it may prune), what it
     last sent (an unchanged reading is not sent again), and the server ids of rows written before the SQL (local_id null) that it
     loaded: each of those is re-written with a local_id and the old row deleted by its id - never a row it did not load. */
  var _ccr = { farm: null, loaded: false, known: Object.create(null), sent: Object.create(null), legacy: [] };
  function _ccrFor(fid){ if(_ccr.farm !== fid) _ccr = { farm: fid, loaded: false, known: Object.create(null), sent: Object.create(null), legacy: [] }; return _ccr; }
  function _ccrRow(fid, rd, i){ return { farm_id: fid, local_id: String(rd.id), area_key: 'water', reading_date: rd.date || null, m3: (rd.m3 != null && rd.m3 !== '') ? Number(rd.m3) : null, sort_idx: i }; }
  function _ccrNoteLoad(fid, rows){
    if(!Array.isArray(rows)) return;
    if(!_ccrPrev && _ccr.farm===fid && _ccr.loaded) _ccrPrev=Object.assign({}, _ccr);   /* -485 (_settleLoad) */
    var m = _ccrFor(fid); m.loaded = true; m.known = Object.create(null); m.sent = Object.create(null); m.legacy = [];
    rows.forEach(function(r){ if(!r) return;
      if(r.local_id != null && r.local_id !== ''){ var k = String(r.local_id); m.known[k] = 1;
        m.sent[k] = JSON.stringify({ farm_id: fid, local_id: k, area_key: r.area_key || 'water', reading_date: r.reading_date || null, m3: (r.m3 != null) ? Number(r.m3) : null, sort_idx: (r.sort_idx != null) ? Number(r.sort_idx) : null }); }
      else if(r.id != null) m.legacy.push(r.id); });
  }
  async function _ccrSaveKeyed(fid, readings, fresh){
    var T = 'crop_compliance_readings', m = _ccrFor(fid), keep = Object.create(null), byKey = Object.create(null), order = [];
    (readings || []).forEach(function(rd){ if(!rd || rd.id == null || rd.id === '') return; var k = String(rd.id); if(!(k in byKey)) order.push(k); byKey[k] = rd; });
    var rows = order.map(function(k, i){ keep[k] = 1; return _ccrRow(fid, byKey[k], i); });
    var up = rows.filter(function(r){ return m.sent[r.local_id] !== JSON.stringify(r); });
    if(up.length){ const e = (await client().from(T).upsert(up, { onConflict: 'farm_id,local_id' })).error; if(e) throw e;
      up.forEach(function(r){ m.sent[r.local_id] = JSON.stringify(r); m.known[r.local_id] = 1; }); }
    /* rows written before the SQL: a device that loaded them re-wrote every one above (it holds them all, with new ids), so
       their old ids go. A device that never loaded this table (the start-up catch-up) removes only the old rows it has just
       re-written, matched on date and m3 and counted, so two equal readings stay two - the -368 rule for never-loaded tables. */
    var old = [];
    if(m.loaded){ old = m.legacy.slice(); }
    else {
      var fr = rows.filter(function(r){ return fresh && fresh[r.local_id]; });
      if(fr.length){
        const cur = await selectAll(function(){ return client().from(T).select('id,local_id,reading_date,m3').eq('farm_id', fid); });
        if(cur.error) throw cur.error;
        var pool = Object.create(null);
        (cur.data || []).forEach(function(r){ if(r.local_id != null && r.local_id !== '') return; var k = String(r.reading_date || '') + '|' + ((r.m3 != null) ? Number(r.m3) : ''); (pool[k] = pool[k] || []).push(r.id); });
        fr.forEach(function(r){ var k = String(r.reading_date || '') + '|' + ((r.m3 != null) ? r.m3 : ''); if(pool[k] && pool[k].length) old.push(pool[k].shift()); });
      }
    }
    for(var i = 0; i < old.length; i += 100){ const e = (await client().from(T).delete().eq('farm_id', fid).in('id', old.slice(i, i + 100))).error; if(e) throw e; }
    if(m.loaded) m.legacy = [];
    /* keyed prune: only readings this device loaded or wrote and no longer holds */
    var gone = Object.keys(m.known).filter(function(k){ return !keep[k]; });
    for(var j = 0; j < gone.length; j += 100){ const e = (await client().from(T).delete().eq('farm_id', fid).in('local_id', gone.slice(j, j + 100))).error; if(e) throw e; }
    gone.forEach(function(k){ delete m.known[k]; delete m.sent[k]; });
  }
  var _cropSnap=null;
  var _cropCfgSnap=null;
  /* -474 (FR-006): the season and market the farm row was loaded with. The first save of a session wrote them back unchanged (the snapshot
     starts empty), which moved farms.updated_at on a read-only visit and woke the phone. Written only when they differ from the row. */
  var _cropSeasonSrv=null, _orMarketSrv=null;
  var _cropCfgGate=Promise.resolve();   // serializes saveConfig so concurrent/rapid calls never overlap (delete-all+insert would otherwise race into duplicate rows)
  const crop = {
    /* May this device remove an input? Only once the server can store the removal. */
    canFix(){ return CAN_INPUT_FIX; },
    /* Sustainability Phase 2: can the server keep N%, the amount and the area? Without it they stay on this device. */
    canNut(){ return CAN_INPUT_NUT; },
    async saveAll(stc){
      if(!stc) return;
      const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify({l:stc.lands,e:stc.events,i:stc.inputs,r:stc.removed});
      if(snap===_cropSnap) return;
      const lands=(stc.lands||[]), events=(stc.events||[]), inputs=(stc.inputs||[]).concat(stc.removed||[]);
      await _sendChanged('crop_lands', lands.map(function(l){return landToDb(l,fid);}));
      await _sendChanged('crop_events', events.map(function(x){return cevToDb(x,fid);}));
      if(inputs.length) await _upsertSplit('crop_inputs', inputs.map(function(x){return cinToDb(x,fid);}));
      _cropSnap=snap;
      return true;
    },
    /* -484: a deleted field and its events leave the server too (they came back on the next load). Its spray and fertiliser records are
       never deleted here: the app marks them removed, and the save above carries that. */
    async removeLand(localId){ const fid=farm.active(); if(!fid||localId==null) return; const id=String(localId);
      { const e=(await client().from('crop_events').delete().eq('farm_id',fid).eq('land_local_id',id)).error; if(e) throw e; } _srvForgetRows('crop_events','land_local_id',[id]);
      { const e=(await client().from('crop_lands').delete().eq('farm_id',fid).eq('local_id',id)).error; if(e) throw e; } _srvForgetRows('crop_lands','local_id',[id]);
      _cropSnap=null; return true; },
    // 3b-ii: season stays on the farm row; compliance is now relational (5 tables).
    async saveConfig(stc){
      if(!stc) return;
      const fid=farm.active(); if(!fid) return;
      // serialize: wait for any in-flight saveConfig, so the delete-all/insert writes below never overlap and race into duplicate rows
      var _prev=_cropCfgGate, _rel; _cropCfgGate=new Promise(function(r){ _rel=r; });
      try{ await _prev; }catch(e){}
      try {
      const c=stc.compliance||{};
      /* -442-sus7 (B7): every water reading gets its own id once the server can key them - a reading saved before keeps its
         figures and is given one here, on its next save */
      var _ccrFresh=Object.create(null);
      if(CAN_CCR_KEYED) (c.waterReadings||[]).forEach(function(rd){ if(rd && (rd.id==null || rd.id==='')){ rd.id='wr'+Date.now().toString(36)+Math.random().toString(36).slice(2,7); _ccrFresh[rd.id]=1; } });
      const snap=JSON.stringify({s:stc.season,c:c});
      if(snap===_cropCfgSnap) return true;
      // season on the farm row
      { const _sj=JSON.stringify(stc.season||null); if(_sj!==_cropSeasonSrv){ const e=(await client().from('farms').update({ crop_season:stc.season||null }).eq('id',fid)).error; if(e) throw e; _cropSeasonSrv=_sj; } }   /* -474 (FR-006) */
      // settings: single row per farm
      { var _csRow=ccSettToDb(c,fid);   /* -454 (UK-012): skipped when unchanged, or untouched defaults never saved */
        if(!_srvOneSkip('crop_compliance_settings', _csRow, true)){
          const e=(await client().from('crop_compliance_settings').upsert(_csRow,{onConflict:'farm_id'})).error; if(e) throw e; _srvOneWrote('crop_compliance_settings', _csRow); } }
      // areas: write all known area keys (tracked + cadence). 'tracked unless false' mirrors the UI.
      var trk=c.tracked||{}, cad=c.cadence||{};
      var areaRows=CC_AREAS.map(function(k){ return { farm_id:fid, area_key:k, tracked:(trk[k]!==false), cadence_months:(cad[k]!=null?parseInt(cad[k],10):null) }; });
      { /* -454 (UK-012): only the areas that differ from the server; none at all while every area is still the default
           (tracked, no cadence) and the server has none */
        var _caT=_SRV['crop_compliance_areas'], _caNone=!!(_caT && _caT.loaded && !Object.keys(_caT.rows).length);
        var _caDef=areaRows.every(function(r){ return r.tracked===true && r.cadence_months==null; });
        var _caSend=(_caNone && _caDef) ? [] : _gridChanged('crop_compliance_areas', areaRows);
        if(_caSend.length){ const e=(await client().from('crop_compliance_areas').upsert(_caSend,{onConflict:'farm_id,area_key'})).error; if(e) throw e; _srvWrote('crop_compliance_areas', _caSend); } }
      // logs: replace-all (per area)
      var logRows=[]; var L=c.logs||{}; Object.keys(L).forEach(function(area){ (L[area]||[]).forEach(function(g,i){ logRows.push({farm_id:fid,area_key:area,log_date:g.date||null,what:g.what||null,note:g.note||null,sort_idx:i}); }); });
      await replaceAllRows('crop_compliance_logs', fid, logRows);
      // docs: replace-all (per area) — metadata only; file blobs deferred to Storage
      var docRows=[]; var D=c.docs||{}; Object.keys(D).forEach(function(area){ (D[area]||[]).forEach(function(d,i){ docRows.push({farm_id:fid,area_key:area,name:d.name||null,kind:d.kind||null,expiry:d.expiry||null,added:d.added||null,url:d.url||null,sort_idx:i}); }); });
      await replaceAllRows('crop_compliance_docs', fid, docRows);
      // log photos: replace-all, one row per photo, keyed to its log by (area_key, log_idx)
      var photoRows=[]; Object.keys(L).forEach(function(area){ (L[area]||[]).forEach(function(g,li){ (g.photos||[]).forEach(function(p,pi){ photoRows.push({farm_id:fid,area_key:area,log_idx:li,name:p.name||null,kind:p.kind||null,url:p.url||null,sort_idx:pi}); }); }); });
      await replaceAllRows('crop_compliance_log_photos', fid, photoRows);
      // water meter readings: keyed upsert + keyed prune once the server has local_id (-442-sus7, B7); before that, replace-all as -441
      if(CAN_CCR_KEYED){ await _ccrSaveKeyed(fid, c.waterReadings||[], _ccrFresh); }
      else {
      var rdRows=[]; (c.waterReadings||[]).forEach(function(rd,i){ rdRows.push({farm_id:fid,area_key:'water',reading_date:rd.date||null,m3:(rd.m3!=null?Number(rd.m3):null),sort_idx:i}); });
      await replaceAllRows('crop_compliance_readings', fid, rdRows);
      }
      _cropCfgSnap=snap;
      return true;
      } finally { _rel(); }
    }
  };

  // ---- ORCHARDS (blocks, pricing, sprays, harvest) — 3c-i -----------------
  // Blocks are the canonical set (set-sync). Pricing is 1 row/block + a child
  // table for the variable others[] lines. Sprays/harvest are append logs.
  // PHI (safe-to-pick) is NOT stored — it is recomputed from sprays on load.
  function _n(v){ return (v!=null&&v!=='')?Number(v):null; }
  function obToDb(b,fid){ var row = { farm_id:fid, local_id:String(b.id), cat:b.cat||null, icon:b.icon||null, name:b.name||null, cultivar:b.cultivar||null, root:b.root||null, plant:(b.plant!=null)?String(b.plant):null, age:(b.age!=null&&b.age!=='')?parseInt(b.age,10):null, ha:_n(b.ha), trees:(b.trees!=null&&b.trees!=='')?parseInt(b.trees,10):null, status:b.status||null, status_tag:b.statusTag||null, tons:_n(b.tons), exp:_n(b.exp), carton_kg:_n(b.cartonKg), margin:_n(b.margin), estab:b.estab||null, estab_yr:(b.estabYr!=null&&b.estabYr!=='')?parseInt(b.estabYr,10):null, writeoff:_n(b.writeoff), per_unit:_n(b.perUnit), unit_word:b.unitWord||null, curve:b.curve||null, cover:b.cover||null, plan:(b.plan!=null)?!!b.plan:null, grade:_n(b.grade), unit:b.unit||null, days:(b.days!=null&&b.days!=='')?parseInt(b.days,10):null, pick_from:b.pickFrom||null, cycle:b.cycle||null, removed:(b.removed!=null)?!!b.removed:null };
    if(CAN_BLOCK_NI){ row.field_ref=b.fieldRef||null; row.eppo=b.eppo||null; }
    if(CAN_BLOCK_SPACING) row.spacing=_obSpacingText(b);   /* -394 B5-F14 */
    if(CAN_ORCH_PAY) row.pay=_obPayOut(b);   /* -412: the block planner's fields */
    return row; }
  function obFromDb(r){ var b={ id:r.local_id, cat:r.cat||'', icon:r.icon||'', name:r.name||'', cultivar:r.cultivar||'', status:r.status||'', statusTag:r.status_tag||'' };
    if(r.root!=null) b.root=r.root; if(r.plant!=null) b.plant=_numIf(r.plant); if(r.age!=null) b.age=Number(r.age); if(r.ha!=null) b.ha=Number(r.ha); if(r.trees!=null) b.trees=Number(r.trees); if(r.tons!=null) b.tons=Number(r.tons); if(r.exp!=null) b.exp=Number(r.exp); if(r.carton_kg!=null) b.cartonKg=Number(r.carton_kg); if(r.margin!=null) b.margin=Number(r.margin); if(r.estab!=null) b.estab=r.estab; if(r.estab_yr!=null) b.estabYr=Number(r.estab_yr); if(r.writeoff!=null) b.writeoff=Number(r.writeoff); if(r.per_unit!=null) b.perUnit=Number(r.per_unit); if(r.unit_word!=null) b.unitWord=r.unit_word; if(r.curve!=null) b.curve=r.curve; if(r.cover!=null) b.cover=r.cover; if(r.plan!=null) b.plan=!!r.plan; if(r.grade!=null) b.grade=Number(r.grade); if(r.unit!=null) b.unit=r.unit; if(r.days!=null) b.days=Number(r.days); if(r.pick_from!=null) b.pickFrom=r.pick_from; if(r.cycle!=null) b.cycle=r.cycle; if(r.removed!=null) b.removed=!!r.removed;
    if(r.field_ref) b.fieldRef=r.field_ref; if(r.eppo) b.eppo=r.eppo;
    if(r.spacing!=null && r.spacing!==''){ b.space=String(r.spacing); var _sp=_spParse(r.spacing); if(_sp){ b.spaceRow=_sp.row; b.spaceTree=_sp.tree; } }   /* -394 */
    if(r.pay!=null) _obPayIn(b, r.pay);   /* -412 */
    return b; }
  // compliance item: persist full item (queryable) ; load overlays user fields onto app defaults
  function ociToDb(key,c,fid){ c=c||{}; return { farm_id:fid, item_key:String(key), kind:c.type||null, icon:c.ic||null, title:c.title||null, what:c.what||null, status:c.status||null, status_tag:c.statusTag||null, expiry:c.expiry||null, cropcat:c.cropcat||null, log:(c.log!=null)?String(c.log):null }; }
  function opToDb(blockId,p,fid){ p=p||{}; var lo=p.local||{}; return { farm_id:fid, block_local_id:String(blockId), price:_n(p.price), comm:_n(p.comm), pack:_n(p.pack), ship:_n(p.ship), levy:_n(p.levy), levy_name:p.levyName||null, local_price:_n(lo.price), local_comm:_n(lo.comm), local_trans:_n(lo.trans), local_other:_n(lo.other) }; }
  function opFromDb(r,others){ return { price:Number(r.price)||0, comm:Number(r.comm)||0, pack:Number(r.pack)||0, ship:Number(r.ship)||0, levy:Number(r.levy)||0, levyName:r.levy_name||'', others:(others&&others.length)?others:[{label:'Other costs',amt:0}], local:{price:Number(r.local_price)||0,comm:Number(r.local_comm)||0,trans:Number(r.local_trans)||0,other:Number(r.local_other)||0} }; }
  function osToDb(s,cat,fid){ var row = { farm_id:fid, local_id:String(s.id), cropcat:cat||null, block_local_id:(s.bid!=null&&s.bid!=='')?String(s.bid):null, product:s.product||null, reg:s.reg||null, target_for:s.forx||null, applied_by:s.by||null, spray_date:s.dateISO||null, phi_eu:_n(s.phi&&s.phi.eu), phi_uk:_n(s.phi&&s.phi.uk), phi_us:_n(s.phi&&s.phi.us), phi_local:_n(s.phi&&s.phi.local), title:s.t||null, sub:s.s||null, icon:s.ic||null };
    /* Never sent: the farmer photographed the mix sheet, it saved locally, and the next
       server load discarded it. The SA build has written this since -411. */
    if(CAN_ORCH_ATT) row.att = s.att || null;
    /* rate, batch and the operator's certificate were never on this table at all, so
       every orchard row on the spray register printed "not recorded" for three columns
       the field-crop rows fill from the same form. */
    if(CAN_ORCH_PARTS){ row.rate=s.rate||null; row.batch=s.batch||null; row.operator_cert=s.cert||null;
                        row.act=s.act||null; row.water_vol=s.water||null; row.wind=s.wind||null; row.applied_time=s.time||null; }
    if(CAN_ORCH_FIX) _fixCols(row, s);
    if(CAN_ORCH_NI) _nxToDb(s,row);
    if(CAN_ORCH_NI2) _nx2ToDb(s,row,false);
    return row; }
  function osFromDb(r){ return _nxFromDb(r, { id:r.local_id, ic:r.icon||'\uD83E\uDDEA', t:r.title||'', s:r.sub||'', phi:{eu:Number(r.phi_eu)||0,uk:Number(r.phi_uk)||0,us:Number(r.phi_us)||0,local:Number(r.phi_local)||0}, bid:r.block_local_id||'', product:r.product||'', reg:r.reg||'', forx:r.target_for||'', by:r.applied_by||'', att:r.att||undefined, dateISO:r.spray_date||'', cropcat:r.cropcat||'', rate:r.rate||'', batch:r.batch||'', cert:r.operator_cert||'', act:r.act||undefined, water:r.water_vol||undefined, wind:r.wind||undefined, time:r.applied_time||undefined, removed:r.removed_at?{at:r.removed_at, reason:r.removed_reason||'', by:r.removed_by||''}:undefined,
    changes:(Array.isArray(r.changes)&&r.changes.length)?r.changes:undefined }); }
  function ohToDb(h,fid){ var row = { farm_id:fid, local_id:String(h.id), cropcat:h.cat||null, block_local_id:(h.bid!=null&&h.bid!=='')?String(h.bid):null, bins:_n(h.bins), tons:_n(h.tons!=null?h.tons:h.tn), cartons:_n(h.cartons), top_grade_pct:_n(h.grade), sold_to:h.to||null, amount:_n(h.money), pick_date:h.dateISO||null, title:h.t||null, sub:h.s||null, revenue:h.r||null, icon:h.ic||null }; if(CAN_HARV_FIX) _fixCols(row, h); return row; }
  function ohFromDb(r){ return _fixRead({ id:r.local_id, ic:r.icon||'\uD83C\uDF4A', t:r.title||'', s:r.sub||'', r:r.revenue||'\u2014', cat:r.cropcat||'', bid:r.block_local_id||'', tn:Number(r.tons)||0, tons:Number(r.tons)||0, cartons:Number(r.cartons)||0, to:r.sold_to||'', money:Number(r.amount)||0, dateISO:r.pick_date||'' }, r); }

  load.orchard = async function(farmId){
    farmId = farmId || farm.active();
    const [bl,dc,pr,po,sp,hv,ci,cd,cc,cr,cfg] = await Promise.all([
      selectAll(() => client().from('orchard_blocks').select('*').eq('farm_id',farmId).order('created_at')),
      selectAll(() => client().from('orchard_block_docs').select('*').eq('farm_id',farmId).order('sort_idx')),
      client().from('orchard_pricing').select('*').eq('farm_id',farmId),
      client().from('orchard_pricing_others').select('*').eq('farm_id',farmId).order('sort_idx'),
      selectAll(() => client().from('orchard_sprays').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('orchard_harvest').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      client().from('orchard_compliance_items').select('*').eq('farm_id',farmId),
      client().from('orchard_compliance_docs').select('*').eq('farm_id',farmId).order('sort_idx'),
      selectAll(() => client().from('orchard_compliance_checks').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('orchard_compliance_readings').select('*').eq('farm_id',farmId).order('sort_idx')),
      client().from('farms').select('orchard_market').eq('id',farmId).single()
    ]);
    for(const r of [bl,dc,pr,po,sp,hv,ci,cd,cc,cr]) if(r.error) throw r.error;
    _orSnap=null;
    _srvNote('orchard_blocks', bl.data);               _srvNote('orchard_block_docs', dc.data);
    _srvNote('orchard_pricing', pr.data);              _srvNote('orchard_pricing_others', po.data);
    _srvNote('orchard_sprays', sp.data);               _srvNote('orchard_harvest', hv.data);
    _srvNote('orchard_compliance_items', ci.data);     _srvNote('orchard_compliance_docs', cd.data);
    _srvNote('orchard_compliance_checks', cc.data);    _srvNote('orchard_compliance_readings', cr.data);
    var docsByBlock={}; (dc.data||[]).forEach(function(d){ (docsByBlock[d.block_local_id]=docsByBlock[d.block_local_id]||[]).push({name:d.name,kind:d.kind,added:d.added,id:d.local_id||undefined,path:d.path||undefined}); });
    var blocks=(bl.data||[]).map(function(r){ var b=obFromDb(r); b.docs=docsByBlock[b.id]||[]; return b; });
    try{ _migSpacing(blocks, global.ST_FRUIT && global.ST_FRUIT.blocks, farmId); }catch(e){}   /* -394: once */
    try{ _migOrchPay(blocks, global.ST_FRUIT && global.ST_FRUIT.blocks, farmId); }catch(e){}   /* -412: once */
    var othByBlock={}; (po.data||[]).forEach(function(o){ (othByBlock[o.block_local_id]=othByBlock[o.block_local_id]||[]).push({label:o.label||'',amt:Number(o.amt)||0}); });
    var pricing={}; (pr.data||[]).forEach(function(r){ pricing[r.block_local_id]=opFromDb(r,othByBlock[r.block_local_id]||[]); });
    /* A removed spray is held apart from the diary, so every reader of sprayDiary is right
       without knowing removal exists. */
    var sprayDiary={}, removedSprays=[]; (sp.data||[]).forEach(function(r){ var s=osFromDb(r); if(r.removed_at){ removedSprays.push(s); return; } (sprayDiary[s.cropcat]=sprayDiary[s.cropcat]||[]).push(s); });
    var harvest=[], removedHarvest=[]; (hv.data||[]).forEach(function(r){ (r.removed_at?removedHarvest:harvest).push(ohFromDb(r)); });
    // compliance: per-key user fields + children, to overlay onto app defaults in ai-auth
    var cDocs={}, cChecks={}, cReads={};
    (cd.data||[]).forEach(function(d){ (cDocs[d.item_key]=cDocs[d.item_key]||[]).push({name:d.name||'',kind:d.kind||'',added:d.added||'',id:d.local_id||undefined,path:d.path||undefined}); });
    (cc.data||[]).forEach(function(r){ (cChecks[r.item_key]=cChecks[r.item_key]||[]).push({date:r.check_date||'',note:r.note||''}); });
    (cr.data||[]).forEach(function(r){ (cReads[r.item_key]=cReads[r.item_key]||[]).push({date:r.reading_date||'',m3:r.m3||''}); });
    var comply={};
    (ci.data||[]).forEach(function(r){ var o={status:r.status||'',statusTag:r.status_tag||'',expiry:r.expiry||''}; if(r.log!=null) o.log=r.log;
      if(cDocs[r.item_key]) o.docs=cDocs[r.item_key]; if(cChecks[r.item_key]) o.checks=cChecks[r.item_key]; if(cReads[r.item_key]) o.readings=cReads[r.item_key];
      comply[r.item_key]=o; });
    var _ciTitle={}; (ci.data||[]).forEach(function(r){ _ciTitle[r.item_key]=r.title||''; });
    _complyRtKey(comply, _ciTitle);   /* -394: Red Tractor under its own key */
    _orMarketSrv=JSON.stringify((cfg.data&&cfg.data.orchard_market)||null);   /* -474 (FR-006) */
    return { blocks:blocks, pricing:pricing, sprayDiary:sprayDiary, removedSprays:removedSprays, harvest:harvest, removedHarvest:removedHarvest, comply:comply, market:(cfg.data&&cfg.data.orchard_market)||null };
  };

  var _orSnap=null, _orCfgSnap=null;
  var _orGate=Promise.resolve();   // serializes orchard saveAll (its delete-all+insert children would otherwise race into duplicate rows on rapid edits)
  const orchard = {
    canFix(){ return CAN_ORCH_FIX; },
    canFixHarvest(){ return CAN_HARV_FIX; },
    async saveAll(stf){
      if(!stf) return;
      const fid=farm.active(); if(!fid) return;
      // serialize: wait for any in-flight saveAll so the delete-all/insert children below never overlap
      var _prev=_orGate, _rel; _orGate=new Promise(function(r){ _rel=r; });
      try{ await _prev; }catch(e){}
      try {
      const snap=JSON.stringify({b:stf.blocks,p:stf.pricing,s:stf.sprayDiary,r:stf.removedSprays,h:stf.harvest,rh:stf.removedHarvest,c:stf.comply});
      if(snap===_orSnap) return true;
      const blocks=(stf.blocks||[]); const blockIds=blocks.map(function(b){return String(b.id);});
      await _sendChanged('orchard_blocks', blocks.map(function(b){return obToDb(b,fid);}));
      /* Blocks the farmer deleted. Scoped to blocks this device loaded, so a block
         added elsewhere since is not destroyed by a tab that never saw it. */
      { var keepBl={}; blockIds.forEach(function(k){ keepBl[String(k)]=1; });
        var goneBl=_srvGone('orchard_blocks',keepBl,'local_id');
        /* null = this device never loaded the table. Prune nothing: a blind
           whole-farm wipe is exactly the behaviour being removed. */
        if(goneBl && goneBl.length){ const e=(await client().from('orchard_blocks').delete()
              .eq('farm_id',fid).in('local_id',goneBl)).error; if(e) throw e; _srvForgetRows('orchard_blocks','local_id',goneBl); } }
      // block docs: replace-all (small metadata child set)
      var docRows=[]; blocks.forEach(function(b){ (b.docs||[]).forEach(function(d,i){
        var _r={farm_id:fid,block_local_id:String(b.id),name:d.name||null,kind:d.kind||null,added:d.added||null,sort_idx:i};
        /* The FILE lives in Storage; this carries only its path, plus the ref id so the
           Open link still resolves on a device that has never seen the local copy. */
        if(CAN_ORCH_DOCFILE){ _r.local_id=d.id||null; _r.path=d.path||null; }
        docRows.push(_r); }); });
      await replaceAllRows('orchard_block_docs', fid, docRows);
      // pricing upsert + prune
      var pricing=stf.pricing||{}; var pkeys=Object.keys(pricing).filter(function(k){return blockIds.indexOf(String(k))>=0;});
      await _sendChanged('orchard_pricing', pkeys.map(function(k){return opToDb(k,pricing[k],fid);}), 'farm_id,block_local_id');
      { var keepPr={}; pkeys.forEach(function(k){ keepPr[String(k)]=1; });
        var gonePr=_srvGone('orchard_pricing',keepPr,'block_local_id');
        if(gonePr && gonePr.length){ const e=(await client().from('orchard_pricing').delete()
              .eq('farm_id',fid).in('block_local_id',gonePr)).error; if(e) throw e; _srvForgetRows('orchard_pricing','block_local_id',gonePr); } }
      // pricing others: replace-all
      var othRows=[]; pkeys.forEach(function(k){ ((pricing[k]&&pricing[k].others)||[]).forEach(function(o,i){ othRows.push({farm_id:fid,block_local_id:String(k),label:o.label||null,amt:_n(o.amt),sort_idx:i}); }); });
      await replaceAllRows('orchard_pricing_others', fid, othRows);
      // sprays append-only (assign ids if missing so upsert is stable)
      var sprayRows=[]; var sd=stf.sprayDiary||{}; Object.keys(sd).forEach(function(cat){ (sd[cat]||[]).forEach(function(s){ if(!s.id) s.id='os'+Date.now().toString(36)+Math.random().toString(36).slice(2,6); sprayRows.push(osToDb(s,cat,fid)); }); });
      (stf.removedSprays||[]).forEach(function(s){ if(s&&s.id) sprayRows.push(osToDb(s, s.cropcat||null, fid)); });
      if(sprayRows.length) await _upsertSplit('orchard_sprays', sprayRows);
      var harvRows=[]; (stf.harvest||[]).forEach(function(h){ if(!h.id) h.id='oh'+Date.now().toString(36)+Math.random().toString(36).slice(2,6); harvRows.push(ohToDb(h,fid)); });
      (stf.removedHarvest||[]).forEach(function(h){ if(h && h.id) harvRows.push(ohToDb(h,fid)); });
      if(harvRows.length) await _upsertSplit('orchard_harvest', harvRows);
      // compliance: items upsert + prune; docs/checks/readings replace-all per farm
      var comply=stf.comply||{}; var ckeys=Object.keys(comply);
      var _ociSend=_gridChanged('orchard_compliance_items', ckeys.map(function(k){return ociToDb(k,comply[k],fid);}));   /* -454 (UK-012): only the items that changed */
      if(_ociSend.length){ const e=(await client().from('orchard_compliance_items').upsert(_ociSend,{onConflict:'farm_id,item_key'})).error; if(e) throw e; _srvWrote('orchard_compliance_items', ckeys.map(function(k){ return {farm_id:fid,item_key:String(k)}; })); }
      { var keepCi={}; ckeys.forEach(function(k){ keepCi[String(k)]=1; });
        var goneCi=_srvGone('orchard_compliance_items',keepCi,'item_key');
        if(goneCi && goneCi.length){ const e=(await client().from('orchard_compliance_items').delete()
              .eq('farm_id',fid).in('item_key',goneCi)).error; if(e) throw e; _srvForgetRows('orchard_compliance_items','item_key',goneCi); } }
      var cdRows=[]; ckeys.forEach(function(k){ ((comply[k]&&comply[k].docs)||[]).forEach(function(d,i){
        var _c={farm_id:fid,item_key:k,name:d.name||null,kind:d.kind||null,added:d.added||null,sort_idx:i};
        if(CAN_ORCH_DOCFILE){ _c.local_id=d.id||null; _c.path=d.path||null; }
        cdRows.push(_c); }); });
      await replaceAllRows('orchard_compliance_docs', fid, cdRows);
      var ccRows=[]; ckeys.forEach(function(k){ ((comply[k]&&comply[k].checks)||[]).forEach(function(c,i){ ccRows.push({farm_id:fid,item_key:k,check_date:c.date||null,note:c.note||null,sort_idx:i}); }); });
      await replaceAllRows('orchard_compliance_checks', fid, ccRows);
      var crRows=[]; ckeys.forEach(function(k){ ((comply[k]&&comply[k].readings)||[]).forEach(function(rd,i){ crRows.push({farm_id:fid,item_key:k,reading_date:rd.date||null,m3:rd.m3||null,sort_idx:i}); }); });
      await replaceAllRows('orchard_compliance_readings', fid, crRows);
      _orSnap=snap;
      return true;
      } finally { _rel(); }
    },
    async saveConfig(stf){
      if(!stf) return;
      const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify({m:stf.market});
      if(snap===_orCfgSnap) return;
      if(JSON.stringify(stf.market||null)===_orMarketSrv){ _orCfgSnap=snap; return true; }   /* -474 (FR-006): the row already holds it */
      const e=(await client().from('farms').update({ orchard_market:stf.market||null }).eq('id',fid)).error;
      if(e) throw e;
      _orCfgSnap=snap; _orMarketSrv=JSON.stringify(stf.market||null);
      return true;
    }
  };

  // ---- PLANNING (forecast crop lines + livestock events) — relational -------
  // ST_PLAN.crops[] : forecast lines (linked to a crop land via link_id, or manual).
  // ST_PLAN.events[]: livestock events; herd_local_id is a soft ref to a herd, same
  // pattern as livestock_moves/treatments. UI state (view/tab/months) is transient.
  function planCropToDb(c,fid,i){ var row=_planCropToDbBase(c,fid,i); if(CAN_PLANCROP_PLAN) row.plan=_cropPlanOut(c); return row; }   /* -404 */
  var _CROP_PLAN_KEYS=['payWhen','paySplit','sellMonth','c2','hedge'];
  function _cropPlanOut(c){ var o={}; _CROP_PLAN_KEYS.forEach(function(k){ if(c && c[k]!=null && c[k]!=='') o[k]=c[k]; }); if(c && c.plan && c.plan.bmb) o.bmb=c.plan.bmb; if(c && c.plan && c.plan.bmbNext) o.bmbNext=c.plan.bmbNext; return Object.keys(o).length ? o : null; }
  function _cropPlanIn(c, v){ if(!v) return c; if(typeof v==='string'){ try{ v=JSON.parse(v); }catch(e){ return c; } } if(!v || typeof v!=='object') return c;
    _CROP_PLAN_KEYS.forEach(function(k){ if(v[k]!=null) c[k]=v[k]; }); if(v.bmb || v.bmbNext){ c.plan={}; if(v.bmb) c.plan.bmb=v.bmb; if(v.bmbNext) c.plan.bmbNext=v.bmbNext; } return c; }
  function _planCropToDbBase(c,fid,i){ return { farm_id:fid, crop:c.crop||null, field:c.field||null, ha:(c.ha!=null&&c.ha!=='')?Number(c.ha):null, plant:c.plant||null, harvest:c.harvest||null, yield_val:(c.yield!=null&&c.yield!=='')?Number(c.yield):null, price:(c.price!=null&&c.price!=='')?Number(c.price):null, input_cost:(c.inputCost!=null&&c.inputCost!=='')?Number(c.inputCost):null, other_cost:(c.otherCost!=null&&c.otherCost!=='')?Number(c.otherCost):null, repeat:c.repeat||null, link_id:c.linkId||null, in_forecast:(c.inForecast===false)?false:true, sort_idx:i }; }
  function planCropFromDb(r){ var c={ crop:r.crop||'', field:r.field||'', ha:Number(r.ha)||0, plant:r.plant||'', harvest:r.harvest||'', yield:Number(r.yield_val)||0, price:Number(r.price)||0, inputCost:Number(r.input_cost)||0, otherCost:Number(r.other_cost)||0, repeat:r.repeat||'none' }; if(r.link_id) c.linkId=r.link_id; if(r.in_forecast===false) c.inForecast=false; if(r.plan) _cropPlanIn(c, r.plan); return c; }
  function planEvtToDb(e,fid,i){ var row={ farm_id:fid, herd_local_id:(e.herdId!=null)?String(e.herdId):null, species:e.species||null, animal:e.animal||null, icon:e.icon||null, descr:e.desc||null, type:e.type||null, month:e.month||null, qty:(e.qty!=null&&e.qty!=='')?Number(e.qty):null, unit:e.unit||null, price:(e.price!=null&&e.price!=='')?Number(e.price):null, recur:e.recur||null, notes:e.notes||null, use_market:!!e.useMarket, done:!!e.done, sort_idx:i };
    /* -394 (B4 D5): a herd plan line stays out of the forecast until the farmer confirms it.
       Always sent as true or false; a row written before -394 holds null, which reads as
       "in the forecast" - what every such row has always meant. */
    if(CAN_PLANEVT_FC) row.in_forecast=(e.inForecast===false)?false:true;
    return row; }
  function planEvtFromDb(r){ var e={ herdId:_numIf(r.herd_local_id), species:r.species||'', animal:r.animal||'', icon:r.icon||'', desc:r.descr||'', type:r.type||'sell', month:r.month||'', qty:Number(r.qty)||0, unit:r.unit||'head', price:Number(r.price)||0, recur:r.recur||'annual', notes:r.notes||'', useMarket:!!r.use_market, done:!!r.done };
    if(r.in_forecast===false) e.inForecast=false;   /* -394 */
    return e; }
  /* Tables whose load dropped repeated copies: the caller saves once after the first
     load so the server loses them too, instead of waiting for the farmer's next edit. */
  load.healed = function(){ var o={}; Object.keys(_HEALED).forEach(function(k){ o[k]=_HEALED[k]; });
    Object.keys(_MIGRATED).forEach(function(k){ o[k]=_MIGRATED[k]; });   /* -394: a local value carried to the server once */
    return o; };
  load.plan = async function(farmId){
    farmId = farmId || farm.active();
    const [pc,pe] = await Promise.all([
      selectAll(() => client().from('plan_crops').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('plan_events').select('*').eq('farm_id',farmId).order('sort_idx'))
    ]);
    for(const r of [pc,pe]) if(r&&r.error) throw r.error;
    _planSnap=null;
    _srvNote('plan_crops', pc && pc.data); _srvNote('plan_events', pe && pe.data);
    var cropRows=(pc&&pc.data)||[], evtRows=(pe&&pe.data)||[];
    // null when the farm has never saved a plan — caller drops the demo + seeds from lands.
    if(!cropRows.length && !evtRows.length) return null;
    /* A line tied to a crop field is ONE line per field: cropFindPlanLine only updates
       the first, so a later copy sits in the forecast unedited and counted twice. */
    /* -487: one line per field PER SEASON. A crop planned ahead for next season shares its field's link, and was dropped here as
       a copy; the next save of the plan then deleted it on the server. */
    var seenLink=Object.create(null), crops=cropRows.map(planCropFromDb).filter(function(c){
      if(!c.linkId) return true; var fy=null; try{ fy=global.planLabelFY ? global.planLabelFY(c.plant) : null; }catch(e){}
      var k=c.linkId+'|'+(fy==null ? (String(c.plant||'').match(/\d{4}/)||[''])[0] : fy); if(seenLink[k]) return false; seenLink[k]=1; return true; });
    return { crops:crops, events:evtRows.map(planEvtFromDb) };
  };
  var _planSnap=null;
  var _planGate=Promise.resolve();   // serializes plan saveAll (plan_crops/plan_events are delete-all+insert)
  const plan = {
    // crops + events both replace-all (small per-farm sets; sort_idx preserves order)
    async saveAll(stp){
      if(!stp) return;
      /* This takes the plan STATE (ST_PLAN), and every caller passes it. Called with
         anything else — a farm id, say — `stp.crops` reads undefined, `crops` falls back
         to [], and replaceAllRows below then deletes every plan row and inserts nothing.
         It returns true while doing it, so the caller sees a successful save.

         The test is the SHAPE of the argument, never whether the plan is empty: an empty
         plan is a real state that must sync. deleteCrop(), cropDeleteLand() and obFinish()
         all legitimately leave `crops` as [], and refusing that would strand the deletion
         on the server and hand the crop back on the next device that loaded. */
      if(typeof stp!=='object' || !Array.isArray(stp.crops)){
        throw new TypeError('plan.saveAll expects the plan state object (ST_PLAN), got '+
          (stp===null?'null':typeof stp));
      }
      const fid=farm.active(); if(!fid) return;
      var _prev=_planGate, _rel; _planGate=new Promise(function(r){ _rel=r; });
      try{ await _prev; }catch(e){}
      try {
      const crops=(stp.crops||[]), events=(stp.events||[]);
      const snap=JSON.stringify({c:crops,e:events});
      if(snap===_planSnap) return true;
      await replaceAllRows('plan_crops', fid, crops.map(function(c,i){return planCropToDb(c,fid,i);}));
      await replaceAllRows('plan_events', fid, events.map(function(ev,i){return planEvtToDb(ev,fid,i);}));
      _planSnap=snap;
      return true;
      } finally { _rel(); }
    }
  };

  // ==========================================================================
  // WORKERS / PAYROLL — Option A relational (8 tables). Persists the numbers
  // the app produced / the farmer entered. NO tax math here (PAYE and NI are
  // computed in index.html). Maps app keys <-> db columns (e.g. sun->sunday,
  // ph->holiday hours). Deferred this pass (logged): compliance sub-state
  // (niPayments[], employers' liability, hours config, doc tracking) and contractTemplate.extra.
  // ==========================================================================
  function wkrToDb(w, fid){ return { farm_id:fid, local_id:String(w.id),
    name:w.name||null, role:w.role||null, worker_type:w.type||null, start_date:w.start||null,
    on_farm:!!w.onFarm, ni_no:(w.niNo||w.uifNo||null), basis:w.basis||null,
    amt:(w.amt!=null&&w.amt!=='')?Number(w.amt):null,
    hours_week:(w.hoursWeek!=null&&w.hoursWeek!=='')?parseInt(w.hoursWeek,10):null,
    hours_day:(w.hoursDay!=null&&w.hoursDay!=='')?parseInt(w.hoursDay,10):null,
    ni_registered:(w.niReg!=null)?!!w.niReg:((w.uif!=null)?!!w.uif:null), ni_no:w.niNo||w.uifNo||null, ni_exempt:!!(w.niExempt!=null?w.niExempt:w.uifExempt), works_sundays:!!w.worksSundays,
    contract_status:w.contract||null, activity:w.activity||null,
    leave_annual:(w.leave&&w.leave.annual!=null)?Number(w.leave.annual):null,
    leave_sick:(w.leave&&w.leave.sick!=null)?Number(w.leave.sick):null,
    leave_family:(w.leave&&w.leave.family!=null)?Number(w.leave.family):null,
    housing_deduction:(w.housing&&w.housing.deduction!=null)?Number(w.housing.deduction):null,
    adv_owing:(w.adv&&w.adv.owing!=null)?Number(w.adv.owing):null,
    adv_per_pay:(w.adv&&w.adv.perPay!=null)?Number(w.adv.perPay):null,
    adv_reason:(w.adv&&w.adv.reason)||null,
    adv_consent:(w.adv&&w.adv.consent!=null)?!!w.adv.consent:null,
    fund_on:(w.fund&&w.fund.on!=null)?!!w.fund.on:null,
    fund_where:(w.fund&&w.fund.where)||null, fund_scheme:(w.fund&&w.fund.scheme)||null,
    fund_freq:(w.fund&&w.fund.freq)||null,
    fund_per_pay:(w.fund&&w.fund.perPay!=null)?Number(w.fund.perPay):null,
    fund_balance:(w.fund&&w.fund.balance!=null)?Number(w.fund.balance):null,
    fund_consent:(w.fund&&w.fund.consent!=null)?!!w.fund.consent:null }; }
  function wkrToDbFull(w, fid){ var r=wkrToDb(w, fid);
    if(CAN_WKR_PAY){
      r.tax_code=(w.taxCode||null); r.age=(w.age!=null&&w.age!=='')?parseInt(w.age,10):null;
      r.awo_grade=(w.awoGrade!=null&&w.awoGrade!=='')?String(w.awoGrade):null;
      r.apprentice=!!w.apprentice; r.visa_worker=!!w.visaWorker; r.pension_out=!!w.pensionOut;
    }
    if(CAN_WKR_P45){ var p=w.p45||null; r.p45_year=p?(parseInt(p.sy,10)||null):null; r.p45_pay=p?(Number(p.pay)||0):null; r.p45_tax=p?(Number(p.tax)||0):null; }
    /* -394: the leaving date. A cleared date is sent as null so the server forgets it too. */
    if(CAN_WKR_END){ var _e=String(w.end||''); r.end_date=/^\d{4}-\d\d-\d\d/.test(_e)?_e.slice(0,10):null; }
    return r; }
  function wkrFromDb(r){ var w={ id:r.local_id, name:r.name||'', role:r.role||'', type:r.worker_type||'',
    start:r.start_date||'', onFarm:!!r.on_farm, niNo:r.ni_no||'', basis:r.basis||'month',
    amt:Number(r.amt)||0, hoursWeek:(r.hours_week!=null)?Number(r.hours_week):45,
    hoursDay:(r.hours_day!=null)?Number(r.hours_day):8, niReg:(r.ni_registered!=null)?!!r.ni_registered:true,
    niNo:r.ni_no||'', niExempt:!!r.ni_exempt, worksSundays:!!r.works_sundays, contract:r.contract_status||'missing', activity:r.activity||'' };
    if(r.tax_code!==undefined){
      w.taxCode=r.tax_code||'1257L'; w.age=(r.age!=null)?Number(r.age):null;
      w.awoGrade=(r.awo_grade!=null&&r.awo_grade!=='')?(isNaN(r.awo_grade)?r.awo_grade:parseInt(r.awo_grade,10)):null;
      w.apprentice=!!r.apprentice; w.visaWorker=!!r.visa_worker; w.pensionOut=!!r.pension_out;
    }
    if(r.p45_year!=null) w.p45={ sy:Number(r.p45_year), pay:Number(r.p45_pay)||0, tax:Number(r.p45_tax)||0 };
    if(r.end_date) w.end=String(r.end_date).slice(0,10);   /* -394 */
    if(r.leave_annual!=null||r.leave_sick!=null||r.leave_family!=null){ w.leave={annual:Number(r.leave_annual)||0,sick:Number(r.leave_sick)||0,family:(r.leave_family!=null)?Number(r.leave_family):3}; }
    if(r.housing_deduction!=null) w.housing={deduction:Number(r.housing_deduction)};
    if(r.adv_owing!=null||r.adv_per_pay!=null||r.adv_reason||r.adv_consent!=null){ w.adv={owing:Number(r.adv_owing)||0,perPay:Number(r.adv_per_pay)||0,reason:r.adv_reason||'',consent:!!r.adv_consent}; } else { w.adv=null; }
    if(r.fund_on!=null||r.fund_balance!=null||r.fund_per_pay!=null){ w.fund={on:!!r.fund_on,where:r.fund_where||'hold',scheme:r.fund_scheme||'',freq:r.fund_freq||'month',perPay:Number(r.fund_per_pay)||0,balance:Number(r.fund_balance)||0,consent:!!r.fund_consent}; } else { w.fund=null; }
    return w; }
  function wkSettToDb(stw, fid){ var ct=stw.contractTemplate||{}; var o={ farm_id:fid,
    nmw_rate:(stw.nmwRate!=null)?Number(stw.nmwRate):null,
    hours_week:(stw.hoursWeek!=null)?parseInt(stw.hoursWeek,10):null,
    tax_threshold:(stw.taxThreshold!=null)?parseInt(stw.taxThreshold,10):null,
    levy_registered:!!(stw.compliance&&stw.compliance.levyRegistered),
    contract_brk:ct.brk||null, contract_days:ct.days||null, contract_payday:ct.payday||null,
    contract_method:ct.method||null, contract_prob:ct.prob||null };
    /* -391: {rates:{workerId:{sun,ph,ot}}, extra:{...builder switches}} */
    if(CAN_WKS_EXTRA){ var _cx={ rates:(stw.contractRates&&typeof stw.contractRates==='object')?stw.contractRates:{}, extra:(ct.extra&&typeof ct.extra==='object')?ct.extra:null };
      /* -455 (UK-028): pay and tax this farm paid a worker before it used the app, this tax year: {workerId:{sy,pay,tax}}. Only written
         when there is some, so a farm without it keeps the same row (and the -454 unchanged-row check still holds). */
      if(stw.paidBefore && typeof stw.paidBefore==='object' && Object.keys(stw.paidBefore).length) _cx.pb=stw.paidBefore;
      /* -469a: overtime and Christmas Day / New Year's Day hours (XC-01, XC-02) have no payroll_entries column; they ride here as
         {label:{workerId:{ot,xm}}}, written only when there are some, so a farm without them keeps the same row. */
      var _xh={}, _E=stw.extra||{}; Object.keys(_E).forEach(function(L){ var m=_E[L]||{}; Object.keys(m).forEach(function(wid){ var e=m[wid]||{}, ot=Number(e.ot)||0, xm=Number(e.xm)||0;
        if(ot||xm){ var h=(_xh[L]=_xh[L]||{})[wid]={}; if(ot) h.ot=ot; if(xm) h.xm=xm; } }); });
      if(Object.keys(_xh).length) _cx.xh=_xh;
      /* -474 (L3): the scheme's pension relief method (PAY-002) and each worker's details that have no workers column - date of
         birth, pay history and back pay (JP-001), right-to-work check (JP-004), student loans (PAY-001) and the rest of WX_KEYS.
         Written only when there are some, so a farm without them keeps the same row. */
      Object.assign(_cx, wkSettExtra(stw));
      o.contract_extra=JSON.stringify(_cx); }
    return o; }
  /* -474 (L3): worker fields carried in worker_settings.contract_extra.wx (no column of their own) */
  var WX_KEYS=['dob','payHist','arrears','rtw','sl','niCat','appStart','payNo','payFreq','advCarry','holBook','holCarry','family'];
  function wkSettExtra(stw){ var o={}; if(stw.penBasis==='netpay') o.pen='netpay';
    var _wx={}; (stw.workers||[]).forEach(function(w){ var x=null; WX_KEYS.forEach(function(k){ var v=w[k]; if(v!=null && v!=='' && !(Array.isArray(v)&&!v.length)){ (x=x||{})[k]=v; } }); if(x) _wx[String(w.id)]=x; });
    if(Object.keys(_wx).length) o.wx=_wx; return o; }
  function wkSettApply(stw, r){ if(!r) return;
    if(r.contract_extra){
      try{ var cx=(typeof r.contract_extra==='string')?JSON.parse(r.contract_extra):r.contract_extra;
        if(cx && cx.rates && typeof cx.rates==='object') stw.contractRates=cx.rates;
        if(cx && cx.extra && typeof cx.extra==='object'){ stw.contractTemplate=stw.contractTemplate||{}; stw.contractTemplate.extra=cx.extra; }
        if(cx) stw.paidBefore=(cx.pb && typeof cx.pb==='object') ? cx.pb : {};   /* -455 (UK-028) */
        if(cx){ stw.penBasis=(cx.pen==='netpay')?'netpay':'ras';   /* -474 (L3) */
          var _wx=(cx.wx && typeof cx.wx==='object')?cx.wx:{}; (stw.workers||[]).forEach(function(w){ var x=_wx[String(w.id)]||{}; WX_KEYS.forEach(function(k){ if(x[k]!=null) w[k]=x[k]; }); }); }
      }catch(e){}
    }
    if(r.nmw_rate!=null) stw.nmwRate=Number(r.nmw_rate);
    if(r.hours_week!=null) stw.hoursWeek=Number(r.hours_week);
    if(r.tax_threshold!=null) stw.taxThreshold=Number(r.tax_threshold);
    stw.compliance=stw.compliance||{}; stw.compliance.levyRegistered=!!r.levy_registered;
    if(r.contract_brk||r.contract_days||r.contract_payday||r.contract_method||r.contract_prob){
      stw.contractTemplate=Object.assign(stw.contractTemplate||{},{ brk:r.contract_brk||undefined, days:r.contract_days||undefined, payday:r.contract_payday||undefined, method:r.contract_method||undefined, prob:r.contract_prob||undefined }); } }
  function wkLedgerRows(stw, fid){ var rows=[]; (stw.workers||[]).forEach(function(w){ (w.ledger||[]).forEach(function(e,i){ rows.push({ farm_id:fid, worker_local_id:String(w.id), entry_date:e.date||null, kind:e.kind||null, amt:(e.amt!=null)?Number(e.amt):null, note:e.note||null, sort_idx:i }); }); }); return rows; }
  function wkLeaveRows(stw, fid){ var rows=[]; (stw.workers||[]).forEach(function(w){ (w.leaveLog||[]).forEach(function(e,i){ rows.push({ farm_id:fid, worker_local_id:String(w.id), leave_type:e.type||null, days:(e.days!=null)?Number(e.days):null, log_date:e.date||null, sort_idx:i }); }); }); return rows; }
  function wkDocRows(stw, fid){ var rows=[]; (stw.workers||[]).forEach(function(w){ (w.docs||[]).forEach(function(d,i){ rows.push({ farm_id:fid, worker_local_id:String(w.id), doc_id:d.id||null, name:d.name||null, doc_type:d.type||null, mime:d.mime||null, size:(d.size!=null)?parseInt(d.size,10):null, added_date:d.date||null, url:d.url||null, sort_idx:i }); }); }); return rows; }   // metadata only; blob deferred to Storage
  var _wkGone=Object.create(null);   /* -469a: 'run:<id>' / 'w:<id>' -> when this device removed it */
  function wkPayrollRows(stw, fid){ var by={};
    function ensure(L,wid){ var k=L+'\u0000'+wid; var r=by[k]; if(!r){ r=by[k]={ farm_id:fid, period_label:L, worker_local_id:String(wid), paye:0, bonus:0, sunday:0, holiday:0, seasonal_days:0 }; if(CAN_PE_PARTDAYS) r.part_days=null; } return r; }
    var P=stw.paye||{}; Object.keys(P).forEach(function(L){ var m=P[L]||{}; Object.keys(m).forEach(function(wid){ ensure(L,wid).paye=Number(m[wid])||0; }); });
    var B=stw.bonus||{}; Object.keys(B).forEach(function(L){ var m=B[L]||{}; Object.keys(m).forEach(function(wid){ ensure(L,wid).bonus=Number(m[wid])||0; }); });
    /* -394: extra[L][wid].pd is the part-month day count the farmer typed for that month
       (payroll_entries.part_days; none = worked out from the start and leaving dates). */
    var E=stw.extra||{}; Object.keys(E).forEach(function(L){ var m=E[L]||{}; Object.keys(m).forEach(function(wid){ var e=m[wid]||{}; var r=ensure(L,wid); r.sunday=Number(e.sun)||0; r.holiday=Number(e.ph)||0;
      if(CAN_PE_PARTDAYS){ var _pd=parseInt(e.pd,10); r.part_days=(e.pd!=null && e.pd!=='' && isFinite(_pd) && _pd>=0)?_pd:null; } }); });
    var S=stw.seasonal||{}; Object.keys(S).forEach(function(L){ var m=S[L]||{}; Object.keys(m).forEach(function(wid){ ensure(L,wid).seasonal_days=Number(m[wid])||0; }); });
    return Object.keys(by).map(function(k){ return by[k]; }); }
  function wkPayrollToMaps(rows){ var paye={},bonus={},extra={},seasonal={};
    (rows||[]).forEach(function(r){ var L=r.period_label, wid=r.worker_local_id;
      if(r.paye){ (paye[L]=paye[L]||{})[wid]=Number(r.paye); }
      if(r.bonus){ (bonus[L]=bonus[L]||{})[wid]=Number(r.bonus); }
      if(r.sunday||r.holiday||r.part_days!=null){ var e=(extra[L]=extra[L]||{})[wid]=(extra[L][wid]||{}); if(r.sunday)e.sun=Number(r.sunday); if(r.holiday)e.ph=Number(r.holiday); if(r.part_days!=null) e.pd=Number(r.part_days); }
      if(r.seasonal_days){ (seasonal[L]=seasonal[L]||{})[wid]=Number(r.seasonal_days); } });
    return { paye:paye, bonus:bonus, extra:extra, seasonal:seasonal }; }
  function payRunToDb(r, fid){ var o={ farm_id:fid, local_id:String(r.id), label:r.label||null, kind:r.kind||null, net:(r.net!=null)?Number(r.net):null, gross:(r.gross!=null)?Number(r.gross):null, employee_ni:(r.ni!=null)?Number(r.ni):((r.uif!=null)?Number(r.uif):null), run_date:r.date||null, seasonal:!!r.seasonal };
    if(CAN_PR_LINES){ o.lines=Array.isArray(r.lines)?r.lines:null; o.paye=(r.paye!=null)?Number(r.paye):null; o.employer_ni=(r.employerNI!=null)?Number(r.employerNI):null;
      o.ea_used=(r.eaUsed!=null)?Number(r.eaUsed):null; o.employer_pension=(r.employerPension!=null)?Number(r.employerPension):null; }
    return o; }
  function payRunFromDb(r){ var o={ id:r.local_id, label:r.label||'', kind:r.kind||'', net:Number(r.net)||0, date:r.run_date||'' }; if(r.gross!=null)o.gross=Number(r.gross); if(r.employee_ni!=null)o.ni=Number(r.employee_ni); else if(r.uif!=null)o.ni=Number(r.uif); if(r.seasonal)o.seasonal=true;
    if(Array.isArray(r.lines)) o.lines=r.lines; if(r.paye!=null) o.paye=Number(r.paye); if(r.employer_ni!=null) o.employerNI=Number(r.employer_ni);
    if(r.ea_used!=null) o.eaUsed=Number(r.ea_used); if(r.employer_pension!=null) o.employerPension=Number(r.employer_pension);
    /* -474 (PAY-005 class): employee_ni holds the run's NI total (employee + employer after the allowance); the employee's share
       has no column, so it is worked back out - Tax & HMRC read it as 0 for every run loaded from the server. */
    if(o.ni!=null && o.employerNI!=null) o.employeeNI=Math.round(Math.max(0, o.ni-Math.max(0, o.employerNI-(o.eaUsed||0)))*100)/100;
    return o; }
  function payAppliedRows(stw, fid){ var rows=[]; (stw.payRuns||[]).forEach(function(r){ (r.applied||[]).forEach(function(a){ rows.push({ farm_id:fid, run_local_id:String(r.id), worker_local_id:String(a.wid), adv_repaid:(a.advRepay!=null)?Number(a.advRepay):0, savings_in:(a.savings!=null)?Number(a.savings):0 }); }); }); return rows; }

  load.workers = async function(farmId){
    farmId = farmId || farm.active();
    /* Every one of these except the settings row grows without bound: the ledger
       and pay_run_applied carry one row per worker per pay period, so twenty
       workers paid weekly cross PostgREST's 1000-row cap inside two seasons and
       the load would silently return only the first page. That is the same fault
       selectAll() was written for on transactions — and it matters more here,
       because these rows feed the HMRC submission. worker_settings is one row a
       farm and is left as a plain select. */
    const [wk,st,lg,lv,dc,pe,pr,pa] = await Promise.all([
      selectAll(() => client().from('workers').select('*').eq('farm_id',farmId).order('created_at')),
      client().from('worker_settings').select('*').eq('farm_id',farmId),
      selectAll(() => client().from('worker_ledger').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('worker_leave_log').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('worker_docs').select('*').eq('farm_id',farmId).order('sort_idx')),
      selectAll(() => client().from('payroll_entries').select('*').eq('farm_id',farmId)),
      selectAll(() => client().from('pay_runs').select('*').eq('farm_id',farmId).order('created_at',{ascending:false})),
      selectAll(() => client().from('pay_run_applied').select('*').eq('farm_id',farmId))
    ]);
    for(const r of [wk,st,lg,lv,dc,pe,pr,pa]) if(r&&r.error) throw r.error;
    _srvNote('workers', wk.data);           _srvNote('worker_settings', st && st.data); _srvOneNote('worker_settings', st && st.data);   /* -454 (UK-012) */
    _srvNote('worker_ledger', lg.data);     _srvNote('worker_leave_log', lv.data);
    _srvNote('worker_docs', dc.data);       _srvNote('payroll_entries', pe.data);
    _srvNote('pay_runs', pr.data);          _srvNote('pay_run_applied', pa.data);
    /* -469a (live check 3 Dec): after Undo a pay run came back on screen - a refresh read the server before the delete landed.
       Rows removed on this device in the last 2 minutes are left out of a load. */
    var _gN=Date.now(); Object.keys(_wkGone).forEach(function(k){ if(_gN-_wkGone[k]>120000) delete _wkGone[k]; });
    var workers=(wk.data||[]).filter(function(r){ return !_wkGone['w:'+String(r.local_id)]; }).map(wkrFromDb);
    var byW={}; workers.forEach(function(w){ byW[String(w.id)]=w; });
    (lg.data||[]).forEach(function(r){ var w=byW[r.worker_local_id]; if(w){ (w.ledger=w.ledger||[]).push({date:r.entry_date||'',kind:r.kind||'',amt:Number(r.amt)||0,note:r.note||''}); } });
    (lv.data||[]).forEach(function(r){ var w=byW[r.worker_local_id]; if(w){ (w.leaveLog=w.leaveLog||[]).push({type:r.leave_type||'',days:Number(r.days)||0,date:r.log_date||''}); } });
    (dc.data||[]).forEach(function(r){ var w=byW[r.worker_local_id]; if(w){ (w.docs=w.docs||[]).push({id:r.doc_id||('d'+r.id),name:r.name||'',type:r.doc_type||'',mime:r.mime||'',size:Number(r.size)||0,date:r.added_date||'',url:r.url||''}); } });
    var payRuns=(pr.data||[]).filter(function(r){ return !_wkGone['run:'+String(r.local_id)]; }).map(payRunFromDb);
    var byRun={}; (pa.data||[]).forEach(function(r){ (byRun[r.run_local_id]=byRun[r.run_local_id]||[]).push({wid:r.worker_local_id,advRepay:Number(r.adv_repaid)||0,savings:Number(r.savings_in)||0}); });
    payRuns.forEach(function(r){ if(byRun[r.id]) r.applied=byRun[r.id]; });
    var _pm=wkPayrollToMaps(pe.data||[]), _sr=(st.data&&st.data[0])||null;
    /* -469a: overtime and Christmas / New Year hours come back from worker_settings.contract_extra.xh */
    try{ var _cx2=_sr&&_sr.contract_extra; _cx2=(typeof _cx2==='string')?JSON.parse(_cx2):_cx2;
      if(_cx2 && _cx2.xh && typeof _cx2.xh==='object') Object.keys(_cx2.xh).forEach(function(L){ var m=_cx2.xh[L]||{}; Object.keys(m).forEach(function(wid){ var h=m[wid]||{};
        var e=(_pm.extra[L]=_pm.extra[L]||{})[wid]=(_pm.extra[L][wid]||{}); if(h.ot) e.ot=Number(h.ot); if(h.xm) e.xm=Number(h.xm); }); }); }catch(e){}
    return { workers:workers, settingsRow:_sr, payroll:_pm, payRuns:payRuns };
  };

  var _wkSnap=null;
  const workersSave = {
    apply: wkSettApply,
    async saveAll(stw){
      if(!stw) return;
      const fid=farm.active(); if(!fid) return;
      const snap=JSON.stringify({ w:stw.workers, s:[stw.nmwRate,stw.hoursWeek,stw.taxThreshold,(stw.compliance&&stw.compliance.levyRegistered),stw.contractTemplate,stw.contractRates,stw.paidBefore||null,stw.penBasis||null], p:stw.paye, b:stw.bonus, e:stw.extra, sd:stw.seasonal, r:stw.payRuns });
      if(snap===_wkSnap) return;
      { var _wsRow=wkSettToDb(stw,fid);   /* -454 (UK-012): not re-sent when it is the server's own row */
        if(!_srvOneSkip('worker_settings', _wsRow, null)){ const e=(await client().from('worker_settings').upsert(_wsRow,{onConflict:'farm_id'})).error; if(e) throw e; _srvOneWrote('worker_settings', _wsRow); } }
      var ws=(stw.workers||[]);
      { const wR=_gridChanged('workers', ws.map(function(w){return wkrToDbFull(w,fid);}));   /* -469 (XC-06): only the workers that changed */
        if(wR.length){ const e=(await client().from('workers').upsert(wR,{onConflict:'farm_id,local_id'})).error; if(e) throw e; _srvSent('workers', wR); } }
      var lgR=wkLedgerRows(stw,fid); await replaceAllRows('worker_ledger', fid, lgR);
      var lvR=wkLeaveRows(stw,fid); await replaceAllRows('worker_leave_log', fid, lvR);
      var dcR=wkDocRows(stw,fid); await replaceAllRows('worker_docs', fid, dcR);
      var peR=_gridChanged('payroll_entries', wkPayrollRows(stw,fid)); if(peR.length){ const e=(await client().from('payroll_entries').upsert(peR,{onConflict:'farm_id,period_label,worker_local_id'})).error; if(e) throw e; _srvSent('payroll_entries', peR); }
      var prR=_gridChanged('pay_runs', (stw.payRuns||[]).map(function(r){return payRunToDb(r,fid);})); if(prR.length){ const e=(await client().from('pay_runs').upsert(prR,{onConflict:'farm_id,local_id'})).error; if(e) throw e; _srvSent('pay_runs', prR); }
      var paR=payAppliedRows(stw,fid); await replaceAllRows('pay_run_applied', fid, paR);
      _wkSnap=snap;
      return true;
    },
    async removePayRun(localId){
      const fid=farm.active(); if(!fid||localId==null) return;
      _wkGone['run:'+String(localId)]=Date.now();   /* -469a: a load read before this delete lands must not put the run back */
      { const e=(await client().from('pay_run_applied').delete().eq('farm_id',fid).eq('run_local_id',String(localId))).error; if(e) throw e; }
      { const e=(await client().from('pay_runs').delete().eq('farm_id',fid).eq('local_id',String(localId))).error; if(e) throw e; }
      try{ _srvForgetRows('pay_runs','local_id',[String(localId)]); }catch(e){}
      _wkSnap=null; return true;
    },
    async removeWorker(localId){
      const fid=farm.active(); if(!fid||localId==null) return;
      const wl=String(localId);
      _wkGone['w:'+wl]=Date.now();   /* -469a: as removePayRun */
      { const e=(await client().from('worker_ledger').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }
      { const e=(await client().from('worker_leave_log').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }
      { const e=(await client().from('worker_docs').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }
      { const e=(await client().from('payroll_entries').delete().eq('farm_id',fid).eq('worker_local_id',wl)).error; if(e) throw e; }   /* -469a: their monthly pay lines go too (live check 3 Dec: one was left behind) */
      try{ _srvForgetRows('payroll_entries','worker_local_id',[wl]); }catch(e){}
      { const e=(await client().from('workers').delete().eq('farm_id',fid).eq('local_id',wl)).error; if(e) throw e; }
      try{ _srvForgetRows('workers','local_id',[wl]); }catch(e){}
      _wkSnap=null; return true;
    }
  };


  // ---- SETTINGS / FARM PROFILE ---------------------------------------------
  // All on the farms row (name/owner/region/ha/type/fy/lang already existed;
  // vat_registered/utr/vat_number added by settings_profile_schema.sql; province
  // became region and tax_number became utr when the UK schema was made native).
  /* ---- SETTINGS: send only what changed, never write over a newer row ----------------
     Every save used to send all of the farm's settings, every time, so a device that had
     not refreshed wrote its own older copy over whatever another device had changed. Now
     each field is compared with what the SERVER last confirmed (seeded whenever the farm
     row is read), only the differences are sent, and each write carries the row version
     this device last saw. If this device is behind, the server keeps its own row and says
     nothing (guard_updated_at) - so every write reads back what was kept: when the server
     kept its own, this device re-reads the row, keeps only the fields the FARMER changed
     here, and sends those once more. The other device's fields are left alone. */
  /* What the server last confirmed, kept per farm ON THIS DEVICE. In memory only, it was empty
     at the start of a session - so the first save after an app open (the catch-up) had nothing to
     compare against and sent every field, unconditionally, which is exactly the cross-device
     overwrite this is meant to stop (seen live, 16 Sep 2026). Persisted, it tells this device which
     fields the FARMER changed here while it was closed. */
  var _profAck = null, _profAckFarm = null;
  function _profAckKey(){ var fid = farm.active(); return fid ? SYNC_KEY.replace('unsent', 'ack') + fid : null; }
  function _profAckGet(){
    var fid = farm.active();
    if(_profAck && _profAckFarm === fid) return _profAck;
    _profAckFarm = fid; _profAck = null;
    try{ var k = _profAckKey(), raw = k ? localStorage.getItem(k) : null; if(raw) _profAck = JSON.parse(raw); }catch(e){ _profAck = null; }
    return _profAck;
  }
  /* -442-sus7 (B8): the rain settings as THIS device last held them in step with the server - set when the app takes the
     server's rain settings into ST_RAIN (profile.rainAdopted, from ai-auth's hydrate) and after each of this device's merges.
     Not the ack: the ack is refreshed by every re-read (the stale retry, the stock-count check), which does not touch ST_RAIN,
     so a key another device changed would read as "changed here" and be sent back over theirs. Persisted per farm, as the ack. */
  var _rainBase = null, _rainBaseFarm = null;
  function _rainBaseKey(){ var fid = farm.active(); return fid ? SYNC_KEY.replace('unsent', 'rainbase') + fid : null; }
  function _rainBaseGet(){
    var fid = farm.active();
    if(_rainBase && _rainBaseFarm === fid) return _rainBase;
    _rainBaseFarm = fid; _rainBase = null;
    try{ var k = _rainBaseKey(), raw = k ? localStorage.getItem(k) : null; if(raw) _rainBase = JSON.parse(raw); }catch(e){ _rainBase = null; }
    return _rainBase;
  }
  function _rainBaseSet(v){
    _rainBase = (v && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : null; _rainBaseFarm = farm.active();
    try{ var k = _rainBaseKey(); if(k){ if(_rainBase) localStorage.setItem(k, JSON.stringify(_rainBase)); else localStorage.removeItem(k); } }catch(e){}
  }
  function _profAckClear(){ try{ var k = _profAckKey(); if(k) localStorage.removeItem(k); }catch(e){} _profAck = null; }
  function _stableJson(v){
    if(v === null || typeof v !== 'object') return JSON.stringify(v);
    if(Array.isArray(v)) return '[' + v.map(_stableJson).join(',') + ']';
    return '{' + Object.keys(v).sort().map(function(k){ return JSON.stringify(k) + ':' + _stableJson(v[k]); }).join(',') + '}';
  }
  function _profSameValue(a, b){
    if(a === b) return true;
    if(a == null || b == null) return (a == null && b == null);
    if(typeof a === 'object' || typeof b === 'object') return _stableJson(a) === _stableJson(b);
    /* The server hands a timestamp back in its own format ('...T18:20:54.05+00:00' for the
       '...T18:20:54.050Z' that went out) - the same instant, different text. Comparing the text
       called a SUCCESSFUL write "kept by the server", so the save retried for ever and the farmer
       saw "Not saved online" (seen live on the UK account, 16 Sep 2026). */
    if(typeof a === 'string' && typeof b === 'string'){
      var ISO = /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:?\d\d)$/;
      if(ISO.test(a) && ISO.test(b)){
        var ta = Date.parse(a), tb = Date.parse(b);
        if(!isNaN(ta) && !isNaN(tb)) return ta === tb;
      }
    }
    if(typeof a === 'number' || typeof b === 'number'){ var na = Number(a), nb = Number(b); if(!isNaN(na) && !isNaN(nb)) return na === nb; }
    return String(a) === String(b);
  }
  function _jcopy(v){ return (v && typeof v === 'object') ? JSON.parse(JSON.stringify(v)) : v; }
  /* -487: one setting that two devices changed: base = what this device last had from the server, mine = here now, fresh = the
     server now. Whatever changed here goes on top of the server's copy, piece by piece, and what was removed here stays removed.
     A list, and an answer that carries its own time (at), is one piece: an approved budget is never half of each. */
  function _merge3(base, mine, fresh){
    if(_profSameValue(mine, base)) return fresh;
    var o = function(v){ return !!v && typeof v === 'object' && !Array.isArray(v); };
    if(!o(mine) || !o(fresh) || 'at' in mine || 'at' in fresh) return mine;
    var b = o(base) ? base : {}, out = {};
    Object.keys(fresh).forEach(function(k){ if(k in mine || !(k in b)) out[k] = fresh[k]; });
    Object.keys(mine).forEach(function(k){ if(!(k in fresh) && (k in b) && _profSameValue(mine[k], b[k])) return;   /* removed on the other device */
      out[k] = (k in fresh) ? _merge3(b[k], mine[k], fresh[k]) : mine[k]; });
    return out;
  }
  function _profNoteAck(row){
    if(!row || typeof row !== 'object') return;
    var ack = _profAckGet() || {};
    Object.keys(row).forEach(function(k){ ack[k] = _jcopy(row[k]); });   /* -487: a copy: the screen edits the object it was given, and that is not what the server has */
    _profAck = ack; _profAckFarm = farm.active();
    try{ var k = _profAckKey(); if(k) localStorage.setItem(k, JSON.stringify(ack)); }catch(e){}
  }
  /* db column -> the name the app keeps it under, for the fields the settings save writes.
     Used after the server keeps its own row: this device adopts the server's values for
     everything the farmer did NOT change here, so the next save cannot push them back. */
  var _PROF_COL_TO_KEY = {
    name: 'farmName', owner_name: 'ownerName', province: 'province', region: 'region',
    farm_ha: 'farmHa', farm_type: 'farmType', fy_start_month: 'fyStartMonth', lang: 'lang',
    vat_registered: 'vatRegistered', vat_category: 'vatCategory', tax_number: 'taxNumber',
    utr: 'taxNumber', vat_number: 'vatNumber', entity_type: 'entityType', partners: 'partners',
    farm_address: 'farmAddr', paye_ref: 'payeRef', stock_mark: 'stockMark',
    stock_mark_type: 'stockMarkType', herd_mark: 'stockMark',
    bank_balance: 'bankBalance', bank_balance_at: 'bankBalanceAt',
    season_start_month: 'seasonStartMonth', budget_expense_target: 'budgetExpenseTarget',
    price_alerts: 'priceAlerts',   /* -394 */
    country: 'country', tenure: 'tenure', vat_scheme: 'vatScheme', bmb_flags: 'bmbFlags',   /* -404 */
    paye_frequency: 'payeFreq'   /* -415 */
  };
  function _profAdopt(st, mine){
    var ack = _profAckGet();
    if(!st || !ack) return;
    Object.keys(ack).forEach(function(col){
      if(mine && (col in mine)) return;                 // the farmer changed this here: keep it
      var key = _PROF_COL_TO_KEY[col];
      if(!key) return;                                  // rain, crop prices and the like live elsewhere
      var v = ack[col];
      if(v === undefined) return;
      if(col === 'partners'){ try{ v = (typeof v === 'string') ? JSON.parse(v) : v; }catch(e){ return; } }
      if(col === 'price_alerts') v = _alertsClean(v);
      if(col === 'bmb_flags' && typeof v === 'string'){ try{ v = JSON.parse(v); }catch(e){ return; } }
      st[key] = v;
    });
    /* Settings may be on screen with the OLD value still in its inputs - and Save settings reads the
       inputs, so it would write the old value straight back (seen live, 16 Sep 2026). Tell the app. */
    try{ if(typeof global.aiProfileAdopted === 'function') global.aiProfileAdopted(); }catch(e){}
  }
  function _profChanged(payload){
    var out = {};
    Object.keys(payload).forEach(function(k){
      var ack = _profAckGet();
      if(!ack || !(k in ack) || !_profSameValue(ack[k], payload[k])) out[k] = payload[k];
    });
    return out;
  }
  /* -489: the budget, the tax plan and the phone's money figures are written to the farm's row on their own, often by the app itself. The
     row's new version is noted only if this device had seen the one before: noting it regardless made the next settings save think it was
     up to date, and it sent its older settings over another device's. The figures themselves are always saved. */
  async function _farmPart(fid, vals){
    var cols = Object.keys(vals).concat(['updated_at']).join(','), ack = _profAckGet(), r, row;
    if(ack && ack.updated_at){
      r = await client().from('farms').update(vals).eq('id', fid).eq('updated_at', ack.updated_at).select(cols);
      if(r.error) return r;
      if((r.data || []).length){ try{ _profNoteAck(r.data[0]); }catch(e){} return r; }
    }
    r = await client().from('farms').update(vals).eq('id', fid).select(cols);
    try{ if(!r.error && (r.data || []).length){ row = Object.assign({}, r.data[0]); if(ack && ack.updated_at) delete row.updated_at; _profNoteAck(row); } }catch(e){}
    return r;
  }
  /* One statement: send the changed fields, read back what the server kept. */
  async function _profWrite(fid, payload){
    var keys = Object.keys(payload);
    if(!keys.length) return { skipped: true };
    var q = client().from('farms').update(payload).eq('id', fid);
    /* The write only applies while the row is still the version this device last read: a row
       that has moved on matches nothing, so 0 rows come back and the caller knows it was kept.
       This does not depend on a database trigger - SA's farms table already carries an older
       trigger that stamps updated_at BEFORE any guard would run, so a guard could never see the
       version the client sent (probed live, 16 Sep 2026). Proved on the live row: a stale
       version updates 0 rows, the current version updates 1 and stamps a new one. */
    var ack = _profAckGet();
    if(ack && ack.updated_at) q = q.eq('updated_at', ack.updated_at);
    var r = await q.select(keys.concat(['updated_at']).join(','));
    if(r.error) return { error: r.error };
    var rows = r.data || [];
    if(!rows.length) return { stale: true };
    var row = rows[0];
    var kept = keys.every(function(k){ return _profSameValue(row[k], payload[k]); });
    if(kept){ _profNoteAck(row); return { ok: true, row: row }; }
    return { stale: true, row: row };
  }
  /* -348 farms.prefs carries more than one thing, and each key belongs to a different
     screen. Both directions go through a named function so a harness can drive them:
     the failure they guard against - one key quietly dropping the other - only appears
     on a farm that has both, which is the farm nobody tests on.

     Year-end stock counts live here rather than in a column of their own because the
     shape belongs to the stock sheet, nothing queries it relationally, and prefs already
     exists on every live database - so it reaches a real farm with no migration. */
  /* -475 (JM-07 a): each loan repayment's interest / capital split, keyed by the record's client uid. Merged key by key:
     the newer booking (at) wins, the server's on a tie, and a booking the server has not got yet is kept. */
  function _lsplitMerge(srv, loc){
    var out = {}, S = (srv && typeof srv === 'object') ? srv : {}, L = (loc && typeof loc === 'object') ? loc : {};
    Object.keys(S).forEach(function(k){ if(S[k] && typeof S[k] === 'object') out[k] = S[k]; });
    Object.keys(L).forEach(function(k){ var l = L[k], v = out[k]; if(!l || typeof l !== 'object') return; if(!v || (+l.at || 0) > (+v.at || 0)) out[k] = l; });
    return out;
  }
  /* -477 (F2): the shape of prefs.common, lists only */
  function _commonClean(c){ c = (c && typeof c === 'object') ? c : {}; var L = function(x){ return Array.isArray(x) ? x.filter(function(r){ return r && typeof r === 'object' && r.id; }) : []; };
    return { rights: L(c.rights), crofts: L(c.crofts), stock: L(c.stock) }; }
  function _profPrefsApply(prefs, p){
    if(!p || !prefs || typeof prefs!=='object') return p;
    if(prefs.poa   && typeof prefs.poa==='object')   p.poaHmrc     = prefs.poa;
    if(prefs.stock && typeof prefs.stock==='object') p.stockCounts = prefs.stock;
    /* -369: the year end (sign-off D3) and the cash/accruals basis. The basis was set in
       Settings and never saved anywhere but this browser, so two devices could work out
       different tax for the same farm. */
    if(prefs.yearEnd==='31mar' || prefs.yearEnd==='5apr') p.fyYearEnd = prefs.yearEnd;
    if(typeof prefs.cashBasis==='boolean') p.cashBasis = prefs.cashBasis;
    /* -388 batch 3 (D3/D4/D5): the livestock year end - each year's closing stock by herd and
       class (next year's opening), herd basis elections by class and an accountant's value per
       class. Farm-level and not queried relationally, so it rides in prefs like the stock count. */
    if(prefs.ls && typeof prefs.ls==='object') p.lsYear = prefs.ls;
    /* -391 (D6): the separate marketing opt-in {optIn, at, version}. Farm-level and never
       queried, so it rides in prefs - no new column. */
    if(prefs.marketing && typeof prefs.marketing==='object') p.marketingOptIn = prefs.marketing;
    /* -399 (8A): what this farm's people have dismissed (the Spreadsheet's first-time card). Never queried: prefs. */
    if(prefs.ui && typeof prefs.ui==='object') p.uiPrefs = prefs.ui;
    if(prefs.kinds && typeof prefs.kinds==='object') p.farmKinds = prefs.kinds;   /* -487: what the farm grows and keeps ({crops, orchards, livestock, at}). Prefs, no SQL. */
    /* -443: the farm's TB answers (area, interval, restriction, last whole-herd test). Farm-level, never queried: prefs. */
    if(prefs.tb && typeof prefs.tb==='object') p.tbPrefs = prefs.tb;
    /* -448 (prod test 26 Nov): the CPH number was kept in this browser only - no column held it - so a second
       computer, a cleared cache or the phone had none, and every movement form and pack went out without it.
       Farm-level, never queried: prefs, no SQL. */
    if(typeof prefs.cph==='string' && prefs.cph.trim()) p.cphNumber = prefs.cph.trim().slice(0, 20);
    /* -473 (S1): the water licence year's first day ('MM-DD'). Farm-level, never queried: prefs, no SQL. */
    if(prefs.water && typeof prefs.water==='object' && /^\d{2}-\d{2}$/.test(String(prefs.water.yearStart||''))) p.waterYearStart = prefs.water.yearStart;
    /* -474 (MON-03): each loan's rate history ({id:{rates:[{from,was}]}}), so a rate change never rewrites past months' interest.
       Farm-level, never queried: prefs, no SQL (the loans table has no column for it). */
    if(prefs.loans && typeof prefs.loans==='object') p.loanMeta = prefs.loans;
    if(prefs.lsplit && typeof prefs.lsplit==='object'){ var _locLs = null; try{ _locLs = (global.ST && global.ST.loanSplit) || null; }catch(e){} p.loanSplit = _lsplitMerge(prefs.lsplit, _locLs); }   /* -475 (JM-07 a) */
    /* -474 (TAX-006): a company's associated companies and a short accounting period (corporation tax limits). Prefs, no SQL. */
    /* -474 (JT-05): the company's first day, and the business type of the years before it. Prefs, no SQL. */
    if(prefs.ent && typeof prefs.ent==='object' && /^\d{4}-\d{2}-\d{2}$/.test(String(prefs.ent.from||''))){ p.companyFrom = prefs.ent.from; p.entityBefore = (prefs.ent.before==='partnership')?'partnership':'sole'; }
    if(prefs.basis && typeof prefs.basis==='object') p.basisYears = prefs.basis;   /* -474 (JT-07): each past tax year's profit basis */
    if(prefs.badj && typeof prefs.badj==='object') p.basisAdj = prefs.badj;   /* -476 (JT-07): the farmer's figures for leaving the cash basis ({fy:{debtors,bills,advance}}). Prefs, no SQL. */
    if(prefs.org && typeof prefs.org==='object') p.organicStatus = prefs.org;   /* -477 (F3): organic status, conversion dates, control body, licence and the sale tags. Prefs, no SQL. */
    if(prefs.oth && typeof prefs.oth==='object') p.otherIncome = prefs.oth;   /* -474 (UCA-07): other income and tax taken, by tax year */
    /* -477 (F2): rights of common, crofts and stock on a common ({rights, crofts, stock}). Farm-level, never queried: prefs, no SQL. */
    if(prefs.common && typeof prefs.common==='object') p.commonLand = _commonClean(prefs.common);
    if(typeof prefs.trade==='string' && /^\d{4}-\d{2}-\d{2}$/.test(prefs.trade)) p.tradeFrom = prefs.trade;   /* -474 (UCB-05) */
    if(typeof prefs.lossClaim==='boolean') p.lossClaim = prefs.lossClaim;   /* -474 (UCB-02) */
    if(prefs.ct && typeof prefs.ct==='object'){ if(+prefs.ct.assoc>0) p.ctAssoc = +prefs.ct.assoc; if(+prefs.ct.months>0 && +prefs.ct.months<12) p.ctMonths = +prefs.ct.months; }
    /* -477 (F4 a): each orchard block's blossom records by year ({"<block local_id>":{"2027":{firstBloom,fullBloom,petalFall,
       frostNights:[],hives:[]}}}) and each orchard spray's type ({"<spray local_id>":"insecticide"}). Farm records nothing
       queries relationally: prefs, no SQL (orchard_blocks and orchard_sprays have no column for them). */
    if(prefs.bloom && typeof prefs.bloom==='object') p.bloomRecs = prefs.bloom;
    if(prefs.sprayKind && typeof prefs.sprayKind==='object') p.orSprayKind = prefs.sprayKind;
    /* medicine B2.2: how the farm milks ({mode:'1x'|'2x'|'3x'|'robot', times:['05:00','16:00'], at}). Farm-level, never queried: prefs, no SQL. */
    if(prefs.milking && typeof prefs.milking==='object' && /^(1x|2x|3x|robot)$/.test(String(prefs.milking.mode||''))) p.milking = prefs.milking;
    if(typeof prefs.phone==='string') p.farmPhone = prefs.phone.slice(0, 30);   /* -481 (BQ-6): '' = removed on purpose, so another computer drops it too */
    if(Array.isArray(prefs.medCerts)) p.medCerts = prefs.medCerts;
    if(prefs.buyers && typeof prefs.buyers==='object') p.lsBuyers = prefs.buyers;   /* Livestock release 3: what each abattoir wants (shape, fat, weight, age). Prefs, no SQL. */
      /* -481 (BQ-5): the owner's or family's medicines certificates. Prefs, no SQL. */
    if(prefs.cash && typeof prefs.cash==='object' && Array.isArray(prefs.cash.steps)) p.cashPlan = prefs.cash;   /* -497: the plan saved from the forecast's options. Prefs, no SQL. */
    return p;
  }
  function _profPrefsNext(prev, st){
    var has=false, next=Object.assign({}, (prev && typeof prev==='object') ? prev : {});
    if(st && st.poaHmrc     && typeof st.poaHmrc==='object'){     next.poa   = st.poaHmrc;     has=true; }
    if(st && st.stockCounts && typeof st.stockCounts==='object'){ next.stock = st.stockCounts; has=true; }
    if(st && (st.fyYearEnd==='31mar' || st.fyYearEnd==='5apr')){ next.yearEnd = st.fyYearEnd; has=true; }
    if(st && typeof st.cashBasis==='boolean'){ next.cashBasis = st.cashBasis; has=true; }
    if(st && st.lsYear && typeof st.lsYear==='object'){ next.ls = st.lsYear; has=true; }   /* -388 */
    if(st && st.marketingOptIn && typeof st.marketingOptIn==='object'){ next.marketing = st.marketingOptIn; has=true; }   /* -391 */
    if(st && st.uiPrefs && typeof st.uiPrefs==='object'){ next.ui = st.uiPrefs; has=true; }   /* -399 */
    if(st && st.farmKinds && typeof st.farmKinds==='object'){ if(!(next.kinds && String(next.kinds.at||'')>String(st.farmKinds.at||''))) next.kinds = st.farmKinds; has=true; }   /* -487: the later choice wins */
    if(st && st.tbPrefs && typeof st.tbPrefs==='object'){ next.tb = st.tbPrefs; has=true; }   /* -443 */
    /* -448: the CPH. A blank never overwrites the server's (as farm_ha, -434 R9): a new device starts blank and
       must not wipe the holding's number. A CPH kept only in a browser before -448 goes up on its first save. */
    if(st && typeof st.cphNumber==='string' && st.cphNumber.trim()){ next.cph = st.cphNumber.trim().slice(0, 20); has=true; }
    if(st && typeof st.waterYearStart==='string' && /^\d{2}-\d{2}$/.test(st.waterYearStart)){ next.water = { yearStart: st.waterYearStart }; has=true; }   /* -473 (S1) */
    if(st && st.loanMeta && typeof st.loanMeta==='object'){ next.loans = st.loanMeta; has=true; }   /* -474 (MON-03) */
    if(st && st.loanSplit && typeof st.loanSplit==='object' && Object.keys(st.loanSplit).length){ next.lsplit = _lsplitMerge(next.lsplit, st.loanSplit); has=true; }   /* -475 (JM-07 a) */
    if(st && st.basisYears && typeof st.basisYears==='object'){ next.basis = st.basisYears; has=true; }   /* -474 (JT-07) */
    if(st && st.basisAdj && typeof st.basisAdj==='object'){ next.badj = st.basisAdj; has=true; }   /* -476 (JT-07) */
    if(st && st.organicStatus && typeof st.organicStatus==='object'){ next.org = st.organicStatus; has=true; }   /* -477 (F3) */
    if(st && st.otherIncome && typeof st.otherIncome==='object'){ next.oth = st.otherIncome; has=true; }   /* -474 (UCA-07) */
    /* -477 (F2): sent once the farm has a record, or the server already holds the key (so removing the last one, or a fresh start,
       reaches it). A farm that never used it never gets an empty key written (no write on load). */
    if(st && st.commonLand && typeof st.commonLand==='object'){ var _cm = _commonClean(st.commonLand);
      if(_cm.rights.length || _cm.crofts.length || _cm.stock.length || (next.common && typeof next.common==='object')){ next.common = _cm; has=true; } }
    if(st && st.tradeFrom!==undefined){ next.trade = st.tradeFrom||null; has=true; }   /* -474 (UCB-05) */
    if(st && typeof st.lossClaim==='boolean'){ next.lossClaim = st.lossClaim; has=true; }   /* -474 (UCB-02) */
    if(st && st.companyFrom!==undefined){ next.ent = st.companyFrom ? { from: st.companyFrom, before: st.entityBefore||'sole' } : null; has=true; }   /* -474 (JT-05) */
    if(st && (st.ctAssoc!=null || st.ctMonths!=null)){ next.ct = { assoc: +st.ctAssoc||0, months: +st.ctMonths||12 }; has=true; }   /* -474 (TAX-006) */
    if(st && st.bloomRecs && typeof st.bloomRecs==='object'){ next.bloom = st.bloomRecs; has=true; }   /* -477 (F4 a) */
    if(st && st.orSprayKind && typeof st.orSprayKind==='object'){ next.sprayKind = st.orSprayKind; has=true; }   /* -477 (F4 a) */
    if(st && st.milking && typeof st.milking==='object' && /^(1x|2x|3x|robot)$/.test(String(st.milking.mode||''))){ next.milking = { mode: st.milking.mode, times: (Array.isArray(st.milking.times)?st.milking.times:[]).filter(function(x){ return /^\d{2}:\d{2}$/.test(String(x)); }).slice(0,3), at: st.milking.at||null }; has=true; }
    if(st && typeof st.farmPhone==='string' && (st.farmPhone.trim() || typeof next.phone==='string')){ next.phone = st.farmPhone.trim().slice(0, 30); has=true; }   /* -481 (BQ-6) */
    if(st && Array.isArray(st.medCerts) && (st.medCerts.length || Array.isArray(next.medCerts))){ next.medCerts = st.medCerts; has=true; }   /* -481 (BQ-5) */   /* medicine B2.2 */
    if(st && st.lsBuyers && typeof st.lsBuyers==='object' && (Object.keys(st.lsBuyers).length || (next.buyers && Object.keys(next.buyers).length))){ /* an empty list goes only where the server still holds one (Start again) */ next.buyers = st.lsBuyers; has=true; }
    /* -497: an empty plan goes only where the server still holds one (every step taken off, or Start again) */
    if(st && ((st.cashPlan && Array.isArray(st.cashPlan.steps) && st.cashPlan.steps.length) || (next.cash && st.cashPlan!==undefined))){ next.cash = (st.cashPlan && Array.isArray(st.cashPlan.steps)) ? st.cashPlan : { steps: [] }; has=true; }
    return has ? next : null;
  }

  /* -487: another device saved its settings first. farms.prefs is one column holding many settings, so sending this device's whole copy
     put its older ones back over what the other device had just saved (organic status, the water year...). Only the settings changed
     here since the last load go on top of the server's copy; the rest are taken from it, on this device too. */
  function _prefsOnTop(base, mine, fresh, st){
    var b=(base && typeof base==='object')?base:{}, f=(fresh && typeof fresh==='object')?fresh:{}, out=Object.assign({}, f), theirs={};
    Object.keys(mine||{}).forEach(function(k){ if(!_profSameValue(mine[k], b[k])) out[k]=_merge3(b[k], mine[k], f[k]); });
    if(f.kinds && out.kinds && String(f.kinds.at||'')>String(out.kinds.at||'')) out.kinds=f.kinds;   /* what the farm grows: the later choice */
    if(f.lsplit && out.lsplit) out.lsplit=_lsplitMerge(f.lsplit, out.lsplit);
    var now=_profPrefsNext(b, st)||{};   /* anything typed since this save began is left alone */
    Object.keys(out).forEach(function(k){ if(!_profSameValue(out[k], (mine||{})[k]) && _profSameValue(now[k], (mine||{})[k])) theirs[k]=out[k]; });
    try{ var p=_profPrefsApply(_jcopy(theirs), {}); Object.keys(p).forEach(function(k){ if(p[k]!=null) st[k]=p[k]; }); }catch(e){}
    return out;
  }

  function profileFromDb(r){ if(!r) return null; var p={};
    _profNoteAck(r);   /* what the server has, field by field */
    if(r.name!=null) p.farmName=r.name;
    if(r.owner_name!=null) p.ownerName=r.owner_name;
    if(r.region!=null) p.region=r.region;
    if(r.farm_ha!=null) p.farmHa=Number(r.farm_ha);
    if(r.farm_type!=null) p.farmType=r.farm_type;
    if(r.fy_start_month!=null) p.fyStartMonth=parseInt(r.fy_start_month,10);
    if(r.lang!=null) p.lang=r.lang;
    if(r.vat_registered!=null) p.vatRegistered=!!r.vat_registered;
    if(r.utr!=null) p.taxNumber=r.utr;
    if(r.vat_number!=null) p.vatNumber=r.vat_number;
    if(r.entity_type!=null) p.entityType=r.entity_type;
    if(r.farm_address!=null) p.farmAddr=r.farm_address;
    if(r.paye_ref!=null) p.payeRef=r.paye_ref;
    if(r.herd_mark!=null) p.stockMark=r.herd_mark;
    if(r.herd_mark_type!=null) p.stockMarkType=r.herd_mark_type;
    /* Partners and their profit shares. A partnership return cannot be produced without
       them, so losing them on a device change would lose the allocation statement. */
    if(r.partners!=null){
      try{ p.partners = (typeof r.partners==='string') ? JSON.parse(r.partners) : r.partners; }
      catch(e){ p.partners = []; }
    }
    return p; }
  /* -400 (B9): the profile in ONE read of the farm row, not four or five in a row. The columns
     are the same ones the separate reads asked for, and each part is applied by the same code in
     the same order (so what is noted as "the server's copy" is the same, field by field). Only
     columns behind a probe that said yes are asked for. If that one read is refused for any
     reason - an older database without the rain or prefs columns is the expected one - the
     separate reads run exactly as before, each on its own, so a missing column still never
     loses the farm name. */
  var _PROF_CORE='name,owner_name,region,farm_ha,farm_type,fy_start_month,lang,vat_registered,utr,vat_number,entity_type,partners,herd_mark,herd_mark_type,farm_address,paye_ref,updated_at';
  var _PROF_RAIN='rain_lat,rain_lon,rain_town,rain_postcode,rain_nation,rain_prefs';
  function _pickCols(row, cols){ var o={}; cols.split(',').forEach(function(c){ if(Object.prototype.hasOwnProperty.call(row,c)) o[c]=row[c]; }); return o; }
  load.profile = async function(farmId){
    farmId=farmId||farm.active();
    var one=null;
    try{
      const r1=await client().from('farms').select(_PROF_CORE+','+_PROF_RAIN+',prefs'+(CAN_FARM_CONSENT?',consent_version,consent_accepted_at':'')+(CAN_FARM_ALERTS?',price_alerts':'')+(CAN_FARM_BMB?',country,tenure,vat_scheme,bmb_flags':'')+(CAN_FARM_VATCAT?',vat_category':'')+(CAN_FARM_PAYEFREQ?',paye_frequency':'')).eq('id',farmId).single();   /* -414 */
      if(r1 && !r1.error && r1.data) one=r1.data;
    }catch(e){ one=null; }
    /* each part's read: from the one row when it came, else its own request as before */
    /* -488: a column the one read did not ask for is read on its own, never taken as empty (paye_frequency was left out of it, so a
       second device never learned the farm pays quarterly and sent its own "monthly" back) */
    var part=function(cols, own){ return (one && cols.split(',').every(function(c){ return c in one; })) ? Promise.resolve({ data:_pickCols(one, cols), error:null }) : own(); };
    const r=await part(_PROF_CORE, function(){ return client().from('farms').select(_PROF_CORE).eq('id',farmId).single(); });
    if(r.error) throw r.error;
    var p=profileFromDb(r.data);
    /* Rainfall: where the farm is and how it keeps its rain book (tools/uk-rainfall-schema.sql).
       Its OWN request, so a database without the columns still loads the profile. */
    try{
      const rr=await part(_PROF_RAIN, function(){ return client().from('farms').select(_PROF_RAIN).eq('id',farmId).single(); });
      if(!rr.error && rr.data && p){
        _profNoteAck(rr.data);
        var R=rr.data, pr=R.rain_prefs; if(typeof pr==='string'){ try{ pr=JSON.parse(pr); }catch(e){ pr=null; } }
        var rnp={};
        if(R.rain_lat!=null && R.rain_lon!=null) rnp.loc={ lat:Number(R.rain_lat), lon:Number(R.rain_lon), town:R.rain_town||'', postcode:R.rain_postcode||'',
                                                          nation:R.rain_nation||'', county:(pr&&pr.county)||'', src:(pr&&pr.locSrc)||'postcode' };
        if(pr && typeof pr==='object') rnp.prefs=pr;
        if(rnp.loc || rnp.prefs) p._rain=rnp;
      }
    }catch(e){}

    /* Payments on account the farmer copied from their HMRC account live in farms.prefs.
       Read in their OWN request, so a database without the column still loads the
       profile - the same rule the save side follows for every optional column. */
    try{
      const rp=await part('prefs', function(){ return client().from('farms').select('prefs').eq('id',farmId).single(); });
      if(!rp.error && rp.data){
        var pr=rp.data.prefs; if(typeof pr==='string'){ try{ pr=JSON.parse(pr); }catch(e){ pr=null; } }
        _farmPrefs=(pr && typeof pr==='object') ? pr : {};
        _profNoteAck({ prefs: _farmPrefs });   /* -487: kept on this device, so a change made offline is told from what the server had */
        _profPrefsApply(_jcopy(_farmPrefs), p);
      }
    }catch(e){}
    /* -391 (D6): the accepted notice version was written to the farm row and never read
       back, so a second device (or a cleared cache) showed "not accepted" and would be
       asked again for what was already agreed. Its own request, behind the column probe. */
    if(CAN_FARM_CONSENT){
      try{
        const rc=await part('consent_version,consent_accepted_at', function(){ return client().from('farms').select('consent_version,consent_accepted_at').eq('id',farmId).single(); });
        if(!rc.error && rc.data && rc.data.consent_version)
          p.consent={ policyVersion:String(rc.data.consent_version), acceptedAt:rc.data.consent_accepted_at||null };
      }catch(e){}
    }
    /* -394 (B4-17): Market price alerts, on every device. Its own request behind the probe;
       the first load after the column exists carries this device's own alerts across once. */
    if(CAN_FARM_ALERTS){
      try{
        const ra=await part('price_alerts', function(){ return client().from('farms').select('price_alerts').eq('id',farmId).single(); });
        if(!ra.error && ra.data){
          _profNoteAck({ price_alerts: ra.data.price_alerts });
          var _pa=_alertsClean(ra.data.price_alerts), _pm=_migAlerts(_pa, global.ST && global.ST.priceAlerts, farmId);
          if(p) p.priceAlerts=_pm || _pa;
        }
      }catch(e){}
    }
    /* -404 (B10): where the farm is, who farms it, the VAT scheme and Build my budget's flags and answers. Behind its probe. */
    if(CAN_FARM_BMB){
      try{
        const rb=await part('country,tenure,vat_scheme,bmb_flags', function(){ return client().from('farms').select('country,tenure,vat_scheme,bmb_flags').eq('id',farmId).single(); });
        if(!rb.error && rb.data && p){ _profNoteAck({ country:rb.data.country, tenure:rb.data.tenure, vat_scheme:rb.data.vat_scheme, bmb_flags:rb.data.bmb_flags });
          var _bf=rb.data.bmb_flags; if(typeof _bf==='string'){ try{ _bf=JSON.parse(_bf); }catch(e){ _bf=null; } }
          if(rb.data.country) p.country=rb.data.country; if(rb.data.tenure) p.tenure=rb.data.tenure; if(rb.data.vat_scheme) p.vatScheme=rb.data.vat_scheme; if(_bf && typeof _bf==='object') p.bmbFlags=_bf; }
      }catch(e){}
    }
    /* -414: the VAT stagger, behind its probe. The server's answer wins; while the server has none, the FIRST load after the column
       exists carries this device's answer across once (a marker per farm; named in load.healed() so the sign-in load saves the
       profile straight after). No column: nothing read, nothing sent - the hydrate never touches this device's answer. */
    if(CAN_FARM_VATCAT){
      try{
        const rv=await part('vat_category', function(){ return client().from('farms').select('vat_category').eq('id',farmId).single(); });
        if(!rv.error && rv.data && p){ _profNoteAck({ vat_category: rv.data.vat_category });
          var _vc=_vatCatClean(rv.data.vat_category);
          if(_vc) p.vatCategory=_vc;
          else _migVatCat(_vatCatSaved(farmId), farmId); }
      }catch(e){}
    }
    /* -415: how the farm pays PAYE, the same way (no column: nothing read, nothing sent) */
    if(CAN_FARM_PAYEFREQ){
      try{
        const rq=await part('paye_frequency', function(){ return client().from('farms').select('paye_frequency').eq('id',farmId).single(); });
        if(!rq.error && rq.data && p){ _profNoteAck({ paye_frequency: rq.data.paye_frequency });
          var _pq=_payeFreqClean(rq.data.paye_frequency);
          if(_pq) p.payeFreq=_pq;
          else _migPayeFreq(_payeFreqSaved(farmId), farmId); }
      }catch(e){}
    }
    global.__AI_PROFILE_LOADED = true;   /* -391: the consent check waits for this */
    return p;
  };
  /* -414: the stagger values the farms.vat_category check list allows (tools/uk-414-tax-calendar.sql) */
  var _VAT_CATS = ['quarterly','quarterly2','quarterly3','monthly','annual'];
  function _vatCatClean(v){ v = (v == null) ? '' : String(v); return _VAT_CATS.indexOf(v) >= 0 ? v : null; }
  /* the stagger this device SAVED for this farm (its local snapshot, owner.farm = this farm) - never the in-memory default of a
     fresh device: a cleared browser loading first must not push stagger 1 over the answer another device holds */
  function _vatCatSaved(fid){
    try{ for(var i = 0; i < localStorage.length; i++){ var k = localStorage.key(i); if(!/^agri_uk_state_v\d+$/.test(k)) continue;
      var sn = JSON.parse(localStorage.getItem(k) || 'null'); if(sn && sn.owner && String(sn.owner.farm) === String(fid) && sn.ST) return _vatCatClean(sn.ST.vatCategory); } }catch(e){}
    return null;
  }
  /* -415: the PAYE frequencies the farms.paye_frequency check list allows */
  var _PAYE_FREQS = ['monthly','quarterly'];
  function _payeFreqClean(v){ v = (v == null) ? '' : String(v); return _PAYE_FREQS.indexOf(v) >= 0 ? v : null; }
  function _payeFreqSaved(fid){
    try{ for(var i = 0; i < localStorage.length; i++){ var k = localStorage.key(i); if(!/^agri_uk_state_v\d+$/.test(k)) continue;
      var sn = JSON.parse(localStorage.getItem(k) || 'null'); if(sn && sn.owner && String(sn.owner.farm) === String(fid) && sn.ST) return _payeFreqClean(sn.ST.payeFreq); } }catch(e){}
    return null;
  }
  function _migPayeFreq(local, fid){
    if(!CAN_FARM_PAYEFREQ || !fid || _migDone('payefreq', fid)) return 0;
    var v = _payeFreqClean(local); _migMark('payefreq', fid, v ? 1 : 0);
    if(!v || v === 'monthly') return 0; _MIGRATED['farms.paye_frequency'] = 1; return 1;
  }
  function _migVatCat(local, fid){
    if(!CAN_FARM_VATCAT || !fid || _migDone('vatcat', fid)) return 0;
    var v = _vatCatClean(local); _migMark('vatcat', fid, v ? 1 : 0);
    if(!v) return 0; _MIGRATED['farms.vat_category'] = 1; return 1;
  }
  var _farmPrefs=null;
  /* -404: the farm's Build my budget columns, sent only once the farm has them (a farm that never built keeps the server's nulls) */
  function _bmbProfOut(st){ if(!CAN_FARM_BMB || !st) return {}; var o={}; if(st.country) o.country=String(st.country); if(st.tenure) o.tenure=String(st.tenure); if(st.vatScheme) o.vat_scheme=String(st.vatScheme);
    if(st.bmbFlags && typeof st.bmbFlags==='object') o.bmb_flags=st.bmbFlags; return o; }
  var _profSnap=null;
  /* -414: the tax calendar's answer, written down for the phone (farms.tax_plan) - the SA -463 writer. */
  const taxPlan = {
    async save(plan){
      const fid=farm.active(); if(!fid || !CAN_TAX_PLAN || !plan) return false;
      const r=await _farmPart(fid, { tax_plan: plan });
      if(r.error){ console.warn('Tax plan not saved - run tools/uk-414-tax-calendar.sql. (' + (r.error.message || r.error) + ')'); return false; }
      return true;
    }
  };
  /* -415 class 7: the phone's money, worked out on the one engine, written down for the phone (farms.home_money) - the SA -469 writer. */
  const homeMoney = {
    async save(snap){
      const fid=farm.active(); if(!fid || !CAN_HOME_MONEY || !snap) return false;
      const r=await _farmPart(fid, { home_money: snap });
      if(r.error){ console.warn('Phone money figures not saved - run tools/uk-415-home-money.sql. (' + (r.error.message || r.error) + ')'); return false; }
      return true;
    }
  };
  const profile = {
    /* -442-sus7 (B8): ai-auth's hydrate has just taken the server's rain settings into ST_RAIN */
    rainBase(){ return _rainBaseGet(); },
    rainAdopted(p){ if(typeof p === 'string'){ try{ p = JSON.parse(p); }catch(e){ p = null; } } _rainBaseSet(p); },
    // Update only the fields actually provided — never null out an existing value.
    // Core columns (always present) save first and independently of the
    // registration columns (vat_registered/utr/vat_number, added by
    // settings_profile_schema.sql) so a missing migration can never block the
    // whole save — the symptom that would otherwise be "nothing saved".
    async save(st){
      if(!st) return; const fid=farm.active(); if(!fid) return;
      var core={}, extra={};
      if(st.farmName) core.name=st.farmName;
      if(st.ownerName) core.owner_name=st.ownerName;
      if(st.region) core.region=st.region;
      if(st.farmHa!=null && st.farmHa!=='' && Number(st.farmHa)>0) core.farm_ha=Number(st.farmHa);   /* -434 R9: a blank (0 in memory) never overwrites the server's blank */
      if(st.farmType) core.farm_type=st.farmType;
      if(st.fyStartMonth!=null) core.fy_start_month=parseInt(st.fyStartMonth,10);
      if(st.lang) core.lang=st.lang;
      if(st.vatRegistered!=null) extra.vat_registered=!!st.vatRegistered;
      if(st.taxNumber) extra.utr=st.taxNumber;
      if(st.vatNumber) extra.vat_number=st.vatNumber;
      if(st.entityType) extra.entity_type=st.entityType;
      if(st.farmAddr!=null) extra.farm_address=st.farmAddr;
      if(st.payeRef!=null) extra.paye_ref=st.payeRef;
      if(st.stockMark!=null) extra.herd_mark=st.stockMark;
      if(st.stockMarkType!=null) extra.herd_mark_type=st.stockMarkType;
      /* Privacy consent (UK GDPR). Captured by the onboarding gate as {policyVersion, acceptedAt}
         but, until now, only ever stored in the browser \u2014 a cleared cache erased the
         proof that consent was ever given. Written in its OWN statement and gated on
         the column probe, on the same rule as `extra`: a database that has not had the
         consent migration must not lose the farm name along with it. */
      /* Partners ride with the registration columns, behind their own probe, on the
         same rule: a database without the partners migration must still save the farm
         name. Stored as JSON because the shape (name, share, salary, capital) belongs
         to the partnership statement, not to a relational model anything else queries. */
      if(CAN_FARM_PARTNERS && Array.isArray(st.partners)) extra.partners=JSON.stringify(st.partners);
      var cons={};
      if(CAN_FARM_CONSENT && st.consent && st.consent.policyVersion){
        cons.consent_version    = st.consent.policyVersion;
        cons.consent_accepted_at= st.consent.acceptedAt || new Date().toISOString();
      }
      /* Payments on account from HMRC, merged into farms.prefs so any other key there
         survives. Its own statement: a database without the column still saves the rest. */
      /* Merged onto whatever prefs already holds, never replacing it: saving a stock
         count must not drop the payments on account, nor the other way round. */
      var prefBase=_farmPrefs || (_profAckGet()||{}).prefs, pref=_jcopy(_profPrefsNext(prefBase, st));   /* -487: a copy, so it is what was sent whatever is typed meanwhile */
      /* Rainfall: where the farm is and how it keeps its rain book, in their own
         statement so a database without the columns still saves the rest. Sent
         only once a rain setting was chosen on, or brought to, this device, so a
         device still on the defaults never writes over another's choice. */
      var rainc={};
      if(CAN_FARM_RAIN){
        try{
          var _r=global.ST_RAIN;
          if(_r && _r.prefsSet){
            var _L=_r.loc;
            rainc.rain_lat=_L?Number(_L.lat):null; rainc.rain_lon=_L?Number(_L.lon):null;
            rainc.rain_town=_L?(_L.town||null):null; rainc.rain_postcode=_L?(_L.postcode||null):null; rainc.rain_nation=_L?(_L.nation||null):null;
            rainc.rain_prefs={ mode:_r.mode||'farm', yearStart:_r.yearStart||null, normalOverride:(_r.normal&&_r.normal.override)||null,
              notKept:Array.isArray(_r.notKept)?_r.notKept:[], fillFromSat:_r.fillFromSat!==false, fillSet:!!_r.fillSet, conv09:_r.conv09!==false,
              soils:_r.soils||null, nvz:(_r.nvz===true||_r.nvz===false)?_r.nvz:null,
              fitMm:(_r.rule&&_r.rule.fitMm)||20, fitDays:(_r.rule&&_r.rule.fitDays)||7,
              county:(_L&&_L.county)||'', locSrc:(_L&&_L.src)||'',
              drillDays:_r.drillDays||null, drillContractor:!!_r.drillContractor, land:_r.land||null,
              fieldLimits:(_r.fieldLimits&&typeof _r.fieldLimits==='object')?_r.fieldLimits:{}, wetSeen:_r.wetSeen||'' };
            /* -445 (decision 3): Scotland's zone answer, merged by key (farm_rain_prefs_merge). Sent only once answered on, or brought
               to, this device: a device that never held it never sends a null over the phone's answer. */
            if(_r.scotZone==='north'||_r.scotZone==='south'||_r.scotZone==='unsure') rainc.rain_prefs.scotZone=_r.scotZone;
          }
        }catch(e){}
      }
      /* -394: the Market price alerts, their own statement behind their own probe. */
      var alerts=(CAN_FARM_ALERTS && Array.isArray(st.priceAlerts)) ? { price_alerts: _alertsClean(st.priceAlerts) } : {};
      var bmbc=_bmbProfOut(st);   /* -404 */
      var vatc=(CAN_FARM_VATCAT && _vatCatClean(st.vatCategory)) ? { vat_category: _vatCatClean(st.vatCategory) } : {};   /* -414: D save */
      var payq=(CAN_FARM_PAYEFREQ && _payeFreqClean(st.payeFreq)) ? { paye_frequency: _payeFreqClean(st.payeFreq) } : {};   /* -415 */
      var snap=JSON.stringify({c:core,e:extra,k:cons,p:pref,r:rainc,a:alerts,b:bmbc,v:vatc,q:payq}); if(snap===_profSnap) return;
      /* -442-sus7 (B8): the rain settings are merged on the server (farm_rain_prefs_merge, tools/uk-sus7-phone.sql), so a key another
         device set - the phone's NVZ answer - is never written over. Only the keys that differ from the server's last copy go; a key
         this device does not hold is never sent. A project without the function keeps the -441 whole write in the rain group. */
      var rainMergeErr = null;
      if(rainc.rain_prefs && !_rpcGone['farm_rain_prefs_merge']){
        var _rp = rainc.rain_prefs, _ack = _profAckGet(), _old = _rainBaseGet() || (_ack ? _ack.rain_prefs : undefined);
        if(typeof _old === 'string'){ try{ _old = JSON.parse(_old); }catch(e){ _old = null; } }
        var _have = !!(_old && typeof _old === 'object'), _rpatch = {};
        Object.keys(_rp).forEach(function(k){ if(!_have || !(k in _old) || !_profSameValue(_old[k], _rp[k])) _rpatch[k] = _rp[k]; });
        delete rainc.rain_prefs;
        if(Object.keys(_rpatch).length){
          var _rm = await _mergeRpc('farm_rain_prefs_merge', { p_farm: fid, p_patch: _rpatch });
          if(_rm.missing) rainc.rain_prefs = _rp;
          else if(_rm.error){ rainMergeErr = _rm.error; try{ console.warn('Profile: rainfall settings not saved (' + (_rm.error.message || _rm.error) + ')'); }catch(e){} }
          /* the base becomes this device's last copy plus what it just sent - NOT the server's merged copy (see _rainBase) */
          else _rainBaseSet(Object.assign({}, _have ? _old : {}, _rpatch));
        }
      }
      /* Only what differs from the row the server last confirmed. */
      var groups = [
        { all: core,  fatal: true },
        { all: extra, warn: 'Profile: optional fields (VAT/tax/business-type) not saved \u2014 run the profile-schema migrations in Supabase.' },
        { all: cons,  warn: 'Profile: privacy consent not recorded \u2014 run the consent migration in Supabase.' },
        { all: (pref ? { prefs: pref } : {}), warn: 'Profile: payments on account and year-end stock not saved', done: function(){ _farmPrefs = pref; } },
        { all: rainc, warn: 'Profile: rainfall location and settings not saved \u2014 run tools/uk-rainfall-schema.sql in Supabase.' },
        { all: alerts, warn: 'Profile: price alerts not saved \u2014 run tools/uk-pilot-followup-columns.sql in Supabase.' },
        { all: bmbc, warn: 'Profile: Build my budget answers not saved \u2014 run tools/uk-b10-404.sql in Supabase.' },   /* -404 */
        { all: vatc, warn: 'Profile: VAT stagger not saved \u2014 run tools/uk-414-tax-calendar.sql in Supabase.' },   /* -414 */
        { all: payq, warn: 'Profile: how you pay PAYE not saved \u2014 run tools/uk-415-home-money.sql in Supabase.' }   /* -415 */
      ];
      var extraOk = !rainMergeErr, firstErr = rainMergeErr, stale = [];
      for(var gi = 0; gi < groups.length; gi++){
        var g = groups[gi];
        g.body = _profChanged(g.all);
        if(!Object.keys(g.body).length) continue;
        var res = await _profWrite(fid, g.body);
        if(res.error){
          if(g.fatal) throw res.error;
          extraOk = false; firstErr = firstErr || res.error;
          try{ console.warn(g.warn + ' (' + (res.error.message || res.error) + ')'); }catch(e){}
        } else if(res.stale){ stale.push(g); }
        else if(g.done) g.done();
      }
      if(stale.length){
        /* The server kept a newer row: re-read it, adopt everything the farmer did NOT change on
           this device (otherwise this device's older copy of those fields would be sent as if it
           were an edit), then send only what the farmer did change here. */
        var _ack0 = _jcopy(_profAckGet()) || {};   /* -487: what this device had from the server before it re-reads */
        try{ await load.profile(fid); }catch(e){}
        var mine = {}; stale.forEach(function(g){ Object.keys(g.body).forEach(function(k){ mine[k] = true; }); });
        try{ _profAdopt(st, mine); }catch(e){}
        stale.forEach(function(g){ if(!g.body.bmb_flags) return; var _was=g.body.bmb_flags, _m=_merge3(_ack0.bmb_flags, _was, (_profAckGet()||{}).bmb_flags);   /* -487 */
          if(_profSameValue(st.bmbFlags, _was)) st.bmbFlags=_jcopy(_m); g.body.bmb_flags=_m; });
        for(var si = 0; si < stale.length; si++){
          var s2 = stale[si], done2 = false, r2 = null;
          /* Up to three rounds, not one. The guard is optimistic concurrency on
             farms.updated_at, and losing it once is ordinary: the row moves whenever
             anything else writes to it, and a page load writes to it. Giving up after a
             single retry turned "somebody else touched the row a moment ago" into a
             refused save - proved on a live account, where the farmer was told the figure
             had not reached the server while the only other writer was this same page
             finishing its own hydrate. Each round re-reads the row first, so it is always
             a fresh version that is sent, and the loop is bounded so a genuinely
             contested row still fails rather than spinning. */
          for(var at = 0; at < 3 && !done2; at++){
            /* Re-read the row so the next attempt carries a fresh version - but do NOT
               adopt into `st` again. The one adoption above is what stops this device
               sending its older copy of fields the farmer did not touch; repeating it on
               every round writes server values back over whatever the farmer has typed
               SINCE the save started, and _profAdopt also refills the Settings inputs
               from them. A retry that takes a second or two would quietly undo the very
               correction the farmer had just made - which is exactly what a farmer does
               after a refused save. The retry does not need it: body2 is computed from
               s2.body against the ack, and never reads `st`. */
            if(at > 0){ try{ await load.profile(fid); }catch(e){} }
            if(s2.body && s2.body.prefs){ pref = _prefsOnTop(prefBase, pref, _farmPrefs, st); prefBase = _farmPrefs; s2.body = { prefs: pref }; }
            var body2 = _profChanged(s2.body);
            if(!Object.keys(body2).length){ done2 = true; if(s2.done) s2.done(); break; }
            r2 = await _profWrite(fid, body2);
            if(r2.error){
              if(s2.fatal) throw r2.error;
              extraOk = false; firstErr = firstErr || r2.error;
              done2 = true;
            } else if(!r2.stale){
              done2 = true; if(s2.done) s2.done();
            }
          }
          if(!done2 && r2 && r2.stale){
            extraOk = false;
            firstErr = firstErr || Object.assign(new Error('These settings were changed on another device'), { code: 'stale' });
          }
        }
      }
      if(extraOk) _profSnap=snap;
      /* A refused statement is a failed save: the queue reports it and nothing is marked saved. */
      else if(firstErr) throw firstErr;
      return true;
    }
  };


  // ---- FILE STORAGE (private 'Attachments' bucket) -------------------------
  // Files are namespaced {farm_id}/{module}/{sub}/{uuid}_{name}. The leading
  // farm_id is what the Storage RLS policy checks via is_farm_member(), so file
  // access inherits the same tenant isolation as every table.
  const STORAGE_BUCKET = 'Attachments';
  function _dataUrlToBlob(dataUrl){
    var parts = String(dataUrl).split(',');
    var meta = parts[0] || '', b64 = parts[1] || '';
    var mime = (meta.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
    var bin = atob(b64), len = bin.length, arr = new Uint8Array(len);
    for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }
  function _blobToDataUrl(blob){
    return new Promise(function (resolve, reject) {
      try { var fr = new FileReader(); fr.onload = function () { resolve(fr.result); }; fr.onerror = function () { reject(fr.error || new Error('read failed')); }; fr.readAsDataURL(blob); }
      catch (e) { reject(e); }
    });
  }
  const storage = {
    bucket: STORAGE_BUCKET,
    path: function (farmId, module, sub, filename) {
      var safe = String(filename || 'file').replace(/[^A-Za-z0-9._-]/g, '_');
      if (safe.length > 80) safe = safe.slice(safe.length - 80);
      var uid = null;
      try { uid = (global.crypto && global.crypto.randomUUID) ? global.crypto.randomUUID() : null; } catch (e) { uid = null; }
      if (!uid) uid = Date.now().toString(36) + Math.random().toString(16).slice(2, 10);
      var arr = [farmId, module];
      if (sub != null && sub !== '') arr.push(String(sub));
      return arr.join('/') + '/' + uid + '_' + safe;
    },
    async upload(path, fileOrDataUrl, contentType) {
      var body = fileOrDataUrl;
      if (typeof fileOrDataUrl === 'string' && fileOrDataUrl.indexOf('data:') === 0) {
        body = _dataUrlToBlob(fileOrDataUrl);
        if (!contentType) contentType = body.type;
      }
      var opts = { upsert: true };
      if (contentType) opts.contentType = contentType;
      const { data, error } = await client().storage.from(STORAGE_BUCKET).upload(path, body, opts);
      if (error) throw error;
      return (data && data.path) || path;
    },
    async signedUrl(path, expiresIn) {
      const { data, error } = await client().storage.from(STORAGE_BUCKET).createSignedUrl(path, expiresIn || 3600);
      if (error) throw error;
      return data.signedUrl;
    },
    async download(path) {
      // Fetch a stored file as a base64 data URL, for embedding into self-contained
      // exports (compliance packs) that must work offline / when printed.
      const { data, error } = await client().storage.from(STORAGE_BUCKET).download(path);
      if (error) throw error;
      return await _blobToDataUrl(data);
    },
    async remove(paths) {
      var list = Array.isArray(paths) ? paths : [paths];
      list = list.filter(Boolean);
      if (!list.length) return true;
      const { error } = await client().storage.from(STORAGE_BUCKET).remove(list);
      if (error) throw error;
      return true;
    }
  };

  /* ══ SUSTAINABILITY-UK-SYNC-BEGIN (Phase 1 and 1b, PREBUILD-CHECK-V53 §4.4) ═════════════════════════════════════
     Eleven tables (tools/uk-sus1-schema.sql, NOT RUN yet), each keyed (farm_id, local_id).
     - Keyed upsert of only the rows that changed since this device last sent them; keyed prune of only the rows this
       device LOADED or WROTE that it no longer holds (never replaceAllRows, never a row another device wrote since).
     - One CAN_SUS_* flag per table, probed with a FILTER (?local_id=is.null&limit=1), never select=. A table that is not
       there yet (42P01 / PGRST205, or the column 42703 / PGRST204) turns the flag off: the feature saves on this device
       only and shows no error. A probe that could not reach the server is not an answer and is asked again.
     - One save lane, 'sus', FIFO like every other writer (AI.sync); the catch-up re-sends from the live ST_SUS. */
  var CAN_SUS = { sus_settings: false, manure_stores: false, manure_store_readings: false, livestock_spans: false, sheep_inventory: false,
                  sus_tasks: false, sus_task_history: false, sus_results: false, livestock_batches: false, livestock_counts: false, manure_moves: false,
                  soil_tests: false, fert_store: false,   /* Phase 2 (-435-sus2): tools/uk-sus2-schema.sql, NOT RUN */
                  habitats: false, solar_readings: false,   /* Phase 4 (-436-sus4): tools/uk-sus4-schema.sql, NOT RUN */
                  share_consents: false,   /* Phase 5 (-437-sus5): tools/uk-sus5-schema.sql (run 15 Nov 2026) */
                  livestock_register_imports: false };   /* -438-sus5r: the keeper's register files, owned by Livestock (tools/uk-sus5r-schema.sql, NOT RUN) */
  /* Phase 2 columns on Phase 1 tables (one ALTER each in uk-sus2-schema.sql): probed the same way, on the new column */
  var CAN_SUS_COL = { 'manure_moves.field_local_id': false, 'sus_settings.n_fields': false, 'sus_settings.asks': false,
                      /* -439-sus6 (tools/uk-sus6-schema.sql, NOT RUN): one ALTER per table, each probed on its first new column. Until it has
                         run the answers stay on this device (hydrate keeps them) and nothing errors. */
                      'crop_inputs.closed_reason': false, 'manure_moves.closed_reason': false, 'livestock_batches.off_n': false, 'livestock_counts.housed_months': false,
                      'habitats.history': false, 'sus_settings.farm_facts': false };   /* Phase 5: who's asking answers (uk-sus5 ALTER) */
  var _susColAsked = Object.create(null);
  var _susAsked = Object.create(null);       /* table -> true once a definite answer came back this session */
  function _susMissing(e){ var c = String((e && e.code) || ''); return c === '42P01' || c === 'PGRST205' || c === '42703' || c === 'PGRST204' || /does not exist|schema cache|Could not find the/i.test(String((e && e.message) || '')); }
  /* -439 (release safety check): a browser without the pilot asks about, and reads, only the sharing log (so "Clear my records"
     keeps it, owner decisions 11-12) plus the column checks every farm's saves use (keyed water readings, the crop input N
     columns). The other Sustainability tables wait until the pilot is on - 17 fewer requests on every app open. */
  function _susPilot(){ try{ return !!(window.SUS_FLAGS && window.SUS_FLAGS.pilot); }catch(e){ return false; } }
  function _susForAll(t){ return t === 'share_consents'; }
  async function _susProbe(){
    var want = Object.keys(CAN_SUS).filter(function(t){ return !_susAsked[t] && (_susPilot() || _susForAll(t)); });
    if(!want.length) return;
    await Promise.all(want.map(async function(t){
      try{
        const r = await client().from(t).select('local_id').is('local_id', null).limit(1);
        if(!r.error){ CAN_SUS[t] = true; _susAsked[t] = true; return; }
        if(_susMissing(r.error)){ CAN_SUS[t] = false; _susAsked[t] = true; return; }
      }catch(e){}
      /* could not ask: no answer, ask again next time */
    }));
    var wantC = Object.keys(CAN_SUS_COL).filter(function(k){ return !_susColAsked[k]; });
    await Promise.all(wantC.map(async function(k){
      var p = k.split('.');
      try{
        const r = await client().from(p[0]).select(p[1]).is(p[1], null).limit(1);
        if(!r.error){ CAN_SUS_COL[k] = true; _susColAsked[k] = true; return; }
        if(_susMissing(r.error)){ CAN_SUS_COL[k] = false; _susColAsked[k] = true; return; }
      }catch(e){}
    }));
  }
  function _d(v){ return (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) ? v.slice(0, 10) : null; }
  function _n(v){ var x = (v === '' || v == null) ? null : Number(v); return (typeof x === 'number' && isFinite(x)) ? x : null; }
  function _i(v){ var x = _n(v); return x === null ? null : Math.round(x); }
  function _t(v, max){ if(v == null || v === '') return null; var s = String(v); return max && s.length > max ? s.slice(0, max) : s; }
  function _b(v){ return v === true ? true : v === false ? false : null; }
  function _in(v, list){ return list.indexOf(v) >= 0 ? v : null; }
  function _ts(v){ if(typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return null; var t = Date.parse(v); return isNaN(t) ? null : new Date(t).toISOString(); }
  /* app shape <-> row, one pair per table. The app keeps each list in ST_SUS under the key on the left. */
  var SUS_TABLES = {
    stores: { t: 'manure_stores',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), kind: _in(x.kind, ['lagoon','tank','midden','heap']) || 'lagoon', name: _t(x.name, 80),
        capacity_m3: _n(x.capacityM3), capacity_t: _n(x.capacityT), covered: _b(x.covered), built_or_changed: _d(x.builtOrChanged),
        open_area_m2: _n(x.openAreaM2), removed: !!x.removed }; },
      from: function(r){ return { id: r.local_id, kind: r.kind, name: r.name || '', capacityM3: _n(r.capacity_m3), capacityT: _n(r.capacity_t), covered: _b(r.covered),
        builtOrChanged: _d(r.built_or_changed), openAreaM2: _n(r.open_area_m2), removed: !!r.removed }; } },
    readings: { t: 'manure_store_readings',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), store_local_id: String(x.store), read_on: _d(x.on), fill_frac: Math.max(0, Math.min(1, _n(x.frac) || 0)), source: _in(x.source, ['typed','photo','estimate']) || 'typed' }; },
      from: function(r){ return { id: r.local_id, store: r.store_local_id, on: _d(r.read_on), frac: _n(r.fill_frac), source: r.source || 'typed' }; },
      ok: function(x){ return x && x.store && _d(x.on); } },
    spans: { t: 'livestock_spans',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), kind: _in(x.kind, ['away','notours']) || 'away', species: _in(x.species, ['cattle','sheep']) || 'cattle',
        role: _t(x.role, 30), herd_local_id: x.herd != null ? String(x.herd) : null, cls: _t(x.cls, 30), n: Math.max(1, _i(x.n) || 1), from_date: _d(x.from), to_date: _d(x.to),
        where_name: _t(x.where, 120), where_cph: _t(x.cph, 20), occupier: _in(x.occupier, ['us','them']) }; },
      from: function(r){ return { id: r.local_id, kind: r.kind, species: r.species, role: r.role || '', herd: r.herd_local_id, cls: r.cls || '', n: _i(r.n) || 0,
        from: _d(r.from_date), to: _d(r.to_date), where: r.where_name || '', cph: r.where_cph || '', occupier: r.occupier || null }; },
      ok: function(x){ return x && _d(x.from) && _i(x.n) > 0; } },
    inventory: { t: 'sheep_inventory',
      to: function(x, fid){ return { farm_id: fid, local_id: 'inv-' + _i(x.year), year: _i(x.year), counted_on: _d(x.countedOn), ewes: _i(x.ewes), rams: _i(x.rams), other: _i(x.other),
        goats: _i(x.goats), filed_on: _d(x.filedOn), filed_via: _t(x.filedVia, 80) }; },
      from: function(r){ return { id: r.local_id, year: _i(r.year), countedOn: _d(r.counted_on), ewes: _i(r.ewes), rams: _i(r.rams), other: _i(r.other), goats: _i(r.goats),
        filedOn: _d(r.filed_on), filedVia: r.filed_via || '' }; },
      key: function(x){ return 'inv-' + _i(x.year); }, ok: function(x){ return x && _i(x.year) > 2000; } },
    tasks: { t: 'sus_tasks',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), rule_id: _t(x.rule, 60) || String(x.id).split(':')[0], kind: _in(x.kind, ['law','scheme','buyer','money','setup']) || 'setup',
        area: _t(x.area, 30), status: _in(x.status, ['open','done','later','notforus']) || 'open', due: _d(x.due), until_date: _d(x.until),
        done_at: x.doneAt || null, done_by: x.doneBy || null, note: _t(x.note, 500) }; },
      from: function(r){ return { id: r.local_id, rule: r.rule_id, kind: r.kind, area: r.area || '', status: r.status, due: _d(r.due), until: _d(r.until_date),
        doneAt: r.done_at || null, doneBy: r.done_by || null, note: r.note || '' }; } },
    history: { t: 'sus_task_history',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), task_local_id: String(x.task), what: _t(x.what, 40) || 'note', note: _t(x.note, 500), at: x.at || new Date().toISOString(), by_user: x.by || null }; },
      from: function(r){ return { id: r.local_id, task: r.task_local_id, what: r.what, note: r.note || '', at: r.at, by: r.by_user || null }; } },
    results: { t: 'sus_results',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.period) + ':' + String(x.metric), period: String(x.period), metric: String(x.metric), value: _n(x.value),
        value_text: _t(x.text, 200), status: _t(x.status, 30), law_set: _t(x.lawSet, 40), factor_set: _t(x.factorSet, 40), inputs_hash: _t(x.hash, 40), computed_at: x.at || null }; },
      from: function(r){ return { id: r.local_id, period: r.period, metric: r.metric, value: _n(r.value), text: r.value_text || null, status: r.status || null,
        lawSet: r.law_set || null, factorSet: r.factor_set || null, hash: r.inputs_hash || null, at: r.computed_at || null }; },
      key: function(x){ return String(x.period) + ':' + String(x.metric); } },
    batches: { t: 'livestock_batches',
      to: function(x, fid){ return Object.assign({ farm_id: fid, local_id: String(x.id), species: _in(x.species, ['pig','poultry']) || 'pig', type: _t(x.type, 30), stage: _t(x.stage, 30), name: _t(x.name, 80),
        placed: _d(x.placed), cleared: _d(x.cleared), n_placed: _i(x.n), deaths: _i(x.deaths), house: _in(x.where, ['house','range','field']),
        field_local_id: x.field != null ? String(x.field) : null, holding: _in(x.holding, ['own','other']), other_name: _t(x.otherName, 120),
        occupier: _in(x.occupier, ['us','them']), empty_weeks: _i(x.emptyWeeks), repeats: _b(x.repeats), source: _in(x.source, ['eaml','flock_sheet','typed']) || 'typed' },
        (CAN_SUS_COL['livestock_batches.off_n'] ? { off_n: _i(x.offN), crust: _in(x.crust, ['crust','none','cover']), range_share: (_n(x.rangeShare) !== null && _n(x.rangeShare) >= 0 && _n(x.rangeShare) <= 100) ? _n(x.rangeShare) : null } : {})); },
      from: function(r){ return { id: r.local_id, species: r.species, type: r.type || '', stage: r.stage || '', name: r.name || '', placed: _d(r.placed), cleared: _d(r.cleared),
        n: _i(r.n_placed), deaths: _i(r.deaths), where: r.house || null, field: r.field_local_id, holding: r.holding || 'own', otherName: r.other_name || '',
        occupier: r.occupier || null, emptyWeeks: _i(r.empty_weeks), repeats: !!r.repeats, source: r.source || 'typed',
        offN: 'off_n' in r ? _i(r.off_n) : undefined, crust: 'crust' in r ? (r.crust || null) : undefined, rangeShare: 'range_share' in r ? _n(r.range_share) : undefined }; } },
    counts: { t: 'livestock_counts',
      to: function(x, fid){ return Object.assign({ farm_id: fid, local_id: String(x.id), species: _in(x.species, ['goat','deer','horse','donkey','pony','alpaca','llama']) || 'horse',
        age_band: _in(x.ageBand, ['gt3','2_3','1_2','u1']), milking: _b(x.milking), n: Math.max(0, _i(x.n) || 0), ownership: _in(x.ownership, ['ours','notours']) || 'ours',
        occupier: _in(x.occupier, ['us','them']), changes: Array.isArray(x.changes) && x.changes.length ? x.changes : null },
        (CAN_SUS_COL['livestock_counts.housed_months'] ? { housed_months: (_n(x.housedMonths) !== null && _n(x.housedMonths) >= 0 && _n(x.housedMonths) <= 12) ? _n(x.housedMonths) : null, assume_proxy: x.assumeProxy === true } : {})); },
      from: function(r){ return { id: r.local_id, species: r.species, ageBand: r.age_band || null, milking: _b(r.milking), n: _i(r.n) || 0, ownership: r.ownership || 'ours',
        occupier: r.occupier || null, changes: Array.isArray(r.changes) ? r.changes : [],
        housedMonths: 'housed_months' in r ? _n(r.housed_months) : undefined, assumeProxy: 'assume_proxy' in r ? r.assume_proxy === true : undefined }; } },
    manureMoves: { t: 'manure_moves',
      to: function(x, fid){ return Object.assign({ farm_id: fid, local_id: String(x.id), store_local_id: x.store != null ? String(x.store) : null, moved_on: _d(x.on),
        kind: _in(x.kind, ['export','import','spread','clear-out']) || 'clear-out', manure: _t(x.manure, 30), qty: _n(x.qty), unit: _in(x.unit, ['t','m3']),
        to_name: _t(x.toName, 120), to_cph: _t(x.toCph, 20), kg_n: _n(x.kgN) },
        /* Phase 2: a spreading on a field (the 250 kg/ha limit and the closed period), only once the columns are there */
        CAN_SUS_COL['manure_moves.field_local_id'] ? { field_local_id: x.field != null && x.field !== '' ? String(x.field) : null, area_ha: _n(x.areaHa) } : {},
        CAN_SUS_COL['manure_moves.closed_reason'] ? { closed_reason: _in(x.closedReason, ['crop_exception','facts','organic','wales_18a','none']) } : {}); },
      from: function(r){ return { id: r.local_id, store: r.store_local_id, on: _d(r.moved_on), kind: r.kind, manure: r.manure || '', qty: _n(r.qty), unit: r.unit || 't',
        toName: r.to_name || '', toCph: r.to_cph || '', kgN: _n(r.kg_n), field: r.field_local_id || null, areaHa: _n(r.area_ha), closedReason: 'closed_reason' in r ? (r.closed_reason || null) : undefined }; },
      ok: function(x){ return x && _d(x.on); } },
    /* Phase 2 (-435-sus2). Soil tests per field, owned by Crops (or a Livestock field). An SNS Index on its own is a row too. */
    soilTests: { t: 'soil_tests',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), land_local_id: x.land != null ? String(x.land) : null, land_kind: _in(x.landKind, ['crop','ls']) || 'crop',
        sampled_on: _d(x.on), ph: _n(x.ph), p_idx: _n(x.p), k_idx: _n(x.k), mg_idx: _n(x.mg), om_pct: _n(x.om), sns_index: _i(x.sns),
        soil_group: _in(x.soil, ['light_sand','shallow','medium','deep_clay','organic','peat']), lab: _t(x.lab, 120), attachment_id: _t(x.attachment, 64) }; },
      from: function(r){ return { id: r.local_id, land: r.land_local_id, landKind: r.land_kind || 'crop', on: _d(r.sampled_on), ph: _n(r.ph), p: _n(r.p_idx), k: _n(r.k_idx), mg: _n(r.mg_idx),
        om: _n(r.om_pct), sns: _i(r.sns_index), soil: r.soil_group || null, lab: r.lab || '', attachment: r.attachment_id || null }; },
      ok: function(x){ return x && x.land != null; } },
    /* The fertiliser store: what was bought and not spread yet (bought is not applied; v25). Crops owns it. */
    fertStore: { t: 'fert_store',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), product: _t(x.product, 120) || 'Fertiliser', product_key: _t(x.key, 40), n_pct: _n(x.nPct), p2o5_pct: _n(x.p2o5Pct), k2o_pct: _n(x.k2oPct),
        n_form: _in(x.nForm, ['urea_untreated','urea_protected','urea_liquid','other']), qty: _n(x.qty), qty_unit: _in(x.qtyUnit, ['kg','t','L']) || 't', bought_on: _d(x.on),
        supplier: _t(x.supplier, 120), note: _t(x.note, 300), removed: !!x.removed }; },
      from: function(r){ return { id: r.local_id, product: r.product || '', key: r.product_key || null, nPct: _n(r.n_pct), p2o5Pct: _n(r.p2o5_pct), k2oPct: _n(r.k2o_pct), nForm: r.n_form || null,
        qty: _n(r.qty), qtyUnit: r.qty_unit || 't', on: _d(r.bought_on), supplier: r.supplier || '', note: r.note || '', removed: !!r.removed }; },
      ok: function(x){ return x && _d(x.on); } },
    /* Phase 4 (-436-sus4). Habitats: hedges by length, woodland, ponds, margins and other habitat by area, linked to a field; an
       optional photo is a path in the private Attachments bucket (never the image itself). Sustainability holds them: no
       module owned them before. */
    habitats: { t: 'habitats',
      to: function(x, fid){ return Object.assign({ farm_id: fid, local_id: String(x.id), kind: _in(x.kind, ['hedge','woodland','pond','margin','other']) || 'other', name: _t(x.name, 120),
        length_m: x.kind === 'hedge' ? _n(x.lengthM) : null, area_ha: x.kind === 'hedge' ? null : _n(x.areaHa), land_local_id: x.land != null && x.land !== '' ? String(x.land) : null,
        land_kind: _in(x.landKind, ['crop','ls']), photo_path: _t(x.photo, 300), photo_name: _t(x.photoName, 120), note: _t(x.note, 500), removed: !!x.removed },
        (CAN_SUS_COL['habitats.history'] ? { added_on: _d(x.addedOn), history: Array.isArray(x.history) && x.history.length ? x.history.filter(function(y){ return y && _d(y.on); }).slice(0, 200).map(function(y){ return Object.assign({ on: _d(y.on), lengthM: _n(y.lengthM), areaHa: _n(y.areaHa), removed: !!y.removed }, y.unsure === true ? { unsure: true } : {}); }) : null } : {})); },   /* -445 (decision 4): "not sure" rides in the history entry, no new column */
      from: function(r){ return { id: r.local_id, kind: r.kind, name: r.name || '', lengthM: _n(r.length_m), areaHa: _n(r.area_ha), land: r.land_local_id, landKind: r.land_kind || null,
        photo: r.photo_path || null, photoName: r.photo_name || '', note: r.note || '', removed: !!r.removed,
        addedOn: 'added_on' in r ? _d(r.added_on) : undefined, history: 'history' in r ? (Array.isArray(r.history) ? r.history.map(function(y){ return (y && y.unsure != null && y.unsure !== true) ? Object.assign({}, y, { unsure: undefined }) : y; }) : null) : undefined }; },   /* -445: unsure comes back only as true */
      ok: function(x){ return x && (x.kind === 'hedge' ? _n(x.lengthM) > 0 : _n(x.areaHa) > 0); } },
    /* Solar generation the farmer reads off the inverter or the export meter, per year or per month ('2026' | '2026-07'). */
    solar: { t: 'solar_readings',
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), period: /^\d{4}(-\d{2})?$/.test(String(x.period || '')) ? String(x.period) : null,
        generated_kwh: _n(x.genKwh), exported_kwh: _n(x.expKwh), read_on: _d(x.on), note: _t(x.note, 300) }; },
      from: function(r){ return { id: r.local_id, period: r.period, genKwh: _n(r.generated_kwh), expKwh: _n(r.exported_kwh), on: _d(r.read_on), note: r.note || '' }; },
      ok: function(x){ return x && /^\d{4}(-\d{2})?$/.test(String(x.period || '')) && _n(x.genKwh) >= 0 && (x.expKwh == null || x.expKwh === '' || _n(x.expKwh) >= 0); } },
    /* Phase 5 (-437-sus5). The sharing log: one row per send the farmer confirmed after the preview, with the preview's
       SHA-256 (the log matches the preview). Append-only: keep:true means this device never prunes a row, and the server
       has no delete policy (uk-sus5-schema.sql). Withdrawing and "ask them to delete" only stamp withdrawn_at and
       delete_asked_at on rows already there. */
    consents: { t: 'share_consents', keep: true,
      to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), recipient: _t(x.recipient, 200),
        record_set: { asker: _t(x.recipientId, 40), gaps: _i(x.gaps) || 0, keys: (Array.isArray(x.records) ? x.records : []).map(function(k){ return String(k).slice(0, 40); }).slice(0, 20),
                      labels: (Array.isArray(x.labels) ? x.labels : []).map(function(k){ return String(k).slice(0, 120); }).slice(0, 20), year: _i(x.year), channel: _in(x.channel, ['download','email']) || 'download' },
        format: _in(x.format, ['pdf','csv','both']), preview_hash: /^[0-9a-f]{64}$/.test(String(x.hash || '')) ? String(x.hash) : null, sent_at: _ts(x.sentAt),
        sent_by: /^[0-9a-f-]{36}$/i.test(String(x.sentBy || '')) ? String(x.sentBy) : null, withdrawn_at: _ts(x.withdrawnAt), delete_asked_at: _ts(x.deleteAskedAt) }; },
      from: function(r){ var rs = r.record_set || {}; return { id: r.local_id, recipient: r.recipient || '', recipientId: rs.asker || null, records: rs.keys || [], gaps: rs.gaps || 0, labels: rs.labels || [], year: rs.year || null, channel: rs.channel || 'download',
        format: r.format, hash: r.preview_hash, sentAt: r.sent_at, sentBy: r.sent_by || null, withdrawnAt: r.withdrawn_at || null, deleteAskedAt: r.delete_asked_at || null }; },
      ok: function(x){ return x && /^[0-9a-f]{64}$/.test(String(x.hash || '')) && !!_ts(x.sentAt) && !!_t(x.recipient) && !!_in(x.format, ['pdf','csv','both']); } }
  };
  /* -438-sus5r (register option C). Livestock -> Register: one row per imported file. Only the columns decision 9 keeps (tag,
     sex, breed, date or year of birth, dam, dates on and off; a sheep batch count), the refused lines with their reason, and the
     farmer's answers per difference with who and when. The newer file for a species supersedes the older one, which is kept 12
     months (the app prunes it by key after that). Rows are held compact: {t,s,b,d,y,m,on,off,n}. */
  function _regRows(list){ return (Array.isArray(list) ? list : []).slice(0, 20000).map(function(r){ var o = {}; if(!r) return o;
      if(r.t) o.t = String(r.t).slice(0, 40); if(r.s === 'F' || r.s === 'M') o.s = r.s; if(r.b) o.b = String(r.b).slice(0, 60); if(_d(r.d)) o.d = _d(r.d); if(_i(r.y) > 1900 && _i(r.y) < 2200) o.y = _i(r.y);
      if(r.m) o.m = String(r.m).slice(0, 40); if(_d(r.on)) o.on = _d(r.on); if(_d(r.off)) o.off = _d(r.off); if(_i(r.n) > 0) o.n = _i(r.n); return o; }); }
  SUS_TABLES.regImports = { t: 'livestock_register_imports',
    to: function(x, fid){ return { farm_id: fid, local_id: String(x.id), species: _in(x.species, ['cattle','sheep']) || 'cattle', file_name: _t(x.file, 200), as_of: _d(x.asOf),
      imported_on: _d(x.importedOn), imported_by: /^[0-9a-f-]{36}$/i.test(String(x.importedBy || '')) ? String(x.importedBy) : null, rows: _regRows(x.rows),
      refused: (Array.isArray(x.refused) ? x.refused : []).slice(0, 500).map(function(r){ return { line: _i(r && r.line) || 0, why: _t(r && r.why, 120) || '' }; }),
      answers: (x.answers && typeof x.answers === 'object' && Object.keys(x.answers).length) ? x.answers : null, superseded: !!x.superseded }; },
    from: function(r){ return { id: r.local_id, species: r.species, file: r.file_name || '', asOf: _d(r.as_of), importedOn: _d(r.imported_on), importedBy: r.imported_by || null,
      rows: Array.isArray(r.rows) ? r.rows : [], refused: Array.isArray(r.refused) ? r.refused : [], answers: (r.answers && typeof r.answers === 'object') ? r.answers : {}, superseded: !!r.superseded }; },
    ok: function(x){ return x && _in(x.species, ['cattle','sheep']) && !!_d(x.asOf) && Array.isArray(x.rows); },
    /* -442-sus7 (B8): on a file the server already holds, the answers are merged one key at a time (the phone answers too) */
    answersRpc: 'livestock_register_answer_merge' };
  function _susSetToDb(s, fid){ s = s || {}; return Object.assign({ farm_id: fid, local_id: 'farm', rented_ha: _n(s.rentedHa), rented_ask: _in(s.rentedAsk, ['yes','no','unsure']), rented_note: _t(s.rentedNote, 200),
      ewe_size: _in(s.eweSize, ['lt60','ge60']), suckler_size: _in(s.sucklerSize, ['le500','gt500']), dairy_yield_band: _in(s.dairyYield, ['lt6000','6000_9000','gt9000']),
      housing: (s.housing && typeof s.housing === 'object' && Object.keys(s.housing).length) ? s.housing : null, away_ask: _in(s.awayAsk, ['yes','no','unsure']),
      pig_feed: _in(s.pigFeed, ['dry','liquid']),   /* -438-sus5r: the register moved to livestock_register_imports; sus_settings.register is no longer written */
      setup_state: (s.setup && typeof s.setup === 'object' && Object.keys(s.setup).length) ? s.setup : null, law_set: _t(s.lawSet, 40), factor_set: _t(s.factorSet, 40),
      /* Phase 2: Red Tractor membership (the urea standard) lives in schemes (uk-sus1 column); the N max answers per field in n_fields */
      schemes: (s.schemes && typeof s.schemes === 'object' && Object.keys(s.schemes).length) ? s.schemes : null,
      /* Phase 4: targets and the baseline (uk-sus1 columns: nothing to ALTER). Nothing is pre-set; a review date is kept. */
      targets: (s.targets && typeof s.targets === 'object' && Object.keys(s.targets).length) ? s.targets : null, targets_reviewed_at: _d(s.targetsReviewedAt),
      baseline_year: (_i(s.baselineYear) > 2000 && _i(s.baselineYear) < 2100) ? _i(s.baselineYear) : null },
      CAN_SUS_COL['sus_settings.n_fields'] ? { n_fields: (s.nFields && typeof s.nFields === 'object' && Object.keys(s.nFields).length) ? s.nFields : null } : {},
      /* Phase 5: who's asking (the farmer's yes / not mine, added from the library, withdrawn, allowed again) */
      CAN_SUS_COL['sus_settings.asks'] ? { asks: (s.asks && s.asks.items && typeof s.asks.items === 'object' && Object.keys(s.asks.items).length) ? s.asks : null } : {},
      /* -439-sus6: the farm facts the owner's decisions ask for (lambing month, the store tick, the weeks start, the AN tick, the WFP soil answer) */
      CAN_SUS_COL['sus_settings.farm_facts'] ? { farm_facts: Object.assign(_gapFacts(s), { lambingMonth: (_i(s.lambingMonth) >= 1 && _i(s.lambingMonth) <= 12) ? _i(s.lambingMonth) : null, assumeEmptied: s.assumeEmptied === true,
        weeksFrom: /^\d{2}-\d{2}$/.test(String(s.weeksFrom || '')) ? s.weeksFrom : null, assumeAnMfg: s.assumeAnMfg === true, wfpSoil: _in(s.wfpSoil, ['yes','no']), pigSystem: _in(s.pigSystem, ['slurry','fym','both']),   /* -500 */
        /* -440: the new answers ride in the same jsonb (no new column): NVZ "not sure", the kind of a generic beef herd, the crust per store,
           whether the ewes come in to lamb, and the Red Tractor answer given in Crops */
        nvzAsk: _in(s.nvzAsk, ['unsure']), beefKind: _kinds(s.beefKind), storeCrust: _crusts(s.storeCrust), ewesIn: _in(s.ewesIn, ['yes','no']), soilAns: _in(s.soilAns, ['sandy','other']),
        /* -446 (web test P0-2): what else drains into the slurry store, the farmer's own figures */
        washAsk: _in(s.washAsk, ['yes','no']), washM3Wk: _wnum(s.washM3Wk, 10000), yardM2: _wnum(s.yardM2, 1000000), lambsPerEwe: _wnum(s.lambsPerEwe, 4), rentedIn: _in(s.rentedIn, ['yes','no']), notCountHa: _wnum(s.notCountHa, 1000000), nvzSeen: (s.nvzSeen && /^[EWSN]$/.test(s.nvzSeen.n) && typeof s.nvzSeen.v === 'boolean') ? { n: s.nvzSeen.n, v: s.nvzSeen.v } : null }) } : {}); }
  /* -483: "Finish your figures" answers, one flat key each so two devices never overwrite each other's:
     gl:<bill> litres worked out from the £ (carbon only), gk:<bill> the kind of fuel, gu:<year> log or bills, gn:<what>:<year> none to add */
  var _GAP = { gl: ['gapLitres', function(v){ var n = _wnum(v, 10000000); return n > 0 ? n : null; }], gk: ['gapKind', function(v){ return _in(v, ['gas_oil','diesel','hvo','biodiesel','petrol','kerosene','lpg','none']); }],
               gu: ['fuelUse', function(v){ return _in(v, ['log','bills']); }], gn: ['gapNone', function(v){ return v ? true : null; }],
               um: ['meterKwh', function(v){ return _wnum(v, 100000000); }], up: ['elecPick', function(v){ return _in(v, ['file','bills']); }] };   /* releases 4+5: um:<month>|<meter> kWh from a usage file, up:<year> file or bills */
  function _gapFacts(s){ var o = {}; Object.keys(_GAP).forEach(function(p){ var m = s[_GAP[p][0]]; if(m && typeof m === 'object') Object.keys(m).slice(0, 2000).forEach(function(k){ var v = _GAP[p][1](m[k]); if(v != null) o[p + ':' + String(k).slice(0, 80)] = v; }); }); return o; }
  function _gapFrom(ff, p){ if(!ff) return undefined; var o = {}; Object.keys(ff).forEach(function(k){ if(k.slice(0, 3) === p + ':'){ var v = _GAP[p][1](ff[k]); if(v != null) o[k.slice(3)] = v; } }); return o; }
  function _wnum(v, hi){ if (v === '' || v == null) return null; var x = Number(v); return isFinite(x) && x >= 0 && x <= hi ? x : null; }
  function _kinds(o){ var r = {}; if (o && typeof o === 'object') Object.keys(o).slice(0, 200).forEach(function(k){ var v = _in(o[k], ['suckler','store_cattle']); if (v) r[String(k).slice(0, 40)] = v; }); return Object.keys(r).length ? r : null; }
  function _crusts(o){ var r = {}; if (o && typeof o === 'object') Object.keys(o).slice(0, 200).forEach(function(k){ var v = _in(o[k], ['crust','none']); if (v) r[String(k).slice(0, 60)] = v; }); return Object.keys(r).length ? r : null; }
  function _susSetFromDb(r){ return { gapLitres: _gapFrom(r.farm_facts, 'gl'), gapKind: _gapFrom(r.farm_facts, 'gk'), fuelUse: _gapFrom(r.farm_facts, 'gu'), gapNone: _gapFrom(r.farm_facts, 'gn'), meterKwh: _gapFrom(r.farm_facts, 'um'), elecPick: _gapFrom(r.farm_facts, 'up'), rentedHa: _n(r.rented_ha), rentedAsk: r.rented_ask || null, rentedNote: r.rented_note || '', eweSize: r.ewe_size || null, sucklerSize: r.suckler_size || null,
      dairyYield: r.dairy_yield_band || null, housing: r.housing || {}, awayAsk: r.away_ask || null, pigFeed: r.pig_feed || null,
      setup: r.setup_state || {}, lawSet: r.law_set || null, factorSet: r.factor_set || null, schemes: r.schemes || {}, nFields: r.n_fields || {},
      targets: r.targets || {}, targetsReviewedAt: _d(r.targets_reviewed_at), baselineYear: _i(r.baseline_year), asks: Object.prototype.hasOwnProperty.call(r, 'asks') ? (r.asks || {}) : undefined,
      lambingMonth: r.farm_facts ? (r.farm_facts.lambingMonth || null) : undefined, assumeEmptied: r.farm_facts ? r.farm_facts.assumeEmptied === true : undefined, weeksFrom: r.farm_facts ? (r.farm_facts.weeksFrom || null) : undefined,
      assumeAnMfg: r.farm_facts ? r.farm_facts.assumeAnMfg === true : undefined, wfpSoil: r.farm_facts ? (r.farm_facts.wfpSoil || null) : undefined, pigSystem: r.farm_facts ? (r.farm_facts.pigSystem || null) : undefined,
      nvzAsk: r.farm_facts ? (r.farm_facts.nvzAsk || null) : undefined, beefKind: r.farm_facts ? (r.farm_facts.beefKind || {}) : undefined,
      storeCrust: r.farm_facts ? (r.farm_facts.storeCrust || {}) : undefined, ewesIn: r.farm_facts ? (r.farm_facts.ewesIn || null) : undefined, soilAns: r.farm_facts ? (r.farm_facts.soilAns || null) : undefined,
      washAsk: r.farm_facts ? (r.farm_facts.washAsk || null) : undefined, washM3Wk: r.farm_facts ? (r.farm_facts.washM3Wk != null ? Number(r.farm_facts.washM3Wk) : null) : undefined, yardM2: r.farm_facts ? (r.farm_facts.yardM2 != null ? Number(r.farm_facts.yardM2) : null) : undefined, lambsPerEwe: r.farm_facts ? (r.farm_facts.lambsPerEwe != null ? Number(r.farm_facts.lambsPerEwe) : null) : undefined, rentedIn: r.farm_facts ? (r.farm_facts.rentedIn || null) : undefined, notCountHa: r.farm_facts ? (r.farm_facts.notCountHa != null ? Number(r.farm_facts.notCountHa) : null) : undefined, nvzSeen: r.farm_facts ? (r.farm_facts.nvzSeen || null) : undefined }; }   /* -446 */   /* no asks column yet: this device keeps its own */
  /* what this device last sent (or loaded) per table and row, and which rows it knows the server holds */
  var _susSent = Object.create(null), _susKnown = Object.create(null), _susSid = Object.create(null);
  function _susSids(t){ return (_susSid[t] = _susSid[t] || Object.create(null)); }   /* -442-sus7: local_id -> the server's uuid */
  /* -442-sus7 (B8): what changed since the copy this device last sent or loaded, as a patch for sus_settings_merge (column names;
     a jsonb column as only its changed keys, a key this device removed sent as null). With no earlier copy only what this device
     holds is sent - never a null - so a first save cannot clear another device's answers. */
  var _SUS_JSONB = { housing: 1, schemes: 1, setup_state: 1, targets: 1, n_fields: 1, asks: 1, farm_facts: 1, register: 1 };
  function _susSame(a, b){ return _stableJson(a === undefined ? null : a) === _stableJson(b === undefined ? null : b); }
  function _susObjPatch(oldO, newO, havePrev){
    var o = {}, a = (oldO && typeof oldO === 'object' && !Array.isArray(oldO)) ? oldO : {}, b = (newO && typeof newO === 'object' && !Array.isArray(newO)) ? newO : {};
    Object.keys(b).forEach(function(k){ if(!havePrev){ if(b[k] != null) o[k] = b[k]; } else if(!(k in a) || !_susSame(a[k], b[k])) o[k] = (b[k] === undefined ? null : b[k]); });
    if(havePrev) Object.keys(a).forEach(function(k){ if(!(k in b) && a[k] != null) o[k] = null; });
    return o;
  }
  function _susSetPatch(row, prevJson){
    var prev = null; try{ prev = prevJson ? JSON.parse(prevJson) : null; }catch(e){ prev = null; }
    var p = {};
    Object.keys(row).forEach(function(k){
      if(k === 'farm_id' || k === 'local_id' || k === 'register') return;
      if(_SUS_JSONB[k]){ var o = _susObjPatch(prev ? prev[k] : null, row[k], !!prev); if(Object.keys(o).length) p[k] = o; return; }
      if(prev ? !_susSame(prev[k], row[k]) : row[k] != null) p[k] = (row[k] === undefined ? null : row[k]);
    });
    return p;
  }
  function _susMem(t){ return (_susSent[t] = _susSent[t] || Object.create(null)); }
  function _susKnow(t){ return (_susKnown[t] = _susKnown[t] || Object.create(null)); }
  /* -442-sus7 (B8): the register answers of files the server holds. Returns {missing:true} when the project has no merge function
     (the caller then sends the files whole, as -441), {gone:true} when the table is not there; throws any other refusal. */
  async function _susAnswersMerge(T, tbl, fid, merged, mem){
    var sids = _susSids(tbl), need = merged.map(function(u){ return u[0]; }).filter(function(k){ return !sids[k]; });
    if(need.length){
      const r = await client().from(tbl).select('id,local_id').eq('farm_id', fid).in('local_id', need);
      if(r.error){ if(_susMissing(r.error)) return { gone: true }; throw r.error; }
      (r.data || []).forEach(function(x){ sids[String(x.local_id)] = x.id; });
    }
    /* the rest of each row first, without the answers - only when something other than the answers changed */
    var rest = [];
    merged.forEach(function(u){ var prev = null; try{ prev = mem[u[0]] ? JSON.parse(mem[u[0]]) : null; }catch(e){}
      var a = Object.assign({}, u[2]); delete a.answers; var b = prev ? Object.assign({}, prev) : null; if(b) delete b.answers;
      if(!b || _stableJson(a) !== _stableJson(b)) rest.push(a); });
    if(rest.length){
      const e = (await client().from(tbl).upsert(rest, { onConflict: 'farm_id,local_id' })).error;
      if(e){ if(_susMissing(e)) return { gone: true }; throw e; }
    }
    for(const u of merged){
      var prevA = {}; try{ prevA = (mem[u[0]] ? JSON.parse(mem[u[0]]).answers : null) || {}; }catch(e){ prevA = {}; }
      var patch = _susObjPatch(prevA, u[2].answers || {}, !!mem[u[0]]), keys = Object.keys(patch);
      if(!keys.length) continue;
      var sid = sids[u[0]];
      if(!sid){ const e3 = (await client().from(tbl).upsert([u[2]], { onConflict: 'farm_id,local_id' })).error; if(e3) throw e3; continue; }   /* not on the server after all: it goes whole */
      for(const k of keys){
        var mr = await _mergeRpc(T.answersRpc, { p_farm: fid, p_import_id: sid, p_key: k, p_answer: patch[k] });
        if(mr.missing) return { missing: true };
        if(mr.error) throw mr.error;
      }
    }
    return { ok: true };
  }
  const sus = {
    caps(){ return Object.assign({}, CAN_SUS); },
    anyTable(){ return Object.keys(CAN_SUS).some(function(t){ return CAN_SUS[t]; }); },
    async saveAll(state){
      state = state || {}; const fid = farm.active(); if(!fid) return true;
      await _susProbe();
      var unanswered = Object.keys(CAN_SUS).some(function(t){ return !_susAsked[t] && (_susPilot() || _susForAll(t)); });   /* -439: a table the pilot-off probe skips on purpose is not 'unanswered' */
      /* settings: one row */
      if(CAN_SUS.sus_settings && state.settings){
        var row = _susSetToDb(state.settings, fid), j = JSON.stringify(row), m = _susMem('sus_settings');
        if(m.farm !== j){
          /* -442-sus7 (B8): merged on the server, so an answer another device (the phone) gave is kept; only what changed here goes.
             A project without the function keeps the -441 whole-row upsert. */
          var patch = _susSetPatch(row, m.farm), mr = Object.keys(patch).length ? await _mergeRpc('sus_settings_merge', { p_farm: fid, p_patch: patch }) : { data: null };
          if(mr.missing){
            const e = (await client().from('sus_settings').upsert(row, { onConflict: 'farm_id,local_id' })).error;
            if(e){ if(_susMissing(e)){ CAN_SUS.sus_settings = false; } else throw e; }
            else { m.farm = j; _susKnow('sus_settings').farm = 1; }
          } else if(mr.error){ if(_susMissing(mr.error)){ CAN_SUS.sus_settings = false; } else throw mr.error; }
          else { m.farm = j; _susKnow('sus_settings').farm = 1; }
        }
      }
      for(const key of Object.keys(SUS_TABLES)){
        const T = SUS_TABLES[key], tbl = T.t; if(!CAN_SUS[tbl]) continue;
        const list = (state[key] || []).filter(function(x){ return x && (T.ok ? T.ok(x) : x.id != null); });
        const mem = _susMem(tbl), known = _susKnow(tbl), keep = Object.create(null), up = [];
        list.forEach(function(x){ var r = T.to(x, fid), k = r.local_id; keep[k] = 1; var s = JSON.stringify(r); if(mem[k] !== s) up.push([k, s, r]); });
        if(up.length){
          /* -442-sus7 (B8): a register file the server already holds is sent without its answers (one upsert, the same columns in
             every row - a missing key in a batched upsert would be written as null), then each answer this device changed goes
             through livestock_register_answer_merge. New files, and every file on a project without the function, go whole as before. */
          var whole = up, merged = [];
          if(T.answersRpc && !_rpcGone[T.answersRpc]){
            whole = up.filter(function(u){ return !known[u[0]]; }); merged = up.filter(function(u){ return !!known[u[0]]; });
          }
          var mres = merged.length ? await _susAnswersMerge(T, tbl, fid, merged, mem) : null;
          if(mres && mres.missing){ whole = whole.concat(merged); merged = []; }
          else if(mres && mres.gone){ CAN_SUS[tbl] = false; continue; }
          if(whole.length){
            const e = (await client().from(tbl).upsert(whole.map(function(u){ return u[2]; }), { onConflict: 'farm_id,local_id' })).error;
            if(e){ if(_susMissing(e)){ CAN_SUS[tbl] = false; continue; } throw e; }
          }
          up.forEach(function(u){ mem[u[0]] = u[1]; known[u[0]] = 1; });
          list.forEach(function(x){ if(x._new) delete x._new; });
        }
        /* keyed prune: only rows this device loaded or wrote, and no longer holds - plus the removals the app has kept
           since an earlier session (state.gone), so a row removed before a reload can never come back */
        if(T.keep) continue;   /* Phase 5: the sharing log is append-only, never pruned from a device */
        const pend = ((state.gone && state.gone[key]) || []).map(String);
        const gone = Object.keys(known).concat(pend).filter(function(k, i, a){ return !keep[k] && a.indexOf(k) === i; });
        if(gone.length){
          const e2 = (await client().from(tbl).delete().eq('farm_id', fid).in('local_id', gone)).error;
          if(e2){ if(_susMissing(e2)){ CAN_SUS[tbl] = false; continue; } throw e2; }
          gone.forEach(function(k){ delete known[k]; delete mem[k]; });
          if(state.gone && state.gone[key]) state.gone[key] = state.gone[key].filter(function(k){ return gone.indexOf(String(k)) < 0; });
        }
      }
      /* a probe that could not reach the server: the lane retries on its timer, so nothing is marked saved */
      if(unanswered){ var err = new Error('Failed to fetch (Sustainability tables not checked yet)'); err.status = 0; throw err; }
      return true;
    }
  };
  /* The sign-in read. null = no Sustainability table on this project (or nothing could be asked): the device keeps its own. */
  load.sus = async function(farmId){
    farmId = farmId || farm.active(); if(!farmId) return null;
    await _susProbe();
    if(!sus.anyTable()) return null;
    var out = { tables: {} };
    var reads = [];
    var pilot = _susPilot();
    if(pilot && CAN_SUS.sus_settings) reads.push(client().from('sus_settings').select('*').eq('farm_id', farmId).eq('local_id', 'farm').limit(1).then(function(r){
      if(r.error) return; var row = (r.data || [])[0];
      if(row){ out.settings = _susSetFromDb(row); _susMem('sus_settings').farm = JSON.stringify(_susSetToDb(out.settings, farmId)); _susKnow('sus_settings').farm = 1; }
      else out.settings = null; }));
    Object.keys(SUS_TABLES).forEach(function(key){
      var T = SUS_TABLES[key]; if(!CAN_SUS[T.t] || !(pilot || _susForAll(T.t))) return;
      reads.push(selectAll(function(){ return client().from(T.t).select('*').eq('farm_id', farmId); }).then(function(r){
        if(r.error) return;
        var mem = _susMem(T.t), known = _susKnow(T.t);
        var sids = _susSids(T.t);   /* -442-sus7: the server id, for the merge functions that take it */
        out.tables[key] = (r.data || []).map(function(row){ var x = T.from(row); mem[row.local_id] = JSON.stringify(T.to(x, farmId)); known[row.local_id] = 1; if(row.id != null) sids[row.local_id] = row.id; return x; });
      }).catch(function(){}));
    });
    await Promise.all(reads);
    return out;
  };
  /* ══ SUSTAINABILITY-UK-SYNC-END ══ */

  /* ══ -443 TB-TESTS-SYNC-BEGIN (owner 21 Nov: "New TB tests table") ═══════════════════════════════════════════════════
     The herd's TB tests, one row each in uk_tb_tests (tools/uk-tb-tests.sql, NOT RUN until the owner runs it), keyed
     (farm_id, local_id) like the Sustainability tables: keyed upsert of only the rows that changed since this device last
     sent them, keyed delete of only the rows this device loaded or wrote and no longer holds (plus the removals it kept,
     ST_LS.tb.removedTests), never replaceAllRows. The farm's TB answers (area, interval, restriction, last whole-herd test)
     ride in farms.prefs.tb, the existing farm settings store (_profPrefsApply / _profPrefsNext), through the settings lane.
     The table is probed with a FILTER (?local_id=is.null&limit=1). Not there (42P01 / PGRST205): the tests stay on this
     device exactly as before and nothing errors, so the release can go out before the SQL. A probe that could not reach the
     server is no answer: the lane is told to retry. One lane, 'tb', FIFO like every other writer; the catch-up re-sends from
     the live ST_LS.tb. A test is marked sv=1 once the server has it, so a later load can tell "deleted on another device"
     (sv, not on the server: dropped) from "never sent" (no sv: kept and sent - the one-time move of tests recorded before). */
  var CAN_TB = false, _tbAsked = false;
  async function _tbProbe(){
    if(_tbAsked) return;
    try{
      const r = await client().from('uk_tb_tests').select('local_id').is('local_id', null).limit(1);
      if(!r.error){ CAN_TB = true; _tbAsked = true; return; }
      if(_susMissing(r.error)){ CAN_TB = false; _tbAsked = true; return; }
    }catch(e){}
  }
  var _TB_TYPES = ['Whole herd', 'Pre-movement', 'Re-test', 'Other'], _TB_RES = ['Clear', 'Inconclusive', 'Reactor'];
  /* -450: a test also carries group (+ its name), readDate, booked and lifted. They ride in marks (jsonb, already on the table)
     from the first save, so nothing is lost before tools/uk-tb-450.sql; once its columns exist they are sent there too. A booked
     test has NO result: marks carries result:null as well, so a -449 device (which lays marks over the row) never reads it as
     Clear. A missing result is no result - it is never read as Clear (it used to be). */
  function tbTestToDb(t, fid){
    var f = t.file || null, path = (f && f.url && !/^data:/.test(String(f.url))) ? String(f.url) : null;
    var marks = {}, bk = (t.booked === true);
    ['setLast', 'prevLast', 'setRestriction', 'prevRestriction', 'reactors', 'reactorTags', 'reactorsOut' /* -474 (JF-05) */, 'group', 'groupName', 'readDate', 'booked', 'lifted'].forEach(function(k){ if(t[k] !== undefined) marks[k] = t[k]; });
    if(bk) marks.result = null;
    var row = { farm_id: fid, local_id: String(t.id), test_date: _d(t.date) /* the day the test was injected */, type: _in(t.type, _TB_TYPES), result: bk ? null : _in(t.result, _TB_RES),
             whole_herd_restricted: (!bk && t.result === 'Inconclusive') ? _b(t.herdRestricted) : null, whole_herd: t.wholeHerd === true ? true : null,
             restrict_from: _d(t.restrictFrom), animals_tested: _i(t.tested), tester: _t(t.by, 200), notes: _t(t.notes, 2000),
             attachment_path: path, attachment_name: f ? _t(f.name, 200) : null, attachment_kind: f ? _in(f.kind, ['image', 'pdf']) : null,
             marks: Object.keys(marks).length ? marks : null };
    if(CAN_TB450){ row.group_local_id = (t.group != null && String(t.group) !== '') ? String(t.group) : null; row.group_name = _t(t.groupName, 200);
      row.read_date = _d(t.readDate); row.booked = bk; row.restriction_lifted = _d(t.lifted); }
    return row;
  }
  function tbTestFromDb(r){
    var mk = r.marks; if(typeof mk === 'string'){ try{ mk = JSON.parse(mk); }catch(e){ mk = null; } }
    var bk = (r.booked === true) || !!(mk && typeof mk === 'object' && mk.booked === true);
    var t = { id: r.local_id, date: _d(r.test_date) || '', type: r.type || (bk ? '' : 'Other'), result: bk ? '' : (r.result || ''), sv: 1 };   /* -450: never 'Clear' by default */
    if(!t.type) delete t.type;
    if(r.whole_herd_restricted === true || r.whole_herd_restricted === false) t.herdRestricted = r.whole_herd_restricted;
    if(r.whole_herd === true) t.wholeHerd = true;
    if(r.restrict_from) t.restrictFrom = _d(r.restrict_from);
    if(r.animals_tested != null) t.tested = Number(r.animals_tested);
    if(r.tester) t.by = r.tester;
    if(r.notes) t.notes = r.notes;
    if(r.attachment_path) t.file = { name: r.attachment_name || String(r.attachment_path).split('/').pop(), kind: r.attachment_kind || (/\.pdf$/i.test(r.attachment_path) ? 'pdf' : 'image'), url: r.attachment_path };
    var m = mk;
    if(m && typeof m === 'object') Object.keys(m).forEach(function(k){ if(k !== 'result') t[k] = m[k]; });
    if(r.group_local_id) t.group = String(r.group_local_id); if(r.group_name) t.groupName = r.group_name;
    if(r.read_date) t.readDate = _d(r.read_date); if(r.restriction_lifted) t.lifted = _d(r.restriction_lifted);
    if(bk) t.booked = true; else delete t.booked;
    return t;
  }
  var _tbMem = Object.create(null), _tbKnown = Object.create(null);
  const tb = {
    can(){ return CAN_TB; }, asked(){ return _tbAsked; },
    /* the whole set from the live ST_LS.tb (tests that carry an id; the app gives every test one before it saves) */
    async saveAll(st){
      st = st || {}; const fid = farm.active(); if(!fid) return true;
      await _tbProbe();
      if(!_tbAsked){ var err0 = new Error('Failed to fetch (TB tests table not checked yet)'); err0.status = 0; throw err0; }
      if(!CAN_TB) return true;                     /* no table on this project yet: this device keeps them, as before */
      const list = (st.tests || []).filter(function(x){ return x && x.id != null && x.date; });
      const keep = Object.create(null), up = [];
      list.forEach(function(x){ var r = tbTestToDb(x, fid), k = r.local_id; keep[k] = 1; var s = JSON.stringify(r); if(_tbMem[k] !== s || !x.sv) up.push([k, s, r, x]); });
      if(up.length){
        const e = (await client().from('uk_tb_tests').upsert(up.map(function(u){ return u[2]; }), { onConflict: 'farm_id,local_id' })).error;
        if(e){ if(_susMissing(e)){ CAN_TB = false; return true; } throw e; }
        up.forEach(function(u){ _tbMem[u[0]] = u[1]; _tbKnown[u[0]] = 1; u[3].sv = 1; });
      }
      const pend = (st.removedTests || []).filter(function(x){ return x && x.id != null && x.sv; }).map(function(x){ return String(x.id); });
      const gone = Object.keys(_tbKnown).concat(pend).filter(function(k, i, a){ return !keep[k] && a.indexOf(k) === i; });
      if(gone.length){
        const e2 = (await client().from('uk_tb_tests').delete().eq('farm_id', fid).in('local_id', gone)).error;
        if(e2){ if(_susMissing(e2)){ CAN_TB = false; return true; } throw e2; }
        gone.forEach(function(k){ delete _tbKnown[k]; delete _tbMem[k]; });
        (st.removedTests || []).forEach(function(x){ if(x && gone.indexOf(String(x.id)) >= 0) delete x.sv; });   /* the server no longer has it */
      }
      return true;
    }
  };
  /* The read. null = no table on this project (or nothing could be asked): the device keeps its own. */
  load.tb = async function(farmId){
    farmId = farmId || farm.active(); if(!farmId) return null;
    await _tbProbe();
    if(!CAN_TB) return null;
    const r = await selectAll(function(){ return client().from('uk_tb_tests').select('*').eq('farm_id', farmId); });
    if(r.error){ if(_susMissing(r.error)){ CAN_TB = false; return null; } throw r.error; }
    return (r.data || []).map(function(row){ var x = tbTestFromDb(row); _tbMem[row.local_id] = JSON.stringify(tbTestToDb(x, farmId)); _tbKnown[row.local_id] = 1; return x; });
  };
  /* ══ -443 TB-TESTS-SYNC-END ══ */

  /* ══ -451 REMINDER-PREFS-BEGIN (Build B, owner 26-27 Nov 2026: Settings > Reminders) ═══════════════════════════════════════════
     One person's reminder switches for one farm: reminder_prefs (farm_id, user_id), the table the phone already writes its own
     switches to. This sends ONLY this screen's seven columns (an upsert sets only the columns it carries), with updated_at, and reads
     the row back: a write the server kept its own row for (the updated_at guard) is not saved (Phase 2 lesson: a refusal is silent).
     Never farms.prefs: that is one JSON value per farm, sent whole from this device's last read - a per-person switch there would be
     one farmer's choice overwriting another's. Columns from uk-rem-b/sql/uk-remind-451.sql (NOT RUN); probed with a filter on the
     column itself. Not there: the switches stay on this device and nothing errors, so the release can go out before the SQL. */
  var CAN_REM = false, _remAsked = false;
  var _REM_COLS = { email: 'by_email', push: 'by_push', roundup: 'tb_roundup', due: 'tb_due', cover: 'tb_cover', postmove: 'tb_postmove', restriction: 'tb_restriction' };
  var _REM_KEYS = Object.keys(_REM_COLS);
  async function _remProbe(){
    if(_remAsked) return;
    try{
      const r = await client().from('reminder_prefs').select('tb_roundup').is('tb_roundup', null).limit(1);
      if(!r.error){ CAN_REM = true; _remAsked = true; return; }
      if(_susMissing(r.error)){ CAN_REM = false; _remAsked = true; return; }
    }catch(e){}
  }
  async function _remUid(){ try{ const u = await auth.currentUser(); return (u && u.id) || null; }catch(e){ return null; } }
  function remToDb(p){ var o = {}; _REM_KEYS.forEach(function(k){ o[_REM_COLS[k]] = !(p && p[k] === false); }); return o; }
  function remFromDb(r){ var p = {}; _REM_KEYS.forEach(function(k){ p[k] = !(r && r[_REM_COLS[k]] === false); }); return p; }
  const remind = {
    can(){ return CAN_REM; }, asked(){ return _remAsked; },
    async save(p){
      const fid = farm.active(); if(!fid) return true;
      await _remProbe();
      if(!_remAsked){ var e0 = new Error('Failed to fetch (reminder settings not checked yet)'); e0.status = 0; throw e0; }
      if(!CAN_REM) return true;                    /* no reminder columns on this project yet: this device keeps them */
      const uid = await _remUid();
      if(!uid){ var e1 = new Error('Failed to fetch (no signed-in person)'); e1.status = 0; throw e1; }
      var cols = remToDb(p), row = Object.assign({ farm_id: fid, user_id: uid, updated_at: new Date().toISOString() }, cols);
      const r = await client().from('reminder_prefs').upsert(row, { onConflict: 'farm_id,user_id' }).select('farm_id,user_id,' + _REM_KEYS.map(function(k){ return _REM_COLS[k]; }).join(','));
      if(r.error){ if(_susMissing(r.error)){ CAN_REM = false; return true; } throw r.error; }
      var back = (r.data || [])[0];
      if(!back) return false;                      /* nothing came back: refused */
      return Object.keys(cols).every(function(c){ return back[c] === cols[c]; }) ? true : false;   /* the server kept its own row: not saved */
    }
  };
  /* The read: null = no reminder columns here (or nothing could be asked); {} = no row yet (every switch on, the defaults). */
  load.remind = async function(farmId){
    farmId = farmId || farm.active(); if(!farmId) return null;
    await _remProbe();
    if(!CAN_REM) return null;
    const uid = await _remUid(); if(!uid) return null;
    const r = await client().from('reminder_prefs').select('*').eq('farm_id', farmId).eq('user_id', uid).limit(1);
    if(r.error){ if(_susMissing(r.error)){ CAN_REM = false; return null; } throw r.error; }
    var row = (r.data || [])[0];
    return row ? remFromDb(row) : {};
  };
  /* ══ -451 REMINDER-PREFS-END ══ */

  // ---- SAVE QUEUES -----------------------------------------------------------
  /* One save at a time per area, in the order the farmer made the changes.

     Saves used to run side by side. Each built its payload, sent several writes and only
     then recorded a snapshot of what it sent, so two saves in flight could land in the
     wrong order: the older one arrived last, the snapshot held the newer one, and every
     later save matched the snapshot and sent nothing. Seen live on 15 Sep 2026 (a business
     type switched back to sole stayed "partnership" on the server) and reproduced with
     delayed, reordered replies, together with a deleted loan written back by a save that
     was already on its way: removes ran outside any order. (tools/uk-save-lane-harness.html)

     So each area has a queue. A save starts when the one before it has finished and reads
     the live state then. Removes join their area's queue. A save that fails is never
     marked saved: a dropped connection retries by itself, a refusal waits for the next app
     open or "Try again now".

     What has not reached the server is remembered on this device, per farm, so the next
     open sends it before loading the server's copy, and hydrate never loads over an area
     that still has something unsent. Until the first load of a session has finished,
     ordinary saves wait: a device pulls before it pushes. */
  var SYNC_KEY = 'ai_uk_sync_unsent_';
  var SYNC_RETRY_MS = 20000;
  var _lanes = {}, _syncSubs = [], _syncIsOpen = false, _syncGateWaiters = [];
  var _syncLastOk = null, _syncCatching = false, _syncRaw = {}, _syncMods = {};
  function _syncNoop(){}
  function _syncEmit(){ _syncSubs.slice().forEach(function(f){ try{ f(); }catch(e){} }); }
  function _laneOf(area){
    return _lanes[area] || (_lanes[area] = { tail: Promise.resolve(), running: 0, waiting: 0, err: null, retryAt: 0, timer: null, lastSave: null, external: false });
  }
  function _unsentKey(){ var fid = farm.active(); return fid ? SYNC_KEY + fid : null; }
  function _unsentRead(){
    try{
      var k = _unsentKey(), o = k ? JSON.parse(localStorage.getItem(k) || 'null') : null;
      return { areas: (o && o.areas && typeof o.areas === 'object') ? o.areas : {}, ops: (o && Array.isArray(o.ops)) ? o.ops : [] };
    }catch(e){ return { areas: {}, ops: [] }; }
  }
  function _unsentWrite(u){
    try{
      var k = _unsentKey(); if(!k) return;
      if(!Object.keys(u.areas).length && !u.ops.length) localStorage.removeItem(k);
      else localStorage.setItem(k, JSON.stringify(u));
    }catch(e){}
  }
  /* A dropped connection is worth retrying on a timer; anything the database answered is
     not, until something changes. */
  function _syncKind(e){
    var code = (e && e.code != null) ? String(e.code) : '', msg = String((e && (e.message || e)) || '');
    if(global.navigator && global.navigator.onLine === false) return 'retry';
    if(/failed to fetch|networkerror|load failed|network request failed|timed? ?out|aborted/i.test(msg)) return 'retry';
    if(/^(57014|08\d\d\d|40001|40P01|53\d\d\d|PGRST00[0-3]|unavailable)$/.test(code)) return 'retry';
    if(e && (e.status === 0 || e.status === 429 || e.status >= 500)) return 'retry';
    return 'refused';
  }
  /* The column a refusal was about, so the farmer reads "Business type", not "Settings". */
  function _syncColumn(e){
    var msg = String((e && (e.message || e)) || ''), m;
    if((m = msg.match(/check constraint "[a-z0-9]+_([a-z0-9_]+)_chk"/))) return m[1];
    if((m = msg.match(/'([a-z0-9_]+)' column/))) return m[1];
    if((m = msg.match(/column [a-z0-9_]+\.([a-z0-9_]+) does not exist/))) return m[1];
    if((m = msg.match(/column "([a-z0-9_]+)"/))) return m[1];
    return null;
  }
  function _syncGate(){ return _syncIsOpen ? Promise.resolve() : new Promise(function(r){ _syncGateWaiters.push(r); }); }
  function _syncClear(L){ if(L.timer) clearTimeout(L.timer); L.timer = null; L.retryAt = 0; L.err = null; }
  /* -400: every write asked for, per area, counted - so a read started BEFORE a write was asked for can tell it is
     no longer the server's copy after that write (load.take). */
  var _areaEpoch = Object.create(null);
  var _NOT_REC = { settings: 1, remind: 1 };   /* -489: not records: a clear keeps them */
  function _queue(area, run, o){
    o = o || {};
    _areaEpoch[area] = (_areaEpoch[area] || 0) + 1;
    var L = _laneOf(area), hasFarm = !!farm.active();
    var gated = o.gate !== false && !_syncIsOpen && hasFarm;
    var opId = o.opId || null;
    if(hasFarm){
      var u = _unsentRead();
      if(o.op && !opId){
        opId = 'op' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        u.ops.push({ id: opId, area: area, mod: o.op.mod, method: o.op.method, args: o.op.args, tries: 0, ts: Date.now() });
        _unsentWrite(u);
      } else if(!o.op && !o.catchup){ u.areas[area] = Date.now(); _unsentWrite(u); }   /* -466 (UK-034): the time of the latest change waiting to go */
      else if(!o.op && !u.areas[area]){ u.areas[area] = true; _unsentWrite(u); }
    }
    if(!o.op) L.lastSave = run;
    if(gated) L.waiting++; else L.running++;
    _syncEmit();
    var job = (gated ? _syncGate() : Promise.resolve()).then(function(){
      if(gated){ L.waiting--; L.running++; }
      var r = L.tail.then(function(){ return o.catchup ? run() : _clearedGate().then(function(gone){ return gone ? _CLEARED : run(); }); });   /* -489 */
      L.tail = r.then(_syncNoop, _syncNoop);
      return r;
    });
    return job.then(function(v){
      L.running--;
      if(v === _CLEARED){ _syncEmit(); return null; }   /* -489: held, still marked unsent; the refresh below asks the farmer */
      if(v === false) _syncFailed(area, L, { message: 'not saved' }, opId, 'refused');
      else _syncDone(area, L, opId);
      return v;
    }, function(e){
      L.running--;
      _syncFailed(area, L, e, opId);
      throw e;
    });
  }
  /* -489: a tab that is never left does not refresh, and a save of fuel or workers sends the whole list. So before a save goes, ask (at
     most every 10 s) whether the farm was cleared on another device; if it was, nothing is sent and the page clears or asks. */
  var _CLEARED = {}, _clr = { fid: null, t: 0, p: null };
  function _clearedGate(){
    var fid = farm.active(), own = global.__aiDataOwner; if(!fid || !own || !own.farm || _noClearedAt) return Promise.resolve(false);
    if(_clr.fid !== fid || Date.now() - _clr.t > 10000){ _clr.fid = fid; _clr.t = Date.now(); _clr.p = farm.clearedAt(fid); }
    return _clr.p.then(function(at){ own = global.__aiDataOwner;
      if(!at || !own || String(own.cleared || '') === String(at)) return false;
      try{ if(typeof global.aiClearedRefresh !== 'function') return false; global.aiClearedRefresh(); }catch(e){ return false; }
      return true; });
  }
  function _syncDone(area, L, opId){
    _syncLastOk = Date.now();
    if(farm.active()){
      var u = _unsentRead();
      if(opId) u.ops = u.ops.filter(function(x){ return x.id !== opId; });
      else if(L.running === 0 && L.waiting === 0) delete u.areas[area];
      _unsentWrite(u);
      var opsLeft = u.ops.some(function(x){ return x.area === area; });
      if(L.err && !L.external && (opId ? (L.err.op === 'remove' && !opsLeft) : L.err.op === 'save')) _syncClear(L);
    }
    _syncEmit();
  }
  function _syncFailed(area, L, e, opId, kind){
    kind = kind || _syncKind(e);
    _syncClear(L);
    L.err = { kind: kind, code: (e && e.code) || null, column: _syncColumn(e), op: opId ? 'remove' : 'save' };
    if(kind === 'retry'){ L.retryAt = Date.now() + SYNC_RETRY_MS; L.timer = setTimeout(function(){ _syncRetry(area); }, SYNC_RETRY_MS); }
    try{ console.warn('Not saved online (' + area + ', ' + kind + '):', (e && (e.message || e)) || e); }catch(_){}
    _syncEmit();
  }
  function _syncRawCall(key, mod, args){ var fn = _syncRaw[key]; return fn ? fn.apply(mod, args) : true; }
  /* How to send an area from the live state - used by the next open and by retries, so a
     retry never replays an old argument (the filing rules are passed as a fresh list). */
  function _syncBoth(a, b){ return Promise.resolve(a()).then(function(x){ return Promise.resolve(b()).then(function(y){ return (x === false || y === false) ? false : true; }); }); }
  var _CATCHUP = {
    settings:  function(){ return global.ST ? _syncRawCall('profile.save', profile, [global.ST]) : true; },
    loans:     function(){ return global.ST_LOANS ? _syncRawCall('loans.saveAll', loans, [global.ST_LOANS]) : true; },
    livestock: function(){ return global.ST_LS ? _syncRawCall('livestock.saveAll', livestock, [global.ST_LS]) : true; },
    crops:     function(){ return global.ST_CROP ? _syncBoth(function(){ return _syncRawCall('crop.saveAll', crop, [global.ST_CROP]); }, function(){ return _syncRawCall('crop.saveConfig', crop, [global.ST_CROP]); }) : true; },
    orchard:   function(){ return global.ST_FRUIT ? _syncBoth(function(){ return _syncRawCall('orchard.saveAll', orchard, [global.ST_FRUIT]); }, function(){ return _syncRawCall('orchard.saveConfig', orchard, [global.ST_FRUIT]); }) : true; },
    plan:      function(){ return global.ST_PLAN ? _syncRawCall('plan.saveAll', plan, [global.ST_PLAN]) : true; },
    workers:   function(){ return global.ST_WORK ? _syncRawCall('workers.saveAll', workersSave, [global.ST_WORK]) : true; },
    fuel:      function(){ return (global.ST_FUEL && global.ST_FUEL.issues) ? _syncRawCall('fuel.saveAll', fuel, [global.ST_FUEL.issues]) : true; },
    rain:      function(){ return global.ST_RAIN ? _syncRawCall('rain.saveAll', rain, [global.ST_RAIN]) : true; },
    documents: function(){ return (global.ST && global.ST.docs) ? _syncRawCall('documents.saveAll', documents, [global.ST.docs]) : true; },
    budget:    function(){ return (global.ST && global.ST.budgets) ? _syncRawCall('budget.save', budget, [global.ST.budgets]) : true; },
    rules:     function(){ var list = (typeof global.catRules === 'function') ? global.catRules() : (global.ST && global.ST.catRules); return list ? _syncRawCall('rules.saveAll', rules, [list]) : true; },
    sus:       function(){ return global.ST_SUS ? _syncRawCall('sus.saveAll', sus, [global.ST_SUS]) : true; },
    tb:        function(){ return (global.ST_LS && global.ST_LS.tb) ? _syncRawCall('tb.saveAll', tb, [global.ST_LS.tb]) : true; },   /* -443 */
    remind:    function(){ var o = global.__aiDataOwner, P = global.ST && global.ST.remPrefsBy; return (o && o.uid && P && P[o.uid]) ? _syncRawCall('remind.save', remind, [P[o.uid]]) : true; }   /* -451 */
  };
  /* -466 (UK-034): the tables that hold each area on the server, to tell whether the server has a change newer than one this
     device never sent (a tab closed mid-save, then the farm edited on another device). */
  var _CATCHUP_TABLES = {
    settings: ['farms'], loans: ['loans','overdrafts'], livestock: ['herds','livestock_moves','livestock_counts'], crops: ['crop_lands','crop_compliance_settings'],
    orchard: ['orchard_blocks','orchard_compliance_items'], plan: ['plan_crops','plan_events'], workers: ['workers','worker_settings'], fuel: ['fuel_issues'],
    rain: ['rainfall_readings','rainfall_gauges'], documents: ['farm_documents'], budget: ['budgets','budget_cells'], rules: ['category_rules'],
    sus: ['sus_settings','sus_tasks'], tb: ['uk_tb_tests'], remind: ['reminder_prefs']
  };
  async function _serverNewerThan(area, ts){
    var fid = farm.active(), T = _CATCHUP_TABLES[area]; if(!fid || !T || typeof ts !== 'number') return false;
    for(var i = 0; i < T.length; i++){
      try{
        var q = client().from(T[i]).select('updated_at').order('updated_at', { ascending: false }).limit(1);
        q = (T[i] === 'farms') ? q.eq('id', fid) : q.eq('farm_id', fid);
        var r = await q; if(r.error || !r.data || !r.data[0] || !r.data[0].updated_at) continue;
        if(Date.parse(r.data[0].updated_at) > ts + 2000) return true;   /* 2 s for clock difference */
      }catch(e){}
    }
    return false;
  }
  /* Is this area's data actually on the device right now? */
  var _CATCHUP_HAS = {
    settings:  function(){ return !!global.ST; },
    loans:     function(){ return !!global.ST_LOANS; },
    livestock: function(){ return !!global.ST_LS; },
    crops:     function(){ return !!global.ST_CROP; },
    orchard:   function(){ return !!global.ST_FRUIT; },
    plan:      function(){ return !!global.ST_PLAN; },
    workers:   function(){ return !!global.ST_WORK; },
    fuel:      function(){ return !!(global.ST_FUEL && global.ST_FUEL.issues); },
    rain:      function(){ return !!global.ST_RAIN; },
    documents: function(){ return !!(global.ST && global.ST.docs); },
    budget:    function(){ return !!(global.ST && global.ST.budgets); },
    rules:     function(){ return !!(typeof global.catRules === 'function' || (global.ST && global.ST.catRules)); },
    sus:       function(){ return !!global.ST_SUS; },
    tb:        function(){ return !!(global.ST_LS && global.ST_LS.tb); },   /* -443 */
    remind:    function(){ var o = global.__aiDataOwner; return !!(o && o.uid && global.ST && global.ST.remPrefsBy && global.ST.remPrefsBy[o.uid]); }   /* -451 */
  };
  /* The app loads its own copy from this device (loadState) on the window 'load' event, while
     sign-in starts on DOMContentLoaded - so the catch-up below could run FIRST, with the state
     objects still empty. It then had nothing to send, cleared the unsent marks anyway, and the
     load that followed replaced the device's copy with the server's: a change left unsent when
     the app was closed was lost. Seen on the live account 16 Sep 2026 (an overdraft written to
     this device, marked unsent by hand, never reached the server and vanished on reload; the
     only requests at start-up were reads).

     So the app says when its own data is in place, and nothing is pushed or cleared before that. */
  var _localReady = false, _localWaiters = [];
  function _whenLocalReady(ms){
    if(_localReady) return Promise.resolve(true);
    return new Promise(function(res){
      var done = false;
      var t = setTimeout(function(){ if(!done){ done = true; res(false); } }, ms || 8000);
      _localWaiters.push(function(){ if(!done){ done = true; clearTimeout(t); res(true); } });
    });
  }
  function _replayOp(x){
    var fn = _syncRaw[x.mod + '.' + x.method], mod = _syncMods[x.mod];
    if(!fn || !mod) return Promise.resolve();
    return _queue(x.area, function(){ return fn.apply(mod, x.args || []); }, { gate: false, op: true, opId: x.id });
  }
  function _syncRetry(area){
    var L = _laneOf(area); if(L.external) return Promise.resolve();
    _syncClear(L);
    var u = _unsentRead(), jobs = [];
    u.ops.filter(function(x){ return x.area === area; }).forEach(function(x){ jobs.push(_replayOp(x).catch(_syncNoop)); });
    var run = _CATCHUP[area] || L.lastSave;
    if(u.areas[area] && run) jobs.push(_queue(area, run, { gate: false }).catch(_syncNoop));
    _syncEmit();
    return Promise.all(jobs);
  }
  function _syncWrap(area, modName, mod, method, isOp){
    var orig = mod && mod[method]; if(typeof orig !== 'function') return;
    _syncRaw[modName + '.' + method] = orig; _syncMods[modName] = mod;
    mod[method] = function(){
      var args = Array.prototype.slice.call(arguments);
      return _queue(area, function(){ return orig.apply(mod, args); }, isOp ? { op: { mod: modName, method: method, args: args } } : null);
    };
  }
  _syncWrap('settings',  'profile',   profile,     'save');
  _syncWrap('loans',     'loans',     loans,       'saveAll');
  _syncWrap('loans',     'loans',     loans,       'remove', true);
  _syncWrap('livestock', 'livestock', livestock,   'saveAll');
  _syncWrap('livestock', 'livestock', livestock,   'removeAnimal', true);
  _syncWrap('livestock', 'livestock', livestock,   'removeHerd', true);
  _syncWrap('livestock', 'livestock', livestock,   'removeCamp', true);
  _syncWrap('livestock', 'livestock', livestock,   'removeMove', true);   /* -484: offline, it was simply lost */
  _syncWrap('crops',     'crop',      crop,        'saveAll');
  _syncWrap('crops',     'crop',      crop,        'saveConfig');
  _syncWrap('crops',     'crop',      crop,        'removeLand', true);
  _syncWrap('orchard',   'orchard',   orchard,     'saveAll');
  _syncWrap('orchard',   'orchard',   orchard,     'saveConfig');
  _syncWrap('plan',      'plan',      plan,        'saveAll');
  _syncWrap('workers',   'workers',   workersSave, 'saveAll');
  _syncWrap('workers',   'workers',   workersSave, 'removeWorker', true);
  _syncWrap('workers',   'workers',   workersSave, 'removePayRun', true);
  _syncWrap('fuel',      'fuel',      fuel,        'saveAll');
  _syncWrap('fuel',      'fuel',      fuel,        'remove', true);
  _syncWrap('rain',      'rain',      rain,        'saveAll');
  _syncWrap('rain',      'rain',      rain,        'remove', true);
  _syncWrap('rain',      'rain',      rain,        'removeGauge', true);
  _syncWrap('documents', 'documents', documents,   'saveAll');
  _syncWrap('rules',     'rules',     rules,       'saveAll');
  _syncWrap('sus',       'sus',       sus,         'saveAll');   /* Sustainability Phase 1 (-434-sus1) */
  _syncWrap('tb',        'tb',        tb,          'saveAll');   /* -443: TB tests (uk_tb_tests) */
  _syncWrap('remind',    'remind',    remind,      'save');      /* -451: the person's reminder switches (reminder_prefs) */
  /* -411: the six writers that saved outside the queues. A failure used to print one
     console line under a green status and the next load wiped the row. Assets, recurring
     bills, co-op settlements and import batches go in as operations - replayed with the
     arguments they were called with, and every one of them is now keyed so a replay can
     only ever leave one row. Budgets save the whole object, like the other saveAll lanes.
     Health records join the livestock lane, whose load is already guarded. */
  _syncWrap('budget',    'budget',    budget,      'save');
  /* -398 (B7 F10): ONE save per burst of budget edits. Typing a year's total saved on every keystroke and each save
     re-sent the whole budget; the lane ran them one after another. Now each call marks the budget unsent AT ONCE (so
     an app closed inside the wait is caught up on the next open - the F2 guard keeps that copy), waits BUD_SAVE_MS
     for the burst to end, and sends the latest copy once through the same lane (FIFO behind anything already in it).
     Every caller of the burst gets that save's answer. { now:true } sends at once (Start fresh, before a reload);
     budget.flush() sends a waiting save now (pagehide). */
  var BUD_SAVE_MS = 600, _budDeb = { timer: null, waiters: [], arg: null };
  var _budLane = budget.save;
  function _budGo(){
    if (_budDeb.timer) { clearTimeout(_budDeb.timer); _budDeb.timer = null; }
    var w = _budDeb.waiters.splice(0), a = _budDeb.arg; _budDeb.arg = null;
    if (!w.length) return Promise.resolve();
    var job = _budLane.call(budget, a);
    /* a save finishing clears the unsent mark (_syncDone); an edit already waiting for its own save keeps it */
    job.then(function (v) { if (_budDeb.timer) _budMark(); w.forEach(function (x) { x.res(v); }); }, function (e) { if (_budDeb.timer) _budMark(); w.forEach(function (x) { x.rej(e); }); });
    return job.catch(function(){});
  }
  function _budMark(){ try { if (farm.active()) { var u = _unsentRead(); if (!u.areas.budget) { u.areas.budget = true; _unsentWrite(u); _syncEmit(); } } } catch (e) {} }
  budget.save = function (b, o) {
    if (b) _budDeb.arg = b;
    _budMark();
    return new Promise(function (res, rej) {
      _budDeb.waiters.push({ res: res, rej: rej });
      if (o && o.now) { _budGo(); return; }
      if (_budDeb.timer) clearTimeout(_budDeb.timer);
      _budDeb.timer = setTimeout(_budGo, BUD_SAVE_MS);
    });
  };
  budget.flush = function () { return _budDeb.timer ? _budGo() : Promise.resolve(); };
  budget.pending = function () { return !!_budDeb.timer; };
  budget.drop = function () { if (_budDeb.timer) { clearTimeout(_budDeb.timer); _budDeb.timer = null; } _budDeb.arg = null; _budDeb.waiters.splice(0).forEach(function (w) { w.res(null); }); };   /* -489 */
  try { global.addEventListener && global.addEventListener('pagehide', function () { try { budget.flush(); } catch (e) {} }); } catch (e) {}
  _syncWrap('assets',    'asset',     asset,       'add',    true);
  _syncWrap('assets',    'asset',     asset,       'update', true);
  _syncWrap('assets',    'asset',     asset,       'remove', true);
  _syncWrap('recurring', 'recurring', recurring,   'add',    true);
  _syncWrap('recurring', 'recurring', recurring,   'update', true);
  _syncWrap('recurring', 'recurring', recurring,   'remove', true);
  _syncWrap('coop',      'coopSettlement', coopSettlement, 'addMany',       true);
  _syncWrap('coop',      'coopSettlement', coopSettlement, 'removeByBatch', true);
  _syncWrap('imports',   'importBatch', importBatch, 'create', true);
  _syncWrap('imports',   'importBatch', importBatch, 'remove', true);
  _syncWrap('livestock', 'livestock',  livestock,   'addHealth', true);

  const sync = {
    status(){
      var saving = false, failing = [];
      Object.keys(_lanes).forEach(function(a){
        var L = _lanes[a];
        if(L.running > 0) saving = true;
        if(L.err) failing.push({ area: a, kind: L.err.kind, column: L.err.column, retryAt: L.retryAt || 0 });
      });
      return { open: _syncIsOpen, saving: saving, catchingUp: _syncCatching, failing: failing, lastConfirmed: _syncLastOk };
    },
    onChange(fn){ if(typeof fn === 'function') _syncSubs.push(fn); },
    isOpen(){ return _syncIsOpen; },
    /* The first load of the session has finished: saves that were waiting go now. */
    open(){
      if(!_syncIsOpen){ _syncIsOpen = true; if(!_syncLastOk) _syncLastOk = Date.now(); _syncGateWaiters.splice(0).forEach(function(r){ r(); }); }
      _syncEmit();
    },
    /* Resolves when nothing is on its way (saves still waiting for the first load are not
       counted - they cannot start until that load, so waiting for them would never end). */
    idle(maxMs){
      return new Promise(function(res){
        var until = Date.now() + (maxMs || 15000);
        (function check(){
          var busy = Object.keys(_lanes).some(function(a){ return _lanes[a].running > 0; });
          if(!busy || Date.now() > until) res(); else setTimeout(check, 40);
        })();
      });
    },
    epoch(area){ return _areaEpoch[area] || 0; },
    isUnsent(area){ var u = _unsentRead(); return !!u.areas[area] || u.ops.some(function(x){ return x.area === area; }); },
    /* Send what an earlier session never got to send. Runs before hydrate loads anything. */
    /* The app has loaded its own copy from this device: saves may go now. */
    localReady(){ _localReady = true; _localWaiters.splice(0).forEach(function(f){ try{ f(); }catch(e){} }); _syncEmit(); },
    isLocalReady(){ return _localReady; },
    whenLocalReady(ms){ return _whenLocalReady(ms); },
    _serverNewerThan: _serverNewerThan,
    settleLoad(){ _settleLoad(); },   /* -485: and says so once every load is laid */
    settleDeleted(got){ return _settleDeleted(got); },   /* -484: hydrate asks this just before it lays a load over the screen */
    async catchUp(){
      if(!farm.active()) return;
      /* Never before this device's own data is in place: sending nothing and clearing the marks
         would drop the very changes this is here to protect. */
      if(!(await _whenLocalReady(8000))){
        try{ console.warn('Unsent changes are still waiting: the app had not loaded its own data yet.'); }catch(e){}
        return;
      }
      var u = _unsentRead();
      if(!u.ops.length && !Object.keys(u.areas).length) return;
      _syncCatching = true; _syncEmit();
      u.ops.forEach(function(x){ x.tries = (x.tries || 0) + 1; });
      u.ops = u.ops.filter(function(x){
        if(x.tries > 5){ try{ console.warn('Gave up on an unsent change after 5 app opens:', x.mod + '.' + x.method, x.args); }catch(_){} return false; }
        return true;
      });
      _unsentWrite(u);
      var jobs = u.ops.map(function(x){ return _replayOp(x).catch(_syncNoop); });
      /* -466 (UK-034): an area whose unsent change is OLDER than what the server now has is not sent - the newer copy is kept and
         loads as normal, and the farmer is told. Marks from before -466 carry no time and are sent as before. */
      var _stale = [];
      for(var _a of Object.keys(u.areas)){
        if(typeof u.areas[_a] === 'number' && await _serverNewerThan(_a, u.areas[_a])) _stale.push(_a);
      }
      if(_stale.length){
        var u2 = _unsentRead(); _stale.forEach(function(a){ delete u2.areas[a]; }); _unsentWrite(u2);
        _stale.forEach(function(a){ delete u.areas[a]; });
        try{ console.warn('Not sent: older than the saved copy on the server -', _stale.join(', ')); }catch(e){}
        try{ global.__aiStaleKept = _stale.slice(); if(typeof global.toast === 'function') global.toast('Some changes left on this device from an earlier visit were older than your saved farm, so the newer copy was kept ('+_stale.join(', ')+').', 'info'); }catch(e){}
      }
      Object.keys(u.areas).forEach(function(a){
        /* An area whose data is not on this device cannot be sent - and must not be marked as
           sent either, or the next load would write over it. */
        if(_CATCHUP[a] && _CATCHUP_HAS[a] && _CATCHUP_HAS[a]()) jobs.push(_queue(a, function(){ return _catchPrime(a).then(_CATCHUP[a]); }, { gate: false, catchup: true }).catch(_syncNoop));
      });
      return Promise.all(jobs).then(function(){ _syncCatching = false; _syncEmit(); });
    },
    /* -489: is anything waiting that was changed after this moment? (a mark with no time counts as after) */
    unsentSince(ms){ var u = _unsentRead(), late = function(t){ return typeof t !== 'number' || t > ms; };
      return Object.keys(u.areas).some(function(a){ return !_NOT_REC[a] && late(u.areas[a]); }) || u.ops.some(function(x){ return !_NOT_REC[x.area] && late(x.ts); }); },
    /* -489: the farm was cleared elsewhere: nothing this tab remembers of the server, or still had to send, stands any more */
    forgetFarm(){ try{ budget.drop(); }catch(e){} var u = _unsentRead(), k = {}; Object.keys(u.areas).forEach(function(a){ if(_NOT_REC[a]) k[a] = u.areas[a]; });
      sync.discardUnsent(); _srvForget(); _unsentWrite({ areas: k, ops: [] }); },
    /* The device holds another account's or another farm's records: never send them. */
    discardUnsent(){ try{ var k = _unsentKey(); if(k) localStorage.removeItem(k); }catch(e){} try{ _profAckClear(); }catch(e){} },
    retryAll(){
      var jobs = [];
      Object.keys(_lanes).forEach(function(a){ if(_lanes[a].err && !_lanes[a].external) jobs.push(_syncRetry(a)); });
      return Promise.all(jobs);
    },
    /* Rows the server kept instead of the copy this device sent, newest last (-334). */
    kept(){ return _srvKept.slice(); },
    /* For writes the app sends itself (the transaction outbox, attachments). */
    report(area, e){
      var L = _laneOf(area); L.external = true;
      if(e) L.err = { kind: _syncKind(e), code: (e && e.code) || null, column: null, op: 'save' };
      else { L.err = null; _syncLastOk = Date.now(); }
      _syncEmit();
    }
  };
  try{ global.addEventListener('online', function(){ sync.retryAll(); }); }catch(e){}

  /* ---- -400 (B9): the sign-in load's reads start early --------------------------------------
     Until -399 the asset, loan and nine relational reads waited for the whole finance core, then
     for the catch-up, then for each other's stage. They need none of that to be READ: only the
     column probe (some column lists are built from CAN_* flags), the category maps, and this
     device's own copy being in place (a loader may carry a value from it across once, -394).
     So hydrate calls prefetch() as it starts the finance core, and take() where it used to call
     the loader. What is APPLIED, and when, is exactly as before - hydrate still applies each area
     at the same point, behind the same isUnsent() guard.

     The rules this keeps:
     - push, then read (-404): an area with something unsent is NOT read early. It is read where it
       always was, after AI.sync.catchUp() has sent it, so the read brings back what was sent.
     - a write asked for in an area after its early read began (the area's write count moved), or
       an area marked unsent by the time it is taken, throws the early read away and reads again,
       at the old point. An early read is only ever used when nothing was written in between.
     - nothing pushes before the first pull: the lanes stay closed until AI.sync.open() at the end
       of hydrate, unchanged. */
  var _PRE_AREAS = { assets: ['assets'], loans: ['loans'], livestock: ['livestock'], crops: ['crops'], orchard: ['orchard'],
                     plan: ['plan'], workers: ['workers'], profile: ['settings'], coopSettlements: ['coop'], rules: ['rules'], rainfall: ['rain'] };
  var _pre = null;
  function _preEp(areas){ return areas.map(function(a){ return _areaEpoch[a] || 0; }).join(','); }
  function _preMarked(areas){ return areas.some(function(a){ try{ return sync.isUnsent(a); }catch(e){ return true; } }); }
  load.prefetch = function(farmId, opts){
    var skip = (opts && opts.skip) || [];
    /* -454 (UK-012): a brand-new farm reads none of these areas because the server holds none of their rows - so say so,
       and the savers' "unchanged / untouched defaults" test applies from the first save (opening Crops on a new farm wrote
       9 default area rows and a settings row nobody chose). Only for the skip a NEW farm asks for. */
    if (farmId && skip.indexOf('crops') >= 0) { _srvNote('crop_compliance_areas', []); _srvOneNote('crop_compliance_settings', []); }
    if (farmId && skip.indexOf('workers') >= 0) { _srvOneNote('worker_settings', []); }
    var mine = { fid: farmId, items: Object.create(null) };
    _pre = mine;
    if (!farmId) { mine.ready = Promise.resolve(); return mine.ready; }
    mine.ready = Promise.all([_capsFor(farmId), _catsFor(farmId).catch(function(){}), sync.whenLocalReady(8000)]).then(function(){
      if (_pre !== mine || farm.active() !== farmId) return;
      Object.keys(_PRE_AREAS).forEach(function(n){
        if (skip.indexOf(n) >= 0 || typeof load[n] !== 'function') return;
        var areas = _PRE_AREAS[n];
        if (_preMarked(areas)) return;                   /* push first, then read: after the catch-up */
        var ep = _preEp(areas), pr;
        try { pr = Promise.resolve(load[n](farmId)); } catch (e) { pr = Promise.reject(e); }
        pr.catch(function(){});
        mine.items[n] = { p: pr, ep: ep };
      });
    }).catch(function(){});
    return mine.ready;
  };
  load.take = function(n, farmId){
    var mine = _pre;
    var fresh = function(){ return load[n](farmId); };
    if (!mine || mine.fid !== farmId) return fresh();
    return mine.ready.then(function(){
      var it = mine.items[n]; delete mine.items[n];
      if (!it) return fresh();
      var areas = _PRE_AREAS[n];
      if (_preEp(areas) !== it.ep || _preMarked(areas)) return fresh();   /* written since: read again, now */
      return it.p;
    });
  };
  load.prefetched = function(){ var o = {}; if (_pre) Object.keys(_pre.items).forEach(function(k){ o[k] = true; }); return o; };

  // ---- EXPORT --------------------------------------------------------------
  /* ---- PAIRING A PHONE (UK in one app, phase 3; a port of SA's ai-data.js pairing) -------------
     The desktop half: mint a short-lived code, store only a HASH of the secret behind the QR, and let
     the phone trade it for a session through the pair-device edge function (deployed to this project
     13 Oct 2026). The phone signs in AS this account, so it sees exactly what this account sees.
     Alphabet without I, O, 0 or 1 - this gets read aloud across a yard. */
  const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function _pairHex(bytes){ var out=''; for(var i=0;i<bytes.length;i++) out += ('0'+bytes[i].toString(16)).slice(-2); return out; }
  const pairing = {
    available(){ return !!(global.crypto && global.crypto.subtle && global.crypto.getRandomValues); },
    async create(){
      const fid = farm.active();
      if(!fid) throw new Error('No active farm');
      if(!pairing.available()) throw new Error('This browser cannot make a secure code. Open the app over https and try again.');
      const rnd = new Uint8Array(24); global.crypto.getRandomValues(rnd);
      let code = ''; for(let i=0;i<8;i++) code += PAIR_ALPHABET[rnd[i] % PAIR_ALPHABET.length];
      const secret = _pairHex(rnd.subarray(8));
      const digest = await global.crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
      const hash = _pairHex(new Uint8Array(digest));
      let uid = null;
      try{ const u = await auth.currentUser(); uid = u && u.id; }catch(e){}
      if(!uid) throw new Error('Sign in again before adding a phone.');
      const r = await client().from('device_pair_tokens').insert({ farm_id: fid, created_by: uid, code: code, token_hash: hash }).select().single();
      if(r.error) throw r.error;
      /* Kept on its own row because the code row is deleted the moment a phone uses it: the list of
         phones added is read from here. Every UK phone is the owner's for now - payslips are not on
         the UK phone, so "whose phone is this?" has nothing to decide yet. */
      let device = null;
      if(CAN_DEVICES){
        const d = await client().from('farm_devices').insert({ farm_id: fid, pair_code: code, kind: 'owner', created_by: uid }).select().single();
        if(d.error) throw d.error;
        device = d.data || null;
      }
      return { code: code, secret: secret, farmId: fid, device: device, expiresAt: (r.data && r.data.expires_at) || null, id: (r.data && r.data.id) || null };
    },
    async devices(){
      const fid = farm.active(); if(!fid || !CAN_DEVICES) return null;
      const r = await client().from('farm_devices').select('id,kind,pair_code,created_at').eq('farm_id', fid).order('created_at', { ascending: false });
      if(r.error) throw r.error;
      return r.data || [];
    },
    async forget(id){
      if(!id || !CAN_DEVICES) return false;
      const r = await client().from('farm_devices').delete().eq('id', id);
      if(r.error) throw r.error;
      return true;
    },
    canList(){ return CAN_DEVICES; },
    /* The edge function DELETES a code once a phone redeems it, so a row that is still here means
       no phone paired with it. */
    async tokenState(id){
      if(!id) return null;
      const r = await client().from('device_pair_tokens').select('id,used_at,device_label').eq('id', id).limit(1);
      if(r.error) throw r.error;
      return (r.data && r.data[0]) || null;
    },
    /* Cancelling a code the farmer decided not to use: marked used, so it is dead. */
    async revoke(id){
      if(!id) return;
      const r = await client().from('device_pair_tokens').update({ used_at: new Date().toISOString(), device_label: 'cancelled' }).eq('id', id);
      if(r.error) throw r.error;
      return true;
    }
  };

  global.AI = { __probeCaps: probeCaps, __client: client, __ccrReset: function(){ _ccr = { farm: null, loaded: false, known: Object.create(null), sent: Object.create(null), legacy: [] }; _cropCfgSnap = null; },   /* -442-sus7: harness - a second device's empty reading memory */ __lsPendingMoves: _lsPendingMoves, __lsTagsInNote: _lsTagsInNote, __lsTagKey: _lsTagKey, __lsTagMoves: _lsTagMoves, __lsTagOnFarm: _lsTagOnFarm, __lsAnimalsOnFarm: _lsAnimalsOnFarm, __collapseRepeats: _collapseRepeats, __rowKey: _rowKey,
                rain: rain, init: client, projectRef: PROJECT_REF, auth, farm, sync: sync, load, txn, account, budget, recurring, asset, loans,
                coopSettlement: coopSettlement, livestock: livestock, crop: crop, orchard: orchard, plan: plan, workers: workersSave, profile: profile,
                taxPlan: taxPlan,   /* -414 */
                homeMoney: homeMoney,   /* -415 */
                _b415: { payeFreqs: _PAYE_FREQS, clean: _payeFreqClean, migPayeFreq: _migPayeFreq, saved: _payeFreqSaved,
                         caps: function(){ return { CAN_HOME_MONEY: CAN_HOME_MONEY, CAN_FARM_PAYEFREQ: CAN_FARM_PAYEFREQ }; }, setCaps: function(hm, pq){ CAN_HOME_MONEY = !!hm; CAN_FARM_PAYEFREQ = (pq === undefined) ? !!hm : !!pq; } },
                /* -414: harness access to the stagger's probe, clean list and one-time carry */
                _b414: { vatCats: _VAT_CATS, clean: _vatCatClean, migVatCat: _migVatCat, saved: _vatCatSaved, migKey: _migKey, capCols: CAP_COLS,
                         caps: function(){ return { CAN_FARM_VATCAT: CAN_FARM_VATCAT, CAN_TAX_PLAN: CAN_TAX_PLAN }; }, setCaps: function(on, tp){ CAN_FARM_VATCAT = !!on; CAN_TAX_PLAN = (tp === undefined) ? !!on : !!tp; },
                         migrated: function(){ return Object.assign({}, _MIGRATED); } },
                documents: documents, fuel: fuel, pairing: pairing,
                sus: sus,   /* Sustainability Phase 1 (-434-sus1): eleven keyed tables, CAN_SUS probes, the 'sus' lane */
                remind: remind, _remind: { toDb: remToDb, fromDb: remFromDb, cols: _REM_COLS, setCan: function(on){ CAN_REM = !!on; _remAsked = true; } },   /* -451: reminder switches (reminder_prefs), the 'remind' lane */
                tb: tb, _tb: { toDb: tbTestToDb, fromDb: tbTestFromDb, setCan: function(on){ CAN_TB = !!on; _tbAsked = true; } },   /* -443: TB tests (uk_tb_tests), the 'tb' lane */
                _sus: { tables: SUS_TABLES, setToDb: _susSetToDb, setFromDb: _susSetFromDb, caps: function(){ return Object.assign({}, CAN_SUS); }, colCaps: function(){ return Object.assign({}, CAN_SUS_COL); }, cinToDb: function(i, fid){ return cinToDb(i, fid); }, setNut: function(on){ CAN_INPUT_NUT = !!on; }, setCaps: function(o){ Object.keys(o||{}).forEach(function(t){ if(t in CAN_SUS){ CAN_SUS[t] = !!o[t]; _susAsked[t] = true; } if(t in CAN_SUS_COL){ CAN_SUS_COL[t] = !!o[t]; _susColAsked[t] = true; } }); } },
                rules: rules,
                storage: storage,
                importBatch: importBatch,
                _map: { catToId, catToCode, appToDb, dbToApp },
                _tLs1: { toDb: breedingToDb, fromDb: breedingFromDb, can: function(v){ if(v!=null) CAN_BREED_LITTER=!!v; return CAN_BREED_LITTER; } },   /* -491 tests */
                _t478: { treatToDb: treatToDb, treatFromDb: treatFromDb, wd: function(v){ if(v!=null) CAN_TREAT_WD=!!v; return CAN_TREAT_WD; }, det: function(v){ if(v!=null) CAN_TREAT_DET=!!v; return CAN_TREAT_DET; }, medBuyToDb: medBuyToDb, medBuyToDbP: medBuyToDbP, medDispToDbP: medDispToDbP, b4: function(v){ if(v!=null) CAN_MED_B4=!!v; return CAN_MED_B4; }, vetVisitToDb: vetVisitToDb, vetVisitFromDb: vetVisitFromDb, vetReviewToDb: vetReviewToDb, vetReviewFromDb: vetReviewFromDb, buyPid: function(v){ if(v!=null) CAN_MED_BUY_PID=!!v; return CAN_MED_BUY_PID; }, medBuyFromDb: medBuyFromDb, medDispToDb: medDispToDb, medDispFromDb: medDispFromDb },   /* -478: harness access to the treatment row and its wd_basis probe */
                _prefs: { apply: _profPrefsApply, next: _profPrefsNext },   /* -388: harness access to the prefs whitelist */
                /* -394: harness access to the follow-up columns' whitelists, probes and one-time moves. */
                _f394: { capCols: CAP_COLS,
                         caps: function(){ return { CAN_WKR_END:CAN_WKR_END, CAN_PE_PARTDAYS:CAN_PE_PARTDAYS, CAN_BLOCK_SPACING:CAN_BLOCK_SPACING, CAN_FARM_ALERTS:CAN_FARM_ALERTS, CAN_PLANEVT_FC:CAN_PLANEVT_FC, CAN_WKS_EXTRA:CAN_WKS_EXTRA }; },
                         wkrToDb: wkrToDbFull, wkrFromDb: wkrFromDb, payrollRows: wkPayrollRows, payrollMaps: wkPayrollToMaps,
                         settToDb: wkSettToDb, settApply: wkSettApply, settExtra: wkSettExtra,   /* -474 (L3) */ obToDb: obToDb, obFromDb: obFromDb,
                         evtToDb: planEvtToDb, evtFromDb: planEvtFromDb, alertsClean: _alertsClean,
                         migSpacing: _migSpacing, migAlerts: _migAlerts, migKey: _migKey, complyRtKey: _complyRtKey,
                         profileSnapFields: function(st){ return (CAN_FARM_ALERTS && Array.isArray(st && st.priceAlerts)) ? { price_alerts: _alertsClean(st.priceAlerts) } : {}; } },
                /* -404 (B10): harness access to the herd / crop plan and the farm's Build my budget whitelists */
                _b10: { herdToDb: herdToDb, herdFromDb: herdFromDb, cropToDb: planCropToDb, cropFromDb: planCropFromDb, profOut: _bmbProfOut, adoptMap: _PROF_COL_TO_KEY, capCols: CAP_COLS,
                        caps: function(){ return { CAN_HERD_PLAN:CAN_HERD_PLAN, CAN_PLANCROP_PLAN:CAN_PLANCROP_PLAN, CAN_FARM_BMB:CAN_FARM_BMB }; },
                        setCaps: function(on){ CAN_HERD_PLAN=!!on; CAN_PLANCROP_PLAN=!!on; CAN_FARM_BMB=!!on; } },
                /* -412: harness access to the orchard block planner's whitelist, its probe and the one-time carry; and what the
                   hydrate needs to know (ai-auth keeps this device's fields while the column is not there) */
                _b412: { obToDb: obToDb, obFromDb: obFromDb, payKeys: _OB_PAY_KEYS, payOut: _obPayOut, payIn: _obPayIn, migOrchPay: _migOrchPay, migKey: _migKey, capCols: CAP_COLS,
                         caps: function(){ return { CAN_ORCH_PAY: CAN_ORCH_PAY }; }, setCaps: function(on){ CAN_ORCH_PAY = !!on; } },
                orchPayKeys: _OB_PAY_KEYS, orchPayCan: function(){ return CAN_ORCH_PAY; },
                _ls: { herdToDb: herdToDb, herdFromDb: herdFromDb, moveToDb: moveToDb, moveFromDb: moveFromDb },
                _util: { selectAll: selectAll, SELECT_ALL_MAX_ROWS: SELECT_ALL_MAX_ROWS },
                /* -399 (8A): harness access to the Spreadsheet's whitelists, probes and keyed prune */
                _grid: { fromDb: gridFromDb, toDb: gridToDb, goneIds: _srvGoneIds, capCols: CAP_COLS,
                         caps: function(){ return { CAN_BUDGET_CELLS: CAN_BUDGET_CELLS, CAN_BUDGET_SCEN: CAN_BUDGET_SCEN, CAN_BUDGET_YP: CAN_BUDGET_YP, CAN_BUDGET_FC: CAN_BUDGET_FC }; },
                         mem: function(t){ var x = _SRV[t]; return x ? Object.keys(x.rows).length : null; }, probeCol: _probeCol } };

})(window);
