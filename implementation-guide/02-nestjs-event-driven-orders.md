# Part 2: Evolve an order system from synchronous calls to events

**Deep Root Series · Cloud architecture lab · UCSC IS3221**

Architectures aren't designed once and frozen. They **evolve** when a measurement says the current
design hurts. In this tutorial you build a small order system and change its architecture four
times. You measure each version and then deliberately break it.

```
Stage 1  sync     order ──HTTP──▶ inventory           "it works, but every order waits for everything"
Stage 2  cache    + Redis in front of the FX API      "faster, cheaper, slightly stale"
Stage 3  events   order ──Kafka──▶ inventory           "fast and decoupled... with a hidden bug"
Stage 4  outbox   order + event in ONE transaction    "the bug is gone; delivery is at-least-once"
```

The order service prices every order in the customer's currency, using the **FX rate service
from [Part 1](01-serverless-fx-rate-service.md)**, which runs on AWS. Everything else runs on your
laptop.

```
                        ┌──────────── AWS ─────────────┐
                        │  API Gateway ─▶ Lambda (FX)  │
                        └──────────────▲───────────────┘
                                       │ HTTPS (only order-service calls out, the cloud never calls in)
 client ─▶ order-service ──────────────┘
             │    │    ╲
             │    │     ╲── Stage 1-2: HTTP ──▶ inventory-service
             │    │      ╲─ Stage 3-4: Kafka ─▶ inventory-service
             ▼    ▼
        Postgres  Redis (Stage 2+)
```

> **Measure everything.** At each stage you run the same load test and write down the numbers.
> The lab report at the end asks for them.

---

## What you need

