/* global frappe */
import { memory, resetOfflineState, setLastSyncTotals, MAX_QUEUE_ITEMS, reduceCacheUsage } from "./cache.js";
import { persist } from "./core.js";
import { updateLocalStock, validateStockForOfflineInvoice } from "./stock.js";
import { stockBlind, offlineTillOn, actor, realShift, personFor, keyCall, syncOfflineOpenings, syncOfflineClosings } from "./cz_offline.js";
import { syncOfflineVoids } from "./cz_voids.js";

// Flag to avoid concurrent invoice syncs which can cause duplicate submissions
let invoiceSyncInProgress = false;

// A frappe.call rejection hides the real reason in several places depending on
// how the server failed. Dig it out, strip the HTML, and fall back to plain
// words - never leave the cashier with "[object Object]".
export function describeSyncError(error) {
	const clean = (t) =>
		String(t || "")
			.replace(/<[^>]*>/g, " ")
			.replace(/\s+/g, " ")
			.trim();
	try {
		const raw = error?._server_messages || error?.responseJSON?._server_messages;
		if (raw) {
			const parsed = JSON.parse(raw);
			for (const entry of parsed) {
				const obj = typeof entry === "string" ? JSON.parse(entry) : entry;
				const text = clean(obj?.message || obj);
				if (text) return text;
			}
		}
	} catch (e) {
		// fall through to the generic paths below
	}
	return (
		clean(error?.message) ||
		clean(error?.responseJSON?.exception) ||
		clean(error?.exc_type) ||
		"The server refused this sale."
	);
}

export function saveOfflineInvoice(entry) {
	// Validate that invoice has items before saving
	if (!entry.invoice || !Array.isArray(entry.invoice.items) || !entry.invoice.items.length) {
		throw new Error("Cart is empty. Add items before saving.");
	}

	// Refuse an oversell HERE, while the customer is still at the counter. This
	// check lived in the old monolithic offline.js and was lost when the module
	// was split; without it an offline oversell is queued, the receipt prints,
	// and the server rejects it on sync - by which time the cake has gone.
	// Cake Zone, 28 Nov 2026: not when the till is stock-blind - the warning reads "The branch
	// has 16", which tells the cashier the book stock. ERP tops up an offline sale it cannot
	// cover (auto_adjust.top_up_offline_sale) and lists it for head office.
	const validation = stockBlind()
		? { isValid: true, invalidItems: [], errorMessage: "" }
		: validateStockForOfflineInvoice(entry.invoice.items);
	let warning = "";
	if (!validation.isValid) {
		// Cake Zone (the owner, 10 Nov 2026): with the offline till on, WARN and sell. The
		// till's stock figure is only what it last knew; a delivery may have arrived since.
		if (!offlineTillOn()) {
			throw new Error(validation.errorMessage);
		}
		warning = validation.errorMessage;
		entry.cz_stock_warning = warning;
	}
	if (offlineTillOn()) {
		// Whose sale this is, so it syncs with their key; and when it happened, so a sale
		// sent tomorrow is still dated today.
		const a = actor();
		entry.cz_user = (a && a.user) || frappe.session.user;
		entry.invoice.set_posting_time = 1;
		entry.invoice.posting_date = frappe.datetime.nowdate();
		entry.invoice.posting_time = frappe.datetime.now_time();
	}
	// Cake Zone, 14 Nov 2026: the sale's own id, so ERP records it once however many times
	// it is sent (Nkomo Till 1: two tabs synced the same queue and 26 sales went in twice).
	if (!entry.invoice.custom_offline_id) {
		entry.invoice.custom_offline_id = newOfflineSaleId();
	}

	const key = "offline_invoices";
	const entries = memory.offline_invoices;
	// Clone the entry before storing to strip Vue reactivity
	// and other non-serializable properties. IndexedDB only
	// supports structured cloneable data, so reactive proxies
	// cause a DataCloneError without this step.
	let cleanEntry;
	try {
		cleanEntry = JSON.parse(JSON.stringify(entry));
	} catch (e) {
		console.error("Failed to serialize offline invoice", e);
		throw e;
	}

	entries.push(cleanEntry);
	if (entries.length > MAX_QUEUE_ITEMS) {
		entries.splice(0, entries.length - MAX_QUEUE_ITEMS);
	}
	memory.offline_invoices = entries;
	persist(key, memory.offline_invoices);

	// Update local stock quantities
	if (entry.invoice && entry.invoice.items) {
		updateLocalStock(entry.invoice.items);
	}
	return { warning };
}

