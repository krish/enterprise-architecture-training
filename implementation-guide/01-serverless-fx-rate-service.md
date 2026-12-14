# Part 1: Build a serverless API on AWS and deploy it with GitOps

**Deep Root Series · Cloud architecture lab · UCSC IS3221**

In this tutorial you build a small **FX rate service**, a shared "information service" that
returns currency exchange rates. You build it from an empty folder, run it on your laptop
without an AWS account, and then deploy it to AWS with **GitHub Actions**. GitHub doesn't hold an
AWS access key at all: it proves who it is with **OIDC**.

```
 git push ──▶ GitHub Actions ──OIDC token──▶ AWS STS ──temporary credentials──▶ osls deploy
                                                                                    │
                                                                                    ▼
   client ──HTTPS──▶ API Gateway (HTTP API) ──▶ Lambda (Node.js 24, arm64) ──▶ JSON
```

| Endpoint | Returns |
|---|---|
| `GET /health` | service name, version, region |
| `GET /rates?base=USD` | every rate for one base currency |
| `GET /rates/{pair}` | one rate, e.g. `/rates/USD-LKR` |

> The rates are **simulated**: a fixed table plus a small drift that changes every minute. That
> keeps the service self-contained (no third-party API key) while still behaving like real data
> that goes stale.

In Part 2 you build an order system that calls this API to price orders in LKR, EUR and so on.

---

## What you need

| Tool | Version | Check |
|---|---|---|
| Node.js | 24 LTS (22.13+ works) | `node -v` |
| Git and a GitHub account | | `git --version` |
| AWS account + AWS CLI | only for the deploy steps (8 onwards) | `aws --version` |

**Windows:** use **Git Bash** for every command.

We use **[osls](https://github.com/oss-serverless/osls)**, the open-source continuation of
Serverless Framework v3. It is a drop-in replacement: same `serverless.yml`/`serverless.ts`
format, same plugins, no account or licence key.

---

## Step 1: Create the project

One Git repository holds everything. The service lives in its own folder, and the GitHub
workflow and the IAM template live at the **repository root**. This matters: GitHub only runs
workflows from `.github/workflows/` at the root of the repository.

```
krish-enterprise-architecture-lab/                         ← repository root (git init here)
├── .github/
│   └── workflows/
│       └── deploy-fx-rate-service.yml          (step 9b)
├── infra/
│   └── github-oidc-deploy-role.yml             (step 9a)
└── fx-rate-service/                            ← the service (npm commands run here)
    ├── package.json, tsconfig.json, serverless.ts
    ├── events/
    └── src/
        ├── handlers/   lib/   local/
```

> **Every file path in this tutorial is relative to the repository root.** A path that starts
> with `fx-rate-service/` goes inside the service folder; `.github/` and `infra/` go at the
> root. Each command block starts with a comment saying where to run it.

```bash
# anywhere
mkdir krish-enterprise-architecture-lab && cd krish-enterprise-architecture-lab
git init
mkdir fx-rate-service && cd fx-rate-service
npm init -y
```

Install the tools. They are all dev dependencies, because the Lambda bundle will contain only
our own code.

```bash
# in fx-rate-service/
npm install -D osls@4 serverless-esbuild esbuild typescript@5 tsx \
               @types/aws-lambda @types/node@24 cross-env
```

| Package | Why we need it |
|---|---|
| `osls` | Turns `serverless.ts` into CloudFormation and deploys it. Also provides the `AWS` type. |
| `serverless-esbuild`, `esbuild` | Bundle each TypeScript handler into one small JavaScript file |
| `typescript` | Type checking (`tsc --noEmit`) |
| `tsx` | Runs TypeScript directly; we use it for the local dev server |
| `@types/aws-lambda` | Types for API Gateway events and Lambda handlers |
| `cross-env` | Sets environment variables in npm scripts on macOS, Linux and Windows alike |

Open `fx-rate-service/package.json` and replace the `"scripts"` section with:

**Replace the scripts section in** `fx-rate-service/package.json`

```json
"scripts": {
  "dev": "tsx src/local/dev-server.ts",
  "typecheck": "tsc --noEmit",
  "invoke:health": "cross-env AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local osls invoke local --function health",
  "invoke:rate": "cross-env AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local osls invoke local --function getRate --path events/get-rate.json",
  "invoke:rates": "cross-env AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local osls invoke local --function listRates --path events/list-rates.json",
  "package": "cross-env AWS_ACCESS_KEY_ID=local AWS_SECRET_ACCESS_KEY=local osls package --stage dev",
  "deploy": "osls deploy --stage dev",
  "info": "osls info --stage dev",
  "remove": "osls remove --stage dev"
},
```

> **Why the dummy credentials?** osls refuses to start without *some* AWS credentials, even for
> commands that never call AWS (`invoke local`, `package`). `cross-env` gives those commands
> fake ones. `deploy` gets no dummy values, so it uses your real credentials.

**Create** `fx-rate-service/tsconfig.json`

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "commonjs",
    "moduleResolution": "node",
    "lib": ["ES2023"],
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "noEmit": true,
    "types": ["node", "aws-lambda"]
  },
  "include": ["src/**/*.ts", "serverless.ts"]
}
```

`noEmit` is set because TypeScript only checks the code. esbuild produces the JavaScript.

**Create** `fx-rate-service/.gitignore`

```text
node_modules/
.serverless/
.esbuild/
dist/
.env
```

`.serverless/` and `.esbuild/` are build output. Never commit them.

---

## Step 2: Shared HTTP helpers

Every handler returns JSON with the same headers. Put that in one place.

**Create** `fx-rate-service/src/lib/http.ts`

```ts
import type { APIGatewayProxyResultV2 } from 'aws-lambda';

const SERVICE_VERSION = process.env.SERVICE_VERSION ?? 'local';

/** JSON response with headers every caller can rely on. */
export function json(statusCode: number, body: unknown, cacheSeconds = 0): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json',
      'x-service-version': SERVICE_VERSION,
      // Tells well-behaved clients how long they may cache this answer.
      'cache-control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store',
    },
    body: JSON.stringify(body),
  };
}

/**
 * Pretend to be a slow third-party provider. Real FX providers are often
 * 100-300 ms away; this makes the effect of caching visible in the lab.
 */