| Tool | Check |
|---|---|
| Node.js 24 LTS (22.13+ works) | `node -v` |
| Docker Desktop | `docker compose version` |
| The FX API URL from Part 1 (or run Part 1's `npm run dev` locally) | `curl $FX_API/health` |

**Windows:** use **Git Bash** for every command.

**Do steps 1 to 3 before the lab.** They download about 1 GB of Docker images and a few hundred
npm packages, and that is the slowest part of the lab on shared Wi-Fi.

---

## Step 1: Where everything goes

The order system lives in an `order-lab/` folder at the root of the same repository as Part 1.
The deploy workflow from Part 1 ignores it, because it only triggers on `fx-rate-service/**`.

```
krish-enterprise-architecture-lab/                      ← repository root
├── .github/  infra/  fx-rate-service/                (Part 1)
└── order-lab/                                        ← run docker compose and the load test here
    ├── .gitignore
    ├── docker-compose.yml
    ├── postgres/init.sql
    ├── scripts/load.mjs
    ├── order-service/                                ← NestJS service, port 3000
    │   ├── .env
    │   └── src/ ...
    └── inventory-service/                            ← NestJS service, port 3001
        └── src/ ...
```

> **Every file path in this tutorial is relative to the repository root**, so every file you
> create starts with `order-lab/`. Each command block starts with a comment saying which folder
> to run it in.

**Keep three terminals open for the whole lab:**

| Terminal | Folder | Runs |
|---|---|---|
| **A** | `order-lab/inventory-service/` | `npm run start:dev` (inventory-service, leave it running) |
| **B** | `order-lab/order-service/` | `npm run start:dev` (order-service, leave it running) |
| **C** | `order-lab/` | everything else: `docker compose`, `curl`, `node scripts/load.mjs` |

```bash
# in the repository root
mkdir -p order-lab/postgres order-lab/scripts
cd order-lab
```

Git must not pick up `node_modules` or your `.env`:

**Create** `order-lab/.gitignore`

```text
node_modules/
dist/
.env
*.tsbuildinfo
```

## Step 2: Infrastructure in Docker

Postgres, Redis and Kafka run in Docker. The two NestJS services run directly on your laptop, so
you can edit and restart them in seconds.

**Create** `order-lab/docker-compose.yml`

```yaml
# Local infrastructure for the order lab.
#
#   docker compose up -d                 # Postgres, Redis, Kafka
#   docker compose --profile ui up -d    # ...plus Kafka UI on http://localhost:8080
#   docker compose stop kafka            # simulate a Kafka outage (Stage 3 and 4)
#   docker compose down -v               # remove everything, including data
#
# The NestJS services run on your laptop (npm run start:dev), not in Docker,
# so you can edit and restart them quickly.

name: order-lab

services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: lab
      POSTGRES_PASSWORD: lab
      POSTGRES_DB: orders
    ports:
      - '5432:5432'
    volumes:
      - pgdata:/var/lib/postgresql/data
      - ./postgres/init.sql:/docker-entrypoint-initdb.d/01-init.sql:ro
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U lab -d orders']
      interval: 5s
      timeout: 3s
      retries: 20

  redis:
    image: redis:7-alpine
    ports:
      - '6379:6379'
    healthcheck:
      test: ['CMD', 'redis-cli', 'ping']
      interval: 5s
      timeout: 3s
      retries: 20

  # Single-node Kafka in KRaft mode (no ZooKeeper).
  kafka:
    image: apache/kafka:3.9.1
    ports:
      - '9092:9092'
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@localhost:9093
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      # PLAINTEXT: for the services on your laptop. INTERNAL: for containers (Kafka UI).
      KAFKA_LISTENERS: PLAINTEXT://:9092,CONTROLLER://:9093,INTERNAL://:29092
      KAFKA_ADVERTISED_LISTENERS: PLAINTEXT://localhost:9092,INTERNAL://kafka:29092
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT,INTERNAL:PLAINTEXT
      KAFKA_INTER_BROKER_LISTENER_NAME: INTERNAL
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: 1
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: 1
      KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: 0
      KAFKA_NUM_PARTITIONS: 3
      KAFKA_AUTO_CREATE_TOPICS_ENABLE: 'false' # the services create their topics
    healthcheck:
      test: ['CMD-SHELL', '/opt/kafka/bin/kafka-topics.sh --bootstrap-server localhost:9092 --list >/dev/null 2>&1']
      interval: 10s
      timeout: 10s
      retries: 20

  kafka-ui:
    image: kafbat/kafka-ui:latest
    profiles: [ui]
    depends_on:
      - kafka
    ports:
      - '8080:8080'
    environment:
      KAFKA_CLUSTERS_0_NAME: order-lab
      KAFKA_CLUSTERS_0_BOOTSTRAPSERVERS: kafka:29092

volumes:
  pgdata:
```

Things to notice:

- **Kafka without ZooKeeper.** `KAFKA_PROCESS_ROLES: broker,controller` runs Kafka in KRaft mode:
  one container is both the broker and the controller.
- **Two listeners.** `localhost:9092` is for your laptop, and `kafka:29092` is for other
  containers (the Kafka UI). A broker tells clients the address to reconnect to, so it must
  advertise one that each client can actually reach.
- **Auto-create topics is off.** The services create their topics explicitly with 3 partitions.

One database per service: the order service and the inventory service never read each other's
tables.

**Create** `order-lab/postgres/init.sql`

```sql
-- Runs once, the first time the Postgres container starts with an empty volume.
-- "orders" is created by POSTGRES_DB; inventory gets its own database
-- (one database per service: they never read each other's tables).
CREATE DATABASE inventory OWNER lab;
```

```bash
# Terminal C, in order-lab/
docker compose up -d
docker compose ps        # wait until all three are "healthy" (Kafka takes ~20 s)
```

---

## Step 3: Get the starter services

You don't build Stage 1 from scratch. You get it ready-made, working and measurable, and you spend
the lab on what this tutorial is really about: changing its architecture in Stages 2 to 4.

The starter is the
[`starter-projects/order-lab`](https://github.com/krish/enterprise-architecture-training/tree/main/starter-projects/order-lab)
folder of the course repository,
[krish/enterprise-architecture-training](https://github.com/krish/enterprise-architecture-training).
It contains the two NestJS services and the load generator. Copy them into `order-lab/`:

```bash
# Terminal C, in order-lab/
git clone --depth 1 https://github.com/krish/enterprise-architecture-training.git /tmp/ea-training
cp -r /tmp/ea-training/starter-projects/order-lab/. .
rm -rf /tmp/ea-training
```

The clone goes to a temporary folder outside your repository, and only the starter's *contents*
are copied in (the `/.` at the end matters). Check that `order-lab/` now looks like this:

```
order-lab/
├── .gitignore
├── README.md                 ← from the starter
├── docker-compose.yml
├── postgres/init.sql
├── scripts/load.mjs          ← from the starter
├── order-service/            ← from the starter
│   ├── .env.example
│   ├── package.json  package-lock.json
│   └── src/
└── inventory-service/        ← from the starter
    ├── package.json  package-lock.json
    └── src/
```

If you see `order-lab/order-lab/`, the `/.` was missing: move its contents up one level and
delete the empty folder. And don't clone the course repository *inside* your own repository: the
clone goes to `/tmp` and is deleted straight after the copy.

Install the packages. `npm ci` installs exactly the versions in `package-lock.json`, and they
already include everything Stages 2 to 4 need, so the lab doesn't depend on the network later:

```bash
# Terminal C, in order-lab/
cd inventory-service && npm ci && cd ..
cd order-service     && npm ci && cd ..
```

| Package | Used for |
|---|---|
| `pg` | Postgres driver. We write plain SQL so you can see every query. |
| `ioredis` | Redis client (Stage 2) |
| `kafkajs` | Kafka client (Stage 3). It is pure JavaScript, so there's nothing native to compile. |

The load generator `scripts/load.mjs` measures every stage. It sends a batch of orders and prints
the status codes, where each FX rate came from, throughput and p50/p95/p99 latency.

Commit now (from the repository root), so you can always see what you changed in each stage with
`git diff`:

```bash
# in the repository root
git add order-lab && git commit -m "order-lab: Stage 1 starter"
```

---

# Stage 1: Synchronous

```
client ─▶ order-service ─▶ FX API on AWS      (wait ~150-300 ms)
                        ─▶ inventory-service   (wait ~200 ms)
                        ─▶ Postgres            (wait)
        ◀─ 201 Created                         total = sum of all waits
```

This is how most systems start, and it's a perfectly good place to start. It's easy to read,
easy to debug, and always consistent.

## 1.1 Read the code first (10 minutes)

Open `order-lab/` in your editor. You will change these files in every stage, so know them before
you run anything.

```
order-lab/inventory-service/src/
├── main.ts                    starts the app on port 3001
├── app.module.ts              wires the pieces together
├── config.ts                  settings from environment variables
├── load-env.ts                loads .env
├── db/db.service.ts           Postgres pool, creates tables on startup, transaction()
└── stock/
    ├── stock.controller.ts    GET /stock, POST /stock/reset, POST /reservations
    └── stock.service.ts       reserve(): the stock logic

order-lab/order-service/src/
├── main.ts                    starts the app on port 3000
├── app.module.ts
├── config.ts                  FX_API_URL, INVENTORY_URL, timeouts
├── load-env.ts
├── db/db.service.ts           same file as in inventory-service
├── fx/fx.client.ts            calls the FX API from Part 1
├── inventory/inventory.client.ts   calls inventory-service over HTTP
└── orders/
    ├── catalog.ts             the three products and their USD prices
    ├── orders.controller.ts   POST /orders, GET /orders, GET /orders/:id
    └── orders.service.ts      placeOrder(): the whole flow
```

**Start with `order-service/src/orders/orders.service.ts`, `placeOrder()`.** It does three things
one after another, and waits for each: get the FX rate, reserve stock, save the order. `timed()`
records how long each step took, and the response returns those numbers as `timings`.

Then look for these details. Each one matters later:

- **Relative imports end in `.js`**, even though the files are `.ts`
  (`import { config } from './config.js'`). The projects are ES modules, and that's how Node
  resolves them after compiling.
- **`import './load-env.js'` is the first line of `main.ts`.** ES modules run their imports in
  order, so `.env` has to be loaded before `config.ts` reads `process.env`.
- **`enableShutdownHooks()`** in `main.ts` makes Ctrl+C close database and Kafka connections
  cleanly. That matters in Stage 3.
- **`DbService` creates its tables on startup** (`CREATE TABLE IF NOT EXISTS`), so there's no
  migration step in this lab. `transaction()` runs a function between `BEGIN` and `COMMIT` and
  rolls back on any error. Stage 4 depends on it. Both services share this file, so the
  inventory database also gets an unused `orders` table; in a real system each service owns its
  own schema.
- **Both clients use `AbortSignal.timeout(...)`.** Every network call needs a timeout. Without
  one, a hung dependency holds your request (and its memory and connection) forever.
- **`reserve()` in `stock.service.ts`** already handles the hardest problem of Stage 4:
  - `reservations.order_id` is a **primary key**. The first request for an order inserts the
    row, and any repeat of that order hits `ON CONFLICT DO NOTHING` and gets the *first* answer
    back. Asking twice never takes stock twice. That makes `reserve()` **idempotent**.
  - `UPDATE ... WHERE available >= $2` checks and takes stock in one atomic statement, so two
    concurrent orders can't both take the last hoodie.
- **`INVENTORY_LATENCY_MS`** in inventory-service's `config.ts` pretends that each reservation
  does real work, such as a warehouse system or row locks. You'll use it to make inventory slow
  on purpose.

> **Q1.1** Which lines of `placeOrder()` make the customer's wait the *sum* of the three steps?
>
> **Q1.2** The FX call and the inventory call don't depend on each other. What would change if
> they ran in parallel (`Promise.all`), and what would *not* change?

## 1.2 Start inventory-service

Start it in **terminal A** and leave it running:

```bash
# Terminal A, in order-lab/inventory-service/
npm run start:dev
```

```bash
# Terminal C (any folder)
curl -s localhost:3001/stock
```

## 1.3 Point order-service at the FX API from Part 1

Create `order-lab/order-service/.env` from the example. It sits next to `package.json`, not in
`src/`:

```bash
# Terminal C, in order-lab/
cp order-service/.env.example order-service/.env
```

Open `order-lab/order-service/.env` and put your API URL from Part 1 in `FX_API_URL`:

```text
FX_API_URL=https://<your-api-id>.execute-api.us-west-1.amazonaws.com
# No AWS? Run Part 1 locally (npm run dev) and use:
# FX_API_URL=http://localhost:4000
```

Start it in **terminal B** and leave it running:

```bash
# Terminal B, in order-lab/order-service/
npm run start:dev
```

## 1.4 Try it

```bash
# Terminal C
curl -s -X POST localhost:3000/orders -H 'content-type: application/json' \
     -d '{"sku":"DENIM-002","quantity":2,"currency":"LKR"}'
```

Look at `timings`. The client waited for `fxMs + inventoryMs + dbMs`.

| Products | `TSHIRT-001`, `DENIM-002`, `HOODIE-003` (only 50 in stock) |
|---|---|
| Currencies | `USD LKR EUR GBP INR JPY AUD SGD` |

Load test. **Reset the stock before every run** so the runs are comparable:

```bash
# Terminal C, in order-lab/
curl -s -X POST localhost:3001/stock/reset > /dev/null
node scripts/load.mjs
```

The defaults are 200 orders, 10 at a time. Some `409`s are expected: the hoodie sells out.

📝 **Record** the status codes, p50, p95 and throughput.

## 1.5 Break it

1. Stop `inventory-service` (Ctrl+C in terminal A) and place an order. What does the customer get?
2. Start it slower and run the load test again:
   ```bash
   # Terminal A, in order-lab/inventory-service/
   INVENTORY_LATENCY_MS=800 npm run start:dev
   ```
3. Restart it normally afterwards (Ctrl+C, then `npm run start:dev` in terminal A).

> **Q1.3** Inventory was down for a minute. How many orders did the business lose?
>
> **Q1.4** Inventory got 4× slower. What happened to *every* order's latency, and why?
>
> **Q1.5** Stock is reserved *before* the order is saved. What happens to that stock if the
> `INSERT` fails? What would it take to fix that with synchronous calls?

---

# Stage 2: Cache the FX rates

```
order-service ─▶ Redis  fx:USD-LKR ?   hit  ─▶ use it                 (no call to AWS)
                                       miss ─▶ call FX API ─▶ SET fx:USD-LKR ... EX 30
```

Every order needs a rate, and rates change once a minute. Read-heavy, slow-changing data is the
textbook case for **cache-aside**.

Only `order-service` changes.

**What changed:** `redisUrl` and `fxCacheTtlSeconds` are added.

**Replace** `order-lab/order-service/src/config.ts`

```ts
// All settings in one place. Defaults match docker-compose.yml.
export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://lab:lab@localhost:5432/orders',
  inventoryUrl: process.env.INVENTORY_URL ?? 'http://localhost:3001',
  // The FX rate service on AWS (or http://localhost:4000 if you run it locally).
  fxApiUrl: (process.env.FX_API_URL ?? 'http://localhost:4000').replace(/\/+$/, ''),

  // STAGE 2: cache
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  // How long a cached rate may be used. Longer = faster and cheaper, but staler.
  fxCacheTtlSeconds: Number(process.env.FX_CACHE_TTL_SECONDS ?? 30),
};
```

**What changed:** Redis lookup first, the API on a miss, then the result is stored with a TTL.
Every Redis call is wrapped in `try/catch`.

**Replace** `order-lab/order-service/src/fx/fx.client.ts`

```ts
import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { Redis } from 'ioredis';
import { config } from '../config.js';

export interface FxQuote {
  rate: number;
  asOf: string; // which minute the rate belongs to
  source: 'api' | 'cache' | 'none';
}

/**
 * STAGE 2: cache-aside with Redis.
 *
 *   1. look in Redis            -> hit:  return it (no network call to AWS)
 *   2. miss: call the FX API    -> store in Redis with a TTL, then return it
 *
 * The cache is an optimisation, not a dependency: if Redis is down we log it
 * and call the API directly. Orders keep working, just slower.
 */
@Injectable()
export class FxClient implements OnModuleDestroy {
  private readonly logger = new Logger(FxClient.name);

  private readonly redis = new Redis(config.redisUrl, {
    // Fail fast instead of queueing commands while Redis is unreachable.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 1000,
  });

  constructor() {
    this.redis.on('error', (err) => this.logger.warn(`Redis: ${err.message}`));
  }

  async onModuleDestroy() {
    this.redis.disconnect();
  }

  async getRate(base: string, quote: string): Promise<FxQuote> {
    if (base === quote) return { rate: 1, asOf: new Date().toISOString(), source: 'none' };
    const key = `fx:${base}-${quote}`;

    // 1. Cache lookup
    try {
      const cached = await this.redis.get(key);
      if (cached) return { ...(JSON.parse(cached) as Omit<FxQuote, 'source'>), source: 'cache' };
    } catch {
      // Redis down: fall through to the API.
    }

    // 2. Cache miss: call the API
    const fresh = await this.fetchFromApi(base, quote);

    // 3. Store for next time. Don't fail the order if this write fails.
    try {
      await this.redis.set(key, JSON.stringify({ rate: fresh.rate, asOf: fresh.asOf }), 'EX', config.fxCacheTtlSeconds);
    } catch {
      // ignore
    }
    return fresh;
  }

  private async fetchFromApi(base: string, quote: string): Promise<FxQuote> {
    let res: Response;
    try {
      res = await fetch(`${config.fxApiUrl}/rates/${base}-${quote}`, {
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      throw new ServiceUnavailableException('FX service unreachable');
    }
    if (res.status === 404) throw new ServiceUnavailableException(`Currency ${quote} not supported`);
    if (!res.ok) throw new ServiceUnavailableException(`FX service returned ${res.status}`);

    const body = (await res.json()) as { rate: number; asOf: string };
    return { rate: body.rate, asOf: body.asOf, source: 'api' };
  }
}
```

The design decision worth discussing: **the cache is an optimisation, not a dependency.** If Redis
dies, orders still work, just slower. `enableOfflineQueue: false` and `maxRetriesPerRequest: 1`
make Redis fail fast instead of quietly queueing commands while it is down.

`start:dev` restarts the service on its own when the files change.

## 2.1 Measure: cold cache, then warm cache

```bash
# Terminal C, in order-lab/
docker compose exec redis redis-cli FLUSHALL
curl -s -X POST localhost:3001/stock/reset > /dev/null
node scripts/load.mjs                       # run 1: cold cache
curl -s -X POST localhost:3001/stock/reset > /dev/null
node scripts/load.mjs                       # run 2: warm cache
```

📝 **Record** p50, p95, throughput and the `FX source` line for both runs.

If the FX service is on AWS, open **CloudWatch → Lambda → fx-rate-service-prod-getRate →
Monitoring → Invocations** and compare the two runs.

## 2.2 Look inside the cache

```bash
# Terminal C, in order-lab/
docker compose exec redis redis-cli KEYS 'fx:*'
docker compose exec redis redis-cli TTL fx:USD-LKR
docker compose exec redis redis-cli GET fx:USD-LKR
```

Place an order and compare `fx.asOf` in the response with the current time.

## 2.3 Break it

```bash
# Terminal C, in order-lab/
docker compose stop redis
node scripts/load.mjs --requests 50
docker compose start redis
```

> **Q2.1** On the cold run there are only 4 currencies (3 of them need a rate), but `api` is
> probably more than 3. Why? Look up **cache stampede** and name one way to prevent it.
>
> **Q2.2** The TTL is fixed at 30 s, but the FX service already says how long each rate is valid
> (`cache-control: max-age`). Which should the cache use, and why?
>
> **Q2.3** Redis went down and orders still worked. When would you *not* want that behaviour?
>
> **Q2.4** FX got much faster, yet p95 barely moved. What is still slow?

---

# Stage 3: Events with Kafka

```
client ─▶ order-service ─▶ FX (cached)
                        ─▶ Postgres: order PENDING
                        ─▶ Kafka: OrderPlaced        ──▶ inventory-service
        ◀─ 202 Accepted                                   reserve stock
                                                          Kafka: StockReserved / StockRejected
          order-service ◀── inventory.results ◀───────────┘
          order: CONFIRMED / REJECTED
```

The order service no longer calls the inventory service. It records the order, publishes a fact
(`OrderPlaced`), and answers **202 Accepted**: "we have your order, it isn't finished yet." The
two services now only share **event shapes**, not availability.

## 3.1 Messaging building blocks (both services)

Create these two files in `order-service`:

**Create** `order-lab/order-service/src/messaging/events.ts`

```ts
// Topic names and event shapes shared by order-service and inventory-service.
// (In a real system this would be a shared schema, e.g. in a schema registry.)

export const TOPICS = {
  ordersPlaced: 'orders.placed',
  inventoryResults: 'inventory.results',
} as const;

export interface OrderPlaced {
  eventId: string;
  type: 'OrderPlaced';
  occurredAt: string;
  orderId: string;
  sku: string;
  quantity: number;
}

export interface InventoryResult {
  eventId: string;
  type: 'StockReserved' | 'StockRejected';
  occurredAt: string;
  orderId: string;
  reason?: string;
}
```

**Create** `order-lab/order-service/src/messaging/kafka.service.ts`

```ts
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Consumer, Kafka, logLevel, Partitioners, Producer } from 'kafkajs';
import { config } from '../config.js';
import { TOPICS } from './events.js';

export interface OutgoingMessage {
  topic: string;
  key: string; // messages with the same key go to the same partition, in order
  value: unknown;
}

/** Thin wrapper around kafkajs: one producer, any number of consumers. */
@Injectable()
export class KafkaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaService.name);
  private readonly kafka = new Kafka({
    clientId: config.serviceName,
    brokers: config.kafkaBrokers,
    logLevel: logLevel.WARN,
    // Give up after a few seconds instead of retrying for ~30 s.
    retry: { retries: 3, initialRetryTime: 200, maxRetryTime: 2000 },
  });
  private readonly producer: Producer = this.kafka.producer({
    createPartitioner: Partitioners.DefaultPartitioner,
    allowAutoTopicCreation: false,
  });
  private readonly consumers: Consumer[] = [];

  async onModuleInit() {
    const admin = this.kafka.admin();
    await admin.connect();
    // Create any missing topics (existing ones are left alone).
    const existing = new Set(await admin.listTopics());
    const missing = Object.values(TOPICS).filter((topic) => !existing.has(topic));
    if (missing.length) {
      await admin.createTopics({
        waitForLeaders: true,
        topics: missing.map((topic) => ({ topic, numPartitions: 3, replicationFactor: 1 })),
      });
    }
    await admin.disconnect();
    await this.producer.connect();
    this.logger.log(`Connected to Kafka at ${config.kafkaBrokers.join(',')}`);
  }

  async onModuleDestroy() {
    await Promise.allSettled(this.consumers.map((c) => c.disconnect()));
    await this.producer.disconnect();
  }

  async publish(messages: OutgoingMessage[]) {
    const byTopic = new Map<string, { key: string; value: string }[]>();
    for (const m of messages) {
      const list = byTopic.get(m.topic) ?? [];
      list.push({ key: m.key, value: JSON.stringify(m.value) });
      byTopic.set(m.topic, list);
    }
    await this.producer.sendBatch({
      acks: -1, // wait until the broker has stored it
      topicMessages: [...byTopic].map(([topic, msgs]) => ({ topic, messages: msgs })),
    });
  }

  /** Consume a topic as part of a consumer group. Offsets are committed after the handler succeeds. */
  async subscribe<T>(groupId: string, topic: string, handler: (event: T) => Promise<void>) {
    const consumer = this.kafka.consumer({ groupId });
    this.consumers.push(consumer);
    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: true });
    // Not awaited: joining the consumer group can take a while (for example
    // after a crash, Kafka waits for the old member's session to expire).
    // The HTTP API should not wait for that.
    void consumer.run({
      eachMessage: async ({ message, partition }) => {
        const event = JSON.parse(message.value?.toString() ?? 'null') as T;
        try {
          await handler(event);
        } catch (err) {
          // Throwing makes kafkajs retry the same message (at-least-once delivery).
          this.logger.error(`Handler failed on ${topic}[${partition}]@${message.offset}: ${(err as Error).message}`);
          throw err;
        }
      },
    }).catch((err: Error) => this.logger.error(`Consumer ${groupId} stopped: ${err.message}`));
    this.logger.log(`Consuming ${topic} as group "${groupId}"`);
  }
}
```

Key points in `KafkaService`:

- **Message key = order id.** Kafka keeps order *within a partition*, and the same key always goes
  to the same partition. So all events for one order stay in order.
- `acks: -1` means the publish only succeeds once the broker has stored the message.
- **Consumer groups.** Every instance of `inventory-service` joins the group `inventory-service`.
  Kafka splits the 3 partitions between them, and each message is processed by one instance.
- If the handler throws, kafkajs does **not** commit the offset and retries the message. That is
  *at-least-once* delivery.
- `consumer.run()` isn't awaited: after a crash, joining the group can wait ~30 s for the old
  member's session to expire, and the HTTP API shouldn't wait for that.

The inventory service needs the same two files:

```bash
# Terminal C, in order-lab/
mkdir -p inventory-service/src/messaging
cp order-service/src/messaging/*.ts inventory-service/src/messaging/
```

## 3.2 inventory-service reacts to events

**What changed:** `serviceName` and `kafkaBrokers` are added.

**Replace** `order-lab/inventory-service/src/config.ts`

```ts
// All settings in one place. Defaults match docker-compose.yml.
export const config = {
  serviceName: 'inventory-service',
  port: Number(process.env.PORT ?? 3001),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://lab:lab@localhost:5432/inventory',
  // Pretend each reservation does real work (warehouse system, locks, ...).
  latencyMs: Number(process.env.INVENTORY_LATENCY_MS ?? 200),

  // STAGE 3: events
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
};
```

**Create** `order-lab/inventory-service/src/stock/stock.consumer.ts`

```ts
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { KafkaService } from '../messaging/kafka.service.js';
import { InventoryResult, OrderPlaced, TOPICS } from '../messaging/events.js';
import { StockService } from './stock.service.js';

/**
 * STAGE 3: inventory reacts to events instead of being called.
 *
 *   orders.placed  ->  reserve stock  ->  inventory.results
 *
 * If this service is stopped, orders still get accepted. Messages wait in
 * Kafka, and when the service starts again it continues from its last
 * committed offset.
 */
@Injectable()
export class StockConsumer implements OnApplicationBootstrap {
  private readonly logger = new Logger(StockConsumer.name);

  constructor(
    private readonly kafka: KafkaService,
    private readonly stock: StockService,
  ) {}

  async onApplicationBootstrap() {
    await this.kafka.subscribe<OrderPlaced>('inventory-service', TOPICS.ordersPlaced, (e) => this.handle(e));
  }

  private async handle(event: OrderPlaced) {
    const result = await this.stock.reserve(event.orderId, event.sku, event.quantity);

    // Kafka delivers at least once, so the same OrderPlaced can arrive again.
    // reserve() is idempotent (order id is a primary key), so stock is never
    // taken twice. We still re-publish the result; order-service ignores repeats.
    const reply: InventoryResult = {
      eventId: randomUUID(),
      type: result.status === 'RESERVED' ? 'StockReserved' : 'StockRejected',
      occurredAt: new Date().toISOString(),
      orderId: event.orderId,
      reason: result.reason,
    };
    await this.kafka.publish([{ topic: TOPICS.inventoryResults, key: event.orderId, value: reply }]);
    this.logger.log(`${event.orderId}: ${result.status}${result.duplicate ? ' (duplicate)' : ''}`);
  }
}
```

**What changed:** `KafkaService` and `StockConsumer` are registered.

**Replace** `order-lab/inventory-service/src/app.module.ts`

```ts
import { Module } from '@nestjs/common';
import { DbService } from './db/db.service.js';
import { KafkaService } from './messaging/kafka.service.js';
import { StockConsumer } from './stock/stock.consumer.js';
import { StockController } from './stock/stock.controller.js';
import { StockService } from './stock/stock.service.js';

// STAGE 3: adds KafkaService and StockConsumer. The HTTP endpoints stay for
// GET /stock and POST /stock/reset.
@Module({
  controllers: [StockController],
  providers: [DbService, KafkaService, StockService, StockConsumer],
})
export class AppModule {}
```

## 3.3 order-service publishes instead of calling

**What changed:** `serviceName` and `kafkaBrokers` are added, and `inventoryUrl` is removed.

**Replace** `order-lab/order-service/src/config.ts`

```ts
// All settings in one place. Defaults match docker-compose.yml.
export const config = {
  serviceName: 'order-service',
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://lab:lab@localhost:5432/orders',
  // The FX rate service on AWS (or http://localhost:4000 if you run it locally).
  fxApiUrl: (process.env.FX_API_URL ?? 'http://localhost:4000').replace(/\/+$/, ''),

  // STAGE 2: cache
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  // How long a cached rate may be used. Longer = faster and cheaper, but staler.
  fxCacheTtlSeconds: Number(process.env.FX_CACHE_TTL_SECONDS ?? 30),

  // STAGE 3: events. Inventory is no longer called over HTTP.
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(','),
};
```

**What changed:** the inventory call is gone. The order is saved as `PENDING` and `OrderPlaced` is
published, and `onInventoryResult()` later moves the order to `CONFIRMED` or `REJECTED`.

**Replace** `order-lab/order-service/src/orders/orders.service.ts`

```ts
import { BadRequestException, Injectable, Logger, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService } from '../db/db.service.js';
import { FxClient } from '../fx/fx.client.js';
import { KafkaService } from '../messaging/kafka.service.js';
import { InventoryResult, OrderPlaced, TOPICS } from '../messaging/events.js';
import { CATALOG } from './catalog.js';

export interface PlaceOrderInput {
  sku: string;
  quantity: number;
  currency?: string;
}

/** Measures how long one step takes, so the response can show where time went. */
async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await fn();
  return [result, Math.round(performance.now() - start)];
}

export function validate(input: PlaceOrderInput) {
  const sku = String(input?.sku ?? '').toUpperCase();
  const quantity = Number(input?.quantity);
  const currency = String(input?.currency ?? 'LKR').toUpperCase();
  const product = CATALOG[sku];

  if (!product) throw new BadRequestException(`Unknown sku. Try one of: ${Object.keys(CATALOG).join(', ')}`);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    throw new BadRequestException('quantity must be a whole number from 1 to 100');
  }
  return { sku, quantity, currency, product };
}

/**
 * STAGE 3: event-driven.
 *
 *   client -> order-service -> FX (cached)
 *                           -> Postgres: save order as PENDING
 *                           -> Kafka: publish OrderPlaced
 *                           <- 202 Accepted          (inventory not involved yet)
 *
 *   inventory-service consumes OrderPlaced, reserves stock, publishes the result.
 *   order-service consumes the result and marks the order CONFIRMED / REJECTED.
 *
 * KNOWN BUG (on purpose): saving to Postgres and publishing to Kafka are two
 * separate writes. If Kafka is down after the INSERT, the order stays PENDING
 * forever. Stage 4 fixes this with the outbox pattern.
 */
@Injectable()
export class OrdersService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly db: DbService,
    private readonly fx: FxClient,
    private readonly kafka: KafkaService,
  ) {}

  async onApplicationBootstrap() {
    await this.kafka.subscribe<InventoryResult>('order-service', TOPICS.inventoryResults, (e) => this.onInventoryResult(e));
  }

  async placeOrder(input: PlaceOrderInput) {
    const started = performance.now();
    const { sku, quantity, currency, product } = validate(input);
    const id = randomUUID();

    const [fx, fxMs] = await timed(() => this.fx.getRate('USD', currency));
    const total = Number((product.priceUsd * quantity * fx.rate).toFixed(2));

    // Write 1: the database
    const [order, dbMs] = await timed(() =>
      this.db
        .query(
          `INSERT INTO orders (id, sku, quantity, currency, unit_price_usd, fx_rate, total, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING') RETURNING *`,
          [id, sku, quantity, currency, product.priceUsd, fx.rate, total],
        )
        .then((r) => r.rows[0]),
    );

    // Write 2: Kafka. If this fails, write 1 has already happened. (The dual-write problem.)
    const event: OrderPlaced = {
      eventId: randomUUID(),
      type: 'OrderPlaced',
      occurredAt: new Date().toISOString(),
      orderId: id,
      sku,
      quantity,
    };
    const [, publishMs] = await timed(() =>
      this.kafka.publish([{ topic: TOPICS.ordersPlaced, key: id, value: event }]),
    );

    return {
      order,
      fx: { rate: fx.rate, asOf: fx.asOf, source: fx.source },
      timings: { fxMs, dbMs, publishMs, totalMs: Math.round(performance.now() - started) },
      next: `GET /orders/${id}`,
    };
  }

  /** Called for every message on inventory.results. Safe to run twice for the same order. */
  private async onInventoryResult(event: InventoryResult) {
    const status = event.type === 'StockReserved' ? 'CONFIRMED' : 'REJECTED';
    const { rowCount } = await this.db.query(
      `UPDATE orders SET status = $2, reason = $3, updated_at = now()
       WHERE id = $1 AND status = 'PENDING'`,
      [event.orderId, status, event.reason ?? null],
    );
    if (rowCount) this.logger.log(`Order ${event.orderId} -> ${status}`);
  }

  async get(id: string) {
    const { rows } = await this.db.query('SELECT * FROM orders WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('Order not found');
    return rows[0];
  }

  async list(limit: number) {
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? limit : 20, 1), 100);
    const { rows } = await this.db.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT $1', [safeLimit]);
    return rows;
  }
}
```

`onInventoryResult()` only updates orders that are still `PENDING`, so processing the same
result twice changes nothing.

**What changed:** `201` becomes `202`.

**Replace** `order-lab/order-service/src/orders/orders.controller.ts`

```ts
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { OrdersService } from './orders.service.js';
import type { PlaceOrderInput } from './orders.service.js';

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  // STAGE 3: 202 Accepted. We have the order, but it is not finished yet.
  // The client polls GET /orders/:id to see CONFIRMED or REJECTED.
  @Post()
  @HttpCode(202)
  place(@Body() body: PlaceOrderInput) {
    return this.orders.placeOrder(body);
  }

  @Get()
  list(@Query('limit') limit?: string) {
    return this.orders.list(Number(limit ?? 20));
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.get(id);
  }
}
```

**What changed:** `InventoryClient` is replaced by `KafkaService`.

**Replace** `order-lab/order-service/src/app.module.ts`

```ts
import { Module } from '@nestjs/common';
import { DbService } from './db/db.service.js';
import { FxClient } from './fx/fx.client.js';
import { KafkaService } from './messaging/kafka.service.js';
import { OrdersController } from './orders/orders.controller.js';
import { OrdersService } from './orders/orders.service.js';