// Can the queue be sent? Not the same question as isOffline() once the offline till is on:
// a person signed in offline keeps selling "offline" after the line returns, while the
// queue goes out in the background with their key.
export function canReachServer() {
	if (memory.manual_offline) return false;
	if (typeof window === "undefined") return true;
	return window.navigator.onLine && window.serverOnline !== false;
}

export function isOffline() {
	// Use cached data when running offline
	if (typeof window === "undefined") {
		// Not in a browser (SSR/Node), assume online (or handle explicitly if needed)
		return memory.manual_offline || false;
	}

	// Cake Zone: signed in on the till's own sign-in screen, there is no server session to
	// sell on, so keep saving offline; the queue still syncs (canReachServer).
	if (offlineTillOn() && actor()) {
		return true;
	}

	const { protocol, hostname, navigator } = window;
	const online = navigator.onLine;

	const serverOnline = typeof window.serverOnline === "boolean" ? window.serverOnline : true;

	const isIpAddress = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname);
	const isLocalhost = hostname === "localhost" || hostname === "127.0.0.1";
	const isDnsName = !isIpAddress && !isLocalhost;

	if (memory.manual_offline) {
		return true;
	}

	if (protocol === "https:" && isDnsName) {
		return !online || !serverOnline;
	}

	return !online || !serverOnline;
}

export function getOfflineInvoices() {
	return memory.offline_invoices;
}

export function clearOfflineInvoices() {
	memory.offline_invoices = [];
	persist("offline_invoices", memory.offline_invoices);
}

export function deleteOfflineInvoice(index) {
	if (Array.isArray(memory.offline_invoices) && index >= 0 && index < memory.offline_invoices.length) {
		memory.offline_invoices.splice(index, 1);
		persist("offline_invoices", memory.offline_invoices);
	}
}

export function getPendingOfflineInvoiceCount() {
	return memory.offline_invoices.length;
}

export function saveOfflinePayment(entry) {
	const key = "offline_payments";
	const entries = memory.offline_payments;
	// Strip down POS Profile to essential fields to avoid
	// serialization errors from complex reactive objects
	if (entry?.args?.payload?.pos_profile) {
		const profile = entry.args.payload.pos_profile;
		entry.args.payload.pos_profile = {
			posa_use_pos_awesome_payments: profile.posa_use_pos_awesome_payments,
			posa_allow_make_new_payments: profile.posa_allow_make_new_payments,
                        posa_allow_reconcile_payments: profile.posa_allow_reconcile_payments,
                        posa_allow_mpesa_reconcile_payments: profile.posa_allow_mpesa_reconcile_payments,
                        posa_force_server_items: profile.posa_force_server_items,
                        cost_center: profile.cost_center,
                        posa_cash_mode_of_payment: profile.posa_cash_mode_of_payment,
                        name: profile.name,
                };
        }
        let cleanEntry;
	try {
		cleanEntry = JSON.parse(JSON.stringify(entry));
	} catch (e) {
		console.error("Failed to serialize offline payment", e);
		throw e;
	}
	entries.push(cleanEntry);
	if (entries.length > MAX_QUEUE_ITEMS) {
		entries.splice(0, entries.length - MAX_QUEUE_ITEMS);
	}
	memory.offline_payments = entries;
	persist(key, memory.offline_payments);
}

export function getOfflinePayments() {
	return memory.offline_payments;
}

export function clearOfflinePayments() {
	memory.offline_payments = [];
	persist("offline_payments", memory.offline_payments);
}

export function deleteOfflinePayment(index) {
	if (Array.isArray(memory.offline_payments) && index >= 0 && index < memory.offline_payments.length) {
		memory.offline_payments.splice(index, 1);
		persist("offline_payments", memory.offline_payments);
	}
}

export function getPendingOfflinePaymentCount() {
	return memory.offline_payments.length;
}

