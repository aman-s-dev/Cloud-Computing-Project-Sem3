const http = require("http");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { MongoClient, ObjectId } = require("mongodb");
const config = require("./config");

const PORT = Number(process.env.PORT || 3000);
const ROLL_NO = process.env.ROLL_NO || "2500321530025";
let db;
let client;

const tenants = [
  { id: "student-a", name: "Aman Shukla", role: "tenant" },
  { id: "student-b", name: "Akshit Satti", role: "tenant" },
  { id: "student-c", name: "Anuj Kumar", role: "tenant" },
  { id: "admin", name: "Cloud Administrator", role: "admin" },
];

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
  });
}

function auth(req) {
  const tenantId = req.headers["x-tenant-id"];
  const password = req.headers["x-password"];
  if (!tenantId) return null;
  const tenant = tenants.find((item) => item.id === tenantId);
  if (!tenant) return null;
  if (tenant.role === "admin") {
    return password === (process.env.ADMIN_PASSWORD || "admin") ? tenant : null;
  }
  return password === (process.env.TENANT_PASSWORD || "tenant") ? tenant : null;
}

function requireAuth(req, res, roles) {
  const user = auth(req);
  if (!user || (roles && !roles.includes(user.role))) {
    json(res, 401, { error: "Authentication required or insufficient role" });
    return null;
  }
  return user;
}

function now() {
  return new Date();
}