export async function simulateProviderLatency(): Promise<void> {
  const ms = Number(process.env.SIMULATED_LATENCY_MS ?? 0);
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}
```

Two things to point out:

- `x-service-version` comes from an environment variable. In step 10 we change it, push, and see
  the new version come out of AWS, which proves the pipeline deployed.
- `simulateProviderLatency()` makes the service as slow as a real third-party FX provider (about
  120 ms). In Part 2 this is what makes caching worth it.

---

## Step 3: The first function and `serverless.ts`

The simplest possible handler:

**Create** `fx-rate-service/src/handlers/health.ts`

```ts
import type { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { json } from '../lib/http';

// GET /health
export const handler: APIGatewayProxyHandlerV2 = async () => {
  return json(200, {
    status: 'ok',
    service: 'fx-rate-service',
    version: process.env.SERVICE_VERSION ?? 'local',
    region: process.env.AWS_REGION ?? 'local',
    time: new Date().toISOString(),
  });
};
```

A Lambda handler is just an `async` function. It receives the event API Gateway sends (HTTP API,
payload format 2.0) and returns `{ statusCode, headers, body }`.

Now describe the service. This is **infrastructure as code**: everything AWS needs to create is
in this one typed file.

**Create** `fx-rate-service/serverless.ts`

```ts
import type { AWS } from 'osls';

/**
 * fx-rate-service: a small shared "information service" that returns
 * (simulated) currency exchange rates.
 *
 *   API Gateway (HTTP API)  ->  Lambda (Node.js 24, arm64)
 *
 * Deployed by GitHub Actions using OIDC (no AWS keys stored in GitHub).
 */
const config: AWS = {
  service: 'fx-rate-service',

  // Bundles each TypeScript handler into one small JS file with esbuild.
  plugins: ['serverless-esbuild'],

  provider: {
    name: 'aws',
    runtime: 'nodejs24.x',
    architecture: 'arm64', // Graviton: cheaper per ms than x86_64
    region: 'us-west-1', // US West (N. California)
    stage: "${opt:stage, 'dev'}",
    memorySize: 256,
    timeout: 10,
    logRetentionInDays: 7,

    environment: {
      // Change this, push to main, and watch the pipeline deploy it.
      SERVICE_VERSION: '1.0.0',
      // Pretend to be a slow third-party provider (see src/lib/http.ts).
      SIMULATED_LATENCY_MS: '120',
    },

    httpApi: {
      cors: true,
    },

    stackTags: {
      project: 'krish-enterprise-architecture-lab',
      owner: 'deep-root-series',
    },
  },

  functions: {
    health: {
      handler: 'src/handlers/health.handler',
      events: [{ httpApi: { method: 'GET', path: '/health' } }],
    },
  },

  custom: {
    esbuild: {
      bundle: true,
      minify: false,
      sourcemap: true,
      target: 'node24',
      platform: 'node',
      // The AWS SDK v3 is already in the Lambda runtime; don't ship it.
      exclude: ['@aws-sdk/*'],
    },
  },
};

module.exports = config;
```

Walk through it:

| Section | What it means |
|---|---|
| `service` | Name of the CloudFormation stack: `fx-rate-service-<stage>` |
| `plugins` | `serverless-esbuild` bundles TypeScript during `package`, `deploy` and `invoke local` |
| `provider.runtime` / `architecture` | Node.js 24 on **arm64** (Graviton): about 20% cheaper per ms than x86 |
| `provider.region` | `us-west-1` (US West, N. California). Every command in this tutorial uses the same region. |
| `provider.stage` | `--stage prod` from the CLI, otherwise `dev`. One stack per stage. |
| `logRetentionInDays` | CloudWatch logs are kept 7 days. The default is *forever*, which you pay for. |
| `httpApi.cors` | Browsers on other domains may call the API |
| `functions.health.events` | `GET /health` on the HTTP API invokes this function |
| `custom.esbuild.exclude` | The AWS SDK v3 is already in the Lambda runtime, so we don't bundle it |

Run the function on your laptop. No AWS account is needed:

```bash
# in fx-rate-service/
npm run invoke:health
```

Expected output (the time will differ):

```json
{
    "statusCode": 200,
    "headers": {
        "content-type": "application/json",
        "x-service-version": "1.0.0",
        "cache-control": "no-store"
    },
    "body": "{\"status\":\"ok\",\"service\":\"fx-rate-service\",\"version\":\"1.0.0\",\"region\":\"us-west-1\",\"time\":\"...\"}"
}
```

That object is exactly what Lambda hands back to API Gateway.

---

## Step 4: The rate engine and the rate functions

The business logic doesn't depend on Lambda at all. Keep it that way: it is plain TypeScript you
could unit-test or move anywhere.

**Create** `fx-rate-service/src/lib/rate-engine.ts`

```ts
/**
 * Simulated FX rate engine.
 *
 * Rates are NOT real market data. They are generated from a fixed base table
 * (USD per unit) plus a small, deterministic drift that changes every minute.
 * Deterministic means every Lambda instance returns the same rate for the same
 * minute, so a cached value and a fresh value can be compared honestly.
 */

// 1 USD = <value> units of the currency (approximate, for teaching only)
const USD_BASE: Record<string, number> = {
  USD: 1,
  LKR: 299.5,
  EUR: 0.92,
  GBP: 0.79,
  INR: 85.2,
  JPY: 151.4,
  AUD: 1.52,
  SGD: 1.34,
};

export const SUPPORTED_CURRENCIES = Object.keys(USD_BASE);

export interface FxRate {
  pair: string; // e.g. USD-LKR
  base: string;
  quote: string;
  rate: number; // 1 base = rate quote
  asOf: string; // start of the minute this rate belongs to
  validForSeconds: number; // how long this rate stays the same
  source: 'simulated';
}

export class UnsupportedCurrencyError extends Error {
  constructor(public readonly currency: string) {
    super(`Unsupported currency: ${currency}`);
  }
}

/** Small stable number per currency so each one drifts differently. */
function phaseOf(currency: string): number {
  let h = 0;
  for (const ch of currency) h = (h * 31 + ch.charCodeAt(0)) % 997;
  return h / 997;
}

/** USD value of the currency for a given minute, with up to +/-0.5% drift. */
function usdRateAt(currency: string, minute: number): number {
  const base = USD_BASE[currency];
  if (base === undefined) throw new UnsupportedCurrencyError(currency);
  if (currency === 'USD') return 1;
  const drift = 0.005 * Math.sin(minute / 7 + phaseOf(currency) * 2 * Math.PI);
  return base * (1 + drift);
}

export function getRate(baseCcy: string, quoteCcy: string, now: Date = new Date()): FxRate {
  const base = baseCcy.toUpperCase();
  const quote = quoteCcy.toUpperCase();
  const minute = Math.floor(now.getTime() / 60_000);

  // Cross rate through USD: base -> USD -> quote
  const rate = usdRateAt(quote, minute) / usdRateAt(base, minute);
  const asOf = new Date(minute * 60_000);
  const secondsLeftInMinute = 60 - Math.floor((now.getTime() % 60_000) / 1000);

  return {
    pair: `${base}-${quote}`,
    base,
    quote,
    rate: Number(rate.toFixed(6)),
    asOf: asOf.toISOString(),
    validForSeconds: secondsLeftInMinute,
    source: 'simulated',
  };
}

export function getAllRates(baseCcy: string, now: Date = new Date()): FxRate[] {
  return SUPPORTED_CURRENCIES.filter((c) => c !== baseCcy.toUpperCase()).map((quote) =>
    getRate(baseCcy, quote, now),
  );
}
```

- **Deterministic per minute:** every Lambda instance computes the same rate for the same minute.
  That matters in Part 2, where we compare cached and fresh values.
- **Cross rates through USD:** EUR→LKR is (USD→LKR) / (USD→EUR).
- `validForSeconds` tells callers how long the rate stays the same.

Now the two handlers. Their job is HTTP only: read the input, call the engine, map errors to
status codes.

**Create** `fx-rate-service/src/handlers/get-rate.ts`

```ts
import type { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { json, simulateProviderLatency } from '../lib/http';
import { getRate, SUPPORTED_CURRENCIES, UnsupportedCurrencyError } from '../lib/rate-engine';

// GET /rates/{pair}   e.g. /rates/USD-LKR
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  const pair = (event.pathParameters?.pair ?? '').toUpperCase();
  const match = /^([A-Z]{3})-([A-Z]{3})$/.exec(pair);

  if (!match) {
    return json(400, { error: 'Pair must look like USD-LKR', supported: SUPPORTED_CURRENCIES });
  }

  await simulateProviderLatency();

  try {
    const rate = getRate(match[1], match[2]);
    return json(200, rate, rate.validForSeconds);
  } catch (err) {
    if (err instanceof UnsupportedCurrencyError) {
      return json(404, { error: err.message, supported: SUPPORTED_CURRENCIES });
    }
    throw err;
  }
};
```

**Create** `fx-rate-service/src/handlers/list-rates.ts`

```ts
import type { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { json, simulateProviderLatency } from '../lib/http';
import { getAllRates, SUPPORTED_CURRENCIES, UnsupportedCurrencyError } from '../lib/rate-engine';

// GET /rates?base=USD
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  const base = (event.queryStringParameters?.base ?? 'USD').toUpperCase();

  await simulateProviderLatency();

  try {
    const rates = getAllRates(base);
    return json(200, { base, rates }, rates[0]?.validForSeconds ?? 0);
  } catch (err) {
    if (err instanceof UnsupportedCurrencyError) {
      return json(404, { error: err.message, supported: SUPPORTED_CURRENCIES });
    }
    throw err;
  }
};
```

Note the third argument to `json(...)`: the response carries `cache-control: max-age=<seconds
left in this minute>`. The service tells its callers how long they may cache the answer.

Register the two functions. In `fx-rate-service/serverless.ts`, add them under `functions`, after `health`:

```ts
    listRates: {
      handler: 'src/handlers/list-rates.handler',
      events: [{ httpApi: { method: 'GET', path: '/rates' } }],
    },
    getRate: {
      handler: 'src/handlers/get-rate.handler',
      events: [{ httpApi: { method: 'GET', path: '/rates/{pair}' } }],
    },
```

<details>
<summary>Full file at this point: <code>fx-rate-service/serverless.ts</code></summary>

```ts
import type { AWS } from 'osls';

/**
 * fx-rate-service: a small shared "information service" that returns
 * (simulated) currency exchange rates.
 *
 *   API Gateway (HTTP API)  ->  Lambda (Node.js 24, arm64)
 *
 * Deployed by GitHub Actions using OIDC (no AWS keys stored in GitHub).
 */
const config: AWS = {
  service: 'fx-rate-service',

  // Bundles each TypeScript handler into one small JS file with esbuild.
  plugins: ['serverless-esbuild'],

  provider: {
    name: 'aws',
    runtime: 'nodejs24.x',
    architecture: 'arm64', // Graviton: cheaper per ms than x86_64
    region: 'us-west-1', // US West (N. California)
    stage: "${opt:stage, 'dev'}",
    memorySize: 256,
    timeout: 10,
    logRetentionInDays: 7,

    environment: {
      // Change this, push to main, and watch the pipeline deploy it.
      SERVICE_VERSION: '1.0.0',
      // Pretend to be a slow third-party provider (see src/lib/http.ts).
      SIMULATED_LATENCY_MS: '120',
    },

    httpApi: {
      cors: true,
    },

    stackTags: {
      project: 'krish-enterprise-architecture-lab',
      owner: 'deep-root-series',
    },
  },

  functions: {
    health: {
      handler: 'src/handlers/health.handler',
      events: [{ httpApi: { method: 'GET', path: '/health' } }],
    },
    listRates: {
      handler: 'src/handlers/list-rates.handler',
      events: [{ httpApi: { method: 'GET', path: '/rates' } }],
    },
    getRate: {
      handler: 'src/handlers/get-rate.handler',
      events: [{ httpApi: { method: 'GET', path: '/rates/{pair}' } }],
    },
  },

  custom: {
    esbuild: {
      bundle: true,
      minify: false,
      sourcemap: true,
      target: 'node24',
      platform: 'node',
      // The AWS SDK v3 is already in the Lambda runtime; don't ship it.
      exclude: ['@aws-sdk/*'],
    },
  },
};

module.exports = config;
```

</details>

---

## Step 5: Invoke the functions locally

`invoke local` needs a sample event: the JSON API Gateway would send.

**Create** `fx-rate-service/events/get-rate.json`

```json
{
  "version": "2.0",
  "rawPath": "/rates/USD-LKR",
  "pathParameters": { "pair": "USD-LKR" },
  "queryStringParameters": {}
}
```

**Create** `fx-rate-service/events/list-rates.json`

```json
{
  "version": "2.0",
  "rawPath": "/rates",
  "queryStringParameters": { "base": "USD" }
}
```

```bash
# in fx-rate-service/
npm run invoke:rate
npm run invoke:rates
npm run typecheck
```

Try it: change `USD-LKR` to `USD-XYZ` in `fx-rate-service/events/get-rate.json` and invoke again. You get a 404
with the list of supported currencies. Change it back.

---

## Step 6: Guardrails before going public

This API will be public, and 60 students are about to load-test it. Add a throttle to the whole
API. API Gateway rejects anything above the limit with **HTTP 429**, before Lambda runs and
before it costs anything.

osls creates the HTTP API stage for us as a resource called `HttpApiStage`. `resources.extensions`
lets us add properties to a resource osls generated. Add this block to `fx-rate-service/serverless.ts`, after
`custom`:

```ts
  resources: {
    // Guardrail: cap requests per second for the whole API, so a load test
    // (or 60 students at once) can't run up the bill. Excess gets HTTP 429.
    extensions: {
      HttpApiStage: {
        Properties: {
          DefaultRouteSettings: {
            ThrottlingRateLimit: 50,
            ThrottlingBurstLimit: 100,
          },
        },
      },
    },
  },
```

<details>
<summary>Final file: <code>fx-rate-service/serverless.ts</code></summary>

```ts
import type { AWS } from 'osls';

/**
 * fx-rate-service: a small shared "information service" that returns
 * (simulated) currency exchange rates.
 *
 *   API Gateway (HTTP API)  ->  Lambda (Node.js 24, arm64)
 *
 * Deployed by GitHub Actions using OIDC (no AWS keys stored in GitHub).
 */
const config: AWS = {
  service: 'fx-rate-service',

  // Bundles each TypeScript handler into one small JS file with esbuild.
  plugins: ['serverless-esbuild'],

  provider: {
    name: 'aws',
    runtime: 'nodejs24.x',
    architecture: 'arm64', // Graviton: cheaper per ms than x86_64
    region: 'us-west-1', // US West (N. California)
    stage: "${opt:stage, 'dev'}",
    memorySize: 256,
    timeout: 10,
    logRetentionInDays: 7,

    environment: {
      // Change this, push to main, and watch the pipeline deploy it.
      SERVICE_VERSION: '1.0.0',
      // Pretend to be a slow third-party provider (see src/lib/http.ts).
      SIMULATED_LATENCY_MS: '120',
    },

    httpApi: {
      cors: true,
    },

    stackTags: {
      project: 'krish-enterprise-architecture-lab',
      owner: 'deep-root-series',
    },
  },

  functions: {
    health: {
      handler: 'src/handlers/health.handler',
      events: [{ httpApi: { method: 'GET', path: '/health' } }],
    },
    listRates: {
      handler: 'src/handlers/list-rates.handler',
      events: [{ httpApi: { method: 'GET', path: '/rates' } }],
    },
    getRate: {
      handler: 'src/handlers/get-rate.handler',
      events: [{ httpApi: { method: 'GET', path: '/rates/{pair}' } }],
    },
  },

  custom: {
    esbuild: {
      bundle: true,
      minify: false,
      sourcemap: true,
      target: 'node24',
      platform: 'node',
      // The AWS SDK v3 is already in the Lambda runtime; don't ship it.
      exclude: ['@aws-sdk/*'],
    },
  },

  resources: {
    // Guardrail: cap requests per second for the whole API, so a load test
    // (or 60 students at once) can't run up the bill. Excess gets HTTP 429.
    extensions: {
      HttpApiStage: {
        Properties: {
          DefaultRouteSettings: {
            ThrottlingRateLimit: 50,
            ThrottlingBurstLimit: 100,
          },
        },
      },
    },
  },
};

module.exports = config;
```

</details>

> **Why not reserved concurrency?** It is the usual way to cap Lambda, but new AWS accounts often
> start with a total concurrency limit of 10, and AWS must keep 10 unreserved. On those accounts
> *any* reservation fails the deploy. The API throttle protects us without that risk.

---

## Step 7: See what will actually be deployed

```bash
# in fx-rate-service/
npm run package
ls .serverless/
```

Open `fx-rate-service/.serverless/cloudformation-template-update-stack.json`. Our ~90 lines of `serverless.ts`
became a CloudFormation template with **20+ resources**:

| Resource type | Count | What |
|---|---|---|
| `AWS::Lambda::Function` + `Version` | 3 + 3 | the three functions |
| `AWS::Logs::LogGroup` | 3 | one per function, 7-day retention |
| `AWS::IAM::Role` | 1 | what the functions may do (write logs) |
| `AWS::ApiGatewayV2::Api`, `Stage`, `Route`, `Integration` | 1 + 1 + 3 + 3 | the HTTP API |
| `AWS::Lambda::Permission` | 3 | allows API Gateway to invoke each function |
| `AWS::S3::Bucket` + `BucketPolicy` | 1 + 1 | where osls uploads the zip files |

Search the file for `HttpApiStage` and find our throttle in it.

Also look at the size of `fx-rate-service/.serverless/fx-rate-service.zip`: about **12 KB** for the whole
service. esbuild included only what the handlers import, and none of `node_modules`. Small
packages mean faster cold starts.

---

## Step 8: Run it as a real HTTP server locally

`invoke local` runs one event. For the order system in Part 2 we want a server. This small file
wraps the **same handlers** in Node's built-in HTTP server and builds the same event shape API
Gateway sends:

**Create** `fx-rate-service/src/local/dev-server.ts`

```ts
/**
 * Local HTTP server for the FX rate service.
 *
 * Runs the SAME Lambda handlers on your laptop, so you can test without AWS.
 * It is also the fallback if the cloud API is unreachable during the lab:
 * point the order-service FX_API_URL at http://localhost:4000 instead.
 *
 *   npm run dev
 */
import { createServer } from 'node:http';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from 'aws-lambda';
import { handler as health } from '../handlers/health';
import { handler as getRate } from '../handlers/get-rate';
import { handler as listRates } from '../handlers/list-rates';

const PORT = Number(process.env.PORT ?? 4000);
process.env.SIMULATED_LATENCY_MS ??= '120';

type Route = {
  method: string;
  pattern: RegExp;
  handler: (e: APIGatewayProxyEventV2, c: Context) => unknown;
  params?: string[];
};

const routes: Route[] = [
  { method: 'GET', pattern: /^\/health$/, handler: health as Route['handler'] },
  { method: 'GET', pattern: /^\/rates$/, handler: listRates as Route['handler'] },
  { method: 'GET', pattern: /^\/rates\/([^/]+)$/, handler: getRate as Route['handler'], params: ['pair'] },
];

/** Builds the same event shape API Gateway (HTTP API, payload v2) sends to Lambda. */
function toEvent(url: URL, method: string, pathParameters: Record<string, string>): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${method} ${url.pathname}`,
    rawPath: url.pathname,
    rawQueryString: url.searchParams.toString(),
    headers: {},
    queryStringParameters: Object.fromEntries(url.searchParams),
    pathParameters,
    isBase64Encoded: false,
    requestContext: {
      accountId: 'local',
      apiId: 'local',
      domainName: 'localhost',
      domainPrefix: 'localhost',
      requestId: crypto.randomUUID(),
      routeKey: `${method} ${url.pathname}`,
      stage: '$default',
      time: new Date().toISOString(),
      timeEpoch: Date.now(),
      http: { method, path: url.pathname, protocol: 'HTTP/1.1', sourceIp: '127.0.0.1', userAgent: 'local' },
    },
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const method = req.method ?? 'GET';
  const started = Date.now();

  const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
  if (!route) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }

  const match = route.pattern.exec(url.pathname)!;
  const pathParameters = Object.fromEntries((route.params ?? []).map((name, i) => [name, decodeURIComponent(match[i + 1])]));

  try {
    const result = (await route.handler(toEvent(url, method, pathParameters), {} as Context)) as APIGatewayProxyStructuredResultV2;
    res.writeHead(result.statusCode ?? 200, result.headers as Record<string, string>);
    res.end(result.body);
  } catch (err) {
    console.error(err);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Internal error' }));
  }
  console.log(`${method} ${url.pathname}${url.search} -> ${res.statusCode} (${Date.now() - started} ms)`);
});

server.listen(PORT, () => {
  console.log(`fx-rate-service running locally on http://localhost:${PORT}`);
  console.log(`  try: curl http://localhost:${PORT}/rates/USD-LKR`);
});
```

```bash
# in fx-rate-service/
npm run dev
```

In another terminal (any folder):

```bash
curl -i http://localhost:4000/rates/USD-LKR
curl http://localhost:4000/rates?base=EUR
curl http://localhost:4000/health
```

Keep this in mind for Part 2: if AWS or the Wi-Fi fails during the lab, point the order system
at `http://localhost:4000` and carry on.

