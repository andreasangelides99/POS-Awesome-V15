/* global frappe, __ */
// Cake Zone offline till (the owner, 10 Nov 2026): sign in, open a shift and trade with the
// internet down, then sync by itself when it returns. Server half: cakezone_erp/api/offline_till.py.
//
// Everything here is OFF unless the site's boot says cz_offline_till (site_config), so this
// bundle behaves exactly as before anywhere the flag is not set.
//
// What the PC keeps, in localStorage (a Clear Cache keeps every cz_offline_* key):
//   cz_offline_people      person -> their key for this PC, and a PBKDF2 hash of their password
//   cz_offline_profile:<till>   the till's profile bundle, saved at every online opening
//   cz_offline_openings    shifts opened offline that the server has not seen yet
//   cz_offline_shift_map   offline shift id -> the real shift's name, once synced
//   cz_offline_today       the tills and people that opened or closed a shift on this PC today
// and in sessionStorage the person signed in offline (cz_offline_actor).
import { getOpeningStorage, setOpeningStorage, setOpeningDialogStorage, czMirrored, memory } from "./cache.js";

const PEOPLE = "cz_offline_people";
const OPENINGS = "cz_offline_openings";
const SHIFT_MAP = "cz_offline_shift_map";
const CLOSINGS = "cz_offline_closings";
const ACTOR = "cz_offline_actor";
const TODAY = "cz_offline_today";
const PROFILE = (name) => `cz_offline_profile:${name}`;
const ITERATIONS = 150000;

export function offlineTillOn() {
	return !!(typeof frappe !== "undefined" && frappe.boot && frappe.boot.cz_offline_till);
}

function read(key, fallback) {
	try {
		const v = JSON.parse(localStorage.getItem(key) || "null");
		return v === null || v === undefined ? fallback : v;
	} catch (e) {
		return fallback;
	}
}

function write(key, value) {
	localStorage.setItem(key, JSON.stringify(value));
}

function device() {
	return read("cz_till_device", null) || {};
}

export function boundTill() {
	return device().pos_profile || null;
}

// ---- the password check the PC can do on its own -------------------------------------------

