// SYS Essentials – Discord-Bot als Supabase Edge Function ("sys-discord")
// Baut den kompletten SYS-Discord auf (/setup), verbindet Konten (/verify), vergibt Rollen
// (Owner, Management, Supporter, Beta Tester, Customer, Freund, Member), Tickets, News, Updates,
// Ankündigungen und das Admin-Protokoll im Team-Bereich.
// Geheimnisse (in Supabase unter Edge Functions › Secrets): DISCORD_PUBLIC_KEY, DISCORD_BOT_TOKEN, DISCORD_APP_ID

const API = 'https://discord.com/api/v10';
const PUBLIC_KEY = Deno.env.get('DISCORD_PUBLIC_KEY') ?? '';
const BOT_TOKEN = Deno.env.get('DISCORD_BOT_TOKEN') ?? '';
const APP_ID = Deno.env.get('DISCORD_APP_ID') ?? '';
const SB_URL = Deno.env.get('SUPABASE_URL') ?? '';
function secretKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  for (const name of ['SUPABASE_SECRET_KEY', 'SUPABASE_SECRET_KEYS']) {
    const v = Deno.env.get(name);
    if (!v) continue;
    try { const j = JSON.parse(v); const first = typeof j === 'string' ? j : Object.values(j)[0]; if (first) return String(first); } catch (_) { return v; }
  }
  return '';
}
const SB_KEY = secretKey();

const LOGO = 'https://raw.githubusercontent.com/dennisli9ra/sys-tweak/main/brand/logo.png';
const ICON = 'https://raw.githubusercontent.com/dennisli9ra/sys-tweak/main/brand/icon.png';
const BANNER = 'https://raw.githubusercontent.com/dennisli9ra/sys-tweak/main/brand/banner.jpg';
const COLOR = 0xd9d9de;

// Rechte (Bits)
const P = {
  KICK: 1n << 1n, BAN: 1n << 2n, ADMIN: 1n << 3n, MANAGE_CH: 1n << 4n, ADD_REACT: 1n << 6n, AUDIT: 1n << 7n, VIEW: 1n << 10n, SEND: 1n << 11n,
  MANAGE_MSG: 1n << 13n, EMBED: 1n << 14n, ATTACH: 1n << 15n, HISTORY: 1n << 16n, MENTION_ALL: 1n << 17n, MANAGE_NICK: 1n << 27n,
  SLASH: 1n << 31n, MANAGE_THREADS: 1n << 34n, THREADS: 1n << 38n, MODERATE: 1n << 40n,
  PRIO_SPEAK: 1n << 8n, STREAM: 1n << 9n, CONNECT: 1n << 20n, SPEAK: 1n << 21n, MUTE: 1n << 22n, DEAFEN: 1n << 23n, MOVE: 1n << 24n, VAD: 1n << 25n,
};
const perm = (...b: bigint[]) => b.reduce((a, x) => a | x, 0n).toString();

// ---------------------------------------------------------------- Hilfen
function hex(s: string) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

async function verifySig(req: Request, body: string) {
  const sig = req.headers.get('x-signature-ed25519');
  const ts = req.headers.get('x-signature-timestamp');
  if (!sig || !ts || !PUBLIC_KEY) return false;
  try {
    const key = await crypto.subtle.importKey('raw', hex(PUBLIC_KEY), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, hex(sig), new TextEncoder().encode(ts + body));
  } catch (_) {
    return false;
  }
}