---

## Step 9: Let GitHub deploy to AWS without storing a key (OIDC)

The old way was to create an IAM user, put its access key in a GitHub secret, and hope it never
leaks. Those keys last forever and end up in screenshots, logs and forks.

The OIDC way:

```
 1. The job asks GitHub for an OIDC token. It is signed by GitHub and says who is asking:
      sub: repo:octocat@1234567/krish-enterprise-architecture-lab@987654321:ref:refs/heads/main
           (owner @ owner ID / repository @ repository ID : branch)
 2. The job sends the token to AWS STS: AssumeRoleWithWebIdentity(role, token)
 3. STS checks the token's signature against the registered OIDC provider,
    then the role's trust policy:  aud == sts.amazonaws.com
                                   sub == exactly the value above
 4. STS returns credentials that expire in 1 hour
```

Nothing long-lived exists to steal. A fork, another branch or another repository gets a token
with a different `sub`, and STS refuses it.

### Two subject formats: check which one your repository uses

The `sub` claim comes in two formats, and the trust policy must match yours exactly:

| Format | `sub` looks like | Who gets it |
|---|---|---|
| **Immutable** (current default) | `repo:octocat@1234567/krish-enterprise-architecture-lab@987654321:ref:refs/heads/main` | Every repository created after mid-2026, and older repositories that opted in |
| **Name only** (older) | `repo:octocat/krish-enterprise-architecture-lab:ref:refs/heads/main` | Repositories created before that, unless they opted in |

