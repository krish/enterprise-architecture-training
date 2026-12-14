# order-lab starter (Stage 1)

Starting point for **Part 2** of the UCSC IS3221 cloud architecture lab. It's the working
synchronous version of the order system: the Stage 1 result of the
[implementation guide](../../implementation-guide/02-nestjs-event-driven-orders.md), ready to run.

| Folder | What it is | Port |
|---|---|---|
| `order-service/` | Takes orders. Calls the FX API (Part 1) and inventory-service over HTTP, then saves the order. | 3000 |
| `inventory-service/` | Owns stock. Reserves it when asked. | 3001 |
| `scripts/load.mjs` | Load generator used to measure every stage. No dependencies. | |

The `package.json` files already list every package Stages 2–4 need (`ioredis`, `kafkajs`), so
`npm ci` once is enough for the whole lab.

Copy the contents of this folder into your `order-lab/` folder as described in
[Part 2, step 3](../../implementation-guide/02-nestjs-event-driven-orders.md#step-3-get-the-starter-services).