async function dc(method: string, path: string, body?: unknown, reason?: string): Promise<any> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const headers: Record<string, string> = { Authorization: `Bot ${BOT_TOKEN}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (reason) headers['X-Audit-Log-Reason'] = encodeURIComponent(reason);
    const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 429) {
      const j = await res.json().catch(() => ({ retry_after: 1 }));
      await new Promise((r) => setTimeout(r, Math.ceil((j.retry_after || 1) * 1000) + 100));
      continue;
    }
    if (res.status === 204) return null;
    const txt = await res.text();
    let data: any = null;
    try { data = txt ? JSON.parse(txt) : null; } catch (_) { data = txt; }
    if (!res.ok) throw new Error(`Discord ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data).slice(0, 300)}`);
    return data;
  }
  throw new Error('Discord: zu viele Anfragen');
}

async function sb(path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, ...(SB_KEY.startsWith('sb_') ? {} : { Authorization: `Bearer ${SB_KEY}` }), 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const txt = await res.text();
  let data: any = null;
  try { data = txt ? JSON.parse(txt) : null; } catch (_) { data = txt; }
  if (!res.ok) throw new Error((data && (data.message || data.hint)) || `Datenbank ${res.status}`);
  return data;
}
const rpc = (fn: string, args: Record<string, unknown>) => sb(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });

async function cfg(): Promise<Record<string, string>> {
  const rows = await sb('st_config?select=key,value');
  return Object.fromEntries((rows || []).map((r: any) => [r.key, r.value]));
}
async function setCfg(values: Record<string, string>) {
  await sb('st_config', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify(Object.entries(values).map(([key, value]) => ({ key, value }))),
  });
}

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const reply = (content: string, ephemeral = true, extra: Record<string, unknown> = {}) =>
  json({ type: 4, data: { content, flags: ephemeral ? 64 : 0, allowed_mentions: { parse: [] }, ...extra } });

async function followUp(token: string, content: string) {
  await fetch(`${API}/webhooks/${APP_ID}/${token}/messages/@original`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: content.slice(0, 1900) }),
  });
}

function background(p: Promise<unknown>) {
  // @ts-ignore EdgeRuntime gibt es in Supabase
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) EdgeRuntime.waitUntil(p);
}

const embed = (title: string, description: string, extra: Record<string, unknown> = {}) => ({
  title, description, color: COLOR, footer: { text: 'SYS ESSENTIALS', icon_url: ICON }, ...extra,
});

async function imageData(url: string) {
  const r = await fetch(url);
  if (!r.ok) return null;
  const buf = new Uint8Array(await r.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const type = url.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
  return `data:${type};base64,${btoa(bin)}`;
}

// ---------------------------------------------------------------- /setup: kompletter Server (auch zum Aktualisieren)
const ROLE_DEFS = [
  // Schlüssel, Name, Farbe, getrennt anzeigen, Rechte, alte Namen
  ['owner', '👑 Owner', 0xffd60a, true, perm(P.ADMIN), ['Owner']],
  ['mgmt', '🛡️ Management', 0xe5484d, true, perm(P.KICK, P.BAN, P.MANAGE_CH, P.AUDIT, P.MANAGE_MSG, P.MENTION_ALL, P.MANAGE_NICK, P.MANAGE_THREADS, P.MODERATE, P.MOVE, P.MUTE, P.DEAFEN), ['SYS Team', 'Management']],
  ['support', '🧰 Supporter', 0x3aa6ff, true, perm(P.MANAGE_MSG, P.MANAGE_NICK, P.MANAGE_THREADS, P.MODERATE, P.MOVE, P.MUTE), ['Supporter']],
  ['beta', '🧪 Beta Tester', 0xb07cff, true, '0', ['Beta Tester']],
  ['customer', '💎 Customer', 0xd9d9de, true, '0', ['SYS Premium', 'Customer']],
  ['friend', '🤝 Freund', 0x46d17d, true, '0', ['Freund']],
  ['member', '👤 Member', 0x8a8a94, false, '0', ['SYS Member', 'Member']],
  // Call-Keys: Wer den Key hat, darf in den passenden Team-Call (und kann dorthin verschoben werden)
  ['key_support', '🔑 Support Call Key', 0x3aa6ff, false, '0', []],
  ['key_mgmt', '🔑 Management Call Key', 0xe5484d, false, '0', []],
  ['key_owner', '🔑 Owner Call Key', 0xffd60a, false, '0', []],
] as const;

async function setup(guild: string, token: string | null) {
  const log: string[] = [];
  const everyone = guild; // @everyone-Rolle hat dieselbe ID wie der Server
  const roles = await dc('GET', `/guilds/${guild}/roles`);
  const R: Record<string, string> = {};
  for (const [key, name, color, hoist, permissions, legacy] of ROLE_DEFS) {
    const found = roles.find((r: any) => r.name === name) || roles.find((r: any) => (legacy as readonly string[]).includes(r.name));
    if (found) {
      if (found.name !== name || found.color !== color || found.hoist !== hoist || found.permissions !== permissions) {
        await dc('PATCH', `/guilds/${guild}/roles/${found.id}`, { name, color, hoist, permissions }, 'SYS Setup').catch((e) => log.push(`${name}: ${(e as Error).message.slice(0, 60)}`));
        if (found.name !== name) log.push(`Rolle ${found.name} → ${name}`);
      }
      R[key] = found.id;
    } else {
      const r = await dc('POST', `/guilds/${guild}/roles`, { name, color, hoist, permissions, mentionable: key === 'support' || key === 'mgmt' || key === 'beta' }, 'SYS Setup');
      R[key] = r.id;
      log.push(`Rolle ${name}`);
    }
  }
  // Reihenfolge: direkt unter der Bot-Rolle, Owner oben, Member unten
  try {
    const me = await dc('GET', '/users/@me');
    const mem = await dc('GET', `/guilds/${guild}/members/${me.id}`);
    const all = await dc('GET', `/guilds/${guild}/roles`);
    const top = Math.max(...all.filter((r: any) => mem.roles.includes(r.id)).map((r: any) => r.position));
    const order = ['owner', 'mgmt', 'support', 'beta', 'customer', 'friend', 'member', 'key_owner', 'key_mgmt', 'key_support'];
    const body = order.map((k, i) => ({ id: R[k], position: Math.max(1, top - 1 - i) }));
    await dc('PATCH', `/guilds/${guild}/roles`, body, 'SYS Setup');
  } catch (e) { log.push('Reihenfolge der Rollen bitte von Hand prüfen'); }

  const T = [R.owner, R.mgmt, R.support];
  const teamAllow = (extra: bigint[] = []) => T.map((id) => ({ id, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT, P.SLASH, ...extra), deny: '0' }));
  const readOnly = [{ id: everyone, type: 0, allow: perm(P.VIEW, P.HISTORY, P.ADD_REACT), deny: perm(P.SEND, P.THREADS) }, ...teamAllow()];
  const open = [{ id: everyone, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT, P.SLASH), deny: '0' }];
  // Verifizierung: Wer schon auf dem Server ist, bekommt einmalig automatisch „Member“, damit niemand ausgesperrt wird.
  // Danach sehen Neue nur #verify, bis sie auf „Verifizieren“ klicken – dann alle Kanäle ihrer Rollen.
  let gate = false;
  {
    const c0 = await cfg();
    if (c0.discord_gate_done === '1') gate = true;
    else {
      try {
        let after = '0', n = 0;
        for (;;) {
          const list = await dc('GET', `/guilds/${guild}/members?limit=1000&after=${after}`);
          if (!list || !list.length) break;
          for (const m of list) {
            if (!m.user || m.user.bot || (m.roles || []).includes(R.member)) continue;
            await dc('PUT', `/guilds/${guild}/members/${m.user.id}/roles/${R.member}`, undefined, 'Verifizierung eingeführt').catch(() => {});
            n++;
          }
          after = list[list.length - 1].user.id;
          if (list.length < 1000) break;
        }
        await setCfg({ discord_gate_done: '1' });
        gate = true;
        log.push(n ? `${n} bestehende Mitglieder automatisch verifiziert` : 'Verifizierung aktiv');
      } catch (e) {
        log.push('⚠️ Verifizierung NICHT aktiv: Der Bot darf die Mitgliederliste nicht lesen. Im Discord Developer Portal › Bot › „Server Members Intent“ einschalten und /setup nochmal ausführen. Bis dahin bleiben alle Kanäle für alle sichtbar.');
      }
    }
  }
  const gated = (ow: any[]) => {
    if (!gate) return ow;
    const e = ow.find((x) => x.id === everyone);
    const rest = ow.filter((x) => x.id !== everyone);
    return [{ id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) }, { id: R.member, type: 0, allow: e ? e.allow : perm(P.VIEW), deny: e ? e.deny : '0' }, ...rest];
  };
  const readOnlyG = gated(readOnly), openG = gated(open);
  const only = (...ids: string[]) => [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) },
    ...ids.map((id) => ({ id, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT, P.SLASH), deny: '0' })),
    ...teamAllow(),
  ];
  const teamOnly = [{ id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) }, ...teamAllow([P.MANAGE_MSG])];
  const teamRead = [{ id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) }, ...T.map((id) => ({ id, type: 0, allow: perm(P.VIEW, P.HISTORY, P.ADD_REACT), deny: perm(P.SEND) }))];
  const mgmtOnly = [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) },
    ...[R.owner, R.mgmt].map((id) => ({ id, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT), deny: '0' })),
  ];
  const ticketsCat = [{ id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) }, ...teamAllow([P.MANAGE_CH, P.MANAGE_MSG])];

  let existing = await dc('GET', `/guilds/${guild}/channels`);
  const find = (names: string[], type: number) => existing.find((c: any) => c.type === type && names.includes(c.name));
  const managed = new Set<string>(); // Kanäle, die /setup selbst verwaltet
  const cat = async (name: string, overwrites: unknown[], legacy: string[] = []) => {
    const f = find([name, ...legacy], 4);
    if (f) {
      await dc('PATCH', `/channels/${f.id}`, { name, permission_overwrites: overwrites }, 'SYS Setup');
      if (f.name !== name) log.push(`Kategorie ${f.name} → ${name}`);
      managed.add(f.id);
      return f.id;
    }
    const c = await dc('POST', `/guilds/${guild}/channels`, { name, type: 4, permission_overwrites: overwrites }, 'SYS Setup');
    existing = [...existing, c];
    log.push(`Kategorie ${name}`);
    managed.add(c.id);
    return c.id;
  };
  const ch = async (name: string, parent: string, overwrites: unknown[], topic = '', legacy: string[] = []) => {
    const f = find([name, ...legacy], 0);
    if (f) {
      await dc('PATCH', `/channels/${f.id}`, { name, parent_id: parent, topic, permission_overwrites: overwrites }, 'SYS Setup');
      if (f.name !== name) log.push(`#${f.name} → #${name}`);
      managed.add(f.id);
      return { id: f.id, fresh: false };
    }
    const c = await dc('POST', `/guilds/${guild}/channels`, { name, type: 0, parent_id: parent, topic, permission_overwrites: overwrites }, 'SYS Setup');
    existing = [...existing, c];
    log.push(`#${name}`);
    managed.add(c.id);
    return { id: c.id, fresh: true };
  };

  const cInfo = await cat('╭ SYS ESSENTIALS', readOnly, ['╭ SYS TWEAK']);
  const welcome = await ch('👋・willkommen', cInfo, readOnlyG, 'Willkommen bei SYS ESSENTIALS');
  const rules = await ch('📜・regeln', cInfo, readOnlyG, 'Regeln');
  const announce = await ch('📣・ankündigungen', cInfo, readOnlyG, 'Ankündigungen und News aus SYS Essentials');
  const about = await ch('🖥️・sys-essentials', cInfo, readOnlyG, 'Was SYS Essentials alles kann');
  const prices = await ch('💎・preise', cInfo, readOnlyG, 'Preise und Aktionen');
  // #news ist in #ankündigungen aufgegangen
  const oldNews = find(['📢・news'], 0);
  if (oldNews) { await dc('DELETE', `/channels/${oldNews.id}`, undefined, 'Mit #ankündigungen zusammengelegt').catch(() => {}); log.push('#📢・news in #📣・ankündigungen zusammengelegt'); }
  const news = announce;
  const updates = await ch('🔄・updates', cInfo, readOnlyG, 'Neue Versionen – kommen automatisch');
  const rolesCh = await ch('🏷️・rollen', cInfo, readOnlyG, 'Welche Rolle was kann – im Tool und im Discord');
  const verify = await ch('✅・verify', cInfo, [{ id: everyone, type: 0, allow: perm(P.VIEW, P.HISTORY, P.SLASH), deny: perm(P.SEND, P.THREADS) }, ...teamAllow()], 'Einmal auf „Verifizieren“ klicken – dann siehst du alles');
  const cCom = await cat('╭ COMMUNITY', openG);
  await ch('💬・chat', cCom, openG, 'Quatschen');
  await ch('🏆・showcase', cCom, openG, 'Zeig, was du gebaut hast: Skins, Sounds, Himmel, FPS vorher/nachher und Clips', ['🎨・kreationen']);
  await ch('🆘・hilfe', cCom, openG, 'Fragen zu SYS Essentials');
  await ch('💡・feedback', cCom, openG, 'Ideen, Wünsche und Kritik zu SYS Essentials – wir lesen alles');
  const giveaway = await ch('🎉・giveaway', cCom, readOnlyG, 'Gewinnspiele – mitmachen per Knopf');
  const galerie = await ch('🖼️・galerie', cCom, readOnlyG, 'Alles, was mit SYS Essentials gebaut und in der Community geteilt wird – kommt automatisch');
  const cCust = await cat('╭ CUSTOMER', only(R.customer), ['╭ PREMIUM']);
  await ch('💎・customer-chat', cCust, only(R.customer), 'Nur für Customer', ['💎・premium-chat']);
  const cBeta = await cat('╭ BETA', only(R.beta));
  const betaAnnounce = await ch('📣・beta-announce', cBeta, [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) },
    { id: R.beta, type: 0, allow: perm(P.VIEW, P.HISTORY, P.ADD_REACT), deny: perm(P.SEND, P.THREADS) },
    ...teamAllow([P.MANAGE_MSG, P.MENTION_ALL]),
  ], 'Neues für Beta Tester – nur lesen');
  const beta = await ch('🧪・beta', cBeta, only(R.beta), 'Neue Funktionen zuerst testen – Feedback und Fehler (mit Screenshot und Version) hier rein');
  const betaBugs = await ch('🧪・beta-bugs', cBeta, [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) },
    { id: R.beta, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT, P.SLASH, P.THREADS, 1n << 35n), deny: '0' },
    ...teamAllow([P.MANAGE_MSG, P.MANAGE_THREADS, P.THREADS, 1n << 35n]),
  ], 'Bugs aus der Beta melden – mit Version, Schritten und Screenshot oder Video', ['🐞・beta-bugs']);
  // Zusammengelegte Kanäle: leer → löschen, sonst schreibgeschützt ins Archiv
  let cArchiv: string | null = null;
  for (const old of ['📈・fps-flex', '🎬・clips', '🐞・bugs']) {
    const f = find([old], 0);
    if (!f) continue;
    let used = false;
    try { const m = await dc('GET', `/channels/${f.id}/messages?limit=5`); used = (m || []).some((x: any) => !x.author || !x.author.bot); } catch (_) { used = true; }
    if (!used) {
      await dc('DELETE', `/channels/${f.id}`, undefined, 'Zusammengelegt').catch(() => {});
      log.push(`#${old} entfernt (war leer)`);
    } else {
      if (!cArchiv) cArchiv = await cat('╭ ARCHIV', readOnlyG);
      await dc('PATCH', `/channels/${f.id}`, { parent_id: cArchiv, permission_overwrites: readOnlyG }, 'Zusammengelegt').catch(() => {});
      managed.add(f.id);
      log.push(`#${old} ins Archiv verschoben`);
    }
  }
  const cFriend = await cat('╭ FREUNDE', only(R.friend));
  await ch('🤝・freunde', cFriend, only(R.friend), 'Für Freunde des Teams');
  const cSup = await cat('╭ SUPPORT', readOnlyG);
  const tickets = await ch('🎫・tickets', cSup, readOnlyG, 'Customer werden oder Hilfe – Ticket öffnen');
  const cTickets = await cat('╭ TICKETS', ticketsCat);
  const cTeam = await cat('╭ TEAM', teamOnly);
  const teamInfo = await ch('📖・team-infos', cTeam, teamRead, 'Wer darf was – bitte lesen');
  await ch('💬・team-chat', cTeam, teamOnly, 'Nur fürs Team');
  const adminLog = await ch('📋・admin-log', cTeam, teamRead, 'Alles, was im Admin-Bereich passiert – automatisch');
  await ch('🛡️・management', cTeam, mgmtOnly, 'Nur Owner und Management');
  // Team-Calls: nur die passenden Team-Rollen dürfen rein und Leute verschieben; mit Call-Key darf man auch rein
  const vc = async (name: string, parent: string, overwrites: unknown[], legacy: string[] = []) => {
    const f = find([name, ...legacy], 2);
    if (f) { await dc('PATCH', `/channels/${f.id}`, { name, parent_id: parent, permission_overwrites: overwrites }, 'SYS Setup'); if (f.name !== name) log.push(`${f.name} → ${name}`); managed.add(f.id); return f.id; }
    const c = await dc('POST', `/guilds/${guild}/channels`, { name, type: 2, parent_id: parent, permission_overwrites: overwrites }, 'SYS Setup');
    existing = [...existing, c];
    log.push(`Sprachkanal ${name}`);
    managed.add(c.id);
    return c.id;
  };
  const callOw = (team: string[], key: string) => [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW, P.CONNECT) },
    ...team.map((id) => ({ id, type: 0, allow: perm(P.VIEW, P.CONNECT, P.SPEAK, P.STREAM, P.VAD, P.PRIO_SPEAK, P.MOVE, P.MUTE, P.DEAFEN), deny: '0' })),
    { id: key, type: 0, allow: perm(P.VIEW, P.CONNECT, P.SPEAK, P.STREAM, P.VAD), deny: '0' },
  ];
  const cCalls = await cat('╭ TEAM CALLS', [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW, P.CONNECT) },
    ...[R.owner, R.mgmt, R.support, R.key_support, R.key_mgmt, R.key_owner].map((id) => ({ id, type: 0, allow: perm(P.VIEW), deny: '0' })),
  ]);
  await vc('🧰・support-call', cCalls, callOw([R.owner, R.mgmt, R.support], R.key_support), ['🔊・support-call']);
  await vc('🛡️・management-call', cCalls, callOw([R.owner, R.mgmt], R.key_mgmt), ['🔊・management-call']);
  await vc('👑・owner-call', cCalls, callOw([R.owner], R.key_owner), ['🔊・owner-call']);

  const post = async (channel: { id: string; fresh: boolean }, msg: unknown) => { if (channel.fresh) await dc('POST', `/channels/${channel.id}/messages`, msg); };
  // Vorhandene Bot-Nachricht auf den neuen Stand bringen (sonst neu schreiben)
  const meId = (await dc('GET', '/users/@me')).id;
  const upsert = async (channel: { id: string; fresh: boolean }, msg: unknown) => {
    if (!channel.fresh) {
      try {
        const msgs = await dc('GET', `/channels/${channel.id}/messages?limit=30`);
        const mine = (msgs || []).filter((m: any) => m.author && m.author.id === meId && m.embeds && m.embeds.length);
        const target = mine[mine.length - 1];
        if (target) { await dc('PATCH', `/channels/${channel.id}/messages/${target.id}`, msg); return; }
      } catch (_) { /* neu schreiben */ }
    }
    await dc('POST', `/channels/${channel.id}/messages`, msg);
  };
  await upsert(welcome, { embeds: [
    { image: { url: BANNER }, color: COLOR },
    embed('Willkommen bei SYS ESSENTIALS', [
      '**Mehr FPS, weniger Input-Lag – sicher und umkehrbar.**',
      '',
      '🔧 **Tweaks** für Windows, FiveM und Fortnite',
      '🎨 **FiveM Creator** – Waffenskins, Soundpacks, Himmel, Minimap',
      '🩺 **FPS-Check** findet echte FPS-Bremsen',
      '🎬 **Video-Studio** mit Motion Blur & 4K',
      '',
      `➡️ Konto verbinden: <#${verify.id}>`,
      `🏷️ Rollen erklärt: <#${rolesCh.id}>`,
      `💎 Preise: <#${prices.id}>`,
      `🎫 Customer werden & Hilfe: <#${tickets.id}>`,
    ].join('\n'), { thumbnail: { url: LOGO } }),
  ] });
  await post(rules, { embeds: [embed('Regeln', [
    '1. Respektvoll bleiben – kein Hate, keine Beleidigungen.',
    '2. Keine Cheats, Spoofer oder Cracks – auch nicht als Link.',
    '3. Keine Keys weiterverkaufen oder teilen.',
    '4. Werbung nur mit Erlaubnis vom Team.',
    '5. Support nur über Tickets.',
    '',
    'Wer sich nicht daran hält, wird gesperrt – im Discord und im Tool.',
  ].join('\n'))] });
  await upsert(verify, {
    embeds: [embed('✅ Verifizieren', [
      '**Klick unten auf „Verifizieren“** – dann bist du **Member** und siehst alle Kanäle.',
      '',
      '**Mit dem Klick akzeptierst du unsere Regeln:**',
      '1. Respektvoll bleiben – kein Hate, keine Beleidigungen.',
      '2. Keine Cheats, Spoofer oder Cracks – auch nicht als Link.',
      '3. Keine Keys weiterverkaufen oder teilen.',
      '4. Werbung nur mit Erlaubnis vom Team.',
      '5. Support nur über Tickets.',
      '',
      '**Du nutzt SYS Essentials?** Verbinde zusätzlich dein Konto, dann kommen Customer-, Beta- und Team-Rollen automatisch:',
      '1. In SYS Essentials › **Einstellungen** › **Discord verbinden** › **Code erzeugen**',
      '2. Hier `/verify DEINCODE` eingeben',
    ].join('\n'), { thumbnail: { url: LOGO } })],
    components: [{ type: 1, components: [{ type: 2, style: 3, label: 'Verifizieren', emoji: { name: '✅' }, custom_id: 'verify:click' }] }],
  });
  {
    await upsert(rolesCh, { embeds: [
      embed('🏷️ Rollen bei SYS ESSENTIALS', 'So ist das aufgebaut – im **Tool** und im **Discord**. Rollen aus deinem SYS-Konto kommen nach `/verify` automatisch.', { thumbnail: { url: LOGO } }),
      { color: 0xffd60a, title: '👑 Owner', description: '**Tool:** alles – auch Team-Rollen vergeben und Links einstellen.\n**Discord:** Administrator.' },
      { color: 0xe5484d, title: '🛡️ Management', description: '**Tool:** Keys erstellen & sperren, Laufzeit ändern, Nutzer sperren (auch dauerhaft), PC-Reset, News posten, Beta Tester & Freund vergeben, Dashboard, Community moderieren, Admin-Protokoll.\n**Discord:** Kanäle verwalten, Nachrichten löschen, Timeout, Kicken, Bannen, Audit-Log, Team- & Management-Kanal, Tickets.' },
      { color: 0x3aa6ff, title: '🧰 Supporter', description: '**Tool:** Nutzer ansehen, PC-Reset, sperren bis 7 Tage, entsperren, Community moderieren, Admin-Protokoll lesen.\n**Discord:** Tickets bearbeiten, Nachrichten löschen, Timeout, Team-Kanal.' },
      { color: 0xb07cff, title: '🧪 Beta Tester', description: '**Tool:** testet neue Funktionen zuerst.\n**Discord:** Zugang zu #beta und #bugs.' },
      { color: 0xd9d9de, title: '💎 Customer', description: '**Tool:** aktiver Key – alle Premium-Funktionen (FiveM Creator, Video-Studio, Community teilen …).\n**Discord:** Customer-Chat.' },
      { color: 0x46d17d, title: '🤝 Freund', description: '**Discord:** Freunde des Teams – eigener Kanal.' },
      { color: 0x8a8a94, title: '👤 Member', description: '**Discord:** alle Community-Kanäle – einmal in #verify auf „Verifizieren“ klicken.\n**Tool:** Free-Version.' },
    ] });
  }
  // Vorstellung: was SYS Essentials anbietet
  await upsert(about, { embeds: [embed('🖥️ Das ist SYS Essentials', [
    '**Mehr FPS, dein eigener Style und alles für FiveM – in einem Tool.** ⚡',
    'SYS Essentials passt jede Optimierung an deine Hardware an. Alles lässt sich mit einem Klick zurücknehmen.',
    '',
    '🚀 **Leistung & FPS**',
    '• Windows-, Dienste- und Prozess-Tweaks – nur was messbar etwas bringt',
    '• 🎮 FiveM- & Fortnite-Boost in 4 Stufen (Leicht bis Ultra)',
    '• 🔍 FPS-Check: findet, was deinen PC wirklich ausbremst (z. B. falsches Monitorkabel oder XMP aus)',
    '• 📊 FPS-Messung vorher/nachher, 🧹 Aufräumen, 🌐 Netzwerk & Ping',
    '• ⚙️ Auto-Boost beim Spielstart + Overlay',
    '• 🖥️ Farbe & Monitor: Farbprofile wie in der NVIDIA-Systemsteuerung',
    '',
    '🎨 **FiveM Creator**',
    '• 🗺️ Minimap Creator – eigene Karte & Radar-Design',
    '• 🔫 Waffenskins – deine eigenen Skins',
    '• 🔊 Soundpack – eigene Schuss- & Headshot-Sounds',
    '• 🌅 Himmel & Grafik – NVEs bearbeiten, Sonne, Mond, Wolken & FPS-Boost',
    '• 🎬 Video-Studio – Clips mit KI flüssiger, schärfer und bis 4K',
    '',
    '🌍 **Community**',
    '• Waffenskins, Soundpacks, Himmel & Minimaps von anderen mit einem Klick installieren – und deine eigenen teilen',
    `• 🖼️ Alles Geteilte landet automatisch in <#${galerie.id}>`,
    '',
    '🛡️ **Sicher**',
    'SYS Essentials schaltet bewusst **nicht** ab: Defender, Firewall, Windows Update, Anti-Cheat & Co. Nichts, was deinen PC unsicher macht.',
    '',
    `💎 Preise findest du in <#${prices.id}>`,
    '🎁 Freunde einladen = **+7 Tage Premium**, sobald dein Freund Premium holt',
    '❓ Fragen? Öffne einfach ein Ticket.',
  ].join('\n'), { thumbnail: { url: LOGO } })] });
  {
    await upsert(betaBugs, { embeds: [embed('🐞 Bug melden', [
      'Hier können alle Beta Tester Fehler melden – **Bilder und Videos sind erlaubt**.',
      '',
      '**So hilft uns dein Bericht am meisten:**',
      '1. **Version** (SYS Essentials › Einstellungen, z. B. 1.28.7)',
      '2. **Wo:** Seite oder Funktion (z. B. Waffenskins, Soundpack, Himmel & Grafik)',
      '3. **Was passiert** und **was du erwartet hast**',
      '4. **Schritte**, mit denen es wieder passiert',
      '5. **Screenshot oder Video** – im Spiel und im Tool',
      '',
      'Ein Bug pro Nachricht. Für längere Gespräche bitte einen Thread unter deiner Nachricht starten.',
    ].join('\n'))] });
    await upsert(teamInfo, { embeds: [embed('📖 Team-Infos', [
      '**Supporter**',
      '• Tickets beantworten und schließen, freundlich bleiben',
      '• Im Tool: PC-Reset, Sperren bis 7 Tage (immer mit Grund), Community-Einträge prüfen',
      '• Keine Keys verteilen – das macht das Management',
      '',
      '**Management**',
      '• Keys erstellen (Bezahlung im Ticket klären), Laufzeiten, dauerhafte Sperren',
      '• Beta Tester & Freund im Tool vergeben – die Discord-Rolle kommt automatisch',
      '',
      '**Team-Calls & Call-Keys**',
      '• 🧰 support-call: Supporter, Management, Owner · 🛡️ management-call: Management, Owner · 👑 owner-call: nur Owner',
      '• Ihr dürft Leute in eure Calls verschieben. Wer kein Team ist, braucht dafür den passenden Key: 🔑 Support Call Key, 🔑 Management Call Key oder 🔑 Owner Call Key – Rolle geben, reinmoven, danach wieder wegnehmen.',
      '• Wichtiges für Beta Tester kommt in #📣・beta-announce (nur das Team schreibt dort).',
      '',
      '**Preise**',
      '• 1 Woche 5 € · 1 Monat 10 € · Lifetime 15 €',
      '',
      '**Aktion: Freunde einladen**',
      '• 5 eingeladene Freunde, die ihr Konto mit /verify verbunden haben → 1 Woche gratis (Key über das Admin-Panel)',
      '• Wirbt jemand einen neuen Kunden, der kauft → +1 Woche auf seinen Key („+ Zeit“ im Admin-Bereich)',
      '• Hat der Werber schon Lifetime, bekommt der neue Kunde +1 Woche',
      '• Prüfen: Einladung im Ticket nennen lassen und unter Servereinstellungen › Einladungen bzw. im Audit-Log gegenchecken',
      '',
      '**Für alle**',
      `• Jede Aktion landet automatisch in <#${adminLog.id}>`,
      '• Interne Infos bleiben im Team-Bereich',
    ].join('\n'))] });
  }
  // Reihenfolge im Info-Bereich
  try {
    await dc('PATCH', `/guilds/${guild}/channels`, [welcome, rules, announce, about, prices, updates, rolesCh, verify].map((x, i) => ({ id: x.id, position: i })), 'SYS Setup');
  } catch (_) { /* Reihenfolge optional */ }
  // Alle anderen Kanäle (nicht von /setup, z. B. „Allgemein“, Sprachkanäle) ebenfalls erst nach dem Klick zeigen
  if (gate) {
    let n = 0;
    const all = await dc('GET', `/guilds/${guild}/channels`).catch(() => []);
    for (const c of all || []) {
      if (managed.has(c.id) || c.id === verify.id) continue;
      const ow = c.permission_overwrites || [];
      const e = ow.find((x: any) => x.id === everyone);
      const eAllow = e ? BigInt(e.allow) : 0n, eDeny = e ? BigInt(e.deny) : 0n;
      if (eDeny & P.VIEW) continue; // schon versteckt (Tickets, Team …)
      const m = ow.find((x: any) => x.id === R.member);
      const next = [
        { id: everyone, type: 0, allow: String(eAllow & ~P.VIEW), deny: String(eDeny | P.VIEW) },
        { id: R.member, type: 0, allow: String((m ? BigInt(m.allow) : 0n) | eAllow | P.VIEW), deny: String((m ? BigInt(m.deny) : 0n) & ~P.VIEW) },
        ...ow.filter((x: any) => x.id !== everyone && x.id !== R.member),
      ];
      try { await dc('PATCH', `/channels/${c.id}`, { permission_overwrites: next }, 'Verifizierung: erst nach Klick sichtbar'); n++; } catch (_) { /* ohne Rechte überspringen */ }
    }
    if (n) log.push(`${n} weitere Kanäle (z. B. Allgemein) sind jetzt erst nach „Verifizieren“ sichtbar`);
  }
  await upsert(prices, { embeds: [
    embed('💎 Preise', [
      'Ein Key schaltet **alle Premium-Funktionen** frei: FPS-Check, Video-Studio, FiveM Creator (Waffenskins, Soundpacks, Himmel & Grafik, Minimap) und das Teilen in der Community.',
      '',
      '🗓️ **1 Woche** – **5 €**',
      '📅 **1 Monat** – **10 €**',
      '♾️ **Lifetime** – **15 €**',
      '',
      `So kaufst du: Ticket in <#${tickets.id}> öffnen → Laufzeit nennen → bezahlen → Key kommt direkt ins Ticket.`,
      'Die Laufzeit startet erst, wenn du den Key einlöst. Ein Key gilt für ein Konto auf einem PC.',
    ].join('\n'), { thumbnail: { url: LOGO } }),
    { color: 0x46d17d, title: '🎁 Aktion: Freunde einladen', description: [
      '• Lade **5 Freunde** in den Discord ein, die ihr Konto mit `/verify` verbinden → **1 Woche gratis**.',
      '• Bringst du einen **neuen Kunden**, der kauft → **+1 Woche** auf deinen Key.',
      '• Du hast schon **Lifetime**? Dann bekommt dein geworbener Kollege die Woche obendrauf.',
      '',
      `Melde dich dafür einfach mit den Namen in <#${tickets.id}>.`,
    ].join('\n') },
  ] });
  // Alte Verweise auf #news in Ankündigungen auf den Preis-Kanal umbiegen
  try {
    const msgs = await dc('GET', `/channels/${announce.id}/messages?limit=30`);
    for (const m of msgs || []) {
      if (!m.author || m.author.id !== meId || !m.embeds || !m.embeds.length) continue;
      const before = JSON.stringify(m.embeds.map(cleanEmbed));
      const after = before.replace(/Alle Details stehen in #📢・news\./g, `Alle Details: <#${prices.id}>`);
      if (after !== before) await dc('PATCH', `/channels/${announce.id}/messages/${m.id}`, { embeds: JSON.parse(after) });
    }
  } catch (_) { /* egal */ }
  // Ticket-Nachricht anlegen oder auf den neuen Stand bringen
  const ticketMsg = {
    embeds: [embed('Tickets', [
      `💎 **Customer werden** – **1 Woche 5 €** · **1 Monat 10 €** · **Lifetime 15 €** (alles in <#${prices.id}>). Bezahlung klären wir im Ticket.`,
      '🛠️ **Hilfe** – Probleme mit SYS Essentials, FPS, FiveM Creator oder Video-Studio.',
      '🧪 **Beta Tester werden** – Tool testen, Bugs finden, Skins & Minimaps bauen. Dafür gibt es einen Free Key.',
      '',
      '🎁 **Aktion:** 5 Freunde einladen, die ihr Konto verbinden → 1 Woche gratis. Bringst du einen Kunden, bekommst du +1 Woche.',
      '',
      'Klick unten auf einen Knopf. Ein privater Kanal öffnet sich nur für dich und das Team.',
    ].join('\n'), { thumbnail: { url: LOGO } })],
    components: [{ type: 1, components: [
      { type: 2, style: 1, label: 'Customer werden', emoji: { name: '💎' }, custom_id: 'ticket:premium' },
      { type: 2, style: 2, label: 'Hilfe', emoji: { name: '🛠️' }, custom_id: 'ticket:help' },
      { type: 2, style: 3, label: 'Beta Tester werden', emoji: { name: '🧪' }, custom_id: 'ticket:beta' },
    ] }],
  };
  if (tickets.fresh) await dc('POST', `/channels/${tickets.id}/messages`, ticketMsg);
  else {
    try {
      const me = await dc('GET', '/users/@me');
      const msgs = await dc('GET', `/channels/${tickets.id}/messages?limit=20`);
      const mine = (msgs || []).find((m: any) => m.author && m.author.id === me.id && m.components && m.components.length);
      if (mine) await dc('PATCH', `/channels/${tickets.id}/messages/${mine.id}`, ticketMsg);
      else await dc('POST', `/channels/${tickets.id}/messages`, ticketMsg);
    } catch (_) { /* egal */ }
  }

  try {
    const gi = await dc('GET', `/guilds/${guild}`);
    if (/tweak/i.test(gi.name)) {
      const nn = renameText(gi.name);
      await dc('PATCH', `/guilds/${guild}`, { name: nn }, 'SYS Essentials');
      log.push(`Server-Name → ${nn}`);
    }
  } catch (_) { /* Name optional */ }
  try {
    const icon = await imageData(ICON);
    if (icon) await dc('PATCH', `/guilds/${guild}`, { icon }, 'SYS Setup');
  } catch (_) { /* Server-Bild optional */ }

  await setCfg({
    discord_guild: guild, discord_role_team: R.support, discord_role_premium: R.customer, discord_role_member: R.member,
    discord_role_owner: R.owner, discord_role_mgmt: R.mgmt, discord_role_support: R.support, discord_role_beta: R.beta,
    discord_role_customer: R.customer, discord_role_friend: R.friend,
    discord_ch_news: news.id, discord_ch_updates: updates.id, discord_cat_tickets: cTickets, discord_ch_announce: announce.id,
    discord_ch_adminlog: adminLog.id, discord_ch_beta: beta.id, discord_ch_giveaway: giveaway.id, discord_ch_verify: verify.id, discord_ch_gallery: galerie.id,
  });
  if (galerie.fresh) background(galleryBackfill(galerie.id).catch(() => {}));
  const cur = await cfg();
  if (!cur.ticket_url) await setCfg({ ticket_url: `https://discord.com/channels/${guild}/${tickets.id}` });
  let sync = '';
  try { sync = await syncAll(); } catch (e) { sync = 'Rollen-Abgleich: ' + (e as Error).message; }
  const text = `✅ **SYS-Discord ist auf dem neuesten Stand.**\n${log.length ? log.join(', ') : 'Alles war schon da.'}\n${sync}`;
  await setCfg({ discord_setup_log: text.slice(0, 1800), discord_setup_at: new Date().toISOString() });
  if (token) await followUp(token, text);
  return text;
}