The immutable format adds the owner's and the repository's numeric IDs. Names can be reused: if
someone deletes `krish-enterprise-architecture-lab` and a stranger later creates a repository with the same name, a
name-only trust policy would trust the stranger. IDs are never reused, so an immutable `sub`
stays tied to *your* repository forever.

If you are following this tutorial now, your repository is new, so it uses the **immutable**
format. Use the IDs.

### 9a. Create the OIDC provider and the deploy role (once per account)

**First, create the repository on GitHub** (empty: no README, no `.gitignore`), named
`krish-enterprise-architecture-lab`. You need its IDs before AWS can trust it. You push to it in step 9c.

Then look up the two IDs, with the GitHub CLI:

```bash
# anywhere (gh must be logged in: gh auth login)
gh api repos/<your-github-user>/krish-enterprise-architecture-lab --jq '{owner_id: .owner.id, repository_id: .id}'
```

```json
{ "owner_id": 1234567, "repository_id": 987654321 }
```

These are example values. Yours will be different: use your own in the deploy command below.

No `gh`? Open `https://api.github.com/repos/<your-github-user>/krish-enterprise-architecture-lab` in a browser while logged in
to GitHub (public repositories only), and read `"id"` and `"owner": { "id" }`.

Now the template. It goes at the **repository root**, in `infra/`, not inside `fx-rate-service/`:

