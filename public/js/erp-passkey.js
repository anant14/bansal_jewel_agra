// Face / fingerprint login (passkeys / WebAuthn). The phone or laptop checks
// the face itself; this script only passes the signed answer to the server.
(function () {
  var supported = !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.create);

  function b64urlToBuf(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var buf = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return buf.buffer;
  }
  function bufToB64url(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function creationOptions(o) {
    if (PublicKeyCredential.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(o);
    var p = Object.assign({}, o);
    p.challenge = b64urlToBuf(o.challenge);
    p.user = Object.assign({}, o.user, { id: b64urlToBuf(o.user.id) });
    p.excludeCredentials = (o.excludeCredentials || []).map(function (c) { return Object.assign({}, c, { id: b64urlToBuf(c.id) }); });
    return p;
  }
  function requestOptions(o) {
    if (PublicKeyCredential.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(o);
    var p = Object.assign({}, o);
    p.challenge = b64urlToBuf(o.challenge);
    p.allowCredentials = (o.allowCredentials || []).map(function (c) { return Object.assign({}, c, { id: b64urlToBuf(c.id) }); });
    return p;
  }
  function credentialJSON(cred) {
    var r = cred.response;
    var out = { id: cred.id, rawId: bufToB64url(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {}, authenticatorAttachment: cred.authenticatorAttachment || undefined, response: { clientDataJSON: bufToB64url(r.clientDataJSON) } };
    if (r.attestationObject) {
      out.response.attestationObject = bufToB64url(r.attestationObject);
      out.response.transports = r.getTransports ? r.getTransports() : [];
    } else {
      out.response.authenticatorData = bufToB64url(r.authenticatorData);
      out.response.signature = bufToB64url(r.signature);
      if (r.userHandle) out.response.userHandle = bufToB64url(r.userHandle);
    }
    return out;
  }

  function post(url, body) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) })
      .then(function (res) {
        return res.json().catch(function () { return { ok: false, error: res.status === 429 ? 'Too many attempts. Wait 15 minutes and try again.' : 'Something went wrong. Refresh the page and try again.' }; });
      });
  }

  function friendly(err) {
    if (err && err.name === 'NotAllowedError') return 'Cancelled, or the face / fingerprint check did not finish. Try again.';
    if (err && err.name === 'InvalidStateError') return 'This device is already added.';
    if (err && err.name === 'SecurityError') return 'Face login only works on the ERP’s secure (https) address.';
    return (err && err.message) || 'Something went wrong. Try again.';
  }

  function show(box, msg) {
    if (!box) return;
    box.textContent = msg || '';
    box.hidden = !msg;
  }

  // Log in / unlock stock.
  document.querySelectorAll('[data-passkey-auth]').forEach(function (btn) {
    var box = btn.parentNode.querySelector('.erp-passkey__msg');
    if (!supported) { btn.disabled = true; show(box, 'This browser does not support face / fingerprint login.'); return; }
    var base = btn.getAttribute('data-base');
    var csrf = btn.getAttribute('data-csrf');
    btn.addEventListener('click', function () {
      btn.disabled = true;
      show(box, '');
      post(base + '/passkey/auth/options', { _csrf: csrf })
        .then(function (r) {
          if (!r.ok) throw new Error(r.error);
          return navigator.credentials.get({ publicKey: requestOptions(r.options) });
        })
        .then(function (cred) {
          return post(base + '/passkey/auth/verify', { _csrf: csrf, mode: btn.getAttribute('data-mode'), back: btn.getAttribute('data-back') || '', response: credentialJSON(cred) });
        })
        .then(function (r) {
          if (!r.ok) throw new Error(r.error);
          window.location.href = r.redirect;
        })
        .catch(function (err) { show(box, friendly(err)); btn.disabled = false; });
    });
  });

  // Settings: add this device.
  document.querySelectorAll('form[data-passkey-register]').forEach(function (form) {
    var box = form.querySelector('.erp-passkey__msg');
    var btn = form.querySelector('button[type=submit]');
    if (!supported) { btn.disabled = true; show(box, 'This browser does not support face / fingerprint login.'); return; }
    var base = form.getAttribute('data-base');
    var csrf = form.getAttribute('data-csrf');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      btn.disabled = true;
      show(box, '');
      post(base + '/passkey/register/options', { _csrf: csrf, current: form.querySelector('[name=current]').value, code: form.querySelector('[name=code]').value })
        .then(function (r) {
          if (!r.ok) throw new Error(r.error);
          return navigator.credentials.create({ publicKey: creationOptions(r.options) });
        })
        .then(function (cred) {
          return post(base + '/passkey/register/verify', { _csrf: csrf, name: form.querySelector('[name=name]').value, response: credentialJSON(cred) });
        })
        .then(function (r) {
          if (!r.ok) throw new Error(r.error);
          window.location.href = r.redirect;
        })
        .catch(function (err) { show(box, friendly(err)); btn.disabled = false; });
    });
  });
})();