function currentCommit() {
  if (process.env.COMMIT_SHA) return process.env.COMMIT_SHA;
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: path.resolve(__dirname, ".."),
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

function toObjectId(id) {
  try {
    return new ObjectId(id);
  } catch {
    return null;
  }
}

async function seedDatabase() {
  const settings = db.collection("settings");
  const hosts = db.collection("hosts");
  const hostCount = await hosts.countDocuments();
  console.log("DEBUG DB:", { dbName: db.databaseName, hostCount, physicalHosts: config.physicalHosts });
  if (hostCount === 0) {
    const hostDocs = Array.from({ length: config.physicalHosts }, (_, index) => ({
      name: `Host-${index + 1}`,
      physicalCores: config.coresPerHost,
      physicalRamGb: config.ramPerHostGb,
      virtualCpuCapacity: config.coresPerHost * config.cpuOvercommit,
      ramCapacityGb: config.ramPerHostGb,
      poweredOn: true,
      createdAt: now(),
    }));
    console.log("Seeding hosts:", { dbName: db.databaseName, physicalHosts: config.physicalHosts, hostDocsCount: hostDocs.length });
    if (hostDocs.length>0){
        await hosts.insertMany(hostDocs);
    }
  }
  await settings.updateOne(
    { key: "placementPolicy" },
    { $setOnInsert: { key: "placementPolicy", value: config.defaultPlacementPolicy } },
    { upsert: true }
  );
  for (const tenant of tenants.filter((item) => item.role === "tenant")) {
    await db.collection("tenants").updateOne(
      { id: tenant.id },
      { $setOnInsert: tenant },
      { upsert: true }
    );
  }
}

async function getHostUsage(hostId) {
  const hosts = db.collection("hosts");
  const vms = db.collection("vms");
  const objectId = toObjectId(hostId);
  if (!objectId) return null;
  const host = await hosts.findOne({ _id: objectId });
  if (!host) return null;
  const running = await vms
    .find({ hostId: String(hostId), status: "Running" })
    .toArray();
  const usedVcpu = running.reduce((sum, vm) => sum + Number(vm.vcpu), 0);
  const usedRam = running.reduce((sum, vm) => sum + Number(vm.ramGb), 0);
  return {
    ...host,
    liveUsedVcpu: usedVcpu,
    liveUsedRamGb: usedRam,
    liveFreeVcpu: host.virtualCpuCapacity - usedVcpu,
    liveFreeRamGb: host.ramCapacityGb - usedRam,
  };
}

async function hostFits(hostId, vcpu, ramGb) {
  const usage = await getHostUsage(hostId);
  if (!usage) return false;
  return usage.liveFreeVcpu >= vcpu && usage.liveFreeRamGb >= ramGb;
}

async function placeVm(vcpu, ramGb) {
  const setting = await db.collection("settings").findOne({ key: "placementPolicy" });
  const policy = setting?.value || config.defaultPlacementPolicy;
  const hosts = await db.collection("hosts").find({ poweredOn: true }).toArray();
  const candidates = [];
  for (const host of hosts) {
    const usage = await getHostUsage(host._id.toString());
    if (usage.liveFreeVcpu >= vcpu && usage.liveFreeRamGb >= ramGb) {
      candidates.push(usage);
    }
  }
  if (!candidates.length) return { host: null, policy };
  if (policy === "first-fit") {
    return { host: candidates[0], policy };
  }
  candidates.sort((a, b) =>
    (a.liveFreeRamGb - ramGb) - (b.liveFreeRamGb - ramGb) ||
    (a.liveFreeVcpu - vcpu) - (b.liveFreeVcpu - vcpu)
  );
  return { host: candidates[0], policy };
}

async function addEvent(vmId, vmName, tenantId, type, details = {}) {
  await db.collection("events").insertOne({
    vmId: String(vmId),
    vmName,
    tenantId,
    type,
    details,
    timestamp: now(),
  });
}

async function billTenant(tenantId) {
  const events = await db.collection("events")
    .find({ tenantId })
    .sort({ timestamp: 1 })
    .toArray();
  let running = null;
  let totalVcpuHours = 0;
  let totalRamHours = 0;
  let runningSeconds = 0;
  for (const event of events) {
    if (event.type === "START") {
      running = running || {};
      running[event.vmId] = { start: event.timestamp, vcpu: event.details.vcpu, ramGb: event.details.ramGb };
    } else if (event.type === "STOP" || event.type === "TERMINATE") {
      const period = running?.[event.vmId];
      if (period) {
        const hours = Math.max(0, (new Date(event.timestamp) - new Date(period.start)) / 3_600_000);
        totalVcpuHours += period.vcpu * hours;
        totalRamHours += period.ramGb * hours;
        runningSeconds += (new Date(event.timestamp) - new Date(period.start)) / 1000;
        delete running[event.vmId];
      }
    }
  }
  const openVmIds = Object.keys(running || {});
  for (const vmId of openVmIds) {
    const period = running[vmId];
    const hours = Math.max(0, (now() - new Date(period.start)) / 3_600_000);
    totalVcpuHours += period.vcpu * hours;
    totalRamHours += period.ramGb * hours;
  }
  return {
    tenantId,
    vcpuHours: Number(totalVcpuHours.toFixed(6)),
    ramGbHours: Number(totalRamHours.toFixed(6)),
    cpuCost: Number((totalVcpuHours * config.billing.vcpuPerHourInr).toFixed(4)),
    ramCost: Number((totalRamHours * config.billing.ramGbPerHourInr).toFixed(4)),
    totalInr: Number(
      (totalVcpuHours * config.billing.vcpuPerHourInr + totalRamHours * config.billing.ramGbPerHourInr).toFixed(4)
    ),
    liveRunningSeconds: Number(runningSeconds.toFixed(2)),
  };
}

async function handleApi(req, res, url) {
  const method = req.method;
  if (method === "GET" && url.pathname === "/health") {
    return json(res, 200, { roll_no: ROLL_NO, problem: 1, commit: currentCommit() });
  }
  if (method === "GET" && url.pathname === "/api/config") {
    return json(res, 200, config);
  }
  if (method === "POST" && url.pathname === "/api/login") {
    const body = await readJson(req);
    const tenant = tenants.find((item) =>
      item.id === body.tenantId &&
      (item.role === "admin"
        ? body.password === (process.env.ADMIN_PASSWORD || "admin")
        : body.password === (process.env.TENANT_PASSWORD || "tenant"))
    );
    if (!tenant) return json(res, 401, { error: "Invalid credentials" });
    return json(res, 200, tenant);
  }

  const user = requireAuth(req, res, null);
  if (!user) return;

  if (method === "GET" && url.pathname === "/api/hosts") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const hosts = await db.collection("hosts").find().sort({ name: 1 }).toArray();
    const result = [];
    for (const host of hosts) {
      const usage = await getHostUsage(host._id.toString());
      result.push(usage);
    }
    return json(res, 200, result);
  }

  if (method === "GET" && url.pathname === "/api/tenants") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const result = [];
    for (const tenant of tenants.filter((item) => item.role === "tenant")) {
      result.push({ ...tenant, bill: await billTenant(tenant.id) });
    }
    return json(res, 200, result);
  }

  if (method === "GET" && url.pathname.startsWith("/api/tenants/") && url.pathname.endsWith("/bill")) {
    const tenantId = decodeURIComponent(url.pathname.split("/")[3]);
    if (user.role !== "admin" && user.id !== tenantId) {
      return json(res, 403, { error: "You can only view your own bill" });
    }
    return json(res, 200, await billTenant(tenantId));
  }

  if (method === "GET" && url.pathname === "/api/vms") {
    const query = user.role === "admin" ? {} : { tenantId: user.id };
    const vms = await db.collection("vms").find(query).sort({ createdAt: -1 }).toArray();
    return json(res, 200, vms);
  }

  if (method === "POST" && url.pathname === "/api/vms") {
    const body = await readJson(req);
    const vcpu = Number(body.vcpu);
    const ramGb = Number(body.ramGb);
    const name = String(body.name || "").trim();
    const tenantId = user.role === "admin" ? String(body.tenantId || "") : user.id;
    const image = config.images.find((item) => item.id === body.imageId);
    if (!name || !tenantId || !vcpu || !ramGb) {
      return json(res, 400, { error: "name, tenantId, vcpu and ramGb are required" });
    }
    if (!Number.isInteger(vcpu) || vcpu < 1 || vcpu > 24) {
      return json(res, 400, { error: "vCPU must be an integer from 1 to 24" });
    }
    if (!Number.isInteger(ramGb) || ramGb < 1 || ramGb > 32) {
      return json(res, 400, { error: "RAM must be an integer from 1 to 32 GB" });
    }
    if (!tenants.some((item) => item.id === tenantId && item.role === "tenant")) {
      return json(res, 400, { error: "Unknown tenant" });
    }
    if (!image) return json(res, 400, { error: "Unknown OS image" });
    const placement = await placeVm(vcpu, ramGb);
    if (!placement.host) {
      const exactHost = await db.collection("hosts").find({ poweredOn: true }).toArray();
      let maxRam = 0;
      for (const host of exactHost) {
        const usage = await getHostUsage(host._id.toString());
        maxRam = Math.max(maxRam, usage.liveFreeRamGb);
      }
      if (exactHost.length) {
        return json(res, 409, { error: `no host has ${ramGb} GB free RAM and enough vCPU` });
      }
      return json(res, 409, { error: "no host is available" });
    }
    const vm = {
      name,
      tenantId,
      vcpu,
      ramGb,
      imageId: image.id,
      imageName: image.name,
      status: "Running",
      hostId: placement.host._id.toString(),
      createdAt: now(),
      updatedAt: now(),
    };
    const inserted = await db.collection("vms").insertOne(vm);
    vm._id = inserted.insertedId;
    await addEvent(inserted.insertedId, name, tenantId, "START", { vcpu, ramGb, hostId: vm.hostId });
    await addEvent(inserted.insertedId, name, tenantId, "CREATE", { hostId: vm.hostId, policy: placement.policy });
    return json(res, 201, vm);
  }

  if (method === "PATCH" && url.pathname.startsWith("/api/vms/")) {
    const id = url.pathname.split("/")[3];
    const objectId = toObjectId(id);
    if (!objectId) return json(res, 400, { error: "Invalid VM id" });
    const vm = await db.collection("vms").findOne({ _id: objectId });
    if (!vm) return json(res, 404, { error: "VM not found" });
    if (user.role !== "admin" && user.id !== vm.tenantId) {
      return json(res, 403, { error: "You can only manage your own VMs" });
    }
    const body = await readJson(req);
    const action = body.action;
    if (action === "stop") {
      if (vm.status === "Stopped") return json(res, 409, { error: "VM is already stopped" });
      if (vm.status === "Terminated") return json(res, 409, { error: "Terminated VM cannot be stopped" });
      await db.collection("vms").updateOne(
        { _id: objectId },
        { $set: { status: "Stopped", updatedAt: now() } }
      );
      await addEvent(id, vm.name, vm.tenantId, "STOP", { vcpu: vm.vcpu, ramGb: vm.ramGb });
      return json(res, 200, { ...vm, status: "Stopped", updatedAt: now() });
    }
    if (action === "start") {
      if (vm.status === "Running") return json(res, 409, { error: "VM is already running" });
      if (vm.status === "Terminated") return json(res, 409, { error: "Terminated VM cannot be started" });
      if (await hostFits(vm.hostId, vm.vcpu, vm.ramGb)) {
        await db.collection("vms").updateOne(
          { _id: objectId },
          { $set: { status: "Running", updatedAt: now() } }
        );
        await addEvent(id, vm.name, vm.tenantId, "START", { vcpu: vm.vcpu, ramGb: vm.ramGb, hostId: vm.hostId });
        return json(res, 200, { ...vm, status: "Running", updatedAt: now() });
      }
      const placement = await placeVm(vm.vcpu, vm.ramGb);
      if (!placement.host) {
        return json(res, 409, { error: `no host has ${vm.ramGb} GB free RAM and enough vCPU` });
      }
      await db.collection("vms").updateOne(
        { _id: objectId },
        { $set: { status: "Running", hostId: placement.host._id.toString(), updatedAt: now() } }
      );
      await addEvent(id, vm.name, vm.tenantId, "START", { vcpu: vm.vcpu, ramGb: vm.ramGb, hostId: placement.host._id.toString(), automaticMigration: true });
      await addEvent(id, vm.name, vm.tenantId, "MIGRATE", { fromHostId: vm.hostId, toHostId: placement.host._id.toString(), reason: "automatic restart" });
      return json(res, 200, { ...vm, status: "Running", hostId: placement.host._id.toString(), updatedAt: now(), automaticMigration: true });
    }
    if (action === "terminate") {
      if (vm.status === "Terminated") return json(res, 409, { error: "VM is already terminated" });
      await db.collection("vms").updateOne(
        { _id: objectId },
        { $set: { status: "Terminated", updatedAt: now() } }
      );
      await addEvent(id, vm.name, vm.tenantId, vm.status === "Running" ? "TERMINATE" : "TERMINATE", { vcpu: vm.vcpu, ramGb: vm.ramGb });
      return json(res, 200, { ...vm, status: "Terminated", updatedAt: now() });
    }
    if (action === "migrate") {
      if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
      if (vm.status !== "Running") return json(res, 409, { error: "Only running VMs can be migrated" });
      const targetId = body.targetHostId;
      if (!targetId || targetId === vm.hostId) return json(res, 400, { error: "A valid target host is required" });
      if (!(await hostFits(targetId, vm.vcpu, vm.ramGb))) {
        const target = await db.collection("hosts").findOne({ _id: new ObjectId(targetId) });
        if (!target) return json(res, 404, { error: "Target host not found" });
        const usage = await getHostUsage(targetId);
        return json(res, 409, { error: `target host has only ${usage.liveFreeVcpu} vCPU and ${usage.liveFreeRamGb} GB RAM free` });
      }
      await db.collection("vms").updateOne(
        { _id: objectId },
        { $set: { hostId: targetId, updatedAt: now() } }
      );
      await addEvent(id, vm.name, vm.tenantId, "MIGRATE", { fromHostId: vm.hostId, toHostId: targetId });
      return json(res, 200, { ...vm, hostId: targetId, updatedAt: now() });
    }
    return json(res, 400, { error: "action must be start, stop, terminate or migrate" });
  }

  if (method === "GET" && url.pathname === "/api/events") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const events = await db.collection("events").find().sort({ timestamp: -1 }).limit(500).toArray();
    return json(res, 200, events);
  }

  if (method === "PATCH" && url.pathname === "/api/admin/policy") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const body = await readJson(req);
    if (!["best-fit", "first-fit"].includes(body.policy)) {
      return json(res, 400, { error: "policy must be best-fit or first-fit" });
    }
    await db.collection("settings").updateOne(
      { key: "placementPolicy" },
      { $set: { key: "placementPolicy", value: body.policy } },
      { upsert: true }
    );
    return json(res, 200, { policy: body.policy });
  }

  if (method === "GET" && url.pathname === "/api/admin/policy") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const setting = await db.collection("settings").findOne({ key: "placementPolicy" });
    return json(res, 200, { policy: setting?.value || config.defaultPlacementPolicy });
  }

  if (method === "POST" && url.pathname === "/api/admin/consolidate") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const hosts = await db.collection("hosts").find().sort({ name: 1 }).toArray();
    for (const host of hosts) {
      await db.collection("hosts").updateOne({ _id: host._id }, { $set: { poweredOn: true } });
    }
    const vms = await db.collection("vms").find({ status: "Running" }).sort({ ramGb: -1 }).toArray();
    let migrated = 0;
    for (const vm of vms) {
      const hostsInOrder = await db.collection("hosts").find({ poweredOn: true }).sort({ name: 1 }).toArray();
      let destination = null;
      for (const host of hostsInOrder) {
        if (host._id.toString() === vm.hostId) continue;
        if (await hostFits(host._id.toString(), vm.vcpu, vm.ramGb)) {
          destination = host;
          break;
        }
      }
      if (destination) {
        await db.collection("vms").updateOne(
          { _id: vm._id },
          { $set: { hostId: destination._id.toString(), updatedAt: now() } }
        );
        await addEvent(vm._id, vm.name, vm.tenantId, "MIGRATE", {
          fromHostId: vm.hostId,
          toHostId: destination._id.toString(),
          reason: "consolidation",
        });
        migrated++;
      }
    }
    const after = await db.collection("hosts").find().sort({ name: 1 }).toArray();
    const usedHostIds = new Set((await db.collection("vms").find({ status: "Running" }).toArray()).map((vm) => vm.hostId));
    let poweredOff = 0;
    for (const host of after) {
      if (!usedHostIds.has(host._id.toString())) {
        await db.collection("hosts").updateOne({ _id: host._id }, { $set: { poweredOn: false } });
        poweredOff++;
      }
    }
    return json(res, 200, { migrated, poweredOff, message: `${migrated} VM(s) packed; ${poweredOff} host(s) powered off` });
  }

  if (method === "POST" && url.pathname === "/api/ai/suggest") {
    if (user.role !== "admin") return json(res, 403, { error: "Admin access required" });
    const body = await readJson(req);
    const prompt = String(body.prompt || "").toLower();
    let vcpu = 2;
    let ramGb = 4;
    let imageId = "ubuntu-24";
    if (/40|40 students|python lab/.test(prompt)) {
      vcpu = 8;
      ramGb = 16;
      imageId = "ubuntu-24";
    } else if (/database|data|server/.test(prompt)) {
      vcpu = 4;
      ramGb = 8;
    } else if (/windows|dotnet|\.net/.test(prompt)) {
      imageId = "windows-server-2022";
    }
    return json(res, 200, { vcpu, ramGb, imageId, source: "rule-based fallback" });
  }

  json(res, 404, { error: "API route not found" });
}