**Create** `infra/github-oidc-deploy-role.yml`

```yaml
AWSTemplateFormatVersion: '2010-09-09'
Description: >
  GitHub Actions -> AWS trust (OIDC) and a deploy role for fx-rate-service.
  Only the main branch of one GitHub repository can assume the role, and the
  role can only touch resources named fx-rate-service-*.

# Deploy once, from your laptop, with an admin profile:
#
#   aws cloudformation deploy \
#     --region us-west-1 \
#     --stack-name github-oidc-fx-rate-service \
#     --template-file infra/github-oidc-deploy-role.yml \
#     --capabilities CAPABILITY_NAMED_IAM \
#     --parameter-overrides GitHubOwner=<owner> RepositoryName=<repo> \
#                           GitHubOwnerId=<owner-id> RepositoryId=<repo-id>
#
# GitHubOwnerId / RepositoryId: needed for repositories that use GitHub's
# immutable subject format (all repositories created after mid-2026, or any
# repository that opted in). Leave them out for older repositories.
#
# If the account already has the GitHub OIDC provider (only one is allowed per
# account), add:  CreateOidcProvider=false
#
# Then copy the RoleArn output into the GitHub repository secret AWS_DEPLOY_ROLE_ARN.

Parameters:
  GitHubOwner:
    Type: String
    Description: GitHub user or organisation that owns the repository
  RepositoryName:
    Type: String
    Description: Repository name only (no owner)
  GitHubOwnerId:
    Type: String
    Default: ''
    Description: Numeric ID of the owner. Set it (with RepositoryId) when the repository uses immutable OIDC subjects.
  RepositoryId:
    Type: String
    Default: ''
    Description: Numeric ID of the repository. Set it (with GitHubOwnerId) when the repository uses immutable OIDC subjects.
  Branch:
    Type: String
    Default: main
  ServicePrefix:
    Type: String
    Default: fx-rate-service
  CreateOidcProvider:
    Type: String
    AllowedValues: ['true', 'false']
    Default: 'true'

Conditions:
  ShouldCreateProvider: !Equals [!Ref CreateOidcProvider, 'true']
  UseImmutableSubject: !And
    - !Not [!Equals [!Ref GitHubOwnerId, '']]
    - !Not [!Equals [!Ref RepositoryId, '']]

Resources:
  GitHubOidcProvider:
    Type: AWS::IAM::OIDCProvider
    Condition: ShouldCreateProvider
    Properties:
      Url: https://token.actions.githubusercontent.com
      ClientIdList:
        - sts.amazonaws.com
      # AWS no longer relies on these for GitHub, but older accounts and tools
      # still expect the field to be present.
      ThumbprintList:
        - 6938fd4d98bab03faadb97b34396831e3780aea1
        - 1c58a3a8518e8759bf075b76b750d4f2df264fcd

  DeployRole:
    Type: AWS::IAM::Role
    Metadata:
      cfn-lint:
        config:
          # cfn-lint's action list doesn't know apigateway:TagResource yet,
          # but AWS checks it when CloudFormation tags an HTTP API stage.
          ignore_checks: [W3037]
    Properties:
      RoleName: !Sub '${ServicePrefix}-github-deploy'
      MaxSessionDuration: 3600
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              Federated: !If
                - ShouldCreateProvider
                - !Ref GitHubOidcProvider
                - !Sub 'arn:aws:iam::${AWS::AccountId}:oidc-provider/token.actions.githubusercontent.com'
            Action: sts:AssumeRoleWithWebIdentity
            Condition:
              StringEquals:
                token.actions.githubusercontent.com:aud: sts.amazonaws.com
                # Exactly one repo and one branch. A fork, another branch or a
                # pull request cannot assume this role.
                #   immutable format: repo:owner@123/repo@456:ref:refs/heads/main
                #   older format:     repo:owner/repo:ref:refs/heads/main
                # NOTE: if the workflow job uses `environment:`, the part after
                # the repository becomes :environment:<name> instead.
                token.actions.githubusercontent.com:sub: !If
                  - UseImmutableSubject
                  - !Sub 'repo:${GitHubOwner}@${GitHubOwnerId}/${RepositoryName}@${RepositoryId}:ref:refs/heads/${Branch}'
                  - !Sub 'repo:${GitHubOwner}/${RepositoryName}:ref:refs/heads/${Branch}'
      Policies:
        - PolicyName: deploy-fx-rate-service
          PolicyDocument:
            Version: '2012-10-17'
            Statement:
              - Sid: CloudFormationStack
                Effect: Allow
                Action: cloudformation:*
                Resource: !Sub 'arn:aws:cloudformation:${AWS::Region}:${AWS::AccountId}:stack/${ServicePrefix}-*/*'

              - Sid: CloudFormationReadOnlyGlobal
                Effect: Allow
                Action:
                  - cloudformation:ValidateTemplate
                  - cloudformation:ListExports
                  - cloudformation:DescribeStacks
                Resource: '*'

              - Sid: DeploymentBucket
                Effect: Allow
                Action: s3:*
                Resource:
                  - !Sub 'arn:aws:s3:::${ServicePrefix}-*'
                  - !Sub 'arn:aws:s3:::${ServicePrefix}-*/*'

              - Sid: LambdaFunctions
                Effect: Allow
                Action: lambda:*
                Resource: !Sub 'arn:aws:lambda:${AWS::Region}:${AWS::AccountId}:function:${ServicePrefix}-*'

              - Sid: LambdaExecutionRole
                Effect: Allow
                Action:
                  - iam:GetRole
                  - iam:CreateRole
                  - iam:DeleteRole
                  - iam:UpdateRole
                  - iam:TagRole
                  - iam:UntagRole
                  - iam:GetRolePolicy
                  - iam:PutRolePolicy
                  - iam:DeleteRolePolicy
                  - iam:AttachRolePolicy
                  - iam:DetachRolePolicy
                  - iam:ListRolePolicies
                  - iam:ListAttachedRolePolicies
                  - iam:PassRole
                Resource: !Sub 'arn:aws:iam::${AWS::AccountId}:role/${ServicePrefix}-*-lambdaRole'

              - Sid: LogGroups
                Effect: Allow
                Action:
                  - logs:CreateLogGroup
                  - logs:DeleteLogGroup
                  - logs:PutRetentionPolicy
                  - logs:DeleteRetentionPolicy
                  - logs:TagResource
                  - logs:UntagResource
                  - logs:TagLogGroup
                  - logs:UntagLogGroup
                  - logs:ListTagsForResource
                  - logs:ListTagsLogGroup
                Resource: !Sub 'arn:aws:logs:${AWS::Region}:${AWS::AccountId}:log-group:/aws/lambda/${ServicePrefix}-*'

              - Sid: LogGroupsDescribe
                Effect: Allow
                Action: logs:DescribeLogGroups
                Resource: '*'

              - Sid: HttpApi
                Effect: Allow
                Action:
                  - apigateway:GET
                  - apigateway:POST
                  - apigateway:PUT
                  - apigateway:PATCH
                  - apigateway:DELETE
                  # Tag-on-create: CloudFormation tags the API and stage
                  # (stackTags in serverless.ts), which needs these too.
                  - apigateway:TagResource
                  - apigateway:UntagResource
                Resource:
                  - !Sub 'arn:aws:apigateway:${AWS::Region}::/apis'
                  - !Sub 'arn:aws:apigateway:${AWS::Region}::/apis/*'
                  - !Sub 'arn:aws:apigateway:${AWS::Region}::/tags/*'

Outputs:
  TrustedSubject:
    Description: The OIDC subject this role accepts. Must match the sub GitHub sends.
    Value: !If
      - UseImmutableSubject
      - !Sub 'repo:${GitHubOwner}@${GitHubOwnerId}/${RepositoryName}@${RepositoryId}:ref:refs/heads/${Branch}'
      - !Sub 'repo:${GitHubOwner}/${RepositoryName}:ref:refs/heads/${Branch}'
  RoleArn:
    Description: Put this in the GitHub repository secret AWS_DEPLOY_ROLE_ARN
    Value: !GetAtt DeployRole.Arn
```

