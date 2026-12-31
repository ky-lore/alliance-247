/* The Alliance 247 — homepage interactions */
(function () {
  'use strict';

  // Mobile nav
  var toggle = document.querySelector('.nav__toggle');
  var links = document.querySelector('.nav__links');
  var header = document.querySelector('.site-header');
  var isMobileNav = function () { return window.matchMedia('(max-width:900px)').matches; };

  function setNav(open) {
    links.classList.toggle('open', open);
    toggle.classList.toggle('is-open', open);
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.body.classList.toggle('nav-open', open);
    if (!open) {
      // reset the accordions so the drawer always reopens compact
      links.querySelectorAll('.has-dd.open').forEach(function (dd) { dd.classList.remove('open'); });
    }
  }

  if (toggle && links) {
    toggle.addEventListener('click', function (e) {
      e.stopPropagation();
      setNav(!links.classList.contains('open'));
    });

    links.addEventListener('click', function (e) {
      var a = e.target.closest('a');
      if (!a) return;
      var parent = a.parentElement;
      // tapping "Services" opens the accordion instead of navigating
      if (isMobileNav() && parent && parent.classList.contains('has-dd')) {
        e.preventDefault();
        parent.classList.toggle('open');
        return;
      }
      if (links.classList.contains('open')) setNav(false);
    });

    // tap outside / Escape closes it
    document.addEventListener('click', function (e) {
      if (links.classList.contains('open') && header && !header.contains(e.target)) setNav(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && links.classList.contains('open')) { setNav(false); toggle.focus(); }
    });
    window.addEventListener('resize', function () {
      if (!isMobileNav() && links.classList.contains('open')) setNav(false);
    });
  }

  // Scroll reveal
  var revealables = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window && revealables.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (en.isIntersecting) {
          en.target.classList.add('in');
          io.unobserve(en.target);
        }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    revealables.forEach(function (el, i) {
      el.style.transitionDelay = (i % 3) * 90 + 'ms';
      io.observe(el);
    });
  } else {
    revealables.forEach(function (el) { el.classList.add('in'); });
  }

  // Request Service forms (homepage, contact): sent to GoHighLevel by js/leads.js
  var L = window.AMLeads;
  document.querySelectorAll('form[data-lead-form]').forEach(function (form) {
    var btn = form.querySelector('[type="submit"]');
    var err = form.querySelector('.form-error');
    var original = btn.textContent;
    var el = form.elements;
    if (L) L.bindPhone(el.phone);

    function showError(html, field) {
      err.innerHTML = html;
      err.hidden = false;
      if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
    }

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (btn.disabled) return;
      err.hidden = true;
      el.phone.removeAttribute('aria-invalid');
      if (!L) { showError('We couldn\u2019t send your request. Please call us at <a href="tel:+18009302476">800-930-2476</a>.'); return; }
      if (!L.validPhone(el.phone.value)) { showError('Please enter a 10-digit US phone number.', el.phone); return; }

      var name = el.name.value.trim();
      var parts = name.split(/\s+/);
      var details = el.message ? el.message.value.trim() : '';
      var data = L.payload({
        name: name, first_name: parts.shift(), last_name: parts.join(' '),
        email: el.email.value, phone: el.phone.value,
        // GHL maps only the service field, so the details go with it.
        service: el.service.value + (details ? ' | Details: ' + details : ''),
        message: details,
        page: form.getAttribute('data-lead-form'),
        trade: el.service.value === 'Electrical' ? 'Electrical' : '',
        form_source: 'Website: ' + form.getAttribute('data-lead-form'),
        spam_check: L.spamCheck(el.company_website.value)
      }, form);
      data.landing_page = location.origin + location.pathname;   // GHL tags the contact with this, as on the landing pages

      btn.disabled = true;
      btn.textContent = 'Sending\u2026';
      L.submit(data).then(function () {
        form.hidden = true;
        var ok = document.getElementById('request-sent');
        ok.hidden = false;
        ok.focus();
      }).catch(function () {
        btn.disabled = false;
        btn.textContent = original;
        showError(L.errorHTML());
      });
    });
  });

  // Footer year
  var y = document.getElementById('year');
  if (y) y.textContent = new Date().getFullYear();
})();
