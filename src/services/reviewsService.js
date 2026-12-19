'use strict';

const crypto = require('crypto');
const siteSettings = require('./siteSettingsService');

/**
 * Google reviews typed in by the owner from the admin panel (no Google
 * account, billing or API key needed). Stored as JSON in site_settings.
 */

const KEY = 'googleReviews';
const MAX_REVIEWS = 12;
const DEFAULTS = { rating: '', count: '', link: '', items: [] };

async function get() {
  const value = await siteSettings.get(KEY, DEFAULTS);
  return { ...value, items: Array.isArray(value.items) ? value.items : [] };
}

function clean(text, max) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function reviewFrom(body) {
  const author = clean(body.author, 80);
  const comment = String(body.comment || '').trim().slice(0, 1500);
  const rating = Math.min(5, Math.max(1, Math.round(Number(body.rating) || 5)));
  if (!author) throw new Error('Enter the reviewer’s name.');
  if (!comment) throw new Error('Enter the review text.');
  return { author, rating, comment, date: clean(body.date, 40) };
}

async function saveSummary(body, actorId) {
  const current = await get();
  const rating = String(body.rating || '').trim();
  const count = String(body.count || '').replace(/[^\d]/g, '');
  const link = String(body.link || '').trim();
  if (rating && !(Number(rating) >= 1 && Number(rating) <= 5)) throw new Error('Rating must be between 1 and 5, e.g. 4.8');
  if (link && !/^https:\/\/\S+$/i.test(link)) throw new Error('The Google link must start with https://');
  await siteSettings.set(KEY, { ...current, rating, count, link }, actorId);
}

async function add(body, actorId) {
  const current = await get();
  if (current.items.length >= MAX_REVIEWS) throw new Error(`You can show up to ${MAX_REVIEWS} reviews. Delete one first.`);
  const items = [...current.items, { id: crypto.randomBytes(6).toString('hex'), ...reviewFrom(body) }];
  await siteSettings.set(KEY, { ...current, items }, actorId);
}

async function update(id, body, actorId) {
  const current = await get();
  if (!current.items.some((r) => r.id === id)) throw new Error('That review no longer exists.');
  const items = current.items.map((r) => (r.id === id ? { id, ...reviewFrom(body) } : r));
  await siteSettings.set(KEY, { ...current, items }, actorId);
}

async function remove(id, actorId) {
  const current = await get();
  await siteSettings.set(KEY, { ...current, items: current.items.filter((r) => r.id !== id) }, actorId);
}

async function move(id, dir, actorId) {
  const current = await get();
  const items = current.items.slice();
  const i = items.findIndex((r) => r.id === id);
  const j = dir === 'up' ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= items.length) return;
  [items[i], items[j]] = [items[j], items[i]];
  await siteSettings.set(KEY, { ...current, items }, actorId);
}

module.exports = { get, saveSummary, add, update, remove, move, MAX_REVIEWS };
