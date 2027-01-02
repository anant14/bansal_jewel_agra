'use strict';

/**
 * Passkeys (WebAuthn): the owner logs in, or unlocks stock, with the face or
 * fingerprint unlock built into their phone or laptop. The device checks the
 * face and signs a one-time challenge; we only ever see the signature and a
 * public key. userVerification is "required", so the device must check the
 * person (face / fingerprint / device PIN), not just that it is present.
 */

// Node 18 has Web Crypto but not as a global (Node 20+ on Render does).
if (!globalThis.crypto) globalThis.crypto = require('crypto').webcrypto;

const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const db = require('./db');

const RP_NAME = 'Bansal Jewellers ERP';
const USER_ID = new TextEncoder().encode('bj-erp-owner'); // single-owner ERP
const CHALLENGE_MS = 5 * 60 * 1000;

// The site's own address: passkeys only work on the exact domain they were made on.
const rp = (req) => ({ rpID: req.hostname, origin: `${req.protocol}://${req.get('host')}` });

const list = () => db.many('SELECT id, credential_id, transports, name, created_at, last_used_at FROM erp_passkeys ORDER BY created_at');
const count = async () => (await db.one('SELECT COUNT(*)::int AS n FROM erp_passkeys')).n;

function takeChallenge(req, kind) {
  const c = req.session.passkeyChallenge;
  delete req.session.passkeyChallenge;
  if (!c || c.kind !== kind || Date.now() - c.at > CHALLENGE_MS) return null;
  return c.value;
}

async function registrationOptions(req) {
  const existing = await list();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp(req).rpID,
    userID: USER_ID,
    userName: 'owner',
    userDisplayName: 'Bansal Jewellers ERP',
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.credential_id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  req.session.passkeyChallenge = { kind: 'register', value: options.challenge, at: Date.now() };
  return options;
}

async function verifyRegistration(req, response, name) {
  const expectedChallenge = takeChallenge(req, 'register');
  if (!expectedChallenge) throw new Error('This took too long. Please try again.');
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
  } catch (err) {
    throw new Error(/verif/i.test(err.message) ? 'The device did not check your face / fingerprint. Turn on Face ID / face unlock / Windows Hello and try again.' : 'Could not add this device. Please try again.');
  }
  if (!v.verified || !v.registrationInfo) throw new Error('The device did not confirm. Please try again.');
  const { credential } = v.registrationInfo;
  const row = await db.one(
    `INSERT INTO erp_passkeys (credential_id, public_key, counter, transports, name) VALUES ($1, $2, $3, $4, $5) RETURNING id, name`,
    [credential.id, Buffer.from(credential.publicKey).toString('base64url'), credential.counter || 0, JSON.stringify(credential.transports || []), name]
  );
  return row;
}

async function authenticationOptions(req) {
  const options = await generateAuthenticationOptions({ rpID: rp(req).rpID, userVerification: 'required' });
  req.session.passkeyChallenge = { kind: 'auth', value: options.challenge, at: Date.now() };
  return options;
}

// Returns the passkey row that signed in, or throws.
async function verifyAuthentication(req, response) {
  const expectedChallenge = takeChallenge(req, 'auth');
  if (!expectedChallenge) throw new Error('This took too long. Please try again.');
  const id = response && typeof response.id === 'string' ? response.id : '';
  const pk = id && (await db.one('SELECT * FROM erp_passkeys WHERE credential_id = $1', [id]));
  if (!pk) throw new Error('This device is not registered. Add it under Settings first.');
  const { rpID, origin } = rp(req);
  const v = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: { id: pk.credential_id, publicKey: Buffer.from(pk.public_key, 'base64url'), counter: Number(pk.counter), transports: pk.transports },
  }).catch(() => ({ verified: false }));
  if (!v.verified) throw new Error('Face / fingerprint check failed.');
  await db.query('UPDATE erp_passkeys SET counter = $1, last_used_at = now() WHERE id = $2', [v.authenticationInfo.newCounter, pk.id]);
  return pk;
}

module.exports = { list, count, registrationOptions, verifyRegistration, authenticationOptions, verifyAuthentication };