export function saveOfflineCustomer(entry) {
	const key = "offline_customers";
	const entries = memory.offline_customers;
	// Serialize to avoid storing reactive objects that IndexedDB
	// cannot clone.
	let cleanEntry;
	try {
		cleanEntry = JSON.parse(JSON.stringify(entry));
	} catch (e) {
		console.error("Failed to serialize offline customer", e);
		throw e;
	}
	entries.push(cleanEntry);
	if (entries.length > MAX_QUEUE_ITEMS) {
		entries.splice(0, entries.length - MAX_QUEUE_ITEMS);
	}
	memory.offline_customers = entries;
	persist(key, memory.offline_customers);
}

export function updateOfflineInvoicesCustomer(oldName, newName) {
	let updated = false;
	const invoices = memory.offline_invoices || [];
	invoices.forEach((inv) => {
		if (inv.invoice && inv.invoice.customer === oldName) {
			inv.invoice.customer = newName;
			if (inv.invoice.customer_name) {
				inv.invoice.customer_name = newName;
			}
			updated = true;
		}
	});
	if (updated) {
		memory.offline_invoices = invoices;
		persist("offline_invoices", memory.offline_invoices);
	}
}

export function getOfflineCustomers() {
	return memory.offline_customers;
}

export function clearOfflineCustomers() {
	memory.offline_customers = [];
	persist("offline_customers", memory.offline_customers);
}

// Add sync function to clear local cache when invoices are successfully synced
function newOfflineSaleId() {
	try {
		if (window.crypto && window.crypto.randomUUID) return "OS-" + window.crypto.randomUUID();
	} catch (e) {
		/* fall through */
	}
	return "OS-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) +
		Math.random().toString(36).slice(2, 12);
}

// Cake Zone, 5 Dec 2026 (owner: "build the solution for the offline stuck transactions").
// A sale can reach ERP while the till never hears the answer, so its copy stays in this PC's
// queue. Once anything touches ERP's copy (the shift close does, every evening) each resend
// is refused as out of date - every minute, for days, with "SALE NOT COMPLETED ... NOT
// recorded" on the screen, which is false (Sosha Till 2, 27 Nov-4 Dec; Sosha again 5 Dec).
// So when ERP refuses a queued sale, ask whether it already holds it: "submitted" or
// "cancelled" means drop the copy and say nothing; anything else, or no answer at all,
// carries on exactly as before. The server notes a real refusal once for head office.
const CZ_SALE_STATUS = "cakezone_erp.api.offline_till.sale_status";

async function czSaleOnErp(inv, person, reason) {
	const invoice = inv.invoice || {};
	const args = {
		name: invoice.name || "",
		offline_id: invoice.custom_offline_id || "",
		pos_profile: invoice.pos_profile || "",
		reason: reason || "",
		amount: invoice.paid_amount ?? invoice.grand_total ?? 0,
	};
	if (!args.name && !args.offline_id) return null;
	try {
		if (person) {
			const body = await keyCall(person, CZ_SALE_STATUS, args);
			return body?.message?.status || null;
		}
		// A plain fetch, not frappe.call: a refusal here must not put a second dialog up.
		const res = await fetch(`/api/method/${CZ_SALE_STATUS}`, {
			method: "POST",
			credentials: "same-origin",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				"X-Frappe-CSRF-Token": frappe.csrf_token,
			},
			body: JSON.stringify(args),
		});
		if (!res.ok) return null;
		const body = await res.json();
		return body?.message?.status || null;
	} catch (e) {
		return null;
	}
}

// Cake Zone, 14 Nov 2026: ONE sync per PC, not per tab. invoiceSyncInProgress below only
// stops a second sync in the same tab; every tab of the till shares the same saved queue,
// so two tabs each sent all of it. The browser's lock is shared by every tab of the site.
export async function syncOfflineInvoices() {
	if (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request) {
		const ran = await navigator.locks.request(
			"cz-offline-invoice-sync",
			{ ifAvailable: true },
			async (lock) => (lock ? { result: await syncOfflineInvoicesOnce() } : null),
		);
		if (ran) return ran.result;
		return { pending: getPendingOfflineInvoiceCount(), synced: 0, drafted: 0 };
	}
	return syncOfflineInvoicesOnce();
}

