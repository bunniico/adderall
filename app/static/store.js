/* The Store tab.
 *
 * Rewards you buy with coins. Coins are paid out beside XP when a task
 * finishes (see economy.py), and buying a reward takes its price out of the
 * balance. Nothing bought is kept: the reward is taken as used the moment you
 * buy it.
 *
 * Like Habits, the payload is fetched only while the tab is up, and every
 * mutation answers with the whole of it, so the balance and the list can never
 * disagree with each other. */

"use strict";

const sto = { data: null, loaded: false, stale: true, loading: false,
              editing: null };

function onStore() {
  return !cal.mode && !!state.store;
}

async function loadStore() {
  if (sto.loading) return;
  sto.loading = true;
  try {
    sto.data = await api("/store");
    sto.loaded = true;
    sto.stale = false;
  } catch (e) {
    toast("Could not load the store: " + e.message, true);
  } finally {
    sto.loading = false;
  }
}

/* Off screen, a change is only noted. `force` tells a mutation apart from a
 * return; applyState marks the payload stale whenever XP was paid, because
 * that is the only thing that moves the balance. */
async function refreshStore(force = false) {
  if (!onStore()) { sto.stale = true; return; }
  if (force || !sto.loaded || sto.stale) await loadStore();
  renderStore();
}

function renderStore() {
  if (!sto.data) return;
  const { coins, items } = sto.data;
  $("sto-balance").textContent = `🪙 ${coins} coin${coins === 1 ? "" : "s"}`;
  $("sto-empty").hidden = items.length > 0;
  $("sto-list").replaceChildren(...items.map(storeRow));
}

function storeRow(item) {
  const row = habEl("li", "sto-item");
  const short = Math.max(0, item.price - sto.data.coins);

  const name = habEl("span", "sto-name", item.name);
  const price = habEl("span", "sto-price", `🪙 ${item.price}`);

  const buy = habEl("button", "accent", "Buy");
  buy.type = "button";
  buy.disabled = short > 0;
  buy.title = short > 0 ? `${short} more coin${short === 1 ? "" : "s"} to go` : "";
  buy.addEventListener("click", () => buyStoreItem(item));

  const edit = habEl("button", "ghost", "Edit");
  edit.type = "button";
  edit.addEventListener("click", () => openStoreEditor(item));

  const del = habEl("button", "bad", "Delete");
  del.type = "button";
  del.addEventListener("click", () => deleteStoreItem(item));

  row.append(name, price, buy, edit, del);
  return row;
}

/* ---------------- mutations ----------------
 * Each one answers with the whole payload, like Habits does. */

async function storeCall(path, options) {
  try {
    sto.data = await api(path, options);
    sto.loaded = true;
    sto.stale = false;
    renderStore();
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

async function buyStoreItem(item) {
  if (await storeCall(`/store/items/${item.id}/buy`, { method: "POST" }))
    toast(`Bought “${item.name}”.`);
}

async function deleteStoreItem(item) {
  if (!confirm(`Delete “${item.name}”?`)) return;
  await storeCall(`/store/items/${item.id}`, { method: "DELETE" });
}

/* ---------------- the editor ---------------- */

function openStoreEditor(item) {
  sto.editing = item ? item.id : null;
  $("st-heading").textContent = item ? "Edit reward" : "New reward";
  $("st-name").value = item ? item.name : "";
  $("st-price").value = item ? item.price : 10;
  $("modal-store").showModal();
  $("st-name").focus();
}

async function saveStoreItem() {
  const name = $("st-name").value.trim();
  if (!name) { toast("Give it a name first.", true); $("st-name").focus(); return; }
  const price = Math.round(Number($("st-price").value));
  if (!(price >= 1)) { toast("A reward costs at least 1 coin.", true); $("st-price").focus(); return; }
  const body = JSON.stringify({ name, price });
  const ok = sto.editing
    ? await storeCall(`/store/items/${sto.editing}`, { method: "PATCH", body })
    : await storeCall("/store/items", { method: "POST", body });
  if (ok) Motion.closeDialog($("modal-store"));
}

function wireStore() {
  $("sto-add").addEventListener("click", () => openStoreEditor(null));
  $("sto-empty-add").addEventListener("click", () => openStoreEditor(null));
  $("st-save").addEventListener("click", saveStoreItem);
}