Read two parts of it:

- **The trust policy.** With `GitHubOwnerId` and `RepositoryId` set, it expects the immutable
  `sub`; leave them empty and it expects the name-only one. The `TrustedSubject` output shows
  which value the role will accept, so you can compare it with what GitHub sends.
- **The permissions.** The role can only touch stacks, functions, roles, log groups and buckets
  whose names start with `fx-rate-service-`. That is least privilege in practice: if this role
  leaks, the blast radius is one service.

Deploy it with your admin credentials:

```bash
# in the repository root
aws cloudformation deploy \
  --region us-west-1 \
  --stack-name github-oidc-fx-rate-service \
  --template-file infra/github-oidc-deploy-role.yml \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides \
      GitHubOwner=<your-github-user> RepositoryName=krish-enterprise-architecture-lab \
      GitHubOwnerId=<owner_id> RepositoryId=<repository_id>

aws cloudformation describe-stacks --region us-west-1 \
  --stack-name github-oidc-fx-rate-service \
  --query "Stacks[0].Outputs" --output table
```

The outputs show `RoleArn` (for step 9c) and `TrustedSubject`. Check that `TrustedSubject` reads
`repo:<your-github-user>@<owner_id>/krish-enterprise-architecture-lab@<repository_id>:ref:refs/heads/main`.

