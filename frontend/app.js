const state = { user: null, hosts: [], vms: [], policy: "best-fit", config: null };

function headers(extra = {}) {
  return { "Content-Type": "application/json", "X-Tenant-Id": state.user?.id || "", "X-Password": state.user?.password || "", ...extra };
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: headers(options.headers) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status})`);
  return body;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
}

function toast(message, error = false) {
  const element = document.getElementById("toast");
  element.textContent = message;
  element.className = `toast show${error ? " error" : ""}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.className = "toast", 3000);
}

function setView(name) {
  document.querySelectorAll(".view").forEach((view) => view.classList.add("hidden"));
  document.getElementById(`${name}View`)?.classList.remove("hidden");
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === name));
  const labels = { overview: "Overview", virtualMachines: "Virtual machines", hosts: "Physical hosts", billing: "Billing", events: "Event log" };
  document.getElementById("pageTitle").textContent = labels[name];
  if (name === "hosts") renderHosts();
  if (name === "billing") renderBilling();
  if (name === "events") renderEvents();
  if (name === "virtualMachines") renderVms();
}

function applyRoleVisibility() {
  const admin = state.user?.role === "admin";
  document.querySelectorAll(".admin-only").forEach((element) => element.classList.toggle("hidden", !admin));
}

async function loadAll() {
  state.vms = await api("/api/vms");
  if (state.user.role === "admin") {
    state.hosts = await api("/api/hosts");
    state.policy = (await api("/api/admin/policy")).policy;
  } else {
    state.hosts = [];
  }
  document.getElementById("policySelect").value = state.policy;
  renderOverview();
  renderVms();
  applyRoleVisibility();
}

function renderOverview() {
  const running = state.vms.filter((vm) => vm.status === "Running");
  document.getElementById("runningCount").textContent = running.length;
  document.getElementById("cpuCount").textContent = running.reduce((sum, vm) => sum + vm.vcpu, 0);
  document.getElementById("ramCount").textContent = `${running.reduce((sum, vm) => sum + vm.ramGb, 0)} GB`;
  document.getElementById("vmScope").textContent = state.user.role === "admin" ? "Across all tenants" : "Your machines";

  if (state.user.role === "admin") {
    const hostSummary = document.getElementById("hostSummary");
    hostSummary.innerHTML = state.hosts.map((host) => {
      const cpuPct = Math.round((host.liveUsedVcpu / host.virtualCpuCapacity) * 100);
      return `<div class="host-row"><strong>${escapeHtml(host.name)}</strong><div class="bar"><span style="width:${cpuPct}%"></span></div><span>${host.liveUsedVcpu}/${host.virtualCpuCapacity} vCPU</span></div>`;
    }).join("");
  } else {
    document.getElementById("costLabel").textContent = "Your spend";
  }
}

function renderVms() {
  const rows = state.vms.map((vm) => {
    const hostName = state.hosts.find((host) => host._id === vm.hostId)?.name || vm.hostId?.slice(-4) || "-";
    let actions = "";
    if (vm.status === "Running") {
      actions += `<button class="action-button" data-action="stop" data-id="${vm._id}">Stop</button>`;
      actions += `<button class="action-button" data-action="terminate" data-id="${vm._id}">Terminate</button>`;
      if (state.user.role === "admin") actions += `<button class="action-button" data-action="migrate" data-id="${vm._id}">Migrate</button>`;
    } else if (vm.status === "Stopped") {
      actions += `<button class="action-button" data-action="start" data-id="${vm._id}">Start</button>`;
      actions += `<button class="action-button" data-action="terminate" data-id="${vm._id}">Terminate</button>`;
    }
    return `<tr>
      <td><strong>${escapeHtml(vm.name)}</strong></td>
      <td>${escapeHtml(vm.tenantId)}</td>
      <td>${vm.vcpu} vCPU · ${vm.ramGb} GB</td>
      <td>${escapeHtml(vm.imageName)}</td>
      <td>${escapeHtml(hostName)}</td>
      <td><span class="badge ${vm.status.toLowerCase()}">${escapeHtml(vm.status)}</span></td>
      <td>${actions}</td>
    </tr>`;
  }).join("");
  document.getElementById("vmTable").innerHTML = rows || `<tr><td colspan="7">No virtual machines yet.</td></tr>`;
}

function renderHosts() {
  document.getElementById("hostCards").innerHTML = state.hosts.map((host) => `
    <article class="host-card ${host.poweredOn ? "" : "off"}">
      <div class="host-card-top"><div><strong>${escapeHtml(host.name)}</strong><br><small>${host.physicalCores} physical cores · ${host.physicalRamGb} GB RAM</small></div><span class="badge ${host.poweredOn ? "" : "stopped"}">${host.poweredOn ? "Powered on" : "Powered off"}</span></div>
      <div class="resource-list">
        <div><strong>${host.liveUsedVcpu}/${host.virtualCpuCapacity} vCPU</strong><span>${host.liveFreeVcpu} free (1.5x overcommit)</span></div>
        <div><strong>${host.liveUsedRamGb}/${host.ramCapacityGb} GB RAM</strong><span>${host.liveFreeRamGb} GB free</span></div>
      </div>
    </article>
  `).join("");
}

async function renderBilling() {
  const content = document.getElementById("billingContent");
  content.innerHTML = `<p>Loading bill...</p>`;
  try {
    if (state.user.role === "admin") {
      const tenants = await api("/api/tenants");
      content.innerHTML = tenants.map((tenant) => billCard(tenant.name, tenant.bill)).join("");
    } else {
      const bill = await api(`/api/tenants/${encodeURIComponent(state.user.id)}/bill`);
      content.innerHTML = billCard(state.user.name, bill);
    }
  } catch (error) {
    content.innerHTML = `<p>${escapeHtml(error.message)}</p>`;
  }
}

