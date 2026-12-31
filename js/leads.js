/* AM lead module v1 — zero-data-loss delivery of website leads to a GHL inbound webhook.
   Standard: site-standards/GHL-WEBHOOK-STANDARD.md (reference copy: templates/am-leads.js).
   Per site, edit only the CONFIG block. Load on EVERY page, before the page scripts.
   Build marker, keep it: am-leads-strict (check_site.py --wired fails, not warns, on this site).

   Guarantees (what "zero data loss" means here):
   1. One lead = one complete JSON payload. Multi-step forms send nothing until the
      final step. Every payload has the same keys (missing values are "").
   2. Every lead has an event_id created once and reused for every retry and resend,
      so GHL can tell leads apart and recognise a repeat of the same lead.
   3. The lead is saved to an on-device outbox BEFORE the first send and removed only
      when GHL answers 2xx. Network errors, timeouts, 408/429/5xx are retried in the
      page; anything still undelivered is resent on the visitor's next page view on
      the site (and when the device comes back online), for up to 30 days.
   4. The visitor sees the thank-you page, and the form conversion fires, only after a 2xx.
      A failure shows the phone number and keeps the button usable.
   5. Nothing is silently discarded in the browser. Suspected spam (honeypot filled,
      submitted too fast) is still sent, flagged in spam_check, for GHL to filter.
   6. No no-cors requests (they hide failures), no server hop.

   GHL_WEBHOOK_URL empty -> fake-submit (AM build default): nothing sent or stored,
   no generate_lead. */