// ---------------------------------------------------------------- Rollen abgleichen
async function applyRoles(guild: string, c: Record<string, string>, discordId: string, m: any) {
  const put = (r?: string) => (r ? dc('PUT', `/guilds/${guild}/members/${discordId}/roles/${r}`, undefined, 'SYS Konto').catch(() => null) : null);
  const del = (r?: string) => (r ? dc('DELETE', `/guilds/${guild}/members/${discordId}/roles/${r}`, undefined, 'SYS Konto').catch(() => null) : null);
  const want: Record<string, boolean> = {
    discord_role_member: !m.banned,
    discord_role_customer: !m.banned && !!m.premium && m.role === 'user',
    discord_role_beta: !m.banned && !!m.beta,
    discord_role_friend: !m.banned && !!m.friend,
    discord_role_support: !m.banned && m.role === 'support',
    discord_role_mgmt: !m.banned && m.role === 'admin',
    discord_role_owner: m.role === 'owner',
  };
  if (!c.discord_role_customer && c.discord_role_premium) c.discord_role_customer = c.discord_role_premium;
  for (const [k, on] of Object.entries(want)) await (on ? put(c[k]) : del(c[k]));
}

async function syncAll() {
  const c = await cfg();
  if (!c.discord_guild) return 'Erst /setup ausführen.';
  const list = await rpc('st_discord_members', {});
  let n = 0;
  for (const m of list || []) { await applyRoles(c.discord_guild, c, m.discord_id, m); n++; }
  return `Rollen für ${n} verbundene Konten abgeglichen.`;
}

