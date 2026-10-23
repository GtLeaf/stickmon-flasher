'use strict';
/** 固件发布访问控制：公开版本、管理员会话和仅存哈希的定时内测链接。 */
const crypto = require('node:crypto');
const store = require('./db');
const { getSessionToken, isValidSession } = require('./auth');
const RELEASE_STATUSES = new Set(['draft', 'beta', 'published', 'withdrawn']);

function isAdmin(db, req) {
  try { return isValidSession(db, getSessionToken(req)); } catch { return false; }
}
function requestTestToken(req) {
  const value = req.query?.token || req.query?.testToken || req.headers['x-firmware-test-token'];
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
function mayReadFirmware(db, req, fw) {
  if (!fw) return false;
  if (fw.releaseStatus === 'published' || isAdmin(db, req)) return true;
  if (fw.releaseStatus !== 'beta') return false;
  const token = requestTestToken(req);
  return !!token && store.getFirmwareTestLinkByTokenHash(db, tokenHash(token))?.firmwareId === fw.id;
}
function localAccessQuery(req) {
  const token = requestTestToken(req);
  return token ? '?token=' + encodeURIComponent(token) : '';
}

module.exports = { RELEASE_STATUSES, isAdmin, requestTestToken, tokenHash, mayReadFirmware, localAccessQuery };
