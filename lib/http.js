// Small fetch helpers shared by the platform modules.

async function readBody(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function apiError(platform, res) {
  const body = await readBody(res);
  let msg =
    body?.error?.message ||
    body?.error_description ||
    (typeof body?.error === 'string' ? body.error : null) ||
    (typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300));
  return Object.assign(new Error(`${platform}: ${msg} (HTTP ${res.status})`), { status: res.status });
}

async function json(platform, res) {
  if (!res.ok) throw await apiError(platform, res);
  return readBody(res);
}

function form(obj) {
  return new URLSearchParams(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { apiError, json, form, sleep, readBody };