// ---------------------------------------------------------------- Tickets
async function openTicket(guild: string, user: any, kind: string) {
  const c = await cfg();
  if (!c.discord_cat_tickets) return 'Tickets sind noch nicht eingerichtet (/setup).';
  const name = `ticket-${String(user.username || 'user').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20) || user.id}`;
  const chans = await dc('GET', `/guilds/${guild}/channels`);
  const ex = chans.find((x: any) => x.parent_id === c.discord_cat_tickets && x.topic && x.topic.includes(user.id));
  if (ex) return `Du hast schon ein offenes Ticket: <#${ex.id}>`;
  const overwrites = [
    { id: guild, type: 0, allow: '0', deny: perm(P.VIEW) },
    { id: user.id, type: 1, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.ATTACH, P.EMBED), deny: '0' },
  ];
  const teamRoles = [c.discord_role_owner, c.discord_role_mgmt, c.discord_role_support || c.discord_role_team].filter(Boolean) as string[];
  for (const r of teamRoles) overwrites.push({ id: r, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.ATTACH, P.EMBED, P.MANAGE_CH, P.MANAGE_MSG), deny: '0' });
  const pingRoles = [c.discord_role_support || c.discord_role_team, c.discord_role_mgmt].filter(Boolean) as string[];
  const chan = await dc('POST', `/guilds/${guild}/channels`, {
    name, type: 0, parent_id: c.discord_cat_tickets, topic: `${kind === 'premium' ? 'Customer' : kind === 'beta' ? 'Beta' : 'Hilfe'} · ${user.id}`, permission_overwrites: overwrites,
  }, 'Ticket');
  let acct = '';
  try {
    const a = await rpc('st_discord_lookup', { p_discord_id: user.id });
    acct = a ? `\nSYS-Konto: **${a.username}** · ${a.premium ? 'Customer' : 'Member (Free)'}` : '\nSYS-Konto: noch nicht verbunden (/verify)';
  } catch (_) {}
  await dc('POST', `/channels/${chan.id}/messages`, {
    content: `<@${user.id}> ${pingRoles.map((r) => `<@&${r}>`).join(' ')}`,
    allowed_mentions: { users: [user.id], roles: pingRoles },
    embeds: [embed(kind === 'premium' ? '💎 Customer werden' : kind === 'beta' ? '🧪 Beta Tester werden' : '🛠️ Hilfe', (kind === 'beta'
      ? 'Cool, dass du helfen willst! Schreib kurz:\n• deine Hardware (Grafikkarte, Prozessor, RAM)\n• was du testen willst (Tweaks, Waffenskins, Minimaps, Soundpacks, Video-Studio …)\n• wie viel Zeit du ungefähr hast\n\nDas Team schaut es sich an und meldet sich hier.'
      : kind === 'premium'
      ? 'Schreib, welche Laufzeit du möchtest – **1 Woche 5 €**, **1 Monat 10 €** oder **Lifetime 15 €** – und wie du zahlen willst. Hat dich jemand geworben? Dann nenn seinen Discord-Namen, er bekommt dafür eine Woche gratis. Nach der Zahlung bekommst du deinen Key hier im Ticket.'
      : 'Beschreib kurz dein Problem – gern mit Screenshot. Ein Teammitglied meldet sich gleich.') + acct)],
    components: [{ type: 1, components: [{ type: 2, style: 4, label: 'Ticket schließen', emoji: { name: '🔒' }, custom_id: 'ticket:close' }] }],
  });
  return `Dein Ticket ist offen: <#${chan.id}>`;
}