function toB64(bytes) {
	return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

function fromB64(text) {
	return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function derive(password, salt, iterations) {
	const material = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(password),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{ name: "PBKDF2", salt: fromB64(salt), iterations, hash: "SHA-256" },
		material,
		256,
	);
	return toB64(bits);
}

export function people() {
	return read(PEOPLE, {});
}

export function peopleForTill(till) {
	return Object.values(people())
		// A person whose password changed elsewhere is not offered until they set up again.
		.filter((p) => p.pos_profile === till && !p.stale)
		.sort((a, b) => (a.full_name || "").localeCompare(b.full_name || ""));
}

export function isEnrolled(user) {
	const p = people()[user];
	return !!(p && !p.stale && boundTill() && p.pos_profile === boundTill());
}

// Online, at every start: ask ERP which people on this PC may still sign in offline (the owner,
// 10 Nov 2026: "what happens if that user leaves?"). The PC alone can never know.
//   gone              cancelled key, disabled login, or this PC taken off its till: the person
//                     comes off this PC. Any sale of theirs still waiting then goes with the
//                     logged-in session, so it reaches ERP rather than sticking.
//   password_changed  the old password stops working offline; their key stays, so their waiting
//                     sales still go, and they are asked to set up again at their next login.
export async function checkPeople() {
	if (!offlineTillOn() || actor()) return;
	const device_id = device().device_id;
	const all = people();
	const ids = Object.values(all).map((p) => p.key_id).filter(Boolean);
	if (!device_id || !ids.length) return;
	let status;
	try {
		const r = await frappe.call({
			method: "cakezone_erp.api.offline_till.key_status",
			args: { device_id, key_ids: JSON.stringify(ids) },
		});
		status = (r && r.message) || {};
	} catch (e) {
		return; // no answer: change nothing
	}
	let changed = false;
	for (const [user, p] of Object.entries(all)) {
		const s = status[p.key_id];
		if (s === "gone") {
			delete all[user];
			changed = true;
		} else if (s === "password_changed" && !p.stale) {
			p.stale = 1;
			delete p.verifier;
			changed = true;
		}
	}
	if (changed) write(PEOPLE, all);
}

// Online, once per person per PC: the server checks the password and issues a key.
export async function enroll(password) {
	const device_id = device().device_id;
	if (!device_id) {
		throw new Error(__("This PC is not set up as a till yet. A supervisor sets it up at /till-setup."));
	}
	const r = await frappe.call({
		method: "cakezone_erp.api.offline_till.enroll",
		args: { device_id, password },
	});
	const k = r && r.message;
	if (!k || !k.key_id) throw new Error(__("The server did not issue a key."));
	const salt = toB64(crypto.getRandomValues(new Uint8Array(16)));
	const verifier = await derive(password, salt, ITERATIONS);
	const all = people();
	all[k.user] = {
		user: k.user,
		full_name: k.full_name,
		roles: k.roles,
		pos_profile: k.pos_profile,
		key_id: k.key_id,
		secret: k.secret,
		salt,
		iterations: ITERATIONS,
		verifier,
		enrolled_on: new Date().toISOString(),
	};
	write(PEOPLE, all);
	return all[k.user];
}

// Offline: the password is checked against the PC's own copy. Nothing leaves the PC.
export async function verify(user, password) {
	const p = people()[user];
	if (!p || p.stale || !p.verifier || !password) return null;
	const v = await derive(password, p.salt, p.iterations || ITERATIONS);
	return v === p.verifier ? p : null;
}

// ---- who is selling, while signed in offline -----------------------------------------------

export function actor() {
	try {
		return JSON.parse(sessionStorage.getItem(ACTOR) || "null");
	} catch (e) {
		return null;
	}
}

// The page was loaded from the PC's copy, so frappe.session still names whoever loaded it
// last. Point it at the person who signed in, so the till treats them as the user: their
// roles decide refunds and reports, and their name goes on the shift and the sales.
// While someone is signed in on the till's own screen there is NO ERP session behind the page
// (the owner, 10 Nov 2026, on training): every lookup the till makes as an item is added was
// still sent - offline each had to wait to fail, so an item took long to appear; and once the
// internet was back each was REFUSED (403, "invalid method") because nobody is logged in.
// So frappe.call gives up at once, the way a call with no network does, and the till carries on
// with what it has saved. Sales, openings and closes do not use frappe.call: they go with the
// seller's key (keyCall), so they still sync.
function guardCalls() {
	if (typeof frappe === "undefined" || frappe._czCallGuard) return;
	const real = frappe.call;
	frappe._czCallGuard = real;
	frappe.call = function (opts, ...rest) {
		if (!actor()) return real.call(this, opts, ...rest);
		const xhr = { status: 0, readyState: 0, responseText: "", responseJSON: null };
		if (opts && typeof opts === "object") {
			setTimeout(() => {
				try {
					if (typeof opts.error === "function") opts.error(xhr);
					if (typeof opts.always === "function") opts.always(null);
				} catch (e) {
					/* the caller's own handler */
				}
			}, 0);
		}
		if (typeof $ !== "undefined" && $.Deferred) return $.Deferred().reject(xhr).promise();
		return Promise.reject(xhr);
	};
}

export function applyActor() {
	const a = actor();
	if (!a || typeof frappe === "undefined") return;
	guardCalls();
	frappe.session.user = a.user;
	frappe.session.user_fullname = a.full_name;
	frappe.user_roles = a.roles || [];
	if (frappe.boot && frappe.boot.user) {
		frappe.boot.user.roles = a.roles || [];
		frappe.boot.user.name = a.user;
	}
}

export function setActor(person) {
	sessionStorage.setItem(
		ACTOR,
		JSON.stringify({ user: person.user, full_name: person.full_name, roles: person.roles || [] }),
	);
	applyActor();
}

export function clearActor() {
	sessionStorage.removeItem(ACTOR);
}

// ---- a logout that could not reach ERP (owner's test, 11 Nov 2026) ---------------------------
// Logout ends the ERP session, and with the internet down that request never arrives. The till
// then went to /login, which offline is the till's saved page again - still logged in as the
// same person. Instead the till remembers the logout is owed, shows its own sign-in screen, and
// ends that session as soon as ERP can be reached, before anything else is asked of it.
const LOGOUT_DUE = "cz_offline_logout_due";

// The owed logout is {user, token}: WHICH session, not just whose. Before 13 Nov it was the user
// alone, so a logout owed from yesterday logged that person out again the next time they signed
// in properly - a new session, nothing to do with the one owed (found on the test copy).
function dueRecord() {
	try {
		const raw = localStorage.getItem(LOGOUT_DUE);
		if (!raw) return null;
		if (raw.charAt(0) !== "{") return { user: raw, token: null }; // written by an older till
		return JSON.parse(raw);
	} catch (e) {
		return null;
	}
}

export function logoutDue() {
	const due = dueRecord();
	return (due && due.user) || null;
}

export function markLogoutDue(user) {
	if (!user || user === "Guest") return;
	try {
		const token = (typeof frappe !== "undefined" && frappe.csrf_token) || null;
		localStorage.setItem(LOGOUT_DUE, JSON.stringify({ user, token }));
	} catch (e) {
		/* nothing to keep it in */
	}
}

// true once the owed logout is done (or nothing is owed); false while ERP cannot be reached.
export async function finishLogout() {
	const rec = dueRecord();
	const due = rec && rec.user;
	if (!due) return true;
	const done = () => {
		localStorage.removeItem(LOGOUT_DUE);
		return true;
	};
	// A page with a DIFFERENT token belongs to a newer session (a proper login since): the owed one
	// is already over. The page's token is only trusted when the page came from ERP, not the copy.
	const token = typeof frappe !== "undefined" ? frappe.csrf_token : null;
	if (rec.token && token && !window.czKeptPage && token !== rec.token) return done();
	// With the network up but no internet a request hangs rather than fails: give up after 5
	// seconds, so the till shows its own sign-in instead of waiting (owner's test, 11 Nov evening).
	const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
	const timer = ctl ? setTimeout(() => ctl.abort(), 5000) : null;
	try {
		// The unique query keeps an older service worker (which answered from its cache) out of it.
		const res = await fetch("/api/method/frappe.auth.get_logged_user?_=" + Date.now(), {
			cache: "no-store",
			credentials: "same-origin",
			headers: { Accept: "application/json" },
			signal: ctl ? ctl.signal : undefined,
		});
		if (res.status === 401 || res.status === 403) return done(); // no session left
		if (!res.ok) return false;
		const who = (await res.json()).message;
		// Someone has logged in properly since: their session is not the one owed.
		if (who !== due) return done();
		const out = await fetch("/api/method/logout?_=" + Date.now(), {
			cache: "no-store",
			credentials: "same-origin",
			signal: ctl ? ctl.signal : undefined,
		});
		return out.ok ? done() : false;
	} catch (e) {
		return false;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

// ---- once a day, offline too (the owner, 25 Nov 2026) ----------------------------------------
// The server's once-a-day rules cannot refuse an offline opening: it arrives with its sales
// already rung, so sync_opening accepts it and flags it. That let a cashier who had closed for
// the night sign in on the till's own screen and open again - six empty evening shifts at Sosha,
// Hebron and Pan Africa (17-24 Nov), each one a phantom cash-up. So the PC refuses at the door:
// it remembers which tills and which people opened or closed a shift on it today, and an
// offline opening for either is refused. A second shift the cash office authorises needs the
// internet, since only the server knows about the authorisation.
function todayDate() {
	return frappe.datetime.now_date();
}

function todayRecord() {
	const r = read(TODAY, null);
	return r && r.date === todayDate() ? r : { date: todayDate(), tills: [], people: [] };
}

export function markUsedToday(till, user, date) {
	if (!offlineTillOn() || !till) return;
	if (date && String(date).slice(0, 10) !== todayDate()) return;
	try {
		const r = todayRecord();
		if (!r.tills.includes(till)) r.tills.push(till);
		if (user && !r.people.includes(user)) r.people.push(user);
		write(TODAY, r);
	} catch (e) {
		console.warn("Could not note today's shift", e);
	}
}

function refuseSecondOpening(till, user) {
	const r = todayRecord();
	if (r.tills.includes(till)) {
		throw new Error(
			__(
				"{0} has already been opened today, so it cannot open again offline. A till is counted and declared once a day. If it genuinely has to trade again, wait for the internet so the cash office can authorise a second shift.",
				[till],
			),
		);
	}
	if (user && r.people.includes(user)) {
		throw new Error(
			__(
				"You have already opened a shift today, so you cannot open another offline. Each person opens one till once a day.",
			),
		);
	}
}

// ---- the till's profile, kept so a shift can open with no server ---------------------------

export function rememberProfile(data) {
	if (!offlineTillOn() || !data || !data.pos_profile || !data.pos_profile.name) return;
	const s = data.pos_opening_shift;
	if (s) markUsedToday(data.pos_profile.name, s.user, s.posting_date || s.period_start_date);
	try {
		const { pos_opening_shift, ...bundle } = JSON.parse(JSON.stringify(data));
		write(PROFILE(data.pos_profile.name), bundle);
	} catch (e) {
		console.warn("Could not keep the till's profile for offline use", e);
	}
	// The opening window's lists (company, till, cash float rows) are fetched only when that
	// window opens online. A till that only ever CARRIED ON a shift online never had them,
	// and offline its opening window was empty. Fetch them now, while there is a server.
	frappe
		.call({ method: "posawesome.posawesome.api.shifts.get_opening_dialog_data", args: {} })
		.then((r) => r && r.message && setOpeningDialogStorage(r.message))
		.catch(() => {});
}

export function profileBundle(name) {
	return read(PROFILE(name), null);
}

// What to do after an offline sign-in, given what the PC already holds.
//   { resume: data }   this person's shift is open on this till: carry on
//   { resume, stale }  ...but it opened on an EARLIER day (stale = that date, yyyy-mm-dd): close
//                      it before selling. Online, ERP's cz_stale_since does this; offline nothing
//                      did, and Sosha Till 1 sold all of 1 Dec 2026 on the 30 Nov shift.
//   { blocked: text }  someone else's shift is open on this till
//   { open: true }     no shift open: open one
export function afterSignIn() {
	const a = actor();
	let cur = getOpeningStorage();
	if (!cur) {
		// A logout wiped the till's own copy; the offline copy names this till's open shift.
		const kept = czMirrored("cz_offline_opening");
		if (kept && kept.pos_profile && kept.pos_profile.name === boundTill()) {
			cur = kept;
			setOpeningStorage(kept);
		}
	}
	const shift = cur && cur.pos_opening_shift;
	if (shift && shift.name && shift.status !== "Closed") {
		if (shift.user === a.user) {
			const day = String(shift.posting_date || shift.period_start_date || "").slice(0, 10);
			return { resume: cur, stale: day && day < todayDate() ? day : null };
		}
		const who = (people()[shift.user] || {}).full_name || shift.user;
		return {
			blocked: __(
				"{0}'s shift is still open on this till. {0} signs in to carry on selling; the shift is closed once the internet is back.",
				[who],
			),
		};
	}
	return { open: true };
}

export function openOffline({ pos_profile, company, balance_details }) {
	const a = actor();
	if (!a) throw new Error(__("Sign in first."));
	const bundle = profileBundle(pos_profile);
	if (!bundle) {
		throw new Error(
			__("{0} has never been opened online on this PC, so it cannot open offline yet.", [pos_profile]),
		);
	}
	refuseSecondOpening(pos_profile, a.user);
	const client_id = "OFF-" + crypto.randomUUID();
	const now = frappe.datetime.now_datetime();
	markUsedToday(pos_profile, a.user);
	const balances = JSON.parse(JSON.stringify(balance_details || []));
	const queue = read(OPENINGS, []);
	queue.push({ client_id, user: a.user, pos_profile, company, period_start_date: now, balance_details: balances });
	write(OPENINGS, queue);
	const data = JSON.parse(JSON.stringify(bundle));
	data.pos_opening_shift = {
		doctype: "POS Opening Shift",
		name: client_id,
		user: a.user,
		pos_profile,
		company,
		period_start_date: now,
		posting_date: now.slice(0, 10),
		status: "Open",
		docstatus: 1,
		balance_details: balances,
		cz_offline: 1,
	};
	return data;
}

export function pendingOpeningCount() {
	return read(OPENINGS, []).length;
}

export function realShift(name) {
	if (name && String(name).startsWith("OFF-")) return read(SHIFT_MAP, {})[name] || null;
	return name;
}

// ---- stock: warn, never refuse, while offline (the owner, 10 Nov 2026) ---------------------

// Cake Zone, 28 Nov 2026 (owner): the till never tells the cashier the book stock.
// Jubilee staff rang products up one at a time until the till said "Maximum available quantity
// is N", then took them off - the night before the weekly blind count. Hiding the number was not
// enough (the point where the till stops IS the number), so the cart has no cap at all, online or
// offline, and gives no warning. ERP judges the stock only when the sale is submitted; a sale it
// refuses names the product, never a quantity, and is recorded. A probe that is not refused is a
// real sale on the prober's name.
export function stockBlind() {
	return true;
}

export function sellPastStock() {
	if (!offlineTillOn()) return false;
	const offline = !navigator.onLine || window.serverOnline === false;
	return offline;
}

// ---- sending the queue with the right person's key -----------------------------------------

function serverText(body) {
	try {
		if (body && body._server_messages) {
			return JSON.parse(body._server_messages)
				.map((m) => {
					try {
						return JSON.parse(m).message || "";
					} catch (e) {
						return String(m);
					}
				})
				.join(" ")
				.replace(/<[^>]*>/g, " ")
				.replace(/\s+/g, " ")
				.trim();
		}
		if (body && body.exception) return String(body.exception);
	} catch (e) {
		/* fall through */
	}
	return "";
}

export async function keyCall(person, method, args) {
	const res = await fetch(`/api/method/${method}`, {
		method: "POST",
		credentials: "omit",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json",
			Authorization: `cztill ${person.key_id}:${person.secret}`,
		},
		body: JSON.stringify(args),
	});
	let body = null;
	try {
		body = await res.json();
	} catch (e) {
		body = null;
	}
	if (!res.ok) {
		const err = new Error(serverText(body) || `The server answered ${res.status}.`);
		err.status = res.status;
		err.body = body;
		throw err;
	}
	return body;
}

export function personFor(user) {
	return (user && people()[user]) || null;
}

// Openings first: a sale cannot reach the server before its shift does.
export async function syncOfflineOpenings() {
	const queue = read(OPENINGS, []);
	const result = { synced: 0, pending: 0, conflicts: [], errors: [] };
	if (!queue.length) return result;
	const map = read(SHIFT_MAP, {});
	const left = [];
	for (const o of queue) {
		const person = personFor(o.user);
		if (!person) {
			left.push(o);
			result.errors.push(__("No offline key on this PC for {0}.", [o.user]));
			continue;
		}
		try {
			const r = await keyCall(person, "cakezone_erp.api.offline_till.sync_opening", {
				client_id: o.client_id,
				pos_profile: o.pos_profile,
				company: o.company,
				period_start_date: o.period_start_date,
				balance_details: JSON.stringify(o.balance_details || []),
			});
			const m = r.message;
			map[o.client_id] = m.pos_opening_shift.name;
			write(SHIFT_MAP, map);
			const cur = getOpeningStorage();
			if (cur && cur.pos_opening_shift && cur.pos_opening_shift.name === o.client_id) {
				setOpeningStorage({ ...cur, pos_opening_shift: m.pos_opening_shift });
			}
			if (m.conflict) result.conflicts.push(m.conflict);
			result.synced += 1;
		} catch (e) {
			left.push(o);
			result.errors.push(e.message);
		}
	}
	write(OPENINGS, left);
	result.pending = left.length;
	return result;
}

// ---- closing a shift offline (step 2, 10 Nov 2026) ----------------------------------------

const DENOMINATIONS = ["custom_n_r200", "custom_n_r100", "custom_n_r50", "custom_n_r20", "custom_n_r10",
	"custom_n_r5", "custom_n_r2", "custom_n_r1", "custom_n_c50", "custom_n_c20", "custom_n_c10"];

// What the closing window needs, built on the PC. The expected figures are not known here and
// are hidden from the branch anyway (hide_expected_amount); the server works them out from the
// synced sales when the close arrives.
export function offlineClosingData(profile, shift) {
	const modes = [];
	const add = (m) => m && !modes.includes(m) && modes.push(m);
	(profile && profile.payments ? profile.payments : []).forEach((p) => add(p.mode_of_payment));
	(shift && shift.balance_details ? shift.balance_details : []).forEach((b) => add(b.mode_of_payment));
	const opening = {};
	(shift && shift.balance_details ? shift.balance_details : []).forEach((b) => (opening[b.mode_of_payment] = b.amount));
	const rows = modes.map((m) => ({ mode_of_payment: m, opening_amount: opening[m] || 0, expected_amount: 0, closing_amount: 0 }));
	return {
		doctype: "POS Closing Shift",
		pos_opening_shift: shift.name,
		pos_profile: profile.name,
		user: shift.user,
		period_start_date: shift.period_start_date,
		payment_reconciliation: rows,
		cz_offline: 1,
	};
}

export function closeOffline(data) {
	const a = actor();
	const counted_by = (a && a.user) || frappe.session.user;
	const denominations = {};
	DENOMINATIONS.forEach((k) => {
		if (data[k] !== undefined && data[k] !== null && data[k] !== "") denominations[k] = parseFloat(data[k]) || 0;
	});
	const closing_amounts = {};
	(data.payment_reconciliation || []).forEach((r) => (closing_amounts[r.mode_of_payment] = parseFloat(r.closing_amount) || 0));
	// Marked against the day the shift OPENED: closing yesterday's forgotten shift this morning
	// must not count as today's shift, or today's could not then open offline (1 Dec 2026).
	markUsedToday(data.pos_profile, data.user, data.period_start_date);
	const queue = read(CLOSINGS, []);
	queue.push({
		client_id: "OFFC-" + crypto.randomUUID(),
		opening_shift: data.pos_opening_shift,
		counted_by,
		period_end_date: frappe.datetime.now_datetime(),
		denominations,
		closing_amounts,
	});
	write(CLOSINGS, queue);
}

export function pendingClosingCount() {
	return read(CLOSINGS, []).length;
}

// Closes last: only once every sale of that shift has left the PC, so ERP's expected figures
// include them all. A shift still unsynced, or refused for a reason worth retrying, waits.
export async function syncOfflineClosings() {
	const queue = read(CLOSINGS, []);
	const result = { synced: 0, pending: 0, conflicts: [], errors: [] };
	if (!queue.length) return result;
	const map = read(SHIFT_MAP, {});
	const left = [];
	for (const c of queue) {
		const real = String(c.opening_shift).startsWith("OFF-") ? map[c.opening_shift] : c.opening_shift;
		const salesWaiting = (memory.offline_invoices || []).some((e) => {
			const s = e && e.invoice && e.invoice.posa_pos_opening_shift;
			return s === c.opening_shift || (real && s === real);
		});
		const person = personFor(c.counted_by);
		if (salesWaiting || !real || !person) {
			if (!person) result.errors.push(__("No offline key on this PC for {0}.", [c.counted_by]));
			left.push(c);
			continue;
		}
		try {
			const r = await keyCall(person, "cakezone_erp.api.offline_till.sync_closing", {
				client_id: c.client_id,
				opening_shift: real,
				period_end_date: c.period_end_date,
				denominations: JSON.stringify(c.denominations || {}),
				closing_amounts: JSON.stringify(c.closing_amounts || {}),
			});
			if (r.message && r.message.conflict) result.conflicts.push(r.message.conflict);
			result.synced += 1;
		} catch (e) {
			left.push(c);
			result.errors.push(e.message);
		}
	}
	write(CLOSINGS, left);
	result.pending = left.length;
	return result;
}
