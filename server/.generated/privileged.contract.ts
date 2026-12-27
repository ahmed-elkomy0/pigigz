// Generated from server/src/privileged.ts by server/gen-privileged.mjs. Do not edit.
import { definePrivilegedContracts, z } from "@hatch/space-sdk";

export const privileged = definePrivilegedContracts({
  piConfig: {
    request: z.object({}),
    response: z.object({
      paymentsEnabled: z.boolean(),
      payoutsEnabled: z.boolean(),
      network: z.enum(["testnet", "mainnet"]),
    }),
  },
  piApi: {
    request: z.object({
      path: z.string().min(1).max(300),
      method: z.enum(["GET", "POST"]),
      body: z.record(z.string(), z.unknown()).optional(),
    }),
    response: z.object({ data: z.record(z.string(), z.unknown()) }),
  },
  piSubmitPayout: {
    request: z.object({
      destination: z.string().min(40).max(64),
      amountPi: z.number().positive().max(100000),
      paymentId: z.string().min(1).max(128),
    }),
    response: z.object({ txid: z.string() }),
    timeoutMs: 60000,
  },
  /** Read-only on-chain proof for a payout: fetches the submitted tx from
   *  Horizon and checks it against the expected payout (source = app
   *  wallet, destination, amount, memo = payout id). Never submits. */
  verifyPayoutTx: {
    request: z.object({
      txid: z.string().min(1).max(128),
      destination: z.string().min(40).max(64),
      amountPi: z.number().positive().max(100000),
      paymentId: z.string().min(1).max(128),
    }),
    response: z.object({
      ok: z.boolean(),
      mismatches: z.array(z.string()),
      tx: z.object({
        found: z.boolean(),
        source: z.string().optional(),
        destination: z.string().optional(),
        amount: z.string().optional(),
        memo: z.string().optional(),
        memoType: z.string().optional(),
      }),
    }),
    timeoutMs: 30000,
  },
});
