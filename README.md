# Orion CRM

A simplified Customer Relationship Management (CRM) application built with the MERN stack (modernized with TypeScript, Vite, and Prisma).

## Architecture

This project follows a monorepo structure with separate frontend and backend applications:

- **Frontend**: React 19 + TypeScript + Vite + Tailwind CSS
- **Backend**: Node.js 22 + Express 5 + TypeScript + Prisma

## Prerequisites

- **Node.js** >= 22.0.0
- **npm** >= 10.0.0

## Installation

### 1. Clone the repository

```bash
git clone <repository-url>
cd p7-dfsjs
```

### 2. Install backend dependencies

```bash
cd server
npm install
```

### 3. Configure environment variables

```bash
cp .env.example .env
```

Edit `.env` if needed (default values should work for local development).

`CORS_ORIGIN` (optional) sets the only origin allowed to call the API from a browser; it defaults to the Vite dev client `http://localhost:4200`. It is not needed with Docker, where nginx serves the client and proxies `/api` on the same origin.

### 4. Initialize the database

```bash
npx prisma generate
npx prisma migrate dev --name init
```

### 5. Install frontend dependencies

```bash
cd ../client
npm install
```

### 6. Configure frontend environment

```bash
cp .env.example .env
```

## Running the Application

### Start the backend server

```bash
cd server
npm run dev
```

The API will be available at `http://localhost:8080`

### Start the frontend application

In a new terminal:

```bash
cd client
npm run dev
```

The application will be available at `http://localhost:4200`

## Running with Docker

Requires Docker Engine with the Compose plugin (`docker compose`). No local Node.js or `.env` file is needed.

```bash
docker compose up -d --build
```

The application is available at `http://localhost:4200`.

| Service  | Image                    | Exposed port | Role                                                        |
| -------- | ------------------------ | ------------ | ----------------------------------------------------------- |
| `client` | `orion-crm-client:local` | `4200`       | nginx: serves the React build and proxies `/api` to `server` |
| `server` | `orion-crm-server:local` | none         | Express API + SQLite, reachable only through the proxy      |

- The SQLite database is stored in the named volume `db-data` (`/app/data` in the container).
  Prisma migrations run automatically when the server starts.
- `client` starts only once `server` passes its healthcheck (`/api/health`).

Useful commands:

```bash
docker compose ps                         # both services should be "healthy"
curl http://localhost:4200/api/health     # API health through the nginx proxy
docker compose logs -f server             # follow API logs
docker compose down                       # stop and remove containers (data is kept)
docker compose down -v                    # also delete the db-data volume (data is lost)
```

> `down -v` permanently deletes the database. Back it up first.

## Monitoring (local ELK)

An optional ELK stack (Elastic 8.19.25) centralizes the logs of the `orion-crm` containers. It is a **local-only** tool: it runs from a separate Compose file and never runs in CI.

```
server (pino JSON) ┐
client (nginx)     ┴→ stdout → Docker log files → Filebeat → Logstash → Elasticsearch → Kibana
```

- **Filebeat** reads the Docker log files of the `orion-crm` project only and adds container metadata. Its registry (volume `filebeat-data`) stores read positions, so no log is lost while Logstash is down.
- **Logstash** parses pino JSON lines into fields (`level`, `req.method`, `req.url`, `res.statusCode`, `responseTime`, `err`), uses the pino `time` as `@timestamp` and writes to the daily index `orion-logs-YYYY.MM.DD`. Plain-text lines (nginx, Prisma migrations) get `level: info` (stdout) or `warn` (stderr).
- **Elasticsearch** stores and indexes the logs; **Kibana** is used to search and visualize them.
- Healthchecks are not logged at the source (`/api/health` on the server, `/healthz` on the client).

### Setup

Requires about 4 GB of free RAM (`mem_limit`: Elasticsearch 2 GB, Logstash 1 GB, Kibana 1 GB, Filebeat 256 MB).

```bash
cp elk/elk.env.example elk/elk.env
```

Adapt `elk/elk.env` (git-ignored) to your Docker installation:

| Variable                | Default                      | How to find it                                                    |
| ----------------------- | ---------------------------- | ----------------------------------------------------------------- |
| `DOCKER_CONTAINERS_DIR` | `/var/lib/docker/containers` | `$(docker info --format '{{.DockerRootDir}}')/containers`         |
| `DOCKER_SOCK`           | `/var/run/docker.sock`       | `docker context inspect --format '{{.Endpoints.docker.Host}}'` (without `unix://`) |

With Docker installed as a snap: `DOCKER_CONTAINERS_DIR=/var/snap/docker/common/var-lib-docker/containers`.

