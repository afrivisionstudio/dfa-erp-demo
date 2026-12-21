/* =====================================================================
 * DFA ERP — app.js
 * Coquille applicative : navigation supérieure par rôle, écran PIN
 * (Gérant / Propriétaire), verrouillage manuel et automatique.
 * Étape 2 : l'Espace Client (#view-client) est monté par le module Client
 * (créneaux, réservation, ticket numérique, recherche de ticket).
 * Étape 3 : l'Espace Gérant (#view-manager) est monté par le module Manager
 * après déverrouillage PIN : file d'avances, planning/pointage, réservation
 * directe, ventes annexes, caisse et clôture du jour.
 * Étape 4 : l'Espace Propriétaire (#view-owner) est monté par le module Owner
 * après PIN : tableau de bord financier, dépenses, journal d'audit, tarifs,
 * coordonnées, rotation des PIN et sauvegardes.
 * ===================================================================== */
(function () {
  'use strict';

  var DB = window.DFA_DB;
  if (!DB) {
    console.error('[DFA_APP] db.js doit être chargé avant app.js.');
    return;
  }

  /* ------------------------------------------------------------------ *
   * 1. Configuration des routes / rôles
   * ------------------------------------------------------------------ */
  var DEFAULT_ROUTE = 'client';
  var SESSION_KEY = 'dfa_erp_session_v1';

  var ROUTES = {
    client: {
      role: 'client', actor: 'client', label: 'Client', viewId: 'view-client',
      protected: false, icon: 'user-round'
    },
    gerant: {
      role: 'manager', actor: 'gerant', label: 'Gérant', viewId: 'view-manager',
      protected: true, icon: 'shield-check', title: 'Accès Gérant'
    },
    proprietaire: {
      role: 'owner', actor: 'proprietaire', label: 'Propriétaire', viewId: 'view-owner',
      protected: true, icon: 'crown', title: 'Accès Propriétaire'
    }
  };
  var ROLE_TO_ROUTE = { client: 'client', manager: 'gerant', owner: 'proprietaire' };

  /* ------------------------------------------------------------------ *
   * 2. État & références DOM
   * ------------------------------------------------------------------ */
  var dom = {};
  var state = {
    route: null,
    unlocked: [],                       /* rôles protégés déverrouillés (session d'onglet) */
    pin: '',
    busy: false,
    attempts: { manager: 0, owner: 0 },
    cooldownUntil: { manager: 0, owner: 0 },
    cooldownTimer: null,
    idleTimer: null,
    toastTimer: null
  };

  function cacheDom() {
    dom.roleLinks = Array.prototype.slice.call(document.querySelectorAll('[data-role-link]'));
    dom.views = Array.prototype.slice.call(document.querySelectorAll('[data-view]'));
    dom.main = document.getElementById('main');
    dom.pinScreen = document.getElementById('pin-screen');
    dom.pinCard = document.getElementById('pin-card');
    dom.pinTitle = document.getElementById('pin-title');
    dom.pinSubtitle = document.getElementById('pin-subtitle');
    dom.pinRoleLabel = document.getElementById('pin-role-label');
    dom.pinBadgeIcon = document.getElementById('pin-badge-icon');
    dom.pinDots = document.getElementById('pin-dots');
    dom.pinError = document.getElementById('pin-error');
    dom.pinKeypad = document.getElementById('pin-keypad');
    dom.pinExitBtn = document.getElementById('pin-exit-btn');
    dom.lockBtn = document.getElementById('lock-btn');
    dom.toast = document.getElementById('toast');
    dom.dbStatus = document.getElementById('db-status');
    dom.dbDot = document.getElementById('db-dot');
    dom.sessionStatus = document.getElementById('session-status');
    dom.appVersion = document.getElementById('app-version');
    dom.whatsappLink = document.getElementById('whatsapp-link');
  }

  /* ------------------------------------------------------------------ *
   * 3. Session (sessionStorage : survit au rafraîchissement de l'onglet)
   * ------------------------------------------------------------------ */
  function readSession() {
    state.unlocked = [];
    try {
      var raw = window.sessionStorage.getItem(SESSION_KEY);
      var list = raw ? JSON.parse(raw) : [];
      if (Array.isArray(list)) {
        state.unlocked = list.filter(function (r) { return r === 'manager' || r === 'owner'; });
      }
    } catch (e) { state.unlocked = []; }
  }
  function writeSession() {
    try { window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.unlocked)); } catch (e) { /* mémoire seule */ }
  }
  function isUnlocked(role) { return state.unlocked.indexOf(role) !== -1; }

  /* ------------------------------------------------------------------ *
   * 4. Utilitaires UI
   * ------------------------------------------------------------------ */
  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      try { window.lucide.createIcons(); } catch (e) { /* icônes facultatives */ }
    }
  }

  function pinLen() {
    var sec = DB.getSetting('security') || {};
    var len = Number(sec.pin_length);
    return len >= 4 && len <= 8 ? len : 4;
  }

  function showToast(message, variant) {
    dom.toast.textContent = message;
    dom.toast.classList.toggle('is-error', variant === 'error');
    dom.toast.classList.add('is-visible');
    if (state.toastTimer) window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(function () {
      dom.toast.classList.remove('is-visible');
    }, 2600);
  }

  function normalizeRoute(value) {
    if (ROUTES[value]) return value;
    if (ROLE_TO_ROUTE[value]) return ROLE_TO_ROUTE[value];
    return DEFAULT_ROUTE;
  }
  function routeFromHash() {
    var hash = String(window.location.hash || '').replace(/^#\/?/, '').toLowerCase();
    return ROUTES[hash] ? hash : normalizeRoute(hash);
  }
  function routeByRole(role) {
    var keys = Object.keys(ROUTES);
    for (var i = 0; i < keys.length; i++) {
      if (ROUTES[keys[i]].role === role) return ROUTES[keys[i]];
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * 5. Verrouillage automatique par inactivité
   * ------------------------------------------------------------------ */
  function idleMs() {
    var sec = DB.getSetting('security') || {};
    var minutes = Number(sec.idle_lock_minutes);
    if (!isFinite(minutes) || minutes <= 0) minutes = 10;
    return minutes * 60 * 1000;
  }
  function disarmIdleLock() {
    if (state.idleTimer) { window.clearTimeout(state.idleTimer); state.idleTimer = null; }
  }
  function armIdleLock() {
    disarmIdleLock();
    var current = ROUTES[state.route];
    if (!current || !current.protected || !isUnlocked(current.role)) return;
    state.idleTimer = window.setTimeout(function () { lockCurrent('idle'); }, idleMs());
  }
  function noteActivity() {
    var current = ROUTES[state.route];
    if (current && current.protected && isUnlocked(current.role) && dom.pinScreen.hidden) {
      armIdleLock();
    }
  }

  /* ------------------------------------------------------------------ *
   * 6. Rendu / routeur
   * ------------------------------------------------------------------ */
  function render(forcedRoute, forceNotify) {
    var route = forcedRoute && ROUTES[forcedRoute] ? forcedRoute : routeFromHash();
    var current = ROUTES[route];
    var previousRoute = state.route;
    state.route = route;

    /* Changement de route : on repart d'une saisie PIN propre */
    if (previousRoute && previousRoute !== route) {
      state.pin = '';
      state.busy = false;
      dom.pinCard.classList.remove('is-shaking');
      dom.pinDots.classList.remove('is-error');
    }

    /* Espace public = déconnexion des espaces protégés */
    if (!current.protected && state.unlocked.length) {
      state.unlocked.slice().forEach(function (role) {
        var cfg = routeByRole(role);
        if (!cfg) return;
        DB.audit.log({
          actor: cfg.actor, action: 'auth.lock', entity: 'security', entity_id: cfg.actor,
          details: 'Espace ' + cfg.label + ' verrouillé (retour à l’espace public).',
          meta: { role: role, reason: 'public' }
        });
      });
      state.unlocked = [];
      writeSession();
      disarmIdleLock();
    }

    var len = pinLen();
    var unlocked = !current.protected || isUnlocked(current.role);

    /* Navigation supérieure */
    dom.roleLinks.forEach(function (link) {
      if (link.getAttribute('data-role-link') === current.role) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });

    /* Conteneurs de vues : un seul visible, et seulement si déverrouillé */
    dom.views.forEach(function (view) {
      view.hidden = !(unlocked && view.id === current.viewId);
    });

    if (unlocked) {
      dom.pinScreen.hidden = true;
      dom.lockBtn.hidden = !current.protected;
      if (current.protected) {
        dom.lockBtn.setAttribute('aria-label', 'Verrouiller l’espace ' + current.label);
        armIdleLock();
      } else {
        disarmIdleLock();
      }
    } else {
      dom.pinScreen.hidden = false;
      dom.lockBtn.hidden = true;
      disarmIdleLock();
      setupPinScreen(current, len);

      var until = state.cooldownUntil[current.role] || 0;
      if (until > Date.now()) {
        startCooldown(current.role, 0, until);
      } else if (!state.busy) {
        dom.pinError.textContent = '';
        dom.pinError.classList.remove('is-info');
      }
      syncPinUi();

      /* Focus sur le titre du PIN à l'arrivée sur l'écran */
      if (previousRoute !== route) {
        window.setTimeout(function () {
          if (state.route === route && !dom.pinScreen.hidden) {
            try { dom.pinTitle.focus({ preventScroll: true }); } catch (e) { /* ignoré */ }
          }
        }, 60);
      }
    }

    /* Pied de page & titre de l'onglet */
    dom.sessionStatus.textContent = current.protected
      ? 'Espace ' + current.label + (unlocked ? ' · déverrouillé' : ' · verrouillé')
      : 'Espace Client';
    var venue = DB.getSetting('venue') || {};
    document.title = current.label + ' · DFA ERP — ' + (venue.name || "Complexe Sportif D'Batdis");
    document.body.dataset.route = route;
    document.body.dataset.role = current.role;

    if (previousRoute !== route || forceNotify) dispatchViewChange(route, current, unlocked);
  }

  function dispatchViewChange(route, current, unlocked) {
    try {
      window.dispatchEvent(new CustomEvent('dfa:viewchange', {
        detail: {
          route: route, role: current.role, actor: current.actor, viewId: current.viewId,
          unlocked: unlocked, locked: current.protected && !unlocked
        }
      }));
    } catch (e) { /* navigateur sans CustomEvent */ }
  }

  function navigate(target) {
    var route = normalizeRoute(target);
    var wanted = '#/' + route;
    if (window.location.hash !== wanted) {
      try { window.location.hash = wanted; } catch (e) { /* ignoré */ }
    }
    render(route);
  }

  /* ------------------------------------------------------------------ *
   * 7. Écran PIN
   * ------------------------------------------------------------------ */
  function setupPinScreen(current, len) {
    dom.pinRoleLabel.textContent = current.label;
    dom.pinTitle.textContent = current.title || ('Accès ' + current.label);
    dom.pinSubtitle.textContent = 'Saisissez votre code PIN à ' + len + ' chiffres pour déverrouiller l’espace ' + current.label + '.';
    dom.pinBadgeIcon.innerHTML = '<i data-lucide="' + current.icon + '" class="h-3.5 w-3.5" aria-hidden="true"></i>';
    refreshIcons();

    if (dom.pinDots.children.length !== len) {
      var html = '';
      for (var i = 0; i < len; i++) html += '<span class="pin-dot"></span>';
      dom.pinDots.innerHTML = html;
    }
    dom.pinKeypad.setAttribute('aria-label', 'Clavier numérique — code PIN ' + current.label);
  }

  function syncPinUi() {
    var current = ROUTES[state.route];
    var cooling = !!(current && current.protected && Date.now() < (state.cooldownUntil[current.role] || 0));
    var dots = dom.pinDots.children;
    for (var i = 0; i < dots.length; i++) {
      dots[i].classList.toggle('is-filled', i < state.pin.length);
    }
    var blocked = !!(state.busy || cooling);
    dom.pinKeypad.classList.toggle('is-disabled', blocked);
    dom.pinKeypad.setAttribute('aria-disabled', blocked ? 'true' : 'false');
  }

  function clearPinMessage(includeDots) {
    dom.pinError.textContent = '';
    dom.pinError.classList.remove('is-info');
    if (includeDots) dom.pinDots.classList.remove('is-error');
  }

  function handleKey(key) {
    var current = ROUTES[state.route];
    if (!current || !current.protected || dom.pinScreen.hidden) return;
    if (state.busy) return;
    if (Date.now() < (state.cooldownUntil[current.role] || 0)) return;

    var len = pinLen();

    if (key === 'back') {
      state.pin = state.pin.slice(0, -1);
      clearPinMessage(true);
      syncPinUi();
      return;
    }
    if (key === 'clear') {
      state.pin = '';
      clearPinMessage(true);
      syncPinUi();
      return;
    }
    if (!/^\d$/.test(String(key)) || state.pin.length >= len) return;

    clearPinMessage(true);
    state.pin += String(key);
    syncPinUi();

    if (state.pin.length === len) {
      state.busy = true;
      syncPinUi();
      var routeAtSubmit = state.route;
      var pinAtSubmit = state.pin;
      /* Court délai : le dernier point s'affiche avant la vérification */
      window.setTimeout(function () { submitPin(routeAtSubmit, pinAtSubmit); }, 140);
    }
  }

  function submitPin(routeAtSubmit, pinAtSubmit) {
    /* La route ou la saisie a changé pendant le délai : on abandonne */
    if (state.route !== routeAtSubmit || state.pin !== pinAtSubmit) return;
    var current = ROUTES[routeAtSubmit];
    if (!current || !ROUTES[routeAtSubmit].protected) { state.busy = false; return; }

    var len = pinLen();
    var pin = state.pin;
    if (pin.length !== len) { state.busy = false; syncPinUi(); return; }

    var ok = DB.auth.verifyPin(current.role, pin);
    state.busy = false;

    if (ok) {
      state.attempts[current.role] = 0;
      state.pin = '';
      unlock(current);
      return;
    }

    /* --- PIN incorrect --- */
    var sec = DB.getSetting('security') || {};
    var maxAttempts = Math.max(1, Number(sec.max_attempts) || 5);
    var cooldownSec = Math.max(5, Number(sec.cooldown_seconds) || 30);
    state.attempts[current.role] = (state.attempts[current.role] || 0) + 1;
    var attempt = state.attempts[current.role];

    DB.audit.log({
      actor: 'systeme', action: 'auth.failed', entity: 'security', entity_id: current.actor,
      details: 'PIN incorrect pour l’espace ' + current.label + ' (tentative ' + attempt + '/' + maxAttempts + ').',
      meta: { role: current.role, attempt: attempt }
    });

    state.busy = true;
    dom.pinDots.classList.add('is-error');
    dom.pinCard.classList.remove('is-shaking');
    void dom.pinCard.offsetWidth; /* relance l'animation */
    dom.pinCard.classList.add('is-shaking');
    syncPinUi();

    if (attempt >= maxAttempts) {
      DB.audit.log({
        actor: 'systeme', action: 'auth.cooldown', entity: 'security', entity_id: current.actor,
        details: 'Saisie suspendue ' + cooldownSec + ' s après ' + maxAttempts + ' PIN erronés (' + current.label + ').',
        meta: { role: current.role, seconds: cooldownSec }
      });
      startCooldown(current.role, cooldownSec);
    } else {
      var restants = maxAttempts - attempt;
      dom.pinError.textContent = 'PIN incorrect. Il vous reste ' + restants + ' essai' + (restants > 1 ? 's' : '') + '.';
      dom.pinError.classList.remove('is-info');
    }

    window.setTimeout(function () {
      if (state.route !== routeAtSubmit) return;
      state.pin = '';
      state.busy = false;
      dom.pinDots.classList.remove('is-error');
      dom.pinCard.classList.remove('is-shaking');
      syncPinUi();
    }, 480);
  }

  function startCooldown(role, seconds, untilArg) {
    if (state.cooldownTimer) { window.clearInterval(state.cooldownTimer); state.cooldownTimer = null; }
    var until = untilArg || state.cooldownUntil[role] || (Date.now() + (Number(seconds) || 30) * 1000);
    state.cooldownUntil[role] = until;

    function tick() {
      var left = Math.ceil((until - Date.now()) / 1000);
      var current = ROUTES[state.route];
      var visible = !!(current && current.protected && current.role === role && !dom.pinScreen.hidden);

      if (left <= 0) {
        if (state.cooldownTimer) { window.clearInterval(state.cooldownTimer); state.cooldownTimer = null; }
        state.cooldownUntil[role] = 0;
        state.attempts[role] = 0;
        if (visible) {
          dom.pinError.textContent = 'Vous pouvez réessayer.';
          dom.pinError.classList.add('is-info');
          syncPinUi();
        }
        return;
      }
      if (visible) {
        dom.pinError.textContent = 'Trop de tentatives. Réessayez dans ' + left + ' s.';
        dom.pinError.classList.remove('is-info');
        syncPinUi();
      }
    }
    tick();
    state.cooldownTimer = window.setInterval(tick, 250);
  }

  /* ------------------------------------------------------------------ *
   * 8. Déverrouillage / verrouillage
   * ------------------------------------------------------------------ */
  function unlock(current) {
    if (!isUnlocked(current.role)) state.unlocked.push(current.role);
    writeSession();
    state.attempts[current.role] = 0;
    clearPinMessage(true);
    dom.pinCard.classList.remove('is-shaking');

    DB.audit.log({
      actor: current.actor, action: 'auth.unlock', entity: 'security', entity_id: current.actor,
      details: 'Espace ' + current.label + ' déverrouillé par code PIN.',
      meta: { role: current.role }
    });

    render(null, true);
    showToast('Espace ' + current.label + ' déverrouillé');
    try { dom.main.focus({ preventScroll: true }); } catch (e) { /* ignoré */ }
  }

  function lockCurrent(reason) {
    var current = ROUTES[state.route];
    if (!current || !current.protected || !isUnlocked(current.role)) return;

    state.unlocked = state.unlocked.filter(function (r) { return r !== current.role; });
    writeSession();
    disarmIdleLock();

    var auto = reason === 'idle';
    DB.audit.log({
      actor: current.actor, action: auto ? 'auth.auto_lock' : 'auth.lock', entity: 'security', entity_id: current.actor,
      details: 'Espace ' + current.label + ' verrouillé' + (auto ? ' automatiquement après inactivité.' : ' manuellement.'),
      meta: { role: current.role, reason: reason || 'manual' }
    });

    state.pin = '';
    state.busy = false;
    clearPinMessage(true);
    dom.pinCard.classList.remove('is-shaking');

    render(null, true);
    showToast(auto ? 'Session verrouillée pour inactivité' : 'Espace ' + current.label + ' verrouillé');

    window.setTimeout(function () {
      if (ROLE_TO_ROUTE[current.role] === state.route && !dom.pinScreen.hidden) {
        try { dom.pinTitle.focus({ preventScroll: true }); } catch (e) { /* ignoré */ }
      }
    }, 60);
  }

  /* ------------------------------------------------------------------ *
   * 9. Événements
   * ------------------------------------------------------------------ */
  function bindEvents() {
    window.addEventListener('hashchange', function () {
      var before = state.route;
      render();
      if (before !== state.route) window.scrollTo(0, 0);
    });

    dom.lockBtn.addEventListener('click', function () { lockCurrent('manual'); });
    dom.pinExitBtn.addEventListener('click', function () { navigate('client'); });

    dom.pinKeypad.addEventListener('click', function (event) {
      var target = event.target;
      var btn = target && target.closest ? target.closest('[data-key]') : null;
      if (!btn || dom.pinKeypad.classList.contains('is-disabled')) return;
      handleKey(btn.getAttribute('data-key'));
    });

    document.addEventListener('keydown', function (event) {
      noteActivity();
      if (dom.pinScreen.hidden) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;

      if (/^\d$/.test(event.key)) {
        handleKey(event.key);
        event.preventDefault();
      } else if (event.key === 'Backspace') {
        handleKey('back');
        event.preventDefault();
      } else if (event.key === 'Escape') {
        handleKey('clear');
      } else if (event.key === 'Enter') {
        var current = ROUTES[state.route];
        if (current && current.protected && state.pin.length === pinLen() && !state.busy && Date.now() >= (state.cooldownUntil[current.role] || 0)) {
          state.busy = true;
          syncPinUi();
          submitPin(state.route, state.pin);
          event.preventDefault();
        }
      }
    });

    ['pointerdown', 'touchstart', 'scroll'].forEach(function (evt) {
      window.addEventListener(evt, noteActivity, { passive: true });
    });
  }

  /* ------------------------------------------------------------------ *
   * 10. État de la coquille (pied de page, WhatsApp, version)
   * ------------------------------------------------------------------ */
  function updateShellStatus() {
    var stats = DB.stats.overview();
    if (stats.persistent) {
      dom.dbStatus.textContent = 'Base locale prête · ' + stats.bookings + ' réservations · ' +
        stats.transactions + ' transactions · ' + stats.expenses + ' dépenses';
    } else {
      dom.dbDot.classList.add('is-memory');
      dom.dbStatus.textContent = 'Mode mémoire (stockage local indisponible) · ' + stats.bookings + ' réservations';
    }
    dom.appVersion.textContent = 'v0.' + DB.VERSION;

    var venue = DB.getSetting('venue') || {};
    var vName = venue.name || "Complexe Sportif D'Batdis";
    var vCity = venue.city || 'Keur Massar Nord';
    var vZone = venue.zone || 'Zone de recasement';
    var vWa = venue.whatsapp || '221779027878';
    var vDisplay = venue.whatsapp_display || '+221 77 902 78 78';
    if (dom.whatsappLink) {
      dom.whatsappLink.href = 'https://wa.me/' + vWa;
      dom.whatsappLink.setAttribute('aria-label', 'Contacter ' + vName + ' sur WhatsApp au ' + vDisplay);
      dom.whatsappLink.title = 'WhatsApp · ' + vDisplay;
    }
    var brandName = document.getElementById('brand-name');
    if (brandName) brandName.textContent = vName;
    var brandLoc = document.getElementById('brand-location');
    if (brandLoc) brandLoc.textContent = vCity + ' · ' + vZone;
    var brandLink = document.getElementById('brand-link');
    if (brandLink) brandLink.setAttribute('aria-label', 'DFA — ' + vName + ', retour à l’espace client');
    var currentRoute = ROUTES[state.route];
    if (currentRoute) document.title = currentRoute.label + ' · DFA ERP — ' + vName;
  }

  /* ------------------------------------------------------------------ *
   * 10 bis. Espace Client (Étape 2) — créneaux, réservation, ticket
   * ------------------------------------------------------------------ */
  var Client = (function () {
    var view = null;
    var modalEl = null;
    var dialogEl = null;
    var modalBodyEl = null;
    var state = {
      rendered: false,
      date: null,
      formSlot: null,
      ticket: null,
      results: null,
      lastFocus: null,
      submitting: false
    };

    var STATUS = {
      en_attente: { label: 'En attente d’avance', tone: 'en_attente' },
      confirme: { label: 'Confirmé', tone: 'confirme' },
      paye_total: { label: 'Payé', tone: 'paye_total' },
      annule: { label: 'Annulé', tone: 'annule' }
    };
    var SLOT_LABELS = { free: 'Libre', pending: 'En attente d’avance', confirmed: 'Confirmé', paid: 'Payé', past: 'Passé' };
    var SLOT_ICONS = { free: 'circle-check', pending: 'hourglass', confirmed: 'lock', paid: 'badge-check', past: 'clock' };
    var SLOT_TITLES = { pending: 'En attente de validation de l’avance', confirmed: 'Créneau déjà réservé', paid: 'Créneau déjà payé', past: 'Créneau passé' };
    var ADVANCE_MODES = [
      { value: 'wave', label: 'Wave', icon: 'waves' },
      { value: 'orange_money', label: 'Orange Money', icon: 'smartphone' },
      { value: 'espece', label: 'Sur place', icon: 'hand-coins' }
    ];
    var REF_CONFIG = {
      wave: { label: 'Référence de la transaction Wave', required: true, placeholder: 'Ex. WAVE-778812', hint: 'Référence affichée dans votre application Wave après le transfert de l’avance.' },
      orange_money: { label: 'Référence de la transaction Orange Money', required: true, placeholder: 'Ex. OM-456789', hint: 'Référence affichée dans votre application Orange Money après le transfert de l’avance.' },
      espece: { label: 'Référence (facultative)', required: false, placeholder: 'Facultatif', hint: 'Vous réglerez l’avance sur place, à l’accueil, avant le créneau.' }
    };

    /* ---------- Utilitaires ---------- */
    function esc(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    function dateObj(iso) {
      var p = String(iso || '').split('-');
      if (p.length !== 3) return null;
      return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    }
    function shortDate(iso) {
      var d = dateObj(iso);
      if (!d) return String(iso || '');
      try {
        return new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }).format(d);
      } catch (e) {
        var days = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
        var months = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
        return days[d.getDay()] + ' ' + d.getDate() + ' ' + months[d.getMonth()];
      }
    }
    function money(value) { return DB.format.money(value); }
    function statusInfo(status) { return STATUS[status] || STATUS.en_attente; }
    function statusPill(status) {
      var info = statusInfo(status);
      return '<span class="status-pill status-pill--' + info.tone + '">' + esc(info.label) + '</span>';
    }
    function advanceAmount() {
      var cfg = DB.getSetting('pricing') || {};
      var n = Number(cfg.default_advance);
      return isFinite(n) && n > 0 ? n : 10000;
    }
    function pricingSlots() {
      var cfg = DB.getSetting('pricing') || {};
      var s = cfg.slots || {};
      return {
        dayStart: (s.day && s.day.start) || '08:00', dayEnd: (s.day && s.day.end) || '18:00',
        eveningStart: (s.evening && s.evening.start) || '18:00', eveningEnd: (s.evening && s.evening.end) || '00:00'
      };
    }
    function quickDates() {
      var today = DB.format.today();
      var d = dateObj(today);
      var dow = d ? d.getDay() : 1;
      var weekend = (dow === 0 || dow === 6) ? today : DB.format.addDays(today, 6 - dow);
      return [
        { key: 'today', label: 'Aujourd’hui', date: today },
        { key: 'tomorrow', label: 'Demain', date: DB.format.addDays(today, 1) },
        { key: 'plus2', label: '+2j', date: DB.format.addDays(today, 2) },
        { key: 'weekend', label: 'Ce week-end', date: weekend }
      ];
    }
    function ensureDate() {
      var today = DB.format.today();
      if (!state.date || !/^\d{4}-\d{2}-\d{2}$/.test(state.date) || state.date < today) state.date = today;
      return state.date;
    }

    /* ---------- Squelette de la vue ---------- */
    function rateCardsHtml() {
      var cfg = DB.getSetting('pricing') || {};
      var groups = cfg.day_groups ? Object.keys(cfg.day_groups) : ['lun-jeu', 'ven-sam', 'dim'];
      var labels = cfg.group_labels || {};
      var rates = cfg.rates || {};
      var sl = pricingSlots();
      return groups.map(function (g) {
        var r = rates[g] || {};
        return '<article class="rate-card" data-group="' + esc(g) + '">' +
            '<h3 class="rate-card__title"><span>' + esc(labels[g] || g) + '</span><span class="rate-card__tag">Votre date</span></h3>' +
            '<p class="rate-card__row"><span>Journée ' + esc(DB.format.slot(sl.dayStart, sl.dayEnd)) + '</span><strong>' + esc(money(r.day || 0)) + '</strong></p>' +
            '<p class="rate-card__row"><span>Soirée ' + esc(DB.format.slot(sl.eveningStart, sl.eveningEnd)) + '</span><strong>' + esc(money(r.evening || 0)) + '</strong></p>' +
          '</article>';
      }).join('');
    }

    function skeletonHtml() {
      var quick = quickDates();
      var chips = quick.map(function (q) {
        return '<button type="button" class="date-chip" data-client-action="pick-date" data-date="' + esc(q.date) + '" aria-pressed="false">' +
            '<span class="date-chip__label">' + esc(q.label) + '</span>' +
            '<span class="date-chip__date">' + esc(shortDate(q.date)) + '</span>' +
          '</button>';
      }).join('');
      var adv = advanceAmount();
      var venue = DB.getSetting('venue') || {};
      return '' +
        '<div class="client">' +
          '<section class="client-hero" aria-labelledby="client-hero-title">' +
            '<p class="client-eyebrow"><i data-lucide="sparkles" aria-hidden="true"></i><span>Espace Client · Réservation en ligne</span></p>' +
            '<h1 id="client-hero-title" class="client-hero__title">Votre terrain synthétique, <span>réservé en 1 minute.</span></h1>' +
            '<p class="client-hero__text">Choisissez votre créneau, déclarez votre avance (Wave, Orange Money ou sur place) et recevez votre ticket <strong>DFA</strong> à présenter à l’accueil.</p>' +
            '<ul class="client-hero__facts">' +
              '<li><i data-lucide="map-pin" aria-hidden="true"></i><span>' + esc((venue.city || 'Keur Massar Nord') + ' · ' + (venue.zone || 'Zone de recasement')) + '</span></li>' +
              '<li><i data-lucide="clock" aria-hidden="true"></i><span>Tous les jours · 08h – 00h</span></li>' +
              '<li><i data-lucide="wallet" aria-hidden="true"></i><span>Avance ' + esc(money(adv)) + '</span></li>' +
            '</ul>' +
          '</section>' +
          '<section class="client-card" aria-labelledby="client-rates-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Tarifs officiels</p><h2 id="client-rates-title" class="client-card__title">Nos tarifs par heure</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="ticket" aria-hidden="true"></i>1 créneau = 1 h</span>' +
            '</header>' +
            '<div class="rates-grid">' + rateCardsHtml() + '</div>' +
            '<p class="client-hint client-rates__note"><i data-lucide="info" aria-hidden="true"></i><span>Avance à la réservation : ' + esc(money(adv)) + '. Le solde se règle sur place avant le début du créneau.</span></p>' +
          '</section>' +
          '<section class="client-card client-booking" id="client-booking" aria-labelledby="client-booking-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Étape 1 · Choisir un créneau</p><h2 id="client-booking-title" class="client-card__title" tabindex="-1">Réserver un terrain</h2></div>' +
              '<span class="client-live"><span class="client-live__dot" aria-hidden="true"></span>Disponibilités en direct</span>' +
            '</header>' +
            '<div class="client-datebar">' +
              '<div class="date-chips" id="client-quick-dates" role="group" aria-label="Raccourcis de date">' + chips + '</div>' +
              '<div class="client-datepick">' +
                '<button type="button" class="date-nav" data-client-action="prev-day" aria-label="Jour précédent"><i data-lucide="chevron-left" aria-hidden="true"></i><span class="icon-fallback" aria-hidden="true">‹</span></button>' +
                '<label class="date-field" for="client-date-input">' +
                  '<span class="date-field__label">Autre date</span>' +
                  '<input type="date" id="client-date-input" class="date-field__input" aria-label="Choisir une autre date">' +
                '</label>' +
                '<button type="button" class="date-nav" data-client-action="next-day" aria-label="Jour suivant"><i data-lucide="chevron-right" aria-hidden="true"></i><span class="icon-fallback" aria-hidden="true">›</span></button>' +
              '</div>' +
            '</div>' +
            '<div id="client-price" class="client-price" aria-live="polite"></div>' +
            '<div id="client-slots" class="client-slots"></div>' +
          '</section>' +
          '<section class="client-card" id="client-find" aria-labelledby="client-find-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Déjà réservé ?</p><h2 id="client-find-title" class="client-card__title">Retrouver mon ticket</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="calendar-search" aria-hidden="true"></i>Reçu</span>' +
            '</header>' +
            '<form id="client-search-form" class="client-search" role="search" novalidate>' +
              '<label class="sr-only" for="client-search-input">Numéro de téléphone ou code ticket</label>' +
              '<div class="client-search__field">' +
                '<i data-lucide="search" aria-hidden="true"></i>' +
                '<input id="client-search-input" name="q" type="search" inputmode="text" autocomplete="off" maxlength="40" placeholder="Téléphone (77 123 45 67) ou code DFA-XXXX" aria-describedby="client-search-hint">' +
              '</div>' +
              '<button type="submit" class="btn btn--pitch"><i data-lucide="calendar-search" aria-hidden="true"></i><span>Rechercher</span></button>' +
            '</form>' +
            '<p id="client-search-hint" class="client-hint">Saisissez le numéro de téléphone utilisé lors de la réservation ou le code de votre ticket (ex. DFA-8AMW).</p>' +
            '<div id="client-results" class="client-results" aria-live="polite"></div>' +
          '</section>' +
        '</div>';
    }

    /* ---------- Tarif du jour, créneaux & états ---------- */
    function renderPrice() {
      var box = view.querySelector('#client-price');
      if (!box) return;
      var date = ensureDate();
      var cfg = DB.getSetting('pricing') || {};
      var group = DB.pricing.groupForDate(date, cfg);
      var label = (cfg.group_labels && cfg.group_labels[group]) || group;
      var dayRate = DB.pricing.rateFor(date, 'day', cfg);
      var eveningRate = DB.pricing.rateFor(date, 'evening', cfg);
      var adv = advanceAmount();
      var sl = pricingSlots();
      var dayRest = Math.max(0, dayRate - Math.min(adv, dayRate));
      var eveningRest = Math.max(0, eveningRate - Math.min(adv, eveningRate));
      box.innerHTML = '' +
        '<div class="client-price__top">' +
          '<div>' +
            '<p class="client-price__day">' + esc(DB.format.date(date)) + '</p>' +
            '<p class="client-price__group">Tarif ' + esc(label) + ' · 1 créneau = 1 heure</p>' +
          '</div>' +
          '<span class="client-price__advance"><i data-lucide="wallet" aria-hidden="true"></i><span>Avance ' + esc(money(adv)) + '</span></span>' +
        '</div>' +
        '<div class="price-rates">' +
          '<div class="price-rate"><span>Journée · ' + esc(DB.format.slot(sl.dayStart, sl.dayEnd)) + '</span><strong>' + esc(money(dayRate)) + '</strong><small>Solde sur place : ' + esc(money(dayRest)) + '</small></div>' +
          '<div class="price-rate"><span>Soirée · ' + esc(DB.format.slot(sl.eveningStart, sl.eveningEnd)) + '</span><strong>' + esc(money(eveningRate)) + '</strong><small>Solde sur place : ' + esc(money(eveningRest)) + '</small></div>' +
        '</div>' +
        '<p class="client-price__note"><i data-lucide="info" aria-hidden="true"></i><span>Déclarez votre avance de ' + esc(money(adv)) + ' ; le gérant la vérifie et confirme votre créneau. Le solde se règle sur place.</span></p>';
    }

    function slotButtonHtml(slot) {
      var status = SLOT_LABELS[slot.status] ? slot.status : 'pending';
      var label = SLOT_LABELS[status];
      var icon = SLOT_ICONS[status] || 'hourglass';
      var adv = Math.min(advanceAmount(), slot.price);
      var rest = Math.max(0, slot.price - adv);
      var aria;
      if (status === 'free') {
        aria = slot.label + ', libre, ' + money(slot.price) + ', avance ' + money(adv) + ', solde ' + money(rest) + ' sur place. Réserver ce créneau.';
      } else if (status === 'past') {
        aria = slot.label + ', créneau passé.';
      } else {
        aria = slot.label + ', ' + label + ', indisponible.';
      }
      var attrs = 'type="button" class="slot slot--' + status + '" data-client-action="pick-slot"' +
        ' data-start="' + esc(slot.start) + '" data-end="' + esc(slot.end) + '" data-period="' + esc(slot.period) + '"' +
        ' data-price="' + esc(slot.price) + '" aria-label="' + esc(aria) + '"' +
        (SLOT_TITLES[status] ? ' title="' + esc(SLOT_TITLES[status]) + '"' : '') +
        (status === 'free' ? '' : ' disabled');
      return '<button ' + attrs + '>' +
          '<span class="slot__time">' + esc(slot.label) + '</span>' +
          '<span class="slot__price">' + esc(money(slot.price)) + '</span>' +
          '<span class="slot__state"><i data-lucide="' + icon + '" aria-hidden="true"></i><span>' + esc(label) + '</span></span>' +
        '</button>';
    }

    function renderSlots() {
      var box = view.querySelector('#client-slots');
      if (!box) return;
      var date = ensureDate();
      var slots = DB.availability.slotsForDate(date);
      var adv = advanceAmount();
      var sl = pricingSlots();
      function groupHtml(period, title, range, id) {
        var list = slots.filter(function (s) { return s.period === period; });
        if (!list.length) return '';
        return '<div class="slot-group" role="group" aria-labelledby="' + id + '">' +
            '<div class="slot-group__head">' +
              '<h3 class="slot-group__title" id="' + id + '">' + esc(title) + ' <span>' + esc(range) + '</span></h3>' +
              '<span class="slot-group__rate">' + esc(money(list[0].price)) + ' / h</span>' +
            '</div>' +
            '<div class="slot-grid">' + list.map(slotButtonHtml).join('') + '</div>' +
          '</div>';
      }
      var legend = '<ul class="slot-legend" aria-label="Légende des créneaux">' +
          '<li><span class="slot-dot slot-dot--free" aria-hidden="true"></span>Libre · cliquable</li>' +
          '<li><span class="slot-dot slot-dot--pending" aria-hidden="true"></span>En attente d’avance · bloqué</li>' +
          '<li><span class="slot-dot slot-dot--confirmed" aria-hidden="true"></span>Confirmé / Payé · verrouillé</li>' +
          '<li><span class="slot-dot slot-dot--past" aria-hidden="true"></span>Passé</li>' +
        '</ul>';
      var dayHtml = groupHtml('day', 'Journée', DB.format.slot(sl.dayStart, sl.dayEnd), 'slots-day-title');
      var eveHtml = groupHtml('evening', 'Soirée', DB.format.slot(sl.eveningStart, sl.eveningEnd), 'slots-evening-title');
      if (!dayHtml && !eveHtml) {
        box.innerHTML = '<p class="client-empty">Aucun créneau disponible pour cette date. Choisissez une autre date.</p>';
        return;
      }
      box.innerHTML = legend + dayHtml + eveHtml +
        '<p class="client-hint client-slots__hint"><i data-lucide="info" aria-hidden="true"></i><span>Chaque créneau dure 1 heure. Avance : ' + esc(money(adv)) + ' · le solde est réglé sur place.</span></p>';
    }

    function syncDateUi() {
      var date = ensureDate();
      var today = DB.format.today();
      var input = view.querySelector('#client-date-input');
      if (input) {
        input.min = today;
        if (input.value !== date) input.value = date;
      }
      var chips = view.querySelectorAll('.date-chip');
      Array.prototype.forEach.call(chips, function (chip) {
        var active = chip.getAttribute('data-date') === date;
        chip.classList.toggle('is-active', active);
        chip.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      var prev = view.querySelector('[data-client-action="prev-day"]');
      if (prev) prev.disabled = date <= today;
      var group = DB.pricing.groupForDate(date);
      var cards = view.querySelectorAll('.rate-card');
      Array.prototype.forEach.call(cards, function (card) {
        card.classList.toggle('is-current', card.getAttribute('data-group') === group);
      });
    }

    function renderAll() {
      ensureDate();
      state.results = null;
      state.formSlot = null;
      state.ticket = null;
      view.innerHTML = skeletonHtml();
      renderPrice();
      renderSlots();
      syncDateUi();
      refreshIcons();
    }

    function refreshAvailability() {
      if (!view || !state.rendered) return;
      ensureDate();
      renderPrice();
      renderSlots();
      syncDateUi();
      refreshIcons();
    }

    /* ---------- Modale : ouverture / fermeture / focus ---------- */
    function isModalOpen() { return !!(modalEl && !modalEl.hidden && state.modal); }

    function focusableIn(container) {
      var nodes = container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
      var out = [];
      Array.prototype.forEach.call(nodes, function (el) {
        if (el.closest('[hidden]')) return;
        var cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return;
        out.push(el);
      });
      return out;
    }

    function focusEl(el) {
      if (!el) return;
      try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* ignoré */ } }
    }

    function openModal(mode, html, focusTarget) {
      if (!modalEl) return;
      if (!isModalOpen()) state.lastFocus = document.activeElement;
      state.modal = mode;
      modalBodyEl.innerHTML = html;
      modalEl.hidden = false;
      document.body.classList.add('modal-open');
      var app = document.getElementById('app');
      if (app) app.setAttribute('aria-hidden', 'true');
      refreshIcons();
      window.setTimeout(function () {
        if (!isModalOpen()) return;
        var target = null;
        if (focusTarget === 'dialog') target = dialogEl;
        else if (focusTarget) target = modalBodyEl.querySelector(focusTarget);
        if (!target) {
          var list = focusableIn(dialogEl);
          target = list.length ? list[0] : dialogEl;
        }
        focusEl(target);
      }, 30);
    }

    function closeModal(silent) {
      if (!modalEl || !isModalOpen()) return;
      var wasMode = state.modal;
      state.modal = null;
      modalEl.hidden = true;
      modalBodyEl.innerHTML = '';
      document.body.classList.remove('modal-open', 'is-printing-ticket');
      var app = document.getElementById('app');
      if (app) app.removeAttribute('aria-hidden');
      if (wasMode === 'form') state.formSlot = null;
      state.ticket = null;
      var last = state.lastFocus;
      state.lastFocus = null;
      if (silent) return;
      if (last && last !== document.body && last !== document.documentElement && document.body.contains(last) && !last.disabled && typeof last.focus === 'function') {
        focusEl(last);
      } else {
        var heading = view ? view.querySelector('#client-booking-title') : null;
        focusEl(heading);
      }
    }

    /* ---------- Formulaire de réservation ---------- */
    function formHtml(slot) {
      var date = state.date;
      var adv = Math.min(advanceAmount(), slot.price);
      var rest = Math.max(0, slot.price - adv);
      var modes = ADVANCE_MODES.map(function (m, i) {
        return '<label class="advance-opt">' +
            '<input type="radio" name="advance_mode" value="' + m.value + '"' + (i === 0 ? ' checked' : '') + '>' +
            '<span class="advance-opt__body"><i data-lucide="' + m.icon + '" aria-hidden="true"></i><span>' + esc(m.label) + '</span></span>' +
          '</label>';
      }).join('');
      var refCfg = REF_CONFIG.wave;
      return '' +
        '<header class="modal__head">' +
          '<p class="client-step">Étape 2 · Finaliser</p>' +
          '<h2 id="client-modal-title" class="modal__title">Votre réservation</h2>' +
          '<p class="modal__subtitle">' + esc(DB.format.date(date)) + ' · ' + esc(slot.label) + '</p>' +
        '</header>' +
        '<div class="booking-recap" aria-label="Récapitulatif du créneau">' +
          '<div class="booking-recap__when">' +
            '<span class="booking-recap__time">' + esc(slot.label) + '</span>' +
            '<span class="booking-recap__date">' + esc(DB.format.date(date)) + '</span>' +
          '</div>' +
          '<div class="booking-recap__money">' +
            '<div><span>Tarif</span><strong>' + esc(money(slot.price)) + '</strong></div>' +
            '<div><span>Avance</span><strong>' + esc(money(adv)) + '</strong></div>' +
            '<div><span>Sur place</span><strong>' + esc(money(rest)) + '</strong></div>' +
          '</div>' +
        '</div>' +
        '<form id="client-booking-form" class="booking-form" novalidate autocomplete="off">' +
          '<div class="field">' +
            '<label for="cb-name">Nom complet ou équipe <span class="field__req" aria-hidden="true">*</span></label>' +
            '<input id="cb-name" name="client_name" type="text" maxlength="80" autocomplete="name" placeholder="Ex. Dakar United / Moussa Diop" required aria-describedby="cb-name-err">' +
            '<p class="field__error" id="cb-name-err" role="alert" hidden></p>' +
          '</div>' +
          '<div class="field">' +
            '<label for="cb-phone">Téléphone (Sénégal) <span class="field__req" aria-hidden="true">*</span></label>' +
            '<div class="phone-input"><span class="phone-input__prefix" aria-hidden="true">+221</span>' +
              '<input id="cb-phone" name="client_phone" type="tel" inputmode="numeric" maxlength="20" autocomplete="tel-national" placeholder="77 123 45 67" required aria-describedby="cb-phone-hint cb-phone-err">' +
            '</div>' +
            '<p class="field__hint" id="cb-phone-hint">Mobile sénégalais : 70, 75, 76, 77 ou 78, puis 7 chiffres.</p>' +
            '<p class="field__error" id="cb-phone-err" role="alert" hidden></p>' +
          '</div>' +
          '<fieldset class="field field--fieldset">' +
            '<legend>Mode d’avance <span class="field__req" aria-hidden="true">*</span></legend>' +
            '<div class="advance-options">' + modes + '</div>' +
            '<p class="field__hint" id="cb-advance-hint">L’avance de ' + esc(money(adv)) + ' est versée par Wave, Orange Money ou réglée sur place.</p>' +
          '</fieldset>' +
          '<div class="field" id="cb-ref-field">' +
            '<label for="cb-ref" id="cb-ref-label">' + esc(refCfg.label) + ' <span class="field__req" id="cb-ref-req" aria-hidden="true">*</span></label>' +
            '<input id="cb-ref" name="advance_ref" type="text" maxlength="40" autocomplete="off" placeholder="' + esc(refCfg.placeholder) + '" aria-describedby="cb-ref-hint cb-ref-err">' +
            '<p class="field__hint" id="cb-ref-hint">' + esc(refCfg.hint) + '</p>' +
            '<p class="field__error" id="cb-ref-err" role="alert" hidden></p>' +
          '</div>' +
          '<div class="booking-disclaimer"><i data-lucide="shield-check" aria-hidden="true"></i><p>Votre créneau est bloqué <strong>en attente d’avance</strong> dès l’envoi. Le gérant le confirme après vérification.</p></div>' +
          '<div id="cb-form-error" class="form-error" role="alert" hidden></div>' +
          '<div class="modal__actions">' +
            '<button type="button" class="btn btn--ghost" data-client-action="close-modal">Annuler</button>' +
            '<button type="submit" class="btn btn--volt" id="cb-submit"><i data-lucide="ticket" aria-hidden="true"></i><span id="cb-submit-label">Envoyer ma demande</span></button>' +
          '</div>' +
        '</form>';
    }

    function applyAdvanceMode(mode) {
      var cfg = REF_CONFIG[mode] || REF_CONFIG.wave;
      if (!modalBodyEl) return;
      var label = modalBodyEl.querySelector('#cb-ref-label');
      var input = modalBodyEl.querySelector('#cb-ref');
      var hint = modalBodyEl.querySelector('#cb-ref-hint');
      var err = modalBodyEl.querySelector('#cb-ref-err');
      if (label) label.innerHTML = esc(cfg.label) + ' <span class="field__req" id="cb-ref-req" aria-hidden="true">' + (cfg.required ? '*' : '') + '</span>';
      if (input) {
        input.placeholder = cfg.placeholder;
        input.required = cfg.required;
        input.setAttribute('aria-required', cfg.required ? 'true' : 'false');
        input.removeAttribute('aria-invalid');
      }
      if (hint) hint.textContent = cfg.hint;
      if (err) { err.textContent = ''; err.hidden = true; }
    }

    function setError(input, errEl, message) {
      if (errEl) { errEl.textContent = message || ''; errEl.hidden = !message; }
      if (input) {
        if (message) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
      }
    }

    function formatPhoneDigits(value) {
      var digits = String(value == null ? '' : value).replace(/\D/g, '');
      if (digits.indexOf('00') === 0) digits = digits.slice(2);
      if (digits.indexOf('221') === 0 && digits.length > 9) digits = digits.slice(3);
      digits = digits.slice(0, 9);
      var out = digits.slice(0, 2);
      if (digits.length > 2) out += ' ' + digits.slice(2, 5);
      if (digits.length > 5) out += ' ' + digits.slice(5, 7);
      if (digits.length > 7) out += ' ' + digits.slice(7, 9);
      return out;
    }

    function showFormError(message, withChangeSlot) {
      var box = modalBodyEl ? modalBodyEl.querySelector('#cb-form-error') : null;
      if (!box) return;
      box.innerHTML = esc(message) + (withChangeSlot ? ' <button type="button" class="link-btn" data-client-action="change-slot">Choisir un autre créneau</button>' : '');
      box.hidden = false;
    }

    function clearFormError() {
      var box = modalBodyEl ? modalBodyEl.querySelector('#cb-form-error') : null;
      if (box) { box.hidden = true; box.innerHTML = ''; }
    }

    function markUnavailable(message) {
      showFormError(message, true);
      var submit = modalBodyEl ? modalBodyEl.querySelector('#cb-submit') : null;
      var label = modalBodyEl ? modalBodyEl.querySelector('#cb-submit-label') : null;
      if (submit) submit.disabled = true;
      if (label) label.textContent = 'Créneau indisponible';
      refreshAvailability();
    }

    /* ---------- Ticket numérique ---------- */
    function ticketFigures(b) {
      var total = Math.max(0, Number(b.amount) || 0);
      var declared = b.declared_advance != null ? Math.max(0, Number(b.declared_advance) || 0)
        : Math.max(0, Number(b.advance_due) || 0);
      var paid = Math.max(0, Number(b.amount_paid) || 0);
      if (b.status === 'annule') return { total: total, declared: declared, paid: paid, remaining: 0 };
      if (b.status === 'en_attente') return { total: total, declared: declared, paid: paid, remaining: Math.max(0, total - declared) };
      return { total: total, declared: declared, paid: paid, remaining: Math.max(0, total - paid) };
    }

    function venueWhatsApp() {
      var venue = DB.getSetting('venue') || {};
      var digits = String(venue.whatsapp || '221779027878').replace(/\D/g, '');
      return digits || '221779027878';
    }

    function ticketMessage(b) {
      var f = ticketFigures(b);
      var mode = b.advance_mode && DB.LABELS.advanceMode[b.advance_mode] ? DB.LABELS.advanceMode[b.advance_mode] : null;
      var lines = [
        'Bonjour Complexe Sportif D\'Batdis, je confirme ma réservation ' + (b.ticket_code || b.reference || '') + ' :',
        '• Client : ' + (b.client_name || ''),
        '• Téléphone : ' + (b.client_phone || ''),
        '• Date : ' + DB.format.date(b.date),
        '• Créneau : ' + DB.format.slot(b.start_time, b.end_time),
        '• Tarif total : ' + money(f.total),
        '• Avance déclarée : ' + money(f.declared) + (mode ? ' via ' + mode : '') + (b.advance_ref ? ' (réf. ' + b.advance_ref + ')' : ''),
        '• Solde restant : ' + money(f.remaining),
        'Statut : ' + statusInfo(b.status).label + '. Merci de me confirmer la bonne réception.'
      ];
      return lines.join('\n');
    }

    function ticketWaUrl(b) {
      return 'https://wa.me/' + venueWhatsApp() + '?text=' + encodeURIComponent(ticketMessage(b));
    }

    function ticketNote(b, f) {
      if (b.status === 'annule') return 'Cette réservation a été annulée. Contactez le complexe sur WhatsApp pour toute question.';
      if (b.status === 'en_attente') return 'Présentez ce code à l’accueil. Votre créneau est bloqué en attente de la validation de votre avance par le gérant.';
      if (b.status === 'paye_total') return 'Réservation entièrement payée. Présentez ce code à l’accueil le jour du créneau.';
      return 'Avance reçue et créneau confirmé. Le solde de ' + money(f.remaining) + ' est à régler sur place avant le début du créneau.';
    }

    function ticketHtml(b) {
      var f = ticketFigures(b);
      var mode = b.advance_mode && DB.LABELS.advanceMode[b.advance_mode] ? DB.LABELS.advanceMode[b.advance_mode] : null;
      var code = b.ticket_code || b.reference || b.id;
      var payLabel = b.status === 'paye_total' ? 'Payé intégralement' : (b.status === 'annule' ? '—' : money(f.remaining));
      var paidRow = (b.status === 'confirme' || b.status === 'paye_total')
        ? '<div><dt>Montant réglé</dt><dd>' + esc(money(f.paid)) + '</dd></div>' : '';
      return '' +
        '<h2 id="client-modal-title" class="sr-only">Ticket ' + esc(code) + '</h2>' +
        '<article class="ticket" id="client-ticket" aria-label="Ticket numérique ' + esc(code) + '">' +
          '<div class="ticket__top">' +
            '<div class="ticket__brand">' +
              '<span class="brand-mark brand-mark--sm" aria-hidden="true">DFA</span>' +
              '<div><strong>Complexe Sportif D\'Batdis</strong><span>Keur Massar Nord · Zone de recasement</span></div>' +
            '</div>' +
            statusPill(b.status) +
          '</div>' +
          '<div class="ticket__code"><span>Code ticket</span><strong id="client-ticket-code">' + esc(code) + '</strong></div>' +
          '<div class="ticket__perf" aria-hidden="true"></div>' +
          '<dl class="ticket__grid">' +
            '<div><dt>Client</dt><dd>' + esc(b.client_name || '—') + '</dd></div>' +
            '<div><dt>Téléphone</dt><dd>' + esc(b.client_phone || '—') + '</dd></div>' +
            '<div><dt>Date</dt><dd>' + esc(DB.format.date(b.date)) + '</dd></div>' +
            '<div><dt>Créneau</dt><dd>' + esc(DB.format.slot(b.start_time, b.end_time)) + '</dd></div>' +
            '<div><dt>Tarif total</dt><dd>' + esc(money(f.total)) + '</dd></div>' +
            '<div><dt>Avance déclarée</dt><dd>' + esc(money(f.declared)) + (mode ? ' · ' + esc(mode) : '') + '</dd></div>' +
            paidRow +
            '<div><dt>Solde restant</dt><dd><strong class="ticket__remaining">' + esc(payLabel) + '</strong></dd></div>' +
            '<div><dt>Statut</dt><dd>' + esc(statusInfo(b.status).label) + '</dd></div>' +
          '</dl>' +
          (b.advance_ref ? '<p class="ticket__ref">Référence avance : <strong>' + esc(b.advance_ref) + '</strong></p>' : '') +
          '<p class="ticket__note ticket__note--' + statusInfo(b.status).tone + '">' + esc(ticketNote(b, f)) + '</p>' +
          '<p class="ticket__issued">Émis le ' + esc(DB.format.dateTime(b.created_at)) + ' · Réf. ' + esc(b.reference || b.id) + '</p>' +
        '</article>' +
        '<div class="ticket-actions" data-print-hide>' +
          '<a class="btn btn--wa ticket-actions__wa" href="' + esc(ticketWaUrl(b)) + '" target="_blank" rel="noopener noreferrer"><i data-lucide="message-circle" aria-hidden="true"></i><span>Confirmer sur WhatsApp</span></a>' +
          '<button type="button" class="btn btn--outline" data-client-action="copy-code" data-code="' + esc(code) + '"><i data-lucide="copy" aria-hidden="true"></i><span>Copier le code</span></button>' +
          '<button type="button" class="btn btn--pitch" data-client-action="print-ticket"><i data-lucide="printer" aria-hidden="true"></i><span>Imprimer / PDF</span></button>' +
          '<button type="button" class="btn btn--ghost ticket-actions__close" data-client-action="close-modal"><span>Fermer</span></button>' +
        '</div>';
    }

    function openTicket(bookingOrId) {
      var b = typeof bookingOrId === 'string' ? DB.bookings.get(bookingOrId) : bookingOrId;
      if (!b) { showToast('Ticket introuvable.', 'error'); return; }
      state.ticket = b;
      state.formSlot = null;
      openModal('ticket', ticketHtml(b), 'dialog');
    }

    /* ---------- Validation & envoi de la demande ---------- */
    function failField(input, errEl, message) {
      setError(input, errEl, message);
      focusEl(input);
    }

    function submitBooking() {
      if (state.submitting || !state.formSlot || !modalBodyEl) return;
      var form = modalBodyEl.querySelector('#client-booking-form');
      if (!form) return;
      var nameInput = form.querySelector('#cb-name');
      var phoneInput = form.querySelector('#cb-phone');
      var refInput = form.querySelector('#cb-ref');
      var modeInput = form.querySelector('input[name="advance_mode"]:checked');
      var nameErr = form.querySelector('#cb-name-err');
      var phoneErr = form.querySelector('#cb-phone-err');
      var refErr = form.querySelector('#cb-ref-err');

      setError(nameInput, nameErr, '');
      setError(phoneInput, phoneErr, '');
      setError(refInput, refErr, '');
      clearFormError();

      var name = String(nameInput.value || '').trim().replace(/\s+/g, ' ');
      if (name.length < 2) { failField(nameInput, nameErr, 'Indiquez votre nom complet ou le nom de votre équipe.'); return; }
      if (name.length > 80) { failField(nameInput, nameErr, '80 caractères maximum.'); return; }

      var phone = DB.tickets.normalizePhone(phoneInput.value);
      if (!phone) { failField(phoneInput, phoneErr, 'Numéro sénégalais invalide. Exemple : 77 123 45 67.'); return; }

      var mode = modeInput ? modeInput.value : 'wave';
      if (!DB.LABELS.advanceMode[mode]) { showFormError('Choisissez un mode d’avance.'); return; }

      var ref = String(refInput.value || '').trim();
      if (mode !== 'espece') {
        if (ref.length < 4) { failField(refInput, refErr, 'Indiquez la référence de votre transaction ' + DB.LABELS.advanceMode[mode] + ' (4 caractères minimum).'); return; }
        if (!/^[A-Za-z0-9._\-\/]{4,40}$/.test(ref)) { failField(refInput, refErr, 'Lettres, chiffres, points ou tirets uniquement (4 à 40 caractères).'); return; }
      } else if (ref && !/^[A-Za-z0-9._\-\/ ]{2,60}$/.test(ref)) {
        failField(refInput, refErr, 'Référence invalide (2 à 60 caractères).'); return;
      }

      var slot = state.formSlot;
      /* Anti-collision : vérification explicite juste avant l'envoi (la base revalide aussi). */
      if (!DB.availability.isSlotFree(slot.date, slot.start, slot.end)) {
        markUnavailable('Ce créneau vient d’être réservé ou n’est plus disponible. Choisissez un autre horaire.');
        return;
      }

      var submit = form.querySelector('#cb-submit');
      var submitLabel = form.querySelector('#cb-submit-label');
      state.submitting = true;
      if (submit) submit.disabled = true;
      if (submitLabel) submitLabel.textContent = 'Envoi en cours…';

      try {
        var booking = DB.bookings.createPending({
          actor: 'client',
          source: 'client',
          client_name: name,
          client_phone: phone.e164,
          date: slot.date,
          start_time: slot.start,
          end_time: slot.end,
          advance_mode: mode,
          advance_ref: ref
        });
        state.submitting = false;
        refreshAvailability();
        updateShellStatus();
        showToast('Demande envoyée · ticket ' + booking.ticket_code + ' créé');
        openTicket(booking);
      } catch (err) {
        state.submitting = false;
        var message = (err && err.message) ? err.message : 'Impossible d’enregistrer la demande. Réessayez.';
        if (err && (err.code === 'SLOT_TAKEN' || /passé|réservé|disponible/i.test(message))) {
          markUnavailable(message);
        } else {
          if (submit) submit.disabled = false;
          if (submitLabel) submitLabel.textContent = 'Envoyer ma demande';
          showFormError(message);
        }
      }
    }

    /* ---------- Recherche « Retrouver mon ticket » ---------- */
    function renderResults() {
      var box = view ? view.querySelector('#client-results') : null;
      if (!box) return;
      var res = state.results;
      if (!res) { box.innerHTML = ''; return; }
      var list = res.list || [];
      if (!list.length) {
        var emptyMsg = res.empty
          ? 'Saisissez un numéro de téléphone ou un code ticket pour retrouver votre reçu.'
          : 'Vérifiez le numéro (ex. 77 123 45 67 ou +221 77 123 45 67) ou le code ticket (ex. DFA-8AMW). Si vous venez d’envoyer une demande, le ticket s’est affiché directement.';
        box.innerHTML = '<div class="search-results">' +
            (res.empty ? '' : '<p class="search-results__count" role="status">Aucun ticket trouvé pour « ' + esc(res.query) + ' ».</p>') +
            '<p class="search-results__empty">' + esc(emptyMsg) + '</p>' +
          '</div>';
        return;
      }
      var countText = list.length + (list.length > 1 ? ' tickets trouvés' : ' ticket trouvé') + ' pour « ' + res.query + ' »';
      var cards = list.map(function (b) {
        return '<li class="result-card">' +
            '<div class="result-card__main">' +
              '<span class="result-card__code">' + esc(DB.tickets.codeFor(b)) + '</span>' +
              '<span class="result-card__meta">' + esc(b.client_name || '') + ' · ' + esc(DB.format.date(b.date)) + ' · ' + esc(DB.format.slot(b.start_time, b.end_time)) + ' · ' + esc(money(b.amount)) + '</span>' +
              statusPill(b.status) +
            '</div>' +
            '<button type="button" class="btn btn--outline btn--sm" data-client-action="open-ticket" data-id="' + esc(b.id) + '"><span>Voir le reçu</span><i data-lucide="arrow-right" aria-hidden="true"></i></button>' +
          '</li>';
      }).join('');
      box.innerHTML = '<div class="search-results">' +
          '<p class="search-results__count" role="status">' + esc(countText) + '</p>' +
          '<ul class="search-results__list">' + cards + '</ul>' +
        '</div>';
    }

    function runSearch() {
      var input = view ? view.querySelector('#client-search-input') : null;
      var query = input ? String(input.value || '').trim() : '';
      if (!query) {
        if (input) { input.setAttribute('aria-invalid', 'true'); focusEl(input); }
        state.results = { query: '', list: [], empty: true };
        renderResults();
        return;
      }
      if (input) input.removeAttribute('aria-invalid');
      var list = DB.tickets.find(query);
      state.results = { query: query, list: list };
      renderResults();
      refreshIcons();
      if (list.length === 1) openTicket(list[0]);
    }

    /* ---------- Copier / imprimer ---------- */
    function legacyCopy(text) {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        return !!ok;
      } catch (e) { return false; }
    }

    function copyCode(code) {
      var value = String(code || '');
      if (!value) return;
      function done(ok) {
        if (ok) showToast('Code ' + value + ' copié');
        else showToast('Copiez le code manuellement : ' + value, 'error');
      }
      try {
        if (window.navigator && window.navigator.clipboard && typeof window.navigator.clipboard.writeText === 'function') {
          window.navigator.clipboard.writeText(value).then(function () { done(true); }, function () { done(legacyCopy(value)); });
          return;
        }
      } catch (e) { /* repli ci-dessous */ }
      done(legacyCopy(value));
    }

    function printTicket() {
      if (state.modal !== 'ticket') return;
      document.body.classList.add('is-printing-ticket');
      var cleaned = false;
      function cleanup() {
        if (cleaned) return;
        cleaned = true;
        document.body.classList.remove('is-printing-ticket');
        window.removeEventListener('afterprint', cleanup);
      }
      window.addEventListener('afterprint', cleanup);
      try {
        if (typeof window.print === 'function') window.print();
        else showToast('Impression indisponible dans cet aperçu', 'error');
      } catch (e) { showToast('Impression indisponible', 'error'); }
      window.setTimeout(cleanup, 1500);
    }

    /* ---------- Interactions ---------- */
    function setDate(date) {
      if (!view) return;
      var today = DB.format.today();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) || date < today) {
        if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && date < today) showToast('Choisissez une date à partir d’aujourd’hui.', 'error');
        date = state.date && state.date >= today ? state.date : today;
      }
      state.date = date;
      renderPrice();
      renderSlots();
      syncDateUi();
      refreshIcons();
    }

    function pickSlot(btn) {
      var start = btn.getAttribute('data-start');
      var end = btn.getAttribute('data-end');
      var date = ensureDate();
      if (!DB.availability.isSlotFree(date, start, end)) {
        showToast('Ce créneau n’est plus disponible.', 'error');
        refreshAvailability();
        return;
      }
      var found = null;
      DB.availability.slotsForDate(date).forEach(function (s) {
        if (s.start === start && s.end === end) found = s;
      });
      if (!found || !found.available) {
        showToast('Ce créneau n’est plus disponible.', 'error');
        refreshAvailability();
        return;
      }
      state.formSlot = { date: date, start: found.start, end: found.end, label: found.label, price: found.price, period: found.period };
      openModal('form', formHtml(state.formSlot), '#cb-name');
    }

    function onViewClick(event) {
      var target = event.target;
      var btn = target && target.closest ? target.closest('[data-client-action]') : null;
      if (!btn || !view.contains(btn) || btn.disabled) return;
      var action = btn.getAttribute('data-client-action');
      if (action === 'pick-date') { setDate(btn.getAttribute('data-date')); return; }
      if (action === 'prev-day') {
        var prev = DB.format.addDays(ensureDate(), -1);
        if (prev < DB.format.today()) return;
        setDate(prev);
        return;
      }
      if (action === 'next-day') { setDate(DB.format.addDays(ensureDate(), 1)); return; }
      if (action === 'pick-slot') { pickSlot(btn); return; }
      if (action === 'open-ticket') {
        var booking = DB.bookings.get(btn.getAttribute('data-id'));
        if (booking) openTicket(booking);
        return;
      }
    }

    function onViewChange(event) {
      var t = event.target;
      if (!t) return;
      if (t.id === 'client-date-input') {
        var val = String(t.value || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) { syncDateUi(); return; }
        setDate(val);
      }
    }

    function onViewInput(event) {
      if (event.target && event.target.id === 'client-search-input') event.target.removeAttribute('aria-invalid');
    }

    function onViewSubmit(event) {
      if (event.target && event.target.id === 'client-search-form') {
        event.preventDefault();
        runSearch();
      }
    }

    function onModalClick(event) {
      var target = event.target;
      var btn = target && target.closest ? target.closest('[data-client-action]') : null;
      if (!btn || !modalEl.contains(btn)) return;
      var action = btn.getAttribute('data-client-action');
      if (action === 'close-modal') { closeModal(); return; }
      if (action === 'change-slot') {
        closeModal(true);
        var booking = view ? view.querySelector('#client-booking') : null;
        if (booking && typeof booking.scrollIntoView === 'function') {
          try { booking.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* ignoré */ }
        }
        focusEl(view ? view.querySelector('#client-booking-title') : null);
        return;
      }
      if (action === 'copy-code') { copyCode(btn.getAttribute('data-code')); return; }
      if (action === 'print-ticket') { printTicket(); return; }
      if (action === 'open-ticket') {
        var b = DB.bookings.get(btn.getAttribute('data-id'));
        if (b) openTicket(b);
      }
    }

    function onModalChange(event) {
      var t = event.target;
      if (t && t.name === 'advance_mode') applyAdvanceMode(t.value);
    }

    function onModalInput(event) {
      var t = event.target;
      if (!t || !modalBodyEl) return;
      if (t.id === 'cb-phone') {
        var formatted = formatPhoneDigits(t.value);
        if (t.value !== formatted) t.value = formatted;
        setError(t, modalBodyEl.querySelector('#cb-phone-err'), '');
      } else if (t.id === 'cb-name') {
        setError(t, modalBodyEl.querySelector('#cb-name-err'), '');
      } else if (t.id === 'cb-ref') {
        setError(t, modalBodyEl.querySelector('#cb-ref-err'), '');
      }
    }

    function onModalSubmit(event) {
      if (event.target && event.target.id === 'client-booking-form') {
        event.preventDefault();
        submitBooking();
      }
    }

    function onKeydown(event) {
      if (!isModalOpen()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeModal();
        return;
      }
      if (event.key !== 'Tab' || !dialogEl) return;
      var list = focusableIn(dialogEl);
      if (!list.length) { event.preventDefault(); focusEl(dialogEl); return; }
      var first = list[0];
      var last = list[list.length - 1];
      var active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !dialogEl.contains(active)) { event.preventDefault(); focusEl(last); }
      } else if (active === last || !dialogEl.contains(active)) {
        event.preventDefault(); focusEl(first);
      }
    }

    function onViewChangeEvent(event) {
      var detail = event && event.detail ? event.detail : {};
      if (detail.route === 'client') {
        state.rendered = true;
        ensureDate();
        renderAll();
      } else if (isModalOpen()) {
        closeModal(true);
      }
    }

    function onWindowActive() {
      if (!state.rendered) return;
      if (!window.DFA_APP || typeof window.DFA_APP.route !== 'function' || window.DFA_APP.route() !== 'client') return;
      if (isModalOpen()) return;
      refreshAvailability();
    }

    function init() {
      view = document.getElementById('view-client');
      modalEl = document.getElementById('client-modal');
      if (!view || !modalEl) return;
      if (!DB.availability || !DB.tickets || !DB.bookings || typeof DB.bookings.createPending !== 'function') {
        console.warn('[DFA_APP] Helpers Étape 2 absents de db.js — Espace Client non monté.');
        return;
      }
      dialogEl = modalEl.querySelector('.modal__dialog');
      modalBodyEl = modalEl.querySelector('#client-modal-body');

      view.addEventListener('click', onViewClick);
      view.addEventListener('change', onViewChange);
      view.addEventListener('input', onViewInput);
      view.addEventListener('submit', onViewSubmit);

      modalEl.addEventListener('click', onModalClick);
      modalEl.addEventListener('change', onModalChange);
      modalEl.addEventListener('input', onModalInput);
      modalEl.addEventListener('submit', onModalSubmit);

      document.addEventListener('keydown', onKeydown);
      window.addEventListener('dfa:viewchange', onViewChangeEvent);
      window.addEventListener('focus', onWindowActive);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) onWindowActive();
      });
      window.addEventListener('beforeprint', function () {
        if (state.modal === 'ticket') document.body.classList.add('is-printing-ticket');
      });
      window.addEventListener('afterprint', function () {
        document.body.classList.remove('is-printing-ticket');
      });
    }

    return { init: init };
  })();

  /* ------------------------------------------------------------------ *
   * 10 ter. Espace Gérant (Étape 3) — validation, planning, caisse
   * ------------------------------------------------------------------ */
  var Manager = (function () {
    var view = null;
    var state = {
      rendered: false,
      date: null,
      search: '',
      directDate: null,
      directSlot: '',
      pendingReject: null,
      payFor: null,
      cancelFor: null,
      lastDirect: null,
      busy: false
    };

    var STATUS = {
      en_attente: { label: 'En attente d’avance', tone: 'en_attente' },
      confirme: { label: 'Confirmé', tone: 'confirme' },
      paye_total: { label: 'Payé', tone: 'paye_total' },
      annule: { label: 'Annulé', tone: 'annule' }
    };
    var PAY_METHODS = [
      { value: 'espece', label: 'Espèces', icon: 'hand-coins' },
      { value: 'wave', label: 'Wave', icon: 'waves' },
      { value: 'orange_money', label: 'Orange Money', icon: 'smartphone' }
    ];
    var SALE_PRESETS = [
      { label: 'Eau', category: 'buvette', price: 500 },
      { label: 'Boisson', category: 'buvette', price: 1000 },
      { label: 'Chasubles', category: 'materiel', price: 2000 },
      { label: 'Ballon', category: 'materiel', price: 5000 }
    ];

    /* ---------- Utilitaires ---------- */
    function esc(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    function money(value) { return DB.format.money(value); }
    function today() { return DB.format.today(); }
    function addDays(iso, n) { return DB.format.addDays(iso, n); }
    function isISO(v) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) return false;
      return !isNaN(new Date(v + 'T12:00:00').getTime());
    }
    function statusPill(status) {
      var info = STATUS[status] || STATUS.en_attente;
      return '<span class="status-pill status-pill--' + info.tone + '">' + esc(info.label) + '</span>';
    }
    function timeOf(iso) {
      if (!iso) return '';
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return String(d.getHours()).padStart(2, '0') + 'h' + String(d.getMinutes()).padStart(2, '0');
    }
    function normText(v) {
      var s = String(v == null ? '' : v).toLowerCase();
      try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* ignoré */ }
      return s.replace(/\s+/g, ' ').trim();
    }
    function formatPhoneDigits(value) {
      var digits = String(value == null ? '' : value).replace(/\D/g, '');
      if (digits.indexOf('00') === 0) digits = digits.slice(2);
      if (digits.indexOf('221') === 0 && digits.length > 9) digits = digits.slice(3);
      digits = digits.slice(0, 9);
      var out = digits.slice(0, 2);
      if (digits.length > 2) out += ' ' + digits.slice(2, 5);
      if (digits.length > 5) out += ' ' + digits.slice(5, 7);
      if (digits.length > 7) out += ' ' + digits.slice(7, 9);
      return out;
    }
    function advanceDefault() {
      var cfg = DB.getSetting('pricing') || {};
      var n = Number(cfg.default_advance);
      return isFinite(n) && n > 0 ? n : 10000;
    }
    function remainingOf(b) {
      return Math.max(0, (Number(b.amount) || 0) - (Number(b.amount_paid) || 0));
    }
    function ensureDates() {
      var t = today();
      if (!isISO(state.date)) state.date = t;
      if (!isISO(state.directDate) || state.directDate < t) state.directDate = t;
    }
    function focusEl(el) {
      if (!el) return;
      try { el.focus({ preventScroll: false }); } catch (e) { try { el.focus(); } catch (e2) { /* ignoré */ } }
    }
    function setFormError(sel, message) {
      var el = view ? view.querySelector(sel) : null;
      if (!el) return;
      el.textContent = message || '';
      el.hidden = !message;
    }

    /* ---------- Squelette ---------- */
    function skeletonHtml() {
      var presets = SALE_PRESETS.map(function (p) {
        return '<button type="button" class="preset-btn" data-mgr-action="preset-sale" data-label="' + esc(p.label) +
          '" data-category="' + esc(p.category) + '" data-price="' + esc(p.price) + '">' + esc(p.label) +
          ' · ' + esc(DB.format.number(p.price)) + ' FCFA</button>';
      }).join('');
      var methods = PAY_METHODS.map(function (m) {
        return '<option value="' + esc(m.value) + '">' + esc(m.label) + '</option>';
      }).join('');
      return '' +
        '<div class="mgr">' +
          '<section class="client-hero mgr-hero" aria-labelledby="mgr-hero-title">' +
            '<p class="client-eyebrow"><i data-lucide="shield-check" aria-hidden="true"></i><span>Espace Gérant · Pilotage du complexe</span></p>' +
            '<h1 id="mgr-hero-title" class="client-hero__title">Le terrain tourne, <span>la caisse suit.</span></h1>' +
            '<p class="client-hero__text">Validez les avances en attente, pointez les arrivées, encaissez les soldes, enregistrez les ventes annexes et clôturez la journée en toute traçabilité.</p>' +
            '<ul class="client-hero__facts">' +
              '<li><i data-lucide="calendar-days" aria-hidden="true"></i><span id="mgr-hero-date"></span></li>' +
              '<li><i data-lucide="hourglass" aria-hidden="true"></i><span id="mgr-hero-pending"></span></li>' +
              '<li><i data-lucide="wallet" aria-hidden="true"></i><span id="mgr-hero-cash"></span></li>' +
            '</ul>' +
          '</section>' +
          '<div class="mgr-kpis" id="mgr-kpis" aria-label="Indicateurs du jour"></div>' +

          '<section class="client-card mgr-card" id="mgr-section-pending" aria-labelledby="mgr-pending-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Anti-oublis</p><h2 class="client-card__title" id="mgr-pending-title">File de validation des avances</h2></div>' +
              '<span class="client-card__badge mgr-badge--warn"><i data-lucide="hourglass" aria-hidden="true"></i><span id="mgr-pending-count">0</span></span>' +
            '</header>' +
            '<p class="client-hint"><i data-lucide="info" aria-hidden="true"></i><span>Une demande en ligne reste bloquée « en attente d’avance » tant que vous ne l’avez pas validée (encaissement) ou rejetée (créneau libéré).</span></p>' +
            '<div id="mgr-pending-list" class="mgr-list"></div>' +
          '</section>' +

          '<section class="client-card mgr-card" id="mgr-section-planning" aria-labelledby="mgr-planning-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Terrain</p><h2 class="client-card__title" id="mgr-planning-title">Planning du jour & pointage</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="calendar-days" aria-hidden="true"></i><span id="mgr-planning-count">0</span></span>' +
            '</header>' +
            '<div class="mgr-toolbar">' +
              '<label class="date-field" for="mgr-planning-date"><span class="date-field__label">Date du planning</span>' +
                '<input type="date" id="mgr-planning-date" class="date-field__input" value="' + esc(state.date) + '"></label>' +
              '<button type="button" class="btn btn--outline btn--sm" data-mgr-action="planning-today"><i data-lucide="calendar-search" aria-hidden="true"></i><span>Aujourd’hui</span></button>' +
              '<form id="mgr-planning-search-form" class="mgr-search" role="search">' +
                '<i data-lucide="search" aria-hidden="true"></i>' +
                '<label class="sr-only" for="mgr-planning-search">Rechercher dans le planning</label>' +
                '<input id="mgr-planning-search" type="search" maxlength="60" placeholder="Nom, téléphone, code DFA…" value="' + esc(state.search) + '" autocomplete="off">' +
              '</form>' +
            '</div>' +
            '<div id="mgr-planning-list" class="mgr-list" aria-live="polite"></div>' +
          '</section>' +

          '<section class="client-card mgr-card" id="mgr-section-direct" aria-labelledby="mgr-direct-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Comptoir / téléphone</p><h2 class="client-card__title" id="mgr-direct-title">Réservation directe</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="store" aria-hidden="true"></i><span>10 secondes</span></span>' +
            '</header>' +
            '<form id="mgr-direct-form" class="mgr-form" novalidate autocomplete="off">' +
              '<div class="mgr-form-grid">' +
                '<div class="field"><label for="dm-date">Date <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="dm-date" name="date" type="date" value="' + esc(state.directDate) + '"></div>' +
                '<div class="field"><label for="dm-slot">Créneau libre <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<select id="dm-slot" name="slot" aria-describedby="dm-slot-hint"></select>' +
                  '<p class="field__hint" id="dm-slot-hint">Seuls les créneaux libres sont proposés. Tarif calculé automatiquement.</p></div>' +
                '<div class="field"><label for="dm-name">Nom du client / équipe <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="dm-name" name="client_name" type="text" maxlength="80" placeholder="Ex. ASC Diamaguène" autocomplete="off" aria-describedby="dm-name-err">' +
                  '<p class="field__error" id="dm-name-err" role="alert" hidden></p></div>' +
                '<div class="field"><label for="dm-phone">Téléphone (Sénégal) <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<div class="phone-input"><span class="phone-input__prefix" aria-hidden="true">+221</span>' +
                    '<input id="dm-phone" name="client_phone" type="tel" inputmode="numeric" maxlength="20" placeholder="77 123 45 67" autocomplete="off" aria-describedby="dm-phone-err"></div>' +
                  '<p class="field__hint">70, 75, 76, 77 ou 78 + 7 chiffres.</p>' +
                  '<p class="field__error" id="dm-phone-err" role="alert" hidden></p></div>' +
              '</div>' +
              '<fieldset class="field field--fieldset">' +
                '<legend>Encaissement à la réservation</legend>' +
                '<div class="advance-options">' +
                  '<label class="advance-opt"><input type="radio" name="dm_payment" value="none"><span class="advance-opt__body"><i data-lucide="clock" aria-hidden="true"></i><span>Sans avance</span></span></label>' +
                  '<label class="advance-opt"><input type="radio" name="dm_payment" value="advance" checked><span class="advance-opt__body"><i data-lucide="wallet" aria-hidden="true"></i><span id="dm-opt-advance">Avance</span></span></label>' +
                  '<label class="advance-opt"><input type="radio" name="dm_payment" value="full"><span class="advance-opt__body"><i data-lucide="badge-check" aria-hidden="true"></i><span id="dm-opt-full">Paiement complet</span></span></label>' +
                '</div>' +
                '<p class="field__hint">Sans avance : réservation confirmée au comptoir, solde à encaisser sur place.</p>' +
              '</fieldset>' +
              '<div class="mgr-form-grid">' +
                '<div class="field"><label for="dm-method">Mode de paiement</label>' +
                  '<select id="dm-method" name="payment_method">' + methods + '</select></div>' +
                '<div class="field"><label for="dm-ref">Référence (facultative)</label>' +
                  '<input id="dm-ref" name="reference" type="text" maxlength="40" placeholder="Ex. WAVE-778812" autocomplete="off"></div>' +
              '</div>' +
              '<p class="mgr-auto" id="dm-summary" aria-live="polite"></p>' +
              '<div id="dm-error" class="form-error" role="alert" hidden></div>' +
              '<div class="modal__actions mgr-form__actions"><button type="submit" class="btn btn--volt" id="dm-submit"><i data-lucide="ticket" aria-hidden="true"></i><span>Créer la réservation</span></button></div>' +
            '</form>' +
            '<div id="mgr-direct-result" aria-live="polite"></div>' +
          '</section>' +

          '<section class="client-card mgr-card" id="mgr-section-sales" aria-labelledby="mgr-sales-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Buvette & matériel</p><h2 class="client-card__title" id="mgr-sales-title">Ventes annexes</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="cup-soda" aria-hidden="true"></i><span>Caisse du jour</span></span>' +
            '</header>' +
            '<div class="sale-presets" role="group" aria-label="Produits fréquents">' + presets + '</div>' +
            '<form id="mgr-sale-form" class="mgr-form" novalidate autocomplete="off">' +
              '<div class="mgr-form-grid">' +
                '<div class="field"><label for="sm-label">Produit / prestation <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="sm-label" type="text" maxlength="60" placeholder="Ex. Eau minérale" autocomplete="off"></div>' +
                '<div class="field"><label for="sm-category">Catégorie</label>' +
                  '<select id="sm-category"><option value="buvette">Buvette</option><option value="materiel">Matériel</option><option value="autre">Autre</option></select></div>' +
                '<div class="field"><label for="sm-qty">Quantité</label>' +
                  '<input id="sm-qty" type="number" min="1" max="999" step="1" inputmode="numeric" value="1"></div>' +
                '<div class="field"><label for="sm-unit">Prix unitaire (FCFA) <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="sm-unit" type="number" min="1" max="10000000" step="50" inputmode="numeric" placeholder="500"></div>' +
                '<div class="field"><label for="sm-method">Mode de paiement</label>' +
                  '<select id="sm-method">' + methods + '</select></div>' +
              '</div>' +
              '<p class="mgr-auto" id="sm-total" aria-live="polite">Total vente : 0 FCFA</p>' +
              '<div id="sm-error" class="form-error" role="alert" hidden></div>' +
              '<div class="modal__actions mgr-form__actions"><button type="submit" class="btn btn--volt" id="sm-submit"><i data-lucide="plus" aria-hidden="true"></i><span>Enregistrer la vente</span></button></div>' +
            '</form>' +
            '<h3 class="mgr-subtitle">Ventes du jour <span id="mgr-sales-count" class="mgr-subtitle__count"></span></h3>' +
            '<div id="mgr-sales-list" class="mgr-list"></div>' +
          '</section>' +

          '<section class="client-card mgr-card" id="mgr-section-cash" aria-labelledby="mgr-cash-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Caisse du jour</p><h2 class="client-card__title" id="mgr-cash-title">Clôture de caisse</h2></div>' +
              '<span id="mgr-cash-badge"></span>' +
            '</header>' +
            '<div id="mgr-cash" aria-live="polite"></div>' +
          '</section>' +
        '</div>';
    }

    /* ---------- Indicateurs ---------- */
    function renderKpis() {
      var box = view.querySelector('#mgr-kpis');
      if (!box) return;
      var t = today();
      var pending = DB.bookings.pending();
      var pendingAdv = pending.reduce(function (s, b) {
        var d = Number(b.declared_advance);
        if (!isFinite(d) || d <= 0) d = Number(b.advance_due) || advanceDefault();
        return s + Math.min(d, remainingOf(b));
      }, 0);
      var todays = DB.bookings.byDate(t).filter(function (b) { return b.status !== 'annule'; });
      var launched = todays.filter(function (b) { return !!b.match_started_at; }).length;
      var dueList = todays.filter(function (b) { return b.status === 'confirme' && remainingOf(b) > 0; });
      var dueTotal = dueList.reduce(function (s, b) { return s + remainingOf(b); }, 0);
      var sum = DB.cash.summary(t);
      box.innerHTML = '' +
        '<article class="kpi' + (pending.length ? ' kpi--warn' : '') + '"><p class="kpi__label">À valider</p>' +
          '<p class="kpi__value">' + pending.length + '</p>' +
          '<p class="kpi__hint">' + (pending.length ? esc(money(pendingAdv)) + ' d’avances déclarées' : 'File de validation à jour') + '</p></article>' +
        '<article class="kpi"><p class="kpi__label">Réservations du jour</p>' +
          '<p class="kpi__value">' + todays.length + '</p>' +
          '<p class="kpi__hint">' + launched + ' match' + (launched > 1 ? 's' : '') + ' lancé' + (launched > 1 ? 's' : '') + '</p></article>' +
        '<article class="kpi' + (dueList.length ? ' kpi--warn' : '') + '"><p class="kpi__label">Soldes à encaisser</p>' +
          '<p class="kpi__value">' + esc(money(dueTotal)) + '</p>' +
          '<p class="kpi__hint">' + (dueList.length ? dueList.length + ' réservation' + (dueList.length > 1 ? 's' : '') + ' confirmée' + (dueList.length > 1 ? 's' : '') : 'Aucun solde en attente aujourd’hui') + '</p></article>' +
        '<article class="kpi kpi--dark"><p class="kpi__label">Caisse du jour</p>' +
          '<p class="kpi__value">' + esc(money(sum.total)) + '</p>' +
          '<p class="kpi__hint">' + (sum.closed ? 'Journée clôturée · ' + esc(sum.closure.id) : 'Ouverte · ' + sum.salesCount + ' vente' + (sum.salesCount > 1 ? 's' : '') + ' annexe' + (sum.salesCount > 1 ? 's' : '')) + '</p></article>';

      var heroDate = view.querySelector('#mgr-hero-date');
      if (heroDate) heroDate.textContent = DB.format.date(t);
      var heroPending = view.querySelector('#mgr-hero-pending');
      if (heroPending) heroPending.textContent = pending.length + ' avance' + (pending.length > 1 ? 's' : '') + ' à valider';
      var heroCash = view.querySelector('#mgr-hero-cash');
      if (heroCash) heroCash.textContent = 'Caisse ' + money(sum.total) + (sum.closed ? ' · clôturée' : '');
    }

    /* ---------- File de validation des avances ---------- */
    function pendingCardHtml(b) {
      var code = DB.tickets.codeFor(b);
      var mode = b.advance_mode && DB.LABELS.advanceMode[b.advance_mode] ? b.advance_mode : 'espece';
      var modeLabel = DB.LABELS.advanceMode[mode];
      var modeIcon = mode === 'wave' ? 'waves' : mode === 'orange_money' ? 'smartphone' : 'hand-coins';
      var ref = String(b.advance_ref || '').trim();
      var due = Number(b.declared_advance);
      if (!isFinite(due) || due <= 0) due = Number(b.advance_due);
      if (!isFinite(due) || due <= 0) due = advanceDefault();
      due = Math.min(Math.round(due), remainingOf(b));
      var open = state.pendingReject === b.id;
      var html = '' +
        '<article class="booking-card pending-card" data-booking="' + esc(b.id) + '" aria-labelledby="mgr-pend-' + esc(b.id) + '">' +
          '<div class="booking-card__head">' +
            '<div class="booking-card__title-wrap"><h3 class="booking-card__title" id="mgr-pend-' + esc(b.id) + '">' + esc(b.client_name || 'Client') + '</h3>' +
              '<span class="booking-card__code">' + esc(code) + '</span></div>' +
            statusPill('en_attente') +
          '</div>' +
          '<dl class="booking-card__meta">' +
            '<div><dt>Téléphone</dt><dd>' + esc(b.client_phone || '—') + '</dd></div>' +
            '<div><dt>Date</dt><dd>' + esc(DB.format.date(b.date)) + '</dd></div>' +
            '<div><dt>Créneau</dt><dd>' + esc(DB.format.slot(b.start_time, b.end_time)) + '</dd></div>' +
            '<div><dt>Mode d’avance</dt><dd><span class="mode-chip"><i data-lucide="' + modeIcon + '" aria-hidden="true"></i>' + esc(modeLabel) + '</span></dd></div>' +
            '<div class="booking-card__meta-wide"><dt>Référence transaction</dt><dd>' + (ref ? '<span class="ref-chip">' + esc(ref) + '</span>' : '<span class="muted">Aucune référence (sur place)</span>') + '</dd></div>' +
          '</dl>' +
          '<div class="booking-card__money">' +
            '<div><span>Tarif</span><strong>' + esc(money(b.amount)) + '</strong></div>' +
            '<div><span>Avance déclarée</span><strong>' + esc(money(due)) + '</strong></div>' +
            '<div><span>Solde sur place</span><strong>' + esc(money(Math.max(0, remainingOf(b) - due))) + '</strong></div>' +
          '</div>' +
          '<div class="mgr-actions">' +
            '<button type="button" class="btn btn--volt btn--sm" data-mgr-action="validate-advance" data-id="' + esc(b.id) + '"><i data-lucide="circle-check" aria-hidden="true"></i><span>Valider l’avance (' + esc(money(due)) + ')</span></button>' +
            '<button type="button" class="btn btn--outline btn--sm mgr-btn-danger" data-mgr-action="toggle-reject" data-id="' + esc(b.id) + '" aria-expanded="' + (open ? 'true' : 'false') + '"><i data-lucide="ban" aria-hidden="true"></i><span>Rejeter / Libérer</span></button>' +
          '</div>' +
          '<div class="mgr-panel" data-mgr-reject-panel="' + esc(b.id) + '"' + (open ? '' : ' hidden') + '>' +
            '<div class="field"><label for="mgr-reject-' + esc(b.id) + '">Motif du rejet <span class="field__req" aria-hidden="true">*</span></label>' +
              '<textarea id="mgr-reject-' + esc(b.id) + '" data-mgr-reject-input rows="2" maxlength="240" placeholder="Ex. Avance non reçue sur Wave après vérification" aria-describedby="mgr-reject-err-' + esc(b.id) + '"></textarea>' +
              '<p class="field__error" id="mgr-reject-err-' + esc(b.id) + '" role="alert" hidden></p></div>' +
            '<div class="mgr-actions">' +
              '<button type="button" class="btn btn--danger btn--sm" data-mgr-action="confirm-reject" data-id="' + esc(b.id) + '"><i data-lucide="ban" aria-hidden="true"></i><span>Confirmer le rejet & libérer</span></button>' +
              '<button type="button" class="btn btn--ghost btn--sm" data-mgr-action="cancel-reject">Annuler</button>' +
            '</div>' +
          '</div>' +
        '</article>';
      return html;
    }

    function renderPending() {
      var list = view.querySelector('#mgr-pending-list');
      if (!list) return;
      var pending = DB.bookings.pending();
      var count = view.querySelector('#mgr-pending-count');
      if (count) count.textContent = String(pending.length);
      if (!pending.length) {
        list.innerHTML = '<div class="mgr-empty mgr-empty--ok"><i data-lucide="circle-check" aria-hidden="true"></i><p>Aucune avance en attente. Toutes les demandes en ligne ont été traitées.</p></div>';
        return;
      }
      list.innerHTML = pending.map(pendingCardHtml).join('');
    }

    /* ---------- Planning du jour & pointage ---------- */
    function planningMatches(b, query) {
      if (!query) return true;
      var hay = [
        b.client_name, b.client_phone, DB.tickets.codeFor(b), b.reference, b.advance_ref, b.notes,
        b.cancel_reason, (STATUS[b.status] || {}).label, b.advance_mode ? DB.LABELS.advanceMode[b.advance_mode] : '',
        b.date, DB.format.slot(b.start_time, b.end_time)
      ].join(' ');
      return normText(hay).indexOf(query) !== -1;
    }

    function payMethodsOptions() {
      return PAY_METHODS.map(function (m) {
        return '<option value="' + esc(m.value) + '">' + esc(m.label) + '</option>';
      }).join('');
    }

    function planningCardHtml(b) {
      var code = DB.tickets.codeFor(b);
      var rem = remainingOf(b);
      var paid = Math.max(0, Number(b.amount_paid) || 0);
      var openPay = state.payFor === b.id && b.status === 'confirme' && rem > 0;
      var openCancel = state.cancelFor === b.id;
      var arrived = !!b.arrived_at;
      var phone = b.client_phone || '—';
      var html = '' +
        '<article class="booking-card planning-card' + (b.status === 'annule' ? ' planning-card--cancelled' : '') + '" data-booking="' + esc(b.id) + '" aria-labelledby="mgr-plan-' + esc(b.id) + '">' +
          '<div class="booking-card__head">' +
            '<div class="booking-card__when"><span class="booking-card__time">' + esc(DB.format.slot(b.start_time, b.end_time)) + '</span>' +
              '<span class="booking-card__date">' + esc(DB.format.date(b.date)) + '</span></div>' +
            statusPill(b.status) +
          '</div>' +
          '<div class="booking-card__title-row">' +
            '<h3 class="booking-card__title" id="mgr-plan-' + esc(b.id) + '">' + esc(b.client_name || 'Client') + '</h3>' +
            '<span class="booking-card__code">' + esc(code) + '</span>' +
          '</div>' +
          '<dl class="booking-card__meta">' +
            '<div><dt>Téléphone</dt><dd>' + esc(phone) + '</dd></div>' +
            '<div><dt>Pointage</dt><dd>' + (arrived
              ? '<span class="arrived-chip"><i data-lucide="flag" aria-hidden="true"></i>Sur place · match lancé' + (timeOf(b.arrived_at) ? ' à ' + esc(timeOf(b.arrived_at)) : '') + '</span>'
              : (b.status === 'en_attente' ? '<span class="muted">En attente d’avance</span>' : (b.status === 'annule' ? '<span class="muted">—</span>' : '<span class="muted">Pas encore arrivé</span>'))) + '</dd></div>' +
            '<div><dt>Payé</dt><dd>' + esc(money(paid)) + ' / ' + esc(money(b.amount)) + '</dd></div>' +
            '<div><dt>Solde restant</dt><dd><strong>' + esc(money(rem)) + '</strong></dd></div>' +
            (b.status === 'annule' && b.cancel_reason
              ? '<div class="booking-card__meta-wide"><dt>Motif d’annulation</dt><dd class="muted">' + esc(b.cancel_reason) + '</dd></div>'
              : '') +
          '</dl>';

      if (b.status === 'en_attente') {
        html += '<p class="mgr-inline-hint"><i data-lucide="hourglass" aria-hidden="true"></i><span>Demande en attente d’avance — à valider ou rejeter dans la file ci-dessus.</span></p>';
      } else if (b.status === 'annule') {
        html += '';
      } else {
        html += '<div class="mgr-actions">' +
          (arrived ? '' : '<button type="button" class="btn btn--pitch btn--sm" data-mgr-action="mark-arrival" data-id="' + esc(b.id) + '"><i data-lucide="flag" aria-hidden="true"></i><span>Arrivée / Match lancé</span></button>') +
          (b.status === 'confirme' && rem > 0 ? '<button type="button" class="btn btn--volt btn--sm" data-mgr-action="toggle-pay" data-id="' + esc(b.id) + '" aria-expanded="' + (openPay ? 'true' : 'false') + '"><i data-lucide="wallet" aria-hidden="true"></i><span>Encaisser le solde</span></button>' : '') +
          '<button type="button" class="btn btn--outline btn--sm mgr-btn-danger" data-mgr-action="toggle-cancel" data-id="' + esc(b.id) + '" aria-expanded="' + (openCancel ? 'true' : 'false') + '"><i data-lucide="ban" aria-hidden="true"></i><span>Annuler</span></button>' +
        '</div>';
      }

      if (openPay) {
        html += '<div class="mgr-panel" data-mgr-pay-panel="' + esc(b.id) + '">' +
          '<p class="mgr-panel__title">Encaisser le solde — restant dû : <strong>' + esc(money(rem)) + '</strong></p>' +
          '<div class="mgr-form-grid">' +
            '<div class="field"><label for="mgr-pay-amount-' + esc(b.id) + '">Montant encaissé (FCFA)</label>' +
              '<input id="mgr-pay-amount-' + esc(b.id) + '" data-mgr-pay-amount type="number" min="1" max="' + esc(rem) + '" step="500" inputmode="numeric" value="' + esc(rem) + '"></div>' +
            '<div class="field"><label for="mgr-pay-method-' + esc(b.id) + '">Mode de paiement</label>' +
              '<select id="mgr-pay-method-' + esc(b.id) + '" data-mgr-pay-method>' + payMethodsOptions() + '</select></div>' +
            '<div class="field mgr-form-grid__wide"><label for="mgr-pay-ref-' + esc(b.id) + '">Référence (facultative)</label>' +
              '<input id="mgr-pay-ref-' + esc(b.id) + '" data-mgr-pay-ref type="text" maxlength="40" placeholder="Ex. WAVE-778812" autocomplete="off"></div>' +
          '</div>' +
          '<p class="field__error" data-mgr-pay-error role="alert" hidden></p>' +
          '<div class="mgr-actions">' +
            '<button type="button" class="btn btn--volt btn--sm" data-mgr-action="confirm-pay" data-id="' + esc(b.id) + '"><i data-lucide="hand-coins" aria-hidden="true"></i><span>Encaisser ' + esc(money(rem)) + '</span></button>' +
            '<button type="button" class="btn btn--ghost btn--sm" data-mgr-action="cancel-pay">Fermer</button>' +
          '</div>' +
        '</div>';
      }

      if (openCancel) {
        html += '<div class="mgr-panel" data-mgr-cancel-panel="' + esc(b.id) + '">' +
          '<div class="field"><label for="mgr-cancel-' + esc(b.id) + '">Motif de l’annulation <span class="field__req" aria-hidden="true">*</span></label>' +
            '<textarea id="mgr-cancel-' + esc(b.id) + '" data-mgr-cancel-input rows="2" maxlength="240" placeholder="Ex. Client absent, terrain indisponible…"></textarea>' +
            '<p class="field__error" data-mgr-cancel-error role="alert" hidden></p></div>' +
          (paid > 0 ? '<p class="mgr-inline-hint"><i data-lucide="info" aria-hidden="true"></i><span>' + esc(money(paid)) + ' déjà réglés : le remboursement éventuel reste à votre charge et sera rappelé dans le journal.</span></p>' : '') +
          '<div class="mgr-actions">' +
            '<button type="button" class="btn btn--danger btn--sm" data-mgr-action="confirm-cancel" data-id="' + esc(b.id) + '"><i data-lucide="ban" aria-hidden="true"></i><span>Confirmer l’annulation</span></button>' +
            '<button type="button" class="btn btn--ghost btn--sm" data-mgr-action="cancel-cancel">Retour</button>' +
          '</div>' +
        '</div>';
      }
      html += '</article>';
      return html;
    }

    function renderPlanning() {
      var list = view.querySelector('#mgr-planning-list');
      if (!list) return;
      var query = normText(state.search);
      var all = DB.bookings.byDate(state.date).slice().sort(function (a, b) {
        return String(a.start_time).localeCompare(String(b.start_time)) || String(a.id).localeCompare(String(b.id));
      });
      var filtered = all.filter(function (b) { return planningMatches(b, query); });
      var count = view.querySelector('#mgr-planning-count');
      if (count) count.textContent = String(filtered.length);
      if (!all.length) {
        list.innerHTML = '<div class="mgr-empty"><i data-lucide="calendar-days" aria-hidden="true"></i><p>Aucune réservation pour le ' + esc(DB.format.date(state.date)) + '. Créez-en une en réservation directe ci-dessous.</p></div>';
        return;
      }
      if (!filtered.length) {
        list.innerHTML = '<div class="mgr-empty"><i data-lucide="search" aria-hidden="true"></i><p>Aucune réservation ne correspond à « ' + esc(state.search.trim()) + ' » pour cette date.</p></div>';
        return;
      }
      list.innerHTML = filtered.map(planningCardHtml).join('');
    }

    /* ---------- Réservation directe ---------- */
    function freeSlotsFor(date) {
      return DB.availability.slotsForDate(date).filter(function (s) { return s.available; });
    }

    function renderDirectSlots() {
      var select = view.querySelector('#dm-slot');
      if (!select) return;
      var t = today();
      if (!isISO(state.directDate) || state.directDate < t) state.directDate = t;
      var dateInput = view.querySelector('#dm-date');
      if (dateInput) {
        dateInput.min = t;
        if (dateInput.value !== state.directDate) dateInput.value = state.directDate;
      }
      var slots = freeSlotsFor(state.directDate);
      select.innerHTML = '';
      if (!slots.length) {
        var empty = document.createElement('option');
        empty.value = '';
        empty.textContent = 'Aucun créneau libre pour cette date';
        select.appendChild(empty);
        select.disabled = true;
        state.directSlot = '';
      } else {
        select.disabled = false;
        var keep = state.directSlot;
        if (!keep || !slots.some(function (s) { return s.start + '|' + s.end === keep; })) {
          keep = slots[0].start + '|' + slots[0].end;
        }
        state.directSlot = keep;
        slots.forEach(function (s) {
          var opt = document.createElement('option');
          opt.value = s.start + '|' + s.end;
          opt.textContent = s.label + ' · ' + money(s.price) + ' (' + (s.period === 'evening' ? 'Soirée' : 'Journée') + ')';
          select.appendChild(opt);
        });
        select.value = keep;
      }
      syncDirectUi();
      refreshIcons();
    }

    function currentDirectSlot() {
      var select = view.querySelector('#dm-slot');
      if (!select || select.disabled || !select.value) return null;
      var parts = select.value.split('|');
      var slots = DB.availability.slotsForDate(state.directDate);
      for (var i = 0; i < slots.length; i++) {
        if (slots[i].start === parts[0] && slots[i].end === parts[1] && slots[i].available) return slots[i];
      }
      return null;
    }

    function syncDirectUi() {
      var slot = currentDirectSlot();
      var price = slot ? slot.price : 0;
      var adv = Math.min(advanceDefault(), price);
      var rest = Math.max(0, price - adv);
      var optAdv = view.querySelector('#dm-opt-advance');
      var optFull = view.querySelector('#dm-opt-full');
      var summary = view.querySelector('#dm-summary');
      if (optAdv) optAdv.textContent = price ? 'Avance · ' + money(adv) : 'Avance';
      if (optFull) optFull.textContent = price ? 'Paiement complet · ' + money(price) : 'Paiement complet';
      if (summary) {
        summary.innerHTML = slot
          ? '<i data-lucide="info" aria-hidden="true"></i><span>Tarif auto <strong>' + esc(money(price)) + '</strong> · Avance <strong>' + esc(money(adv)) + '</strong> · Solde sur place <strong>' + esc(money(rest)) + '</strong></span>'
          : '<i data-lucide="info" aria-hidden="true"></i><span>Aucun créneau libre pour cette date : choisissez une autre date.</span>';
      }
      var submit = view.querySelector('#dm-submit');
      if (submit) submit.disabled = !slot || state.busy;
      refreshIcons();
    }

    function renderDirectResult() {
      var box = view.querySelector('#mgr-direct-result');
      if (!box) return;
      var b = state.lastDirect;
      if (!b) { box.innerHTML = ''; return; }
      var paid = Math.max(0, Number(b.amount_paid) || 0);
      box.innerHTML = '<div class="mgr-result" role="status">' +
        '<div class="mgr-result__head"><i data-lucide="circle-check" aria-hidden="true"></i><div>' +
          '<strong>Réservation ' + esc(b.ticket_code) + ' créée</strong>' +
          '<span>' + esc(b.client_name) + ' · ' + esc(DB.format.date(b.date)) + ' · ' + esc(DB.format.slot(b.start_time, b.end_time)) + '</span>' +
        '</div></div>' +
        '<div class="mgr-result__stats">' +
          '<span>Tarif <strong>' + esc(money(b.amount)) + '</strong></span>' +
          '<span>Encaissé <strong>' + esc(money(paid)) + '</strong></span>' +
          '<span>Solde <strong>' + esc(money(remainingOf(b))) + '</strong></span>' +
          '<span>Statut ' + statusPill(b.status) + '</span>' +
        '</div>' +
      '</div>';
      refreshIcons();
    }

    /* ---------- Ventes annexes ---------- */
    function syncSaleTotal() {
      var qtyEl = view.querySelector('#sm-qty');
      var unitEl = view.querySelector('#sm-unit');
      var out = view.querySelector('#sm-total');
      if (!out) return;
      var qty = Math.max(0, Math.round(Number(qtyEl ? qtyEl.value : 0) || 0));
      var unit = Math.max(0, Math.round(Number(unitEl ? unitEl.value : 0) || 0));
      out.innerHTML = '<i data-lucide="info" aria-hidden="true"></i><span>Total vente : <strong>' + esc(money(qty * unit)) + '</strong>' +
        (qty > 0 && unit > 0 ? ' <span class="muted">(' + qty + ' × ' + esc(money(unit)) + ')</span>' : '') + '</span>';
      refreshIcons();
    }

    function renderSales() {
      var list = view.querySelector('#mgr-sales-list');
      var count = view.querySelector('#mgr-sales-count');
      if (!list) return;
      var t = today();
      var rows = DB.sales.byDate(t);
      if (count) count.textContent = rows.length ? rows.length + (rows.length > 1 ? ' ventes' : ' vente') : '';
      if (!rows.length) {
        list.innerHTML = '<div class="mgr-empty"><i data-lucide="cup-soda" aria-hidden="true"></i><p>Aucune vente annexe enregistrée aujourd’hui.</p></div>';
        return;
      }
      list.innerHTML = rows.map(function (s) {
        var cat = DB.LABELS.saleCategory[s.category] || s.category;
        var method = DB.LABELS.paymentMethod[s.method] || s.method;
        return '<div class="mgr-row sale-row">' +
          '<div class="mgr-row__main"><strong>' + esc(s.label) + ' ×' + esc(s.quantity) + '</strong>' +
            '<span>' + esc(cat) + ' · ' + esc(method) + (timeOf(s.created_at) ? ' · ' + esc(timeOf(s.created_at)) : '') + ' · ' + esc(s.id) + '</span></div>' +
          '<span class="mgr-row__amount">' + esc(money(s.total)) + '</span>' +
        '</div>';
      }).join('');
    }

    /* ---------- Clôture de caisse & exports ---------- */
    function renderCash() {
      var box = view.querySelector('#mgr-cash');
      if (!box) return;
      var badge = view.querySelector('#mgr-cash-badge');
      var t = today();
      var s = DB.cash.summary(t);
      if (badge) {
        badge.innerHTML = s.closed
          ? '<span class="status-pill status-pill--paye_total"><i data-lucide="lock-keyhole" aria-hidden="true"></i> Clôturée</span>'
          : '<span class="status-pill status-pill--confirme"><i data-lucide="circle-check" aria-hidden="true"></i> Ouverte</span>';
      }
      var order = ['espece', 'wave', 'orange_money'];
      Object.keys(s.byMethod).forEach(function (m) { if (order.indexOf(m) === -1) order.push(m); });
      var methodRows = order.map(function (m) {
        var val = Number(s.byMethod[m] || 0);
        if (order.indexOf(m) > 2 && !val) return '';
        var pct = s.total > 0 ? Math.round((val / s.total) * 100) : 0;
        return '<div class="method-row' + (m === 'espece' ? ' method-row--cash' : m === 'wave' ? ' method-row--wave' : m === 'orange_money' ? ' method-row--om' : '') + '">' +
          '<div class="method-row__top"><span>' + esc(DB.LABELS.paymentMethod[m] || m) + '</span><strong>' + esc(money(val)) + '</strong></div>' +
          '<div class="method-bar" aria-hidden="true"><span style="width:' + Math.max(0, Math.min(100, pct)) + '%"></span></div>' +
        '</div>';
      }).join('');
      var depositsLine = s.deposits
        ? '<div class="cash-stat"><span>Acomptes</span><strong>' + esc(money(s.deposits)) + '</strong><small>Paiements partiels</small></div>'
        : '';
      var noteVal = s.closed && s.closure && s.closure.note ? s.closure.note : '';
      box.innerHTML = '' +
        '<div class="cash-grid">' +
          '<div class="cash-stat"><span>Avances validées</span><strong>' + esc(money(s.advances)) + '</strong><small>' + s.counts.advances + ' encaissement' + (s.counts.advances > 1 ? 's' : '') + '</small></div>' +
          '<div class="cash-stat"><span>Soldes encaissés</span><strong>' + esc(money(s.balances)) + '</strong><small>' + s.counts.balances + ' paiement' + (s.counts.balances > 1 ? 's' : '') + '</small></div>' +
          depositsLine +
          '<div class="cash-stat"><span>Ventes annexes</span><strong>' + esc(money(s.sales)) + '</strong><small>' + s.counts.sales + ' vente' + (s.counts.sales > 1 ? 's' : '') + '</small></div>' +
          '<div class="cash-stat cash-stat--total"><span>Total encaissé</span><strong>' + esc(money(s.total)) + '</strong><small>' +
            (s.refunds ? 'Remboursements : ' + esc(money(s.refunds)) + ' · Net : ' + esc(money(s.net)) : 'Aucun remboursement') + '</small></div>' +
        '</div>' +
        '<div class="cash-methods"><h3 class="mgr-subtitle">Répartition Espèces / Wave / Orange Money</h3>' + methodRows + '</div>' +
        '<div class="mgr-close">' +
          '<div class="field"><label for="mgr-close-note">Note de clôture (facultative)</label>' +
            '<input id="mgr-close-note" type="text" maxlength="240" placeholder="Ex. Caisse vérifiée, fond laissé sur place" value="' + esc(noteVal) + '"' + (s.closed ? ' disabled' : '') + '></div>' +
          '<div class="mgr-actions">' +
            '<button type="button" class="btn btn--pitch" data-mgr-action="close-day"' + (s.closed || state.busy ? ' disabled' : '') + '><i data-lucide="lock-keyhole" aria-hidden="true"></i><span>' + (s.closed ? 'Journée clôturée' : 'Clôturer la journée') + '</span></button>' +
            '<button type="button" class="btn btn--outline btn--sm" data-mgr-action="export-json"><i data-lucide="download" aria-hidden="true"></i><span>Export JSON</span></button>' +
            '<button type="button" class="btn btn--outline btn--sm" data-mgr-action="export-csv"><i data-lucide="file-spreadsheet" aria-hidden="true"></i><span>Export CSV</span></button>' +
          '</div>' +
        '</div>' +
        (s.closed && s.closure
          ? '<p class="mgr-closed"><i data-lucide="lock-keyhole" aria-hidden="true"></i><span>Journée clôturée le ' + esc(DB.format.dateTime(s.closure.closed_at)) + ' · ' + esc(s.closure.id) +
            (s.closure.note ? ' · ' + esc(s.closure.note) : '') + '</span></p>'
          : '');
    }

    function csvCell(value) {
      var s = String(value == null ? '' : value);
      if (/[";\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
      return s;
    }

    function buildCashCsv(s) {
      var lines = [];
      lines.push(['Date', 'Type', 'Libellé', 'Mode', 'Montant FCFA'].map(csvCell).join(';'));
      s.transactions.forEach(function (t) {
        var amount = Math.round(Number(t.amount) || 0) * (t.type === 'refund' ? -1 : 1);
        lines.push([t.date, DB.LABELS.txCategory[t.category] || t.category, t.label || '', DB.LABELS.paymentMethod[t.method] || t.method, amount].map(csvCell).join(';'));
      });
      lines.push('');
      lines.push(['Synthèse', 'Montant FCFA'].map(csvCell).join(';'));
      [
        ['Avances validées', s.advances], ['Soldes encaissés', s.balances], ['Acomptes', s.deposits],
        ['Ventes annexes', s.sales], ['Autres encaissements', s.others], ['Remboursements', s.refunds],
        ['Total encaissé', s.total], ['Net', s.net]
      ].forEach(function (row) { lines.push(row.map(csvCell).join(';')); });
      lines.push('');
      lines.push(['Mode de paiement', 'Montant FCFA'].map(csvCell).join(';'));
      Object.keys(s.byMethod).forEach(function (m) {
        lines.push([DB.LABELS.paymentMethod[m] || m, s.byMethod[m]].map(csvCell).join(';'));
      });
      return '\uFEFF' + lines.join('\r\n');
    }

    function buildCashJson(s) {
      var venue = DB.getSetting('venue') || {};
      return JSON.stringify({
        venue: { name: venue.name || "Complexe Sportif D'Batdis", city: venue.city || '', zone: venue.zone || '', whatsapp: venue.whatsapp || '' },
        date: s.date,
        generated_at: new Date().toISOString(),
        closed: s.closed,
        closure: s.closure,
        summary: {
          advances: s.advances, balances: s.balances, deposits: s.deposits, others: s.others,
          sales: s.sales, refunds: s.refunds, total: s.total, net: s.net,
          byMethod: s.byMethod, counts: s.counts
        },
        transactions: s.transactions,
        sales: s.salesList,
        bookings: DB.bookings.byDate(s.date)
      }, null, 2);
    }

    function downloadFile(filename, content, mime) {
      try {
        var url = null;
        if (window.URL && typeof window.URL.createObjectURL === 'function' && typeof window.Blob === 'function') {
          url = window.URL.createObjectURL(new window.Blob([content], { type: mime }));
        }
        var a = document.createElement('a');
        a.href = url || ('data:' + mime + ';charset=utf-8,' + encodeURIComponent(content));
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        if (url) {
          window.setTimeout(function () { try { window.URL.revokeObjectURL(url); } catch (e) { /* ignoré */ } }, 800);
        }
        return true;
      } catch (e) {
        return false;
      }
    }

    function exportCash(format) {
      var fmt = format === 'csv' ? 'csv' : 'json';
      var t = today();
      var s = DB.cash.summary(t);
      var content = fmt === 'csv' ? buildCashCsv(s) : buildCashJson(s);
      var filename = 'dfa-caisse-' + t + '.' + fmt;
      var ok = downloadFile(filename, content, fmt === 'csv' ? 'text/csv;charset=utf-8' : 'application/json');
      try { DB.cash.logExport(t, fmt, 'gerant'); } catch (e) { /* journal facultatif */ }
      showToast(ok ? 'Export ' + fmt.toUpperCase() + ' généré · ' + filename : 'Export ' + fmt.toUpperCase() + ' prêt (téléchargement bloqué)', ok ? undefined : 'error');
      refreshIcons();
    }

    /* ---------- Rendu global & rafraîchissements ---------- */
    function refreshAll() {
      if (!state.rendered || !view) return;
      renderKpis();
      renderPending();
      renderPlanning();
      renderDirectSlots();
      renderDirectResult();
      renderSales();
      renderCash();
      refreshIcons();
      updateShellStatus();
    }

    function renderAll() {
      ensureDates();
      view.innerHTML = skeletonHtml();
      var dateInput = view.querySelector('#dm-date');
      if (dateInput) dateInput.min = today();
      state.pendingReject = null;
      state.payFor = null;
      state.cancelFor = null;
      renderKpis();
      renderPending();
      renderPlanning();
      renderDirectSlots();
      renderDirectResult();
      renderSales();
      renderCash();
      syncSaleTotal();
      refreshIcons();
    }

    /* ---------- Événements ---------- */
    function setBusy(flag) {
      state.busy = !!flag;
    }

    function refreshAfterBookingChange() {
      renderKpis();
      renderPending();
      renderPlanning();
      renderDirectSlots();
      renderDirectResult();
      renderSales();
      renderCash();
      refreshIcons();
      updateShellStatus();
    }

    function onViewClick(event) {
      if (!view) return;
      var el = event.target && event.target.closest ? event.target.closest('[data-mgr-action]') : null;
      if (!el || !view.contains(el)) return;
      var action = el.getAttribute('data-mgr-action');
      var id = el.getAttribute('data-id');

      if (action === 'preset-sale') {
        var labelEl = view.querySelector('#sm-label');
        var catEl = view.querySelector('#sm-category');
        var unitEl = view.querySelector('#sm-unit');
        var qtyEl = view.querySelector('#sm-qty');
        if (labelEl) labelEl.value = el.getAttribute('data-label') || '';
        if (catEl) catEl.value = el.getAttribute('data-category') || 'buvette';
        if (unitEl) unitEl.value = el.getAttribute('data-price') || '';
        if (qtyEl) qtyEl.value = '1';
        setFormError('#sm-error', '');
        syncSaleTotal();
        if (qtyEl) { try { qtyEl.focus(); qtyEl.select(); } catch (e) { focusEl(qtyEl); } }
        return;
      }

      if (action === 'validate-advance' && id) {
        try {
          var vb = DB.bookings.validateAdvance(id, { actor: 'gerant' });
          refreshAfterBookingChange();
          showToast('Avance de ' + money(vb.amount_paid) + ' validée · ' + (vb.ticket_code || id) + ' confirmé');
        } catch (err) {
          showToast(err.message || 'Validation impossible.', 'error');
          refreshAfterBookingChange();
        }
        return;
      }

      if (action === 'toggle-reject' && id) {
        state.pendingReject = state.pendingReject === id ? null : id;
        renderPending();
        refreshIcons();
        if (state.pendingReject) {
          var input = view.querySelector('[data-mgr-reject-panel="' + state.pendingReject + '"] [data-mgr-reject-input]');
          focusEl(input);
        }
        return;
      }

      if (action === 'cancel-reject') {
        state.pendingReject = null;
        renderPending();
        refreshIcons();
        return;
      }

      if (action === 'confirm-reject' && id) {
        var panel = view.querySelector('[data-mgr-reject-panel="' + id + '"]');
        var field = panel ? panel.querySelector('[data-mgr-reject-input]') : null;
        var reason = field ? field.value : '';
        var errEl = view.querySelector('#mgr-reject-err-' + id);
        if (!reason.trim()) {
          if (errEl) { errEl.textContent = 'Indiquez le motif du rejet (3 caractères minimum).'; errEl.hidden = false; }
          focusEl(field);
          return;
        }
        try {
          var rb = DB.bookings.rejectAdvance(id, { reason: reason, actor: 'gerant' });
          state.pendingReject = null;
          refreshAfterBookingChange();
          showToast('Demande ' + (rb.ticket_code || id) + ' rejetée · créneau libéré');
        } catch (err) {
          if (errEl) { errEl.textContent = err.message || 'Rejet impossible.'; errEl.hidden = false; }
          focusEl(field);
        }
        return;
      }

      if (action === 'mark-arrival' && id) {
        try {
          var ab = DB.bookings.markArrival(id, { actor: 'gerant' });
          refreshAfterBookingChange();
          showToast('Arrivée pointée · match lancé (' + (ab.ticket_code || id) + ')');
        } catch (err) {
          showToast(err.message || 'Pointage impossible.', 'error');
        }
        return;
      }

      if (action === 'toggle-pay' && id) {
        state.payFor = state.payFor === id ? null : id;
        if (state.payFor) state.cancelFor = null;
        renderPlanning();
        refreshIcons();
        if (state.payFor) {
          var amt = view.querySelector('[data-mgr-pay-panel="' + state.payFor + '"] [data-mgr-pay-amount]');
          focusEl(amt);
        }
        return;
      }

      if (action === 'cancel-pay') {
        state.payFor = null;
        renderPlanning();
        refreshIcons();
        return;
      }

      if (action === 'confirm-pay' && id) {
        var payPanel = view.querySelector('[data-mgr-pay-panel="' + id + '"]');
        if (!payPanel) return;
        var amountEl = payPanel.querySelector('[data-mgr-pay-amount]');
        var methodEl = payPanel.querySelector('[data-mgr-pay-method]');
        var refEl = payPanel.querySelector('[data-mgr-pay-ref]');
        var payErr = payPanel.querySelector('[data-mgr-pay-error]');
        var rawAmount = amountEl ? String(amountEl.value).trim() : '';
        var amount = rawAmount === '' ? null : Number(rawAmount);
        if (amount != null && !isFinite(amount)) {
          if (payErr) { payErr.textContent = 'Montant invalide.'; payErr.hidden = false; }
          return;
        }
        try {
          var pb = DB.bookings.collectBalance(id, {
            amount: amount == null ? undefined : amount,
            method: methodEl ? methodEl.value : 'espece',
            reference: refEl ? refEl.value : '',
            actor: 'gerant'
          });
          state.payFor = null;
          refreshAfterBookingChange();
          showToast(pb.status === 'paye_total'
            ? 'Solde encaissé · ' + (pb.ticket_code || id) + ' intégralement payé'
            : 'Encaissement partiel enregistré · reste ' + money(remainingOf(pb)));
        } catch (err) {
          if (payErr) { payErr.textContent = err.message || 'Encaissement impossible.'; payErr.hidden = false; }
          focusEl(amountEl);
        }
        return;
      }

      if (action === 'toggle-cancel' && id) {
        state.cancelFor = state.cancelFor === id ? null : id;
        if (state.cancelFor) state.payFor = null;
        renderPlanning();
        refreshIcons();
        if (state.cancelFor) {
          var txt = view.querySelector('[data-mgr-cancel-panel="' + state.cancelFor + '"] [data-mgr-cancel-input]');
          focusEl(txt);
        }
        return;
      }

      if (action === 'cancel-cancel') {
        state.cancelFor = null;
        renderPlanning();
        refreshIcons();
        return;
      }

      if (action === 'confirm-cancel' && id) {
        var cPanel = view.querySelector('[data-mgr-cancel-panel="' + id + '"]');
        var cField = cPanel ? cPanel.querySelector('[data-mgr-cancel-input]') : null;
        var cErr = cPanel ? cPanel.querySelector('[data-mgr-cancel-error]') : null;
        var cReason = cField ? cField.value : '';
        if (!cReason.trim()) {
          if (cErr) { cErr.textContent = 'Indiquez le motif d’annulation (3 caractères minimum).'; cErr.hidden = false; }
          focusEl(cField);
          return;
        }
        try {
          var cb = DB.bookings.cancel(id, { reason: cReason, actor: 'gerant' });
          state.cancelFor = null;
          refreshAfterBookingChange();
          showToast('Réservation ' + (cb.ticket_code || id) + ' annulée · créneau libéré');
        } catch (err) {
          if (cErr) { cErr.textContent = err.message || 'Annulation impossible.'; cErr.hidden = false; }
          focusEl(cField);
        }
        return;
      }

      if (action === 'close-day') {
        if (state.busy) return;
        var noteEl = view.querySelector('#mgr-close-note');
        setBusy(true);
        try {
          var day = today();
          var cl = DB.cash.closeDay(day, { note: noteEl ? noteEl.value : '', actor: 'gerant' });
          setBusy(false);
          refreshAfterBookingChange();
          showToast('Journée clôturée · caisse ' + money(cl.total) + ' (' + cl.id + ')');
        } catch (err) {
          setBusy(false);
          showToast(err.message || 'Clôture impossible.', 'error');
          renderCash();
          refreshIcons();
        }
        return;
      }

      if (action === 'export-json' || action === 'export-csv') {
        exportCash(action === 'export-csv' ? 'csv' : 'json');
      }
    }

    function onViewInput(event) {
      if (!view) return;
      var t = event.target;
      if (!t || !t.id) return;
      if (t.id === 'mgr-planning-search') {
        state.search = t.value;
        renderPlanning();
        refreshIcons();
        return;
      }
      if (t.id === 'sm-qty' || t.id === 'sm-unit') {
        setFormError('#sm-error', '');
        syncSaleTotal();
        return;
      }
      if (t.id === 'dm-phone') {
        var formatted = formatPhoneDigits(t.value);
        if (t.value !== formatted) t.value = formatted;
        setFormError('#dm-error', '');
        return;
      }
      if (t.id === 'dm-name' || t.id === 'dm-ref') {
        setFormError('#dm-error', '');
      }
    }

    function onViewFieldChange(event) {
      if (!view) return;
      var t = event.target;
      if (!t || !t.id) return;
      if (t.id === 'mgr-planning-date') {
        if (isISO(t.value)) {
          state.date = t.value;
          state.payFor = null;
          state.cancelFor = null;
          renderPlanning();
          refreshIcons();
        } else {
          t.value = state.date;
        }
        return;
      }
      if (t.id === 'dm-date') {
        var val = t.value;
        var t0 = today();
        if (!isISO(val) || val < t0) {
          state.directDate = t0;
          t.value = t0;
        } else {
          state.directDate = val;
          state.directSlot = '';
        }
        setFormError('#dm-error', '');
        renderDirectSlots();
        return;
      }
      if (t.id === 'dm-slot') {
        state.directSlot = t.value;
        setFormError('#dm-error', '');
        syncDirectUi();
        return;
      }
      if (t.name === 'dm_payment') {
        setFormError('#dm-error', '');
      }
    }

    function onViewSubmit(event) {
      if (!view) return;
      var form = event.target;
      if (!form || !form.id) return;
      if (form.id === 'mgr-planning-search-form') {
        event.preventDefault();
        var sInput = view.querySelector('#mgr-planning-search');
        state.search = sInput ? sInput.value : '';
        renderPlanning();
        refreshIcons();
        return;
      }
      if (form.id === 'mgr-direct-form') {
        event.preventDefault();
        submitDirect();
        return;
      }
      if (form.id === 'mgr-sale-form') {
        event.preventDefault();
        submitSale();
      }
    }

    function submitDirect() {
      var nameEl = view.querySelector('#dm-name');
      var phoneEl = view.querySelector('#dm-phone');
      var slotEl = view.querySelector('#dm-slot');
      var methodEl = view.querySelector('#dm-method');
      var refEl = view.querySelector('#dm-ref');
      var checked = view.querySelector('input[name="dm_payment"]:checked');
      var option = checked ? checked.value : 'advance';
      var slotVal = slotEl && !slotEl.disabled ? String(slotEl.value || '') : '';
      setFormError('#dm-error', '');
      if (nameEl && !nameEl.value.trim()) {
        setFormError('#dm-error', 'Indiquez le nom du client ou de l’équipe.');
        focusEl(nameEl);
        return;
      }
      if (phoneEl && !phoneEl.value.replace(/\D/g, '')) {
        setFormError('#dm-error', 'Indiquez un numéro de téléphone sénégalais (ex. 77 123 45 67).');
        focusEl(phoneEl);
        return;
      }
      if (!slotVal || slotVal.indexOf('|') === -1) {
        setFormError('#dm-error', 'Aucun créneau libre sélectionné pour cette date.');
        focusEl(slotEl);
        return;
      }
      var parts = slotVal.split('|');
      try {
        var b = DB.bookings.createDirect({
          client_name: nameEl ? nameEl.value : '',
          client_phone: phoneEl ? phoneEl.value : '',
          date: state.directDate,
          start_time: parts[0],
          end_time: parts[1],
          payment_option: option,
          payment_method: methodEl ? methodEl.value : 'espece',
          reference: refEl ? refEl.value : '',
          actor: 'gerant'
        });
        state.lastDirect = b;
        state.directSlot = '';
        if (nameEl) nameEl.value = '';
        if (phoneEl) phoneEl.value = '';
        if (refEl) refEl.value = '';
        refreshAfterBookingChange();
        showToast('Réservation directe ' + b.ticket_code + ' créée · ' + money(b.amount_paid) + ' encaissés');
        focusEl(nameEl);
      } catch (err) {
        if (err && err.code === 'SLOT_TAKEN') state.directSlot = '';
        renderDirectSlots();
        setFormError('#dm-error', err.message || 'Création impossible.');
        if (err && err.code === 'SLOT_TAKEN') focusEl(slotEl);
        else focusEl(phoneEl);
      }
    }

    function submitSale() {
      var labelEl = view.querySelector('#sm-label');
      var catEl = view.querySelector('#sm-category');
      var qtyEl = view.querySelector('#sm-qty');
      var unitEl = view.querySelector('#sm-unit');
      var methodEl = view.querySelector('#sm-method');
      setFormError('#sm-error', '');
      if (labelEl && !labelEl.value.trim()) {
        setFormError('#sm-error', 'Indiquez le produit ou la prestation vendue.');
        focusEl(labelEl);
        return;
      }
      try {
        var s = DB.sales.create({
          label: labelEl ? labelEl.value : '',
          category: catEl ? catEl.value : 'buvette',
          quantity: qtyEl ? qtyEl.value : 1,
          unit_price: unitEl ? unitEl.value : '',
          method: methodEl ? methodEl.value : 'espece',
          date: today(),
          actor: 'gerant'
        });
        if (labelEl) labelEl.value = '';
        if (qtyEl) qtyEl.value = '1';
        if (unitEl) unitEl.value = '';
        syncSaleTotal();
        refreshAfterBookingChange();
        showToast('Vente enregistrée · ' + s.label + ' ×' + s.quantity + ' = ' + money(s.total));
        focusEl(labelEl);
      } catch (err) {
        setFormError('#sm-error', err.message || 'Vente impossible.');
        focusEl(unitEl);
      }
    }

    function bindView() {
      if (!view) return;
      view.addEventListener('click', onViewClick);
      view.addEventListener('input', onViewInput);
      view.addEventListener('change', onViewFieldChange);
      view.addEventListener('submit', onViewSubmit);
    }

    function onViewChangeEvent(event) {
      var detail = event && event.detail ? event.detail : {};
      if (detail.route === 'gerant' && detail.unlocked) {
        state.rendered = true;
        ensureDates();
        renderAll();
      } else {
        unmount();
      }
    }

    function unmount() {
      state.rendered = false;
      state.pendingReject = null;
      state.payFor = null;
      state.cancelFor = null;
      state.lastDirect = null;
      state.busy = false;
      if (view) view.innerHTML = '';
    }

    function init() {
      view = document.getElementById('view-manager');
      if (!view) return;
      if (!DB.bookings || typeof DB.bookings.validateAdvance !== 'function' ||
          !DB.cash || typeof DB.cash.summary !== 'function' || !DB.sales) {
        console.warn('[DFA_APP] Helpers Étape 3 absents de db.js — Espace Gérant non monté.');
        return;
      }
      bindView();
      window.addEventListener('dfa:viewchange', onViewChangeEvent);
    }

    return { init: init };
  })();

  /* ------------------------------------------------------------------ *
   * 10 quater. Espace Propriétaire (Étape 4) — tableau de bord financier,
   * dépenses, journal d'audit, configuration, PIN & sauvegardes
   * ------------------------------------------------------------------ */
  var Owner = (function () {
    var view = null;
    var state = {
      rendered: false,
      period: 'today',
      expenseCategory: '',
      expenseMethod: '',
      expenseSearch: '',
      auditAction: '',
      auditQuery: '',
      confirmExpense: null
    };

    var PERIODS = [
      { value: 'today', label: 'Aujourd’hui' },
      { value: '7d', label: '7 jours' },
      { value: '30d', label: '30 jours' },
      { value: 'month', label: 'Mois en cours' }
    ];
    var EXPENSE_CATS = [
      { value: 'electricite', label: 'Électricité', icon: 'zap' },
      { value: 'gardiennage', label: 'Gardiennage', icon: 'shield' },
      { value: 'entretien_pelouse', label: 'Entretien pelouse', icon: 'leaf' },
      { value: 'eau', label: 'Eau', icon: 'droplets' },
      { value: 'autre', label: 'Autre', icon: 'receipt' }
    ];
    var METHODS = [
      { value: 'espece', label: 'Espèces', icon: 'hand-coins', rowClass: 'method-row--espece' },
      { value: 'wave', label: 'Wave', icon: 'waves', rowClass: 'method-row--wave' },
      { value: 'orange_money', label: 'Orange Money', icon: 'smartphone', rowClass: 'method-row--om' }
    ];
    var AUDIT_FILTERS = [
      { value: 'advance.validate', label: 'Avances validées' },
      { value: 'advance.reject', label: 'Avances rejetées' },
      { value: 'balance.collect', label: 'Soldes encaissés' },
      { value: 'booking.cancel', label: 'Réservations annulées' },
      { value: 'sale.create', label: 'Ventes annexes' },
      { value: 'cash.close', label: 'Clôtures de caisse' },
      { value: 'settings.update', label: 'Paramètres modifiés' }
    ];
    var AUDIT_META = {
      'advance.validate': { label: 'Avance validée', icon: 'badge-check', tone: '' },
      'advance.reject': { label: 'Avance rejetée', icon: 'ban', tone: 'owner-audit-row--danger' },
      'booking.cancel': { label: 'Réservation annulée', icon: 'circle-x', tone: 'owner-audit-row--danger' },
      'balance.collect': { label: 'Solde encaissé', icon: 'hand-coins', tone: '' },
      'sale.create': { label: 'Vente annexe', icon: 'cup-soda', tone: '' },
      'cash.close': { label: 'Clôture de caisse', icon: 'lock-keyhole', tone: 'owner-audit-row--closure' },
      'cash.export': { label: 'Export de caisse', icon: 'file-spreadsheet', tone: '' },
      'settings.update': { label: 'Paramètre modifié', icon: 'settings-2', tone: 'owner-audit-row--sensitive' },
      'pin.update': { label: 'PIN renouvelé', icon: 'key-round', tone: 'owner-audit-row--sensitive' },
      'expense.create': { label: 'Dépense enregistrée', icon: 'receipt', tone: '' },
      'expense.delete': { label: 'Dépense supprimée', icon: 'trash-2', tone: 'owner-audit-row--sensitive' },
      'payment.record': { label: 'Paiement enregistré', icon: 'wallet', tone: '' },
      'payment.declared': { label: 'Paiement déclaré', icon: 'wallet', tone: '' },
      'booking.create': { label: 'Réservation créée', icon: 'ticket', tone: '' },
      'booking.update': { label: 'Réservation modifiée', icon: 'ticket', tone: '' },
      'booking.status': { label: 'Statut réservation', icon: 'ticket', tone: '' },
      'booking.arrival': { label: 'Arrivée pointée', icon: 'flag', tone: '' },
      'transaction.create': { label: 'Transaction', icon: 'hand-coins', tone: '' },
      'auth.unlock': { label: 'Déverrouillage', icon: 'unlock', tone: '' },
      'auth.lock': { label: 'Verrouillage', icon: 'lock', tone: '' },
      'auth.auto_lock': { label: 'Verrouillage auto', icon: 'lock', tone: '' },
      'auth.fail': { label: 'Échec de PIN', icon: 'shield-alert', tone: 'owner-audit-row--danger' },
      'data.export': { label: 'Sauvegarde exportée', icon: 'download', tone: '' },
      'data.import': { label: 'Sauvegarde importée', icon: 'upload', tone: 'owner-audit-row--sensitive' },
      'data.reset': { label: 'Réinitialisation démo', icon: 'refresh-cw', tone: 'owner-audit-row--sensitive' },
      'system.init': { label: 'Initialisation', icon: 'database', tone: '' }
    };

    /* ---------- Utilitaires ---------- */
    function esc(value) {
      return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    function money(value) { return DB.format.money(value); }
    function today() { return DB.format.today(); }
    function isISO(v) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) return false;
      return !isNaN(new Date(v + 'T12:00:00').getTime());
    }
    function normText(v) {
      var s = String(v == null ? '' : v).toLowerCase();
      try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) { /* ignoré */ }
      return s.replace(/\s+/g, ' ').trim();
    }
    function pctText(n) {
      var v = Math.round((Number(n) || 0) * 10) / 10;
      return String(v).replace('.', ',') + ' %';
    }
    function hoursText(minutes) {
      var h = Math.round(((Number(minutes) || 0) / 60) * 10) / 10;
      return String(h).replace('.', ',') + ' h';
    }
    function actorLabel(actor) {
      return DB.LABELS.actor[actor] || actor || '';
    }
    function focusEl(el) {
      if (!el) return;
      try { el.focus({ preventScroll: false }); } catch (e) { try { el.focus(); } catch (e2) { /* ignoré */ } }
    }
    function setFormError(sel, message) {
      var el = view ? view.querySelector(sel) : null;
      if (!el) return;
      el.textContent = message || '';
      el.hidden = !message;
    }
    function downloadFile(filename, content, mime) {
      try {
        var url = null;
        if (window.URL && typeof window.URL.createObjectURL === 'function' && typeof window.Blob === 'function') {
          url = window.URL.createObjectURL(new window.Blob([content], { type: mime }));
        }
        var a = document.createElement('a');
        a.href = url || ('data:' + mime + ';charset=utf-8,' + encodeURIComponent(content));
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        if (url) {
          window.setTimeout(function () { try { window.URL.revokeObjectURL(url); } catch (e) { /* ignoré */ } }, 800);
        }
        return true;
      } catch (e) {
        return false;
      }
    }

    /* ---------- Fragments de formulaire ---------- */
    function periodBtnsHtml() {
      return PERIODS.map(function (p) {
        return '<button type="button" class="owner-period-btn" data-owner-action="set-period" data-period="' +
          esc(p.value) + '" aria-pressed="false">' + esc(p.label) + '</button>';
      }).join('');
    }
    function expCatSelect(id, value, allLabel) {
      var html = allLabel ? '<option value="">' + esc(allLabel) + '</option>' : '';
      EXPENSE_CATS.forEach(function (c) {
        html += '<option value="' + esc(c.value) + '"' + (c.value === value ? ' selected' : '') + '>' + esc(c.label) + '</option>';
      });
      return '<select id="' + esc(id) + '">' + html + '</select>';
    }
    function methodSelect(id, value, allLabel) {
      var html = allLabel ? '<option value="">' + esc(allLabel) + '</option>' : '';
      METHODS.forEach(function (m) {
        html += '<option value="' + esc(m.value) + '"' + (m.value === value ? ' selected' : '') + '>' + esc(m.label) + '</option>';
      });
      return '<select id="' + esc(id) + '">' + html + '</select>';
    }
    function kpiCard(label, value, hint, mod) {
      return '<div class="kpi owner-kpi' + (mod ? ' ' + mod : '') + '">' +
        '<span class="kpi__label">' + esc(label) + '</span>' +
        '<strong class="kpi__value">' + esc(value) + '</strong>' +
        '<span class="kpi__hint">' + esc(hint) + '</span>' +
      '</div>';
    }

    /* ---------- Squelette ---------- */
    function skeletonHtml() {
      var auditOpts = AUDIT_FILTERS.map(function (a) {
        return '<option value="' + esc(a.value) + '"' + (a.value === state.auditAction ? ' selected' : '') + '>' +
          esc(a.label) + ' (' + esc(a.value) + ')</option>';
      }).join('');
      return '' +
        '<div class="owner mgr">' +
          '<section class="client-hero owner-hero" aria-labelledby="owner-hero-title">' +
            '<p class="client-eyebrow"><i data-lucide="crown" aria-hidden="true"></i><span>Espace Propriétaire · Pilotage financier & gouvernance</span></p>' +
            '<h1 id="owner-hero-title" class="client-hero__title">La vision claire, <span>les comptes à nu.</span></h1>' +
            '<p class="client-hero__text">Suivez l’encaissement réel, maîtrisez les dépenses, contrôlez chaque opération du journal d’audit, ajustez les tarifs et sécurisez l’accès à votre complexe.</p>' +
            '<ul class="client-hero__facts">' +
              '<li><i data-lucide="calendar-days" aria-hidden="true"></i><span id="owner-hero-range"></span></li>' +
              '<li><i data-lucide="gauge" aria-hidden="true"></i><span id="owner-hero-occupancy"></span></li>' +
              '<li><i data-lucide="shield-alert" aria-hidden="true"></i><span id="owner-hero-gaps"></span></li>' +
            '</ul>' +
          '</section>' +

          '<section class="client-card owner-card" id="owner-section-dashboard" aria-labelledby="owner-dashboard-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Pilotage financier</p><h2 class="client-card__title" id="owner-dashboard-title">Tableau de bord financier</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="trending-up" aria-hidden="true"></i><span>Période</span></span>' +
            '</header>' +
            '<div class="owner-periods" role="group" aria-label="Période analysée">' + periodBtnsHtml() + '</div>' +
            '<p class="owner-range" id="owner-period-label"></p>' +
            '<div class="mgr-kpis owner-kpis" id="owner-kpis" aria-label="Indicateurs financiers"></div>' +
            '<div id="owner-dashboard-body"></div>' +
          '</section>' +

          '<section class="client-card owner-card" id="owner-section-expenses" aria-labelledby="owner-expenses-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Dépenses</p><h2 class="client-card__title" id="owner-expenses-title">Gestion des dépenses</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="receipt" aria-hidden="true"></i><span id="owner-expenses-count">0</span></span>' +
            '</header>' +
            '<form id="owner-expense-form" class="mgr-form owner-form" novalidate autocomplete="off">' +
              '<div class="mgr-form-grid">' +
                '<div class="field mgr-form-grid__wide"><label for="owner-expense-label">Libellé <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="owner-expense-label" name="label" type="text" maxlength="120" placeholder="Ex. Facture Senelec novembre" autocomplete="off"></div>' +
                '<div class="field"><label for="owner-expense-category">Catégorie <span class="field__req" aria-hidden="true">*</span></label>' + expCatSelect('owner-expense-category', 'electricite', null) + '</div>' +
                '<div class="field"><label for="owner-expense-amount">Montant (FCFA) <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="owner-expense-amount" name="amount" type="number" inputmode="numeric" min="1" step="1" placeholder="Ex. 15000"></div>' +
                '<div class="field"><label for="owner-expense-date">Date <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<input id="owner-expense-date" name="date" type="date" value="' + esc(today()) + '" max="' + esc(today()) + '"></div>' +
                '<div class="field"><label for="owner-expense-method">Mode de paiement <span class="field__req" aria-hidden="true">*</span></label>' + methodSelect('owner-expense-method', 'espece', null) + '</div>' +
              '</div>' +
              '<div id="owner-expense-error" class="form-error" role="alert" hidden></div>' +
              '<div class="mgr-actions owner-form-actions"><button type="submit" class="btn btn--primary btn--sm"><i data-lucide="plus" aria-hidden="true"></i><span>Enregistrer la dépense</span></button></div>' +
            '</form>' +
            '<div class="mgr-toolbar owner-toolbar">' +
              '<div class="field owner-filter-field"><label for="owner-expense-filter-category">Filtrer par catégorie</label>' +
                expCatSelect('owner-expense-filter-category', state.expenseCategory, 'Toutes les catégories') + '</div>' +
              '<div class="field owner-filter-field"><label for="owner-expense-filter-method">Filtrer par mode</label>' +
                methodSelect('owner-expense-filter-method', state.expenseMethod, 'Tous les modes') + '</div>' +
              '<div class="field owner-filter-field owner-filter-field--search"><label for="owner-expense-filter-search">Recherche</label>' +
                '<input id="owner-expense-filter-search" type="search" maxlength="80" placeholder="Libellé, note, EX-…" value="' + esc(state.expenseSearch) + '" autocomplete="off"></div>' +
            '</div>' +
            '<p class="owner-filter-summary" id="owner-expenses-summary"></p>' +
            '<div id="owner-expenses-list" class="mgr-list" aria-live="polite"></div>' +
          '</section>' +

          '<section class="client-card owner-card" id="owner-section-audit" aria-labelledby="owner-audit-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Anti-fraude</p><h2 class="client-card__title" id="owner-audit-title">Journal d’audit</h2></div>' +
              '<span class="client-card__badge owner-badge--audit"><i data-lucide="scroll-text" aria-hidden="true"></i><span id="owner-audit-count">0</span></span>' +
            '</header>' +
            '<p class="client-hint"><i data-lucide="info" aria-hidden="true"></i><span>Chaque validation, rejet, annulation, vente, clôture ou modification de paramètre est horodatée. Les rejets, annulations et clôtures sont mis en évidence.</span></p>' +
            '<div class="mgr-toolbar owner-toolbar">' +
              '<div class="field owner-filter-field"><label for="owner-audit-action">Type d’action</label>' +
                '<select id="owner-audit-action"><option value="">Toutes les actions</option>' + auditOpts + '</select></div>' +
              '<form id="owner-audit-search-form" class="field owner-filter-field owner-filter-field--search" role="search">' +
                '<label for="owner-audit-search">Recherche (ticket, acteur, motif…)</label>' +
                '<div class="owner-search-wrap"><i data-lucide="search" aria-hidden="true"></i>' +
                  '<input id="owner-audit-search" type="search" maxlength="100" placeholder="DFA-XXXX, gérant, motif…" value="' + esc(state.auditQuery) + '" autocomplete="off"></div>' +
              '</form>' +
            '</div>' +
            '<div id="owner-audit-list" class="owner-audit-list" aria-live="polite"></div>' +
          '</section>' +

          '<section class="client-card owner-card" id="owner-section-settings" aria-labelledby="owner-settings-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Configuration dynamique</p><h2 class="client-card__title" id="owner-settings-title">Tarifs, établissement & sécurité</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="settings-2" aria-hidden="true"></i><span>Effet immédiat</span></span>' +
            '</header>' +
            '<h3 class="owner-subtitle"><i data-lucide="coins" aria-hidden="true"></i><span>Tarifs DFA & avance par défaut</span></h3>' +
            '<form id="owner-pricing-form" class="mgr-form owner-form" novalidate autocomplete="off">' +
              '<div class="mgr-form-grid">' +
                '<div class="field"><label for="owner-rate-lun-jeu-day">Lun – Jeu · Journée (FCFA)</label>' +
                  '<input id="owner-rate-lun-jeu-day" name="rate_lun_jeu_day" type="number" min="500" step="500" inputmode="numeric"></div>' +
                '<div class="field"><label for="owner-rate-lun-jeu-evening">Lun – Jeu · Soirée (FCFA)</label>' +
                  '<input id="owner-rate-lun-jeu-evening" name="rate_lun_jeu_evening" type="number" min="500" step="500" inputmode="numeric"></div>' +
                '<div class="field"><label for="owner-rate-ven-sam-day">Ven – Sam · Journée (FCFA)</label>' +
                  '<input id="owner-rate-ven-sam-day" name="rate_ven_sam_day" type="number" min="500" step="500" inputmode="numeric"></div>' +
                '<div class="field"><label for="owner-rate-ven-sam-evening">Ven – Sam · Soirée (FCFA)</label>' +
                  '<input id="owner-rate-ven-sam-evening" name="rate_ven_sam_evening" type="number" min="500" step="500" inputmode="numeric"></div>' +
                '<div class="field"><label for="owner-rate-dim-day">Dimanche · Journée (FCFA)</label>' +
                  '<input id="owner-rate-dim-day" name="rate_dim_day" type="number" min="500" step="500" inputmode="numeric"></div>' +
                '<div class="field"><label for="owner-rate-dim-evening">Dimanche · Soirée (FCFA)</label>' +
                  '<input id="owner-rate-dim-evening" name="rate_dim_evening" type="number" min="500" step="500" inputmode="numeric"></div>' +
                '<div class="field mgr-form-grid__wide"><label for="owner-default-advance">Avance par défaut (FCFA)</label>' +
                  '<input id="owner-default-advance" name="default_advance" type="number" min="0" step="500" inputmode="numeric">' +
                  '<p class="field__hint">Appliquée aux nouvelles demandes de l’Espace Client et aux réservations directes sans avance précisée.</p></div>' +
              '</div>' +
              '<div id="owner-pricing-error" class="form-error" role="alert" hidden></div>' +
              '<div class="mgr-actions owner-form-actions"><button type="submit" class="btn btn--primary btn--sm"><i data-lucide="save" aria-hidden="true"></i><span>Enregistrer les tarifs</span></button></div>' +
            '</form>' +
            '<h3 class="owner-subtitle"><i data-lucide="building-2" aria-hidden="true"></i><span>Coordonnées de l’établissement</span></h3>' +
            '<form id="owner-venue-form" class="mgr-form owner-form" novalidate autocomplete="off">' +
              '<div class="mgr-form-grid">' +
                '<div class="field"><label for="owner-venue-name">Nom du complexe</label>' +
                  '<input id="owner-venue-name" name="venue_name" type="text" maxlength="80" autocomplete="off"></div>' +
                '<div class="field"><label for="owner-venue-city">Ville / commune</label>' +
                  '<input id="owner-venue-city" name="venue_city" type="text" maxlength="80" autocomplete="off"></div>' +
                '<div class="field"><label for="owner-venue-zone">Zone / quartier</label>' +
                  '<input id="owner-venue-zone" name="venue_zone" type="text" maxlength="80" autocomplete="off"></div>' +
                '<div class="field"><label for="owner-venue-whatsapp">WhatsApp (Sénégal)</label>' +
                  '<input id="owner-venue-whatsapp" name="venue_whatsapp" type="tel" maxlength="24" placeholder="+221 77 902 78 78" autocomplete="off"></div>' +
              '</div>' +
              '<div id="owner-venue-error" class="form-error" role="alert" hidden></div>' +
              '<div class="mgr-actions owner-form-actions"><button type="submit" class="btn btn--primary btn--sm"><i data-lucide="save" aria-hidden="true"></i><span>Enregistrer les coordonnées</span></button></div>' +
            '</form>' +
            '<h3 class="owner-subtitle"><i data-lucide="key-round" aria-hidden="true"></i><span>Rotation des codes PIN</span></h3>' +
            '<form id="owner-pin-form" class="mgr-form owner-form" novalidate autocomplete="off">' +
              '<div class="mgr-form-grid">' +
                '<div class="field"><label for="owner-pin-role">Rôle concerné</label>' +
                  '<select id="owner-pin-role" name="pin_role"><option value="manager">Gérant</option><option value="owner">Propriétaire</option></select></div>' +
                '<div class="field"><label for="owner-pin-new">Nouveau PIN (4 chiffres)</label>' +
                  '<input id="owner-pin-new" name="pin_new" type="password" inputmode="numeric" maxlength="8" pattern="[0-9]*" autocomplete="new-password" placeholder="••••"></div>' +
                '<div class="field"><label for="owner-pin-confirm">Confirmer le nouveau PIN</label>' +
                  '<input id="owner-pin-confirm" name="pin_confirm" type="password" inputmode="numeric" maxlength="8" pattern="[0-9]*" autocomplete="new-password" placeholder="••••"></div>' +
              '</div>' +
              '<p class="field__hint owner-pin-hint"><i data-lucide="shield-check" aria-hidden="true"></i><span>Le PIN est stocké uniquement sous forme d’empreinte salée (jamais en clair). La session en cours reste ouverte ; un verrouillage exigera le nouveau code.</span></p>' +
              '<div id="owner-pin-error" class="form-error" role="alert" hidden></div>' +
              '<div class="mgr-actions owner-form-actions"><button type="submit" class="btn btn--primary btn--sm"><i data-lucide="key-round" aria-hidden="true"></i><span>Renouveler le PIN</span></button></div>' +
            '</form>' +
          '</section>' +

          '<section class="client-card owner-card" id="owner-section-backup" aria-labelledby="owner-backup-title">' +
            '<header class="client-card__head">' +
              '<div><p class="client-step">Sauvegarde & restauration</p><h2 class="client-card__title" id="owner-backup-title">Données locales</h2></div>' +
              '<span class="client-card__badge"><i data-lucide="database" aria-hidden="true"></i><span>JSON complet</span></span>' +
            '</header>' +
            '<div class="owner-backup-block">' +
              '<h3 class="owner-subtitle"><i data-lucide="download" aria-hidden="true"></i><span>Exporter la sauvegarde complète</span></h3>' +
              '<p class="owner-help">Téléchargez un fichier JSON contenant réservations, transactions, dépenses, ventes, clôtures, paramètres et journal d’audit.</p>' +
              '<div class="mgr-actions owner-form-actions"><button type="button" class="btn btn--outline btn--sm" data-owner-action="export-backup"><i data-lucide="file-down" aria-hidden="true"></i><span>Exporter le JSON</span></button></div>' +
            '</div>' +
            '<div class="owner-backup-block">' +
              '<h3 class="owner-subtitle"><i data-lucide="upload" aria-hidden="true"></i><span>Importer / restaurer une sauvegarde</span></h3>' +
              '<form id="owner-import-form" class="mgr-form owner-form" novalidate autocomplete="off">' +
                '<div class="field"><label for="owner-import-json">Contenu JSON de la sauvegarde <span class="field__req" aria-hidden="true">*</span></label>' +
                  '<textarea id="owner-import-json" name="backup_json" rows="5" maxlength="500000" placeholder="Collez ici le JSON exporté (ou chargez un fichier ci-dessous)…"></textarea></div>' +
                '<div class="field owner-file-field"><label for="owner-import-file">Ou charger un fichier .json</label>' +
                  '<input id="owner-import-file" type="file" accept=".json,application/json"></div>' +
                '<div id="owner-import-error" class="form-error" role="alert" hidden></div>' +
                '<div class="owner-import-actions">' +
                  '<button type="submit" class="btn btn--primary btn--sm"><i data-lucide="upload" aria-hidden="true"></i><span>Importer et remplacer la base</span></button>' +
                  '<button type="button" class="btn btn--outline btn--sm" data-owner-action="clear-import"><i data-lucide="eraser" aria-hidden="true"></i><span>Vider</span></button>' +
                '</div>' +
              '</form>' +
            '</div>' +
            '<div class="owner-backup-block owner-backup-block--danger">' +
              '<h3 class="owner-subtitle"><i data-lucide="triangle-alert" aria-hidden="true"></i><span>Réinitialiser la démo</span></h3>' +
              '<p class="owner-help">Efface toute la base locale et restaure les données de démonstration (réservations, dépenses, tarifs et PIN par défaut). Action irréversible.</p>' +
              '<form id="owner-reset-form" class="mgr-form owner-form" novalidate autocomplete="off">' +
                '<div class="field"><label for="owner-reset-phrase">Saisissez <strong>REINITIALISER</strong> pour confirmer</label>' +
                  '<input id="owner-reset-phrase" name="reset_phrase" type="text" maxlength="20" placeholder="REINITIALISER" autocomplete="off"></div>' +
                '<div id="owner-reset-error" class="form-error" role="alert" hidden></div>' +
                '<div class="mgr-actions owner-form-actions"><button type="submit" class="btn btn--danger btn--sm"><i data-lucide="refresh-cw" aria-hidden="true"></i><span>Réinitialiser la base de démonstration</span></button></div>' +
              '</form>' +
            '</div>' +
          '</section>' +
        '</div>';
    }

    /* ---------- Formulaires pré-remplis ---------- */
    function fillPricingForm() {
      if (!view) return;
      var cfg = DB.pricing.get() || {};
      var rates = cfg.rates || {};
      ['lun-jeu', 'ven-sam', 'dim'].forEach(function (g) {
        var day = view.querySelector('#owner-rate-' + g + '-day');
        var eve = view.querySelector('#owner-rate-' + g + '-evening');
        if (day) day.value = rates[g] && rates[g].day != null ? String(rates[g].day) : '';
        if (eve) eve.value = rates[g] && rates[g].evening != null ? String(rates[g].evening) : '';
      });
      var adv = view.querySelector('#owner-default-advance');
      if (adv) adv.value = cfg.default_advance != null ? String(cfg.default_advance) : '10000';
    }
    function fillVenueForm() {
      if (!view) return;
      var venue = DB.getSetting('venue') || {};
      var map = {
        '#owner-venue-name': venue.name || '',
        '#owner-venue-city': venue.city || '',
        '#owner-venue-zone': venue.zone || '',
        '#owner-venue-whatsapp': venue.whatsapp_display || venue.whatsapp || ''
      };
      Object.keys(map).forEach(function (sel) {
        var el = view.querySelector(sel);
        if (el) el.value = map[sel];
      });
    }

    /* ---------- Tableau de bord ---------- */
    function renderDashboard() {
      if (!view) return;
      var dash = DB.finance.dashboard(state.period);
      var range = DB.finance.periodRange(state.period);

      var btns = view.querySelectorAll('[data-owner-action="set-period"]');
      Array.prototype.forEach.call(btns, function (b) {
        var active = b.getAttribute('data-period') === state.period;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });

      var labelEl = view.querySelector('#owner-period-label');
      if (labelEl) {
        labelEl.textContent = range.label + ' · ' + DB.format.date(range.from) +
          (range.to !== range.from ? ' → ' + DB.format.date(range.to) : '') +
          ' · ' + range.days + ' jour' + (range.days > 1 ? 's' : '');
      }

      var heroRange = view.querySelector('#owner-hero-range');
      if (heroRange) heroRange.textContent = range.label + ' · ' + range.days + ' j';
      var heroOcc = view.querySelector('#owner-hero-occupancy');
      if (heroOcc) heroOcc.textContent = 'Occupation ' + pctText(dash.occupancy.rate);
      var heroGaps = view.querySelector('#owner-hero-gaps');
      if (heroGaps) {
        heroGaps.textContent = dash.closure_gaps
          ? dash.closure_gaps + ' écart' + (dash.closure_gaps > 1 ? 's' : '') + ' de clôture'
          : 'Aucun écart de clôture';
      }

      var kpisEl = view.querySelector('#owner-kpis');
      if (kpisEl) {
        var occHint = hoursText(dash.occupancy.booked_minutes) + ' / ' + hoursText(dash.occupancy.capacity_minutes) +
          ' · ' + dash.occupancy.bookings + ' résa';
        kpisEl.innerHTML =
          kpiCard('CA encaissé', money(dash.collected),
            dash.refunds > 0 ? 'Brut ' + money(dash.income) + ' − remb. ' + money(dash.refunds) : 'Encaissements nets sur la période',
            'kpi--dark') +
          kpiCard('Total dépenses', money(dash.expenses),
            dash.expenses_count + ' dépense' + (dash.expenses_count > 1 ? 's' : '') + ' sur la période', '') +
          kpiCard('Bénéfice net réel', money(dash.net), 'CA encaissé − dépenses',
            dash.net < 0 ? 'kpi--warn' : 'owner-kpi--good') +
          kpiCard('Occupation estimée', pctText(dash.occupancy.rate), occHint, '');
      }

      var body = view.querySelector('#owner-dashboard-body');
      if (!body) return;
      var posTotal = 0;
      METHODS.forEach(function (m) {
        var v = Number(dash.by_method[m.value]) || 0;
        if (v > 0) posTotal += v;
      });
      var methodsHtml = '<div class="owner-subtitle"><i data-lucide="wallet" aria-hidden="true"></i><span>Répartition des encaissements par mode</span></div>' +
        '<div class="owner-methods" id="owner-methods">';
      METHODS.forEach(function (m) {
        var val = Number(dash.by_method[m.value]) || 0;
        var pct = posTotal > 0 && val > 0 ? (val / posTotal) * 100 : 0;
        methodsHtml += '<div class="method-row owner-method ' + m.rowClass + '" data-method="' + esc(m.value) + '">' +
          '<div class="method-row__top"><span><i data-lucide="' + m.icon + '" aria-hidden="true"></i> ' + esc(m.label) + '</span>' +
          '<strong>' + esc(money(val)) + '</strong></div>' +
          '<div class="method-bar"><span style="width:' + esc(Math.round(pct * 10) / 10) + '%"></span></div>' +
          '<span class="owner-method__share">' + esc(pctText(pct)) + ' des encaissements</span>' +
        '</div>';
      });
      var mainKeys = METHODS.map(function (m) { return m.value; });
      var otherVal = 0;
      Object.keys(dash.by_method).forEach(function (k) {
        if (mainKeys.indexOf(k) === -1) otherVal += Number(dash.by_method[k]) || 0;
      });
      if (otherVal) {
        var otherPct = posTotal > 0 && otherVal > 0 ? (otherVal / posTotal) * 100 : 0;
        methodsHtml += '<div class="method-row owner-method" data-method="autre">' +
          '<div class="method-row__top"><span><i data-lucide="wallet" aria-hidden="true"></i> Autres</span>' +
          '<strong>' + esc(money(otherVal)) + '</strong></div>' +
          '<div class="method-bar"><span style="width:' + esc(Math.round(otherPct * 10) / 10) + '%"></span></div>' +
          '<span class="owner-method__share">' + esc(pctText(otherPct)) + ' des encaissements</span>' +
        '</div>';
      }
      if (dash.refunds > 0) {
        methodsHtml += '<p class="owner-help owner-refunds-note"><i data-lucide="info" aria-hidden="true"></i> Remboursements déduits : ' +
          esc(money(dash.refunds)) + ' (brut encaissé ' + esc(money(dash.income)) + ').</p>';
      }
      methodsHtml += '</div>';

      var closuresHtml = '<div class="owner-subtitle"><i data-lucide="clock" aria-hidden="true"></i><span>Comparaison des clôtures de caisse</span>' +
        '<span class="mgr-subtitle__count">' + dash.closures.length + '</span></div>' +
        '<div class="owner-closures" id="owner-closures">';
      if (!dash.closures.length) {
        closuresHtml += '<p class="owner-empty"><i data-lucide="info" aria-hidden="true"></i><span>Aucune clôture de caisse enregistrée sur cette période.</span></p>';
      } else {
        closuresHtml += '<p class="owner-help">Chaque clôture est comparée au recalcul actuel des encaissements du jour : tout écart signale une opération postérieure ou une incohérence.</p>';
        dash.closures.forEach(function (c) {
          var gapText = (c.gap > 0 ? '+' : '') + money(c.gap);
          closuresHtml += '<div class="owner-closure-row ' + (c.has_gap ? 'owner-closure-row--gap' : 'owner-closure-row--ok') +
            '" data-closure-date="' + esc(c.date) + '">' +
            '<div class="owner-closure-main">' +
              '<strong>' + esc(DB.format.date(c.date)) + ' <span class="owner-chip owner-chip--id">' + esc(c.id) + '</span></strong>' +
              '<span>Enregistré : ' + esc(money(c.recorded_total)) + ' · Recalculé : ' + esc(money(c.current_total)) +
              ' · Clôturée par ' + esc(actorLabel(c.closed_by)) + '</span>' +
            '</div>' +
            '<span class="status-pill ' + (c.has_gap ? 'status-pill--annule' : 'status-pill--confirme') + '">' +
              (c.has_gap ? 'Écart ' + esc(gapText) : 'Aucun écart') + '</span>' +
          '</div>';
        });
      }
      closuresHtml += '</div>';
      body.innerHTML = methodsHtml + closuresHtml;
    }

    /* ---------- Dépenses ---------- */
    function renderExpenses() {
      if (!view) return;
      var all = DB.expenses.list();
      var q = normText(state.expenseSearch);
      var filtered = all.filter(function (e) {
        if (state.expenseCategory && e.category !== state.expenseCategory) return false;
        if (state.expenseMethod && e.method !== state.expenseMethod) return false;
        if (q) {
          var hay = normText([
            e.label, DB.LABELS.expenseCategory[e.category] || e.category,
            DB.LABELS.paymentMethod[e.method] || e.method, e.note, e.id, e.date
          ].join(' '));
          if (hay.indexOf(q) === -1) return false;
        }
        return true;
      });
      var total = filtered.reduce(function (s, e) { return s + Math.abs(Number(e.amount) || 0); }, 0);

      var countEl = view.querySelector('#owner-expenses-count');
      if (countEl) countEl.textContent = String(filtered.length);
      var sumEl = view.querySelector('#owner-expenses-summary');
      if (sumEl) {
        var filtersOn = !!(state.expenseCategory || state.expenseMethod || q);
        sumEl.textContent = filtered.length + ' dépense' + (filtered.length > 1 ? 's' : '') +
          ' affichée' + (filtered.length > 1 ? 's' : '') + ' / ' + all.length +
          ' · total filtré : ' + money(total) + (filtersOn ? ' · filtres actifs' : '');
      }

      var list = view.querySelector('#owner-expenses-list');
      if (!list) return;
      if (!filtered.length) {
        list.innerHTML = '<p class="owner-empty"><i data-lucide="receipt" aria-hidden="true"></i><span>' +
          (all.length ? 'Aucune dépense ne correspond à ces filtres.' : 'Aucune dépense enregistrée pour le moment.') + '</span></p>';
        return;
      }
      list.innerHTML = filtered.map(function (e) {
        var confirming = state.confirmExpense === e.id;
        var catLabel = DB.LABELS.expenseCategory[e.category] || e.category || 'Autre';
        var methodLabel = DB.LABELS.paymentMethod[e.method] || e.method || '';
        return '<article class="booking-card owner-expense-row' + (confirming ? ' is-confirming' : '') +
            '" data-expense-id="' + esc(e.id) + '">' +
          '<div class="owner-expense-main">' +
            '<div class="owner-expense-head">' +
              '<strong class="owner-expense-label">' + esc(e.label) + '</strong>' +
              '<span class="owner-expense-amount">' + esc(money(e.amount)) + '</span>' +
            '</div>' +
            '<div class="owner-expense-meta">' +
              '<span class="owner-chip owner-chip--cat">' + esc(catLabel) + '</span>' +
              '<span class="owner-chip">' + esc(methodLabel) + '</span>' +
              '<span class="owner-chip">' + esc(DB.format.date(e.date) || e.date) + '</span>' +
              '<span class="owner-chip owner-chip--id">' + esc(e.id) + '</span>' +
            '</div>' +
            (e.note ? '<p class="owner-expense-note">' + esc(e.note) + '</p>' : '') +
          '</div>' +
          (confirming
            ? '<div class="mgr-panel owner-confirm-panel">' +
                '<p class="mgr-panel__title">Supprimer définitivement « ' + esc(e.label) + ' » (' + esc(money(e.amount)) + ') ? La suppression est tracée dans le journal d’audit.</p>' +
                '<div class="mgr-actions">' +
                  '<button type="button" class="btn btn--danger btn--sm" data-owner-action="expense-delete-confirm" data-id="' + esc(e.id) + '"><i data-lucide="trash-2" aria-hidden="true"></i><span>Confirmer la suppression</span></button>' +
                  '<button type="button" class="btn btn--outline btn--sm" data-owner-action="expense-delete-cancel" data-id="' + esc(e.id) + '"><i data-lucide="x" aria-hidden="true"></i><span>Annuler</span></button>' +
                '</div>' +
              '</div>'
            : '<div class="mgr-actions owner-expense-actions"><button type="button" class="btn btn--outline btn--sm mgr-btn-danger" data-owner-action="expense-delete" data-id="' + esc(e.id) + '"><i data-lucide="trash-2" aria-hidden="true"></i><span>Supprimer</span></button></div>') +
        '</article>';
      }).join('');
    }

    /* ---------- Journal d'audit ---------- */
    function renderAudit() {
      if (!view) return;
      var rows = DB.audit.search({ action: state.auditAction, query: state.auditQuery });
      var countEl = view.querySelector('#owner-audit-count');
      if (countEl) countEl.textContent = String(rows.length);
      var list = view.querySelector('#owner-audit-list');
      if (!list) return;
      if (!rows.length) {
        list.innerHTML = '<p class="owner-empty"><i data-lucide="search" aria-hidden="true"></i><span>Aucun événement ne correspond à ces critères.</span></p>';
        return;
      }
      var shown = rows.slice(0, 150);
      var html = shown.map(function (l) {
        var meta = AUDIT_META[l.action] || { label: l.action, icon: 'history', tone: '' };
        return '<article class="owner-audit-row ' + meta.tone + '" data-audit-id="' + esc(l.id) +
            '" data-action="' + esc(l.action) + '">' +
          '<div class="owner-audit-icon" aria-hidden="true"><i data-lucide="' + meta.icon + '"></i></div>' +
          '<div class="owner-audit-main">' +
            '<div class="owner-audit-head">' +
              '<strong class="owner-audit-title">' + esc(meta.label) + '</strong>' +
              '<code class="owner-audit-code">' + esc(l.action) + '</code>' +
              '<time class="owner-audit-time">' + esc(DB.format.dateTime(l.created_at)) + '</time>' +
            '</div>' +
            '<p class="owner-audit-details">' + esc(l.details) + '</p>' +
            '<div class="owner-audit-meta">' +
              '<span class="owner-chip">Acteur : ' + esc(l.actor_label || l.actor) + '</span>' +
              (l.ticket_code ? '<span class="owner-chip owner-chip--ticket">Ticket ' + esc(l.ticket_code) + '</span>' : '') +
              (l.reason ? '<span class="owner-chip owner-chip--reason">Motif : ' + esc(l.reason) + '</span>' : '') +
              '<span class="owner-chip owner-chip--id">' + esc(l.id) + '</span>' +
            '</div>' +
          '</div>' +
        '</article>';
      }).join('');
      if (rows.length > shown.length) {
        html += '<p class="owner-empty"><i data-lucide="info" aria-hidden="true"></i><span>' +
          (rows.length - shown.length) + ' événement(s) plus ancien(s) masqué(s) — affinez les filtres pour les retrouver.</span></p>';
      }
      list.innerHTML = html;
    }

    /* ---------- Rendu global ---------- */
    function renderAll() {
      if (!view) return;
      state.confirmExpense = null;
      view.innerHTML = skeletonHtml();
      fillPricingForm();
      fillVenueForm();
      renderDashboard();
      renderExpenses();
      renderAudit();
      refreshIcons();
    }

    /* ---------- Actions formulaires ---------- */
    function rawNumber(sel) {
      var el = view.querySelector(sel);
      if (!el) return NaN;
      var raw = String(el.value == null ? '' : el.value).trim();
      if (!raw) return NaN;
      return Number(raw.replace(/\s/g, '').replace(',', '.'));
    }

    function submitExpense() {
      var labelEl = view.querySelector('#owner-expense-label');
      var catEl = view.querySelector('#owner-expense-category');
      var amountEl = view.querySelector('#owner-expense-amount');
      var dateEl = view.querySelector('#owner-expense-date');
      var methodEl = view.querySelector('#owner-expense-method');
      setFormError('#owner-expense-error', '');
      var label = labelEl ? String(labelEl.value || '').trim() : '';
      if (!label) {
        setFormError('#owner-expense-error', 'Le libellé de la dépense est obligatoire.');
        focusEl(labelEl);
        return;
      }
      if (label.length > 120) {
        setFormError('#owner-expense-error', 'Le libellé ne doit pas dépasser 120 caractères.');
        focusEl(labelEl);
        return;
      }
      var amount = amountEl ? Math.round(Number(String(amountEl.value || '').replace(/\s/g, '').replace(',', '.'))) : NaN;
      if (!isFinite(amount) || amount <= 0) {
        setFormError('#owner-expense-error', 'Indiquez un montant valide supérieur à 0 FCFA.');
        focusEl(amountEl);
        return;
      }
      var date = dateEl ? String(dateEl.value || '') : '';
      if (!isISO(date)) {
        setFormError('#owner-expense-error', 'Choisissez une date valide.');
        focusEl(dateEl);
        return;
      }
      if (date > today()) {
        setFormError('#owner-expense-error', 'La date de la dépense ne peut pas être dans le futur.');
        focusEl(dateEl);
        return;
      }
      var category = catEl ? catEl.value : 'autre';
      if (EXPENSE_CATS.map(function (c) { return c.value; }).indexOf(category) === -1) category = 'autre';
      var method = methodEl ? methodEl.value : 'espece';
      try {
        var row = DB.expenses.create({
          label: label, category: category, amount: amount, date: date,
          method: method, note: '', actor: 'proprietaire'
        });
        if (labelEl) labelEl.value = '';
        if (amountEl) amountEl.value = '';
        state.confirmExpense = null;
        renderDashboard();
        renderExpenses();
        renderAudit();
        refreshIcons();
        updateShellStatus();
        showToast('Dépense ' + row.id + ' enregistrée · ' + money(row.amount));
      } catch (err) {
        setFormError('#owner-expense-error', err.message || 'Enregistrement impossible.');
        focusEl(labelEl);
      }
    }

    function submitPricing() {
      setFormError('#owner-pricing-error', '');
      var groups = ['lun-jeu', 'ven-sam', 'dim'];
      var rates = {};
      var firstBad = null;
      groups.forEach(function (g) {
        var dayEl = view.querySelector('#owner-rate-' + g + '-day');
        var eveEl = view.querySelector('#owner-rate-' + g + '-evening');
        var day = rawNumber('#owner-rate-' + g + '-day');
        var eve = rawNumber('#owner-rate-' + g + '-evening');
        if (!isFinite(day) || day <= 0) { if (!firstBad) firstBad = dayEl; }
        if (!isFinite(eve) || eve <= 0) { if (!firstBad) firstBad = eveEl; }
        rates[g] = { day: Math.round(day), evening: Math.round(eve) };
      });
      var advEl = view.querySelector('#owner-default-advance');
      var adv = rawNumber('#owner-default-advance');
      if (!isFinite(adv) || adv < 0) { if (!firstBad) firstBad = advEl; }
      if (firstBad) {
        setFormError('#owner-pricing-error', 'Renseignez des montants valides (tarifs ≥ 500 FCFA, avance ≥ 0 FCFA).');
        focusEl(firstBad);
        return;
      }
      try {
        DB.admin.updatePricing({ rates: rates, default_advance: Math.round(adv) }, 'proprietaire');
        renderDashboard();
        renderAudit();
        fillPricingForm();
        refreshIcons();
        updateShellStatus();
        showToast('Tarifs DFA et avance par défaut mis à jour · Espace Client synchronisé');
      } catch (err) {
        setFormError('#owner-pricing-error', err.message || 'Mise à jour impossible.');
      }
    }

    function submitVenue() {
      setFormError('#owner-venue-error', '');
      function val(sel) {
        var el = view.querySelector(sel);
        return el ? String(el.value || '') : '';
      }
      try {
        DB.admin.updateVenue({
          name: val('#owner-venue-name'),
          city: val('#owner-venue-city'),
          zone: val('#owner-venue-zone'),
          whatsapp: val('#owner-venue-whatsapp')
        }, 'proprietaire');
        fillVenueForm();
        renderAudit();
        refreshIcons();
        updateShellStatus();
        showToast('Coordonnées de l’établissement mises à jour');
      } catch (err) {
        setFormError('#owner-venue-error', err.message || 'Mise à jour impossible.');
      }
    }

    function submitPin() {
      setFormError('#owner-pin-error', '');
      var roleEl = view.querySelector('#owner-pin-role');
      var newEl = view.querySelector('#owner-pin-new');
      var confEl = view.querySelector('#owner-pin-confirm');
      var role = roleEl ? roleEl.value : 'manager';
      var p1 = String(newEl ? newEl.value : '').trim();
      var p2 = String(confEl ? confEl.value : '').trim();
      if (!/^\d+$/.test(p1)) {
        setFormError('#owner-pin-error', 'Le nouveau PIN doit contenir uniquement des chiffres.');
        focusEl(newEl);
        return;
      }
      if (p1 !== p2) {
        setFormError('#owner-pin-error', 'Les deux codes PIN ne correspondent pas.');
        focusEl(confEl);
        return;
      }
      try {
        DB.admin.changePin(role, p1, 'proprietaire');
        if (newEl) newEl.value = '';
        if (confEl) confEl.value = '';
        renderAudit();
        refreshIcons();
        showToast('Code PIN ' + (role === 'manager' ? 'Gérant' : 'Propriétaire') + ' renouvelé · empreinte salée enregistrée');
      } catch (err) {
        setFormError('#owner-pin-error', err.message || 'Rotation du PIN impossible.');
        focusEl(newEl);
      }
    }

    function submitImport() {
      setFormError('#owner-import-error', '');
      var ta = view.querySelector('#owner-import-json');
      var text = ta ? String(ta.value || '').trim() : '';
      if (!text) {
        setFormError('#owner-import-error', 'Collez le contenu JSON ou chargez un fichier de sauvegarde.');
        focusEl(ta);
        return;
      }
      try {
        DB.admin.importBackup(text, 'proprietaire');
        state.confirmExpense = null;
        state.expenseCategory = '';
        state.expenseMethod = '';
        state.expenseSearch = '';
        state.auditAction = '';
        state.auditQuery = '';
        renderAll();
        updateShellStatus();
        showToast('Sauvegarde importée · ' + DB.bookings.list().length + ' réservations restaurées');
      } catch (err) {
        setFormError('#owner-import-error', err.message || 'Sauvegarde invalide.');
      }
    }

    function submitReset() {
      setFormError('#owner-reset-error', '');
      var phraseEl = view.querySelector('#owner-reset-phrase');
      var phrase = String(phraseEl ? phraseEl.value : '').trim().toUpperCase();
      if (phrase !== 'REINITIALISER') {
        setFormError('#owner-reset-error', 'Saisissez exactement REINITIALISER pour confirmer la remise à zéro.');
        focusEl(phraseEl);
        return;
      }
      DB.admin.resetDemo('proprietaire');
      state.period = 'today';
      state.expenseCategory = '';
      state.expenseMethod = '';
      state.expenseSearch = '';
      state.auditAction = '';
      state.auditQuery = '';
      renderAll();
      updateShellStatus();
      showToast('Base de démonstration réinitialisée aux données d’origine');
    }

    /* ---------- Événements ---------- */
    function onViewClick(event) {
      if (!view) return;
      var el = event.target && event.target.closest ? event.target.closest('[data-owner-action]') : null;
      if (!el || !view.contains(el)) return;
      var action = el.getAttribute('data-owner-action');
      var id = el.getAttribute('data-id');

      if (action === 'set-period') {
        var p = el.getAttribute('data-period') || 'today';
        if (p !== state.period) {
          state.period = p;
          renderDashboard();
          refreshIcons();
        }
        return;
      }
      if (action === 'expense-delete') {
        state.confirmExpense = id;
        renderExpenses();
        refreshIcons();
        return;
      }
      if (action === 'expense-delete-cancel') {
        state.confirmExpense = null;
        renderExpenses();
        refreshIcons();
        return;
      }
      if (action === 'expense-delete-confirm') {
        if (!id) return;
        try {
          var removed = DB.expenses.remove(id, 'proprietaire');
          state.confirmExpense = null;
          renderDashboard();
          renderExpenses();
          renderAudit();
          refreshIcons();
          updateShellStatus();
          showToast(removed ? 'Dépense supprimée · suppression tracée dans le journal d’audit' : 'Dépense introuvable', removed ? undefined : 'error');
        } catch (err) {
          state.confirmExpense = null;
          renderExpenses();
          refreshIcons();
          showToast(err.message || 'Suppression impossible.', 'error');
        }
        return;
      }
      if (action === 'export-backup') {
        var json = DB.admin.exportBackup('proprietaire');
        var filename = 'dfa-erp-backup-' + today() + '.json';
        var ok = downloadFile(filename, json, 'application/json');
        renderAudit();
        refreshIcons();
        showToast(ok ? 'Sauvegarde exportée · ' + filename : 'Sauvegarde prête (téléchargement bloqué)', ok ? undefined : 'error');
        return;
      }
      if (action === 'clear-import') {
        var ta = view.querySelector('#owner-import-json');
        if (ta) ta.value = '';
        setFormError('#owner-import-error', '');
        var fi = view.querySelector('#owner-import-file');
        if (fi) fi.value = '';
        return;
      }
    }

    function onViewInput(event) {
      if (!view) return;
      var t = event.target;
      if (!t || !t.id) return;
      if (t.id === 'owner-expense-filter-search') {
        state.expenseSearch = t.value;
        renderExpenses();
        refreshIcons();
        return;
      }
      if (t.id === 'owner-audit-search') {
        state.auditQuery = t.value;
        renderAudit();
        refreshIcons();
        return;
      }
      if (t.id === 'owner-expense-label' || t.id === 'owner-expense-amount' || t.id === 'owner-expense-date') {
        setFormError('#owner-expense-error', '');
        return;
      }
      if (t.id === 'owner-venue-name' || t.id === 'owner-venue-city' || t.id === 'owner-venue-zone' || t.id === 'owner-venue-whatsapp') {
        setFormError('#owner-venue-error', '');
        return;
      }
      if (t.id === 'owner-pin-new' || t.id === 'owner-pin-confirm') {
        setFormError('#owner-pin-error', '');
        return;
      }
      if (t.id === 'owner-reset-phrase') {
        setFormError('#owner-reset-error', '');
        return;
      }
      if (t.id.indexOf('owner-rate-') === 0 || t.id === 'owner-default-advance') {
        setFormError('#owner-pricing-error', '');
      }
    }

    function onViewFieldChange(event) {
      if (!view) return;
      var t = event.target;
      if (!t || !t.id) return;
      if (t.id === 'owner-expense-filter-category') {
        state.expenseCategory = t.value;
        renderExpenses();
        refreshIcons();
        return;
      }
      if (t.id === 'owner-expense-filter-method') {
        state.expenseMethod = t.value;
        renderExpenses();
        refreshIcons();
        return;
      }
      if (t.id === 'owner-audit-action') {
        state.auditAction = t.value;
        renderAudit();
        refreshIcons();
        return;
      }
      if (t.id === 'owner-import-file') {
        var file = t.files && t.files[0];
        if (!file) return;
        setFormError('#owner-import-error', '');
        try {
          if (typeof window.FileReader === 'function') {
            var reader = new window.FileReader();
            reader.onload = function () {
              var ta = view ? view.querySelector('#owner-import-json') : null;
              if (ta) ta.value = String(reader.result || '');
              showToast('Fichier « ' + file.name + ' » chargé — cliquez sur Importer');
            };
            reader.onerror = function () {
              setFormError('#owner-import-error', 'Lecture du fichier impossible.');
            };
            reader.readAsText(file);
          } else {
            setFormError('#owner-import-error', 'Lecture de fichier non prise en charge — collez le JSON dans la zone de texte.');
          }
        } catch (err) {
          setFormError('#owner-import-error', 'Lecture du fichier impossible.');
        }
      }
    }

    function onViewSubmit(event) {
      if (!view) return;
      var form = event.target;
      if (!form || !form.id) return;
      if (form.id === 'owner-expense-form') { event.preventDefault(); submitExpense(); return; }
      if (form.id === 'owner-pricing-form') { event.preventDefault(); submitPricing(); return; }
      if (form.id === 'owner-venue-form') { event.preventDefault(); submitVenue(); return; }
      if (form.id === 'owner-pin-form') { event.preventDefault(); submitPin(); return; }
      if (form.id === 'owner-import-form') { event.preventDefault(); submitImport(); return; }
      if (form.id === 'owner-reset-form') { event.preventDefault(); submitReset(); return; }
      if (form.id === 'owner-audit-search-form') {
        event.preventDefault();
        var s = view.querySelector('#owner-audit-search');
        state.auditQuery = s ? s.value : '';
        renderAudit();
        refreshIcons();
      }
    }

    function bindView() {
      if (!view) return;
      view.addEventListener('click', onViewClick);
      view.addEventListener('input', onViewInput);
      view.addEventListener('change', onViewFieldChange);
      view.addEventListener('submit', onViewSubmit);
    }

    function onViewChangeEvent(event) {
      var detail = event && event.detail ? event.detail : {};
      if (detail.route === 'proprietaire' && detail.unlocked) {
        state.rendered = true;
        renderAll();
      } else {
        unmount();
      }
    }

    function unmount() {
      state.rendered = false;
      state.confirmExpense = null;
      if (view) view.innerHTML = '';
    }

    function init() {
      view = document.getElementById('view-owner');
      if (!view) return;
      if (!DB.admin || !DB.finance || typeof DB.finance.dashboard !== 'function' ||
          !DB.audit || typeof DB.audit.search !== 'function') {
        console.warn('[DFA_APP] Helpers Étape 4 absents de db.js — Espace Propriétaire non monté.');
        return;
      }
      bindView();
      window.addEventListener('dfa:viewchange', onViewChangeEvent);
    }

    return { init: init };
  })();

  /* ------------------------------------------------------------------ *
   * 11. Démarrage
   * ------------------------------------------------------------------ */
  function boot() {
    DB.init();
    cacheDom();
    readSession();

    /* Normalise le hash initial sans créer d'entrée d'historique */
    var initial = routeFromHash();
    if (window.location.hash !== '#/' + initial) {
      try { window.history.replaceState(null, '', '#/' + initial); }
      catch (e) { try { window.location.hash = '#/' + initial; } catch (e2) { /* ignoré */ } }
    }

    bindEvents();
    Client.init();
    Manager.init();
    Owner.init();
    updateShellStatus();
    render(initial);
    refreshIcons();
  }

  /* API pour les futurs modules métier */
  window.DFA_APP = {
    navigate: navigate,
    lock: function () { lockCurrent('manual'); },
    route: function () { return state.route; },
    isUnlocked: function (role) { return isUnlocked(role); },
    refreshIcons: refreshIcons
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

})();