// STAGE 3: InventoryClient (HTTP) is replaced by KafkaService (events).
@Module({
  controllers: [OrdersController],
  providers: [DbService, FxClient, KafkaService, OrdersService],
})
export class AppModule {}
```

The HTTP client for inventory is no longer used:

```bash
# Terminal C, in order-lab/
rm -r order-service/src/inventory
```

Restart **both** services (Ctrl+C, then `npm run start:dev`, in terminals A and B). Each should log
`Connected to Kafka` and `Consuming ...`.

Optional: `docker compose --profile ui up -d` starts a Kafka UI on http://localhost:8080, where
you can watch the topics and consumer groups.

## 3.4 Try it

```bash
# Terminal C
curl -s -X POST localhost:3000/orders -H 'content-type: application/json' \
     -d '{"sku":"TSHIRT-001","quantity":1,"currency":"EUR"}'
curl -s localhost:3000/orders/<id-from-the-response>     # PENDING, then CONFIRMED a moment later
```

```bash
# Terminal C, in order-lab/
curl -s -X POST localhost:3001/stock/reset > /dev/null
node scripts/load.mjs
curl -s 'localhost:3000/orders?limit=5'
```

📝 **Record** p50, p95 and throughput. Also note how long it takes until no order is `PENDING`.

## 3.5 Inventory goes down, orders keep coming

1. Stop `inventory-service` with **Ctrl+C** in terminal A.
2. `node scripts/load.mjs --requests 30`. All 30 get `202`.
3. `curl -s 'localhost:3000/orders?limit=30'`. All are `PENDING`.
4. Start `inventory-service` again (terminal A) and watch it catch up from its last committed offset.

## 3.6 The dual-write bug (on purpose)

```bash
# Terminal C, in order-lab/
docker compose stop kafka
curl -s -X POST localhost:3000/orders -H 'content-type: application/json' \
     -d '{"sku":"TSHIRT-001","quantity":1,"currency":"USD"}'     # 500 after a few seconds