(function () {
  "use strict";

  var CONFIG = {
    GHL_WEBHOOK_URL: "https://services.leadconnectorhq.com/hooks/aDPYDpN4kvtifRTOby7i/webhook-trigger/358552dd-add6-4a2e-a8a9-e9bc08dd6c74",   // same endpoint as js/lp.js
    THANK_YOU_URL: "#request-sent",   // success panel on the same page
    PHONE_DISPLAY: "800-930-2476",   // exactly as shown on the site
    PHONE_E164: "+18009302476",
    STORAGE_PREFIX: "alli",          // short client prefix, e.g. "op" -> op_outbox, op_attr
    // Client-specific payload keys, sent after `message`, with their label in form_summary.
    // Each one needs a matching GHL custom field (folder "Website Lead"). Example: ["project_areas", "Areas to paint"]
    // name, page, trade: keys js/lp.js already sends to this workflow.
    EXTRA_KEYS: [["name", "Name"], ["page", "Page"], ["trade", "Trade"]],
    // Optional soft service-area hint (zip_in_service_area yes/no). null = always "".
    // Example: function (z) { var p = parseInt(z.slice(0, 3), 10); return p >= 900 && p <= 918; }
    zipInArea: null,
    // Google Ads form conversion "AW-XXXXXXXXX/label". Leave "" when GTM fires it on the generate_lead
    // event (the default). Set it only if Google sends a snippet instead. Never both: leads count twice.
    ADS_SEND_TO: "",
    CONVERSION_WAIT_MS: 1500,      // longest wait for tags to fire before the thank-you redirect
    ATTR_DAYS: 90,                 // attribution lifetime (matches Google's gclid window)
    TIMEOUT_MS: 10000,             // per request
    RETRY_DELAYS_MS: [1500, 4000], // in-page retries after the first try
    OUTBOX_MAX_DAYS: 30,           // undelivered leads are resent on later visits for this long
    MIN_FILL_MS: 2500,             // faster than this from page load = spam_check "fast_submit"
    FAKE_DELAY_MS: 1500
  };

  var VERSION = "1";
  var UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "gbraid", "wbraid", "fbclid"];
  var AD_KEYS = ["gclid", "gbraid", "wbraid", "fbclid", "utm_source"];
  var K = {
    attr: CONFIG.STORAGE_PREFIX + "_attr", outbox: CONFIG.STORAGE_PREFIX + "_outbox",
    lock: CONFIG.STORAGE_PREFIX + "_outbox_lock", name: CONFIG.STORAGE_PREFIX + "_lead_first",
    test: CONFIG.STORAGE_PREFIX + "_lead_test"
  };

  // The schema: 39 core keys, plus this site's EXTRA_KEYS after `message`. Fixed per site, varies between sites.
  // Order = the order GHL lists the keys in "Fetch sample request".
  var LEAD_KEYS = [
    "first_name", "last_name", "full_name", "email", "phone", "postal_code",
    "service", "property_type", "timeline", "message"
  ].concat(CONFIG.EXTRA_KEYS.map(function (x) { return x[0]; })).concat([
    "zip_in_service_area", "sms_consent", "sms_consent_text", "sms_consent_at",
    "source", "form_source", "form_name", "form_id", "page_url", "landing_page", "referrer",
    "event_id", "submitted_at", "sent_at", "delivery", "delivery_attempt",
    "spam_check", "is_test", "schema_version"
  ]).concat(UTM_KEYS).concat(["form_summary"]);

  var pageShownAt = Date.now();

  function store(kind) { try { var s = window[kind]; s.getItem("x"); return s; } catch (e) { return null; } }
  var ls = store("localStorage"), ss = store("sessionStorage");
  function getJSON(s, k, d) { try { var v = JSON.parse((s && s.getItem(k)) || "null"); return v == null ? d : v; } catch (e) { return d; } }
  function setJSON(s, k, v) { try { s && s.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function track(name, params) {
    try { (window.dataLayer = window.dataLayer || []).push(Object.assign({ event: name }, params || {})); } catch (e) {}
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  /* ---------- US phone numbers: the ONLY place phone digits are handled ----------
     Autofill types "+1 619-555-1234". Drop the leading 1 BEFORE capping at 10 digits (no US
     area code starts with 1), or the last digit is lost and GHL gets +11619555123. */
  function isForeign(raw) { return /^\s*\+\s*[02-9]/.test(String(raw || "")); }
  function phoneDigits(raw) { return String(raw || "").replace(/\D/g, "").replace(/^1/, ""); }
  function validPhone(raw) { return !isForeign(raw) && /^[2-9]\d{2}[2-9]\d{6}$/.test(phoneDigits(raw)); }
  function toE164(raw) { return validPhone(raw) ? "+1" + phoneDigits(raw) : ""; }
  function formatPhone(raw) {
    var d = phoneDigits(raw).slice(0, 10);
    if (!d || isForeign(raw)) return String(raw || "");   // just "+", "1" or "+1" so far, or not a US number
    if (d.length > 6) return "(" + d.slice(0, 3) + ") " + d.slice(3, 6) + "-" + d.slice(6);
    if (d.length > 3) return "(" + d.slice(0, 3) + ") " + d.slice(3);
    return "(" + d;
  }
  function bindPhone(el) {   // some autofill fires only "change"
    function fmt() { var v = formatPhone(el.value); if (v !== el.value) el.value = v; }
    el.addEventListener("input", fmt); el.addEventListener("change", fmt);
  }
  function zipInArea(z) { return /^\d{5}$/.test(z || "") && !!CONFIG.zipInArea(z); }   // only called when CONFIG.zipInArea is set
  function slug() { return location.pathname.replace(/^\/+|\/+$/g, "").replace(/(\/index)?\.html$/, "") || "home"; }
  function uuid() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return "l-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }

  /* ---------- attribution: the latest ad-tagged landing replaces the stored set; 90-day expiry ---------- */
  var qs = new URLSearchParams(location.search);
  if (qs.get("lead_test") === "1") { try { ss && ss.setItem(K.test, "yes"); } catch (e) {} }
  var attribution = (function () {
    var tagged = AD_KEYS.some(function (k) { return qs.get(k); });
    var stored = getJSON(ls, K.attr, null);
    if (stored && stored._exp && stored._exp < Date.now()) stored = null;
    if (stored && !tagged) return stored;
    var a = { landing_page: location.pathname + location.search, referrer: document.referrer || "", _exp: Date.now() + CONFIG.ATTR_DAYS * 864e5 };
    UTM_KEYS.forEach(function (k) { a[k] = qs.get(k) || ""; });
    setJSON(ls, K.attr, a);
    return a;
  })();

  /* ---------- payload ---------- */
  // fields: what the form collected. form: the <form> element (its lead id is reused on re-submits).
  function payload(fields, form) {
    var f = fields || {}, data = {};
    LEAD_KEYS.forEach(function (k) { data[k] = ""; });
    Object.keys(f).forEach(function (k) {
      if (LEAD_KEYS.indexOf(k) > -1 && f[k] != null) data[k] = String(f[k]).trim();
    });
    data.email = data.email.toLowerCase();
    data.phone = toE164(data.phone) || data.phone;   // never drop what the visitor typed
    data.full_name = (data.first_name + " " + data.last_name).trim();
    data.zip_in_service_area = data.postal_code && CONFIG.zipInArea ? (zipInArea(data.postal_code) ? "yes" : "no") : "";
    if (data.sms_consent !== "yes") { data.sms_consent = "no"; data.sms_consent_text = ""; data.sms_consent_at = ""; }
    else if (!data.sms_consent_at) data.sms_consent_at = new Date().toISOString();
    data.source = "Website";
    data.form_source = data.form_source || ("Website - " + (document.title.split("|")[0].trim() || slug()));
    data.form_name = slug();
    data.form_id = (form && form.id) || data.form_id || "";
    data.page_url = location.href.split("#")[0];
    data.landing_page = attribution.landing_page || "";
    data.referrer = attribution.referrer || "";
    if (form) { form.__amLeadId = form.__amLeadId || uuid(); data.event_id = form.__amLeadId; }
    else data.event_id = uuid();
    data.submitted_at = new Date().toISOString();
    data.is_test = (ss && ss.getItem(K.test)) === "yes" ? "yes" : "no";
    data.schema_version = VERSION;
    UTM_KEYS.forEach(function (k) { data[k] = attribution[k] || ""; });
    data.form_summary = [
      data.service && "Service: " + data.service,
      data.property_type && "Property: " + data.property_type,
      data.timeline && "Timeline: " + data.timeline,
      data.postal_code && "ZIP: " + data.postal_code
    ].concat(CONFIG.EXTRA_KEYS.map(function (x) { return data[x[0]] && x[1] + ": " + data[x[0]]; })).concat([
      data.message && "Message: " + data.message,
      "Text consent: " + data.sms_consent,
      "Form: " + data.form_name,
      "Page: " + data.page_url,
      data.gclid && "Google Ads click: yes",
      "Lead ID: " + data.event_id
    ]).filter(Boolean).join("\n");
    return data;
  }

  // Never discard in the browser: flag it and let the GHL workflow decide.
  function spamCheck(honeypotValue) {
    if (honeypotValue) return "honeypot";
    if (Date.now() - pageShownAt < CONFIG.MIN_FILL_MS) return "fast_submit";
    return "";
  }

  /* ---------- outbox (on-device copy until GHL confirms) ---------- */
  function outbox() { var a = getJSON(ls, K.outbox, []); return Array.isArray(a) ? a : []; }
  function outboxPut(data) {
    var a = outbox().filter(function (x) { return x.event_id !== data.event_id; });
    a.push(data); return setJSON(ls, K.outbox, a);
  }
  function outboxDrop(id) { setJSON(ls, K.outbox, outbox().filter(function (x) { return x.event_id !== id; })); }

  /* ---------- delivery ---------- */
  function retryable(status) { return !status || status === 408 || status === 425 || status === 429 || status >= 500; }
  function sendOnce(data, attempt) {
    data.delivery_attempt = String(attempt);
    data.sent_at = new Date().toISOString();
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, CONFIG.TIMEOUT_MS) : null;
    return fetch(CONFIG.GHL_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(clean(data)),
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (timer) clearTimeout(timer);
      if (!r.ok) { var e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
      return r;
    }, function (err) { if (timer) clearTimeout(timer); err.status = 0; throw err; });
  }
  function deliver(data, delays) {
    var attempt = 0;
    function go() {
      attempt++;
      return sendOnce(data, (parseInt(data._attempts || "0", 10) || 0) + attempt).catch(function (err) {
        if (attempt <= delays.length && retryable(err.status)) return wait(delays[attempt - 1]).then(go);
        throw err;
      });
    }
    return go().then(function (r) { outboxDrop(data.event_id); return r; }, function (err) {
      data._attempts = String((parseInt(data._attempts || "0", 10) || 0) + attempt);
      outboxPut(data);
      throw err;
    });
  }
  function clean(data) {   // what goes over the wire (no internal _fields)
    var o = {}; LEAD_KEYS.forEach(function (k) { o[k] = data[k] == null ? "" : data[k]; }); return o;
  }

  /* The ONE place a form conversion fires: GHL has answered 2xx for this lead. Never on a
     thank-you page view (refreshes, bookmarks and direct visits would count as leads).
     Resolves when the tags have fired, or after CONVERSION_WAIT_MS if they are blocked. */
  function conversion(data) {
    if (data.spam_check !== "" || data.is_test === "yes") return Promise.resolve();
    return new Promise(function (resolve) {
      var waiting = { gtm: true, ads: !!CONFIG.ADS_SEND_TO };
      function fired(k) { waiting[k] = false; if (!waiting.gtm && !waiting.ads) resolve(); }
      setTimeout(resolve, CONFIG.CONVERSION_WAIT_MS);
      track("generate_lead", {
        form_name: data.form_name, form_id: data.form_id, service: data.service, event_id: data.event_id,
        eventCallback: function (id) { if (!id || /^GTM-/.test(id)) fired("gtm"); }, eventTimeout: CONFIG.CONVERSION_WAIT_MS
      });
      if (CONFIG.ADS_SEND_TO) {
        (function () { window.dataLayer.push(arguments); })("event", "conversion", {
          send_to: CONFIG.ADS_SEND_TO, transaction_id: data.event_id, event_callback: function () { fired("ads"); }
        });
      }
    });
  }

  /* Submit one lead. Resolves after redirecting to the thank-you page; rejects on
     failure (the form shows errorHTML() and unlocks; the lead stays in the outbox). */
  function submit(data) {
    function done() {
      try { ss && ss.setItem(K.name, data.first_name); } catch (x) {}
      location.href = CONFIG.THANK_YOU_URL;
    }
    if (!CONFIG.GHL_WEBHOOK_URL) return wait(CONFIG.FAKE_DELAY_MS).then(done);   // fake-submit
    data.delivery = "live";
    var prev = outbox().filter(function (x) { return x.event_id === data.event_id; })[0];
    if (prev) data._attempts = prev._attempts;   // a re-click after a failure continues the count
    outboxPut(data);                     // saved before the first byte is sent
    var wire = clean(data);
    return deliver(Object.assign(wire, { _attempts: data._attempts || "0" }), CONFIG.RETRY_DELAYS_MS).then(function () {
      return Promise.all([conversion(data), wait(300)]).then(done);
    });
  }

  /* Resend anything an EARLIER page view couldn't deliver (leads submitted on this
     page are handled by submit()). One tab at a time. */
  function flush() {
    if (!CONFIG.GHL_WEBHOOK_URL || !ls) return;
    var now = Date.now(), lock = getJSON(ls, K.lock, 0);
    if (lock && now - lock < 30000) return;
    var items = outbox().filter(function (x) {
      return Date.parse(x.submitted_at) > now - CONFIG.OUTBOX_MAX_DAYS * 864e5;
    });
    setJSON(ls, K.outbox, items);
    items = items.filter(function (x) { return Date.parse(x.submitted_at) < pageShownAt; });
    if (!items.length) return;
    setJSON(ls, K.lock, now);
    items.reduce(function (p, item) {
      return p.then(function () {
        var wire = clean(item);
        wire.delivery = "resent";
        return deliver(Object.assign(wire, { _attempts: item._attempts || "0" }), []).catch(function () {});
      });
    }, Promise.resolve()).then(function () { try { ls.removeItem(K.lock); } catch (e) {} });
  }
  if (document.readyState === "complete") setTimeout(flush, 1500);
  else window.addEventListener("load", function () { setTimeout(flush, 1500); });
  window.addEventListener("online", flush);

  function errorHTML() {
    return 'We couldn’t send your request. Please try again, or call us at <a href="tel:' +
      CONFIG.PHONE_E164 + '">' + CONFIG.PHONE_DISPLAY + "</a>.";
  }
  function firstName() { try { return (ss && ss.getItem(K.name)) || ""; } catch (e) { return ""; } }

  window.AMLeads = {
    VERSION: VERSION, CONFIG: CONFIG, LEAD_KEYS: LEAD_KEYS, attribution: attribution,
    payload: payload, spamCheck: spamCheck, submit: submit, flush: flush, outbox: outbox,
    errorHTML: errorHTML, firstName: firstName,
    toE164: toE164, validPhone: validPhone, formatPhone: formatPhone, bindPhone: bindPhone, zipInArea: zipInArea, slug: slug, track: track, wait: wait
  };
})();
