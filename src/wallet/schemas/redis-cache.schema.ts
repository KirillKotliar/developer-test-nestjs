import { z } from 'zod';

export const WalletBalanceCacheSchema = z.object({
  address: z.string(),
  balance: z.string(),
  symbol: z.string(),
  network: z.string(),
  cached: z.boolean(),
});

const TransactionSchema = z.object({
  hash: z.string(),
  from: z.string(),
  to: z.string(),
  value: z.string(),
  timestamp: z.number(),
  status: z.enum(['success', 'failed', 'pending']).optional(),
});

export const TransactionListCacheSchema = z.object({
  address: z.string(),
  transactions: z.array(TransactionSchema),
  network: z.string(),
  cached: z.boolean(),
});

export const WatchedWalletCacheSchema = z.object({
  address: z.string(),
  label: z.string().optional(),
  addedAt: z.number(),
});

export const BalanceAlertCacheSchema = z.object({
  address: z.string(),
  network: z.string(),
  previousBalance: z.string(),
  currentBalance: z.string(),
  symbol: z.string(),
  detectedAt: z.number(),
});

export const TokenBalanceCacheSchema = z.object({
  contractAddress: z.string(),
  name: z.string(),
  symbol: z.string(),
  balance: z.string(),
  decimals: z.number(),
  network: z.string(),
});

export const NftItemCacheSchema = z.object({
  contractAddress: z.string().optional(),
  mint: z.string().optional(),
  tokenId: z.string().optional(),
  name: z.string(),
  symbol: z.string(),
  network: z.string(),
});
