/* PostHog page extras for one Many Faces store (D-040): heatmaps, session replays and A/B tests (feature flags) only.
 * Cross-site journeys, attribution and commission are NOT measured here: they live in Control Center and the ledger.
 *
 * Reads <script type="application/json" id="mf-posthog-config">{"site","key","host"}</script>, written by films.mjs.
 * Nothing loads, and no cookie is set, until the shopper allows analytics through Shopify's customer privacy API.
 * If they later withdraw consent, capturing stops. Replays mask every input and anything marked data-mf-private.
 * Source: LoW90/mfo-mLintelligence portfolio/page-extras/mf-posthog.js. Do not edit in a store; re-run scripts/page-extras.mjs. */
(function () {
  'use strict';
  var cfg;
  try { cfg = JSON.parse(document.getElementById('mf-posthog-config').textContent); } catch (e) { return; }
  if (!cfg || typeof cfg.key !== 'string' || !/^phc_[A-Za-z0-9]+$/.test(cfg.key)) return;
  var host = /^https:\/\/[a-z0-9.-]+$/.test(cfg.host || '') ? cfg.host : 'https://us.i.posthog.com';
  var started = false;

  function privacy() { return window.Shopify && window.Shopify.customerPrivacy; }
  function allowed() {
    try { var p = privacy(); return !!(p && typeof p.analyticsProcessingAllowed === 'function' && p.analyticsProcessingAllowed() === true); }
    catch (e) { return false; }
  }

  /* PostHog's standard loader stub: queues calls until array.js arrives. */
  function stub() {
    if (window.posthog && window.posthog.__SV) return window.posthog;
    var ph = window.posthog = window.posthog || [];
    ph._i = [];
    ph.init = function (key, opts, name) {
      var s = document.createElement('script');
      s.type = 'text/javascript'; s.crossOrigin = 'anonymous'; s.async = true;
      s.src = opts.api_host.replace('.i.posthog.com', '-assets.i.posthog.com') + '/static/array.js';
      var first = document.getElementsByTagName('script')[0];
      first.parentNode.insertBefore(s, first);
      var target = ph;
      if (name !== undefined) target = ph[name] = []; else name = 'posthog';
      target.people = target.people || [];
      var methods = ('capture register register_once unregister getFeatureFlag getFeatureFlagPayload isFeatureEnabled ' +
        'reloadFeatureFlags onFeatureFlags opt_in_capturing opt_out_capturing has_opted_in_capturing ' +
        'has_opted_out_capturing startSessionRecording stopSessionRecording get_distinct_id reset set_config').split(' ');
      methods.forEach(function (m) { target[m] = function () { target.push([m].concat(Array.prototype.slice.call(arguments, 0))); }; });
      ph._i.push([key, opts, name]);
    };
    ph.__SV = 1;
    return ph;
  }

  function start() {
    if (started || !allowed()) return;
    started = true;
    var ph = stub();
    ph.init(cfg.key, {
      api_host: host,
      person_profiles: 'identified_only',
      capture_pageview: true,
      autocapture: true,
      enable_heatmaps: true,
      disable_surveys: true,
      respect_dnt: true,
      session_recording: {maskAllInputs: true, maskTextSelector: '[data-mf-private]'}
    });
    ph.register({site: String(cfg.site || '').slice(0, 40)});
  }

  function onConsent() {
    if (allowed()) {
      if (!started) start(); else window.posthog.opt_in_capturing();
    } else if (started && window.posthog) {
      window.posthog.opt_out_capturing();
    }
  }

  document.addEventListener('visitorConsentCollected', onConsent);
  if (privacy()) { start(); return; }
  /* The customer privacy API is loaded on demand in some themes. */
  try {
    if (window.Shopify && typeof window.Shopify.loadFeatures === 'function') {
      window.Shopify.loadFeatures([{name: 'consent-tracking-api', version: '0.1'}], function (err) { if (!err) start(); });
    }
  } catch (e) { /* no consent API: nothing loads */ }
})();
