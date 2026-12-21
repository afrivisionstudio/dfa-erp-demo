/* =====================================================================
 * DFA ERP — db.js
 * Base de données locale relationnelle — Complexe Sportif D'Batdis
 * Keur Massar Nord · Zone de recasement · WhatsApp 221 77 902 78 78
 * ---------------------------------------------------------------------
 * Tables : settings · bookings · transactions · expenses · audit_logs
 * Stockage : localStorage (clé "dfa_erp_db_v1"), aucun backend requis.
 * API publique : window.DFA_DB
 * ===================================================================== */
(function (global) {
  'use strict';

  var STORAGE_KEY = 'dfa_erp_db_v1';
  var VERSION = 1;

  /* ================================================================== *
   * 1. Utilitaires purs
   * ================================================================== */
  function pad(n, len) {
    var size = len || 2;
    return String(n).padStart(size, '0');
  }
  function toISODate(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }
  function fromISODate(iso) {
    var p = String(iso).split('-').map(Number);
    return new Date(p[0], (p[1] || 1) - 1, p[2] || 1);
  }
  function addDays(iso, days) {
    var d = fromISODate(iso);
    d.setDate(d.getDate() + days);
    return toISODate(d);
  }
  function todayISO() { return toISODate(new Date()); }
  function nowISO() { return new Date().toISOString(); }
  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function inRange(n, min, max) { return typeof n === 'number' && isFinite(n) && n >= min && n <= max; }

  /** Empreinte locale d'un PIN (FNV-1a salé, double passe). Dissuasif, pas cryptographique. */
  function hashPin(pin) {
    var salted = 'dfa::batdis::' + String(pin) + '::local';
    var h1 = 0x811c9dc5, h2 = 0x01000193;
    for (var i = 0; i < salted.length; i++) {
      var c = salted.charCodeAt(i);
      h1 ^= c; h1 = Math.imul(h1, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) ^ (h2 >>> 13);
    }
    return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  }

  function formatMoney(value, withCurrency) {
    var n = Math.round(Number(value) || 0);
    var sign = n < 0 ? '-' : '';
    var s = String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return sign + s + (withCurrency === false ? '' : ' FCFA');
  }

  /* ------------------------------------------------------------------ *
   * 1 bis. Horaires, tickets & téléphones (helpers Étape 2)
   * ------------------------------------------------------------------ */
  var TICKET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var TICKET_PREFIX = 'DFA-';

  function clockToMin(t) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(String(t == null ? '' : t).trim());
    if (!m) return null;
    var h = parseInt(m[1], 10), mn = parseInt(m[2], 10);
    if (h < 0 || h > 23 || mn < 0 || mn > 59) return null;
    return h * 60 + mn;
  }
  /* « 00:00 » en heure de fin vaut minuit, fin de journée (1440). */
  function endMin(t) {
    var m = clockToMin(t);
    return m === 0 ? 1440 : m;
  }
  function formatSlotTime(t) {
    var m = clockToMin(t);
    if (m == null) return String(t == null ? '' : t);
    var h = Math.floor(m / 60), mn = m % 60;
    return pad(h) + 'h' + (mn ? pad(mn) : '');
  }
  function formatSlot(start, end) {
    return formatSlotTime(start) + '–' + formatSlotTime(end);
  }
  function randomTicketCode() {
    var code = TICKET_PREFIX;
    for (var i = 0; i < 4; i++) {
      code += TICKET_ALPHABET.charAt(Math.floor(Math.random() * TICKET_ALPHABET.length));
    }
    return code;
  }
  function generateTicketCode() {
    var code = randomTicketCode();
    var guard = 0;
    while (data && data.bookings && data.bookings.some(function (b) {
      return String(b.ticket_code || '').toUpperCase() === code || String(b.reference || '').toUpperCase() === code;
    }) && guard < 500) {
      code = randomTicketCode();
      guard += 1;
    }
    return code;
  }
  /* Migration douce : attribue un code DFA-XXXX aux réservations qui n'en ont pas. */
  function ensureTicketCodes() {
    if (!data || !Array.isArray(data.bookings)) return 0;
    var changed = 0;
    data.bookings.forEach(function (b) {
      if (!b.ticket_code) {
        b.ticket_code = generateTicketCode();
        if (b.declared_advance == null) b.declared_advance = Number(b.advance_due) || 0;
        changed += 1;
      }
    });
    if (changed > 0) persist();
    return changed;
  }
  /* Numéro mobile sénégalais : 70, 75, 76, 77, 78 + 7 chiffres (formats +221, 00221, 221, espaces acceptés). */
  function normalizePhone(input) {
    var raw = String(input == null ? '' : input).trim();
    if (!raw) return null;
    var digits = raw.replace(/\D/g, '');
    if (digits.indexOf('00') === 0) digits = digits.slice(2);
    if (digits.indexOf('221') === 0 && digits.length === 12) digits = digits.slice(3);
    if (!/^7[05678]\d{7}$/.test(digits)) return null;
    return {
      ok: true,
      digits: digits,
      local: digits,
      display: digits.slice(0, 2) + ' ' + digits.slice(2, 5) + ' ' + digits.slice(5, 7) + ' ' + digits.slice(7),
      e164: '+221' + digits
    };
  }

  /* ================================================================== *
   * 2. Schéma relationnel (documentation exécutable)
   * ================================================================== */
  var SCHEMA = {
    settings: {
      pk: 'key',
      columns: ['key', 'value', 'group', 'updated_at'],
      description: 'Paramètres clé/valeur : venue, pricing, security.'
    },
    bookings: {
      pk: 'id',
      columns: [
        'id', 'reference', 'ticket_code', 'client_name', 'client_phone', 'terrain',
        'date', 'period', 'start_time', 'end_time',
        'amount', 'advance_due', 'declared_advance', 'amount_paid', 'status', 'payment_method',
        'advance_mode', 'advance_ref', 'source',
        'arrived_at', 'match_started_at', 'cancel_reason', 'cancelled_at', 'cancelled_by',
        'notes', 'created_by', 'created_at', 'updated_at'
      ],
      refs: {},
      description: 'Réservations de créneaux (statuts : en_attente, confirme, paye_total, annule).'
    },
    transactions: {
      pk: 'id',
      columns: [
        'id', 'booking_id', 'type', 'category', 'label', 'amount',
        'method', 'date', 'reference', 'note', 'created_by', 'created_at'
      ],
      refs: { booking_id: 'bookings.id' },
      description: 'Encaissements (avances, acomptes, soldes, locations) et remboursements.'
    },
    expenses: {
      pk: 'id',
      columns: [
        'id', 'label', 'category', 'amount', 'date', 'method',
        'note', 'created_by', 'created_at'
      ],
      refs: {},
      description: 'Dépenses de fonctionnement du complexe.'
    },
    audit_logs: {
      pk: 'id',
      columns: ['id', 'actor', 'action', 'entity', 'entity_id', 'details', 'meta', 'created_at'],
      refs: {},
      description: 'Journal d’audit append-only des actions sensibles.'
    },
    sales: {
      pk: 'id',
      columns: [
        'id', 'label', 'category', 'quantity', 'unit_price', 'total',
        'method', 'date', 'transaction_id', 'note', 'created_by', 'created_at'
      ],
      refs: { transaction_id: 'transactions.id' },
      description: 'Ventes annexes (buvette, matériel) rattachées à la caisse du jour.'
    },
    closures: {
      pk: 'id',
      columns: [
        'id', 'date', 'advances', 'balances', 'deposits', 'others', 'sales', 'sales_count',
        'refunds', 'total', 'net', 'by_method', 'counts', 'note', 'closed_by', 'closed_at', 'created_at'
      ],
      refs: {},
      description: 'Clôtures de caisse journalières (instantanés) avec traçabilité.'
    }
  };

  var PREFIXES = { bookings: 'BK', transactions: 'TX', expenses: 'EX', audit_logs: 'LOG', sales: 'SL', closures: 'CL' };

  var LABELS = {
    bookingStatus: {
      en_attente: 'En attente', confirme: 'Confirmé', paye_total: 'Payé total', annule: 'Annulé'
    },
    period: { day: 'Journée (08h–18h)', evening: 'Soirée (18h–00h)' },
    paymentMethod: {
      espece: 'Espèces', wave: 'Wave', orange_money: 'Orange Money',
      free_money: 'Free Money', virement: 'Virement'
    },
    advanceMode: { wave: 'Wave', orange_money: 'Orange Money', espece: 'Sur place' },
    txCategory: {
      avance: 'Avance', acompte: 'Acompte', solde: 'Solde', location: 'Location', autre: 'Autre', remboursement: 'Remboursement',
      vente_annexe: 'Vente annexe'
    },
    saleCategory: {
      buvette: 'Buvette', materiel: 'Matériel', autre: 'Autre'
    },
    expenseCategory: {
      electricite: 'Électricité', gardiennage: 'Gardiennage', entretien_pelouse: 'Entretien pelouse',
      eau: 'Eau', autre: 'Autre',
      entretien: 'Entretien', fournitures: 'Fournitures', energie: 'Énergie',
      salaire: 'Salaire', loyer: 'Loyer'
    },
    actor: { client: 'Client', gerant: 'Gérant', proprietaire: 'Propriétaire', systeme: 'Système' }
  };

  /* ================================================================== *
   * 3. Paramètres par défaut (seed)
   * ================================================================== */
  function DEFAULT_SETTINGS() {
    return {
      venue: {
        brand: 'DFA',
        name: "Complexe Sportif D'Batdis",
        city: 'Keur Massar Nord',
        zone: 'Zone de recasement',
        whatsapp: '221779027878',
        whatsapp_display: '+221 77 902 78 78',
        currency: 'FCFA',
        timezone: 'Africa/Dakar',
        week_start: 1
      },
      pricing: {
        currency: 'FCFA',
        default_advance: 10000,
        slots: {
          day: { label: 'Journée', start: '08:00', end: '18:00' },
          evening: { label: 'Soirée', start: '18:00', end: '00:00' }
        },
        /* Groupes de jours : 0 = dimanche … 6 = samedi */
        day_groups: { 'lun-jeu': [1, 2, 3, 4], 'ven-sam': [5, 6], 'dim': [0] },
        group_labels: { 'lun-jeu': 'Lundi – Jeudi', 'ven-sam': 'Vendredi – Samedi', 'dim': 'Dimanche' },
        rates: {
          'lun-jeu': { day: 20000, evening: 25000 },
          'ven-sam': { day: 25000, evening: 30000 },
          'dim': { day: 20000, evening: 25000 }
        }
      },
      security: {
        pin_length: 4,
        manager_pin_hash: hashPin('1234'),
        owner_pin_hash: hashPin('9999'),
        max_attempts: 5,
        cooldown_seconds: 30,
        idle_lock_minutes: 10
      }
    };
  }

  /* ================================================================== *
   * 4. Stockage (localStorage avec repli mémoire)
   * ================================================================== */
  var storage = (function () {
    try {
      var probe = '__dfa_probe__';
      global.localStorage.setItem(probe, '1');
      global.localStorage.removeItem(probe);
      return global.localStorage;
    } catch (e) {
      var mem = {};
      return {
        __memory: true,
        getItem: function (k) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; },
        setItem: function (k, v) { mem[k] = String(v); },
        removeItem: function (k) { delete mem[k]; }
      };
    }
  })();

  /* ================================================================== *
   * 5. État en mémoire
   * ================================================================== */
  var data = null;
  var lastError = null;

  function normalize(parsed) {
    return {
      version: VERSION,
      meta: Object.assign({ seeded_at: nowISO(), updated_at: nowISO() }, parsed.meta || {}),
      settings: Array.isArray(parsed.settings) ? parsed.settings : [],
      bookings: Array.isArray(parsed.bookings) ? parsed.bookings : [],
      transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      expenses: Array.isArray(parsed.expenses) ? parsed.expenses : [],
      audit_logs: Array.isArray(parsed.audit_logs) ? parsed.audit_logs : [],
      sales: Array.isArray(parsed.sales) ? parsed.sales : [],
      closures: Array.isArray(parsed.closures) ? parsed.closures : []
    };
  }

  function persist() {
    if (!data) return false;
    data.meta.updated_at = nowISO();
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(data));
      lastError = null;
      return true;
    } catch (e) {
      lastError = e;
      console.warn('[DFA_DB] Persistance impossible :', e);
      return false;
    }
  }

  function assertTable(table) {
    if (!SCHEMA[table]) throw new Error('Table inconnue : ' + table);
  }
  function rows(table) {
    assertTable(table);
    return data[table];
  }

  /* Génère un identifiant lisible : BK-0005, TX-0012, EX-0003, LOG-0009… */
  function nextId(prefix, table) {
    var pk = SCHEMA[table].pk;
    var max = 0;
    var re = new RegExp('^' + prefix + '-(\\d+)$');
    rows(table).forEach(function (r) {
      var m = re.exec(String(r[pk] || ''));
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    return prefix + '-' + pad(max + 1, 4);
  }

  /* ================================================================== *
   * 6. Tarification
   * ================================================================== */
  function groupForDate(iso, pricingCfg) {
    var cfg = pricingCfg || getSetting('pricing');
    var dow = fromISODate(iso).getDay();
    var groups = cfg.day_groups || {};
    var keys = Object.keys(groups);
    for (var i = 0; i < keys.length; i++) {
      if ((groups[keys[i]] || []).indexOf(dow) !== -1) return keys[i];
    }
    return 'lun-jeu';
  }
  function rateFor(iso, period, pricingCfg) {
    var cfg = pricingCfg || getSetting('pricing');
    var g = groupForDate(iso, cfg);
    return Number((cfg.rates && cfg.rates[g] && cfg.rates[g][period]) || 0);
  }
  function quote(iso, period) {
    var p = period === 'evening' ? 'evening' : 'day';
    return rateFor(iso, p);
  }

  /* ================================================================== *
   * 7. Journal d'audit (insertion bas niveau, sans persistance immédiate)
   * ================================================================== */
  function auditDirect(actor, action, entity, entityId, details, meta) {
    var row = {
      id: nextId('LOG', 'audit_logs'),
      actor: actor || 'systeme',
      action: action,
      entity: entity || null,
      entity_id: entityId == null ? null : entityId,
      details: details == null ? '' : String(details),
      meta: meta == null ? null : clone(meta),
      created_at: nowISO()
    };
    data.audit_logs.push(row);
    return row;
  }

  /* ================================================================== *
   * 8. Seed initial (données de démonstration)
   * ================================================================== */
  function seed() {
    var now = nowISO();
    var today = todayISO();
    var defaults = DEFAULT_SETTINGS();
    var pricing = defaults.pricing;
    var advance = pricing.default_advance;

    data = {
      version: VERSION,
      meta: { seeded_at: now, updated_at: now },
      settings: [
        { key: 'venue', value: defaults.venue, group: 'general', updated_at: now },
        { key: 'pricing', value: pricing, group: 'tarifs', updated_at: now },
        { key: 'security', value: defaults.security, group: 'securite', updated_at: now }
      ],
      bookings: [],
      transactions: [],
      expenses: [],
      audit_logs: [],
      sales: [],
      closures: []
    };

    auditDirect('systeme', 'system.init', 'settings', null,
      'Initialisation de la base locale DFA ERP (v' + VERSION + ') et chargement du jeu de démonstration.');

    var txSeq = 0;
    function seedTx(booking, category, amount, date, actor) {
      txSeq += 1;
      var tx = {
        id: 'TX-' + pad(txSeq, 4),
        booking_id: booking.id,
        type: 'income',
        category: category,
        label: (category === 'avance' ? 'Avance' : 'Solde') + ' — ' + booking.client_name,
        amount: amount,
        method: booking.payment_method || 'espece',
        date: date,
        note: '',
        created_by: actor,
        created_at: now
      };
      data.transactions.push(tx);
      auditDirect(actor, 'transaction.create', 'transactions', tx.id,
        'Encaissement de ' + formatMoney(amount) + ' (' + category + ') pour ' + booking.id + '.',
        { booking_id: booking.id, amount: amount, method: tx.method });
      return tx;
    }

    /* 4 réservations : 2 confirmées, 1 en attente, 1 payée en totalité */
    var bookingSeeds = [
      {
        client_name: 'Asc Diop', client_phone: '77 123 45 67', terrain: 'Terrain principal',
        date: today, period: 'evening', start_time: '18:00', end_time: '20:00',
        status: 'confirme', method: 'wave', note: 'Match amical — avance versée par Wave.'
      },
      {
        client_name: 'Moussa Ndiaye', client_phone: '78 456 78 90', terrain: 'Terrain principal',
        date: addDays(today, 1), period: 'day', start_time: '16:00', end_time: '18:00',
        status: 'confirme', method: 'orange_money', note: 'Avance versée par Orange Money.'
      },
      {
        client_name: 'US Parcelles Assainies', client_phone: '76 234 56 78', terrain: 'Terrain principal',
        date: addDays(today, 2), period: 'day', start_time: '10:00', end_time: '12:00',
        status: 'en_attente', method: null, note: 'En attente du versement de l’avance.'
      },
      {
        client_name: 'Keur Massar FC', client_phone: '70 987 65 43', terrain: 'Terrain principal',
        date: addDays(today, -2), period: 'evening', start_time: '20:00', end_time: '22:00',
        status: 'paye_total', method: 'espece', note: 'Location réglée intégralement.'
      }
    ];

    bookingSeeds.forEach(function (s, i) {
      var id = 'BK-' + pad(i + 1, 4);
      var amount = rateFor(s.date, s.period, pricing);
      var paid = s.status === 'paye_total' ? amount : (s.status === 'confirme' ? advance : 0);
      var booking = {
        id: id,
        reference: 'DFA-' + s.date.slice(2).replace(/-/g, '') + '-' + pad(i + 1, 4),
        ticket_code: generateTicketCode(),
        client_name: s.client_name,
        client_phone: s.client_phone,
        terrain: s.terrain,
        date: s.date,
        period: s.period,
        start_time: s.start_time,
        end_time: s.end_time,
        amount: amount,
        advance_due: advance,
        declared_advance: advance,
        amount_paid: paid,
        status: s.status,
        payment_method: s.method,
        advance_mode: null,
        advance_ref: '',
        source: 'seed',
        notes: s.note,
        created_by: 'gerant',
        created_at: now,
        updated_at: now
      };
      data.bookings.push(booking);

      auditDirect(i === 3 ? 'gerant' : i === 1 ? 'client' : 'gerant', 'booking.create', 'bookings', id,
        'Réservation ' + id + ' créée pour ' + s.client_name + ' (' + LABELS.bookingStatus[s.status] + ').',
        { amount: amount, status: s.status });

      if (s.status === 'confirme') {
        seedTx(booking, 'avance', advance, today, 'gerant');
      } else if (s.status === 'paye_total') {
        seedTx(booking, 'avance', advance, addDays(today, -3), 'gerant');
        if (amount - advance > 0) {
          seedTx(booking, 'solde', amount - advance, addDays(today, -2), 'gerant');
        }
      }
    });

    /* 2 dépenses */
    var expenseSeeds = [
      {
        label: 'Entretien gazon synthétique & traçage des lignes', category: 'entretien',
        amount: 15000, date: addDays(today, -1), method: 'espece',
        note: 'Brossage et regarnissage du terrain principal.', created_by: 'gerant'
      },
      {
        label: 'Achat de ballons et chasubles', category: 'fournitures',
        amount: 18500, date: addDays(today, -3), method: 'wave',
        note: 'Équipement pour les locations.', created_by: 'proprietaire'
      }
    ];
    expenseSeeds.forEach(function (e, i) {
      var id = 'EX-' + pad(i + 1, 4);
      data.expenses.push({
        id: id, label: e.label, category: e.category, amount: e.amount, date: e.date,
        method: e.method, note: e.note, created_by: e.created_by, created_at: now
      });
      auditDirect(e.created_by, 'expense.create', 'expenses', id,
        'Dépense « ' + e.label + ' » de ' + formatMoney(e.amount) + ' enregistrée.',
        { amount: e.amount, category: e.category });
    });

    persist();
    return data;
  }

  /* ================================================================== *
   * 9. Paramètres (settings)
   * ================================================================== */
  function getSetting(key, fallback) {
    if (!data) init();
    var row = data.settings.find(function (r) { return r.key === key; });
    if (row) return clone(row.value);
    var def = DEFAULT_SETTINGS();
    if (Object.prototype.hasOwnProperty.call(def, key)) return clone(def[key]);
    return fallback === undefined ? null : fallback;
  }

  function setSetting(key, value, group, actor, meta, details) {
    if (!data) init();
    var now = nowISO();
    var existing = data.settings.find(function (r) { return r.key === key; });
    if (existing) {
      existing.value = clone(value);
      existing.updated_at = now;
    } else {
      data.settings.push({ key: key, value: clone(value), group: group || 'general', updated_at: now });
    }
    auditDirect(actor || 'systeme', 'settings.update', 'settings', key,
      details || ('Paramètre « ' + key + ' » mis à jour.'), meta);
    persist();
    return clone(value);
  }

  function getSettings() {
    if (!data) init();
    var out = {};
    data.settings.forEach(function (r) { out[r.key] = clone(r.value); });
    return out;
  }

  /* ================================================================== *
   * 10. Accès génériques (CRUD bas niveau)
   * ================================================================== */
  function getAll(table) {
    if (!data) init();
    return clone(rows(table));
  }
  function findById(table, id) {
    if (!data) init();
    var pk = SCHEMA[table] ? SCHEMA[table].pk : 'id';
    var found = rows(table).find(function (r) { return r[pk] === id; });
    return found ? clone(found) : null;
  }
  function insert(table, row) {
    assertTable(table);
    if (!data) init();
    if (table === 'settings') throw new Error('Utilisez setSetting() pour la table settings.');
    var pk = SCHEMA[table].pk;
    var record = clone(row || {});
    if (!record[pk]) record[pk] = nextId(PREFIXES[table] || 'ROW', table);
    if (rows(table).some(function (r) { return r[pk] === record[pk]; })) {
      throw new Error('Identifiant déjà utilisé : ' + record[pk]);
    }
    var now = nowISO();
    if (!record.created_at) record.created_at = now;
    if ((table === 'bookings' || table === 'transactions' || table === 'expenses') && !record.updated_at) {
      record.updated_at = record.created_at;
    }
    rows(table).push(record);
    persist();
    return clone(record);
  }
  function update(table, id, patch) {
    assertTable(table);
    if (!data) init();
    if (table === 'settings') throw new Error('Utilisez setSetting() pour la table settings.');
    var pk = SCHEMA[table].pk;
    var list = rows(table);
    var idx = list.findIndex(function (r) { return r[pk] === id; });
    if (idx === -1) return null;
    var current = list[idx];
    var next = Object.assign({}, current, clone(patch || {}));
    next[pk] = current[pk];
    if ('created_at' in current) next.created_at = current.created_at;
    if ('updated_at' in current) next.updated_at = nowISO();
    list[idx] = next;
    persist();
    return clone(next);
  }
  function remove(table, id) {
    assertTable(table);
    if (!data) init();
    if (table === 'settings') throw new Error('Utilisez setSetting() pour la table settings.');
    var pk = SCHEMA[table].pk;
    var list = rows(table);
    var idx = list.findIndex(function (r) { return r[pk] === id; });
    if (idx === -1) return false;
    list.splice(idx, 1);
    persist();
    return true;
  }
  function count(table) {
    if (!data) init();
    return rows(table).length;
  }

  /* ================================================================== *
   * 11. Réservations
   * ================================================================== */
  function findBooking(id) {
    return data.bookings.find(function (b) { return b.id === id; });
  }

  var bookings = {
    list: function () {
      if (!data) init();
      return clone(data.bookings.slice().sort(function (a, b) {
        return (a.date + a.start_time).localeCompare(b.date + b.start_time);
      }));
    },
    get: function (id) {
      if (!data) init();
      var b = findBooking(id);
      return b ? clone(b) : null;
    },
    byDate: function (date) {
      if (!data) init();
      return clone(data.bookings.filter(function (b) { return b.date === date; }));
    },
    create: function (input) {
      if (!data) init();
      var src = input || {};
      var actor = src.actor || 'gerant';
      var date = src.date || todayISO();
      var period = src.period;

      if (!src.client_name || !String(src.client_name).trim()) throw new Error('Le nom du client est obligatoire.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(fromISODate(date).getTime())) throw new Error('Date invalide (format attendu : AAAA-MM-JJ).');
      if (period !== 'day' && period !== 'evening') throw new Error('Période invalide (« day » ou « evening »).');

      var cfg = getSetting('pricing');
      var id = nextId('BK', 'bookings');
      var amount = src.amount != null ? Math.round(Number(src.amount)) : rateFor(date, period, cfg);
      var advanceDue = src.advance_due != null ? Math.round(Number(src.advance_due)) : Number(cfg.default_advance);
      if (!inRange(amount, 0, 100000000)) throw new Error('Montant invalide.');
      if (!inRange(advanceDue, 0, amount)) throw new Error('L’avance doit être comprise entre 0 et le montant total.');
      var slot = (cfg.slots && cfg.slots[period]) || {};
      var now = nowISO();

      var row = {
        id: id,
        reference: 'DFA-' + date.slice(2).replace(/-/g, '') + '-' + id.slice(-4),
        ticket_code: src.ticket_code || generateTicketCode(),
        client_name: String(src.client_name).trim(),
        client_phone: String(src.client_phone || '').trim(),
        terrain: String(src.terrain || 'Terrain principal').trim(),
        date: date,
        period: period,
        start_time: src.start_time || slot.start || '08:00',
        end_time: src.end_time || slot.end || '18:00',
        amount: amount,
        advance_due: advanceDue,
        declared_advance: advanceDue,
        amount_paid: 0,
        status: 'en_attente',
        payment_method: null,
        advance_mode: null,
        advance_ref: '',
        source: src.source || 'gerant',
        notes: String(src.notes || '').trim(),
        created_by: actor,
        created_at: now,
        updated_at: now
      };
      data.bookings.push(row);
      auditDirect(actor, 'booking.create', 'bookings', id,
        'Réservation ' + id + ' créée pour ' + row.client_name + ' le ' + date + ' (' + LABELS.period[period] + ').',
        { amount: amount, status: 'en_attente' });
      persist();

      var advancePaid = Math.max(0, Math.round(Number(src.advance_paid || 0)));
      if (advancePaid > 0) {
        bookings.addPayment(id, {
          amount: advancePaid,
          method: src.payment_method || 'espece',
          actor: actor,
          date: todayISO()
        });
      }
      return clone(findBooking(id));
    },
    /**
     * Étape 2 — Demande de réservation depuis l'Espace Client.
     * Revalide téléphone, horaires, créneau passé et absence de collision
     * AU MOMENT de la validation, puis crée la réservation en « en_attente ».
     */
    createPending: function (input) {
      if (!data) init();
      var src = input || {};
      var actor = src.actor || 'client';
      var name = String(src.client_name || '').trim().replace(/\s+/g, ' ');
      if (name.length < 2) throw new Error('Indiquez votre nom complet ou le nom de votre équipe.');
      if (name.length > 80) throw new Error('Le nom ne doit pas dépasser 80 caractères.');

      var phone = normalizePhone(src.client_phone);
      if (!phone) throw new Error('Numéro de téléphone sénégalais invalide (ex. 77 123 45 67).');

      var date = String(src.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(fromISODate(date).getTime()) || toISODate(fromISODate(date)) !== date) {
        throw new Error('Date invalide.');
      }

      var startTime = String(src.start_time || '');
      var endTime = String(src.end_time || '');
      var startMin = clockToMin(startTime);
      var finishMin = endMin(endTime);
      if (startMin == null || finishMin == null || finishMin <= startMin) throw new Error('Créneau invalide.');

      var cfg = getSetting('pricing') || {};
      var hours = slotHours();
      var openMin = hours.length ? hours[0].hour * 60 : 8 * 60;
      var closeMin = hours.length ? (hours[hours.length - 1].hour + 1) * 60 : 24 * 60;
      if (startMin < openMin || finishMin > closeMin) {
        throw new Error('Créneau en dehors des heures d’ouverture (' +
          formatSlotTime(pad(Math.floor(openMin / 60) % 24) + ':00') + '–' +
          formatSlotTime(pad(Math.floor(closeMin / 60) % 24) + ':00') + ').');
      }

      var dayEndMin = (cfg.slots && cfg.slots.day && endMin(cfg.slots.day.end)) || 18 * 60;
      var period = startMin < dayEndMin ? 'day' : 'evening';
      var terrain = String(src.terrain || 'Terrain principal').trim() || 'Terrain principal';

      if (isSlotPast(date, startTime)) {
        throw new Error('Ce créneau est déjà passé. Choisissez un autre horaire.');
      }

      /* Anti-collision / anti-doublon : vérifié une seconde fois juste avant l'écriture */
      var conflict = findConflict(date, startTime, endTime, { terrain: terrain });
      if (conflict) {
        var taken = new Error('Ce créneau vient d’être réservé (' + (conflict.ticket_code || conflict.reference || conflict.id) + '). Choisissez un autre horaire.');
        taken.code = 'SLOT_TAKEN';
        taken.conflict = clone(conflict);
        throw taken;
      }

      var mode = (src.advance_mode === undefined || src.advance_mode === null || src.advance_mode === '') ? 'espece' : src.advance_mode;
      if (!LABELS.advanceMode[mode]) throw new Error('Mode d’avance invalide (Wave, Orange Money ou Sur place).');
      var ref = String(src.advance_ref || '').trim();
      if (mode !== 'espece') {
        if (ref.length < 4) throw new Error('Indiquez la référence de votre transaction ' + LABELS.advanceMode[mode] + ' (4 caractères minimum).');
        if (!/^[A-Za-z0-9._\-\/]{4,40}$/.test(ref)) throw new Error('La référence de transaction ne doit contenir que lettres, chiffres, points ou tirets (4 à 40 caractères).');
      } else if (ref && !/^[A-Za-z0-9._\-\/ ]{2,60}$/.test(ref)) {
        throw new Error('La référence saisie est invalide (2 à 60 caractères).');
      }

      var amount = rateFor(date, period, cfg);
      if (!inRange(amount, 1, 100000000)) throw new Error('Tarif introuvable pour cette date.');
      var advanceDue = Number(cfg.default_advance);
      if (!inRange(advanceDue, 0, 100000000)) advanceDue = 10000;
      if (advanceDue > amount) advanceDue = amount;

      var id = nextId('BK', 'bookings');
      var stamp = nowISO();
      var row = {
        id: id,
        reference: 'DFA-' + date.slice(2).replace(/-/g, '') + '-' + id.slice(-4),
        ticket_code: generateTicketCode(),
        client_name: name,
        client_phone: phone.display,
        terrain: terrain,
        date: date,
        period: period,
        start_time: startTime,
        end_time: endTime,
        amount: amount,
        advance_due: advanceDue,
        declared_advance: advanceDue,
        amount_paid: 0,
        status: 'en_attente',
        payment_method: null,
        advance_mode: mode,
        advance_ref: ref,
        source: 'client',
        notes: String(src.notes || '').trim().slice(0, 300),
        created_by: actor,
        created_at: stamp,
        updated_at: stamp
      };
      data.bookings.push(row);

      auditDirect(actor, 'booking.create', 'bookings', id,
        'Demande en ligne ' + row.ticket_code + ' créée pour ' + name + ' le ' + date + ' (' + formatSlot(startTime, endTime) + ') — statut En attente d’avance.',
        { ticket_code: row.ticket_code, source: 'client', status: 'en_attente', date: date, start_time: startTime, end_time: endTime, amount: amount });
      auditDirect(actor, 'payment.declared', 'bookings', id,
        'Avance déclarée de ' + formatMoney(advanceDue) + ' via ' + LABELS.advanceMode[mode] + (ref ? ' (réf. ' + ref + ')' : '') + ' pour ' + row.ticket_code + ' — en attente de validation par le gérant.',
        { booking_id: id, ticket_code: row.ticket_code, amount: advanceDue, advance_mode: mode, advance_ref: ref || null });
      persist();
      return clone(row);
    },
    update: function (id, patch, actor) {
      if (!data) init();
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status === 'annule') throw new Error('Impossible de modifier une réservation annulée.');
      var p = patch || {};
      var allowed = ['client_name', 'client_phone', 'terrain', 'date', 'period', 'start_time', 'end_time', 'notes', 'advance_due'];
      var next = {};
      allowed.forEach(function (key) {
        if (p[key] !== undefined) next[key] = typeof p[key] === 'string' ? p[key].trim() : p[key];
      });
      var changedKeys = Object.keys(next);
      if (changedKeys.length === 0) return clone(b);

      /* Validation complète AVANT toute mutation en mémoire */
      var date = next.date !== undefined ? next.date : b.date;
      var period = next.period !== undefined ? next.period : b.period;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || isNaN(fromISODate(date).getTime())) throw new Error('Date invalide (format attendu : AAAA-MM-JJ).');
      if (period !== 'day' && period !== 'evening') throw new Error('Période invalide (« day » ou « evening »).');
      if (next.client_name !== undefined && !next.client_name) throw new Error('Le nom du client est obligatoire.');

      var cfg = getSetting('pricing');
      var slotChanged = next.date !== undefined || next.period !== undefined;
      var amount = b.amount;
      var advanceDue = next.advance_due !== undefined ? Math.round(Number(next.advance_due)) : b.advance_due;
      if (b.amount_paid === 0) {
        if (slotChanged) amount = rateFor(date, period, cfg);
        if (next.advance_due === undefined && slotChanged) advanceDue = Math.min(Number(cfg.default_advance), amount);
      }
      if (!inRange(amount, 0, 100000000)) throw new Error('Montant invalide.');
      if (!inRange(advanceDue, 0, amount)) throw new Error('L’avance doit être comprise entre 0 et le montant total.');

      Object.keys(next).forEach(function (key) { b[key] = next[key]; });
      b.amount = amount;
      b.advance_due = advanceDue;
      b.updated_at = nowISO();
      auditDirect(actor || 'gerant', 'booking.update', 'bookings', id,
        'Réservation ' + id + ' modifiée (' + changedKeys.join(', ') + ').');
      persist();
      return clone(b);
    },
    setStatus: function (id, status, actor) {
      if (!data) init();
      if (!LABELS.bookingStatus[status]) throw new Error('Statut inconnu : ' + status);
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      var previous = b.status;
      b.status = status;
      b.updated_at = nowISO();
      auditDirect(actor || 'gerant', 'booking.status', 'bookings', id,
        'Statut de ' + id + ' : ' + LABELS.bookingStatus[previous] + ' → ' + LABELS.bookingStatus[status] + '.',
        { from: previous, to: status });
      persist();
      return clone(b);
    },
    /** Encaisse un paiement (avance, acompte ou solde) et met à jour la réservation. */
    addPayment: function (id, payment) {
      if (!data) init();
      var p = payment || {};
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status === 'annule') throw new Error('Impossible d’encaisser un paiement sur une réservation annulée.');
      var amount = Math.round(Number(p.amount));
      if (!inRange(amount, 1, 100000000)) throw new Error('Le montant du paiement doit être supérieur à 0.');
      var remaining = Math.max(0, b.amount - b.amount_paid);
      if (remaining <= 0) throw new Error('Cette réservation est déjà intégralement réglée.');
      if (amount > remaining) throw new Error('Le paiement dépasse le solde restant (' + formatMoney(remaining) + ').');

      var actor = p.actor || 'gerant';
      var method = LABELS.paymentMethod[p.method] ? p.method : 'espece';
      var autoCategory = b.amount_paid === 0 ? 'avance' : (amount >= remaining ? 'solde' : 'acompte');
      var override = p.category && ['avance', 'acompte', 'solde', 'location', 'autre'].indexOf(p.category) !== -1 ? p.category : null;
      var category = override || autoCategory;
      var prefix = category === 'avance' ? 'Avance' : category === 'solde' ? 'Solde' :
        category === 'acompte' ? 'Acompte' : (LABELS.txCategory[category] || 'Paiement');
      var reference = String(p.reference || '').trim();
      var tx = insertTransaction({
        booking_id: id,
        category: category,
        label: prefix + ' — ' + b.client_name,
        amount: amount,
        method: method,
        date: p.date || todayISO(),
        reference: reference,
        note: p.note,
        actor: actor
      });
      b.amount_paid += amount;
      b.payment_method = method;
      b.status = b.amount_paid >= b.amount ? 'paye_total' : 'confirme';
      b.updated_at = nowISO();
      auditDirect(actor, 'payment.record', 'bookings', id,
        'Paiement de ' + formatMoney(amount) + ' (' + LABELS.paymentMethod[method] + ' • ' + category + ') enregistré pour ' + id + '.',
        { transaction_id: tx.id, amount: amount, method: method, category: category, reference: reference || null, status: b.status });
      persist();
      return clone(b);
    },
    /** Liste des réservations en attente d'avance, triées par créneau. */
    pending: function () {
      if (!data) init();
      return clone(data.bookings.filter(function (b) { return b.status === 'en_attente'; }).sort(function (a, b) {
        return String(a.date + a.start_time).localeCompare(String(b.date + b.start_time)) ||
          String(a.id).localeCompare(String(b.id));
      }));
    },
    /** Étape 3 — Valide l'avance déclarée d'une demande client : encaisse + confirme. */
    validateAdvance: function (id, options) {
      if (!data) init();
      var opt = options || {};
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status !== 'en_attente') {
        throw new Error('Cette réservation n’est pas en attente d’avance (' + (LABELS.bookingStatus[b.status] || b.status) + ').');
      }
      var code = b.ticket_code || b.reference || id;
      var remaining = Math.max(0, (Number(b.amount) || 0) - (Number(b.amount_paid) || 0));
      if (remaining <= 0) throw new Error('Aucun montant restant à encaisser sur ' + code + '.');
      var due = Number(b.declared_advance);
      if (!isFinite(due) || due <= 0) due = Number(b.advance_due);
      if (!isFinite(due) || due <= 0) due = Number((getSetting('pricing') || {}).default_advance) || 10000;
      due = Math.min(Math.round(due), remaining);
      if (due <= 0) throw new Error('Montant d’avance invalide pour ' + code + '.');
      var mode = b.advance_mode;
      var method = opt.method || (mode === 'wave' ? 'wave' : mode === 'orange_money' ? 'orange_money' : 'espece');
      if (!LABELS.paymentMethod[method]) method = 'espece';
      var actor = opt.actor || 'gerant';
      bookings.addPayment(id, {
        amount: due,
        method: method,
        actor: actor,
        date: opt.date || todayISO(),
        category: 'avance',
        reference: b.advance_ref || '',
        note: 'Validation de l’avance ' + code + (b.advance_ref ? ' (réf. ' + b.advance_ref + ')' : '') + '.'
      });
      var updated = findBooking(id);
      auditDirect(actor, 'advance.validate', 'bookings', id,
        'Avance de ' + formatMoney(due) + ' validée pour ' + code + ' (' + LABELS.paymentMethod[method] +
        (b.advance_ref ? ', réf. ' + b.advance_ref : '') + ') — ' + LABELS.bookingStatus[updated.status] + '.',
        { ticket_code: code, amount: due, method: method, advance_mode: mode || 'espece', advance_ref: b.advance_ref || '', status: updated.status });
      persist();
      return clone(updated);
    },
    /** Rejette une demande en attente : libère le créneau (statut annulé) avec motif obligatoire. */
    rejectAdvance: function (id, options) {
      if (!data) init();
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status !== 'en_attente') throw new Error('Seule une réservation en attente d’avance peut être rejetée.');
      var opt = Object.assign({}, options || {}, { action: 'advance.reject' });
      return bookings.cancel(id, opt);
    },
    /** Annule une réservation avec motif obligatoire et libère le créneau. */
    cancel: function (id, options) {
      if (!data) init();
      var opt = options || {};
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status === 'annule') throw new Error('Cette réservation est déjà annulée.');
      var reason = String(opt.reason || '').trim().replace(/\s+/g, ' ');
      if (reason.length < 3) throw new Error('Indiquez le motif d’annulation (3 caractères minimum).');
      if (reason.length > 240) throw new Error('Le motif ne doit pas dépasser 240 caractères.');
      var actor = opt.actor || 'gerant';
      var action = opt.action || 'booking.cancel';
      var code = b.ticket_code || b.reference || id;
      var prev = b.status;
      var paid = Math.max(0, Number(b.amount_paid) || 0);
      b.status = 'annule';
      b.cancel_reason = reason;
      b.cancelled_at = nowISO();
      b.cancelled_by = actor;
      b.updated_at = b.cancelled_at;
      auditDirect(actor, action, 'bookings', id,
        (action === 'advance.reject' ? 'Avance rejetée — créneau libéré' : 'Réservation annulée') + ' : ' + code +
        ' (' + (LABELS.bookingStatus[prev] || prev) + ' → Annulé). Motif : ' + reason +
        (paid > 0 ? ' — ' + formatMoney(paid) + ' déjà réglés, remboursement à traiter.' : ''),
        { ticket_code: code, from: prev, reason: reason, released_slot: true, date: b.date, start_time: b.start_time, end_time: b.end_time, amount_paid: paid });
      persist();
      return clone(b);
    },
    /** Étape 3 — Pointage terrain : arrivée du client + match lancé. */
    markArrival: function (id, options) {
      if (!data) init();
      var opt = options || {};
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status === 'annule') throw new Error('Impossible de pointer une réservation annulée.');
      if (b.status === 'en_attente') throw new Error('Validez d’abord l’avance avant de lancer le match.');
      if (b.arrived_at && b.match_started_at) throw new Error('Arrivée et match déjà enregistrés pour ' + (b.ticket_code || b.reference || id) + '.');
      var actor = opt.actor || 'gerant';
      var stamp = opt.at || nowISO();
      if (!b.arrived_at) b.arrived_at = stamp;
      b.match_started_at = stamp;
      b.updated_at = stamp;
      auditDirect(actor, 'booking.arrival', 'bookings', id,
        'Arrivée enregistrée et match lancé pour ' + (b.ticket_code || b.reference || id) + ' (' + b.client_name + ' · ' + formatSlot(b.start_time, b.end_time) + ').',
        { ticket_code: b.ticket_code || '', date: b.date, start_time: b.start_time, end_time: b.end_time, remaining: Math.max(0, (Number(b.amount) || 0) - (Number(b.amount_paid) || 0)) });
      persist();
      return clone(b);
    },
    /** Étape 3 — Encaissement du solde (ou acompte) avec mode et référence optionnelle. */
    collectBalance: function (id, options) {
      if (!data) init();
      var opt = options || {};
      var b = findBooking(id);
      if (!b) throw new Error('Réservation introuvable : ' + id);
      if (b.status === 'annule') throw new Error('Impossible d’encaisser sur une réservation annulée.');
      if (b.status === 'en_attente') throw new Error('Validez d’abord l’avance avant d’encaisser le solde.');
      var remaining = Math.max(0, (Number(b.amount) || 0) - (Number(b.amount_paid) || 0));
      if (remaining <= 0) throw new Error('Cette réservation est déjà entièrement réglée.');
      var amount = (opt.amount == null || opt.amount === '') ? remaining : Math.round(Number(opt.amount));
      if (!inRange(amount, 1, remaining)) throw new Error('Le montant doit être compris entre 1 et ' + formatMoney(remaining) + '.');
      var method = opt.method || 'espece';
      if (!LABELS.paymentMethod[method]) throw new Error('Mode de paiement invalide.');
      var reference = String(opt.reference || '').trim();
      if (reference && !/^[A-Za-z0-9._\-\/ ]{2,60}$/.test(reference)) throw new Error('La référence de transaction est invalide (2 à 60 caractères).');
      var actor = opt.actor || 'gerant';
      var beforePaid = Number(b.amount_paid) || 0;
      var category = amount >= remaining ? 'solde' : 'acompte';
      bookings.addPayment(id, {
        amount: amount,
        method: method,
        actor: actor,
        date: opt.date || todayISO(),
        category: category,
        reference: reference,
        note: 'Encaissement du solde' + (reference ? ' (réf. ' + reference + ')' : '') + '.'
      });
      var updated = findBooking(id);
      var txs = data.transactions.filter(function (t) { return t.booking_id === id; });
      var tx = txs[txs.length - 1];
      var nowRemaining = Math.max(0, (Number(updated.amount) || 0) - (Number(updated.amount_paid) || 0));
      auditDirect(actor, 'balance.collect', 'bookings', id,
        'Encaissement de ' + formatMoney(amount) + ' (' + LABELS.paymentMethod[method] +
        (reference ? ', réf. ' + reference : '') + ', ' + category + ') pour ' + (updated.ticket_code || updated.reference || id) +
        ' — solde restant : ' + formatMoney(nowRemaining) + '.',
        { ticket_code: updated.ticket_code || '', amount: amount, method: method, reference: reference || null, category: category, transaction_id: tx ? tx.id : null, remaining: nowRemaining, status: updated.status, before_paid: beforePaid });
      persist();
      return clone(updated);
    },
    /** Étape 3 — Réservation directe comptoir : anti-collision, tarif auto, avance optionnelle ou paiement complet. */
    createDirect: function (input) {
      if (!data) init();
      var src = input || {};
      var actor = src.actor || 'gerant';
      var name = String(src.client_name || '').trim().replace(/\s+/g, ' ');
      if (name.length < 2) throw new Error('Indiquez le nom du client ou de l’équipe.');
      if (name.length > 80) throw new Error('Le nom ne doit pas dépasser 80 caractères.');
      var phone = normalizePhone(src.client_phone);
      if (!phone) throw new Error('Numéro de téléphone sénégalais invalide (ex. 77 123 45 67).');
      var date = String(src.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(fromISODate(date).getTime()) || toISODate(fromISODate(date)) !== date) {
        throw new Error('Date invalide.');
      }
      var startTime = String(src.start_time || '');
      var endTime = String(src.end_time || '');
      var startMin = clockToMin(startTime);
      var finishMin = endMin(endTime);
      if (startMin == null || finishMin == null || finishMin <= startMin) throw new Error('Créneau invalide.');
      var hours = slotHours();
      var openMin = hours.length ? hours[0].hour * 60 : 8 * 60;
      var closeMin = hours.length ? (hours[hours.length - 1].hour + 1) * 60 : 24 * 60;
      if (startMin < openMin || finishMin > closeMin) throw new Error('Créneau en dehors des heures d’ouverture.');
      var cfg = getSetting('pricing') || {};
      var dayEndMin = (cfg.slots && cfg.slots.day && endMin(cfg.slots.day.end)) || 18 * 60;
      var period = startMin < dayEndMin ? 'day' : 'evening';
      var terrain = String(src.terrain || 'Terrain principal').trim() || 'Terrain principal';
      if (isSlotPast(date, startTime)) throw new Error('Ce créneau est déjà passé. Choisissez un autre horaire.');
      var conflict = findConflict(date, startTime, endTime, { terrain: terrain });
      if (conflict) {
        var taken = new Error('Ce créneau est déjà réservé (' + (conflict.ticket_code || conflict.reference || conflict.id) + '). Choisissez un autre créneau libre.');
        taken.code = 'SLOT_TAKEN';
        taken.conflict = clone(conflict);
        throw taken;
      }
      var amount = rateFor(date, period, cfg);
      if (!inRange(amount, 1, 100000000)) throw new Error('Tarif introuvable pour cette date.');
      var advanceDue = Number(cfg.default_advance);
      if (!inRange(advanceDue, 0, 100000000)) advanceDue = 10000;
      if (advanceDue > amount) advanceDue = amount;
      var option = src.payment_option === 'none' || src.payment_option === 'advance' || src.payment_option === 'full' ? src.payment_option : 'advance';
      var method = src.payment_method || src.method || 'espece';
      if (!LABELS.paymentMethod[method]) throw new Error('Mode de paiement invalide.');
      var ref = String(src.reference || '').trim();
      if (ref && !/^[A-Za-z0-9._\-\/ ]{2,60}$/.test(ref)) throw new Error('La référence de paiement est invalide (2 à 60 caractères).');
      var paid = option === 'full' ? amount : option === 'advance' ? Math.min(advanceDue, amount) : 0;
      var id = nextId('BK', 'bookings');
      var stamp = nowISO();
      var modeMap = { wave: 'wave', orange_money: 'orange_money', espece: 'espece' };
      var row = {
        id: id,
        reference: 'DFA-' + date.slice(2).replace(/-/g, '') + '-' + id.slice(-4),
        ticket_code: generateTicketCode(),
        client_name: name,
        client_phone: phone.display,
        terrain: terrain,
        date: date,
        period: period,
        start_time: startTime,
        end_time: endTime,
        amount: amount,
        advance_due: advanceDue,
        declared_advance: option === 'advance' ? paid : advanceDue,
        amount_paid: 0,
        status: paid === 0 ? 'confirme' : 'en_attente',
        payment_method: null,
        advance_mode: paid > 0 ? (modeMap[method] || null) : null,
        advance_ref: paid > 0 ? ref : '',
        source: 'comptoir',
        notes: String(src.notes || '').trim().slice(0, 300),
        created_by: actor,
        created_at: stamp,
        updated_at: stamp
      };
      data.bookings.push(row);
      auditDirect(actor, 'booking.create', 'bookings', id,
        'Réservation directe (comptoir) ' + row.ticket_code + ' créée pour ' + name + ' le ' + date + ' (' + formatSlot(startTime, endTime) + ', ' + formatMoney(amount) + ')' +
        (paid === 0 ? ' — sans avance, confirmée au comptoir.' : ' — ' + (option === 'full' ? 'paiement intégral' : 'avance') + ' à encaisser.'),
        { ticket_code: row.ticket_code, source: 'comptoir', date: date, start_time: startTime, end_time: endTime, amount: amount, payment_option: option, paid: paid, method: method });
      persist();
      if (paid > 0) {
        bookings.addPayment(id, {
          amount: paid,
          method: method,
          actor: actor,
          date: src.payment_date || todayISO(),
          reference: ref,
          category: option === 'full' ? 'solde' : 'avance',
          note: (option === 'full' ? 'Paiement intégral' : 'Avance') + ' à la réservation (comptoir)' + (ref ? ' — réf. ' + ref : '') + '.'
        });
      }
      return clone(findBooking(id));
    }
  };

  /* ================================================================== *
   * 12. Transactions
   * ================================================================== */
  function insertTransaction(input) {
    var src = input || {};
    var amount = Math.round(Number(src.amount));
    if (!inRange(amount, 1, 100000000)) throw new Error('Montant de transaction invalide.');
    var type = src.type === 'refund' ? 'refund' : 'income';
    var tx = {
      id: nextId('TX', 'transactions'),
      booking_id: src.booking_id || null,
      type: type,
      category: src.category || (type === 'refund' ? 'remboursement' : (src.booking_id ? 'avance' : 'location')),
      label: String(src.label || (type === 'refund' ? 'Remboursement' : 'Encaissement')).trim(),
      amount: amount,
      method: LABELS.paymentMethod[src.method] ? src.method : 'espece',
      date: src.date || todayISO(),
      reference: String(src.reference || '').trim(),
      note: String(src.note || '').trim(),
      created_by: src.actor || src.created_by || 'gerant',
      created_at: nowISO()
    };
    data.transactions.push(tx);
    return tx;
  }

  var transactions = {
    list: function () {
      if (!data) init();
      return clone(data.transactions.slice().sort(function (a, b) {
        return (b.date + b.id).localeCompare(a.date + a.id);
      }));
    },
    get: function (id) {
      if (!data) init();
      var t = data.transactions.find(function (x) { return x.id === id; });
      return t ? clone(t) : null;
    },
    byBooking: function (bookingId) {
      if (!data) init();
      return clone(data.transactions.filter(function (t) { return t.booking_id === bookingId; }));
    },
    create: function (input) {
      if (!data) init();
      var src = input || {};
      var tx = insertTransaction(src);
      var actor = src.actor || src.created_by || 'gerant';
      auditDirect(actor, 'transaction.create', 'transactions', tx.id,
        (tx.type === 'refund' ? 'Remboursement' : 'Encaissement') + ' de ' + formatMoney(tx.amount) + ' (' + LABELS.paymentMethod[tx.method] + ')' +
        (tx.booking_id ? ' pour ' + tx.booking_id : '') + '.',
        { booking_id: tx.booking_id, amount: tx.amount, method: tx.method, category: tx.category });
      persist();
      return clone(tx);
    }
  };

  /* ================================================================== *
   * 13. Dépenses
   * ================================================================== */
  var expenses = {
    list: function () {
      if (!data) init();
      return clone(data.expenses.slice().sort(function (a, b) {
        return (b.date + b.id).localeCompare(a.date + a.id);
      }));
    },
    get: function (id) {
      if (!data) init();
      var e = data.expenses.find(function (x) { return x.id === id; });
      return e ? clone(e) : null;
    },
    create: function (input) {
      if (!data) init();
      var src = input || {};
      if (!src.label || !String(src.label).trim()) throw new Error('Le libellé de la dépense est obligatoire.');
      var amount = Math.round(Number(src.amount));
      if (!inRange(amount, 1, 100000000)) throw new Error('Le montant de la dépense doit être supérieur à 0.');
      var actor = src.actor || src.created_by || 'gerant';
      var row = {
        id: nextId('EX', 'expenses'),
        label: String(src.label).trim(),
        category: LABELS.expenseCategory[src.category] ? src.category : 'autre',
        amount: amount,
        date: src.date || todayISO(),
        method: LABELS.paymentMethod[src.method] ? src.method : 'espece',
        note: String(src.note || '').trim(),
        created_by: actor,
        created_at: nowISO()
      };
      data.expenses.push(row);
      auditDirect(actor, 'expense.create', 'expenses', row.id,
        'Dépense « ' + row.label + ' » de ' + formatMoney(amount) + ' enregistrée.',
        { amount: amount, category: row.category, method: row.method });
      persist();
      return clone(row);
    },
    remove: function (id, actor) {
      if (!data) init();
      var e = data.expenses.find(function (x) { return x.id === id; });
      if (!e) return false;
      data.expenses = data.expenses.filter(function (x) { return x.id !== id; });
      auditDirect(actor || 'gerant', 'expense.delete', 'expenses', id,
        'Dépense « ' + e.label + ' » de ' + formatMoney(e.amount) + ' supprimée.', { amount: e.amount });
      persist();
      return true;
    }
  };

  /* ================================================================== *
   * 12 bis. Ventes annexes & caisse du jour (Étape 3 — Espace Gérant)
   * ================================================================== */
  var sales = {
    list: function () {
      if (!data) init();
      return clone(data.sales.slice().sort(function (a, b) {
        return String(b.created_at || '').localeCompare(String(a.created_at || '')) ||
          String(b.id).localeCompare(String(a.id));
      }));
    },
    get: function (id) {
      if (!data) init();
      var s = data.sales.find(function (x) { return x.id === id; });
      return s ? clone(s) : null;
    },
    byDate: function (date) {
      if (!data) init();
      var day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayISO();
      return clone(data.sales.filter(function (s) { return s.date === day; }).sort(function (a, b) {
        return String(b.created_at || '').localeCompare(String(a.created_at || '')) ||
          String(b.id).localeCompare(String(a.id));
      }));
    },
    create: function (input) {
      if (!data) init();
      var src = input || {};
      var label = String(src.label || '').trim().replace(/\s+/g, ' ');
      if (label.length < 1) throw new Error('Indiquez le produit ou la prestation vendue.');
      if (label.length > 60) throw new Error('Le libellé ne doit pas dépasser 60 caractères.');
      var category = LABELS.saleCategory[src.category] ? src.category : 'autre';
      var qty = Math.round(Number(src.quantity));
      if (!inRange(qty, 1, 999)) throw new Error('La quantité doit être comprise entre 1 et 999.');
      var unit = Math.round(Number(src.unit_price));
      if (!inRange(unit, 1, 10000000)) throw new Error('Le prix unitaire doit être supérieur à 0.');
      var total = qty * unit;
      if (!inRange(total, 1, 100000000)) throw new Error('Montant de vente invalide.');
      var method = src.method || src.payment_method || 'espece';
      if (!LABELS.paymentMethod[method]) throw new Error('Mode de paiement invalide.');
      var actor = src.actor || 'gerant';
      var date = /^\d{4}-\d{2}-\d{2}$/.test(String(src.date || '')) ? src.date : todayISO();
      var note = String(src.note || '').trim().slice(0, 200);
      var tx = transactions.create({
        booking_id: null,
        type: 'income',
        category: 'vente_annexe',
        label: 'Vente annexe — ' + label + ' ×' + qty,
        amount: total,
        method: method,
        date: date,
        reference: '',
        note: 'Vente annexe (' + LABELS.saleCategory[category] + ')' + (note ? ' — ' + note : ''),
        actor: actor
      });
      var row = {
        id: nextId('SL', 'sales'),
        label: label,
        category: category,
        quantity: qty,
        unit_price: unit,
        total: total,
        method: method,
        date: date,
        transaction_id: tx.id,
        note: note,
        created_by: actor,
        created_at: nowISO()
      };
      data.sales.push(row);
      auditDirect(actor, 'sale.create', 'sales', row.id,
        'Vente annexe « ' + label + ' » ×' + qty + ' = ' + formatMoney(total) + ' (' + LABELS.paymentMethod[method] + ', transaction ' + tx.id + ').',
        { label: label, category: category, quantity: qty, unit_price: unit, total: total, method: method, transaction_id: tx.id });
      persist();
      return clone(row);
    }
  };

  var closures = {
    list: function () {
      if (!data) init();
      return clone(data.closures.slice().sort(function (a, b) {
        return String(b.date || '').localeCompare(String(a.date || '')) || String(b.id).localeCompare(String(a.id));
      }));
    },
    get: function (id) {
      if (!data) init();
      var c = data.closures.find(function (x) { return x.id === id; });
      return c ? clone(c) : null;
    },
    byDate: function (date) {
      if (!data) init();
      var day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayISO();
      var c = data.closures.find(function (x) { return x.date === day; });
      return c ? clone(c) : null;
    }
  };

  /** Résumé automatique de caisse pour une date (transactions + ventes annexes). */
  function cashSummary(date) {
    if (!data) init();
    var day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayISO();
    var byMethod = { espece: 0, wave: 0, orange_money: 0 };
    var advances = 0, balances = 0, deposits = 0, others = 0;
    var countAdv = 0, countBal = 0;
    var dayTx = data.transactions.filter(function (t) { return t.date === day; });
    dayTx.forEach(function (t) {
      var amt = Math.round(Number(t.amount) || 0);
      if (t.type === 'refund') return;
      if (byMethod.hasOwnProperty(t.method)) byMethod[t.method] += amt;
      else byMethod[t.method] = (byMethod[t.method] || 0) + amt;
      if (t.category === 'avance') { advances += amt; countAdv += 1; }
      else if (t.category === 'solde') { balances += amt; countBal += 1; }
      else if (t.category === 'acompte') { deposits += amt; }
      else if (t.category === 'vente_annexe') { /* compté via data.sales */ }
      else { others += amt; }
    });
    var daySales = data.sales.filter(function (s) { return s.date === day; });
    var salesTotal = daySales.reduce(function (sum, s) { return sum + (Math.round(Number(s.total)) || 0); }, 0);
    var refunds = dayTx.filter(function (t) { return t.type === 'refund'; })
      .reduce(function (sum, t) { return sum + Math.abs(Math.round(Number(t.amount) || 0)); }, 0);
    var total = advances + balances + deposits + salesTotal + others;
    var closure = data.closures.find(function (c) { return c.date === day; }) || null;
    return {
      date: day,
      advances: advances,
      balances: balances,
      deposits: deposits,
      others: others,
      sales: salesTotal,
      salesCount: daySales.length,
      salesList: clone(daySales),
      refunds: refunds,
      total: total,
      net: total - refunds,
      byMethod: byMethod,
      counts: { advances: countAdv, balances: countBal, sales: daySales.length },
      transactions: clone(dayTx),
      closed: !!closure,
      closure: closure ? clone(closure) : null
    };
  }

  var cash = {
    summary: cashSummary,
    listClosures: closures.list,
    getClosure: closures.byDate,
    closeDay: function (date, options) {
      if (!data) init();
      var opt = options || {};
      var day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayISO();
      if (day > todayISO()) throw new Error('Impossible de clôturer une journée future.');
      var existing = data.closures.find(function (c) { return c.date === day; });
      if (existing) throw new Error('La caisse du ' + day + ' est déjà clôturée (' + existing.id + ').');
      var summary = cashSummary(day);
      var actor = opt.actor || 'gerant';
      var stamp = nowISO();
      var row = {
        id: nextId('CL', 'closures'),
        date: day,
        advances: summary.advances,
        balances: summary.balances,
        deposits: summary.deposits,
        others: summary.others,
        sales: summary.sales,
        sales_count: summary.salesCount,
        refunds: summary.refunds,
        total: summary.total,
        net: summary.net,
        by_method: clone(summary.byMethod),
        counts: clone(summary.counts),
        note: String(opt.note || '').trim().slice(0, 240),
        closed_by: actor,
        closed_at: stamp,
        created_at: stamp
      };
      data.closures.push(row);
      auditDirect(actor, 'cash.close', 'closures', row.id,
        'Journée du ' + day + ' clôturée — total ' + formatMoney(summary.total) + ' (avances ' + formatMoney(summary.advances) +
        ', soldes ' + formatMoney(summary.balances) + ', ventes annexes ' + formatMoney(summary.sales) + ').',
        { date: day, total: summary.total, advances: summary.advances, balances: summary.balances, deposits: summary.deposits,
          sales: summary.sales, by_method: summary.byMethod, refunds: summary.refunds, net: summary.net });
      persist();
      return clone(row);
    },
    logExport: function (date, format, actor) {
      if (!data) init();
      var day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayISO();
      var fmt = String(format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json';
      var closure = data.closures.find(function (c) { return c.date === day; });
      var row = auditDirect(actor || 'gerant', 'cash.export', 'closures', closure ? closure.id : null,
        'Export ' + fmt.toUpperCase() + ' de la caisse du ' + day + '.',
        { date: day, format: fmt });
      persist();
      return clone(row);
    }
  };

  /* ================================================================== *
   * 13 bis. Disponibilité des créneaux (Étape 2 — Espace Client)
   * ================================================================== */
  function slotHours() {
    var cfg = getSetting('pricing') || {};
    var dayStart = cfg.slots && cfg.slots.day ? clockToMin(cfg.slots.day.start) : null;
    var dayEnd = cfg.slots && cfg.slots.day ? endMin(cfg.slots.day.end) : null;
    var close = cfg.slots && cfg.slots.evening ? endMin(cfg.slots.evening.end) : null;
    var startH = dayStart == null ? 8 : Math.floor(dayStart / 60);
    var dayEndH = dayEnd == null ? 18 : Math.floor(dayEnd / 60);
    var endH = close == null ? 24 : Math.floor(close / 60);
    if (endH <= startH) endH = 24;
    var out = [];
    for (var h = startH; h < endH; h++) {
      out.push({ hour: h, period: h < dayEndH ? 'day' : 'evening' });
    }
    return out;
  }

  /** Réservation active (non annulée) chevauchant [startTime, endTime) pour une date donnée. */
  function findConflict(date, startTime, endTime, options) {
    if (!data) init();
    var opt = options || {};
    var terrain = opt.terrain || 'Terrain principal';
    var aStart = clockToMin(startTime);
    var aEnd = endMin(endTime);
    if (aStart == null || aEnd == null || aEnd <= aStart) return null;
    var priority = { paye_total: 3, confirme: 2, en_attente: 1 };
    var found = null, foundRank = 0;
    data.bookings.forEach(function (b) {
      if (b.date !== date || b.status === 'annule') return;
      if (opt.excludeId && b.id === opt.excludeId) return;
      if ((b.terrain || 'Terrain principal') !== terrain) return;
      var bStart = clockToMin(b.start_time);
      var bEnd = endMin(b.end_time);
      if (bStart == null || bEnd == null || bEnd <= bStart) return;
      if (aStart < bEnd && bStart < aEnd) {
        var rank = priority[b.status] || 0;
        if (rank > foundRank) { found = b; foundRank = rank; }
      }
    });
    return found ? clone(found) : null;
  }

  function isSlotPast(date, startTime, options) {
    var opt = options || {};
    var now = opt.now instanceof Date ? opt.now : new Date();
    var today = toISODate(now);
    if (date < today) return true;
    if (date > today) return false;
    var sMin = clockToMin(startTime);
    if (sMin == null) return false;
    return sMin <= now.getHours() * 60 + now.getMinutes();
  }

  /**
   * Grille horaire d'une journée : 1 créneau par heure (08h–09h … 23h–00h).
   * statut : free | pending (en attente d'avance) | confirmed | paid | past
   */
  function slotsForDate(date, options) {
    if (!data) init();
    var opt = options || {};
    var terrain = opt.terrain || 'Terrain principal';
    var cfg = getSetting('pricing') || {};
    var statusFor = { en_attente: 'pending', confirme: 'confirmed', paye_total: 'paid' };
    return slotHours().map(function (s) {
      var start = pad(s.hour % 24) + ':00';
      var end = pad((s.hour + 1) % 24) + ':00';
      var conflict = findConflict(date, start, end, { terrain: terrain });
      var status = conflict ? (statusFor[conflict.status] || 'pending') : 'free';
      if (!conflict && isSlotPast(date, start, opt)) status = 'past';
      return {
        hour: s.hour,
        start: start,
        end: end,
        label: formatSlot(start, end),
        period: s.period,
        periodLabel: s.period === 'evening' ? 'Soirée' : 'Journée',
        price: rateFor(date, s.period, cfg),
        status: status,
        available: status === 'free',
        past: status === 'past',
        bookingId: conflict ? conflict.id : null,
        bookingCode: conflict ? (conflict.ticket_code || conflict.reference || conflict.id) : null
      };
    });
  }

  function isSlotFree(date, startTime, endTime, options) {
    var opt = options || {};
    if (isSlotPast(date, startTime, opt)) return false;
    return !findConflict(date, startTime, endTime, opt);
  }

  /* ================================================================== *
   * 13 ter. Tickets & recherche client (Étape 2)
   * ================================================================== */
  function findTickets(query) {
    if (!data) init();
    var q = String(query == null ? '' : query).trim();
    if (!q) return [];
    var seen = {};
    var out = [];
    function add(b) {
      if (b && !seen[b.id]) { seen[b.id] = true; out.push(b); }
    }
    var codeQuery = q.toUpperCase().replace(/\s+/g, '');
    if (/^[A-Z0-9]{4}$/.test(codeQuery)) codeQuery = TICKET_PREFIX + codeQuery;
    data.bookings.forEach(function (b) {
      var code = String(b.ticket_code || '').toUpperCase();
      var ref = String(b.reference || '').toUpperCase();
      if ((code && code === codeQuery) || (ref && ref === codeQuery)) add(b);
    });
    var phone = normalizePhone(q);
    if (phone) {
      data.bookings.forEach(function (b) {
        var pb = normalizePhone(b.client_phone);
        if (pb && pb.digits === phone.digits) add(b);
      });
    }
    out.sort(function (a, b) {
      return String(b.created_at || '').localeCompare(String(a.created_at || '')) ||
        String(b.date || '').localeCompare(String(a.date || '')) ||
        String(a.start_time || '').localeCompare(String(b.start_time || ''));
    });
    return clone(out);
  }

  var tickets = {
    normalizePhone: normalizePhone,
    generateCode: generateTicketCode,
    ensureCodes: ensureTicketCodes,
    codeFor: function (booking) {
      if (!booking) return '';
      return booking.ticket_code || booking.reference || booking.id || '';
    },
    byCode: function (code) {
      var target = String(code == null ? '' : code).trim().toUpperCase().replace(/\s+/g, '');
      if (/^[A-Z0-9]{4}$/.test(target)) target = TICKET_PREFIX + target;
      return findTickets(code).find(function (b) {
        return String(b.ticket_code || '').toUpperCase() === target || String(b.reference || '').toUpperCase() === target;
      }) || null;
    },
    byPhone: function (phone) {
      var norm = normalizePhone(phone);
      if (!norm) return [];
      return findTickets(norm.display);
    },
    find: findTickets
  };

  var availability = {
    slotHours: slotHours,
    slotsForDate: slotsForDate,
    findConflict: findConflict,
    isSlotFree: isSlotFree,
    isSlotPast: isSlotPast
  };

  /* ================================================================== *
   * 14. Audit (API publique)
   * ================================================================== */
  var audit = {
    list: function (limit) {
      if (!data) init();
      var out = data.audit_logs.slice().reverse();
      if (limit && limit > 0) out = out.slice(0, limit);
      return clone(out);
    },
    log: function (entry) {
      if (!data) init();
      var e = entry || {};
      var row = auditDirect(e.actor, e.action, e.entity, e.entity_id, e.details, e.meta);
      persist();
      return clone(row);
    },
    /** Étape 4 — Recherche filtrée (type d'action + texte : code ticket, acteur, motif…). */
    search: function (options) {
      if (!data) init();
      var opt = options || {};
      function norm(v) {
        var s = String(v == null ? '' : v).toLowerCase();
        try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* ignoré */ }
        return s.replace(/\s+/g, ' ').trim();
      }
      var needle = norm(opt.query || '');
      var action = String(opt.action || '').trim();
      var bookingsById = {};
      data.bookings.forEach(function (b) { bookingsById[b.id] = b; });
      var rows = data.audit_logs.slice().reverse();
      if (action) rows = rows.filter(function (l) { return l.action === action; });
      var out = rows.map(function (l) {
        var bk = l.entity === 'bookings' && l.entity_id ? bookingsById[l.entity_id] : null;
        var ticket = (l.meta && l.meta.ticket_code) || (bk && (bk.ticket_code || bk.reference)) || null;
        var row = clone(l);
        row.ticket_code = ticket || null;
        row.client_name = bk ? (bk.client_name || null) : null;
        row.actor_label = LABELS.actor[l.actor] || l.actor || '';
        row.reason = (l.meta && l.meta.reason) || (bk && bk.cancel_reason) || null;
        return row;
      });
      if (needle) {
        out = out.filter(function (l) {
          var hay = norm([
            l.action, l.actor, l.actor_label, l.entity, l.entity_id, l.details, l.ticket_code,
            l.reason, l.client_name, l.created_at, l.meta ? JSON.stringify(l.meta) : ''
          ].join(' '));
          return hay.indexOf(needle) !== -1;
        });
      }
      if (opt.limit && opt.limit > 0) out = out.slice(0, opt.limit);
      return out;
    }
  };

  /* ================================================================== *
   * 15. Finance & statistiques
   * ================================================================== */
  function financeSummary() {
    if (!data) init();
    var income = 0, refunds = 0;
    data.transactions.forEach(function (t) {
      var amount = Math.abs(Number(t.amount) || 0);
      if (t.type === 'refund') refunds += amount; else income += amount;
    });
    var spent = data.expenses.reduce(function (s, e) { return s + Math.abs(Number(e.amount) || 0); }, 0);
    var encaisse = data.bookings.reduce(function (s, b) { return s + (Number(b.amount_paid) || 0); }, 0);
    var reste = data.bookings.reduce(function (s, b) {
      return b.status === 'annule' ? s : s + Math.max(0, (Number(b.amount) || 0) - (Number(b.amount_paid) || 0));
    }, 0);
    return {
      income: income,
      refunds: refunds,
      expenses: spent,
      balance: income - refunds - spent,
      collected: encaisse,
      outstanding: reste
    };
  }

  /* Étape 4 — Périodes du tableau de bord Propriétaire */
  function financePeriodRange(period) {
    var t = todayISO();
    var p = String(period || 'today');
    if (p === '7d') return { period: '7d', label: '7 derniers jours', from: addDays(t, -6), to: t, days: 7 };
    if (p === '30d') return { period: '30d', label: '30 derniers jours', from: addDays(t, -29), to: t, days: 30 };
    if (p === 'month') {
      var first = toISODate(new Date(fromISODate(t).getFullYear(), fromISODate(t).getMonth(), 1));
      var days = Math.round((fromISODate(t).getTime() - fromISODate(first).getTime()) / 86400000) + 1;
      return { period: 'month', label: 'Mois en cours', from: first, to: t, days: Math.max(1, days) };
    }
    return { period: 'today', label: 'Aujourd’hui', from: t, to: t, days: 1 };
  }

  /**
   * Étape 4 — Tableau de bord financier : CA encaissé, dépenses, bénéfice net,
   * occupation estimée, répartition par mode et comparaison des clôtures.
   */
  function financeDashboard(period) {
    if (!data) init();
    var range = financePeriodRange(period);
    var from = range.from, to = range.to;
    var txs = data.transactions.filter(function (t) { return t.date >= from && t.date <= to; });
    var income = 0, refunds = 0;
    var methods = {};
    function ensureMethod(m) {
      if (!methods[m]) methods[m] = { income: 0, refunds: 0, net: 0, count: 0 };
      return methods[m];
    }
    txs.forEach(function (t) {
      var amt = Math.abs(Math.round(Number(t.amount) || 0));
      var m = LABELS.paymentMethod[t.method] ? t.method : 'autre';
      var slot = ensureMethod(m);
      if (t.type === 'refund') {
        refunds += amt;
        slot.refunds += amt;
        slot.net -= amt;
      } else {
        income += amt;
        slot.income += amt;
        slot.net += amt;
        slot.count += 1;
      }
    });
    var byMethod = { espece: 0, wave: 0, orange_money: 0 };
    Object.keys(methods).forEach(function (m) { byMethod[m] = methods[m].net; });
    var collected = income - refunds;

    var expRows = data.expenses.filter(function (e) { return e.date >= from && e.date <= to; });
    var expensesTotal = 0;
    var byCategory = {};
    expRows.forEach(function (e) {
      var amt = Math.abs(Math.round(Number(e.amount) || 0));
      var c = e.category || 'autre';
      expensesTotal += amt;
      byCategory[c] = (byCategory[c] || 0) + amt;
    });

    var cfg = getSetting('pricing') || {};
    var startMin = cfg.slots && cfg.slots.day ? clockToMin(cfg.slots.day.start) : null;
    var endClock = cfg.slots && cfg.slots.evening ? endMin(cfg.slots.evening.end) : null;
    if (startMin == null) startMin = 480;
    if (!endClock || endClock <= startMin) endClock = 1440;
    var minutesPerDay = endClock - startMin;
    var active = data.bookings.filter(function (b) { return b.date >= from && b.date <= to && b.status !== 'annule'; });
    var bookedMin = 0;
    active.forEach(function (b) {
      var s = clockToMin(b.start_time), e = endMin(b.end_time);
      if (s == null || e == null || e <= s) return;
      bookedMin += (e - s);
    });
    var capacityMin = range.days * minutesPerDay;
    var rate = capacityMin > 0 ? Math.min(100, Math.round((bookedMin / capacityMin) * 1000) / 10) : 0;

    var closureRows = data.closures
      .filter(function (c) { return c.date >= from && c.date <= to; })
      .sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); })
      .map(function (c) {
        var cur = cashSummary(c.date);
        var recTotal = Math.round(Number(c.total) || 0);
        var curTotal = Math.round(Number(cur.total) || 0);
        var recNet = Math.round(Number(c.net) || 0);
        var curNet = Math.round(Number(cur.net) || 0);
        var gap = curTotal - recTotal;
        return {
          id: c.id, date: c.date, closed_by: c.closed_by, closed_at: c.closed_at,
          recorded_total: recTotal, current_total: curTotal, gap: gap,
          recorded_net: recNet, current_net: curNet, gap_net: curNet - recNet,
          has_gap: gap !== 0 || curNet !== recNet
        };
      });
    var gaps = closureRows.filter(function (r) { return r.has_gap; });

    return {
      period: range.period, label: range.label, from: from, to: to, days: range.days,
      income: income, refunds: refunds, collected: collected,
      expenses: expensesTotal, expenses_count: expRows.length, net: collected - expensesTotal,
      by_method: byMethod, method_details: methods, expenses_by_category: byCategory,
      occupancy: {
        rate: rate, booked_minutes: bookedMin, capacity_minutes: capacityMin,
        hours_per_day: minutesPerDay / 60, bookings: active.length
      },
      closures: closureRows, closure_gaps: gaps.length, has_closure_gap: gaps.length > 0
    };
  }

  function overview() {
    if (!data) init();
    var byStatus = { en_attente: 0, confirme: 0, paye_total: 0, annule: 0 };
    data.bookings.forEach(function (b) { byStatus[b.status] = (byStatus[b.status] || 0) + 1; });
    var fin = financeSummary();
    return {
      version: VERSION,
      persistent: !storage.__memory,
      bookings: data.bookings.length,
      transactions: data.transactions.length,
      expenses: data.expenses.length,
      logs: data.audit_logs.length,
      byStatus: byStatus,
      income: fin.income,
      expenses_total: fin.expenses,
      balance: fin.balance,
      collected: fin.collected,
      outstanding: fin.outstanding,
      seeded_at: data.meta.seeded_at,
      updated_at: data.meta.updated_at
    };
  }

  /* ================================================================== *
   * 16. Authentification (PIN)
   * ================================================================== */
  var auth = {
    verifyPin: function (role, pin) {
      var sec = getSetting('security');
      var key = role === 'manager' ? 'manager_pin_hash' : role === 'owner' ? 'owner_pin_hash' : null;
      if (!key || !sec || !sec[key]) return false;
      return hashPin(pin) === sec[key];
    },
    changePin: function (role, newPin, actor) {
      var key = role === 'manager' ? 'manager_pin_hash' : role === 'owner' ? 'owner_pin_hash' : null;
      if (!key) throw new Error('Rôle inconnu : ' + role);
      var sec = getSetting('security');
      var len = Number(sec.pin_length) || 4;
      if (!new RegExp('^\\d{' + len + '}$').test(String(newPin))) throw new Error('Le PIN doit contenir exactement ' + len + ' chiffres.');
      var roleLabel = role === 'manager' ? 'Gérant' : 'Propriétaire';
      sec[key] = hashPin(newPin);
      setSetting('security', sec, 'securite', actor || 'systeme',
        { key: 'security', change: 'pin', role: role },
        'Code PIN ' + roleLabel + ' renouvelé (empreinte salée enregistrée).');
      auditDirect(actor || 'systeme', 'pin.update', 'security', role,
        'Code PIN ' + roleLabel + ' renouvelé.', { role: role, salted_hash: true });
      persist();
      return true;
    },
    hashPin: hashPin
  };

  /* ================================================================== *
   * 16 bis. Administration (Étape 4 — Espace Propriétaire)
   * ================================================================== */
  var admin = {
    /** Met à jour les tarifs DFA (3 groupes × jour/soir) et l'avance par défaut. */
    updatePricing: function (input, actor) {
      if (!data) init();
      var src = input || {};
      var current = clone(getSetting('pricing') || {});
      var rates = current.rates || {};
      var groups = ['lun-jeu', 'ven-sam', 'dim'];
      var nextRates = {};
      groups.forEach(function (g) {
        var srcGroup = src.rates && src.rates[g] ? src.rates[g] : {};
        var existing = rates[g] || {};
        var day = srcGroup.day != null && srcGroup.day !== '' ? Math.round(Number(srcGroup.day)) : Math.round(Number(existing.day));
        var evening = srcGroup.evening != null && srcGroup.evening !== '' ? Math.round(Number(srcGroup.evening)) : Math.round(Number(existing.evening));
        var glabel = (current.group_labels && current.group_labels[g]) || g;
        if (!inRange(day, 500, 10000000)) throw new Error('Tarif journée invalide pour ' + glabel + ' (500 FCFA minimum).');
        if (!inRange(evening, 500, 10000000)) throw new Error('Tarif soirée invalide pour ' + glabel + ' (500 FCFA minimum).');
        nextRates[g] = { day: day, evening: evening };
      });
      var adv = (src.default_advance != null && src.default_advance !== '')
        ? Math.round(Number(src.default_advance)) : Math.round(Number(current.default_advance));
      if (!inRange(adv, 0, 10000000)) throw new Error('L’avance par défaut doit être comprise entre 0 et 10 000 000 FCFA.');
      current.rates = nextRates;
      current.default_advance = adv;
      setSetting('pricing', current, 'tarifs', actor || 'proprietaire',
        { key: 'pricing', rates: nextRates, default_advance: adv },
        'Tarifs DFA et avance par défaut mis à jour (avance ' + formatMoney(adv) + ').');
      return clone(current);
    },

    /** Met à jour les coordonnées de l'établissement (nom, ville, zone, WhatsApp). */
    updateVenue: function (input, actor) {
      if (!data) init();
      var src = input || {};
      var current = clone(getSetting('venue') || {});
      function clean(v, fallback) {
        return String(v != null ? v : fallback || '').trim().replace(/\s+/g, ' ');
      }
      var name = clean(src.name, current.name);
      if (name.length < 2) throw new Error('Le nom du complexe est obligatoire (2 caractères minimum).');
      if (name.length > 80) throw new Error('Le nom du complexe ne doit pas dépasser 80 caractères.');
      var city = clean(src.city, current.city);
      if (city.length < 2) throw new Error('La ville / commune est obligatoire (2 caractères minimum).');
      if (city.length > 80) throw new Error('La ville ne doit pas dépasser 80 caractères.');
      var zone = clean(src.zone, current.zone);
      if (zone.length < 2) throw new Error('La zone est obligatoire (2 caractères minimum).');
      if (zone.length > 80) throw new Error('La zone ne doit pas dépasser 80 caractères.');
      var digits = String(src.whatsapp != null ? src.whatsapp : (current.whatsapp || '')).replace(/\D/g, '');
      if (digits.indexOf('00') === 0) digits = digits.slice(2);
      if (digits.indexOf('221') === 0 && digits.length === 12) digits = digits.slice(3);
      if (!/^(70|75|76|77|78)\d{7}$/.test(digits)) {
        throw new Error('Numéro WhatsApp sénégalais invalide (ex. 77 902 78 78).');
      }
      var display = '+221 ' + digits.slice(0, 2) + ' ' + digits.slice(2, 5) + ' ' + digits.slice(5, 7) + ' ' + digits.slice(7, 9);
      current.name = name;
      current.city = city;
      current.zone = zone;
      current.whatsapp = '221' + digits;
      current.whatsapp_display = display;
      setSetting('venue', current, 'etablissement', actor || 'proprietaire',
        { key: 'venue', name: name, city: city, zone: zone, whatsapp: current.whatsapp },
        'Coordonnées mises à jour : ' + name + ' · ' + city + ' · ' + zone + ' · WhatsApp ' + display + '.');
      return clone(current);
    },

    /** Rotation sécurisée du PIN (empreinte salée, jamais de PIN en clair). */
    changePin: function (role, newPin, actor) {
      return auth.changePin(role, newPin, actor || 'proprietaire');
    },

    /** Export complet JSON tracé. */
    exportBackup: function (actor) {
      var json = exportData();
      auditDirect(actor || 'proprietaire', 'data.export', 'database', null,
        'Sauvegarde complète exportée (JSON, ' + data.bookings.length + ' réservations, ' + data.expenses.length + ' dépenses).',
        { bookings: data.bookings.length, transactions: data.transactions.length, expenses: data.expenses.length });
      persist();
      return json;
    },

    /** Import validé d'une sauvegarde JSON. */
    importBackup: function (json, actor) {
      return importData(json, actor || 'proprietaire');
    },

    /** Réinitialisation de la base de démonstration (à confirmer côté UI). */
    resetDemo: function (actor) {
      reset();
      auditDirect(actor || 'proprietaire', 'data.reset', 'database', null,
        'Base de démonstration réinitialisée aux données d’origine.', {});
      persist();
      return overview();
    }
  };

  /* ================================================================== *
   * 17. Export / import / reset
   * ================================================================== */
  function exportData() {
    if (!data) init();
    return JSON.stringify(data, null, 2);
  }

  function validateBackup(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Sauvegarde invalide : objet JSON attendu.');
    }
    if (parsed.version !== VERSION) {
      throw new Error('Version de sauvegarde incompatible (attendu v' + VERSION + ').');
    }
    if (!Array.isArray(parsed.bookings)) throw new Error('Sauvegarde invalide : table « bookings » manquante.');
    var tables = ['settings', 'bookings', 'transactions', 'expenses', 'sales', 'closures', 'audit_logs'];
    tables.forEach(function (t) {
      if (parsed[t] != null && !Array.isArray(parsed[t])) {
        throw new Error('Sauvegarde invalide : table « ' + t + ' » corrompue.');
      }
      (parsed[t] || []).forEach(function (row, i) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          throw new Error('Sauvegarde invalide : entrée ' + (i + 1) + ' de « ' + t + ' » corrompue.');
        }
      });
    });
    if (parsed.meta != null && (typeof parsed.meta !== 'object' || Array.isArray(parsed.meta))) {
      throw new Error('Sauvegarde invalide : métadonnées corrompues.');
    }
  }

  function importData(json, actor) {
    var parsed;
    try {
      parsed = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) {
      throw new Error('Fichier JSON illisible : ' + (e && e.message ? e.message : 'format invalide') + '.');
    }
    validateBackup(parsed);
    data = normalize(parsed);
    ensureTicketCodes();
    auditDirect(actor || 'proprietaire', 'data.import', 'database', null,
      'Sauvegarde importée : ' + data.bookings.length + ' réservations, ' + data.transactions.length + ' transactions, ' +
      data.expenses.length + ' dépenses, ' + data.sales.length + ' ventes.',
      { bookings: data.bookings.length, transactions: data.transactions.length, expenses: data.expenses.length, sales: data.sales.length });
    persist();
    return overview();
  }

  /* ================================================================== *
   * 18. Initialisation / reset
   * ================================================================== */
  function init() {
    if (data) return api;
    var raw = null;
    try { raw = storage.getItem(STORAGE_KEY); } catch (e) { raw = null; }
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.version === VERSION && Array.isArray(parsed.bookings) && parsed.bookings.length >= 0) {
          data = normalize(parsed);
          ensureTicketCodes();
          return api;
        }
        console.warn('[DFA_DB] Version de sauvegarde incompatible — réinitialisation.');
      } catch (err) {
        console.warn('[DFA_DB] Sauvegarde locale illisible — réinitialisation.', err);
        try { storage.setItem(STORAGE_KEY + '_corrupt_' + Date.now(), String(raw)); } catch (e2) { /* ignoré */ }
      }
    }
    seed();
    return api;
  }

  function reset() {
    data = null;
    try { storage.removeItem(STORAGE_KEY); } catch (e) { /* ignoré */ }
    seed();
    return overview();
  }

  /* ================================================================== *
   * 19. Formatage
   * ================================================================== */
  var format = {
    money: formatMoney,
    number: function (value) {
      var n = Math.round(Number(value) || 0);
      return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    },
    date: function (iso) {
      if (!iso) return '';
      var d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? fromISODate(iso) : new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      try {
        return new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(d);
      } catch (e) { return toISODate(d); }
    },
    dateTime: function (iso) {
      if (!iso) return '';
      var d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso);
      try {
        return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
      } catch (e) { return d.toISOString(); }
    },
    today: todayISO,
    addDays: addDays,
    time: formatSlotTime,
    slot: formatSlot
  };

  /* ================================================================== *
   * 20. API publique
   * ================================================================== */
  var api = {
    STORAGE_KEY: STORAGE_KEY,
    VERSION: VERSION,
    SCHEMA: SCHEMA,
    LABELS: LABELS,
    init: init,
    reset: reset,
    isPersistent: function () { return !storage.__memory; },
    lastError: function () { return lastError; },

    /* CRUD génériques */
    getAll: getAll,
    findById: findById,
    insert: insert,
    update: update,
    remove: remove,
    count: count,

    /* Paramètres */
    getSetting: getSetting,
    setSetting: setSetting,
    getSettings: getSettings,

    /* Tarification */
    pricing: {
      get: function () { return getSetting('pricing'); },
      groupForDate: groupForDate,
      rateFor: rateFor,
      quote: quote,
      groupLabel: function (group) {
        var cfg = getSetting('pricing');
        return (cfg.group_labels && cfg.group_labels[group]) || group;
      }
    },

    /* Domaines */
    bookings: bookings,
    transactions: transactions,
    expenses: expenses,
    audit: audit,
    auth: auth,
    availability: availability,
    tickets: tickets,
    sales: sales,
    closures: closures,
    cash: cash,
    finance: { summary: financeSummary, dashboard: financeDashboard, periodRange: financePeriodRange },
    stats: { overview: overview },
    admin: admin,

    /* Sauvegarde */
    exportData: exportData,
    importData: importData,

    /* Utilitaires */
    format: format
  };

  /* Auto-initialisation au chargement du script */
  init();
  global.DFA_DB = api;

})(typeof window !== 'undefined' ? window : this);