curl -s 'localhost:3000/orders?limit=3'                          # ...but the order is saved: PENDING
docker compose start kafka
```

Wait for Kafka to come back and look at that order again. It stays `PENDING` **forever**. The
database write succeeded and the Kafka write didn't, and nothing will ever retry it.

> **Q3.1** Compare p50 with Stage 1. Inventory still takes 200 ms per order. Where did that time
> go?
>
> **Q3.2** The customer gets `202` and an order that might later be `REJECTED`. What must the
> front-end do differently now?
>
> **Q3.3** Explain the dual-write bug in your own words. Would publishing to Kafka *first* and
> writing to Postgres second fix it?

---

# Stage 4: Transactional outbox

```
order-service ─▶ Postgres, ONE transaction:  INSERT order (PENDING)
                                             INSERT outbox row (OrderPlaced)
              ◀─ 202
OutboxRelay, every 500 ms:  unpublished outbox rows ─▶ Kafka ─▶ mark as published
```

We can't make Postgres and Kafka commit together. We *can* make the order and the event commit
together, by writing the event into a table in the same database. A relay moves events from the
table to Kafka and retries until Kafka accepts them.

Only `order-service` changes. `inventory-service` is already idempotent (see `reserve()` in
Stage 1), and this stage depends on that.

**What changed:** the `outbox` table, plus a partial index on unpublished rows.

**Replace** `order-lab/order-service/src/db/db.service.ts`

```ts
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import pg from 'pg';
import { config } from '../config.js';

