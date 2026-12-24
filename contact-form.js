/* contact form — posts to /api/contact (fn.js router or api/contact.js) */
(function () {
  var form = document.getElementById('contactForm');
  if (!form) return;
  var status = document.getElementById('formStatus');
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var fd = new FormData(form);
    var payload = {};
    fd.forEach(function (v, k) { payload[k] = String(v); });
    if (!payload.name || payload.name.trim().length < 2) { status.className = 'form-status err'; status.textContent = 'Please tell us your name.'; return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email || '')) { status.className = 'form-status err'; status.textContent = 'Enter a valid email address.'; return; }
    if (!payload.message || payload.message.trim().length < 10) { status.className = 'form-status err'; status.textContent = 'Please write at least a short message.'; return; }
    var btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    status.className = 'form-status'; status.textContent = 'Sending…';
    fetch(form.getAttribute('action'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (res.ok && res.j && res.j.ok) {
          status.className = 'form-status ok'; status.textContent = 'Message sent — thank you! We read everything.';
          form.reset();
        } else {
          status.className = 'form-status err'; status.textContent = (res.j && res.j.error) || 'Something went wrong — please email us directly.';
        }
      })
      .catch(function () { status.className = 'form-status err'; status.textContent = 'Network error — please try again or email us directly.'; })
      .finally(function () { btn.disabled = false; });
  });
})();