async function serveStatic(req, res, url) {
  const frontendDir = path.resolve(__dirname, "../frontend");
  let relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  relative = path.normalize(relative);
  if (relative.startsWith("..")) return json(res, 403, { error: "Forbidden" });
  const filePath = path.join(frontendDir, relative);
  if (!filePath.startsWith(frontendDir) || !fs.existsSync(filePath)) {
    const index = path.join(frontendDir, "index.html");
    if (fs.existsSync(index)) {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(fs.readFileSync(index));
    }
    return json(res, 404, { error: "Frontend not found" });
  }
  const ext = path.extname(filePath);
  const type = ext === ".html" ? "text/html" : ext === ".css" ? "text/css" : ext === ".js" ? "application/javascript" : "application/octet-stream";
  res.writeHead(200, { "Content-Type": type });
  res.end(fs.readFileSync(filePath));
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is required. NimbusLab does not use browser or process-memory persistence.");
    process.exit(1);
  }
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(process.env.MONGODB_DB || "nimbuslab");
  await seedDatabase();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Tenant-Id, X-Password");
      res.setHeader("Access-Control-Allow-Methods", "GET,PATCH,POST,OPTIONS");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
      if (url.pathname === "/health") return await handleApi(req, res, url);
      return await serveStatic(req, res, url);
    } catch (error) {
      console.error(error);
      json(res, 500, { error: error.message || "Internal server error" });
    }
  });

  server.listen(PORT, () => {
    console.log(`NimbusLab listening on port ${PORT}`);
  });
}

process.on("SIGTERM", async () => {
  if (client) await client.close();
  process.exit(0);
});

main().catch((error) => {
  console.error("NimbusLab startup failed:", error);
  process.exit(1);
});
