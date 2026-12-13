// SYS Tweak – Discord-Bot als Supabase Edge Function ("sys-discord")
// Baut den kompletten SYS-Discord auf (/setup), verbindet Konten (/verify), vergibt Rollen,
// Tickets für Premium und Hilfe, News aus der App in den #news-Kanal.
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
  ADMIN: 1n << 3n, MANAGE_CH: 1n << 4n, ADD_REACT: 1n << 6n, VIEW: 1n << 10n, SEND: 1n << 11n,
  EMBED: 1n << 14n, ATTACH: 1n << 15n, HISTORY: 1n << 16n, SLASH: 1n << 31n, THREADS: 1n << 38n,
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
  title, description, color: COLOR, footer: { text: 'SYS TWEAK', icon_url: ICON }, ...extra,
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

// ---------------------------------------------------------------- /setup: kompletter Server
async function setup(guild: string, token: string) {
  const log: string[] = [];
  const everyone = guild; // @everyone-Rolle hat dieselbe ID wie der Server
  const roles = await dc('GET', `/guilds/${guild}/roles`);
  const role = async (name: string, color: number, hoist: boolean) => {
    const found = roles.find((r: any) => r.name === name);
    if (found) return found.id;
    const r = await dc('POST', `/guilds/${guild}/roles`, { name, color, hoist, mentionable: false }, 'SYS Setup');
    log.push(`Rolle ${name}`);
    return r.id;
  };
  const team = await role('SYS Team', 0xffffff, true);
  const premium = await role('SYS Premium', 0xc9c9d1, true);
  const member = await role('SYS Member', 0x8a8a94, false);

  const existing = await dc('GET', `/guilds/${guild}/channels`);
  const findCh = (name: string, type: number, parent?: string) =>
    existing.find((c: any) => c.name === name && c.type === type && (parent === undefined || c.parent_id === parent));
  const readOnly = [
    { id: everyone, type: 0, allow: perm(P.VIEW, P.HISTORY, P.ADD_REACT), deny: perm(P.SEND, P.THREADS) },
    { id: team, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH), deny: '0' },
  ];
  const open = [{ id: everyone, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT, P.SLASH), deny: '0' }];
  const premiumOnly = [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) },
    { id: premium, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH, P.ADD_REACT), deny: '0' },
    { id: team, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.EMBED, P.ATTACH), deny: '0' },
  ];
  const hidden = [
    { id: everyone, type: 0, allow: '0', deny: perm(P.VIEW) },
    { id: team, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.MANAGE_CH), deny: '0' },
  ];
  let pos = 0;
  const cat = async (name: string, overwrites: unknown[]) => {
    const f = findCh(name, 4);
    if (f) return f.id;
    const c = await dc('POST', `/guilds/${guild}/channels`, { name, type: 4, position: pos++, permission_overwrites: overwrites }, 'SYS Setup');
    log.push(`Kategorie ${name}`);
    return c.id;
  };
  const ch = async (name: string, parent: string, overwrites: unknown[], topic = '') => {
    const f = findCh(name, 0, parent);
    if (f) return { id: f.id, fresh: false };
    const c = await dc('POST', `/guilds/${guild}/channels`, { name, type: 0, parent_id: parent, topic, permission_overwrites: overwrites }, 'SYS Setup');
    log.push(`#${name}`);
    return { id: c.id, fresh: true };
  };

  const cInfo = await cat('╭ SYS TWEAK', readOnly);
  const welcome = await ch('👋・willkommen', cInfo, readOnly, 'Willkommen bei SYS TWEAK');
  const rules = await ch('📜・regeln', cInfo, readOnly, 'Regeln');
  const news = await ch('📢・news', cInfo, readOnly, 'News aus SYS Tweak – kommen automatisch');
  const updates = await ch('🔄・updates', cInfo, readOnly, 'Neue Versionen');
  const verify = await ch('✅・verify', cInfo, [...readOnly, { id: everyone, type: 0, allow: perm(P.VIEW, P.HISTORY, P.SLASH), deny: perm(P.SEND) }], 'Konto verbinden: /verify CODE');
  const cCom = await cat('╭ COMMUNITY', open);
  await ch('💬・chat', cCom, open, 'Quatschen');
  await ch('📈・fps-flex', cCom, open, 'Zeig deine FPS vorher/nachher');
  await ch('🎬・clips', cCom, open, 'Edits aus dem SYS Video-Studio');
  await ch('🆘・hilfe', cCom, open, 'Fragen zu SYS Tweak');
  const cPrem = await cat('╭ PREMIUM', premiumOnly);
  await ch('💎・premium-chat', cPrem, premiumOnly, 'Nur für Premium');
  await ch('🧪・beta', cPrem, premiumOnly, 'Neue Funktionen zuerst testen');
  const cSup = await cat('╭ SUPPORT', readOnly);
  const tickets = await ch('🎫・tickets', cSup, readOnly, 'Premium kaufen oder Hilfe – Ticket öffnen');
  const cTickets = await cat('╭ TICKETS', hidden);

  const post = async (channel: { id: string; fresh: boolean }, msg: unknown) => { if (channel.fresh) await dc('POST', `/channels/${channel.id}/messages`, msg); };
  await post(welcome, { embeds: [
    { image: { url: BANNER }, color: COLOR },
    embed('Willkommen bei SYS TWEAK', [
      '**Mehr FPS, weniger Input-Lag – sicher und umkehrbar.**',
      '',
      '🔧 **Tweaks** für Windows, FiveM und Fortnite',
      '🩺 **FPS-Check** findet echte FPS-Bremsen',
      '🎬 **Video-Studio** mit Motion Blur & 4K',
      '🖥️ **SYS Desk** – Fernhilfe mit Zustimmung',
      '',
      `➡️ Konto verbinden: <#${verify.id}>`,
      `🎫 Premium & Hilfe: <#${tickets.id}>`,
    ].join('\n'), { thumbnail: { url: LOGO } }),
  ] });
  await post(rules, { embeds: [embed('Regeln', [
    '1. Respektvoll bleiben – kein Hate, keine Beleidigungen.',
    '2. Keine Cheats, Spoofer oder Cracks – auch nicht als Link.',
    '3. Keine Keys weiterverkaufen oder teilen.',
    '4. Werbung nur mit Erlaubnis vom Team.',
    '5. Support nur über Tickets.',
    '',
    'Wer sich nicht daran hält, fliegt – und verliert seinen Key.',
  ].join('\n'))] });
  await post(verify, { embeds: [embed('Konto verbinden', [
    '1. Öffne **SYS Tweak** › **Einstellungen** › **Discord verbinden**',
    '2. Klick auf **Code erzeugen**',
    '3. Schreib hier: `/verify DEINCODE`',
    '',
    'Du bekommst automatisch **SYS Member** – mit Key zusätzlich **SYS Premium** und Zugang zum Premium-Bereich.',
  ].join('\n'))] });
  await post(tickets, {
    embeds: [embed('Tickets', [
      '💎 **Premium kaufen** – Key für 1 Tag, 1 Woche, 1 Monat oder Lifetime. Bezahlung klären wir im Ticket.',
      '🛠️ **Hilfe** – Probleme mit SYS Tweak, FPS oder SYS Desk.',
      '',
      'Klick unten auf einen Knopf. Ein privater Kanal öffnet sich nur für dich und das Team.',
    ].join('\n'), { thumbnail: { url: LOGO } })],
    components: [{ type: 1, components: [
      { type: 2, style: 1, label: 'Premium kaufen', emoji: { name: '💎' }, custom_id: 'ticket:premium' },
      { type: 2, style: 2, label: 'Hilfe', emoji: { name: '🛠️' }, custom_id: 'ticket:help' },
    ] }],
  });

  // Server-Bild setzen
  try {
    const icon = await imageData(ICON);
    if (icon) { await dc('PATCH', `/guilds/${guild}`, { icon }, 'SYS Setup'); log.push('Server-Bild'); }
  } catch (e) { log.push('Server-Bild nicht gesetzt: ' + (e as Error).message.slice(0, 80)); }

  await setCfg({
    discord_guild: guild, discord_role_team: team, discord_role_premium: premium, discord_role_member: member,
    discord_ch_news: news.id, discord_ch_updates: updates.id, discord_cat_tickets: cTickets,
  });
  const cur = await cfg();
  if (!cur.ticket_url) await setCfg({ ticket_url: `https://discord.com/channels/${guild}/${tickets.id}` });

  await followUp(token, `✅ **SYS-Discord ist fertig.**\n${log.length ? 'Neu angelegt: ' + log.join(', ') : 'Alles war schon da.'}\n\nGib dir selbst die Rolle **SYS Team** (Servereinstellungen › Mitglieder), damit du Tickets siehst.`);
}