// Tables are created on start-up, so there is no separate migration step.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY,
  sku             text        NOT NULL,
  quantity        int         NOT NULL CHECK (quantity > 0),
  currency        text        NOT NULL,
  unit_price_usd  numeric(12,2) NOT NULL,
  fx_rate         numeric(18,6) NOT NULL,
  total           numeric(14,2) NOT NULL,
  status          text        NOT NULL,
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- STAGE 4: events waiting to be published, written in the SAME transaction as the order.
CREATE TABLE IF NOT EXISTS outbox (
  id            uuid PRIMARY KEY,           -- the event id
  topic         text        NOT NULL,
  msg_key       text        NOT NULL,
  payload       jsonb       NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz                 -- NULL = not sent to Kafka yet
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (created_at) WHERE published_at IS NULL;
`;

@Injectable()
export class DbService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbService.name);
  readonly pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

  async onModuleInit() {
    await this.pool.query(SCHEMA);
    this.logger.log('Database ready');
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  query<T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) {
    return this.pool.query<T>(sql, params);
  }

  /** Runs fn inside BEGIN/COMMIT. Any error rolls everything back. */
  async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
```

**What changed:** `placeOrder()` writes the order *and* the outbox row in one `transaction()`. It
no longer talks to Kafka at all.

**Replace** `order-lab/order-service/src/orders/orders.service.ts`

```ts
import { BadRequestException, Injectable, Logger, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DbService } from '../db/db.service.js';
import { FxClient } from '../fx/fx.client.js';
import { KafkaService } from '../messaging/kafka.service.js';
import { InventoryResult, OrderPlaced, TOPICS } from '../messaging/events.js';
import { CATALOG } from './catalog.js';

export interface PlaceOrderInput {
  sku: string;
  quantity: number;
  currency?: string;
}

/** Measures how long one step takes, so the response can show where time went. */
async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const start = performance.now();
  const result = await fn();
  return [result, Math.round(performance.now() - start)];
}

export function validate(input: PlaceOrderInput) {
  const sku = String(input?.sku ?? '').toUpperCase();
  const quantity = Number(input?.quantity);
  const currency = String(input?.currency ?? 'LKR').toUpperCase();
  const product = CATALOG[sku];

  if (!product) throw new BadRequestException(`Unknown sku. Try one of: ${Object.keys(CATALOG).join(', ')}`);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    throw new BadRequestException('quantity must be a whole number from 1 to 100');
  }
  return { sku, quantity, currency, product };
}

/**
 * STAGE 4: transactional outbox.
 *
 *   client -> order-service -> FX (cached)
 *                           -> Postgres, ONE transaction:
 *                                INSERT order (PENDING)
 *                                INSERT outbox row (OrderPlaced)
 *                           <- 202 Accepted
 *
 *   OutboxRelay (every 500 ms): read unpublished outbox rows -> Kafka -> mark published
 *
 * Either both rows are saved or neither is. Kafka being down no longer loses
 * events: they wait in the outbox and are sent when Kafka is back.
 */
@Injectable()
export class OrdersService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly db: DbService,
    private readonly fx: FxClient,
    private readonly kafka: KafkaService,
  ) {}

  async onApplicationBootstrap() {
    await this.kafka.subscribe<InventoryResult>('order-service', TOPICS.inventoryResults, (e) => this.onInventoryResult(e));
  }

  async placeOrder(input: PlaceOrderInput) {
    const started = performance.now();
    const { sku, quantity, currency, product } = validate(input);
    const id = randomUUID();

    const [fx, fxMs] = await timed(() => this.fx.getRate('USD', currency));
    const total = Number((product.priceUsd * quantity * fx.rate).toFixed(2));

    const event: OrderPlaced = {
      eventId: randomUUID(),
      type: 'OrderPlaced',
      occurredAt: new Date().toISOString(),
      orderId: id,
      sku,
      quantity,
    };

    // One local transaction instead of two separate writes. No Kafka call here.
    const [order, dbMs] = await timed(() =>
      this.db.transaction(async (tx) => {
        const { rows } = await tx.query(
          `INSERT INTO orders (id, sku, quantity, currency, unit_price_usd, fx_rate, total, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING') RETURNING *`,
          [id, sku, quantity, currency, product.priceUsd, fx.rate, total],
        );
        await tx.query('INSERT INTO outbox (id, topic, msg_key, payload) VALUES ($1, $2, $3, $4)', [
          event.eventId,
          TOPICS.ordersPlaced,
          id,
          JSON.stringify(event),
        ]);
        return rows[0];
      }),
    );

    return {
      order,
      fx: { rate: fx.rate, asOf: fx.asOf, source: fx.source },
      timings: { fxMs, dbMs, totalMs: Math.round(performance.now() - started) },
      next: `GET /orders/${id}`,
    };
  }

  /** Called for every message on inventory.results. Safe to run twice for the same order. */
  private async onInventoryResult(event: InventoryResult) {
    const status = event.type === 'StockReserved' ? 'CONFIRMED' : 'REJECTED';
    const { rowCount } = await this.db.query(
      `UPDATE orders SET status = $2, reason = $3, updated_at = now()
       WHERE id = $1 AND status = 'PENDING'`,
      [event.orderId, status, event.reason ?? null],
    );
    if (rowCount) this.logger.log(`Order ${event.orderId} -> ${status}`);
  }

  async get(id: string) {
    const { rows } = await this.db.query('SELECT * FROM orders WHERE id = $1', [id]);
    if (!rows[0]) throw new NotFoundException('Order not found');
    return rows[0];
  }

  async list(limit: number) {
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? limit : 20, 1), 100);
    const { rows } = await this.db.query('SELECT * FROM orders ORDER BY created_at DESC LIMIT $1', [safeLimit]);
    return rows;
  }
}
```

The relay:

**Create** `order-lab/order-service/src/outbox/outbox.relay.ts`

```ts
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { DbService } from '../db/db.service.js';
import { KafkaService } from '../messaging/kafka.service.js';