// ---------------------------------------------------------------- Umbenennung SYS Tweak → SYS Essentials
function renameText(t: string) {
  return String(t).replace(/SYS[ -]?TWEAK/g, 'SYS ESSENTIALS').replace(/SYS([ -]?)Tweak/gi, (_m, sep) => `SYS${sep}Essentials`).replace(/\bTWEAK\b/g, 'ESSENTIALS');
}
function cleanEmbed(e: any) {
  const o: any = {};
  for (const k of ['title', 'description', 'url', 'color', 'timestamp']) if (e[k] !== undefined) o[k] = e[k];
  if (e.footer) o.footer = { text: e.footer.text, icon_url: e.footer.icon_url };
  if (e.image) o.image = { url: e.image.url };
  if (e.thumbnail) o.thumbnail = { url: e.thumbnail.url };
  if (e.author) o.author = { name: e.author.name, url: e.author.url, icon_url: e.author.icon_url };
  if (e.fields) o.fields = e.fields.map((f: any) => ({ name: f.name, value: f.value, inline: !!f.inline }));
  return o;
}
async function rebrand() {
  const c = await cfg();
  const guild = c.discord_guild;
  const out: string[] = [];
  let setupText = '';
  try { setupText = await setup(guild, null); } catch (e) { out.push('Setup: ' + (e as Error).message.slice(0, 120)); }
  const me = await dc('GET', '/users/@me');
  if (/tweak/i.test(me.username)) {
    try { await dc('PATCH', '/users/@me', { username: renameText(me.username) }); out.push(`Bot heißt jetzt ${renameText(me.username)}`); } catch (e) { out.push('Bot-Name: ' + (e as Error).message.slice(0, 120)); }
  }
  let edited = 0;
  const chans = await dc('GET', `/guilds/${guild}/channels`);
  for (const chn of chans.filter((x: any) => x.type === 0 || x.type === 5)) {
    let msgs: any[] = [];
    try { msgs = await dc('GET', `/channels/${chn.id}/messages?limit=100`); } catch (_) { continue; }
    for (const m of msgs) {
      if (!m.author || m.author.id !== me.id) continue;
      const before = JSON.stringify({ c: m.content || '', e: (m.embeds || []).map(cleanEmbed) });
      const after = renameText(before);
      if (after === before) continue;
      const j = JSON.parse(after);
      try {
        await dc('PATCH', `/channels/${chn.id}/messages/${m.id}`, { content: j.c || undefined, embeds: j.e });
        edited++;
      } catch (e) { out.push(`#${chn.name}: ${(e as Error).message.slice(0, 80)}`); }
    }
  }
  out.push(`${edited} Bot-Nachrichten angepasst`);
  const text = `${setupText}\n${out.join(' · ')}`;
  await setCfg({ discord_rebrand_log: text.slice(0, 1800), discord_rebrand_at: new Date().toISOString() });
  return text;
}