// ---------------------------------------------------------------- Rollen abgleichen
async function applyRoles(guild: string, c: Record<string, string>, discordId: string, premiumNow: boolean, banned: boolean) {
  const put = (r: string) => dc('PUT', `/guilds/${guild}/members/${discordId}/roles/${r}`, undefined, 'SYS Konto').catch(() => null);
  const del = (r: string) => dc('DELETE', `/guilds/${guild}/members/${discordId}/roles/${r}`, undefined, 'SYS Konto').catch(() => null);
  if (banned) { await del(c.discord_role_member); await del(c.discord_role_premium); return; }
  if (c.discord_role_member) await put(c.discord_role_member);
  if (c.discord_role_premium) await (premiumNow ? put(c.discord_role_premium) : del(c.discord_role_premium));
}

async function syncAll() {
  const c = await cfg();
  if (!c.discord_guild) return 'Erst /setup ausführen.';
  const list = await rpc('st_discord_members', {});
  let n = 0;
  for (const m of list || []) { await applyRoles(c.discord_guild, c, m.discord_id, !!m.premium, !!m.banned); n++; }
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
  if (c.discord_role_team) overwrites.push({ id: c.discord_role_team, type: 0, allow: perm(P.VIEW, P.SEND, P.HISTORY, P.ATTACH, P.EMBED, P.MANAGE_CH), deny: '0' });
  const chan = await dc('POST', `/guilds/${guild}/channels`, {
    name, type: 0, parent_id: c.discord_cat_tickets, topic: `${kind === 'premium' ? 'Premium' : 'Hilfe'} · ${user.id}`, permission_overwrites: overwrites,
  }, 'Ticket');
  let acct = '';
  try {
    const a = await rpc('st_discord_lookup', { p_discord_id: user.id });
    acct = a ? `\nSYS-Konto: **${a.username}** · ${a.premium ? 'Premium' : 'Free'}` : '\nSYS-Konto: noch nicht verbunden (/verify)';
  } catch (_) {}
  await dc('POST', `/channels/${chan.id}/messages`, {
    content: `<@${user.id}>${c.discord_role_team ? ` <@&${c.discord_role_team}>` : ''}`,
    allowed_mentions: { users: [user.id], roles: c.discord_role_team ? [c.discord_role_team] : [] },
    embeds: [embed(kind === 'premium' ? '💎 Premium kaufen' : '🛠️ Hilfe', (kind === 'premium'
      ? 'Schreib, welche Laufzeit du möchtest (**1 Tag, 1 Woche, 1 Monat oder Lifetime**) und wie du zahlen willst. Nach der Zahlung bekommst du deinen Key hier im Ticket.'
      : 'Beschreib kurz dein Problem – gern mit Screenshot. Ein Teammitglied meldet sich gleich.') + acct)],
    components: [{ type: 1, components: [{ type: 2, style: 4, label: 'Ticket schließen', emoji: { name: '🔒' }, custom_id: 'ticket:close' }] }],
  });
  return `Dein Ticket ist offen: <#${chan.id}>`;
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
        if (guild && c.discord_guild === guild) await applyRoles(guild, c, user.id, !!prof.premium, false);
        return reply(`✅ Verbunden mit **${prof.username}** – ${prof.premium ? 'Premium aktiv 💎' : 'Free-Version'}.`);
      } catch (e) {
        return reply('❌ ' + (e as Error).message);
      }
    }
    if (name === 'status') {
      try {
        const a = await rpc('st_discord_lookup', { p_discord_id: user.id });
        if (!a) return reply('Dein Discord ist noch mit keinem SYS-Konto verbunden. In SYS Tweak: Einstellungen › Discord verbinden.');
        const until = a.lifetime ? 'Lifetime' : a.premium && a.expires_at ? `bis ${new Date(a.expires_at).toLocaleDateString('de-DE')}` : 'Free';
        return reply(`**${a.username}** · ${a.premium ? '💎 Premium' : 'Free'} (${until})`);
      } catch (e) {
        return reply('❌ ' + (e as Error).message);
      }
    }
  }

  if (i.type === 3) {
    const id = i.data.custom_id;
    if (id === 'ticket:premium' || id === 'ticket:help') {
      background(openTicket(guild, user, id === 'ticket:premium' ? 'premium' : 'help').then((t) => followUp(i.token, t)).catch((e) => followUp(i.token, '❌ ' + (e as Error).message)));
      return json({ type: 5, data: { flags: 64 } });
    }
    if (id === 'ticket:close') {
      const c = await cfg();
      const chan = await dc('GET', `/channels/${i.channel_id}`);
      const owner = chan.topic && chan.topic.includes(user.id);
      const team = c.discord_role_team && (i.member.roles || []).includes(c.discord_role_team);
      if (chan.parent_id !== c.discord_cat_tickets || !(owner || team || isAdmin)) return reply('Das darfst du nicht schließen.');
      background(new Promise((r) => setTimeout(r, 1500)).then(() => dc('DELETE', `/channels/${i.channel_id}`, undefined, 'Ticket geschlossen')));
      return reply('🔒 Ticket wird geschlossen …', false);
    }
  }
  return reply('Unbekannter Befehl.');
}