async function syncOfflineInvoicesOnce() {
	// Prevent concurrent syncs which can lead to duplicate submissions
	if (invoiceSyncInProgress) {
		return { pending: getPendingOfflineInvoiceCount(), synced: 0, drafted: 0 };
	}
	invoiceSyncInProgress = true;
	try {
		// Ensure any offline customers are synced first so that invoices
		// referencing them do not fail during submission
		await syncOfflineCustomers();

		// Cake Zone: shifts opened offline go first; their sales cannot arrive before them.
		let openings = null;
		if (offlineTillOn() && canReachServer()) {
			openings = await syncOfflineOpenings();
		}

		const invoices = getOfflineInvoices();
		if (!invoices.length) {
			// Cake Zone: a close counted offline can go once its shift's sales are all in.
			if (offlineTillOn() && canReachServer()) {
				await syncOfflineClosings();
			}
			await syncOfflineVoids();
			// No invoices to sync; clear last totals to avoid repeated messages
			const totals = { pending: 0, synced: 0, drafted: 0 };
			setLastSyncTotals(totals);
			return totals;
		}
		if (offlineTillOn() ? !canReachServer() : isOffline()) {
			// When offline just return the pending count without attempting a sync
			return { pending: invoices.length, synced: 0, drafted: 0 };
		}

		const failures = [];
		// Every sale the server would not accept, with the reason, so the till can
		// tell the cashier exactly which one and why instead of a bare count.
		const rejected = [];
		let synced = 0;
		let drafted = 0;
		let already = 0;

		for (const inv of invoices) {
			// Cake Zone: a sale on a shift opened offline waits until that shift is on the
			// server, then carries the real shift's name; and it goes with its seller's key.
			let person = null;
			if (offlineTillOn()) {
				const shift = inv.invoice && inv.invoice.posa_pos_opening_shift;
				if (shift && String(shift).startsWith("OFF-")) {
					const real = realShift(shift);
					if (!real) {
						failures.push(inv);
						continue;
					}
					inv.invoice.posa_pos_opening_shift = real;
				}
				person = personFor(inv.cz_user);
			}
			try {
				if (person) {
					await keyCall(person, "posawesome.posawesome.api.invoices.submit_invoice", {
						invoice: JSON.stringify(inv.invoice),
						data: JSON.stringify(inv.data),
					});
				} else {
					await frappe.call({
						method: "posawesome.posawesome.api.invoices.submit_invoice",
						args: {
							invoice: inv.invoice,
							data: inv.data,
						},
					});
				}
				synced++;
			} catch (error) {
				if (person && (!error.status || error.status === 401 || error.status === 403)) {
					// Not refused on its merits (no connection, or the key was not accepted):
					// keep it on the PC and send it again, never park it as a draft.
					console.error("Offline sale not sent; kept on the till", error);
					failures.push(inv);
					continue;
				}
				const reason = person ? error.message : describeSyncError(error);
				const onErp = await czSaleOnErp(inv, person, reason);
				if (onErp === "submitted" || onErp === "cancelled") {
					console.warn(
						`Queued sale ${inv.invoice?.name || inv.invoice?.custom_offline_id} is already ${onErp} on ERP; dropped from this till's queue`,
					);
					already += 1;
					continue;
				}
				console.error("Failed to submit invoice, saving as draft", error);
				let parkedAs = inv.invoice?.name || "";
				try {
					const res = person
						? await keyCall(person, "posawesome.posawesome.api.invoices.update_invoice", {
								data: JSON.stringify(inv.invoice),
							})
						: await frappe.call({
								method: "posawesome.posawesome.api.invoices.update_invoice",
								args: { data: inv.invoice },
							});
					parkedAs = res?.message?.name || parkedAs;
					drafted += 1;
				} catch (draftErr) {
					console.error("Failed to save invoice as draft", draftErr);
					failures.push(inv);
				}
				rejected.push({
					name: parkedAs,
					reason: reason,
					amount: inv.invoice?.paid_amount ?? inv.invoice?.grand_total ?? 0,
					currency: inv.invoice?.currency || "",
				});
			}
		}

		// Reset saved invoices and totals after successful sync
		if (synced > 0) {
			resetOfflineState();
		}

		const pendingLeft = failures.length;

		if (pendingLeft) {
			memory.offline_invoices = failures;
			persist("offline_invoices", memory.offline_invoices);
		} else {
			clearOfflineInvoices();
			if (synced > 0 && drafted === 0) {
				reduceCacheUsage();
			}
		}

		let closings = null;
		if (offlineTillOn() && canReachServer()) {
			closings = await syncOfflineClosings();
		}
		await syncOfflineVoids();
		const totals = { pending: pendingLeft, synced, drafted, rejected, openings, closings, already };
		if (pendingLeft || drafted) {
			// Persist totals only if there are invoices still pending or drafted
			setLastSyncTotals(totals);
		} else {
			// Clear totals so success message only shows once
			setLastSyncTotals({ pending: 0, synced: 0, drafted: 0 });
		}
		return totals;
	} finally {
		invoiceSyncInProgress = false;
	}
}

