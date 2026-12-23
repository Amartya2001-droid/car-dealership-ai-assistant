const crypto = require('crypto');

const config = require('./config');

const getAdminAuthStatus = ({ apiKey = config.adminApiKey } = {}) => (apiKey ? 'enforced' : 'unconfigured');

const timingSafeEqualStrings = (a, b) => {
  const bufferA = Buffer.from(String(a));
  const bufferB = Buffer.from(String(b));

  if (bufferA.length !== bufferB.length) {
    return false;
  }

  return crypto.timingSafeEqual(bufferA, bufferB);
};

// Legacy admin routes always require a configured key, including local/demo mode.
const createAdminAuthGuard = ({ apiKey = config.adminApiKey } = {}) => (req, res, next) => {
  if (!apiKey) {
    return res.status(503).json({ error: 'Admin access is not configured.' });
  }

  const candidate = req.headers['x-admin-api-key'];

  if (candidate && timingSafeEqualStrings(candidate, apiKey)) {
    return next();
  }

  return res.status(401).json({ error: 'Missing or invalid admin API key.' });
};

module.exports = {
  getAdminAuthStatus,
  createAdminAuthGuard
};
