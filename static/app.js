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

  const isNative = Boolean(
    window.PANTRY_NATIVE ||
    location.hostname === "appassets.androidplatform.net" ||
    location.protocol === "pantry:" ||
    location.protocol === "capacitor:"
  );

  const state = {
    mode: isNative ? (localStorage.getItem("pantry_mode") || "") : "server", // "" | "server" | "local"
    serverUrl: isNative ? (localStorage.getItem("pantry_server_url") || "").replace(/\/+$/, "") : "",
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
    filter: "all",
    search: "",
    scanMode: "cart",
    scanner: null,
    lastScanCode: "",
    lastScanAt: 0,
    receiptRows: [],
    sse: null,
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
    const shortage = Math.max(0, minQ - qty);
    return {
      ...it,
      quantity: qty,
      min_quantity: minQ,
      manual_list: manual,
      in_cart: Boolean(it.in_cart),
      cart_qty: Number(it.cart_qty) || 0,
      on_list: shortage > 0 || manual,
      low_stock: shortage > 0,
      needed: shortage > 0 ? shortage : (manual ? 1 : 0),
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
      const sorted = [...db.items].sort((a, b) => a.name.localeCompare(b.name)).map(enrichLocalItem);
      return Promise.resolve({ items: sorted, activity: db.activity });
    }
    if (path === "/api/members" && method === "GET") {
      return Promise.resolve({
        members: [{ id: 1, username: "this-phone", display_name: "This Phone (Offline)", role: "admin" }],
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
    const mId = path.match(/^\/api\/items\/(\d+)(\/adjust|\/mark-out)?$/);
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
        if (delta > 0 && it.quantity >= it.min_quantity) it.manual_list = false;
        it.updated_at = now;
        log(`${delta > 0 ? "Restocked" : "Used"} ${it.name} -> ${it.quantity}`);
        saveLocalDb(db);
        return Promise.resolve({ item: enrichLocalItem(it) });
      }
      if (sub === "/mark-out") {
        it.quantity = 0;
        it.min_quantity = Math.max(1, Number(it.min_quantity) || 1);
        it.updated_at = now;
        log(`Marked ${it.name} as out`);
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
        let it = e.matched_item_id ? db.items.find((x) => x.id === e.matched_item_id) : null;
        if (!it) it = db.items.find((x) => x.name.toLowerCase() === String(e.name).toLowerCase());
        if (it) {
          it.quantity += Number(e.quantity) || 1;
          it.in_cart = false; it.cart_qty = 0; it.manual_list = false;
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
            barcode: "",
            manual_list: false,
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

  async function api(path, opts = {}) {
    if (state.mode === "local") {
      return localApi(path, opts);
    }
    const headers = opts.body instanceof FormData ? {} : { "Content-Type": "application/json" };
    if (state.token) {
      headers["Authorization"] = `Bearer ${state.token}`;
    }
    const url = (state.serverUrl || "") + path;
    const res = await fetch(url, {
      credentials: state.serverUrl ? "omit" : "same-origin",
      headers,
      ...opts,
      body:
        opts.body && !(opts.body instanceof FormData)
          ? JSON.stringify(opts.body)
          : opts.body,
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { detail: text }; }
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

  // ---------- Boot & Auth ----------
  async function boot() {
    if (!isNative && "serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
    populateSelects();

    if (isNative) {
      $("#change-server-btn").classList.remove("hidden");
      if (!state.mode) {
        showAuth("connect");
        return;
      }
      if (state.mode === "local") {
        state.householdName = "My Phone Pantry";
        state.user = { id: 1, username: "this-phone", display_name: "Offline Mode", role: "member" };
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
      showAuth("setup");
      return;
    }
    if (!st.user) {
      if (inviteCode) {
        $("#join-code").value = inviteCode;
        showAuth("join");
      } else {
        showAuth("login");
      }
      return;
    }

    state.user = st.user;
    enterApp();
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
      $("#server-url").value = state.serverUrl || "";
      $("#auth-title").textContent = "Pantry";
      $("#auth-sub").textContent = "Connect to a self-hosted server or run locally on this phone.";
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
    $("#user-label").textContent =
      state.mode === "local" ? "On-device (offline)" : `${state.user.display_name} (${state.user.role})`;
    $("#admin-panel").classList.toggle("hidden", state.mode === "local" || state.user.role !== "admin");
    $("#connection-panel").classList.toggle("hidden", !isNative);
    $("#logout-btn").classList.toggle("hidden", state.mode === "local");
    if (isNative) {
      $("#connection-desc").textContent =
        state.mode === "local"
          ? "Running locally on this phone. Data stays on this device."
          : `Connected to ${state.serverUrl}`;
    }
    await Promise.all([refreshItems(), refreshMembers()]);
    if (state.mode !== "local") connectSSE();
    setTab(state.tab);
  }

  function connectSSE() {
    if (state.sse) state.sse.close();
    const dot = $("#live-dot");
    const base = state.serverUrl || "";
    const qs = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
    const es = new EventSource(`${base}/api/events${qs}`);
    state.sse = es;
    es.onopen = () => dot.classList.remove("off");
    es.onerror = () => dot.classList.add("off");
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.event === "items_updated") refreshItems();
        if (msg.event === "member_updated") refreshMembers();
      } catch {}
    };
  }

  async function refreshItems() {
    const data = await api("/api/items");
    state.items = data.items || [];
    state.activity = data.activity || [];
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
    [$("#desk-shop-badge"), $("#mob-shop-badge")].forEach((b) => {
      b.textContent = count;
      b.classList.toggle("empty", count === 0);
    });
  }

  function renderChips() {
    const outCount = state.items.filter((i) => i.on_list).length;
    const usedCats = Array.from(new Set(state.items.map((i) => i.category))).sort();
    const chips = [
      { id: "all", label: `All (${state.items.length})` },
      { id: "low", label: `Out / Low (${outCount})` },
      ...usedCats.map((c) => ({ id: `cat:${c}`, label: c })),
    ];
    $("#inv-chips").innerHTML = chips
      .map(
        (c) =>
          `<button class="chip ${state.filter === c.id ? "active" : ""}" data-filter="${esc(c.id)}">${esc(c.label)}</button>`
      )
      .join("");
  }

  function renderInventory() {
    const q = state.search.trim().toLowerCase();
    const list = state.items.filter((item) => {
      if (state.filter === "low" && !item.on_list) return false;
      if (state.filter.startsWith("cat:") && item.category !== state.filter.slice(4)) return false;
      if (q) {
        const hay = `${item.name} ${item.category} ${item.location} ${item.barcode} ${item.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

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
        const cls = item.quantity === 0 ? "out" : item.low_stock ? "low" : "";
        let pill = `<span class="pill ok">In stock</span>`;
        if (item.quantity === 0) pill = `<span class="pill out">Out • On list</span>`;
        else if (item.low_stock) pill = `<span class="pill low">Low (min ${item.min_quantity}) • On list</span>`;
        else if (item.manual_list) pill = `<span class="pill cart">On list</span>`;

        const unitTxt = item.unit ? ` ${esc(item.unit)}` : "";
        const bcTxt = item.barcode ? `<span>🔖 ${esc(item.barcode)}</span>` : "";

        return `
        <div class="item-card ${cls}" data-id="${item.id}">
          <div class="item-info" data-action="edit">
            <div class="item-name">${esc(item.name)} ${pill}</div>
            <div class="item-meta">
              <span>${esc(item.category)}</span>
              <span>• ${esc(item.location)}</span>
              ${item.unit ? `<span>• ${item.quantity}${unitTxt}</span>` : ""}
              ${bcTxt}
            </div>
          </div>
          <div class="item-actions">
            <div class="stepper">
              <button data-action="dec" aria-label="Decrease">−</button>
              <span>${item.quantity}</span>
              <button data-action="inc" aria-label="Increase">+</button>
            </div>
            ${
              item.quantity > 0
                ? `<button class="danger small" data-action="out">Out</button>`
                : ""
            }
          </div>
        </div>`;
      })
      .join("");
  }

  function renderShopping() {
    const toBuy = state.items.filter((i) => i.on_list && !i.in_cart);
    const inCart = state.items.filter((i) => i.in_cart);

    $("#checkout-bar").classList.toggle("hidden", inCart.length === 0);
    $("#checkout-count").textContent = `${inCart.length} item${inCart.length === 1 ? "" : "s"} in cart`;

    $("#shop-to-buy-head").classList.toggle("hidden", toBuy.length === 0);
    $("#shop-to-buy-count").textContent = toBuy.length;
    $("#shop-cart-head").classList.toggle("hidden", inCart.length === 0);
    $("#shop-cart-count").textContent = inCart.length;
    $("#shop-empty").classList.toggle("hidden", toBuy.length > 0 || inCart.length > 0);

    $("#shop-to-buy").innerHTML = toBuy
      .map(
        (item) => `
      <div class="item-card ${item.quantity === 0 ? "out" : "low"}" data-id="${item.id}">
        <button class="check-btn" data-action="cart-on" title="Put in cart"></button>
        <div class="item-info" data-action="edit">
          <div class="item-name">${esc(item.name)} <span class="pill ${item.quantity === 0 ? "out" : "low"}">Need ${item.needed}</span></div>
          <div class="item-meta">
            <span>${esc(item.category)}</span>
            <span>• ${item.quantity} in stock</span>
            <span>• ${esc(item.location)}</span>
          </div>
        </div>
        <div class="item-actions">
          <button class="small" data-action="quick-restock">+${item.needed} Stock</button>
        </div>
      </div>`
      )
      .join("");

    $("#shop-cart").innerHTML = inCart
      .map(
        (item) => `
      <div class="item-card in-cart" data-id="${item.id}">
        <button class="check-btn checked" data-action="cart-off" title="Remove from cart">✓</button>
        <div class="item-info" data-action="edit">
          <div class="item-name" style="text-decoration:line-through">${esc(item.name)}</div>
          <div class="item-meta"><span>Buying ${item.cart_qty} • ${esc(item.category)}</span></div>
        </div>
        <div class="item-actions">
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
        const base = state.serverUrl || location.origin;
        const url = `${base}/?invite=${inv.code}`;
        return `
        <div class="invite-box">
          <span>${esc(inv.code)}</span>
          <button class="small" data-copy="${esc(url)}">Copy Link</button>
        </div>`;
      })
      .join("");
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
    $("#f-cat").innerHTML = state.categories
      .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
      .join("");
    $("#f-loc").innerHTML = state.locations
      .map((l) => `<option value="${esc(l)}">${esc(l)}</option>`)
      .join("");
  }

  function openItemModal(item = null, prefill = {}) {
    $("#modal-title").textContent = item ? "Edit Item" : "Add Item";
    $("#f-id").value = item ? item.id : "";
    $("#f-name").value = item ? item.name : prefill.name || "";
    $("#f-cat").value = item ? item.category : prefill.category || "Groceries";
    $("#f-loc").value = item ? item.location : prefill.location || "Pantry";
    $("#f-qty").value = item ? item.quantity : prefill.quantity ?? 1;
    $("#f-min").value = item ? item.min_quantity : prefill.min_quantity ?? 1;
    $("#f-unit").value = item ? item.unit : prefill.unit || "";
    $("#f-barcode").value = item ? item.barcode : prefill.barcode || "";
    $("#f-notes").value = item ? item.notes : prefill.notes || "";
    $("#f-delete").classList.toggle("hidden", !item);
    $("#item-modal").classList.remove("hidden");
    $("#f-name").focus();
  }

  function closeItemModal() {
    $("#item-modal").classList.add("hidden");
  }

  // ---------- Barcode Scanner ----------
  async function startCamera() {
    if (typeof Html5Qrcode === "undefined") {
      toast("Barcode library failed to load");
      return;
    }
    const readerEl = $("#barcode-reader");
    readerEl.classList.remove("hidden");
    $("#start-cam-btn").classList.add("hidden");
    $("#stop-cam-btn").classList.remove("hidden");

    try {
      state.scanner = new Html5Qrcode("barcode-reader");
      await state.scanner.start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 260, height: 140 } },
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

  // ---------- Event Listeners ----------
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
    if (state.sse) state.sse.close();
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

  $("#inv-chips").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-filter]");
    if (!btn) return;
    state.filter = btn.dataset.filter;
    renderChips();
    renderInventory();
  });

  $("#add-item-btn").onclick = () => openItemModal();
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
      location: $("#f-loc").value,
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
      closeItemModal();
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  $("#f-delete").addEventListener("click", async () => {
    const id = $("#f-id").value;
    if (!id || !confirm("Delete this item from inventory?")) return;
    try {
      await api(`/api/items/${id}`, { method: "DELETE" });
      closeItemModal();
      toast("Item deleted");
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Inventory & Shopping card actions
  document.addEventListener("click", async (e) => {
    const actionEl = e.target.closest("[data-action]");
    if (!actionEl) return;
    const card = actionEl.closest("[data-id]");
    if (!card) return;
    const id = Number(card.dataset.id);
    const item = state.items.find((i) => i.id === id);
    if (!item) return;

    const act = actionEl.dataset.action;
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
        toast(`${item.name} marked out → added to shopping list`);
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
      } else if (act === "quick-restock") {
        await api(`/api/items/${id}/adjust`, { method: "POST", body: { delta: item.needed || 1 } });
        toast(`Restocked ${item.name}`);
      }
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  // Shopping quick-add & checkout
  $("#quick-add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("#quick-add-input").value.trim();
    if (!name) return;
    try {
      await api("/api/shopping/quick-add", { method: "POST", body: { name } });
      $("#quick-add-input").value = "";
      toast(`Added ${name} to shopping list`);
      await refreshItems();
    } catch (err) {
      toast(err.message);
    }
  });

  $("#shop-scan-btn").onclick = () => {
    setTab("scan");
    $("#sub-barcode-btn").click();
  };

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

  // Receipt OCR flow
  $("#receipt-scan-btn").addEventListener("click", async () => {
    const file = $("#receipt-file").files[0];
    if (!file) { toast("Pick or snap a receipt photo first"); return; }
    $("#receipt-status").textContent = "Reading receipt locally with Tesseract OCR...";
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
      if (!state.receiptRows.length) {
        $("#receipt-status").textContent = "No line items detected. You can still add rows manually below.";
      } else {
        $("#receipt-status").textContent = `Found ${state.receiptRows.length} items. Uncheck anything you don't want and confirm.`;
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
      const name = rowEl.querySelector(".r-name").value.trim();
      const qty = Math.max(1, Number(rowEl.querySelector(".r-qty").value) || 1);
      const matchVal = rowEl.querySelector(".r-match").value;
      if (!name && !matchVal) return;
      entries.push({
        name: name || "Item",
        quantity: qty,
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
    if (!btn || !confirm("Remove this member?")) return;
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
    if (state.sse) state.sse.close();
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    state.user = null;
    state.token = "";
    localStorage.removeItem("pantry_token");
    showAuth("login");
  });

  boot().catch((err) => {
    console.error(err);
    toast(err.message);
  });
})();