### Run

```bash
docker compose up -d --build                                              # the application
docker compose -f docker-compose-elk.yml --env-file elk/elk.env up -d     # the log stack
docker compose -f docker-compose-elk.yml ps                               # elasticsearch, logstash, kibana "healthy"
```

Once Kibana is healthy, import the versioned dashboard and its data view (`orion-logs-*`, timestamp `@timestamp`). The import is idempotent and can be re-run:

```bash
curl -X POST 'http://127.0.0.1:5601/api/saved_objects/_import?overwrite=true' \
  -H 'kbn-xsrf: true' --form file=@elk/kibana/orion-dashboard.ndjson
```

Open Kibana at `http://127.0.0.1:5601`, then **Dashboards → Orion Dashboard** (last 24 hours):

| Panel                         | Purpose                                                       |
| ----------------------------- | ------------------------------------------------------------- |
| Total logs                    | Overall log volume                                            |
| Server errors (5xx)           | `res.statusCode >= 500`                                       |
| Browser errors                | `origin : "browser"` (sent by the client to `POST /api/logs`) |
| p95 response time             | 95th percentile of `responseTime` (ms)                        |
| Log volume by level           | Logs over time, split by `level`                              |
| Level distribution            | Share of `info` / `warn` / `error`                            |
| Server vs browser errors      | 5xx and browser errors over time                              |
| HTTP status codes             | Responses by `res.statusCode`                                 |
| Top routes                    | Most called `req.method` + `req.url`, median and p95 latency  |
| Response time                 | Median and p95 of `responseTime` over time                    |

The dashboard lives in Elasticsearch (`.kibana` index, volume `es-data`): after editing it in Kibana, export it again so the change is versioned:

```bash
curl -X POST 'http://127.0.0.1:5601/api/saved_objects/_export' -H 'kbn-xsrf: true' \
  -H 'Content-Type: application/json' \
  -d '{"objects":[{"type":"dashboard","id":"3b22cadb-02ef-4ed3-9760-96986e81fa20"}],"includeReferencesDeep":true}' \
  > elk/kibana/orion-dashboard.ndjson
```

Use **Discover** for ad hoc searches. Example KQL queries:

```
level : "error"
res.statusCode >= 400
origin : "browser"
container.labels.com_docker_compose_service : "server"
```

Stop the stack with `docker compose -f docker-compose-elk.yml down` (add `-v` to delete the indexed logs and the Filebeat registry).

### Security notes

- `xpack.security.enabled=false`: no authentication or TLS. This is acceptable **only locally**: Elasticsearch (`9200`) and Kibana (`5601`) are bound to `127.0.0.1`, and the Beats port `5044` is not published. A shared or production deployment requires security enabled (TLS, users, roles).
- Filebeat runs as `root` and mounts the Docker socket (read-only) to read container logs and metadata. Access to the Docker socket is equivalent to root on the host: this is an accepted risk for local use.
- HTTP headers (`Authorization`, `Cookie`) are never logged by the server.

## DORA metrics

`scripts/dora-metrics.mjs` computes the four DORA metrics and pipeline KPIs from the GitHub history. It is read-only: it only calls the GitHub CLI and `git log`. You need Node.js and an authenticated `gh` (`gh auth login`).

```bash
git fetch --tags
node scripts/dora-metrics.mjs > dora-report-$(date +%F).md
```

| Metric | How it is measured |
|---|---|
| Deployment frequency | Published SemVer releases (`vX.Y.Z` tag, versioned GHCR images). Pushes on `main` are shown as a secondary indicator. |
| Lead time for changes | Release publication minus the first commit of each PR included in that release. |
| Change failure rate | Share of releases that shipped a problem and needed a corrective release. Incidents are declared by hand in `INCIDENTS` (failed release, corrective release, reason): a patch release alone is not a failure, because it can be a planned dependency update. |
| Time to restore | Time from the first CI run whose `Trivy scan` step failed after the faulty release (any branch), to the publication of the corrective release. Build or smoke test failures are not counted: they come from the pull request itself, not from what is deployed. |

The report also gives the success rate and median duration of the CI runs on `main`, on pull requests and overall. Known false positives (for example a Gitleaks alert on the public `sonar.projectKey`) are listed in `FALSE_POSITIVE_RUNS` with their reason. They count in the raw success rate, but not in the incidents or in the "real" rate. Only `success` runs count as green: `cancelled` and `skipped` runs are left out, and any other conclusion (`timed_out`, `startup_failure`...) lowers the success rate.

When a patch release follows a release that is not declared in `INCIDENTS`, the script prints a note on stderr so that an incident is not forgotten. The report itself is not affected.