- **Older repository with name-only subjects?** Leave out `GitHubOwnerId` and `RepositoryId`.
- **The account already has a GitHub OIDC provider?** Add `CreateOidcProvider=false`. An account
  can have only one.

### 9b. The workflow

This file goes at the **repository root**: `krish-enterprise-architecture-lab/.github/workflows/`. GitHub ignores a
`.github/` folder anywhere else, including inside `fx-rate-service/`, and the workflow then
never runs. The workflow itself `cd`s into `fx-rate-service/` (`defaults.run.working-directory`)
and only triggers on changes under `fx-rate-service/**`.

**Create** `.github/workflows/deploy-fx-rate-service.yml`

```yaml
# GitOps pipeline for fx-rate-service
#
#   pull request  -> build + typecheck + package (no AWS access at all)
#   push to main  -> the same, then deploy to AWS using OIDC
#
# No AWS access keys are stored in GitHub. GitHub issues a short-lived OIDC
# token to this job; AWS STS trades it for temporary credentials of the
# deploy role created by infra/github-oidc-deploy-role.yml.
#
# One-time setup in the GitHub repo:
#   Settings -> Secrets and variables -> Actions -> Secrets -> New repository secret
#     AWS_DEPLOY_ROLE_ARN = <RoleArn output of the CloudFormation stack>

name: fx-rate-service

on:
  push:
    branches: [main]
    paths:
      - 'fx-rate-service/**'
      - '.github/workflows/deploy-fx-rate-service.yml'
  pull_request:
    paths:
      - 'fx-rate-service/**'
  workflow_dispatch:

permissions:
  contents: read

# Never run two deployments of the same stack at the same time.
concurrency:
  group: fx-rate-service-${{ github.ref }}
  cancel-in-progress: false

env:
  AWS_REGION: us-west-1
  STAGE: prod

defaults:
  run:
    working-directory: fx-rate-service

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: fx-rate-service/package-lock.json

      - run: npm ci

      - name: Typecheck
        run: npm run typecheck

      - name: Package (builds the CloudFormation template, no deploy)
        # osls wants credentials to exist even when it only packages.
        # Dummy values are fine: nothing here calls AWS.
        env:
          AWS_ACCESS_KEY_ID: dummy
          AWS_SECRET_ACCESS_KEY: dummy
        run: npx osls package --stage ${{ env.STAGE }} --region ${{ env.AWS_REGION }}

  deploy:
    needs: build
    if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write # allows this job to request the OIDC token
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
          cache-dependency-path: fx-rate-service/package-lock.json

      - run: npm ci

      - name: Assume the deploy role through OIDC
        uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: ${{ secrets.AWS_DEPLOY_ROLE_ARN }}
          role-session-name: gh-${{ github.run_id }}
          aws-region: ${{ env.AWS_REGION }}

      - name: Who am I? (proves there are no stored keys)
        run: aws sts get-caller-identity

      - name: Deploy
        run: npx osls deploy --stage ${{ env.STAGE }} --region ${{ env.AWS_REGION }}

      - name: Smoke test
        run: |
          API_URL=$(aws cloudformation describe-stacks \
            --stack-name fx-rate-service-${STAGE} \
            --query "Stacks[0].Outputs[?OutputKey=='HttpApiUrl'].OutputValue" \
            --output text)
          echo "API: $API_URL"
          curl --fail --silent --show-error "$API_URL/health"
          echo
          curl --fail --silent --show-error "$API_URL/rates/USD-LKR"
          echo
          echo "### fx-rate-service deployed: $API_URL" >> "$GITHUB_STEP_SUMMARY"
```

| Part | Why |
|---|---|
| `paths:` | Only changes to this service trigger it |
| `concurrency:` | Two pushes never deploy the same stack at the same time |
| `build` job | Runs on pull requests too. It typechecks and packages, with no AWS access. |
| `if: ... refs/heads/main` | Only `main` deploys |
| `permissions: id-token: write` | Lets *this job only* request an OIDC token |
| `configure-aws-credentials` | Trades the token for temporary credentials |
| `sts get-caller-identity` | Prints which role we are: proof that no stored key is used |
| Smoke test | Reads the API URL from the stack outputs, then calls `/health` and `/rates/USD-LKR`. A deploy that doesn't answer is a failed deploy. |

