# Planning Poker

Real-time web application for agile sprint planning using the Planning Poker methodology. Hidden votes, timers, and collaborative voting sessions.

## Features

### Core
- ✅ Create planning sessions
- ✅ Invite participants via unique link
- ✅ Real-time updates via WebSocket
- ✅ Automatic participant deduplication

### Tasks & Estimation
- ✅ Add tasks with **Markdown** descriptions
- ✅ Live Markdown preview with syntax highlighting
- ✅ Hidden votes until reveal
- ✅ Automatic vote reveal when timer ends or all participants voted
- ✅ Divergence warning when estimates vary significantly
- ✅ Restart voting for discussion

### Session Management
- ✅ **Role-based access:** Session author and regular participants
- ✅ Only author can create tasks, start and end voting
- ✅ Participants can only vote
- ✅ **End session** with final results summary
- ✅ View statistics: estimated tasks count, average story points

### Settings
- ✅ Configurable timer (default: 120 seconds)
- ✅ Multiple voting scales:
  - Standard Fibonacci (0, 1, 2, 3, 5, 8, 13, 21, ?, ☕)
  - Extended Fibonacci
  - Modified Fibonacci (SAFe)
  - T-Shirt Sizes (XS, S, M, L, XL, XXL)
  - Powers of 2
  - Confidence Level
- ✅ Real-time voting statistics

## Quick Start

### Prerequisites

- Node.js 18+
- Docker, for the PostgreSQL 15 service in `docker-compose.yml`

### Setup

The database is PostgreSQL. `backend/prisma/schema.prisma` sets `provider = "postgresql"`, and committed migrations live in `backend/prisma/migrations/`.

#### Docker Compose

From the repository root, copy the environment template and start the stack. `docker-compose.yml` sets `DATABASE_URL` to the same value as `.env.example`. The backend image applies migrations with `npx prisma migrate deploy` and then runs `npm start` (`backend/Dockerfile`).

```bash
cp .env.example .env
docker-compose up -d --build
```

Open http://localhost (nginx on port 80).

```env
DATABASE_URL=postgresql://planningpoker:planningpoker@postgres:5432/planningpoker?schema=public
```

The hostname `postgres` is the Compose service name on `planningpoker-network`.

#### Local development

Run PostgreSQL 15 on the host at port 5432 with user `planningpoker`, password `planningpoker`, and database `planningpoker`. The dev servers load environment files from their own directories: `backend/.env` (via `dotenv`) and `frontend/.env` (via Vite).

1. **Install dependencies:**
   ```bash
   cd backend
   npm install

   cd ../frontend
   npm install
   ```

2. **Configure the backend environment:**
   ```bash
   cp .env.example backend/.env
   ```
   Set the host connection string in `backend/.env`:
   ```env
   DATABASE_URL=postgresql://planningpoker:planningpoker@localhost:5432/planningpoker?schema=public
   PORT=3001
   NODE_ENV=development
   ```

3. **Generate the Prisma client and apply migrations.** `prisma:migrate` runs `prisma migrate dev`:
   ```bash
   cd backend
   npm run prisma:generate
   npm run prisma:migrate
   ```

4. **Start servers:**
   ```bash
   # Terminal 1 - Backend
   cd backend
   npm run dev

   # Terminal 2 - Frontend
   cd frontend
   npm run dev
   ```

5. **Open** http://localhost:5173

Frontend defaults already point at the local API. To set them explicitly, create `frontend/.env`:

```env
VITE_API_URL=http://localhost:3001
VITE_WS_URL=http://localhost:3001
```

## How to Use

### 1. Create a Session
- Open the application
- Enter session name
- Select voting scale (optional)
- Click "Create Session"
- URL will automatically update with session ID
- **You become the session author** with management rights

### 2. Invite Participants
- Copy the link from the page header
- Share the link with your team
- Each participant opens the link and enters their name
- Participants automatically join the session

### 3. Add Tasks (Author only)
- Enter task title
- Add description with **Markdown** support:
  - Headers (`# Header`)
  - Lists (`- item`)
  - **Bold**, *italic*, ~~strikethrough~~
  - Code (`` `inline` `` and blocks)
  - Links (`[text](url)`)
  - Tables
- Use "Write" and "Preview" tabs for preview
- Click "Add Task"

### 4. Voting
- Author selects a task and clicks "Start Voting"
- All participants see voting cards
- Each participant selects their estimate
- Votes are hidden until reveal
- Voting automatically ends when:
  - All participants have voted, **or**
  - Timer runs out

### 5. Handle Results (Author only)
- Results are displayed automatically
- If estimates **diverge** - a warning is shown
- Options:
  - Select final estimate and complete the task
  - Restart voting for discussion

