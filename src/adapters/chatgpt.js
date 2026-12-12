// @ts-check
import { fetchJSON } from '../lib/http.js';
import { AuthError } from '../lib/http.js';

const t = (/** @type {string} */ key, /** @type {string|undefined} */ arg = undefined) =>
  chrome.i18n.getMessage(key, arg ? [arg] : undefined) || key;

/**
 * Forma verificada de /backend-api/wham/usage (2026-08): requiere bearer token
 * obtenido de /api/auth/session (el mismo flujo que usa el front de chatgpt.com).
 * rate_limit.primary_window / secondary_window: {used_percent, limit_window_seconds, reset_at (epoch s)}.
 * En cuentas free la ventana primaria es MENSUAL (limit_window_seconds ≈ 2.592.000 = 30 días)
 * y secondary_window viene en null. En Plus son 5 h (primaria) + semanal (secundaria).
 */
export const chatgpt = {
  id: 'chatgpt',
  name: 'ChatGPT',
  origin: 'https://chatgpt.com/*',
  home: 'https://chatgpt.com',

  /** @returns {Promise<import('../lib/quota.js').Snapshot>} */
  async fetchSnapshot() {
    const session = await fetchJSON('https://chatgpt.com/api/auth/session');
    const token = session?.accessToken;
    if (!token) throw new AuthError('no session');

    const usage = await fetchJSON('https://chatgpt.com/backend-api/wham/usage', {
      headers: { authorization: `Bearer ${token}` },
    });

    return {
      platformId: 'chatgpt',
      ok: true,
      ...parseUsage(usage),
      fetchedAt: Date.now(),
    };
  },
};

/**
 * Medidores, plan y cuenta a partir de la respuesta de /wham/usage.
 * Separada de la red para poder testearla contra una respuesta capturada.
 * @param {any} usage
 * @returns {{plan: string|undefined, account: string|undefined, meters: import('../lib/quota.js').Meter[]}}
 */
export function parseUsage(usage) {
  /** @type {import('../lib/quota.js').Meter[]} */
  const meters = [];
  for (const [id, win] of [
    ['primary', usage?.rate_limit?.primary_window],
    ['secondary', usage?.rate_limit?.secondary_window],
  ]) {
    if (typeof win?.used_percent !== 'number') continue;
    const seconds = win.limit_window_seconds;
    const label =
      Number.isFinite(seconds) && seconds >= 26 * 24 * 3600
        ? t('meterMonth')
        : Number.isFinite(seconds) && seconds >= 6 * 24 * 3600
          ? t('meterWeek')
          : t('meterWindowHours', String(Math.round((seconds ?? 18000) / 3600)));
    meters.push({
      id: String(id),
      label,
      usedPct: Math.round(win.used_percent),
      resetsAt: Number.isFinite(win.reset_at) ? win.reset_at * 1000 : null,
    });
  }
  if (!meters.length) throw Object.assign(new Error('no meters'), { name: 'ParseError' });

  return {
    plan: prettyPlan(usage?.plan_type),
    account: typeof usage?.email === 'string' ? usage.email : undefined,
    meters,
  };
}

/**
 * Nombres comerciales de los planes. OpenAI manda el identificador crudo y
 * algunos no se arreglan capitalizando: `prolite` (Pro Lite, US$100/mes desde
 * 2026) salia como "Prolite".
 * @type {Record<string, string>}
 */
const PLAN_NAMES = {
  free: 'Free',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  pro_lite: 'Pro Lite',
  go: 'Go',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
};

/** @param {string=} plan */
function prettyPlan(plan) {
  if (!plan || typeof plan !== 'string') return undefined;
  const key = plan.trim().toLowerCase();
  if (!key) return undefined;
  if (PLAN_NAMES[key]) return PLAN_NAMES[key];
  // Uno que no conocemos: al menos que se lea como nombre, no como identificador.
  return key
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}