// ---------------------------------------------------------------- Hooks aus der Datenbank (News, stündlicher Abgleich) und Befehle registrieren
async function hook(path: string, req: Request) {
  const c = await cfg();
  const secret = req.headers.get('x-sys-secret') || new URL(req.url).searchParams.get('secret') || '';
  if (!c.bot_secret || secret !== c.bot_secret) return json({ error: 'nein' }, 403);

  if (path.endsWith('/register')) {
    const cmds = [
      { name: 'setup', description: 'Baut den kompletten SYS-Discord auf (Kanäle, Rollen, Tickets)', default_member_permissions: '8', dm_permission: false },
      { name: 'sync', description: 'Gleicht Premium-Rollen mit den SYS-Konten ab', default_member_permissions: '8', dm_permission: false },
      { name: 'verify', description: 'Verbindet dein SYS-Tweak-Konto', dm_permission: false, options: [{ type: 3, name: 'code', description: 'Code aus SYS Tweak › Einstellungen', required: true, min_length: 6, max_length: 6 }] },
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
  if (path.endsWith('/sync')) return json({ ok: true, result: await syncAll() });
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
    if (/\/(register|news|sync|update)$/.test(url.pathname)) return await hook(url.pathname, req);
    if (req.method !== 'POST') return new Response('SYS Discord Bot läuft.', { status: 200 });
    const body = await req.text();
    if (!(await verifySig(req, body))) return new Response('Ungültige Signatur', { status: 401 });
    return await interaction(JSON.parse(body));
  } catch (e) {
    console.error(e);
    return reply('❌ Fehler: ' + (e as Error).message);
  }
});
