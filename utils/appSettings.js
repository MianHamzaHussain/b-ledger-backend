import AppSetting from '../models/AppSetting.js';

/**
 * The security settings, cached for 30 seconds so every request does not read them. The API is one process
 * (systemd), so clearing on write is enough; with more than one process this cache would need another answer.
 */
const TTL_MS = 30_000;
let cached = null;
let cachedAt = 0;

export const clearSettingsCache = () => {
  cached = null;
};

export const getSecurity = async () => {
  if (cached && Date.now() - cachedAt < TTL_MS) return cached;
  const row = await AppSetting.findOne({ key: 'security' }).lean();
  cached = {
    requireTwoStep: Boolean(row?.requireTwoStep),
    changedBy: row?.changedBy,
    changedAt: row?.changedAt
  };
  cachedAt = Date.now();
  return cached;
};

export const setRequireTwoStep = async (requireTwoStep, userId) => {
  await AppSetting.updateOne(
    { key: 'security' },
    { $set: { requireTwoStep, changedBy: userId, changedAt: new Date() } },
    { upsert: true }
  );
  clearSettingsCache();
};