// ---------------------------------------------------------------- Gewinnspiele
function giveawayEmbed(g: any, count: number, winners: string[] | null) {
  const end = Math.floor(new Date(g.ends_at).getTime() / 1000);
  const lines = [
    `**Preis:** ${g.prize}`,
    `**Gewinner:** ${g.winners}`,
    winners ? `**Beendet** <t:${end}:f>` : `**Endet** <t:${end}:R> (<t:${end}:f>)`,
    `**Teilnehmer:** ${count}`,
    '',
    winners
      ? (winners.length ? `🏆 Gewonnen haben: ${winners.map((w) => `<@${w}>`).join(', ')}\nMeldet euch per Ticket, dann gibt es euren Key.` : 'Leider hat niemand teilgenommen.')
      : 'Klick auf **Mitmachen** – mehr musst du nicht tun. Voraussetzung: verifiziert (Member).',
  ];
  return { title: `🎉 ${g.title || 'Giveaway'}`, description: lines.join('\n'), color: winners ? 0x8a8a94 : 0xffd60a, footer: { text: 'SYS ESSENTIALS', icon_url: ICON }, timestamp: g.ends_at };
}
async function giveawayCount(id: number) {
  const r = await fetch(`${SB_URL}/rest/v1/st_giveaway_entries?giveaway_id=eq.${id}&select=discord_id`, { method: 'HEAD', headers: { apikey: SB_KEY, ...(SB_KEY.startsWith('sb_') ? {} : { Authorization: `Bearer ${SB_KEY}` }), Prefer: 'count=exact' } });
  const cr = r.headers.get('content-range') || '';
  return Number(cr.split('/')[1]) || 0;
}
async function giveawayRefresh(id: number) {
  const g = (await sb(`st_giveaways?id=eq.${id}&select=*`))[0];
  if (!g || g.drawn) return;
  const n = await giveawayCount(id);
  await dc('PATCH', `/channels/${g.channel_id}/messages/${g.message_id}`, { embeds: [giveawayEmbed(g, n, null)] });
}
async function giveawayCreate(b: any) {
  const c = await cfg();
  const chId = c.discord_ch_giveaway;
  if (!chId) throw new Error('Kein Giveaway-Kanal (erst /upgrade).');
  const g: any = {
    title: String(b.title || 'Giveaway').slice(0, 120), prize: String(b.prize || '').slice(0, 200), winners: Math.max(1, Math.min(20, Number(b.winners) || 1)),
    ends_at: new Date(Date.now() + Math.max(1, Number(b.hours) || 24) * 3600000).toISOString(),
  };
  const msg = await dc('POST', `/channels/${chId}/messages`, {
    content: b.ping ? '@everyone' : undefined, allowed_mentions: { parse: b.ping ? ['everyone'] : [] },
    embeds: [giveawayEmbed(g, 0, null)],
    components: [{ type: 1, components: [{ type: 2, style: 3, label: 'Mitmachen', emoji: { name: '🎉' }, custom_id: 'gw:join' }] }],
  });
  const row = await sb('st_giveaways', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ ...g, channel_id: chId, message_id: msg.id }) });
  return { id: row && row[0] && row[0].id, message: msg.id, ends_at: g.ends_at };
}
async function giveawayDraw() {
  const c = await cfg();
  const due = await sb(`st_giveaways?drawn=eq.false&ends_at=lte.${encodeURIComponent(new Date().toISOString())}&select=*`);
  const done: unknown[] = [];
  for (const g of due || []) {
    const entries = await sb(`st_giveaway_entries?giveaway_id=eq.${g.id}&select=discord_id`);
    const pool = (entries || []).map((e: any) => e.discord_id);
    const winners: string[] = [];
    while (pool.length && winners.length < g.winners) {
      const r = new Uint32Array(1); crypto.getRandomValues(r);
      winners.push(pool.splice(r[0] % pool.length, 1)[0]);
    }
    await sb(`st_giveaways?id=eq.${g.id}`, { method: 'PATCH', body: JSON.stringify({ drawn: true, winner_ids: winners }) });
    await dc('PATCH', `/channels/${g.channel_id}/messages/${g.message_id}`, {
      embeds: [giveawayEmbed(g, (entries || []).length, winners)],
      components: [{ type: 1, components: [{ type: 2, style: 2, label: 'Beendet', emoji: { name: '🏁' }, custom_id: 'gw:join', disabled: true }] }],
    }).catch(() => {});
    if (winners.length) {
      await dc('POST', `/channels/${g.channel_id}/messages`, {
        content: `🎉 Glückwunsch ${winners.map((w) => `<@${w}>`).join(', ')}! Ihr habt **${g.prize}** gewonnen. Öffnet ein Ticket, dann bekommt ihr euren Key.`,
        allowed_mentions: { users: winners }, message_reference: { message_id: g.message_id },
      }).catch(() => {});
    }
    if (c.discord_ch_adminlog) {
      await dc('POST', `/channels/${c.discord_ch_adminlog}/messages`, { embeds: [{ title: `🎉 Giveaway beendet: ${g.title}`, color: COLOR, description: `Preis: ${g.prize}\nTeilnehmer: ${(entries || []).length}\nGewinner: ${winners.map((w) => `<@${w}>`).join(', ') || '–'}\n\nKeys bitte im Admin-Bereich erstellen und im Ticket geben.` }] }).catch(() => {});
    }
    done.push({ id: g.id, winners });
  }
  return done;
}