const POLL_EVERY_MS = 500;
const BATCH_SIZE = 100;

/**
 * STAGE 4: the outbox relay (polling publisher).
 *
 * Every 500 ms:
 *   1. lock up to 100 unpublished rows   (FOR UPDATE SKIP LOCKED: several relays can run safely)
 *   2. send them to Kafka
 *   3. mark them published, commit
 *
 * If Kafka is down, step 2 fails, the transaction rolls back, and the rows are
 * tried again next time. Nothing is lost.
 *
 * Delivery is AT LEAST ONCE: if we crash after step 2 but before step 3, the
 * same events are sent again on restart. That is why consumers must be
 * idempotent (inventory-service uses the order id as a primary key).
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private busy = false;
  private failing = false;

  constructor(
    private readonly db: DbService,
    private readonly kafka: KafkaService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.tick(), POLL_EVERY_MS);
    this.logger.log(`Outbox relay polling every ${POLL_EVERY_MS} ms`);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async tick() {
    if (this.busy) return; // previous round still running
    this.busy = true;
    try {
      const sent = await this.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ id: string; topic: string; msg_key: string; payload: unknown }>(
          `SELECT id, topic, msg_key, payload FROM outbox
           WHERE published_at IS NULL
           ORDER BY created_at
           LIMIT $1
           FOR UPDATE SKIP LOCKED`,
          [BATCH_SIZE],
        );
        if (rows.length === 0) return 0;

        await this.kafka.publish(rows.map((r) => ({ topic: r.topic, key: r.msg_key, value: r.payload })));

        await tx.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1::uuid[])', [rows.map((r) => r.id)]);
        return rows.length;
      });

      if (this.failing) this.logger.log('Kafka is reachable again, draining the outbox');
      this.failing = false;
      if (sent > 0) this.logger.log(`Published ${sent} event(s)`);
    } catch (err) {
      // Log once per outage, not every 500 ms.
      if (!this.failing) this.logger.warn(`Cannot publish, will retry: ${(err as Error).message}`);
      this.failing = true;
    } finally {
      this.busy = false;
    }
  }

  async stats() {
    const { rows } = await this.db.query(
      `SELECT count(*) FILTER (WHERE published_at IS NULL)::int     AS waiting,
              count(*) FILTER (WHERE published_at IS NOT NULL)::int AS published
       FROM outbox`,
    );
    return rows[0];
  }
}
```

- `FOR UPDATE SKIP LOCKED` lets several relay instances run at the same time without sending the
  same row twice in parallel.
- If Kafka is down, `publish` throws, the transaction rolls back, and the rows stay unpublished
  for the next round.
- If the process dies *after* Kafka accepted the batch but *before* `COMMIT`, the batch is sent
  again. That is **at-least-once** delivery, and it is why consumers must be idempotent.

**Create** `order-lab/order-service/src/outbox/outbox.controller.ts`

```ts
import { Controller, Get } from '@nestjs/common';
import { OutboxRelay } from './outbox.relay.js';

@Controller('outbox')
export class OutboxController {
  constructor(private readonly relay: OutboxRelay) {}

  // GET /outbox/stats  ->  { waiting, published }
  @Get('stats')
  stats() {
    return this.relay.stats();
  }
}
```

**What changed:** `OutboxRelay` and `OutboxController` are registered.

**Replace** `order-lab/order-service/src/app.module.ts`

```ts
import { Module } from '@nestjs/common';
import { DbService } from './db/db.service.js';
import { FxClient } from './fx/fx.client.js';
import { KafkaService } from './messaging/kafka.service.js';
import { OrdersController } from './orders/orders.controller.js';
import { OrdersService } from './orders/orders.service.js';
import { OutboxController } from './outbox/outbox.controller.js';
import { OutboxRelay } from './outbox/outbox.relay.js';

// STAGE 4: adds the outbox relay and GET /outbox/stats.
@Module({
  controllers: [OrdersController, OutboxController],
  providers: [DbService, FxClient, KafkaService, OrdersService, OutboxRelay],
})
export class AppModule {}
```

Restart `order-service` (terminal B). It should log `Outbox relay polling every 500 ms`.

## 4.1 Normal run

```bash
# Terminal C, in order-lab/
curl -s -X POST localhost:3001/stock/reset > /dev/null
node scripts/load.mjs
curl -s localhost:3000/outbox/stats
```

## 4.2 Kafka goes down, nothing is lost

```bash
# Terminal C, in order-lab/
docker compose stop kafka
node scripts/load.mjs --requests 20 --sku TSHIRT-001      # all 202, and fast
curl -s localhost:3000/outbox/stats                        # "waiting": 20
docker compose start kafka
# wait ~30 s
curl -s localhost:3000/outbox/stats                        # "waiting": 0
curl -s 'localhost:3000/orders?limit=20'                   # CONFIRMED
```

## 4.3 At-least-once: deliver everything twice

Simulate the relay crashing after sending: mark every event as unpublished again.

```bash
# Terminal C, in order-lab/
curl -s localhost:3001/stock                                # note the numbers
docker compose exec postgres psql -U lab -d orders -c "UPDATE outbox SET published_at = NULL"
# wait ~10 s and watch the inventory-service log: "(duplicate)"
curl -s localhost:3001/stock                                # same numbers?
```

Every event was delivered twice, and the stock didn't change.

## 4.4 Stretch: scale the consumer

`orders.placed` has 3 partitions. Start a second inventory instance in a **fourth** terminal:

```bash
# Terminal D, in order-lab/inventory-service/
PORT=3002 npm run start:dev
```

In terminal C (in `order-lab/`), run `node scripts/load.mjs --requests 300` and watch both logs. Kafka rebalances the partitions
between the two instances.

> **Q4.1** Why does the relay use `FOR UPDATE SKIP LOCKED`?
>
> **Q4.2** In 4.3 every event arrived twice. Point to the exact line that kept the stock
> correct.
>
> **Q4.3** The outbox adds a table, a poller and up to 500 ms of delay. When is it *not* worth
> it?
>
> **Q4.4** What happens with 4 inventory instances and 3 partitions?
>
> **Q4.5** How would you build this with AWS managed services? Consider DynamoDB Streams,
> EventBridge, SQS and Lambda.

---

## Lab report (submit within one week)

One PDF, at most 6 pages.

1. **Results table.** One row per stage: status codes, p50, p95, throughput, and the FX
   `api`/`cache` split. Include screenshots of the load test output.
2. **Answers** to the questions marked **Q**, a few sentences each.
3. **One Architecture Decision Record (ADR):** *"Order → inventory communication: synchronous
   HTTP vs events with an outbox."* Use these headings: Context, Decision, Alternatives
   considered (at least two, each with why you rejected it), Consequences (good *and* bad).
4. **Cloud and GitOps (Part 1).** How does GitHub deploy to AWS without a stored access key? What
   does the trust policy's `sub` condition protect against?

| Part | Marks |
|---|---|
| Evidence (results table, screenshots) | 25 |
| Reasoning (answers explain *why*, not just *what*) | 40 |
| ADR (real alternatives, honest trade-offs) | 20 |
| Cloud and GitOps | 15 |

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `docker compose up`: port 5432 / 6379 / 9092 already in use | Something else on your laptop uses that port (often a local Postgres). Stop it, or change the left-hand port in `docker-compose.yml` and the matching URL in `config.ts`. |
| Kafka isn't healthy | Give it 20–30 s, then `docker compose logs kafka`. |
| A service starts but consumes nothing for ~30 s | The previous instance didn't leave its consumer group cleanly, so Kafka waits for its session to expire. Always stop services with Ctrl+C. |
| *FX service unreachable* or `429` | Run Part 1 locally (`npm run dev` in `fx-rate-service/`), set `FX_API_URL=http://localhost:4000` in `order-lab/order-service/.env`, restart order-service. |
| `ENOENT ... docker-compose.yml` or `no configuration file provided` | You ran `docker compose` outside `order-lab/`. `cd` there first. |
| `Cannot find module` for `scripts/load.mjs` | Run the load test from `order-lab/`, not from a service folder. |
| `FX_API_URL` seems ignored (calls go to `localhost:4000`) | The `.env` must be `order-lab/order-service/.env`, next to `package.json`. Restart order-service after editing it. |
| *Cannot find module '.../something.js'* | ES modules: relative imports need the `.js` ending. Check that you created every file for the stage. |
| Old behaviour after changing files | Restart the service (Ctrl+C, `npm run start:dev`). |
| Start again from a clean state | `docker compose down -v` deletes all data, then `docker compose up -d`. |

To see everything you changed since the starter, run `git diff` against the commit you made in
step 3. Committing at the end of each stage makes the report easier: `git diff` between two
commits shows exactly what one architecture change cost in code.