### 6. End Session (Author only)
- Click "End Session" button in the page header
- Confirm action in the modal
- **All participants** will see the summary screen:
  - List of all tasks with final estimates
  - Statistics: estimated tasks count
  - Average estimate (for numeric scales)
- Click "Start New Session" to create a new session

### Permissions

| Action | Session Author | Participant |
|--------|---------------|-------------|
| Create tasks | ✅ | ❌ |
| Edit descriptions | ✅ | ❌ |
| Start voting | ✅ | ❌ |
| Restart voting | ✅ | ❌ |
| Select final estimate | ✅ | ❌ |
| End session | ✅ | ❌ |
| Vote | ✅ | ✅ |
| View results | ✅ | ✅ |

## Environment Variables

### Docker Compose (`.env.example`)

```env
NODE_ENV=production
PORT=3001
DATABASE_URL=postgresql://planningpoker:planningpoker@postgres:5432/planningpoker?schema=public
VITE_API_URL=http://localhost:3001
VITE_WS_URL=http://localhost:3001
POSTGRES_USER=planningpoker
POSTGRES_PASSWORD=planningpoker
POSTGRES_DB=planningpoker
```

`docker-compose.yml` passes the same `DATABASE_URL` into the backend container. Inside that network the database host is `postgres`.

### Local backend (`backend/.env`)

```env
NODE_ENV=development
PORT=3001
DATABASE_URL=postgresql://planningpoker:planningpoker@localhost:5432/planningpoker?schema=public
```

`PORT` defaults to `3001` when it is unset. Prisma requires `DATABASE_URL`.

### Local frontend (`frontend/.env`)

```env
VITE_API_URL=http://localhost:3001
VITE_WS_URL=http://localhost:3001
```

These two values are the Vite development defaults. The production frontend build uses relative URLs.

## Project Structure

```
planningpoker/
├── backend/              # Node.js + Express + Socket.io
│   ├── prisma/          # Database schema
│   └── src/
│       ├── routes/      # REST API
│       ├── websocket/   # WebSocket handlers
│       └── utils/       # Utilities
├── frontend/            # React + TypeScript + Vite
│   └── src/
│       ├── components/  # React components
│       ├── hooks/       # Custom hooks
│       ├── store/       # Zustand store
│       └── lib/         # Utilities and config
├── docker-compose.yml   # PostgreSQL 15, backend, and nginx
└── .env.example         # Environment template
```

## Scripts

### Backend (`backend/package.json`)
```bash
npm run dev              # tsx watch src/index.ts
npm run build            # tsc
npm run start            # node dist/index.js
npm run prisma:generate  # prisma generate
npm run prisma:migrate   # prisma migrate dev
npm run prisma:push      # prisma db push
npm run prisma:studio    # prisma studio
npm run lint             # eslint .
npm run test             # node --test test/*.test.cjs
```

The backend image applies committed migrations and then starts the server. `npm start` itself is only `node dist/index.js`. The `CMD` in `backend/Dockerfile` is:

```bash
npx prisma migrate deploy && npm start
```

Committed migrations:

- `backend/prisma/migrations/20261216180000_init`
- `backend/prisma/migrations/20261216183906_add_task_revealed_at`

`npm run prisma:push` (`prisma db push`) syncs the schema directly and leaves no migration history. A database created that way must be baselined before `npx prisma migrate deploy`. `backend/Dockerfile` records the init migration:

```bash
npx prisma migrate resolve --applied 20261216180000_init
```

If that database already contains `Task.revealedAt`, record the second migration as well, then deploy:

```bash
npx prisma migrate resolve --applied 20261216183906_add_task_revealed_at
npx prisma migrate deploy
```

### Frontend
```bash
npm run dev              # Vite dev server (port 5173)
npm run build            # Production build
npm run preview          # Preview production build
npm run lint             # ESLint check
```

## Recent Changes

### New Features
- 📝 Markdown support in task descriptions with preview
- 🏁 Session completion with final results summary
- 👑 Improved role-based access: only author can manage session
- ⚠️ Divergence warning during voting

### Bug Fixes & Improvements
- ✅ Fixed duplicate WebSocket handlers
- ✅ Fixed voting state structure
- ✅ Fixed participant duplication in lists
- ✅ Improved UI with consistent glassmorphism design
- 🔒 Fixed security vulnerabilities (minimatch, ajv)

## Technologies

### Frontend
- React 18 + TypeScript
- Vite
- Tailwind CSS
- Socket.io-client
- Zustand (state management)
- Lucide React (icons)
- **react-markdown** + remark-gfm + rehype-sanitize (Markdown support)

### Backend
- Node.js + Express
- Socket.io (WebSocket)
- Prisma ORM
- PostgreSQL
- Zod (validation)

## License

MIT