Limits:

- There is no production environment: a deployment is a published release of the GHCR images.
- Time to restore starts at detection by the CI, not at the moment the problem appeared (for a CVE, its publication date).
- The sample is small (a few releases), so the change failure rate is an indication, not a trend.
- `v0.1.0` gathers every PR since the start of the project, which raises the lead time. Dependabot PRs lower it.

## Available Scripts

### Backend (server/)

- `npm run dev` - Start development server with hot reload
- `npm run build` - Build for production
- `npm start` - Start production server
- `npm test` - Run tests
- `npm run lint` - Lint code
- `npm run prisma:generate` - Generate Prisma client
- `npm run prisma:migrate` - Run database migrations
- `npm run prisma:studio` - Open Prisma Studio (database GUI)

### Frontend (client/)

- `npm run dev` - Start development server
- `npm run build` - Build for production
- `npm run preview` - Preview production build
- `npm test` - Run tests
- `npm run lint` - Lint code

## Project Structure

```
p7-dfsjs-starter/
├── client/                 # Frontend React application
│   ├── src/
│   │   ├── components/    # Reusable React components
│   │   ├── pages/         # Page components
│   │   ├── hooks/         # Custom React hooks
│   │   ├── services/      # API client services
│   │   ├── types/         # TypeScript type definitions
│   │   ├── App.tsx        # Main App component
│   │   └── main.tsx       # Application entry point
│   ├── public/
│   ├── index.html
│   ├── package.json
│   ├── vite.config.ts
│   └── Dockerfile
├── server/                # Backend Express application
│   ├── src/
│   │   ├── controllers/   # Route handlers (HTTP layer)
│   │   ├── services/      # Business logic layer
│   │   ├── repositories/  # Data access layer
│   │   ├── models/        # Data models and schemas
│   │   ├── routes/        # API route definitions
│   │   └── index.ts       # Server entry point
│   ├── prisma/
│   │   └── schema.prisma  # Database schema
│   ├── package.json
│   ├── tsconfig.json
│   └── Dockerfile
└── README.md
```

## Features

- **Dashboard**: View statistics and overview
- **Contacts Management**: Create, read, update, and delete contacts
- **Organizations Management**: Manage companies and link them to contacts
- **RESTful API**: Well-structured backend with Controller-Service-Repository pattern
- **Type Safety**: Full TypeScript support on frontend and backend
- **Modern UI**: Tailwind CSS with responsive design

## API Endpoints

### Organizations

- `GET /api/organizations` - Get all organizations
- `GET /api/organizations/:id` - Get organization by ID
- `POST /api/organizations` - Create new organization
- `PUT /api/organizations/:id` - Update organization
- `DELETE /api/organizations/:id` - Delete organization
- `GET /api/organizations/stats` - Get organization statistics

### Contacts

- `GET /api/contacts` - Get all contacts
- `GET /api/contacts/:id` - Get contact by ID
- `POST /api/contacts` - Create new contact
- `PUT /api/contacts/:id` - Update contact
- `DELETE /api/contacts/:id` - Delete contact
- `GET /api/contacts/stats` - Get contact statistics

### Logs

- `POST /api/logs` - Record a browser error (`{ level, message, stack?, path? }`, unknown keys rejected). Returns `204`, `400` if invalid, `429` after 30 requests per minute per IP. Used by the client to send uncaught errors to the server logs (and to ELK).

## Technology Stack

### Frontend

- **React 19**: Modern React with Hooks
- **TypeScript 5.x**: Static typing
- **Vite**: Fast build tool
- **Tailwind CSS**: Utility-first CSS framework
- **TanStack Query**: Data fetching and caching
- **Axios**: HTTP client
- **React Router**: Client-side routing
- **Zustand**: Lightweight state management

### Backend

- **Node.js 22 LTS**: JavaScript runtime
- **Express 5**: Web framework
- **TypeScript 5.x**: Static typing
- **Prisma**: Modern ORM
- **SQLite**: Development database
- **Zod**: Runtime type validation
- **Vitest**: Testing framework

## Development Guidelines

### Code Style

- Use **TypeScript strict mode**
- No `any` types allowed
- Use **functional components** and hooks (no class components)
- Use `async/await` for asynchronous operations (no callbacks)
- Follow the **Controller-Service-Repository** pattern on the backend

### Architecture Principles

- **Separation of Concerns**: Clear separation between UI, business logic, and data access
- **Type Safety**: Define interfaces/types for all data structures
- **Custom Hooks**: Extract complex logic into reusable hooks
- **API Layer**: Centralized API calls in service files
- **Validation**: Use Zod schemas for input validation

## License

MIT