// ONE place that turns a sync result into what the cashier is told. Home.vue and
// Payments.vue both call this; duplicating it is how the stock check got lost.
export function reportSyncOutcome(result, eventBus) {
	if (!result) return;

	if (result.synced) {
		eventBus?.emit("show_message", {
			title: `${result.synced} offline sale${result.synced > 1 ? "s" : ""} synced`,
			color: "success",
		});
	}

	const rejected = Array.isArray(result.rejected) ? result.rejected : [];
	if (!rejected.length) return;

	// A modal per rejected sale. NOT a toast - money was taken for each of these
	// and the sale is not in the books; the cashier has to acknowledge it.
	for (const r of rejected) {
		const money = r.amount ? `${r.currency || ""} ${Number(r.amount).toFixed(2)}`.trim() : "";
		const lines = [
			`<b>SALE NOT COMPLETED${r.name ? " &mdash; " + frappe.utils.escape_html(r.name) : ""}</b>`,
			"",
			frappe.utils.escape_html(r.reason || "The server refused this sale."),
			"",
			money
				? `<b>${frappe.utils.escape_html(money)}</b> was taken at the till, but this sale is NOT recorded and the stock has NOT come off.`
				: "This sale is NOT recorded and the stock has NOT come off.",
			"",
			"Tell your supervisor before cashing up.",
		];
		frappe.msgprint({
			title: "Sale not completed",
			indicator: "red",
			message: lines.join("<br>"),
		});
	}

	eventBus?.emit("show_message", {
		title: `${rejected.length} sale${rejected.length > 1 ? "s" : ""} could not be completed`,
		color: "error",
	});
}

export async function syncOfflineCustomers() {
	const customers = getOfflineCustomers();
	if (!customers.length) {
		return { pending: 0, synced: 0 };
	}
	if (isOffline()) {
		return { pending: customers.length, synced: 0 };
	}

	const failures = [];
	let synced = 0;

	for (const cust of customers) {
		try {
			const result = await frappe.call({
				method: "posawesome.posawesome.api.customers.create_customer",
				args: cust.args,
			});
			synced++;
			if (
				result &&
				result.message &&
				result.message.name &&
				result.message.name !== cust.args.customer_name
			) {
				updateOfflineInvoicesCustomer(cust.args.customer_name, result.message.name);
			}
		} catch (error) {
			console.error("Failed to create customer", error);
			failures.push(cust);
		}
	}

	if (failures.length) {
		memory.offline_customers = failures;
		persist("offline_customers", memory.offline_customers);
	} else {
		clearOfflineCustomers();
	}

	return { pending: failures.length, synced };
}

export async function syncOfflinePayments() {
	await syncOfflineCustomers();

	const payments = getOfflinePayments();
	if (!payments.length) {
		return { pending: 0, synced: 0 };
	}
	if (isOffline()) {
		return { pending: payments.length, synced: 0 };
	}

	const failures = [];
	let synced = 0;

	for (const pay of payments) {
		try {
			await frappe.call({
				method: "posawesome.posawesome.api.payment_entry.process_pos_payment",
				args: pay.args,
			});
			synced++;
		} catch (error) {
			console.error("Failed to submit payment", error);
			failures.push(pay);
		}
	}

	if (failures.length) {
		memory.offline_payments = failures;
		persist("offline_payments", memory.offline_payments);
	} else {
		clearOfflinePayments();
	}

	return { pending: failures.length, synced };
}