> **Gotcha:** if you add `environment: production` to the deploy job, GitHub changes the token's
> `sub` to `repo:<owner>/<repo>:environment:production`, and the trust policy above no longer
> matches. Change both together.

### 9c. Connect GitHub to the role

1. Push to the empty repository you created in step 9a, from the **repository root**:
   ```bash
   # in the repository root (krish-enterprise-architecture-lab/)
   ls -a                      # must show: .github  fx-rate-service  infra
   git add .
   git commit -m "fx-rate-service with GitOps pipeline"
   git branch -M main
   git remote add origin https://github.com/<your-github-user>/krish-enterprise-architecture-lab.git
   git push -u origin main
   ```
   On GitHub, the repository's top level must show `.github`, `fx-rate-service` and `infra`.
   If you only see `fx-rate-service`, the workflow is in the wrong place (see
   *Workflow doesn't start* below).
2. In GitHub, go to **Settings → Secrets and variables → Actions → Secrets → New repository
   secret**. Name it `AWS_DEPLOY_ROLE_ARN` and paste the `RoleArn` from step 9a.
   A role ARN on its own can't be used without a matching OIDC token, so it isn't a password.
   Keeping it a secret still hides your AWS account ID: GitHub masks secrets as `***` in every
   log line.
3. In the **Actions** tab, run the workflow (**Run workflow**) or push any change under
   `fx-rate-service/`.

The run summary shows the API URL. Test it:

```bash
export FX_API=https://<id>.execute-api.us-west-1.amazonaws.com
curl -i $FX_API/health
curl $FX_API/rates/USD-LKR
```

---

## Step 10: The GitOps loop, live

In `fx-rate-service/serverless.ts`, change the version:

```ts
      SERVICE_VERSION: '1.1.0',
```

```bash
# in the repository root
git commit -am "Bump fx-rate-service to 1.1.0" && git push
```

Watch the Actions tab: build, assume role, deploy, smoke test. Then:

```bash
curl -i $FX_API/health        # x-service-version: 1.1.0
```

Git is now the source of truth for what runs in AWS. Nobody deploys from a laptop, every change
is reviewed in a pull request, and `git log` is the deployment history.

To see the guardrail work, send more than 100 requests at once:

```bash
for i in $(seq 1 300); do curl -s -o /dev/null -w "%{http_code}\n" $FX_API/rates/USD-LKR & done | sort | uniq -c
```

Some of them come back as `429`.

---

## Step 11: Clean up after the lab

```bash
# from the repository root
cd fx-rate-service
npx osls remove --stage prod --region us-west-1     # with admin credentials
cd ..
aws cloudformation delete-stack --region us-west-1 --stack-name github-oidc-fx-rate-service
```

---

## Workflow doesn't start?

| Symptom | Cause and fix |
|---|---|
| Nothing appears in the **Actions** tab after a push | The workflow is not at `.github/workflows/` in the **repository root**. Check with `git ls-files .github` from the root. If it is inside the service folder, move it: `git mv fx-rate-service/.github .github` (and `git mv fx-rate-service/infra infra` if needed), commit, push. |
| Push to `main` doesn't trigger it, but **Run workflow** works | The push changed nothing under `fx-rate-service/**` or the workflow file itself. That `paths:` filter is on purpose. |
| `Could not assume role with OIDC: Not authorized to perform sts:AssumeRoleWithWebIdentity` | The `sub` GitHub sent doesn't match the role's `TrustedSubject`. Most often: the repository uses the **immutable** format (with `@IDs`) but the role was created without `GitHubOwnerId`/`RepositoryId`, or the other way round. Other causes: wrong owner or repository name (case-sensitive), wrong branch, or the secret holds a different role's ARN. Compare the two values with the commands below the table, then deploy the step 9a stack again with the right parameters. |
| A push that only changes the workflow doesn't trigger it | The `paths:` filter names `.github/workflows/deploy-fx-rate-service.yml`. If you saved the workflow under another name (for example `main.yml`), rename the file or update that line. |
| `Input required and not supplied: role-to-assume` | The repository secret `AWS_DEPLOY_ROLE_ARN` is missing, misspelled, or was created as a *variable* (the workflow reads `secrets.AWS_DEPLOY_ROLE_ARN`). |
| Deploy fails: `... assumed-role/fx-rate-service-github-deploy/... is not authorized to perform: <action>` | OIDC worked; the deploy role is missing one permission. Add that action to the matching statement in `infra/github-oidc-deploy-role.yml`, deploy the step 9a stack again, then re-run the workflow. No need to delete the service stack: the failed update rolled back. |
| `npm ci` fails: no `package-lock.json` | Commit `fx-rate-service/package-lock.json`. The workflow caches and installs from it. |

**What does the role trust?**

```bash
aws cloudformation describe-stacks --region us-west-1 --stack-name github-oidc-fx-rate-service \
  --query "Stacks[0].Outputs[?OutputKey=='TrustedSubject'].OutputValue" --output text
```

**What did GitHub actually send?** Failed attempts are logged in CloudTrail, in the region the
workflow uses. Allow 5 to 15 minutes for them to appear:

```bash
aws cloudtrail lookup-events --region us-west-1 \
  --lookup-attributes AttributeKey=EventName,AttributeValue=AssumeRoleWithWebIdentity \
  --max-results 5 --query 'Events[].CloudTrailEvent' --output text \
| jq '{time: .eventTime, error: .errorCode, role: .requestParameters.roleArn, sub: .userIdentity.userName}'
```

The `sub` in CloudTrail and the `TrustedSubject` must be identical, character for character. A
role trusting `repo:octocat/my-repo:...` refuses `repo:octocat@1234567/my-repo@987654321:...`.
That's the trust policy doing its job.

## Questions to think about

1. What could an attacker do if the trust policy checked only `aud` and not `sub`?
2. Why does GitHub add the owner and repository IDs to the `sub`? Describe the attack the
   name-only format allows.
3. Why is the deploy role limited to resources named `fx-rate-service-*`? What would you change
   to deploy a second service with the same pipeline?
4. The rate engine has no AWS imports. Why is that a good habit for Lambda code?
5. Each function cold-starts separately. What would you gain and lose by putting all three
   routes in **one** function?
6. The service sends `cache-control: max-age`. Who could use that header? (Hint: CloudFront,
   browsers, and the order service in Part 2.)

**Next:** [Part 2: Evolve an order system from synchronous calls to events](02-nestjs-event-driven-orders.md)
