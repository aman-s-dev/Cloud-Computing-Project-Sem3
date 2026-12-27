# NimbusLab

## 1. Project overview

NimbusLab — Aman Shukla — 2500321530025 — Problem 1 — A simulated IaaS console for provisioning, placing, measuring and billing virtual machines.

'''Hosted on Render's free tier — please allow 30–60 seconds for the initial cold start if the service is waking up.'''

## 2. System parameters

Every parameter is centralized in `backend/config.js`.

| Parameter | Value |
|---|---|
| Physical hosts | 4 |
| Per-host capacity | 16 physical cores, 32 GB RAM |
| CPU overcommit | 1.5 (24 vCPU per host) |
| RAM overcommit | None |
| Default placement | Best-Fit; administrators can switch to First-Fit |
| Billing | ₹3 per vCPU-hour, ₹0.50 per GB-hour |
| OS catalogue | Ubuntu 24.04, Debian 12, Rocky Linux 9, Windows Server 2022 |

## 3. Technical architecture

The architecture diagram is in `docs/architecture.png`.

- **Frontend:** Vanilla HTML, CSS and JavaScript. Deployed as static files, typically on Vercel or Netlify. It is a SaaS-style browser interface for the IaaS system.
- **Backend:** Node.js HTTP API in `backend/server.js`, deployable on Render or Azure App Service. The API implements IaaS provisioning and lifecycle operations.
- **Database:** MongoDB Atlas M0 stores hosts, settings, VMs, tenants and event records. MongoDB is used instead of browser or process-memory state so redeploys and restarts preserve data.
- **Storage:** No object storage is required.
- **Service model:** NimbusLab presents IaaS concepts—on-demand virtual resources, pooling, and measured usage—while its servers and VMs are simulated.

## 4. Proof of zero cost

This project uses MongoDB Atlas M0, Render's free web-service tier, and Vercel or Netlify for the frontend. No credit or debit card was entered, and no paid plan or trial was started.

## 5. Scaling to 800 users

If 800 users request the app concurrently, the database connection pool and first-request cold starts may fail first. Deployment can scale out the stateless Node.js API to more instances and keep MongoDB on a larger compute/storage tier or pool. Serverless scale-to-zero may add first-request latency, while horizontal instances, a CDN for static assets, caching and request rate limits add elasticity.

## 6. Setup and API

### Local setup

1. Copy `backend/.env.example` to `backend/.env`.
2. Set `MONGODB_URI` to a MongoDB Atlas connection string.
3. Run `cd backend && npm install && npm start`.
4. Open `http://localhost:3000`.

Environment variables:

- `MONGODB_URI`: MongoDB Atlas connection URI.
- `MONGODB_DB`: optional database name, default `nimbuslab`.
- `PORT`: backend port, default `3000`.
- `ADMIN_PASSWORD`: administrator login password.
- `TENANT_PASSWORD`: tenant login password.
- `ROLL_NO`: roll number returned by `/health`.
- `COMMIT_SHA`: optional short commit identifier returned by `/health`.

Demo login credentials:

- Tenants: `student-a`, `student-b`, or `student-c`; password `tenantDemo@nbl#s3`.
- Administrator: `admin`; password `admin@nimbuslab_s3`.

API endpoints:

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/health` | Required health response |
| POST | `/api/login` | Sign in |
| GET | `/api/config` | System parameters and OS catalogue |
| POST | `/api/vms` | Create and place a VM |
| PATCH | `/api/vms/{id}` | Start, stop, terminate or migrate a VM |
| GET | `/api/hosts` | Host physical and live capacities |
| GET | `/api/tenants` | Tenant list and bills (admin) |
| GET | `/api/tenants/{id}/bill` | One tenant bill |
| GET | `/api/events` | Migration and lifecycle event log (admin) |
| PATCH | `/api/admin/policy` | Switch placement policy (admin) |
| POST | `/api/admin/consolidate` | Pack VMs onto fewer hosts (admin) |
| POST | `/api/ai/suggest` | Size suggestion from a plain-English request |

Send `X-Tenant-Id` and `X-Password` headers for authenticated API calls.

Lifecycle actions use `{"action":"start"}`, `{"action":"stop"}`, `{"action":"terminate"}`, or `{"action":"migrate","targetHostId":"..."}` in the PATCH body.

## 7. Important links

- Live demo: replace with deployed frontend URL
- Health URL: replace with deployed `/health` URL
- GitHub repository: replace with public repository URL
- Demo video: replace with unlisted YouTube or Drive link

## 8. Declaration

This work is my own individual work for Cloud Hackathon 2026. AI coding tools were used to help implement and document the application.