function roleName(p: any) {
  if (p.role === 'owner') return '👑 Owner';
  if (p.role === 'admin') return '🛡️ Management';
  if (p.role === 'support') return '🧰 Supporter';
  return p.premium ? '💎 Customer' : '👤 Member';
}

// ---------------------------------------------------------------- Interaktionen
async function interaction(i: any): Promise<Response> {
  if (i.type === 1) return json({ type: 1 });
  const user = (i.member && i.member.user) || i.user;
  const perms = BigInt((i.member && i.member.permissions) || '0');
  const isAdmin = (perms & P.ADMIN) === P.ADMIN;
  const guild = i.guild_id;

  if (i.type === 2) {
    const name = i.data.name;
    if (name === 'setup') {
      if (!isAdmin) return reply('Nur Server-Admins.');
      background(setup(guild, i.token).catch((e) => followUp(i.token, '❌ ' + (e as Error).message)));
      return json({ type: 5, data: { flags: 64 } });
    }
    if (name === 'sync') {
      if (!isAdmin) return reply('Nur Server-Admins.');
      background(syncAll().then((t) => followUp(i.token, '✅ ' + t)).catch((e) => followUp(i.token, '❌ ' + (e as Error).message)));
      return json({ type: 5, data: { flags: 64 } });
    }
    if (name === 'verify') {
      const code = String((i.data.options || []).find((o: any) => o.name === 'code')?.value || '').trim();
      try {
        const prof = await rpc('st_discord_verify', { p_code: code, p_discord_id: user.id });
        const c = await cfg();
        if (guild && c.discord_guild === guild) await applyRoles(guild, c, user.id, { ...prof, banned: false });
        return reply(`✅ Verbunden mit **${prof.username}** – ${roleName(prof)}.`);
      } catch (e) {
        return reply('❌ ' + (e as Error).message);
      }
    }
    if (name === 'status') {
      try {
        const a = await rpc('st_discord_lookup', { p_discord_id: user.id });
        if (!a) return reply('Dein Discord ist noch mit keinem SYS-Konto verbunden. In SYS Essentials: Einstellungen › Discord verbinden.');
        const until = a.lifetime ? 'Lifetime' : a.premium && a.expires_at ? `bis ${new Date(a.expires_at).toLocaleDateString('de-DE')}` : 'Free';
        return reply(`**${a.username}** · ${roleName(a)} (${until})${a.beta ? ' · 🧪 Beta Tester' : ''}${a.friend ? ' · 🤝 Freund' : ''}`);
      } catch (e) {
        return reply('❌ ' + (e as Error).message);
      }
    }
  }

  if (i.type === 3) {
    const id = i.data.custom_id;
    if (id === 'gw:join') {
      const c = await cfg();
      if (c.discord_role_member && !(i.member.roles || []).includes(c.discord_role_member)) return reply(`Klick zuerst in <#${c.discord_ch_verify || ''}> auf „Verifizieren“ – dann kannst du mitmachen.`);
      const rows = await sb(`st_giveaways?message_id=eq.${i.message.id}&select=id,ends_at,drawn`);
      const g = rows && rows[0];
      if (!g) return reply('Dieses Gewinnspiel gibt es nicht mehr.');
      if (g.drawn || new Date(g.ends_at) <= new Date()) return reply('Dieses Gewinnspiel ist schon vorbei.');
      const ins = await sb('st_giveaway_entries', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify({ giveaway_id: g.id, discord_id: user.id }) });
      if (!ins || !ins.length) return reply('✅ Du bist schon dabei – viel Glück!');
      background(giveawayRefresh(g.id).catch(() => {}));
      return reply('🎉 Du bist dabei! Die Gewinner werden automatisch ausgelost – viel Glück!');
    }
    if (id === 'verify:click') {
      const c = await cfg();
      const role = c.discord_role_member;
      if (!role) return reply('Die Verifizierung ist noch nicht eingerichtet.');
      if ((i.member.roles || []).includes(role)) return reply('✅ Du bist schon verifiziert.');
      try {
        await dc('PUT', `/guilds/${guild}/members/${user.id}/roles/${role}`, undefined, 'Verifiziert');
      } catch (e) {
        return reply('❌ Das hat nicht geklappt – bitte melde dich beim Team.');
      }
      return reply('✅ **Verifiziert!** Du bist jetzt Member und siehst alle Kanäle. Schau in #💎・preise und #🆘・hilfe vorbei.');
    }
    if (id === 'ticket:premium' || id === 'ticket:help' || id === 'ticket:beta') {
      background(openTicket(guild, user, id.split(':')[1]).then((t) => followUp(i.token, t)).catch((e) => followUp(i.token, '❌ ' + (e as Error).message)));
      return json({ type: 5, data: { flags: 64 } });
    }
    if (id === 'ticket:close') {
      const c = await cfg();
      const chan = await dc('GET', `/channels/${i.channel_id}`);
      const owner = chan.topic && chan.topic.includes(user.id);
      const mine = i.member.roles || [];
      const team = [c.discord_role_owner, c.discord_role_mgmt, c.discord_role_support, c.discord_role_team].some((r) => r && mine.includes(r));
      if (chan.parent_id !== c.discord_cat_tickets || !(owner || team || isAdmin)) return reply('Das darfst du nicht schließen.');
      background(new Promise((r) => setTimeout(r, 1500)).then(() => dc('DELETE', `/channels/${i.channel_id}`, undefined, 'Ticket geschlossen')));
      return reply('🔒 Ticket wird geschlossen …', false);
    }
  }
  return reply('Unbekannter Befehl.');
}

