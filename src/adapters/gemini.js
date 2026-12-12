// @ts-check
import { fetchJSON, AuthError } from '../lib/http.js';

const t = (/** @type {string} */ key, /** @type {string|undefined} */ arg = undefined) =>
  chrome.i18n.getMessage(key, arg ? [arg] : undefined) || key;

/**
 * Gemini expone su cuota real vía el RPC interno `jSf9Qc` de Boq (batchexecute).
 * A diferencia de Claude/ChatGPT no hay un GET simple: el POST necesita el token
 * anti-CSRF `SNlM0e` y el build label `cfb2h`, ambos embebidos en el HTML de la
 * app. El flujo (verificado 2026-07-10) es: GET del HTML → extraer los dos tokens
 * → POST al RPC. No corre ningún script en la página ni se leen conversaciones:
 * es el mismo patrón "leer solo el endpoint de cuota" que el resto de plataformas.
 *
 * Respuesta: payload[1] = [ventana, ...], cada una
 *   [restante, fracciónUso(0..1), tipoVentana, [[resetSeg, resetNanos]], , , total]
 * tipoVentana 1 = actual (~5 h), 2 = semanal. El orden de las dos ventanas
 * cambia entre llamadas, así que se identifican por tipo y nunca por posición.
 *
 * Desde Gemini 4 (dic 2026) el restante y el total llegan en créditos y cada
 * modelo (Hydrogen, Neon, Argon, Carbon) descuenta distinto; antes la ventana
 * traía solo 4 campos. La fracción sigue en la misma posición, por eso el
 * cambio no rompió la lectura.
 */
export const gemini = {
  id: 'gemini',
  name: 'Gemini',
  origin: 'https://gemini.google.com/*',
  home: 'https://gemini.google.com',

  /** @returns {Promise<import('../lib/quota.js').Snapshot>} */
  async fetchSnapshot() {
    const html = await fetch('https://gemini.google.com/app', { credentials: 'include' }).then((r) => {
      if (r.status === 401 || r.status === 403) throw new AuthError(`HTTP ${r.status}`);
      return r.text();
    });
    const at = html.match(/"SNlM0e":"([^"]+)"/)?.[1];
    const bl = html.match(/"cfb2h":"([^"]+)"/)?.[1];
    // Sin token de sesión la app sirve el HTML de login: lo tratamos como "sin sesión".
    if (!at || !bl) throw new AuthError('no session tokens');

    const body = new URLSearchParams({
      'f.req': JSON.stringify([[['jSf9Qc', '[]', null, 'generic']]]),
      at,
    });
    const url =
      `https://gemini.google.com/_/BardChatUi/data/batchexecute` +
      `?rpcids=jSf9Qc&source-path=%2Fusage&bl=${encodeURIComponent(bl)}&hl=en&rt=c`;
    const raw = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body,
    }).then((r) => {
      if (r.status === 401 || r.status === 403) throw new AuthError(`HTTP ${r.status}`);
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { name: 'HttpError' });
      return r.text();
    });

    const windows = parseUsage(raw);
    if (!windows.length) {
      throw errorFromRpc(raw) ?? Object.assign(new Error('no meters'), { name: 'ParseError' });
    }

    return { platformId: 'gemini', ok: true, meters: windows, fetchedAt: Date.now() };
  },
};

/**
 * Extrae los medidores de la respuesta batchexecute.
 * @param {string} raw
 * @returns {import('../lib/quota.js').Meter[]}
 */
export function parseUsage(raw) {
  const row = rpcRow(raw);
  let payload;
  try {
    const inner = row?.[2];
    payload = typeof inner === 'string' ? JSON.parse(inner) : null;
  } catch {
    return [];
  }
  const list = Array.isArray(payload?.[1]) ? payload[1] : [];

  /** @type {import('../lib/quota.js').Meter[]} */
  const meters = [];
  for (const w of list) {
    const fraction = w?.[1];
    const type = w?.[2];
    const resetSec = w?.[3]?.[0]?.[0];
    if (typeof fraction !== 'number') continue;
    meters.push({
      id: type === 1 ? 'session' : type === 2 ? 'weekly' : `window-${type}`,
      label: type === 1 ? t('meterSession') : type === 2 ? t('meterWeek') : t('meterWindowHours', '?'),
      usedPct: Math.min(100, Math.max(0, Math.round(fraction * 100))),
      resetsAt: Number.isFinite(resetSec) ? resetSec * 1000 : null,
    });
  }
  return meters;
}

/**
 * La fila `wrb.fr` del RPC, o null si la respuesta no la trae.
 * @param {string} raw
 * @returns {any[]|null}
 */
function rpcRow(raw) {
  const line = raw.split('\n').find((l) => l.includes('"wrb.fr"') && l.includes('jSf9Qc'));
  if (!line) return null;
  try {
    const envelope = /** @type {any[]} */ (JSON.parse(line));
    return envelope.find((row) => Array.isArray(row) && row[0] === 'wrb.fr') ?? null;
  } catch {
    return null;
  }
}

/**
 * Boq contesta HTTP 200 aun cuando rechaza el RPC: deja el payload de datos en
 * null y pone el motivo mas adelante en la misma fila, con el status gRPC al
 * frente. Sin esto, un rechazo se veia igual que una respuesta ilegible y la
 * extension culpaba a un cambio de API.
 * @param {string} raw
 * @returns {{status: number, code: number|null, message: string}|null}
 */
export function rpcError(raw) {
  const row = rpcRow(raw);
  if (!row || row[2]) return null; // hay datos: no hubo rechazo
  const detail = row[5];
  if (!Array.isArray(detail)) return null;
  const status = typeof detail[0] === 'number' ? detail[0] : 0;
  const info = detail[2]?.[0]?.[1];
  const code = typeof info?.[0] === 'number' ? info[0] : null;
  if (!status && code === null) return null;
  const message = typeof info?.[2] === 'string' ? info[2] : `gRPC ${status}`;
  return { status, code, message };
}

/**
 * Traduce un rechazo del RPC al error que corresponde, o null si la respuesta
 * no fue un rechazo. Separado de `fetchSnapshot` para poder testear el mapeo.
 *
 * El plan gratuito publica su uso sin problema (verificado el 2026-12-12 en una
 * cuenta con solo Hydrogen disponible), asi que un PERMISSION_DENIED no es "tu
 * plan no da datos": es esa cuenta en particular la que no tiene acceso.
 * @param {string} raw
 * @returns {Error|null}
 */
export function errorFromRpc(raw) {
  const err = rpcError(raw);
  if (!err) return null;
  if (err.status === 16) return new AuthError(err.message); // UNAUTHENTICATED
  if (err.status === 7) {
    return Object.assign(new Error(err.message), { name: 'ForbiddenError' }); // PERMISSION_DENIED
  }
  return Object.assign(new Error(err.message), { name: 'ParseError' });
}