function billCard(name, bill) {
  return `<article class="bill-card">
    <p class="eyebrow">${escapeHtml(name)} · ${escapeHtml(bill.tenantId)}</p>
    <strong>₹${bill.totalInr.toFixed(2)}</strong>
    <div class="resource-list">
      <div><strong>${bill.vcpuHours}</strong><span>vCPU-hours · ₹${bill.cpuCost}</span></div>
      <div><strong>${bill.ramGbHours}</strong><span>RAM GB-hours · ₹${bill.ramCost}</span></div>
    </div>
  </article>`;
}

async function renderEvents() {
  const events = await api("/api/events");
  document.getElementById("eventTable").innerHTML = events.map((event) => `
    <tr><td>${new Date(event.timestamp).toLocaleString()}</td><td>${escapeHtml(event.vmName)}</td><td>${escapeHtml(event.tenantId)}</td><td><span class="badge">${escapeHtml(event.type)}</span></td><td>${escapeHtml(JSON.stringify(event.details))}</td></tr>
  `).join("") || `<tr><td colspan="5">No events yet.</td></tr>`;
}

document.querySelectorAll(".nav-item").forEach((item) => item.addEventListener("click", () => setView(item.dataset.view)));
document.getElementById("logoutButton").addEventListener("click", () => document.getElementById("loginDialog").showModal());

document.getElementById("tenantSelect").addEventListener("change", (event) => {
  document.getElementById("passwordInput").value = event.target.value === "admin" ? "admin" : "tenant";
});

document.getElementById("loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const tenantId = document.getElementById("tenantSelect").value;
    const password = document.getElementById("passwordInput").value;
    const user = await api("/api/login", { method: "POST", body: JSON.stringify({ tenantId, password }) });
    state.user = { ...user, password };
    sessionStorage.setItem("nimbusUser", JSON.stringify(state.user));
    document.getElementById("loginDialog").close();
    await initialize();
  } catch (error) {
    toast(error.message, true);
  }
});

for (const id of ["openCreate", "openCreateFromTable"]) {
  document.getElementById(id).addEventListener("click", () => document.getElementById("createDialog").showModal());
}
document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", () => document.getElementById(button.dataset.close).close()));

document.getElementById("createForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  const body = Object.fromEntries(form.entries());
  body.vcpu = Number(body.vcpu);
  body.ramGb = Number(body.ramGb);
  try {
    await api("/api/vms", { method: "POST", body: JSON.stringify(body) });
    document.getElementById("createDialog").close();
    event.target.reset();
    toast("VM created and placed successfully");
    await loadAll();
  } catch (error) {
    toast(error.message, true);
  }
});

document.getElementById("vmTable").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const id = button.dataset.id;
  try {
    if (button.dataset.action === "migrate") {
      const form = document.getElementById("migrateForm");
      form.elements.vmId.value = id;
      document.getElementById("targetHostSelect").innerHTML = state.hosts.map((host) => `<option value="${host._id}">${escapeHtml(host.name)}</option>`).join("");
      document.getElementById("migrateDialog").showModal();
      return;
    }
    await api(`/api/vms/${id}`, { method: "PATCH", body: JSON.stringify({ action: button.dataset.action }) });
    toast(`VM ${button.dataset.action} completed`);
    await loadAll();
  } catch (error) {
    toast(error.message, true);
  }
});

document.getElementById("migrateForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.target);
  try {
    await api(`/api/vms/${form.get("vmId")}`, { method: "PATCH", body: JSON.stringify({ action: "migrate", targetHostId: form.get("targetHostId") }) });
    document.getElementById("migrateDialog").close();
    toast("VM migrated successfully");
    await loadAll();
  } catch (error) {
    toast(error.message, true);
  }
});

document.getElementById("policySelect").addEventListener("change", async (event) => {
  try {
    await api("/api/admin/policy", { method: "PATCH", body: JSON.stringify({ policy: event.target.value }) });
    toast(`Placement policy changed to ${event.target.value}`);
  } catch (error) {
    toast(error.message, true);
  }
});

document.getElementById("consolidateButton").addEventListener("click", async () => {
  try {
    const result = await api("/api/admin/consolidate", { method: "POST", body: "{}" });
    toast(result.message);
    await loadAll();
  } catch (error) {
    toast(error.message, true);
  }
});

async function initialize() {
  applyRoleVisibility();
  document.querySelectorAll(".nav-item").forEach((item) => {
    if (item.classList.contains("admin-only") && state.user.role !== "admin") item.classList.add("hidden");
  });
  await loadAll();
  setView("overview");
}

async function boot() {
  const saved = sessionStorage.getItem("nimbusUser");
  if (saved) state.user = JSON.parse(saved);
  try {
    await fetch("/health").then((response) => response.json()).then(() => {
      document.getElementById("healthStatus").textContent = "All systems operational";
    });
    state.config = await api("/api/config");
    document.getElementById("imageSelect").innerHTML = state.config.images.map((image) => `<option value="${image.id}">${escapeHtml(image.name)}</option>`).join("");
  } catch (error) {
    document.getElementById("healthStatus").textContent = "Service unavailable";
  }
  if (!state.user) {
    document.getElementById("loginDialog").showModal();
  } else {
    await initialize();
  }
}

boot();