// ---------------------------------------------------------------- Hooks aus der Datenbank (News, stündlicher Abgleich) und Befehle registrieren
// ---------------------------------------------------------------- Community-Galerie → #galerie (automatisch)
const GALLERY_KIND: Record<string, [string, number]> = {
  weaponskin: ['🔫 Waffenskin', 0xe5484d], soundpack: ['🔊 Soundpack', 0x3aa6ff], minimap: ['🗺️ Minimap', 0x46d17d],
  radar: ['📡 Radar', 0x46d17d], sky: ['🌌 Himmel & Grafik', 0xb07cff], other: ['📦 Sonstiges', COLOR],
};
const galleryPublic = (p: string) => `${SB_URL}/storage/v1/object/public/gallery/${p.split('/').map(encodeURIComponent).join('/')}`;
async function galleryPost(channel: string, id: number) {
  const g = await rpc('st_discord_gallery_get', { p_id: id });
  if (!g || g.status !== 'live' || g.discord_msg) return false;
  const [label, color] = GALLERY_KIND[g.kind] || GALLERY_KIND.other;
  const e: Record<string, unknown> = {
    title: `${label}: ${String(g.title).slice(0, 200)}`,
    description: [g.description ? String(g.description).slice(0, 1500) : '', '', `Von **${g.username || 'unbekannt'}** · Laden und liken in **SYS Essentials › Community**`].join('\n').trim(),
    color, timestamp: g.created_at, footer: { text: 'SYS ESSENTIALS · Community', icon_url: ICON },
  };
  if (g.preview_path) e.image = { url: galleryPublic(g.preview_path) };
  const m = await dc('POST', `/channels/${channel}/messages`, { embeds: [e], allowed_mentions: { parse: [] } });
  await rpc('st_discord_gallery_set_msg', { p_id: g.id, p_msg: m.id });
  return true;
}
async function galleryRemove(channel: string, id: number) {
  const g = await rpc('st_discord_gallery_get', { p_id: id });
  if (!g || !g.discord_msg) return false;
  await dc('DELETE', `/channels/${channel}/messages/${g.discord_msg}`, undefined, 'Community-Eintrag entfernt').catch(() => {});
  await rpc('st_discord_gallery_set_msg', { p_id: g.id, p_msg: null });
  return true;
}
/** Neuer Kanal: die letzten 25 Einträge (älteste zuerst) nachholen */
async function galleryBackfill(channel: string) {
  const ids = await rpc('st_discord_gallery_backlog', {});
  for (const id of ids || []) await galleryPost(channel, Number(id)).catch(() => {});
}

async function hook(path: string, req: Request) {
  const c = await cfg();
  const secret = req.headers.get('x-sys-secret') || new URL(req.url).searchParams.get('secret') || '';
  if (!c.bot_secret || secret !== c.bot_secret) return json({ error: 'nein' }, 403);

  if (path.endsWith('/register')) {
    const cmds = [
      { name: 'setup', description: 'Baut den SYS-Discord auf oder bringt ihn auf den neuesten Stand (Kanäle, Rollen, Rechte)', default_member_permissions: '8', dm_permission: false },
      { name: 'sync', description: 'Gleicht Premium-Rollen mit den SYS-Konten ab', default_member_permissions: '8', dm_permission: false },
      { name: 'verify', description: 'Verbindet dein SYS-Essentials-Konto', dm_permission: false, options: [{ type: 3, name: 'code', description: 'Code aus SYS Essentials › Einstellungen', required: true, min_length: 6, max_length: 6 }] },
      { name: 'status', description: 'Zeigt dein SYS-Konto', dm_permission: false },
    ];
    const r = await dc('PUT', `/applications/${APP_ID}/commands`, cmds);
    return json({ ok: true, commands: (r || []).map((x: any) => x.name), invite: `https://discord.com/oauth2/authorize?client_id=${APP_ID}&permissions=8&scope=bot%20applications.commands` });
  }
  if (path.endsWith('/news')) {
    const body = await req.json().catch(() => ({}));
    if (!c.discord_ch_news) return json({ ok: false });
    const last = Number(c.discord_news_last || 0);
    const list = await rpc('st_discord_news', { p_after: Math.max(last, Number(body.after || 0)) });
    for (const n of list || []) {
      await dc('POST', `/channels/${c.discord_ch_news}/messages`, { embeds: [embed('📢 ' + n.title, String(n.body).slice(0, 3900), { timestamp: n.date, author: n.author ? { name: n.author } : undefined })] });
      await setCfg({ discord_news_last: String(n.id) });
    }
    return json({ ok: true, posted: (list || []).length });
  }
  if (path.endsWith('/gallery')) {
    const body = await req.json().catch(() => ({}));
    if (!c.discord_ch_gallery) return json({ ok: false, error: 'Erst /setup im Discord ausführen.' });
    const id = Number(body.id);
    if (!id) return json({ ok: false });
    const done = body.action === 'remove' ? await galleryRemove(c.discord_ch_gallery, id) : await galleryPost(c.discord_ch_gallery, id);
    return json({ ok: true, done });
  }
  if (path.endsWith('/sync')) return json({ ok: true, result: await syncAll() });
  if (path.endsWith('/rebrand')) {
    if (!c.discord_guild) return json({ ok: false, error: 'Erst /setup im Discord ausführen.' });
    background(rebrand().catch((e) => setCfg({ discord_rebrand_log: '❌ ' + (e as Error).message.slice(0, 1500), discord_rebrand_at: new Date().toISOString() })));
    return json({ ok: true, started: true });
  }
  if (path.endsWith('/upgrade')) {
    if (!c.discord_guild) return json({ ok: false, error: 'Erst /setup im Discord ausführen.' });
    const job = setup(c.discord_guild, null).catch((e) => setCfg({ discord_setup_log: '❌ ' + (e as Error).message.slice(0, 1500), discord_setup_at: new Date().toISOString() }));
    background(job);
    return json({ ok: true, started: true });
  }
  if (path.endsWith('/giveaway')) {
    const body = await req.json().catch(() => ({}));
    return json({ ok: true, ...(await giveawayCreate(body)) });
  }
  if (path.endsWith('/giveaway-draw')) return json({ ok: true, drawn: await giveawayDraw() });
  if (path.endsWith('/announce')) {
    const body = await req.json().catch(() => ({}));
    const chId = c.discord_ch_announce || c.discord_ch_news;
    if (!chId || !body.text) return json({ ok: false });
    const msg = await dc('POST', `/channels/${chId}/messages`, {
      content: body.ping ? '@everyone' : undefined,
      allowed_mentions: { parse: body.ping ? ['everyone'] : [] },
      embeds: [embed(String(body.title || '📣 Ankündigung').slice(0, 250), String(body.text).slice(0, 3900), { thumbnail: { url: LOGO }, timestamp: new Date().toISOString() })],
    });
    return json({ ok: true, id: msg && msg.id });
  }
  if (path.endsWith('/log')) {
    const b = await req.json().catch(() => ({}));
    if (c.discord_ch_adminlog && b.action) {
      const icon = /Gesperrt/.test(b.action) ? '⛔' : /Entsperrt|abgelaufen/.test(b.action) ? '✅' : /Key/.test(b.action) ? '🔑' : /Rolle|Beta|Freund/.test(b.action) ? '🏷️' : /PC-Reset/.test(b.action) ? '🖥️' : /Community/.test(b.action) ? '🎨' : /News/.test(b.action) ? '📢' : /Konto/.test(b.action) ? '👤' : '📝';
      const rl: Record<string, string> = { owner: 'Owner', admin: 'Management', support: 'Supporter', user: '' };
      const fields = [{ name: 'Von', value: `${b.actor || 'System'}${b.actor_role && rl[b.actor_role] ? ` (${rl[b.actor_role]})` : ''}`, inline: true }];
      if (b.target) fields.push({ name: 'Bei', value: String(b.target), inline: true });
      if (b.details) fields.push({ name: 'Details', value: String(b.details).slice(0, 1000), inline: false });
      await dc('POST', `/channels/${c.discord_ch_adminlog}/messages`, { embeds: [{ title: `${icon} ${b.action}`, color: /Gesperrt/.test(b.action) ? 0xe5484d : COLOR, fields, timestamp: b.at || new Date().toISOString() }] });
    }
    // Rollen der betroffenen Person sofort anpassen
    if (b.target && /Gesperrt|Entsperrt|abgelaufen|Rolle|Beta|Freund|Laufzeit|Key eingelöst/.test(b.action || '') && c.discord_guild) {
      try {
        const list = await rpc('st_discord_members', {});
        const m = (list || []).find((x: any) => x.username === b.target);
        if (m) await applyRoles(c.discord_guild, c, m.discord_id, m);
      } catch (_) { /* nächster Abgleich holt es nach */ }
    }
    return json({ ok: true });
  }
  if (path.endsWith('/update')) {
    const body = await req.json().catch(() => ({}));
    if (c.discord_ch_updates && body.version) {
      await dc('POST', `/channels/${c.discord_ch_updates}/messages`, { embeds: [embed(`🔄 Update ${body.version}`, String(body.notes || '').slice(0, 3900))] });
    }
    return json({ ok: true });
  }
  return json({ error: 'unbekannt' }, 404);
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  try {
    if (/\/(register|news|sync|update|upgrade|announce|log|rebrand|giveaway|giveaway-draw|gallery)$/.test(url.pathname)) return await hook(url.pathname, req);
    if (req.method !== 'POST') return new Response('SYS Discord Bot läuft.', { status: 200 });
    const body = await req.text();
    if (!(await verifySig(req, body))) return new Response('Ungültige Signatur', { status: 401 });
    return await interaction(JSON.parse(body));
  } catch (e) {
    console.error(e);
    return reply('❌ Fehler: ' + (e as Error).message);
  }
});
