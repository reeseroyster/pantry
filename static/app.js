(() => {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  const DEFAULT_CATEGORIES = [
    "Groceries", "Dairy & Eggs", "Produce", "Meat & Frozen", "Pantry",
    "Drinks", "Snacks", "Toiletries", "Cleaning", "Paper Goods", "Medicine", "Other",
  ];
  const DEFAULT_LOCATIONS = [
    "Fridge", "Freezer", "Pantry", "Kitchen", "Bathroom", "Laundry", "Storage",
  ];

  const isTauriDesktop = Boolean(
    window.__TAURI_INTERNALS__ ||
    location.hostname === "tauri.localhost" ||
    location.protocol === "tauri:"
  );

  const isNative = Boolean(
    window.PANTRY_NATIVE ||
    isTauriDesktop ||
    location.hostname === "appassets.androidplatform.net" ||
    location.protocol === "pantry:" ||
    location.protocol === "capacitor:"
  );

  const canHostLocally = Boolean(
    isTauriDesktop ||
    (window.PantryNative && typeof window.PantryNative.startHostServer === "function")
  );

  async function startLocalHost() {
    if (isTauriDesktop) {
      const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
      if (!invoke) throw new Error("Desktop host API unavailable");
      const info = await invoke("start_host_server");
      for (let i = 0; i < 20; i++) {
        try {
          const r = await fetch(`${info.local_url}/api/health`);
          if (r.ok) break;
        } catch {}
        await new Promise((res) => setTimeout(res, 120));
      }
      return info;
    }
    if (window.PantryNative && typeof window.PantryNative.startHostServer === "function") {
      const info = JSON.parse(window.PantryNative.startHostServer());
      if (!info.ok) throw new Error("Could not start local host server");
      return info;
    }
    throw new Error("Local host API unavailable");
  }

  const state = {
    mode: isNative ? (localStorage.getItem("pantry_mode") || "") : "server", // "" | "server" | "host" | "local"
    serverUrl: isNative ? (localStorage.getItem("pantry_server_url") || "").replace(/\/+$/, "") : "",
    lanUrl: isNative ? (localStorage.getItem("pantry_lan_url") || "").replace(/\/+$/, "") : "",
    token: isNative ? (localStorage.getItem("pantry_token") || "") : "",
    user: null,
    householdName: "Pantry",
    categories: DEFAULT_CATEGORIES,
    locations: DEFAULT_LOCATIONS,
    items: [],
    activity: [],
    members: [],
    invites: [],
    tab: "inventory",
    invStatuses: new Set(),
    invCats: new Set(),
    invSort: "manual",
    search: "",
    scanMode: "cart",
    scanner: null,
    lastScanCode: "",
    lastScanAt: 0,
    receiptRows: [],
    sse: null,
    selectMode: false,
    selectedIds: new Set(),
    shopStatuses: new Set(),
    shopCats: new Set(),
    shopSort: "manual",
    shopSearch: "",
    shopSelectMode: false,
    shopSelectedIds: new Set(),
  };

  // ---------- Helpers ----------
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  let toastTimer = null;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  // ---------- Local On-Device Storage Engine ----------
  function loadLocalDb() {
    try {
      const raw = localStorage.getItem("pantry_local_db");
      if (raw) return JSON.parse(raw);
    } catch {}
    return { nextId: 1, items: [], activity: [] };
  }

  function saveLocalDb(db) {
    localStorage.setItem("pantry_local_db", JSON.stringify(db));
  }

  function enrichLocalItem(it) {
    const qty = Number(it.quantity) || 0;
    const minQ = Number(it.min_quantity) ?? 1;
    const manual = Boolean(it.manual_list);
    const runningLowFlag = Boolean(it.running_low);
    const customNeed = Number(it.need_qty) || 0;
    const shortage = Math.max(0, minQ - qty);
    const isOut = qty === 0 && (minQ > 0 || manual);
    const isRunningLow = qty > 0 && (runningLowFlag || shortage > 0);
    const onList = isOut || isRunningLow || manual;
    const defaultNeed = shortage > 0 ? shortage : (runningLowFlag || manual ? 1 : 0);
    return {
      ...it,
      quantity: qty,
      min_quantity: minQ,
      manual_list: manual,
      running_low: runningLowFlag,
      need_qty: customNeed,
      in_cart: Boolean(it.in_cart),
      cart_qty: Number(it.cart_qty) || 0,
      on_list: onList,
      is_out: isOut,
      low_stock: isRunningLow,
      needed: onList && customNeed > 0 ? customNeed : defaultNeed,
    };
  }

  function localApi(path, opts = {}) {
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body || {};
    const db = loadLocalDb();
    const now = new Date().toISOString();
    const log = (detail) => {
      db.activity.unshift({ id: Date.now(), username: "this-phone", action: "local", detail, created_at: now });
      db.activity = db.activity.slice(0, 50);
    };

    if (path === "/api/items" && method === "GET") {
      const sorted = [...db.items]
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name))
        .map(enrichLocalItem);
      return Promise.resolve({ items: sorted, activity: db.activity });
    }
    if (path === "/api/items/reorder" && method === "POST") {
      const ids = body.ids || [];
      ids.forEach((id, idx) => {
        const it = db.items.find((x) => x.id === id);
        if (it) it.sort_order = idx;
      });
      saveLocalDb(db);
      return Promise.resolve({ ok: true });
    }
    if (path === "/api/members" && method === "GET") {
      return Promise.resolve({
        members: [{ id: 1, username: "local", display_name: "This Device (Offline)", role: "admin" }],
        invites: [],
      });
    }
    if (path === "/api/items" && method === "POST") {
      const item = {
        id: db.nextId++,
        name: String(body.name || "").trim(),
        category: body.category || "Groceries",
        location: body.location || "Pantry",
        quantity: Number(body.quantity) || 0,
        min_quantity: body.min_quantity ?? 1,
        unit: body.unit || "",
        barcode: (body.barcode || "").trim(),
        manual_list: Boolean(body.manual_list),
        in_cart: false,
        cart_qty: 0,
        notes: body.notes || "",
        updated_by: "this-phone",
        updated_at: now,
        created_at: now,
      };
      db.items.push(item);
      log(`Added ${item.name} (qty ${item.quantity})`);
      saveLocalDb(db);
      return Promise.resolve({ item: enrichLocalItem(item) });
    }
    const mId = path.match(/^\/api\/items\/(\d+)(\/adjust|\/mark-out|\/toggle-low)?$/);
    if (mId) {
      const id = Number(mId[1]);
      const sub = mId[2] || "";
      const idx = db.items.findIndex((i) => i.id === id);
      if (idx === -1) return Promise.reject(new Error("Item not found"));
      const it = db.items[idx];
      if (method === "DELETE") {
        db.items.splice(idx, 1);
        log(`Deleted ${it.name}`);
        saveLocalDb(db);
        return Promise.resolve({ deleted: true });
      }
      if (sub === "/adjust") {
        const delta = Number(body.delta) || 0;
        it.quantity = Math.max(0, (Number(it.quantity) || 0) + delta);
        if (delta > 0) {
          it.running_low = false;
          if (it.quantity >= it.min_quantity) it.manual_list = false;
        }
        if (it.quantity === 0) it.running_low = false;
        it.updated_at = now;
        log(`${delta > 0 ? "Restocked" : "Used"} ${it.name} -> ${it.quantity}`);
        saveLocalDb(db);
        return Promise.resolve({ item: enrichLocalItem(it) });
      }
      if (sub === "/mark-out") {
        it.quantity = 0;
        it.running_low = false;
        it.min_quantity = Math.max(1, Number(it.min_quantity) || 1);
        it.updated_at = now;
        log(`Marked ${it.name} as out`);
        saveLocalDb(db);
        return Promise.resolve({ item: enrichLocalItem(it) });
      }
      if (sub === "/toggle-low") {
        it.running_low = !it.running_low;
        it.updated_at = now;
        log(`${it.running_low ? "Marked running low" : "Cleared running low"}: ${it.name}`);
        saveLocalDb(db);
        return Promise.resolve({ item: enrichLocalItem(it) });
      }
      if (method === "PATCH") {
        Object.assign(it, body, { updated_at: now });
        if (body.in_cart === true && body.cart_qty === undefined) {
          it.cart_qty = Math.max(1, (it.min_quantity || 1) - (it.quantity || 0));
        } else if (body.in_cart === false && body.cart_qty === undefined) {
          it.cart_qty = 0;
        }
        saveLocalDb(db);
        return Promise.resolve({ item: enrichLocalItem(it) });
      }
    }
    if (path === "/api/shopping/quick-add" && method === "POST") {
      const name = String(body.name || "").trim();
      let it = db.items.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (it) {
        it.manual_list = true;
        it.updated_at = now;
      } else {
        it = {
          id: db.nextId++,
          name,
          category: "Groceries",
          location: "Pantry",
          quantity: 0,
          min_quantity: 1,
          unit: "",
          barcode: "",
          manual_list: false,
          in_cart: false,
          cart_qty: 0,
          notes: "",
          updated_by: "this-phone",
          updated_at: now,
          created_at: now,
        };
        db.items.push(it);
      }
      log(`Added ${it.name} to shopping list`);
      saveLocalDb(db);
      return Promise.resolve({ item: enrichLocalItem(it) });
    }
    if (path === "/api/shopping/checkout" && method === "POST") {
      let count = 0;
      db.items.forEach((it) => {
        if (it.in_cart) {
          const add = Math.max(1, Number(it.cart_qty) || 1);
          it.quantity = (Number(it.quantity) || 0) + add;
          it.in_cart = false;
          it.cart_qty = 0;
          it.manual_list = false;
          it.updated_at = now;
          count++;
        }
      });
      if (count) log(`Restocked ${count} items from cart`);
      saveLocalDb(db);
      return Promise.resolve({ restocked_count: count });
    }
    if (path === "/api/barcode/scan" && method === "POST") {
      const code = String(body.barcode || "").trim();
      const mode = body.mode || "cart";
      const it = db.items.find((x) => x.barcode === code);
      if (!it) return Promise.resolve({ found: false, barcode: code });
      let msg = "";
      if (mode === "consume") {
        it.quantity = Math.max(0, (Number(it.quantity) || 0) - 1);
        msg = `Used 1 ${it.name} (${it.quantity} left)`;
      } else if (mode === "restock") {
        it.quantity = (Number(it.quantity) || 0) + 1;
        it.in_cart = false; it.cart_qty = 0; it.manual_list = false;
        msg = `Restocked +1 ${it.name} (${it.quantity} in stock)`;
      } else {
        it.cart_qty = it.in_cart ? (Number(it.cart_qty) || 0) + 1 : Math.max(1, (it.min_quantity || 1) - (it.quantity || 0));
        it.in_cart = true;
        msg = `Put ${it.name} in cart (x${it.cart_qty})`;
      }
      it.updated_at = now;
      log(msg);
      saveLocalDb(db);
      return Promise.resolve({ found: true, mode, message: msg, item: enrichLocalItem(it) });
    }
    if (path === "/api/receipt/parse") {
      return Promise.reject(new Error("Receipt OCR requires connecting to a Pantry server. You can add rows manually below."));
    }
    if (path === "/api/receipt/commit" && method === "POST") {
      const entries = body.entries || [];
      entries.forEach((e) => {
        const bc = String(e.barcode || "").trim();
        let it = e.matched_item_id ? db.items.find((x) => x.id === e.matched_item_id) : null;
        if (!it && bc) it = db.items.find((x) => x.barcode === bc);
        if (!it) it = db.items.find((x) => x.name.toLowerCase() === String(e.name).toLowerCase());
        if (it) {
          it.quantity += Number(e.quantity) || 1;
          if (!it.barcode && bc) it.barcode = bc;
          it.in_cart = false; it.cart_qty = 0; it.manual_list = false; it.running_low = false;
          it.updated_at = now;
        } else {
          db.items.push({
            id: db.nextId++,
            name: e.name,
            category: "Groceries",
            location: "Pantry",
            quantity: Number(e.quantity) || 1,
            min_quantity: 1,
            unit: "",
            barcode: bc,
            manual_list: false,
            running_low: false,
            in_cart: false,
            cart_qty: 0,
            notes: "",
            updated_by: "this-phone",
            updated_at: now,
            created_at: now,
          });
        }
      });
      log(`Added ${entries.length} items from receipt`);
      saveLocalDb(db);
      return Promise.resolve({ applied_count: entries.length });
    }
    return Promise.resolve({});
  }

  // ---------- Offline Cache, Status Dot & Sync Queue ----------
  let connStatus = "online"; // "online" | "off" | "syncing"
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let flushingQueue = false;
  let inFlightMutations = 0;
  let lastLocalMutAt = 0;
  let quietSyncTimer = null;

  function scheduleQuietSync() {
    if (quietSyncTimer) clearTimeout(quietSyncTimer);
    quietSyncTimer = setTimeout(() => {
      quietSyncTimer = null;
      if (!flushingQueue && inFlightMutations === 0 && connStatus === "online") {
        refreshItems().catch(() => {});
      }
    }, 650);
  }

  function activeStorageKey() {
    if (state.mode === "host") return "host:local";
    return `server:${(state.serverUrl || location.origin).replace(/\/+$/, "").toLowerCase()}`;
  }
  function loadCachedItems() {
    try { return JSON.parse(localStorage.getItem(`pantry_cache_${activeStorageKey()}`) || "[]"); }
    catch { return []; }
  }
  function saveCachedItems(items) {
    try { localStorage.setItem(`pantry_cache_${activeStorageKey()}`, JSON.stringify(items || [])); }
    catch {}
  }
  function loadOfflineQueue() {
    try { return JSON.parse(localStorage.getItem(`pantry_queue_${activeStorageKey()}`) || "[]"); }
    catch { return []; }
  }
  function saveOfflineQueue(q) {
    try { localStorage.setItem(`pantry_queue_${activeStorageKey()}`, JSON.stringify(q || [])); }
    catch {}
  }
  function loadBaseSnapshots() {
    try { return JSON.parse(localStorage.getItem(`pantry_base_${activeStorageKey()}`) || "{}"); }
    catch { return {}; }
  }
  function saveBaseSnapshots(map) {
    try { localStorage.setItem(`pantry_base_${activeStorageKey()}`, JSON.stringify(map || {})); }
    catch {}
  }

  function itemStateEquals(a, b) {
    if (!a || !b) return false;
    return (
      a.name === b.name &&
      a.category === b.category &&
      a.quantity === b.quantity &&
      a.min_quantity === b.min_quantity &&
      a.unit === b.unit &&
      (a.barcode || "") === (b.barcode || "") &&
      Boolean(a.manual_list) === Boolean(b.manual_list) &&
      Boolean(a.running_low) === Boolean(b.running_low) &&
      (a.need_qty || 0) === (b.need_qty || 0) &&
      Boolean(a.in_cart) === Boolean(b.in_cart) &&
      (a.cart_qty || 0) === (b.cart_qty || 0) &&
      (a.notes || "") === (b.notes || "")
    );
  }

  function setConnStatus(status) {
    connStatus = status;
    const dots = [$("#live-dot"), $("#side-live-dot")].filter(Boolean);
    dots.forEach((d) => {
      d.classList.remove("off", "syncing");
      if (status === "off") d.classList.add("off");
      else if (status === "syncing") d.classList.add("syncing");
    });
    const qLen = loadOfflineQueue().length;
    if (state.user) {
      const base = `${state.user.display_name || state.user.username} (${state.user.role})`;
      const suffix = status === "off"
        ? (qLen > 0 ? ` · offline (${qLen} queued)` : " · offline")
        : status === "syncing"
        ? " · syncing..."
        : "";
      if ($("#user-label")) $("#user-label").textContent = base + suffix;
      if ($("#side-user-label")) $("#side-user-label").textContent = base + suffix;
    }
    if (status === "off") { stopHeartbeat(); startReconnectLoop(); }
    else if (status === "online") { stopReconnectLoop(); startHeartbeat(); }
  }

  function startHeartbeat() {
    if (heartbeatTimer || state.mode === "local" || !state.user) return;
    const isRemoteHttps = (state.serverUrl || location.origin).startsWith("https://");
    const intervalMs = isRemoteHttps ? 8000 : 3000;
    heartbeatTimer = setInterval(async () => {
      if (state.mode === "local" || !state.user || connStatus !== "online") { stopHeartbeat(); return; }
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 1800);
        const r = await fetch(`${state.serverUrl || ""}/api/health`, { signal: ctrl.signal });
        clearTimeout(tid);
        if (!r.ok) setConnStatus("off");
      } catch {
        setConnStatus("off");
      }
    }, intervalMs);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function startReconnectLoop() {
    if (reconnectTimer || state.mode === "local" || !state.user) return;
    reconnectTimer = setInterval(async () => {
      if (state.mode === "local" || !state.user) { stopReconnectLoop(); return; }
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 1500);
        const r = await fetch(`${state.serverUrl || ""}/api/health`, { signal: ctrl.signal });
        clearTimeout(tid);
        if (r.ok) {
          stopReconnectLoop();
          if (!state.user) return;
          await flushOfflineQueue();
          if (state.user) connectSSE();
        }
      } catch {}
    }, 3000);
  }

  function stopReconnectLoop() {
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function recomputeItemFields(it) {
    const qty = Math.max(0, Number(it.quantity || 0));
    const minQ = Math.max(0, Number(it.min_quantity || 0));
    const manual = Boolean(it.manual_list);
    const rLow = Boolean(it.running_low);
    const customNeed = Math.max(0, Number(it.need_qty || 0));
    const shortage = Math.max(0, minQ - qty);
    const isOut = qty === 0 && (minQ > 0 || manual);
    const isRunningLow = qty > 0 && (rLow || shortage > 0);
    const onList = isOut || isRunningLow || manual;
    const defaultNeed = shortage > 0 ? shortage : (rLow || manual ? 1 : 0);
    const needed = onList && customNeed > 0 ? customNeed : defaultNeed;
    return { ...it, quantity: qty, min_quantity: minQ, manual_list: manual, running_low: rLow, need_qty: customNeed, on_list: onList, is_out: isOut, low_stock: isRunningLow, needed };
  }

  function applyLocalOptimistic(path, opts, enqueue) {
    const method = (opts.method || "GET").toUpperCase();
    const body = opts.body && !(opts.body instanceof FormData) ? opts.body : {};
    let queue = enqueue ? loadOfflineQueue() : null;
    const baseSnaps = enqueue ? loadBaseSnapshots() : null;
    let items = state.items.slice();
    let result = { ok: true, offline: enqueue };

    const compactItemOp = (id, updatedItem, summary) => {
      if (!enqueue) return;
      // Remove any previous queued op for this same item
      queue = queue.filter((op) => op.itemId !== id);
      const base = baseSnaps[String(id)];
      // If item returned to its original synced state, cancel it out completely!
      if (base && updatedItem && itemStateEquals(base, updatedItem)) {
        delete baseSnaps[String(id)];
        return;
      }
      if (id < 0 && !updatedItem) {
        // Deleted an offline-created item -> remove its POST create op completely!
        queue = queue.filter((op) => op.tempId !== id);
        return;
      }
      if (id < 0 && updatedItem) {
        // Update the offline-created item's POST payload in place
        const postOp = queue.find((op) => op.tempId === id);
        if (postOp) {
          postOp.body = {
            name: updatedItem.name, category: updatedItem.category, location: updatedItem.location,
            quantity: updatedItem.quantity, min_quantity: updatedItem.min_quantity, unit: updatedItem.unit,
            barcode: updatedItem.barcode, manual_list: updatedItem.manual_list, notes: updatedItem.notes,
          };
        }
        return;
      }
      const meta = {
        itemId: id,
        itemName: (updatedItem || base || {}).name || "Item",
        baseUpdatedAt: (base || {}).updated_at || "",
        byUser: state.user?.username || "you",
        summary,
      };
      if (!updatedItem) {
        queue.push({ path: `/api/items/${id}`, method: "DELETE", body: {}, ...meta });
      } else {
        // Store a single clean PATCH with the net final state of the item
        queue.push({
          path: `/api/items/${id}`,
          method: "PATCH",
          body: {
            name: updatedItem.name,
            category: updatedItem.category,
            quantity: updatedItem.quantity,
            min_quantity: updatedItem.min_quantity,
            unit: updatedItem.unit,
            barcode: updatedItem.barcode || "",
            manual_list: Boolean(updatedItem.manual_list),
            running_low: Boolean(updatedItem.running_low),
            need_qty: updatedItem.need_qty || 0,
            in_cart: Boolean(updatedItem.in_cart),
            cart_qty: updatedItem.cart_qty || 0,
            notes: updatedItem.notes || "",
          },
          ...meta,
        });
      }
    };

    if (path === "/api/items" && method === "POST") {
      const tempId = -Date.now();
      const created = recomputeItemFields({
        id: tempId,
        name: (body.name || "").trim(),
        category: body.category || "Groceries",
        location: body.location || "Pantry",
        quantity: body.quantity ?? 1,
        min_quantity: body.min_quantity ?? 1,
        unit: body.unit || "",
        barcode: body.barcode || "",
        manual_list: Boolean(body.manual_list),
        running_low: false,
        need_qty: 0,
        in_cart: false,
        cart_qty: 0,
        notes: body.notes || "",
        sort_order: items.length,
        updated_by: state.user?.username || "",
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });
      items.push(created);
      if (enqueue) queue.push({ path, method, body, tempId });
      result = { item: created, offline: enqueue };
    } else if (path === "/api/items/reorder" && method === "POST") {
      const ids = body.ids || [];
      const orderMap = new Map(ids.map((id, i) => [id, i]));
      items = items.map((it) => orderMap.has(it.id) ? { ...it, sort_order: orderMap.get(it.id) } : it);
      items.sort((a, b) => (a.sort_order - b.sort_order) || a.name.localeCompare(b.name));
      if (enqueue) {
        queue = queue.filter((op) => op.path !== "/api/items/reorder");
        queue.push({ path, method, body });
      }
    } else if (path === "/api/shopping/checkout" && method === "POST") {
      let restocked = 0;
      items = items.map((it) => {
        if (!it.in_cart) return it;
        restocked++;
        return recomputeItemFields({ ...it, quantity: it.quantity + Math.max(1, it.cart_qty || 1), manual_list: false, running_low: false, need_qty: 0, in_cart: false, cart_qty: 0 });
      });
      if (enqueue) queue.push({ path, method, body });
      result = { restocked_count: restocked, offline: enqueue };
    } else if (path === "/api/receipt/commit" && method === "POST") {
      const entries = body.entries || [];
      entries.forEach((e) => {
        const qty = Math.max(1, Number(e.quantity || 1));
        const idx = items.findIndex((it) => (e.matched_item_id && it.id === e.matched_item_id) || (e.barcode && it.barcode === e.barcode) || it.name.toLowerCase() === (e.name || "").trim().toLowerCase());
        if (idx >= 0) {
          items[idx] = recomputeItemFields({ ...items[idx], quantity: items[idx].quantity + qty, barcode: items[idx].barcode || e.barcode || "", manual_list: false, running_low: false, need_qty: 0, in_cart: false, cart_qty: 0 });
        } else {
          items.push(recomputeItemFields({ id: -Date.now() - Math.floor(Math.random() * 1000), name: (e.name || "Item").trim(), category: "Groceries", location: "Pantry", quantity: qty, min_quantity: 1, unit: "", barcode: e.barcode || "", manual_list: false, running_low: false, need_qty: 0, in_cart: false, cart_qty: 0, notes: "", sort_order: items.length }));
        }
      });
      if (enqueue) queue.push({ path, method, body });
      result = { applied_count: entries.length, offline: enqueue };
    } else {
      const m = path.match(/^\/api\/items\/(-?\d+)(?:\/([a-z-]+))?$/);
      if (m) {
        const id = Number(m[1]);
        const sub = m[2] || "";
        const idx = items.findIndex((x) => x.id === id);
        if (idx >= 0) {
          if (enqueue && id > 0 && !baseSnaps[String(id)]) {
            baseSnaps[String(id)] = { ...items[idx] };
          }
          let it = { ...items[idx] };
          if (method === "DELETE" && !sub) {
            items.splice(idx, 1);
            compactItemOp(id, null, "Deleted item");
            result = { deleted: true, offline: enqueue };
          } else if (method === "POST" && sub === "adjust") {
            const delta = Number(body.delta || 0);
            const nq = Math.max(0, it.quantity + delta);
            it.quantity = nq;
            if (delta > 0) { it.running_low = false; it.need_qty = 0; if (nq >= it.min_quantity) it.manual_list = false; }
            if (nq === 0) it.running_low = false;
            items[idx] = recomputeItemFields(it);
            compactItemOp(id, items[idx], `Set quantity to ${nq}`);
            result = { item: items[idx], offline: enqueue };
          } else if (method === "POST" && sub === "mark-out") {
            it.quantity = 0;
            it.min_quantity = Math.max(1, it.min_quantity);
            it.running_low = false;
            items[idx] = recomputeItemFields(it);
            compactItemOp(id, items[idx], "Marked Out of Stock (0)");
            result = { item: items[idx], offline: enqueue };
          } else if (method === "POST" && sub === "toggle-low") {
            it.running_low = !it.running_low;
            items[idx] = recomputeItemFields(it);
            compactItemOp(id, items[idx], it.running_low ? "Marked Running Low" : "Cleared Running Low");
            result = { item: items[idx], offline: enqueue };
          } else if (method === "PATCH" && !sub) {
            Object.assign(it, body);
            if ("in_cart" in body && !("cart_qty" in body)) {
              it.cart_qty = body.in_cart ? Math.max(1, it.needed || 1) : 0;
            }
            items[idx] = recomputeItemFields(it);
            const sum = "quantity" in body ? `Set quantity to ${body.quantity}` : "in_cart" in body ? (body.in_cart ? "Added to cart" : "Removed from cart") : "Updated item details";
            compactItemOp(id, items[idx], sum);
            result = { item: items[idx], offline: enqueue };
          }
        }
      }
    }

    state.items = items;
    saveCachedItems(items);
    if (enqueue) {
      saveOfflineQueue(queue);
      saveBaseSnapshots(baseSnaps);
      setConnStatus("off");
    }
    renderAll();
    return result;
  }

  function applyOfflineMutation(path, opts) {
    return applyLocalOptimistic(path, opts, true);
  }

  function promptSyncConflict(op, serverItem) {
    return new Promise((resolve) => {
      const modal = $("#conflict-modal");
      if (!modal) { resolve("mine"); return; }
      const otherUser = serverItem.updated_by || "another member";
      const myUser = state.user?.username || op.byUser || "you";
      $("#conflict-title").textContent = `Conflict: ${serverItem.name || op.itemName}`;
      $("#conflict-sub").textContent = `@${otherUser} also updated this item while you were offline. Which version should we keep?`;
      const serverState = serverItem.quantity === 0 ? "Out of stock (0)" : serverItem.low_stock ? `Running low (${serverItem.quantity})` : `In stock (${serverItem.quantity})`;
      $("#conflict-cards").innerHTML = `
        <div class="invite-box" style="flex-direction:column;align-items:flex-start;gap:4px">
          <div style="font-size:12px;color:var(--muted)">Server · updated by <strong style="color:var(--text)">@${esc(otherUser)}</strong></div>
          <div style="font-size:14px;color:var(--text);font-weight:600">${esc(serverState)}</div>
        </div>
        <div class="invite-box" style="flex-direction:column;align-items:flex-start;gap:4px;border-color:var(--accent)">
          <div style="font-size:12px;color:var(--muted)">Your offline edit · <strong style="color:var(--accent)">@${esc(myUser)}</strong></div>
          <div style="font-size:14px;color:var(--text);font-weight:600">${esc(op.summary || "Offline change")}</div>
        </div>
      `;
      $("#conflict-keep-server").textContent = `Keep @${otherUser}'s`;
      $("#conflict-keep-mine").textContent = `Keep Mine`;
      modal.classList.remove("hidden");
      const done = (choice) => {
        modal.classList.add("hidden");
        resolve(choice);
      };
      $("#conflict-keep-server").onclick = () => done("server");
      $("#conflict-keep-mine").onclick = () => done("mine");
    });
  }

  async function flushOfflineQueue() {
    if (flushingQueue || state.mode === "local" || !state.user) return;
    const queue = loadOfflineQueue();
    if (!queue.length) {
      setConnStatus("online");
      try { await refreshItems(); } catch {}
      return;
    }
    flushingQueue = true;
    setConnStatus("syncing");
    const idMap = new Map();
    const remaining = [];
    let synced = 0;
    try {
      // Fetch latest server items first so we can detect if another user modified an item while offline
      const serverMap = new Map();
      try {
        const headers = {};
        if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
        const r = await fetch((state.serverUrl || "") + "/api/items", {
          credentials: state.serverUrl ? "omit" : "same-origin",
          headers,
        });
        if (r.status === 401) {
          clearLocalAuthSession({ wipeCache: true });
          showAuth("login");
          showAuthError("Your session ended or access was revoked.");
          return;
        }
        if (r.ok) {
          const d = await r.json();
          (d.items || []).forEach((it) => serverMap.set(it.id, it));
        }
      } catch {}

      const skippedIds = new Set();
      for (let i = 0; i < queue.length; i++) {
        const op = queue[i];
        let reqPath = op.path;
        let reqBody = op.body;
        // Remap any negative tempId created while offline
        const m = reqPath.match(/^\/api\/items\/(-\d+)(.*)$/);
        if (m && idMap.has(Number(m[1]))) {
          reqPath = `/api/items/${idMap.get(Number(m[1]))}${m[2]}`;
        }
        if (reqPath === "/api/items/reorder" && reqBody && Array.isArray(reqBody.ids)) {
          reqBody = { ids: reqBody.ids.map((x) => idMap.get(x) ?? x).filter((x) => x > 0) };
        }

        // Check for conflict with another user
        if (op.itemId && op.itemId > 0) {
          if (skippedIds.has(op.itemId)) continue;
          const srv = serverMap.get(op.itemId);
          if (srv && op.baseUpdatedAt && srv.updated_at && srv.updated_at !== op.baseUpdatedAt && srv.updated_by && srv.updated_by !== (state.user?.username || "")) {
            const choice = await promptSyncConflict(op, srv);
            if (choice === "server") {
              skippedIds.add(op.itemId);
              continue;
            }
            // User chose "mine": update serverMap baseline so subsequent edits by this user on the same item don't re-prompt
            srv.updated_at = op.baseUpdatedAt;
          }
        }

        try {
          const headers = { "Content-Type": "application/json" };
          if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
          const res = await fetch((state.serverUrl || "") + reqPath, {
            method: op.method,
            credentials: state.serverUrl ? "omit" : "same-origin",
            headers,
            body: reqBody && op.method !== "GET" ? JSON.stringify(reqBody) : undefined,
          });
          if (res.ok) {
            const data = await res.json().catch(() => ({}));
            if (op.tempId && data.item && data.item.id) {
              idMap.set(op.tempId, data.item.id);
            }
            synced++;
          } else if (res.status === 401) {
            clearLocalAuthSession({ wipeCache: true });
            showAuth("login");
            showAuthError("Your session ended or access was revoked.");
            return;
          } else if (res.status >= 500) {
            remaining.push(...queue.slice(i));
            break;
          }
          // 4xx (e.g. item already deleted on server) -> drop safely
        } catch {
          remaining.push(...queue.slice(i));
          break;
        }
      }
      saveOfflineQueue(remaining);
      if (remaining.length === 0) {
        saveBaseSnapshots({});
        setConnStatus("online");
        await refreshItems();
        if (synced > 0) toast(`Synced ${synced} offline ${synced === 1 ? "change" : "changes"}`);
      } else {
        setConnStatus("off");
      }
    } finally {
      flushingQueue = false;
    }
  }

  async function api(path, opts = {}) {
    if (state.mode === "local") {
      return localApi(path, opts);
    }
    const method = (opts.method || "GET").toUpperCase();
    const isOfflineSafeMut = method !== "GET" && (path.startsWith("/api/items") || path.startsWith("/api/shopping") || path.startsWith("/api/receipt"));

    // Instant 0ms offline path when we already know the host is disconnected
    if (connStatus === "off") {
      if (method === "GET" && path === "/api/items") {
        return { items: loadCachedItems(), activity: state.activity || [], offline: true };
      }
      if (method === "GET" && path === "/api/members") {
        return { members: state.members || [], invites: state.invites || [], offline: true };
      }
      if (isOfflineSafeMut) {
        return applyOfflineMutation(path, opts);
      }
    }

    const headers = opts.body instanceof FormData ? {} : { "Content-Type": "application/json" };
    if (state.token) {
      headers["Authorization"] = `Bearer ${state.token}`;
    }
    const url = (state.serverUrl || "") + path;
    // True 0ms optimistic UI for item/shopping mutations: update UI immediately while network runs
    if (isOfflineSafeMut && path !== "/api/items" && path !== "/api/receipt/commit") {
      const mId = path.match(/^\/api\/items\/(-?\d+)/);
      const touchedId = mId ? Number(mId[1]) : null;
      const preSnap = touchedId ? state.items.find((x) => x.id === touchedId) : null;
      const preSnapCopy = preSnap ? { ...preSnap } : null;
      const optRes = applyLocalOptimistic(path, opts, false);
      inFlightMutations++;
      lastLocalMutAt = Date.now();
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 1200);
      fetch(url, {
        credentials: state.serverUrl ? "omit" : "same-origin",
        headers,
        signal: ctrl.signal,
        ...opts,
        body: opts.body && !(opts.body instanceof FormData) ? JSON.stringify(opts.body) : opts.body,
      })
        .then((r) => { clearTimeout(tid); if (!r.ok) throw new Error(`HTTP ${r.status}`); })
        .catch(() => {
          clearTimeout(tid);
          // Network failed: record original preSnapCopy as baseline if not yet stored, then compact current item state
          if (touchedId && touchedId > 0 && preSnapCopy) {
            const snaps = loadBaseSnapshots();
            if (!snaps[String(touchedId)]) {
              snaps[String(touchedId)] = preSnapCopy;
              saveBaseSnapshots(snaps);
            }
            const curItem = state.items.find((x) => x.id === touchedId) || null;
            let q = loadOfflineQueue().filter((op) => op.itemId !== touchedId);
            const base = loadBaseSnapshots()[String(touchedId)];
            if (base && curItem && itemStateEquals(base, curItem)) {
              const s2 = loadBaseSnapshots();
              delete s2[String(touchedId)];
              saveBaseSnapshots(s2);
            } else if (!curItem) {
              q.push({ path: `/api/items/${touchedId}`, method: "DELETE", body: {}, itemId: touchedId, itemName: (base || {}).name || "Item", baseUpdatedAt: (base || {}).updated_at || "", byUser: state.user?.username || "you", summary: "Deleted item" });
            } else {
              q.push({
                path: `/api/items/${touchedId}`,
                method: "PATCH",
                body: {
                  name: curItem.name, category: curItem.category, quantity: curItem.quantity,
                  min_quantity: curItem.min_quantity, unit: curItem.unit, barcode: curItem.barcode || "",
                  manual_list: Boolean(curItem.manual_list), running_low: Boolean(curItem.running_low),
                  need_qty: curItem.need_qty || 0, in_cart: Boolean(curItem.in_cart),
                  cart_qty: curItem.cart_qty || 0, notes: curItem.notes || "",
                },
                itemId: touchedId, itemName: curItem.name, baseUpdatedAt: (base || {}).updated_at || "",
                byUser: state.user?.username || "you", summary: `Updated (${curItem.quantity} in stock)`,
              });
            }
            saveOfflineQueue(q);
            setConnStatus("off");
          } else {
            const q = loadOfflineQueue();
            q.push({ path, method, body: opts.body || {} });
            saveOfflineQueue(q);
            setConnStatus("off");
          }
        })
        .finally(() => {
          inFlightMutations = Math.max(0, inFlightMutations - 1);
          if (inFlightMutations === 0 && connStatus === "online") scheduleQuietSync();
        });
      return optRes;
    }

    let res;
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), isOfflineSafeMut ? 1200 : 5000);
    try {
      res = await fetch(url, {
        credentials: state.serverUrl ? "omit" : "same-origin",
        headers,
        signal: ctrl.signal,
        ...opts,
        body:
          opts.body && !(opts.body instanceof FormData)
            ? JSON.stringify(opts.body)
            : opts.body,
      });
      clearTimeout(tid);
    } catch (netErr) {
      clearTimeout(tid);
      // Network unreachable: serve cached items on GET, or queue mutation optimistically
      if (method === "GET" && path === "/api/items") {
        setConnStatus("off");
        return { items: loadCachedItems(), activity: state.activity || [], offline: true };
      }
      if (method === "GET" && path === "/api/members") {
        setConnStatus("off");
        return { members: state.members || [], invites: state.invites || [], offline: true };
      }
      if (isOfflineSafeMut) {
        return applyOfflineMutation(path, opts);
      }
      setConnStatus("off");
      throw netErr;
    }
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { detail: text }; }
    if (res.status === 401 && state.user && !path.startsWith("/api/auth/")) {
      // Session revoked or user removed by admin: immediately lock out and clear local session
      clearLocalAuthSession({ wipeCache: true });
      showAuth("login");
      showAuthError("Your session ended or access was revoked.");
      throw new Error(data.detail || "Session expired");
    }
    if (!res.ok) {
      throw new Error(data.detail || `Request failed (${res.status})`);
    }
    return data;
  }

  function showAuthError(msg) {
    const el = $("#auth-error");
    if (!msg) { el.classList.add("hidden"); return; }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  // ---------- Saved Households (Multi-Family Quick Switch) ----------
  function loadProfiles() {
    try { return JSON.parse(localStorage.getItem("pantry_profiles") || "[]"); }
    catch { return []; }
  }
  function saveProfiles(list) {
    localStorage.setItem("pantry_profiles", JSON.stringify(list));
  }
  function profileKey(mode, url) {
    return `${mode}:${(url || "").replace(/\/+$/, "").toLowerCase()}`;
  }
  function clearCurrentProfileSession() {
    if (!isNative || !state.mode) return;
    const key = profileKey(state.mode, state.mode === "host" ? "local-host" : state.serverUrl);
    const list = loadProfiles();
    let changed = false;
    const updated = list.map((p) => {
      if (p.key !== key) return p;
      if (p.token || p.username) {
        changed = true;
        return { ...p, token: "", username: "", role: "" };
      }
      return p;
    });
    if (changed) {
      saveProfiles(updated);
      renderSavedHouseholds();
    }
  }
  function clearLocalAuthSession({ wipeCache = false } = {}) {
    if (state.sse) { state.sse.close(); state.sse = null; }
    stopHeartbeat();
    stopReconnectLoop();
    state.user = null;
    state.token = "";
    localStorage.removeItem("pantry_token");
    clearCurrentProfileSession();
    if (wipeCache) {
      saveCachedItems([]);
      saveOfflineQueue([]);
      saveBaseSnapshots({});
    }
  }
  function rememberCurrentProfile() {
    if (!isNative || !state.mode || !state.user) return;
    if (state.mode !== "local" && (!state.token || !state.user.id)) return;
    const key = profileKey(state.mode, state.mode === "host" ? "local-host" : state.serverUrl);
    const list = loadProfiles();
    const entry = {
      key,
      name: state.householdName || "Household",
      mode: state.mode,
      serverUrl: state.serverUrl || "",
      lanUrl: state.lanUrl || "",
      token: state.token || "",
      username: state.user.username || "",
      role: state.user.role || "member",
    };
    const idx = list.findIndex((p) => p.key === key);
    if (idx >= 0) list[idx] = entry;
    else list.unshift(entry);
    saveProfiles(list);
  }
  async function switchToProfile(key) {
    const p = loadProfiles().find((x) => x.key === key);
    if (!p) return;
    if (state.sse) { state.sse.close(); state.sse = null; }
    stopHeartbeat();
    stopReconnectLoop();
    state.user = null;
    state.mode = p.mode;
    state.serverUrl = p.serverUrl || "";
    state.lanUrl = p.lanUrl || "";
    state.token = p.token || "";
    localStorage.setItem("pantry_mode", state.mode);
    if (state.serverUrl) localStorage.setItem("pantry_server_url", state.serverUrl);
    else localStorage.removeItem("pantry_server_url");
    if (state.lanUrl) localStorage.setItem("pantry_lan_url", state.lanUrl);
    else localStorage.removeItem("pantry_lan_url");
    if (state.token) localStorage.setItem("pantry_token", state.token);
    else localStorage.removeItem("pantry_token");
    await boot();
    toast(`Switched to ${p.name}`);
  }
  function removeProfile(key) {
    const list = loadProfiles().filter((x) => x.key !== key);
    saveProfiles(list);
    renderSavedHouseholds();
    toast("Removed saved household");
  }
  function renderSavedHouseholds() {
    if (!isNative) return;
    const list = loadProfiles();
    const activeKey = profileKey(state.mode, state.mode === "host" ? "local-host" : state.serverUrl);

    const buildRows = (includeActive) =>
      list
        .map((p) => {
          const isActive = p.key === activeKey && !$("#app-view").classList.contains("hidden");
          const canTap = !isActive || includeActive;
          const baseSub = p.mode === "host"
            ? `Hosted on this device${p.lanUrl ? " · " + p.lanUrl : ""}`
            : p.mode === "local"
            ? "Offline local storage"
            : p.serverUrl;
          const acctTag = p.mode === "local"
            ? ""
            : (p.token && p.username ? ` · @${p.username}` : " · signed out");
          const sub = `${baseSub}${acctTag}`;
          return `
            <div class="invite-box" ${canTap ? `data-switch-profile="${esc(p.key)}"` : ""} style="margin-bottom:8px;align-items:center;gap:8px;cursor:${canTap ? "pointer" : "default"};${isActive ? "border-color:var(--accent);background:#122724;" : ""}">
              <div style="flex:1;min-width:0;overflow:hidden">
                <div style="font-weight:600;color:var(--text);font-size:14px">${esc(p.name)}${isActive ? ' <span class="badge">Active</span>' : ""}</div>
                <div style="font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(sub)}</div>
              </div>
              <button type="button" class="small danger" data-remove-profile="${esc(p.key)}" title="Remove saved household">✕</button>
            </div>
          `;
        })
        .join("");

    const famWrap = $("#saved-households-wrap");
    const famList = $("#saved-households-list");
    if (famWrap && famList) {
      famWrap.classList.toggle("hidden", list.length === 0);
      famList.innerHTML = buildRows(false);
    }
    const connWrap = $("#connect-saved-wrap");
    const connList = $("#connect-saved-list");
    if (connWrap && connList) {
      connWrap.classList.toggle("hidden", list.length === 0);
      connList.innerHTML = buildRows(true);
    }

    document.querySelectorAll("[data-switch-profile]").forEach((row) => {
      row.onclick = (e) => {
        if (e.target.closest("[data-remove-profile]")) return;
        switchToProfile(row.dataset.switchProfile);
      };
    });
    document.querySelectorAll("[data-remove-profile]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        removeProfile(btn.dataset.removeProfile);
      };
    });
  }

  // ---------- Boot & Auth ----------
  async function boot() {
    if (!isNative && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
    populateSelects();

    if (isNative) {
      $("#change-server-btn").classList.remove("hidden");
      if (canHostLocally) {
        $("#host-computer-wrap").classList.remove("hidden");
        $("#host-computer-btn").textContent = isTauriDesktop ? "Host on This Computer" : "Host on This Phone";
        $("#connect-server-btn").classList.remove("primary");
        $("#offline-divider").classList.add("hidden");
        $("#use-local-btn").classList.add("hidden");
      }
      if (!state.mode) {
        showAuth("connect");
        return;
      }
      if (state.mode === "host" && canHostLocally) {
        try {
          const info = await startLocalHost();
          state.serverUrl = info.local_url;
          state.lanUrl = info.lan_url;
          localStorage.setItem("pantry_server_url", info.local_url);
          localStorage.setItem("pantry_lan_url", info.lan_url);
        } catch (err) {
          showAuth("connect");
          showAuthError(`Could not start local server: ${err.message || err}`);
          return;
        }
      }
      if (state.mode === "local") {
        state.householdName = "Local Pantry";
        state.user = { id: 1, username: "local", display_name: "Offline Mode", role: "member" };
        enterApp();
        return;
      }
      if (!state.serverUrl) {
        showAuth("connect");
        return;
      }
    }

    let st;
    try {
      st = await api("/api/auth/status");
    } catch (err) {
      const saved = loadProfiles().find((p) => p.key === profileKey(state.mode, state.mode === "host" ? "local-host" : state.serverUrl));
      if (isNative && state.token && saved && saved.token && saved.token === state.token) {
        state.householdName = saved.name || "Pantry";
        state.categories = DEFAULT_CATEGORIES;
        state.locations = DEFAULT_LOCATIONS;
        populateSelects();
        state.user = { id: 0, username: saved.username || "offline", display_name: saved.username || "Offline", role: saved.role || "member" };
        await enterApp();
        setConnStatus("off");
        toast("Host offline — changes will sync when reconnected");
        return;
      }
      if (isNative) {
        showAuth("connect");
        showAuthError(`Could not reach server: ${err.message}`);
        return;
      }
      throw err;
    }

    state.householdName = st.household_name || "Pantry";
    state.categories = st.categories || DEFAULT_CATEGORIES;
    state.locations = st.locations || DEFAULT_LOCATIONS;
    populateSelects();

    const params = new URLSearchParams(location.search);
    const inviteCode = params.get("invite");

    if (!st.initialized) {
      clearLocalAuthSession();
      showAuth("setup");
      return;
    }
    if (!st.user) {
      clearLocalAuthSession();
      if (inviteCode) {
        $("#join-code").value = inviteCode;
        showAuth("join");
      } else {
        showAuth("login");
      }
      return;
    }

    state.user = st.user;
    await enterApp();
    if (loadOfflineQueue().length > 0) flushOfflineQueue();
  }

  function showAuth(mode) {
    $("#app-view").classList.add("hidden");
    $("#auth-view").classList.remove("hidden");
    $("#connect-form").classList.toggle("hidden", mode !== "connect");
    $("#setup-form").classList.toggle("hidden", mode !== "setup");
    $("#login-form").classList.toggle("hidden", mode !== "login");
    $("#join-form").classList.toggle("hidden", mode !== "join");
    showAuthError("");

    if (mode === "connect") {
      $("#server-url").value = state.mode === "host" ? "" : (state.serverUrl || "");
      $("#auth-title").textContent = "Pantry";
      $("#auth-sub").textContent = canHostLocally
        ? "Host a household server on this device, or connect to an existing one."
        : "Connect to a self-hosted server or store data locally on this device.";
      renderSavedHouseholds();
    } else if (mode === "setup") {
      $("#auth-title").textContent = "Create Your Household";
      $("#auth-sub").textContent = "Set up an admin account to get started.";
    } else if (mode === "join") {
      $("#auth-title").textContent = `Join ${state.householdName}`;
      $("#auth-sub").textContent = "Enter your invite code to join this household.";
    } else {
      $("#auth-title").textContent = state.householdName;
      $("#auth-sub").textContent = "Sign in to your household.";
    }
  }

  async function enterApp() {
    $("#auth-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    $("#hh-name").textContent = state.householdName;
    const uTxt = state.mode === "local" ? "On-device (offline)" : `${state.user.display_name} (${state.user.role})`;
    $("#user-label").textContent = uTxt;
    if ($("#side-hh-name")) $("#side-hh-name").textContent = state.householdName;
    if ($("#side-user-label")) $("#side-user-label").textContent = uTxt;
    $("#admin-panel").classList.toggle("hidden", state.mode === "local" || state.user.role !== "admin");
    if ($("#danger-panel")) {
      $("#danger-panel").classList.toggle("hidden", state.mode === "local" || state.user.role !== "admin");
    }
    $("#connection-panel").classList.toggle("hidden", !isNative);
    $("#logout-btn").classList.toggle("hidden", state.mode === "local");
    if (isNative) {
      const isHost = state.mode === "host";
      $("#connection-desc").textContent =
        state.mode === "local"
          ? "Running locally on this device."
          : isHost
          ? "Hosting Pantry server on this device. Connect other devices on your Wi-Fi using the URL below:"
          : `Connected to ${state.serverUrl}`;
      const lanBox = $("#host-lan-box");
      if (lanBox) {
        lanBox.classList.toggle("hidden", !isHost || !state.lanUrl);
        if (isHost && state.lanUrl) {
          $("#host-lan-url").textContent = state.lanUrl;
        }
      }
      rememberCurrentProfile();
      renderSavedHouseholds();
    }
    await Promise.all([refreshItems(), refreshMembers()]);
    if (state.mode !== "local") connectSSE();
    setTab(state.tab);
  }

  function connectSSE() {
    if (state.sse) state.sse.close();
    const base = state.serverUrl || "";
    const qs = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
    const es = new EventSource(`${base}/api/events${qs}`);
    state.sse = es;
    es.onopen = () => {
      if (loadOfflineQueue().length > 0) {
        flushOfflineQueue();
      } else {
        setConnStatus("online");
      }
    };
    es.onerror = () => {
      setConnStatus("off");
    };
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.event === "items_updated" && !flushingQueue) {
          if (inFlightMutations > 0 || Date.now() - lastLocalMutAt < 650) {
            scheduleQuietSync();
          } else {
            refreshItems();
          }
        }
        if (msg.event === "member_updated") refreshMembers();
      } catch {}
    };
  }

  window.addEventListener("online", () => {
    if (state.mode !== "local" && state.user) flushOfflineQueue();
  });

  async function refreshItems() {
    const data = await api("/api/items");
    state.items = data.items || [];
    state.activity = data.activity || [];
    if (!data.offline) saveCachedItems(state.items);
    renderAll();
  }

  async function refreshMembers() {
    const data = await api("/api/members");
    state.members = data.members || [];
    state.invites = data.invites || [];
    renderFamily();
  }

  // ---------- Navigation ----------
  function setTab(tab) {
    if (window.getSelection) window.getSelection().removeAllRanges();
    if (state.tab === "scan" && tab !== "scan") stopCamera();
    state.tab = tab;
    ["inventory", "shopping", "scan", "family"].forEach((t) => {
      $(`#tab-${t}`).classList.toggle("hidden", t !== tab);
    });
    $$("[data-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tab);
    });
    if (tab === "family") refreshMembers();
  }

  // ---------- Rendering ----------
  function renderAll() {
    renderBadges();
    renderChips();
    renderInventory();
    renderShopping();
    renderActivity();
  }

  function renderBadges() {
    const count = state.items.filter((i) => i.on_list && !i.in_cart).length;
    [$("#desk-shop-badge"), $("#mob-shop-badge"), $("#side-shop-badge")].filter(Boolean).forEach((b) => {
      b.textContent = count;
      b.classList.toggle("empty", count === 0);
    });
    const aside = $("#aside-shop-list");
    if (aside) {
      const needItems = [
        ...state.items.filter((i) => i.on_list && !i.in_cart && i.quantity === 0),
        ...state.items.filter((i) => i.on_list && !i.in_cart && i.quantity > 0),
      ];
      if (!needItems.length) {
        aside.innerHTML = `<div style="font-size:13px;color:var(--muted);padding:12px 4px;text-align:center">Everything is stocked!</div>`;
      } else {
        aside.innerHTML = needItems
          .map(
            (i) => `<div class="aside-row ${i.quantity === 0 ? "out" : "low"}">
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(i.name)}</span>
              <span class="pill ${i.quantity === 0 ? "out" : "low"}">${i.quantity === 0 ? `Need ${i.needed}` : "Low"}</span>
            </div>`
          )
          .join("");
      }
    }
  }

  function sortItems(list, sortKey) {
    const arr = list.slice();
    if (sortKey === "name") arr.sort((a, b) => a.name.localeCompare(b.name));
    else if (sortKey === "qty-asc") arr.sort((a, b) => (a.quantity - b.quantity) || a.name.localeCompare(b.name));
    else if (sortKey === "qty-desc") arr.sort((a, b) => (b.quantity - a.quantity) || a.name.localeCompare(b.name));
    else if (sortKey === "need-desc") arr.sort((a, b) => (b.needed - a.needed) || a.name.localeCompare(b.name));
    else if (sortKey === "category") arr.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
    return arr;
  }

  const INV_SORT_OPTS = [
    { id: "manual", label: "Manual" },
    { id: "name", label: "Name A–Z" },
    { id: "qty-asc", label: "Qty Low → High" },
    { id: "qty-desc", label: "Qty High → Low" },
    { id: "category", label: "Category" },
  ];
  const SHOP_SORT_OPTS = [
    { id: "manual", label: "Manual" },
    { id: "name", label: "Name A–Z" },
    { id: "need-desc", label: "Needed High → Low" },
    { id: "category", label: "Category" },
  ];

  function renderSortPopover(kind) {
    const isShop = kind === "shop";
    const opts = isShop ? SHOP_SORT_OPTS : INV_SORT_OPTS;
    const cur = isShop ? state.shopSort : state.invSort;
    const btn = $(isShop ? "#shop-sort-btn" : "#inv-sort-btn");
    const pop = $(isShop ? "#shop-sort-pop" : "#inv-sort-pop");
    if (!btn || !pop) return;

    const activeOpt = opts.find((o) => o.id === cur) || opts[0];
    btn.textContent = cur === "manual" ? "Sort" : `Sort: ${activeOpt.label}`;
    btn.classList.toggle("active", cur !== "manual");

    pop.innerHTML = `
      <div>
        <div class="filter-pop-group-label">Sort By</div>
        <div class="filter-pop-chips">
          ${opts.map((o) => `<button type="button" class="chip ${cur === o.id ? "active" : ""}" data-s-kind="${kind}" data-s-val="${o.id}">${esc(o.label)}</button>`).join("")}
        </div>
      </div>
    `;
  }

  function renderFilterPopover(kind) {
    const isShop = kind === "shop";
    const statuses = isShop ? state.shopStatuses : state.invStatuses;
    const cats = isShop ? state.shopCats : state.invCats;
    const btn = $(isShop ? "#shop-filter-btn" : "#inv-filter-btn");
    const clearBtn = $(isShop ? "#shop-clear-btn" : "#inv-clear-btn");
    const pop = $(isShop ? "#shop-filter-pop" : "#inv-filter-pop");
    if (!btn || !pop) return;

    const activeCount = statuses.size + cats.size;
    btn.textContent = activeCount > 0 ? `Filter (${activeCount})` : "Filter";
    btn.classList.toggle("active", activeCount > 0);
    if (clearBtn) clearBtn.classList.toggle("hidden", activeCount === 0);

    const pool = isShop ? state.items.filter((i) => i.on_list && !i.in_cart) : state.items;
    const usedCats = Array.from(new Set(pool.map((i) => i.category))).sort();

    pop.innerHTML = `
      <div>
        <div class="filter-pop-group-label">Status</div>
        <div class="filter-pop-chips">
          ${!isShop ? `<button type="button" class="chip ${statuses.has("in-stock") ? "active" : ""}" data-f-kind="${kind}" data-f-status="in-stock">In Stock</button>` : ""}
          <button type="button" class="chip ${statuses.has("low") ? "active" : ""}" data-f-kind="${kind}" data-f-status="low">Running Low</button>
          <button type="button" class="chip ${statuses.has("out") ? "active" : ""}" data-f-kind="${kind}" data-f-status="out">Out of Stock</button>
        </div>
      </div>
      ${usedCats.length ? `
      <div>
        <div class="filter-pop-group-label">Categories</div>
        <div class="filter-pop-chips">
          ${usedCats.map((c) => `<button type="button" class="chip ${cats.has(c) ? "active" : ""}" data-f-kind="${kind}" data-f-cat="${esc(c)}">${esc(c)}</button>`).join("")}
        </div>
      </div>` : ""}
      <div class="filter-pop-foot">
        <button type="button" class="ghost small" data-f-clear="${kind}" ${activeCount === 0 ? "disabled" : ""}>Clear Filters</button>
        <button type="button" class="small primary" data-f-close="${kind}">Done</button>
      </div>
    `;
  }

  function renderChips() {
    renderFilterPopover("inv");
    renderSortPopover("inv");
    renderFilterPopover("shop");
    renderSortPopover("shop");
  }

  function renderSelectBar() {
    const bar = $("#select-bar");
    bar.classList.toggle("hidden", !state.selectMode);
    $("#select-count").textContent = `${state.selectedIds.size} selected`;
    const allBtn = $("#bulk-select-all-btn");
    if (allBtn && state.selectMode) {
      const visibleIds = getFilteredInventory().map((i) => i.id);
      const allSelected = visibleIds.length > 0 && visibleIds.every((id) => state.selectedIds.has(id));
      allBtn.textContent = allSelected ? "Deselect All" : "Select All";
    }
  }

  function exitSelectMode() {
    state.selectMode = false;
    state.selectedIds.clear();
    renderSelectBar();
    renderInventory();
  }

  function getFilteredInventory() {
    const q = state.search.trim().toLowerCase();
    const filtered = state.items.filter((item) => {
      if (state.invStatuses.size > 0) {
        const matchIn = state.invStatuses.has("in-stock") && item.quantity > 0;
        const matchOut = state.invStatuses.has("out") && item.quantity === 0;
        const matchLow = state.invStatuses.has("low") && item.quantity > 0 && item.low_stock;
        if (!matchIn && !matchOut && !matchLow) return false;
      }
      if (state.invCats.size > 0 && !state.invCats.has(item.category)) return false;
      if (q) {
        const hay = `${item.name} ${item.category} ${item.barcode} ${item.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return sortItems(filtered, state.invSort);
  }

  const COG_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;

  function renderInventory() {
    renderSelectBar();
    const list = getFilteredInventory();

    const el = $("#inv-list");
    if (!list.length) {
      el.innerHTML = `<div class="empty-state">${
        state.items.length
          ? "No items match that filter."
          : 'No items yet. Tap <strong>+ Add Item</strong> or scan a barcode/receipt to start tallying.'
      }</div>`;
      return;
    }

    el.innerHTML = list
      .map((item) => {
        const isSel = state.selectMode && state.selectedIds.has(item.id);
        const cls = `${item.quantity === 0 ? "out" : item.low_stock ? "low" : ""} ${isSel ? "selected" : ""}`;
        let pill = `<span class="pill ok">In stock</span>`;
        if (item.quantity === 0) pill = `<span class="pill out">Out • On list</span>`;
        else if (item.low_stock) pill = `<span class="pill low">Running low • On list</span>`;
        else if (item.manual_list) pill = `<span class="pill cart">On list</span>`;

        const unitTxt = item.unit ? ` ${esc(item.unit)}` : "";
        const bcTxt = item.barcode ? `<span>🔖 ${esc(item.barcode)}</span>` : "";

        return `
        <div class="swipe-wrap" data-swipe-kind="inventory" data-id="${item.id}">
          <div class="swipe-bg">Delete</div>
          <div class="item-card inv-card ${cls}" data-id="${item.id}" ${state.selectMode ? 'data-action="toggle-select"' : ""}>
          ${
            state.selectMode
              ? `<button class="check-btn ${isSel ? "checked" : ""}" data-action="toggle-select">${isSel ? "✓" : ""}</button>`
              : ""
          }
          <div class="item-info" style="cursor:${state.selectMode ? "pointer" : "default"}">
            <div class="item-name">${esc(item.name)} ${pill}</div>
            <div class="item-meta">
              <span>${esc(item.category)}</span>
              ${item.unit ? `<span>• ${item.quantity}${unitTxt}</span>` : ""}
              ${bcTxt}
            </div>
          </div>
          ${
            state.selectMode
              ? `<span class="drag-handle" data-drag-handle="1" title="Drag to reorder">⋮⋮</span>`
              : `<div class="item-actions">
                  <button class="ghost small cog-btn" data-action="edit" title="Item settings" aria-label="Item settings">${COG_SVG}</button>
                  <div class="stepper">
                    <button data-action="dec" aria-label="Decrease">−</button>
                    <span>${item.quantity}</span>
                    <button data-action="inc" aria-label="Increase">+</button>
                  </div>
                  ${
                    item.quantity > 0
                      ? `<button class="${item.running_low ? "warn" : "ghost"} small" data-action="toggle-low" title="Mark running low">Low</button>
                         <button class="danger small" data-action="out">Out</button>`
                      : ""
                  }
                </div>`
          }
          </div>
        </div>`;
      })
      .join("");
  }

  function renderShopSelectBar() {
    const bar = $("#shop-select-bar");
    if (!bar) return;
    bar.classList.toggle("hidden", !state.shopSelectMode);
    $("#shop-select-count").textContent = `${state.shopSelectedIds.size} selected`;
    const allBtn = $("#shop-select-all-btn");
    if (allBtn && state.shopSelectMode) {
      const visibleIds = state.items.filter((i) => i.on_list && !i.in_cart).map((i) => i.id);
      const allSel = visibleIds.length > 0 && visibleIds.every((id) => state.shopSelectedIds.has(id));
      allBtn.textContent = allSel ? "Deselect All" : "Select All";
    }
  }

  function exitShopSelectMode() {
    state.shopSelectMode = false;
    state.shopSelectedIds.clear();
    renderShopSelectBar();
    renderShopping();
  }

  function renderShopping() {
    renderShopSelectBar();
    renderFilterPopover("shop");
    const q = state.shopSearch.trim().toLowerCase();
    const matchSearch = (i) => {
      if (state.shopCats.size > 0 && !state.shopCats.has(i.category)) return false;
      if (!q) return true;
      return `${i.name} ${i.category} ${i.barcode} ${i.notes}`.toLowerCase().includes(q);
    };
    const allOut = sortItems(state.items.filter((i) => i.on_list && !i.in_cart && i.quantity === 0 && matchSearch(i)), state.shopSort);
    const allLow = sortItems(state.items.filter((i) => i.on_list && !i.in_cart && i.quantity > 0 && matchSearch(i)), state.shopSort);
    const inCart = state.items.filter((i) => i.in_cart && matchSearch(i));

    const showOut = state.shopStatuses.size === 0 || state.shopStatuses.has("out");
    const showLow = state.shopStatuses.size === 0 || state.shopStatuses.has("low");
    const outItems = showOut ? allOut : [];
    const lowItems = showLow ? allLow : [];

    $("#checkout-bar").classList.toggle("hidden", inCart.length === 0);
    $("#checkout-count").textContent = `${inCart.length} in cart`;

    $("#shop-out-head").classList.toggle("hidden", outItems.length === 0);
    $("#shop-out-count").textContent = outItems.length;
    $("#shop-low-head").classList.toggle("hidden", lowItems.length === 0);
    $("#shop-low-count").textContent = lowItems.length;
    $("#shop-cart-head").classList.toggle("hidden", inCart.length === 0);
    $("#shop-cart-count").textContent = inCart.length;
    $("#shop-empty").classList.toggle("hidden", outItems.length > 0 || lowItems.length > 0 || inCart.length > 0);

    const renderShopCard = (item, isOut) => {
      const isSel = state.shopSelectMode && state.shopSelectedIds.has(item.id);
      const cardAct = state.shopSelectMode ? "shop-toggle-select" : "cart-on";
      return `
      <div class="swipe-wrap" data-swipe-kind="shopping" data-id="${item.id}">
        <div class="swipe-bg">Remove</div>
        <div class="item-card shop-card ${isOut ? "out" : "low"} ${isSel ? "selected" : ""}" data-id="${item.id}" data-action="${cardAct}" style="cursor:pointer">
        ${
          state.shopSelectMode
            ? `<button class="check-btn ${isSel ? "checked" : ""}" data-action="shop-toggle-select">${isSel ? "✓" : ""}</button>`
            : `<button class="check-btn" data-action="cart-on" title="Put in cart"></button>`
        }
        <div class="item-info" style="cursor:pointer">
          <div class="item-name">${esc(item.name)} <span class="pill ${isOut ? "out" : "low"}">${isOut ? `Need ${item.needed}` : `${item.quantity} left`}</span></div>
          <div class="item-meta">
            <span>${esc(item.category)}</span>
            <span>• ${isOut ? "Out of stock" : "Running low"}</span>
          </div>
        </div>
        ${
          state.shopSelectMode
            ? `<span class="drag-handle" data-drag-handle="1" title="Drag to reorder">⋮⋮</span>`
            : `<div class="item-actions">
                <button class="ghost small cog-btn" data-action="edit" title="Item settings" aria-label="Item settings">${COG_SVG}</button>
                <div class="stepper">
                  <button data-action="need-dec" aria-label="Decrease needed">−</button>
                  <span>${item.needed}</span>
                  <button data-action="need-inc" aria-label="Increase needed">+</button>
                </div>
              </div>`
        }
        </div>
      </div>`;
    };

    $("#shop-out").innerHTML = outItems.map((i) => renderShopCard(i, true)).join("");
    $("#shop-low").innerHTML = lowItems.map((i) => renderShopCard(i, false)).join("");

    $("#shop-cart").innerHTML = inCart
      .map(
        (item) => `
      <div class="item-card in-cart" data-id="${item.id}" data-action="cart-off" style="cursor:pointer">
        <button class="check-btn checked" data-action="cart-off" title="Remove from cart">✓</button>
        <div class="item-info" style="cursor:pointer">
          <div class="item-name" style="text-decoration:line-through">${esc(item.name)}</div>
          <div class="item-meta"><span>Buying ${item.cart_qty} • ${esc(item.category)}</span></div>
        </div>
        <div class="item-actions">
          <button class="ghost small cog-btn" data-action="edit" title="Item settings" aria-label="Item settings">${COG_SVG}</button>
          <div class="stepper">
            <button data-action="cart-dec">−</button>
            <span>${item.cart_qty}</span>
            <button data-action="cart-inc">+</button>
          </div>
        </div>
      </div>`
      )
      .join("");
  }

  function renderFamily() {
    $("#members-list").innerHTML = state.members
      .map(
        (m) => `
      <div class="item-card">
        <div class="item-info" style="cursor:default">
          <div class="item-name">${esc(m.display_name)} <span class="pill ${m.role === "admin" ? "ok" : "cart"}">${esc(m.role)}</span></div>
          <div class="item-meta"><span>@${esc(m.username)}</span></div>
        </div>
        ${
          state.user.role === "admin" && m.id !== state.user.id
            ? `<button class="danger small" data-del-member="${m.id}">Remove</button>`
            : ""
        }
      </div>`
      )
      .join("");

    $("#invites-list").innerHTML = state.invites
      .map((inv) => {
        const base = (state.mode === "host" && state.lanUrl) ? state.lanUrl : (state.serverUrl || location.origin);
        const url = `${base}/?invite=${inv.code}`;
        return `
        <div class="invite-box">
          <span>${esc(inv.code)}</span>
          <div style="display:flex;gap:6px;flex-shrink:0">
            <button class="small" data-copy="${esc(url)}">Copy Link</button>
            <button class="small danger" data-revoke-invite="${esc(inv.code)}" title="Delete invite link">✕</button>
          </div>
        </div>`;
      })
      .join("");

    $$("[data-revoke-invite]").forEach((btn) => {
      btn.onclick = async () => {
        try {
          await api(`/api/invites/${encodeURIComponent(btn.dataset.revokeInvite)}`, { method: "DELETE" });
          await refreshMembers();
          toast("Invite link deleted");
        } catch (err) { toast(err.message); }
      };
    });
  }

  function renderActivity() {
    if (!state.activity.length) {
      $("#activity-list").innerHTML = "No activity yet.";
      return;
    }
    $("#activity-list").innerHTML = state.activity
      .slice(0, 15)
      .map((a) => {
        const dt = new Date(a.created_at).toLocaleString([], {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        return `<div style="padding:5px 0;border-bottom:1px solid var(--border)">
          <strong style="color:var(--text)">${esc(a.username)}</strong> ${esc(a.detail)}
          <span style="float:right;font-size:12px">${esc(dt)}</span>
        </div>`;
      })
      .join("");
  }

  // ---------- Modal ----------
  function populateSelects() {
    const catHtml = state.categories
      .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
      .join("");
    $("#f-cat").innerHTML = catHtml;
    const bulkCat = $("#bulk-move-cat");
    if (bulkCat) bulkCat.innerHTML = catHtml;
  }

  function openItemModal(item = null, prefill = {}) {
    $("#modal-title").textContent = item ? "Edit Item" : "Add Item";
    $("#f-id").value = item ? item.id : "";
    $("#f-name").value = item ? item.name : prefill.name || "";
    $("#f-cat").value = item ? item.category : prefill.category || "Groceries";
    $("#f-qty").value = item ? item.quantity : prefill.quantity ?? 1;
    $("#f-min").value = item ? item.min_quantity : prefill.min_quantity ?? 1;
    $("#f-unit").value = item ? item.unit : prefill.unit || "";
    $("#f-barcode").value = item ? item.barcode : prefill.barcode || "";
    $("#f-notes").value = item ? item.notes : prefill.notes || "";
    $("#f-delete").classList.toggle("hidden", !item);
    $("#f-delete").dataset.armed = "";
    $("#f-delete").textContent = "Delete";
    $("#item-modal").classList.remove("hidden");
    $("#f-name").focus();
  }

  function closeItemModal() {
    $("#item-modal").classList.add("hidden");
  }

  // ---------- Barcode Scanner ----------
  window.__onNativeBarcode = (code) => {
    if (code) handleBarcode(code);
  };

  async function startCamera() {
    // Prefer native hardware-accelerated ML Kit scanner in the Android app
    if (window.PantryNative && typeof window.PantryNative.scanBarcode === "function") {
      window.PantryNative.scanBarcode();
      return;
    }
    if (typeof Html5Qrcode === "undefined") {
      toast("Barcode library failed to load");
      return;
    }
    const readerEl = $("#barcode-reader");
    readerEl.classList.remove("hidden");
    $("#start-cam-btn").classList.add("hidden");
    $("#stop-cam-btn").classList.remove("hidden");

    try {
      const formats = typeof Html5QrcodeSupportedFormats !== "undefined"
        ? [
            Html5QrcodeSupportedFormats.UPC_A,
            Html5QrcodeSupportedFormats.UPC_E,
            Html5QrcodeSupportedFormats.EAN_13,
            Html5QrcodeSupportedFormats.EAN_8,
            Html5QrcodeSupportedFormats.CODE_128,
            Html5QrcodeSupportedFormats.QR_CODE,
          ]
        : undefined;
      state.scanner = new Html5Qrcode("barcode-reader", {
        formatsToSupport: formats,
        useBarCodeDetectorIfSupported: true,
        verbose: false,
      });
      await state.scanner.start(
        { facingMode: "environment" },
        {
          fps: 6,
          qrbox: { width: 260, height: 120 },
          videoConstraints: {
            facingMode: "environment",
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
        },
        (decodedText) => {
          const now = Date.now();
          if (decodedText === state.lastScanCode && now - state.lastScanAt < 2500) return;
          state.lastScanCode = decodedText;
          state.lastScanAt = now;
          handleBarcode(decodedText);
        },
        () => {}
      );
    } catch (err) {
      toast(`Camera error: ${err.message || err}`);
      stopCamera();
    }
  }

  async function stopCamera() {
    if (state.scanner) {
      try { await state.scanner.stop(); } catch {}
      try { state.scanner.clear(); } catch {}
      state.scanner = null;
    }
    $("#barcode-reader").classList.add("hidden");
    $("#start-cam-btn").classList.remove("hidden");
    $("#stop-cam-btn").classList.add("hidden");
  }

  async function handleBarcode(code) {
    const clean = code.trim();
    if (!clean) return;
    try {
      const res = await api("/api/barcode/scan", {
        method: "POST",
        body: { barcode: clean, mode: state.scanMode },
      });
      if (res.found) {
        toast(res.message);
        $("#scan-result").innerHTML = `<div class="item-card"><div class="item-info" style="cursor:default">
          <div class="item-name">${esc(res.item.name)} <span class="pill ok">Matched</span></div>
          <div class="item-meta"><span>${esc(res.message)}</span></div>
        </div></div>`;
        await refreshItems();
      } else {
        $("#scan-result").innerHTML = `<div class="item-card low"><div class="item-info" style="cursor:default">
          <div class="item-name">Unknown barcode: ${esc(clean)}</div>
          <div class="item-meta"><span>Save it once and it will scan automatically next time.</span></div>
        </div><button class="primary small" id="save-unknown-bc">Save Item</button></div>`;
        $("#save-unknown-bc").onclick = () =>
          openItemModal(null, { barcode: clean, quantity: state.scanMode === "consume" ? 0 : 1 });
        openItemModal(null, { barcode: clean, quantity: state.scanMode === "consume" ? 0 : 1 });
      }
    } catch (err) {
      toast(err.message);
    }
  }

  // ---------- Receipt OCR ----------
  function renderReceiptRows() {
    const options = `<option value="">+ Create as new item</option>` +
      state.items.map((i) => `<option value="${i.id}">${esc(i.name)} (${i.quantity} in stock)</option>`).join("");

    $("#receipt-rows").innerHTML = state.receiptRows
      .map(
        (r, idx) => `
      <div class="receipt-row" data-idx="${idx}">
        <input type="checkbox" class="r-check" ${r.checked ? "checked" : ""} style="width:20px;height:20px" />
        <input type="text" class="r-name" value="${esc(r.name)}" />
        <input type="number" class="r-qty" min="1" max="99" value="${r.quantity}" />
        <div class="receipt-match">
          <span>Match:</span>
          <select class="r-match" style="padding:5px 8px;font-size:12.5px">${options}</select>
          ${r.barcode ? `<span style="white-space:nowrap;font-size:11.5px;color:var(--accent)">🔖 ${esc(r.barcode)}</span>` : ""}
        </div>
      </div>`
      )
      .join("");

    $$("#receipt-rows .receipt-row").forEach((rowEl) => {
      const idx = Number(rowEl.dataset.idx);
      const sel = rowEl.querySelector(".r-match");
      sel.value = state.receiptRows[idx].matched_item_id || "";
    });
  }

  if ($("#delete-server-btn")) {
    $("#delete-server-btn").onclick = () => {
      $("#delete-server-sub").textContent = `Are you sure you want to delete "${state.householdName}"? This will permanently erase all items, members, and invite links on this server. This action is irreversible.`;
      $("#delete-server-modal").classList.remove("hidden");
    };
    $("#delete-server-cancel").onclick = () => $("#delete-server-modal").classList.add("hidden");
    $("#delete-server-confirm").onclick = async () => {
      try {
        await api("/api/server/reset", { method: "POST" });
        $("#delete-server-modal").classList.add("hidden");
        const curKey = profileKey(state.mode, state.mode === "host" ? "local-host" : state.serverUrl);
        saveProfiles(loadProfiles().filter((p) => p.key !== curKey));
        saveCachedItems([]);
        saveOfflineQueue([]);
        saveBaseSnapshots({});
        if (state.sse) { state.sse.close(); state.sse = null; }
        stopHeartbeat();
        stopReconnectLoop();
        state.token = "";
        localStorage.removeItem("pantry_token");
        if (isNative && state.mode !== "host") {
          state.mode = "";
          state.serverUrl = "";
          localStorage.removeItem("pantry_mode");
          localStorage.removeItem("pantry_server_url");
        }
        toast("Server deleted");
        await boot();
      } catch (err) {
        toast(err.message || "Could not delete server");
      }
    };
  }

  // ---------- Event Listeners ----------
  if ($("#host-computer-btn")) {
    $("#host-computer-btn").addEventListener("click", async () => {
      state.mode = "host";
      state.token = "";
      localStorage.setItem("pantry_mode", "host");
      localStorage.removeItem("pantry_token");
      await boot();
    });
  }

  if ($("#copy-lan-btn")) {
    $("#copy-lan-btn").addEventListener("click", () => {
      if (state.lanUrl) navigator.clipboard.writeText(state.lanUrl).then(() => toast("Server URL copied"));
    });
  }

  $("#connect-server-btn").addEventListener("click", async () => {
    let url = $("#server-url").value.trim().replace(/\/+$/, "");
    if (!url) { showAuthError("Enter a server URL"); return; }
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    state.mode = "server";
    state.serverUrl = url;
    state.token = "";
    localStorage.setItem("pantry_mode", "server");
    localStorage.setItem("pantry_server_url", url);
    localStorage.removeItem("pantry_token");
    await boot();
  });

  $("#use-local-btn").addEventListener("click", () => {
    state.mode = "local";
    localStorage.setItem("pantry_mode", "local");
    boot();
  });

  $("#change-server-btn").onclick = () => showAuth("connect");
  $("#switch-mode-btn").onclick = () => {
    if (state.sse) { state.sse.close(); state.sse = null; }
    stopHeartbeat();
    stopReconnectLoop();
    showAuth("connect");
  };

  $("#setup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/auth/setup", {
        method: "POST",
        body: {
          household_name: $("#setup-hh").value,
          username: $("#setup-user").value,
          password: $("#setup-pass").value,
        },
      });
      if (isNative && res.token) {
        state.token = res.token;
        localStorage.setItem("pantry_token", res.token);
      }
      state.user = res.user;
      state.householdName = $("#setup-hh").value.trim() || "Pantry";
      enterApp();
    } catch (err) {
      showAuthError(err.message);
    }
  });

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/auth/login", {
        method: "POST",
        body: { username: $("#login-user").value, password: $("#login-pass").value },
      });
      if (isNative && res.token) {
        state.token = res.token;
        localStorage.setItem("pantry_token", res.token);
      }
      state.user = res.user;
      enterApp();
    } catch (err) {
      showAuthError(err.message);
    }
  });

  $("#join-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/auth/join", {
        method: "POST",
        body: {
          invite_code: $("#join-code").value,
          username: $("#join-user").value,
          password: $("#join-pass").value,
        },
      });
      if (isNative && res.token) {
        state.token = res.token;
        localStorage.setItem("pantry_token", res.token);
      }
      if (!isNative) history.replaceState({}, "", "/");
      state.user = res.user;
      enterApp();
    } catch (err) {
      showAuthError(err.message);
    }
  });

  $("#show-join-btn").onclick = () => showAuth("join");
  $("#back-login-btn").onclick = () => showAuth("login");

  $$("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setTab(btn.dataset.tab));
  });

  $("#inv-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderInventory();
  });

  $("#shop-search").addEventListener("input", (e) => {
    state.shopSearch = e.target.value;
    renderShopping();
  });

  $("#shop-add-item-btn").onclick = () => {
    const q = $("#shop-search").value.trim();
    openItemModal(null, { name: q, quantity: 0, min_quantity: 1 });
  };

  function bindFilterSort(kind) {
    const isShop = kind === "shop";
    const filterBtn = $(isShop ? "#shop-filter-btn" : "#inv-filter-btn");
    const sortBtn = $(isShop ? "#shop-sort-btn" : "#inv-sort-btn");
    const clearBtn = $(isShop ? "#shop-clear-btn" : "#inv-clear-btn");
    const pop = $(isShop ? "#shop-filter-pop" : "#inv-filter-pop");
    const sortPop = $(isShop ? "#shop-sort-pop" : "#inv-sort-pop");
    const refresh = () => {
      renderFilterPopover(kind);
      renderSortPopover(kind);
      if (isShop) renderShopping(); else renderInventory();
    };
    const clearAll = () => {
      if (isShop) { state.shopStatuses.clear(); state.shopCats.clear(); }
      else { state.invStatuses.clear(); state.invCats.clear(); }
      refresh();
    };

    if (filterBtn && pop) {
      filterBtn.onclick = () => {
        if (sortPop) sortPop.classList.add("hidden");
        renderFilterPopover(kind);
        pop.classList.toggle("hidden");
      };
    }
    if (sortBtn && sortPop) {
      sortBtn.onclick = () => {
        if (pop) pop.classList.add("hidden");
        renderSortPopover(kind);
        sortPop.classList.toggle("hidden");
      };
    }
    if (clearBtn) clearBtn.onclick = clearAll;
    if (sortPop) {
      sortPop.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-s-val]");
        if (!btn) return;
        if (isShop) state.shopSort = btn.dataset.sVal;
        else state.invSort = btn.dataset.sVal;
        sortPop.classList.add("hidden");
        refresh();
      });
    }
    if (pop) {
      pop.addEventListener("click", (e) => {
        const stBtn = e.target.closest("[data-f-status]");
        if (stBtn) {
          const set = isShop ? state.shopStatuses : state.invStatuses;
          const val = stBtn.dataset.fStatus;
          if (set.has(val)) set.delete(val); else set.add(val);
          refresh();
          return;
        }
        const catBtn = e.target.closest("[data-f-cat]");
        if (catBtn) {
          const set = isShop ? state.shopCats : state.invCats;
          const val = catBtn.dataset.fCat;
          if (set.has(val)) set.delete(val); else set.add(val);
          refresh();
          return;
        }
        if (e.target.closest("[data-f-clear]")) {
          clearAll();
          return;
        }
        if (e.target.closest("[data-f-close]")) {
          pop.classList.add("hidden");
        }
      });
    }
  }
  bindFilterSort("inv");
  bindFilterSort("shop");

  $("#add-item-btn").onclick = () => openItemModal();
  if ($("#side-add-btn")) $("#side-add-btn").onclick = () => openItemModal();
  if ($("#desk-inv-select-btn")) {
    $("#desk-inv-select-btn").onclick = () => {
      if (state.selectMode) exitSelectMode();
      else { state.selectMode = true; renderInventory(); }
    };
  }
  if ($("#desk-shop-select-btn")) {
    $("#desk-shop-select-btn").onclick = () => {
      if (state.shopSelectMode) exitShopSelectMode();
      else { state.shopSelectMode = true; renderShopping(); }
    };
  }

  // Desktop keyboard shortcuts: / to search, N for new item, Esc to close/exit
  document.addEventListener("keydown", (e) => {
    if (!state.user) return;
    if (e.key === "Escape") {
      if (!$("#item-modal").classList.contains("hidden")) closeItemModal();
      if (state.selectMode) exitSelectMode();
      if (state.shopSelectMode) exitShopSelectMode();
      return;
    }
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (e.key === "/") {
      e.preventDefault();
      const inp = state.tab === "shopping" ? $("#shop-search") : $("#inv-search");
      if (inp) inp.focus();
    } else if (e.key.toLowerCase() === "n" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      openItemModal(null, state.tab === "shopping" ? { quantity: 0, min_quantity: 1 } : {});
    }
  });
  $("#modal-close").onclick = closeItemModal;
  $("#f-cancel").onclick = closeItemModal;
  $("#item-modal").addEventListener("click", (e) => {
    if (e.target === $("#item-modal")) closeItemModal();
  });

  $("#item-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = $("#f-id").value;
    const payload = {
      name: $("#f-name").value,
      category: $("#f-cat").value,
      quantity: Number($("#f-qty").value),
      min_quantity: Number($("#f-min").value),
      unit: $("#f-unit").value,
      barcode: $("#f-barcode").value,
      notes: $("#f-notes").value,
    };
    try {
      if (id) {
        await api(`/api/items/${id}`, { method: "PATCH", body: payload });
        toast("Item updated");
      } else {
        await api("/api/items", { method: "POST", body: payload });
        toast("Item added");
      }
      if (payload.barcode) {
        $("#scan-result").innerHTML = `<div class="item-card"><div class="item-info" style="cursor:default">
          <div class="item-name">${esc(payload.name)} <span class="pill ok">Saved</span></div>
          <div class="item-meta"><span>Barcode ${esc(payload.barcode)} linked • ${payload.quantity} in stock</span></div>
        </div></div>`;
      }
      closeItemModal();
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  $("#f-delete").addEventListener("click", async () => {
    const id = $("#f-id").value;
    if (!id) return;
    const btn = $("#f-delete");
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = "Tap again to delete";
      return;
    }
    try {
      await api(`/api/items/${id}`, { method: "DELETE" });
      closeItemModal();
      toast("Item deleted");
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Long-press on an inventory card enters Select Mode; FLIP drag-to-reorder glides smoothly under finger
  let holdTimer = null;
  let holdStartX = 0;
  let holdStartY = 0;
  let suppressNextClick = false;
  let suppressTimer = null;
  function armSuppressClick() {
    suppressNextClick = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => {
      suppressNextClick = false;
      suppressTimer = null;
    }, 120);
  }
  let dragCard = null;
  let dragMoved = false;
  let dragOriginY = 0;
  const invListEl = $("#inv-list");

  function cancelHold() {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  }

  function startDrag(card, clientY, pointerId) {
    dragCard = card;
    dragMoved = false;
    dragOriginY = clientY;
    card.classList.add("dragging");
    card.style.touchAction = "none";
    card.style.transform = "translate3d(0, 0, 0) scale(1.02)";
    if (pointerId != null) {
      try { card.setPointerCapture(pointerId); } catch {}
    }
    if (navigator.vibrate) navigator.vibrate(20);
  }

  function updateDrag(y) {
    if (!dragCard) return;
    let dy = y - dragOriginY;
    if (Math.abs(dy) > 4) dragMoved = true;

    dragCard.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;

    const dragRect = dragCard.getBoundingClientRect();
    const dragMid = dragRect.top + dragRect.height / 2;

    const prev = dragCard.previousElementSibling;
    if (prev && prev.classList.contains("swipe-wrap")) {
      const prevRect = prev.getBoundingClientRect();
      if (dragMid < prevRect.top + prevRect.height / 2) {
        const prevBeforeTop = prevRect.top;
        const cardBeforeTop = dragCard.offsetTop;
        invListEl.insertBefore(dragCard, prev);
        const cardShift = dragCard.offsetTop - cardBeforeTop;
        dragOriginY += cardShift;
        dy = y - dragOriginY;
        dragCard.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;
        animateSwap(prev, prevBeforeTop - prev.getBoundingClientRect().top);
        dragMoved = true;
        return;
      }
    }

    const next = dragCard.nextElementSibling;
    if (next && next.classList.contains("swipe-wrap")) {
      const nextRect = next.getBoundingClientRect();
      if (dragMid > nextRect.top + nextRect.height / 2) {
        const nextBeforeTop = nextRect.top;
        const cardBeforeTop = dragCard.offsetTop;
        invListEl.insertBefore(dragCard, next.nextSibling);
        const cardShift = dragCard.offsetTop - cardBeforeTop;
        dragOriginY += cardShift;
        dy = y - dragOriginY;
        dragCard.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;
        animateSwap(next, nextBeforeTop - next.getBoundingClientRect().top);
        dragMoved = true;
      }
    }
  }

  function animateSwap(sibling, deltaY) {
    sibling.style.transition = "none";
    sibling.style.transform = `translate3d(0, ${deltaY}px, 0)`;
    sibling.getBoundingClientRect(); // force reflow
    sibling.style.transition = "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)";
    sibling.style.transform = "translate3d(0, 0, 0)";
    setTimeout(() => {
      if (sibling.isConnected) {
        sibling.style.transition = "";
        sibling.style.transform = "";
      }
    }, 200);
  }

  async function finishDrag() {
    if (!dragCard) return;
    const card = dragCard;
    const moved = dragMoved;
    dragCard = null;
    dragMoved = false;

    card.style.transition = "transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1)";
    card.style.transform = "translate3d(0, 0, 0) scale(1)";
    card.style.touchAction = "";
    setTimeout(() => {
      card.classList.remove("dragging");
      card.style.transition = "";
      card.style.transform = "";
    }, 165);

    if (!moved) return;
    armSuppressClick();

    const orderedIds = Array.from(invListEl.querySelectorAll(".inv-card")).map((c) => Number(c.dataset.id));
    const byId = new Map(state.items.map((i) => [i.id, i]));
    const visibleSet = new Set(orderedIds);
    const reordered = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    const rest = state.items.filter((i) => !visibleSet.has(i.id));
    state.items = [...reordered, ...rest];
    const allIds = state.items.map((i) => i.id);
    try {
      await api("/api/items/reorder", { method: "POST", body: { ids: allIds } });
    } catch (err) {
      toast(err.message);
    }
  }

  invListEl.addEventListener("contextmenu", (e) => {
    if (e.target.closest(".inv-card")) e.preventDefault();
  });

  invListEl.addEventListener("pointerdown", (e) => {
    const wrap = e.target.closest(".swipe-wrap");
    if (!wrap) return;

    if (state.selectMode && e.target.closest("[data-drag-handle]")) {
      e.preventDefault();
      startDrag(wrap, e.clientY, e.pointerId);
      return;
    }

    if (e.target.closest("button")) return;
    cancelHold();
    holdStartX = e.clientX;
    holdStartY = e.clientY;
    const id = Number(wrap.dataset.id);

    if (state.selectMode) {
      holdTimer = setTimeout(() => {
        holdTimer = null;
        startDrag(wrap, holdStartY, e.pointerId);
      }, 200);
      return;
    }

    holdTimer = setTimeout(() => {
      holdTimer = null;
      armSuppressClick();
      state.selectMode = true;
      state.selectedIds.add(id);
      if (navigator.vibrate) navigator.vibrate(25);
      renderInventory();
    }, 380);
  });

  // Prevent Android WebView from hijacking an active drag as a page scroll
  invListEl.addEventListener("touchmove", (e) => {
    if (dragCard && e.touches.length) {
      e.preventDefault();
      updateDrag(e.touches[0].clientY);
    }
  }, { passive: false });

  invListEl.addEventListener("touchend", () => {
    cancelHold();
    finishDrag();
  });

  invListEl.addEventListener("pointermove", (e) => {
    if (dragCard) {
      e.preventDefault();
      updateDrag(e.clientY);
      return;
    }
    if (!holdTimer) return;
    if (Math.hypot(e.clientX - holdStartX, e.clientY - holdStartY) > 14) {
      cancelHold();
    }
  });

  invListEl.addEventListener("pointerup", () => {
    cancelHold();
    finishDrag();
  });
  invListEl.addEventListener("pointercancel", () => {
    cancelHold();
    // On touch devices, touchend handles finishing an active drag
    if (!dragCard) finishDrag();
  });

  $("#bulk-select-all-btn").addEventListener("click", () => {
    const visibleIds = getFilteredInventory().map((i) => i.id);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => state.selectedIds.has(id));
    if (allSelected) {
      visibleIds.forEach((id) => state.selectedIds.delete(id));
    } else {
      visibleIds.forEach((id) => state.selectedIds.add(id));
    }
    renderInventory();
  });

  // Smooth hold-and-slide drag-to-reorder for Shopping List sections (Out of Stock & Running Low)
  function attachShopReorder(containerEl) {
    let sHoldTimer = null;
    let sStartX = 0;
    let sStartY = 0;
    let sCard = null;
    let sMoved = false;
    let sOriginY = 0;

    function clearSHold() {
      if (sHoldTimer) { clearTimeout(sHoldTimer); sHoldTimer = null; }
    }

    function beginShopDrag(card, y, pointerId) {
      sCard = card;
      sMoved = false;
      sOriginY = y;
      card.classList.add("dragging");
      card.style.touchAction = "none";
      card.style.transform = "translate3d(0, 0, 0) scale(1.02)";
      if (pointerId != null) {
        try { card.setPointerCapture(pointerId); } catch {}
      }
      if (navigator.vibrate) navigator.vibrate(20);
    }

    function moveShopDrag(y) {
      if (!sCard) return;
      let dy = y - sOriginY;
      if (Math.abs(dy) > 4) sMoved = true;
      sCard.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;

      const dragRect = sCard.getBoundingClientRect();
      const dragMid = dragRect.top + dragRect.height / 2;

      const prev = sCard.previousElementSibling;
      if (prev && prev.classList.contains("swipe-wrap")) {
        const prevRect = prev.getBoundingClientRect();
        if (dragMid < prevRect.top + prevRect.height / 2) {
          const prevBeforeTop = prevRect.top;
          const cardBeforeTop = sCard.offsetTop;
          containerEl.insertBefore(sCard, prev);
          const cardShift = sCard.offsetTop - cardBeforeTop;
          sOriginY += cardShift;
          dy = y - sOriginY;
          sCard.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;
          animateSwap(prev, prevBeforeTop - prev.getBoundingClientRect().top);
          sMoved = true;
          return;
        }
      }

      const next = sCard.nextElementSibling;
      if (next && next.classList.contains("swipe-wrap")) {
        const nextRect = next.getBoundingClientRect();
        if (dragMid > nextRect.top + nextRect.height / 2) {
          const nextBeforeTop = nextRect.top;
          const cardBeforeTop = sCard.offsetTop;
          containerEl.insertBefore(sCard, next.nextSibling);
          const cardShift = sCard.offsetTop - cardBeforeTop;
          sOriginY += cardShift;
          dy = y - sOriginY;
          sCard.style.transform = `translate3d(0, ${dy}px, 0) scale(1.02)`;
          animateSwap(next, nextBeforeTop - next.getBoundingClientRect().top);
          sMoved = true;
        }
      }
    }

    async function endShopDrag() {
      if (!sCard) return;
      const card = sCard;
      const moved = sMoved;
      sCard = null;
      sMoved = false;

      card.style.transition = "transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1)";
      card.style.transform = "translate3d(0, 0, 0) scale(1)";
      card.style.touchAction = "";
      setTimeout(() => {
        card.classList.remove("dragging");
        card.style.transition = "";
        card.style.transform = "";
      }, 165);

      if (!moved) return;
      armSuppressClick();

      const sectionIds = Array.from(containerEl.querySelectorAll(".shop-card")).map((c) => Number(c.dataset.id));
      const sectionSet = new Set(sectionIds);
      const byId = new Map(state.items.map((i) => [i.id, i]));
      // Keep items in their slots relative to the rest of state.items, replacing section order cleanly
      const iter = sectionIds[Symbol.iterator]();
      const merged = state.items.map((it) => (sectionSet.has(it.id) ? byId.get(iter.next().value) : it));
      state.items = merged;
      try {
        await api("/api/items/reorder", { method: "POST", body: { ids: state.items.map((i) => i.id) } });
      } catch (err) {
        toast(err.message);
      }
    }

    containerEl.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".shop-card")) e.preventDefault();
    });

    containerEl.addEventListener("pointerdown", (e) => {
      const wrap = e.target.closest(".swipe-wrap");
      if (!wrap) return;
      if (state.shopSelectMode && e.target.closest("[data-drag-handle]")) {
        e.preventDefault();
        beginShopDrag(wrap, e.clientY, e.pointerId);
        return;
      }
      if (e.target.closest("button")) return;
      clearSHold();
      sStartX = e.clientX;
      sStartY = e.clientY;
      const id = Number(wrap.dataset.id);
      if (state.shopSelectMode) {
        sHoldTimer = setTimeout(() => {
          sHoldTimer = null;
          beginShopDrag(wrap, sStartY, e.pointerId);
        }, 200);
        return;
      }
      sHoldTimer = setTimeout(() => {
        sHoldTimer = null;
        armSuppressClick();
        state.shopSelectMode = true;
        state.shopSelectedIds.add(id);
        if (navigator.vibrate) navigator.vibrate(25);
        renderShopping();
      }, 380);
    });

    containerEl.addEventListener("touchmove", (e) => {
      if (sCard && e.touches.length) {
        e.preventDefault();
        moveShopDrag(e.touches[0].clientY);
      }
    }, { passive: false });

    containerEl.addEventListener("touchend", () => {
      clearSHold();
      endShopDrag();
    });

    containerEl.addEventListener("pointermove", (e) => {
      if (sCard) {
        e.preventDefault();
        moveShopDrag(e.clientY);
        return;
      }
      if (!sHoldTimer) return;
      if (Math.hypot(e.clientX - sStartX, e.clientY - sStartY) > 14) {
        clearSHold();
      }
    });

    containerEl.addEventListener("pointerup", () => {
      clearSHold();
      endShopDrag();
    });
    containerEl.addEventListener("pointercancel", () => {
      clearSHold();
      if (!sCard) endShopDrag();
    });
  }

  attachShopReorder($("#shop-out"));
  attachShopReorder($("#shop-low"));

  // Swipe-left-to-delete (Inventory) / remove (Shopping List)
  let swWrap = null;
  let swCard = null;
  let swStartX = 0;
  let swStartY = 0;
  let swActive = false;
  let swDx = 0;

  document.addEventListener("touchstart", (e) => {
    if (dragCard || e.touches.length !== 1) return;
    if (e.target.closest("button") || e.target.closest("[data-drag-handle]")) return;
    const wrap = e.target.closest(".swipe-wrap");
    if (!wrap) return;
    swWrap = wrap;
    swCard = wrap.querySelector(".item-card");
    swStartX = e.touches[0].clientX;
    swStartY = e.touches[0].clientY;
    swActive = false;
    swDx = 0;
  }, { passive: true });

  document.addEventListener("touchmove", (e) => {
    if (!swCard || dragCard || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - swStartX;
    const dy = e.touches[0].clientY - swStartY;
    if (!swActive) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
        swWrap = null; swCard = null;
        return;
      }
      if (dx < -14 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        swActive = true;
        cancelHold();
        swWrap.classList.add("swiping");
        swCard.style.transition = "none";
      } else {
        return;
      }
    }
    e.preventDefault();
    swDx = Math.min(0, dx);
    swCard.style.transform = `translate3d(${swDx}px, 0, 0)`;
  }, { passive: false });

  document.addEventListener("touchend", async () => {
    if (!swCard) return;
    const card = swCard;
    const wrap = swWrap;
    const active = swActive;
    const dx = swDx;
    swCard = null; swWrap = null; swActive = false; swDx = 0;
    if (!active) return;

    armSuppressClick();
    const threshold = Math.min(130, card.offsetWidth * 0.36);
    if (dx < -threshold) {
      const id = Number(wrap.dataset.id);
      const kind = wrap.dataset.swipeKind;
      const item = state.items.find((i) => i.id === id);
      card.style.transition = "transform 180ms ease-out";
      card.style.transform = "translate3d(-105%, 0, 0)";
      if (navigator.vibrate) navigator.vibrate(25);
      setTimeout(async () => {
        try {
          if (kind === "shopping" && item) {
            await api(`/api/items/${id}`, {
              method: "PATCH",
              body: {
                min_quantity: item.quantity === 0 ? 0 : Math.min(item.min_quantity, item.quantity),
                running_low: false,
                manual_list: false,
                in_cart: false,
                cart_qty: 0,
              },
            });
            toast(`Removed ${item.name} from shopping list`);
          } else if (item) {
            await api(`/api/items/${id}`, { method: "DELETE" });
            toast(`Deleted ${item.name}`);
          }
          await refreshItems();
        } catch (err) {
          toast(err.message);
          renderAll();
        }
      }, 170);
    } else {
      card.style.transition = "transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)";
      card.style.transform = "translate3d(0, 0, 0)";
      setTimeout(() => {
        wrap.classList.remove("swiping");
        card.style.transition = "";
        card.style.transform = "";
      }, 190);
    }
  });

  $("#bulk-cancel-btn").onclick = exitSelectMode;

  $("#bulk-del-btn").addEventListener("click", async () => {
    const ids = Array.from(state.selectedIds);
    if (!ids.length) return;
    try {
      await Promise.all(ids.map((id) => api(`/api/items/${id}`, { method: "DELETE" })));
      toast(`Deleted ${ids.length} item${ids.length === 1 ? "" : "s"}`);
      exitSelectMode();
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  $("#shop-select-all-btn").addEventListener("click", () => {
    const visibleIds = state.items.filter((i) => i.on_list && !i.in_cart).map((i) => i.id);
    const allSel = visibleIds.length > 0 && visibleIds.every((id) => state.shopSelectedIds.has(id));
    if (allSel) visibleIds.forEach((id) => state.shopSelectedIds.delete(id));
    else visibleIds.forEach((id) => state.shopSelectedIds.add(id));
    renderShopping();
  });

  $("#shop-bulk-cancel-btn").onclick = exitShopSelectMode;

  $("#shop-bulk-del-btn").addEventListener("click", async () => {
    const ids = Array.from(state.shopSelectedIds);
    if (!ids.length) return;
    try {
      await Promise.all(
        ids.map((id) => {
          const it = state.items.find((x) => x.id === id);
          if (!it) return Promise.resolve();
          return api(`/api/items/${id}`, {
            method: "PATCH",
            body: {
              min_quantity: it.quantity === 0 ? 0 : Math.min(it.min_quantity, it.quantity),
              running_low: false,
              manual_list: false,
              in_cart: false,
              cart_qty: 0,
            },
          });
        })
      );
      toast(`Removed ${ids.length} item${ids.length === 1 ? "" : "s"} from shopping list`);
      exitShopSelectMode();
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Inventory & Shopping card actions (plus tap-outside-list to exit select mode)
  document.addEventListener("click", async (e) => {
    if (suppressNextClick) { suppressNextClick = false; return; }

    if (
      state.selectMode &&
      !e.target.closest("#inv-list") &&
      !e.target.closest("#select-bar") &&
      !e.target.closest("#desk-inv-select-btn")
    ) {
      exitSelectMode();
    }
    if (
      state.shopSelectMode &&
      !e.target.closest("#shop-out") &&
      !e.target.closest("#shop-low") &&
      !e.target.closest("#shop-select-bar") &&
      !e.target.closest("#desk-shop-select-btn")
    ) {
      exitShopSelectMode();
    }

    const actionEl = e.target.closest("[data-action]");
    if (!actionEl) return;
    const card = actionEl.closest("[data-id]");
    if (!card) return;
    const id = Number(card.dataset.id);
    const item = state.items.find((i) => i.id === id);
    if (!item) return;

    const act = actionEl.dataset.action;
    if (act === "toggle-select") {
      if (state.selectedIds.has(id)) state.selectedIds.delete(id);
      else state.selectedIds.add(id);
      if (state.selectedIds.size === 0) exitSelectMode();
      else renderInventory();
      return;
    }
    if (act === "shop-toggle-select") {
      if (state.shopSelectedIds.has(id)) state.shopSelectedIds.delete(id);
      else state.shopSelectedIds.add(id);
      if (state.shopSelectedIds.size === 0) exitShopSelectMode();
      else renderShopping();
      return;
    }
    try {
      if (act === "edit") {
        openItemModal(item);
      } else if (act === "inc") {
        await api(`/api/items/${id}/adjust`, { method: "POST", body: { delta: 1 } });
      } else if (act === "dec") {
        const res = await api(`/api/items/${id}/adjust`, { method: "POST", body: { delta: -1 } });
        if (res.item.on_list && !item.on_list) toast(`${item.name} added to shopping list`);
      } else if (act === "out") {
        await api(`/api/items/${id}/mark-out`, { method: "POST" });
        toast(`${item.name} marked out → Out of Stock list`);
      } else if (act === "toggle-low") {
        const res = await api(`/api/items/${id}/toggle-low`, { method: "POST" });
        toast(res.item.running_low ? `${item.name} → Running Low list` : `${item.name} cleared from Running Low`);
      } else if (act === "cart-on") {
        await api(`/api/items/${id}`, { method: "PATCH", body: { in_cart: true, cart_qty: item.needed || 1 } });
      } else if (act === "cart-off") {
        await api(`/api/items/${id}`, { method: "PATCH", body: { in_cart: false, cart_qty: 0 } });
      } else if (act === "cart-inc") {
        await api(`/api/items/${id}`, { method: "PATCH", body: { cart_qty: item.cart_qty + 1 } });
      } else if (act === "cart-dec") {
        if (item.cart_qty <= 1) {
          await api(`/api/items/${id}`, { method: "PATCH", body: { in_cart: false, cart_qty: 0 } });
        } else {
          await api(`/api/items/${id}`, { method: "PATCH", body: { cart_qty: item.cart_qty - 1 } });
        }
      } else if (act === "need-inc") {
        await api(`/api/items/${id}`, { method: "PATCH", body: { need_qty: (item.needed || 1) + 1 } });
      } else if (act === "need-dec") {
        await api(`/api/items/${id}`, { method: "PATCH", body: { need_qty: Math.max(1, (item.needed || 1) - 1) } });
      } else if (act === "quick-restock") {
        await api(`/api/items/${id}/adjust`, { method: "POST", body: { delta: item.needed || 1 } });
        toast(`Restocked ${item.name}`);
      } else if (act === "dismiss-list") {
        await api(`/api/items/${id}`, {
          method: "PATCH",
          body: {
            min_quantity: item.quantity === 0 ? 0 : Math.min(item.min_quantity, item.quantity),
            running_low: false,
            manual_list: false,
            in_cart: false,
            cart_qty: 0,
          },
        });
        toast(`Removed ${item.name} from shopping list`);
      } else if (act === "delete-item") {
        if (actionEl.dataset.armed !== "1") {
          actionEl.dataset.armed = "1";
          actionEl.textContent = "Delete?";
          actionEl.classList.remove("ghost");
          actionEl.classList.add("danger");
          setTimeout(() => {
            if (actionEl.isConnected && actionEl.dataset.armed === "1") {
              actionEl.dataset.armed = "";
              actionEl.innerHTML = TRASH_SVG;
              actionEl.classList.remove("danger");
              actionEl.classList.add("ghost");
            }
          }, 3000);
          return;
        }
        await api(`/api/items/${id}`, { method: "DELETE" });
        toast(`Deleted ${item.name}`);
      }
      if (state.mode === "local") await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Shopping checkout
  $("#checkout-btn").addEventListener("click", async () => {
    try {
      const res = await api("/api/shopping/checkout", { method: "POST" });
      toast(`Restocked ${res.restocked_count} item${res.restocked_count === 1 ? "" : "s"}`);
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Scan sub-tabs
  $("#sub-barcode-btn").onclick = () => {
    $("#sub-barcode-btn").classList.add("active");
    $("#sub-receipt-btn").classList.remove("active");
    $("#scan-barcode-panel").classList.remove("hidden");
    $("#scan-receipt-panel").classList.add("hidden");
  };
  $("#sub-receipt-btn").onclick = () => {
    stopCamera();
    $("#sub-receipt-btn").classList.add("active");
    $("#sub-barcode-btn").classList.remove("active");
    $("#scan-receipt-panel").classList.remove("hidden");
    $("#scan-barcode-panel").classList.add("hidden");
  };

  $$(".mode-btn").forEach((btn) => {
    btn.onclick = () => {
      state.scanMode = btn.dataset.mode;
      $$(".mode-btn").forEach((b) => b.classList.toggle("active", b === btn));
    };
  });

  $("#start-cam-btn").onclick = startCamera;
  $("#stop-cam-btn").onclick = stopCamera;

  $("#manual-barcode-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = $("#manual-barcode-input").value;
    $("#manual-barcode-input").value = "";
    handleBarcode(val);
  });

  // Receipt OCR flow (uses on-device ML Kit + spatial line parser on Android; server fallback on web)
  const RECEIPT_SKIP = [
    /\b(sub\s*t[o0]t[aei1l]l|t[o0]t[aei1l]l|t[a4]x|sales\s*tax|balance|change|cash|tender|amount\s*due|payment\s*amount|cash\s*back)\b/i,
    /\b(visa|mastercard|amex|discover|debit|credit|eft|chip|auth|approval|aid|tvr|tsi|contactless|card\s*#)\b/i,
    /\b(thank\s*you|welcome|store\s*#|cashier|register|terminal|trans|receipt|member|rewards|savings|you\s*saved|sale\s*savings)\b/i,
    /\b(points|earned|available|items\s*sold|price\s+you\s+pay|for\s+u\s+questions|return\s*policy|survey|www\.|http|\.com|tel:|phone|fax|order\s*#|ref\s*#)\b/i,
    /^\s*(grocery|produce|dairy|meat|bakery|deli|frozen|albertsons|walmart|kroger|target|heb|costco)\s*$/i,
    /^\s*[\d\s\-/:\.#*%]+$/,
    /\d{1,2}\/\d{1,2}\/\d{2,4}/,
    /\d{1,2}:\d{2}\s*(am|pm)?/i,
    /x{4,}|\*{4,}/i,
  ];

  const RECEIPT_ABBREV = [
    [/\bRB\b/gi, "Red Bull"],
    [/\bSGR\b/gi, "Sugar"],
    [/\bSF\b/gi, "Sugarfree"],
    [/\bSugar\s+Fee\b/gi, "Sugar Free"],
    [/\bWil0\b/gi, "Wild"],
    [/\bWNTR\b/gi, "Winter"],
    [/\bWTRMLN\b/gi, "Watermelon"],
    [/\bSTRWBRY\b/gi, "Strawberry"],
    [/\bTROP\b/gi, "Tropical"],
    [/\bAMB(ER)?\b/gi, "Amber"],
    [/\bGV\b/gi, "Great Value"],
    [/\bORG\b/gi, "Organic"],
    [/\bMLK\b/gi, "Milk"],
    [/\bCHKN\b/gi, "Chicken"],
    [/\bBRST\b/gi, "Breast"],
    [/\bPT\b/gi, "Paper Towels"],
    [/\bTP\b/gi, "Toilet Paper"],
  ];

  function editDistance(a, b) {
    if (Math.abs(a.length - b.length) > 2) return 3;
    const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
    for (let j = 1; j <= b.length; j++) {
      let prev = dp[0];
      dp[0] = j;
      for (let i = 1; i <= a.length; i++) {
        const tmp = dp[i];
        dp[i] = Math.min(dp[i] + 1, dp[i - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = tmp;
      }
    }
    return dp[a.length];
  }

  function isFooterStopLine(ln) {
    const words = ln.toLowerCase().replace(/[^a-z\s]/g, " ").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    const stopWords = ["subtotal", "total", "tax", "balance", "payment", "change"];
    const first = words[0];
    return stopWords.some((sw) => first === sw || (first.length >= 4 && editDistance(first, sw) <= 1));
  }

  function parseReceiptLinesLocally(lines) {
    const items = [];
    let pendingQty = null;
    const byBarcode = new Map(state.items.filter((i) => i.barcode).map((i) => [i.barcode, i]));

    for (const raw of lines) {
      const ln = String(raw || "").trim();
      if (ln.length < 3) continue;
      // Stop parsing once we hit the Subtotal / Tax / Total footer after reading at least 1 item
      if (items.length > 0 && isFooterStopLine(ln)) break;
      if (RECEIPT_SKIP.some((p) => p.test(ln))) continue;

      const mAt = ln.match(/(\d+)\s*@\s*\$?\d+\.\d{2}/);
      if (mAt && !/[A-Za-z]{3,}/.test(ln)) {
        const q = Math.max(1, Math.min(99, Number(mAt[1]) || 1));
        if (items.length && items[items.length - 1].quantity === 1) {
          items[items.length - 1].quantity = q;
        } else {
          pendingQty = q;
        }
        continue;
      }

      // Match 1 or 2 trailing prices (e.g. "3.59  2.99 T" on Albertsons/Kroger receipts)
      const mPrice = ln.match(/^(.*?)\s+(?:(?:\$?\s*-?\d+\.\d{2})\s*[A-Za-z]?\s*){1,2}$/);
      if (!mPrice) continue;
      if (/-\d+\.\d{2}/.test(ln)) continue;
      let body = mPrice[1].trim();

      let qty = pendingQty || 1;
      pendingQty = null;
      const mQty = body.match(/^\s*(\d+)\s*(?:x|X|@|\*)\s+(.+)$/);
      if (mQty) {
        qty = Math.max(1, Math.min(99, Number(mQty[1]) || 1));
        body = mQty[2].trim();
      }

      // Extract leading 6-14 char UPC/SKU (tolerates OCR digit lookalikes like G->6, O->0, I/l->1, S->5, B->8)
      let receiptBarcode = "";
      const mLeadTok = body.match(/^\s*([A-Za-z0-9|-]{6,16})\s+(.+)$/);
      if (mLeadTok) {
        const tok = mLeadTok[1].replace(/-/g, "");
        const digitCount = (tok.match(/\d/g) || []).length;
        if (tok.length >= 6 && tok.length <= 14 && digitCount >= Math.ceil(tok.length * 0.75)) {
          const fixed = tok
            .replace(/[Gg]/g, "6")
            .replace(/[OoDQ]/g, "0")
            .replace(/[Il|]/g, "1")
            .replace(/[Ss]/g, "5")
            .replace(/[B]/g, "8")
            .replace(/[Zz]/g, "2")
            .replace(/\D/g, "");
          if (fixed.length >= 6 && fixed.length <= 14) {
            receiptBarcode = fixed;
            body = mLeadTok[2];
          }
        }
      }
      if (!receiptBarcode) {
        const mSku = body.match(/^\s*([\d][\d\s-]{5,15}[\d])\s+(.+)$/);
        if (mSku) {
          const digits = mSku[1].replace(/\D/g, "");
          if (digits.length >= 6 && digits.length <= 14) {
            receiptBarcode = digits;
            body = mSku[2];
          }
        }
      }

      body = body.replace(/^\s*\d{4,14}\s+/, "").replace(/\b\d{6,14}\b/g, "");
      body = body.replace(/[^A-Za-z0-9\s&'/%.-]/g, " ").replace(/\s+/g, " ").trim();
      if (body.length < 2 || !/[A-Za-z]{2,}/.test(body)) continue;
      if (body === body.toUpperCase() && body.length > 3) {
        body = body.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
      }
      for (const [re, rep] of RECEIPT_ABBREV) {
        body = body.replace(re, rep);
      }

      // 1. Exact barcode match first (100% deterministic!)
      let matched = receiptBarcode ? (byBarcode.get(receiptBarcode) || null) : null;
      // 2. Fallback to fuzzy token match
      if (!matched) {
        const qTokens = new Set(body.toLowerCase().match(/[a-z0-9]+/g) || []);
        let best = null;
        let bestScore = 0;
        for (const cand of state.items) {
          const cTokens = new Set(cand.name.toLowerCase().match(/[a-z0-9]+/g) || []);
          let inter = 0;
          qTokens.forEach((t) => { if (cTokens.has(t)) inter++; });
          const score = inter / Math.max(qTokens.size + cTokens.size - inter, 1);
          if (score > bestScore) { bestScore = score; best = cand; }
        }
        matched = bestScore >= 0.45 ? best : null;
      }

      items.push({
        checked: true,
        name: matched ? matched.name : body,
        quantity: qty,
        barcode: receiptBarcode,
        matched_item_id: matched ? matched.id : null,
      });
    }
    return items;
  }

  window.__onNativeReceiptLines = (jsonStr) => {
    try {
      const lines = JSON.parse(jsonStr);
      // Instant (<10ms) on-device UPC + fuzzy-stop parser — no waiting on slow server LLM cold-starts
      state.receiptRows = parseReceiptLinesLocally(lines);
      if (!state.receiptRows.length) {
        $("#receipt-status").textContent = "No line items detected on-device. You can add rows manually below.";
      } else {
        $("#receipt-status").textContent = `Found ${state.receiptRows.length} items. Review and confirm below.`;
      }
      renderReceiptRows();
      $("#receipt-review").classList.remove("hidden");
    } catch (err) {
      $("#receipt-status").textContent = `Parse error: ${err.message}`;
    }
  };

  window.__onNativeReceiptError = (msg) => {
    $("#receipt-status").textContent = msg || "Could not read receipt";
  };

  const hasNativeReceipt = Boolean(window.PantryNative && typeof window.PantryNative.snapReceipt === "function");
  if (hasNativeReceipt) {
    $("#receipt-web-actions").classList.add("hidden");
    $("#receipt-native-actions").classList.remove("hidden");
  }

  $("#receipt-dropzone").addEventListener("click", (e) => {
    if (hasNativeReceipt) {
      e.preventDefault();
      $("#receipt-status").textContent = "Opening camera...";
      $("#receipt-review").classList.add("hidden");
      window.PantryNative.snapReceipt();
    }
  });

  $("#receipt-snap-btn").addEventListener("click", () => {
    $("#receipt-status").textContent = "Opening camera...";
    $("#receipt-review").classList.add("hidden");
    window.PantryNative.snapReceipt();
  });

  $("#receipt-pick-btn").addEventListener("click", () => {
    $("#receipt-status").textContent = "Opening gallery...";
    $("#receipt-review").classList.add("hidden");
    window.PantryNative.pickReceipt();
  });

  $("#receipt-file").addEventListener("change", () => {
    const file = $("#receipt-file").files[0];
    const zone = $("#receipt-dropzone");
    if (file) {
      zone.classList.add("has-file");
      $("#receipt-file-label").textContent = file.name;
      $("#receipt-file-sub").textContent = `${Math.max(1, Math.round(file.size / 1024))} KB • Tap to change`;
    } else {
      zone.classList.remove("has-file");
      $("#receipt-file-label").textContent = "Snap or choose a receipt photo";
      $("#receipt-file-sub").textContent = "JPG, PNG, or HEIC";
    }
  });

  $("#receipt-scan-btn").addEventListener("click", async () => {
    if (window.PantryNative && typeof window.PantryNative.scanReceipt === "function") {
      $("#receipt-status").textContent = "Scanning receipt on-device...";
      $("#receipt-review").classList.add("hidden");
      window.PantryNative.scanReceipt();
      return;
    }
    const file = $("#receipt-file").files[0];
    if (!file) { toast("Pick or snap a receipt photo first"); return; }
    $("#receipt-status").textContent = "Reading receipt...";
    $("#receipt-review").classList.add("hidden");
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await api("/api/receipt/parse", { method: "POST", body: fd });
      state.receiptRows = (res.items || []).map((it) => ({
        checked: true,
        name: it.matched_item_name || it.name,
        quantity: it.quantity || 1,
        matched_item_id: it.matched_item_id || null,
      }));
      const via = res.engine === "vision" ? " (local vision model)" : " (Tesseract OCR)";
      if (!state.receiptRows.length) {
        $("#receipt-status").textContent = `No line items detected${via}. You can still add rows manually below.`;
      } else {
        $("#receipt-status").textContent = `Found ${state.receiptRows.length} items${via}. Review and confirm below.`;
      }
      renderReceiptRows();
      $("#receipt-review").classList.remove("hidden");
    } catch (err) {
      $("#receipt-status").textContent = err.message;
    }
  });

  $("#receipt-add-row").onclick = () => {
    state.receiptRows.push({ checked: true, name: "", quantity: 1, matched_item_id: null });
    renderReceiptRows();
  };

  $("#receipt-cancel-btn").onclick = () => {
    state.receiptRows = [];
    $("#receipt-review").classList.add("hidden");
    $("#receipt-status").textContent = "";
  };

  $("#receipt-commit-btn").addEventListener("click", async () => {
    const entries = [];
    $$("#receipt-rows .receipt-row").forEach((rowEl) => {
      if (!rowEl.querySelector(".r-check").checked) return;
      const idx = Number(rowEl.dataset.idx);
      const name = rowEl.querySelector(".r-name").value.trim();
      const qty = Math.max(1, Number(rowEl.querySelector(".r-qty").value) || 1);
      const matchVal = rowEl.querySelector(".r-match").value;
      const barcode = (state.receiptRows[idx] && state.receiptRows[idx].barcode) || "";
      if (!name && !matchVal) return;
      entries.push({
        name: name || "Item",
        quantity: qty,
        barcode,
        matched_item_id: matchVal ? Number(matchVal) : null,
      });
    });
    if (!entries.length) { toast("No items checked"); return; }
    try {
      const res = await api("/api/receipt/commit", { method: "POST", body: { entries } });
      toast(`Added ${res.applied_count} items from receipt!`);
      $("#receipt-review").classList.add("hidden");
      $("#receipt-status").textContent = `Restocked ${res.applied_count} items.`;
      $("#receipt-file").value = "";
      $("#receipt-dropzone").classList.remove("has-file");
      $("#receipt-file-label").textContent = "Snap or choose a receipt photo";
      $("#receipt-file-sub").textContent = "JPG, PNG, or HEIC";
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Family admin actions
  $("#gen-invite-btn").addEventListener("click", async () => {
    try {
      await api("/api/invites", { method: "POST" });
      await refreshMembers();
      toast("Invite code created");
    } catch (err) {
      toast(err.message);
    }
  });

  $("#invites-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-copy]");
    if (!btn) return;
    navigator.clipboard.writeText(btn.dataset.copy).then(() => toast("Invite link copied"));
  });

  $("#members-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-del-member]");
    if (!btn) return;
    if (btn.dataset.armed !== "1") {
      btn.dataset.armed = "1";
      btn.textContent = "Confirm?";
      return;
    }
    try {
      await api(`/api/members/${btn.dataset.delMember}`, { method: "DELETE" });
      toast("Member removed");
      await refreshMembers();
    } catch (err) {
      toast(err.message);
    }
  });

  $("#add-member-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/members", {
        method: "POST",
        body: { username: $("#mem-user").value, password: $("#mem-pass").value },
      });
      $("#mem-user").value = "";
      $("#mem-pass").value = "";
      toast("Member added");
      await refreshMembers();
    } catch (err) {
      toast(err.message);
    }
  });

  $("#logout-btn").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    clearLocalAuthSession();
    if ($("#login-user")) $("#login-user").value = "";
    if ($("#login-pass")) $("#login-pass").value = "";
    showAuth("login");
  });

  boot().catch((err) => {
    console.error(err);
    toast(err.message);
  });
})();
