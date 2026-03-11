import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PublicKey } from '@solana/web3.js';
import { RedisService } from '../redis/redis.service';
import { EvmProvider } from '../blockchain/providers/evm.provider';
import { SolanaProvider } from '../blockchain/providers/solana.provider';
import { Web3Provider } from '../blockchain/providers/web3.provider';
import { TonProvider } from '../blockchain/providers/ton.provider';
import { MoralisProvider } from '../blockchain/providers/moralis.provider';
import { MetaplexProvider } from '../blockchain/providers/metaplex.provider';
import { WatchWalletDto } from './dto/watch-wallet.dto';
import {
  WalletBalance,
  Transaction,
  TransactionList,
  WatchedWallet,
  WatchedWalletWithBalance,
  BalanceAlert,
  TokenBalance,
  NftItem,
} from '../blockchain/types/blockchain.types';
import {
  WALLET_BALANCE_CHANGED,
  WalletBalanceChangedEvent,
} from './events/wallet-balance-changed.event';
import { formatBalance, hasBalanceChanged } from '../utils/decimal.utils';
import { z } from 'zod';
import {
  WalletBalanceCacheSchema,
  TransactionListCacheSchema,
  WatchedWalletCacheSchema,
  BalanceAlertCacheSchema,
  TokenBalanceCacheSchema,
  NftItemCacheSchema,
} from './schemas/redis-cache.schema';

export const CACHE_KEYS = {
  balance: (address: string) => `balance:${address}`,
  transactions: (address: string, limit: number) => `txs:${address}:${limit}`,
  tokens: (address: string) => `tokens:${address}`,
  nfts: (address: string) => `nfts:${address}`,
  lastBalance: (address: string) => `last_balance:${address}`,
  watchlist: 'watchlist',
  alerts: 'wallet:alerts',
};

export const CACHE_TTL = {
  balance: 30,      // seconds
  transactions: 60, // seconds
  tokens: 120,      // seconds
  nfts: 300,        // seconds
};

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);
  private readonly network: string;

  constructor(
    private readonly redis: RedisService,
    private readonly evm: EvmProvider,
    private readonly sol: SolanaProvider,
    private readonly web3: Web3Provider,
    private readonly ton: TonProvider,
    private readonly moralis: MoralisProvider,
    private readonly metaplex: MetaplexProvider,
    private readonly configService: ConfigService,
    private readonly events: EventEmitter2,
  ) {
    this.network = this.configService.get<string>('NETWORK', 'ethereum');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Implement balance fetching
  //
  // Steps:
  //   1. Build cache key via CACHE_KEYS.balance(address)
  //   2. Check cache: const cached = await this.redis.get(key)
  //   3. If cache hit → parse JSON and return with cached: true
  //   4. Fetch raw balance from blockchain (pick any provider — see reference above)
  //      EVM:    this.evm  | this.web3
  //      Solana: this.sol
  //      TON:    this.ton
  //   5. Convert with formatBalance(raw, decimals)
  //   6. Build WalletBalance and cache for CACHE_TTL.balance seconds
  //   7. Return with cached: false
  // ─────────────────────────────────────────────────────────────────────────
  async getBalance(address: string): Promise<WalletBalance> {
    const key = CACHE_KEYS.balance(address);
    const cached = await this.redis.get(key);

    if (cached) {
      const parsed = WalletBalanceCacheSchema.parse(JSON.parse(cached));
      return { ...parsed, cached: true };
    }

    const pk = new PublicKey(address);
    const rawLamports = await this.sol.connection.getBalance(pk);
    const balance = formatBalance(rawLamports, this.sol.decimals);

    const result: WalletBalance = {
      address,
      balance,
      symbol: this.sol.symbol,
      network: this.network,
      cached: false,
    };

    await this.redis.set(key, JSON.stringify(result), CACHE_TTL.balance);
    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Implement transaction history fetching
  //
  // Steps:
  //   1. Build cache key via CACHE_KEYS.transactions(address, limit)
  //   2. Check cache (same pattern as getBalance)
  //   3. Fetch from blockchain (see library reference)
  //   4. Map to Transaction[] (hash, from, to, value, timestamp, status)
  //   5. Use formatBalance() for EVM tx value fields if needed
  //   6. Cache for CACHE_TTL.transactions seconds
  //   7. Return TransactionList with cached: false
  // ─────────────────────────────────────────────────────────────────────────
  async getTransactions(address: string, limit = 10): Promise<TransactionList> {
    const key = CACHE_KEYS.transactions(address, limit);
    const cached = await this.redis.get(key);

    if (cached) {
      const parsed = TransactionListCacheSchema.parse(JSON.parse(cached));
      return { ...parsed, cached: true };
    }

    const pk = new PublicKey(address);
    const signatures = await this.sol.connection.getSignaturesForAddress(pk, { limit });

    const parsedTxs = await this.sol.connection.getParsedTransactions(
      signatures.map((s) => s.signature),
      { maxSupportedTransactionVersion: 0 },
    );

    const transactions: Transaction[] = signatures.map((sig, i) => {
      const parsed = parsedTxs[i];
      let from = address;
      let to = '';
      let value = '0';

      if (parsed) {
        const instructions = parsed.transaction.message.instructions;
        for (const ix of instructions) {
          if (
            'parsed' in ix &&
            ix.parsed?.type === 'transfer' &&
            ix.program === 'system'
          ) {
            from = ix.parsed.info.source ?? address;
            to = ix.parsed.info.destination ?? '';
            value = formatBalance(
              Number(ix.parsed.info.lamports ?? 0),
              this.sol.decimals,
            );
            break;
          }
        }
      }

      return {
        hash: sig.signature,
        from,
        to,
        value,
        timestamp: sig.blockTime ?? 0,
        status: sig.err ? ('failed' as const) : ('success' as const),
      };
    });

    const result: TransactionList = {
      address,
      transactions,
      network: this.network,
      cached: false,
    };

    await this.redis.set(key, JSON.stringify(result), CACHE_TTL.transactions);
    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Add a wallet to the watchlist
  //
  // Redis Hash storage:
  //   await this.redis.hset(CACHE_KEYS.watchlist, dto.address,
  //     JSON.stringify({ address: dto.address, label: dto.label, addedAt: Date.now() }))
  //
  // Return: { success: true, address: dto.address }
  // ─────────────────────────────────────────────────────────────────────────
  async watchWallet(
    dto: WatchWalletDto,
  ): Promise<{ success: boolean; address: string }> {
    const entry: WatchedWallet = {
      address: dto.address,
      label: dto.label,
      addedAt: Date.now(),
    };

    await this.redis.hset(
      CACHE_KEYS.watchlist,
      dto.address,
      JSON.stringify(entry),
    );

    return { success: true, address: dto.address };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Return all watched wallets with balances + emit events on changes
  //
  // Steps:
  //   1. const all = await this.redis.hgetall(CACHE_KEYS.watchlist)
  //   2. Parse each value with JSON.parse
  //   3. For each wallet: fetch balance via this.getBalance(address)
  //   4. Load previous: await this.redis.get(CACHE_KEYS.lastBalance(address))
  //   5. If changed (hasBalanceChanged(prev, current)):
  //        this.events.emit(WALLET_BALANCE_CHANGED, {
  //          address, network: this.network, symbol,
  //          previousBalance: prev ?? '0', currentBalance: current,
  //          detectedAt: Date.now(),
  //        } as WalletBalanceChangedEvent)
  //   6. Persist: await this.redis.set(CACHE_KEYS.lastBalance(address), current)
  //   7. Return WatchedWalletWithBalance[]
  // ─────────────────────────────────────────────────────────────────────────
  async getWatchedWallets(): Promise<WatchedWalletWithBalance[]> {
    const all = await this.redis.hgetall(CACHE_KEYS.watchlist);

    if (!all || Object.keys(all).length === 0) {
      return [];
    }

    const results: WatchedWalletWithBalance[] = [];

    for (const [, raw] of Object.entries(all)) {
      const wallet = WatchedWalletCacheSchema.parse(JSON.parse(raw));
      const { balance, symbol } = await this.getBalance(wallet.address);

      const previousBalance = await this.redis.get(
        CACHE_KEYS.lastBalance(wallet.address),
      );

      if (
        previousBalance !== null &&
        hasBalanceChanged(previousBalance, balance)
      ) {
        this.events.emit(WALLET_BALANCE_CHANGED, {
          address: wallet.address,
          network: this.network,
          symbol,
          previousBalance,
          currentBalance: balance,
          detectedAt: Date.now(),
        } as WalletBalanceChangedEvent);
      }

      await this.redis.set(CACHE_KEYS.lastBalance(wallet.address), balance);

      results.push({
        address: wallet.address,
        label: wallet.label,
        addedAt: wallet.addedAt,
        balance,
        symbol,
      });
    }

    return results;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Return stored balance change alerts
  //
  //   1. const raw = await this.redis.lrange(CACHE_KEYS.alerts, 0, -1)
  //   2. return raw.map(item => JSON.parse(item) as BalanceAlert)
  // ─────────────────────────────────────────────────────────────────────────
  async getAlerts(): Promise<BalanceAlert[]> {
    const raw = await this.redis.lrange(CACHE_KEYS.alerts, 0, -1);
    return raw.map((item) => BalanceAlertCacheSchema.parse(JSON.parse(item)));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Return ERC-20 / SPL token balances for a wallet
  //
  // Use Moralis (works for both EVM and Solana):
  //
  //   EVM:
  //     const res = await this.moralis.sdk.EvmApi.token.getWalletTokenBalances({
  //       address, chain: this.moralis.evmChainId,
  //     })
  //     Map res.result to TokenBalance[]
  //       contractAddress: item.token?.contractAddress?.lowercase
  //       name:            item.token?.name
  //       symbol:          item.token?.symbol
  //       decimals:        item.token?.decimals
  //       balance:         formatBalance(item.value, item.token?.decimals ?? 18)
  //
  //   Solana:
  //     const res = await this.moralis.sdk.SolApi.account.getSPLs({
  //       address, network: 'mainnet',
  //     })
  //     Map res.result to TokenBalance[]
  //
  // Cache result for CACHE_TTL.tokens seconds
  // ─────────────────────────────────────────────────────────────────────────
  async getTokenBalances(address: string): Promise<TokenBalance[]> {
    if (!this.moralis.isAvailable()) {
      this.logger.warn('Moralis not available — cannot fetch token balances');
      return [];
    }

    const key = CACHE_KEYS.tokens(address);
    const cached = await this.redis.get(key);

    if (cached) {
      return z.array(TokenBalanceCacheSchema).parse(JSON.parse(cached));
    }

    const res = await this.moralis.sdk.SolApi.account.getSPL({
      address,
      network: 'mainnet',
    });

    const tokens: TokenBalance[] = (res?.toJSON() ?? []).map((item: any) => ({
      contractAddress: item.mint ?? '',
      name: item.name ?? '',
      symbol: item.symbol ?? '',
      balance: item.amount ?? '0',
      decimals: Number(item.decimals ?? 0),
      network: this.network,
    }));

    await this.redis.set(key, JSON.stringify(tokens), CACHE_TTL.tokens);
    return tokens;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // TODO: Return NFTs owned by a wallet
  //
  // EVM — use Moralis:
  //   const res = await this.moralis.sdk.EvmApi.nft.getWalletNFTs({
  //     address, chain: this.moralis.evmChainId,
  //   })
  //   Map res.result to NftItem[]
  //     contractAddress: item.nft?.contractAddress?.lowercase
  //     tokenId:         item.tokenId
  //     name:            item.nft?.name
  //     symbol:          item.nft?.symbol
  //
  // Solana — use Metaplex:
  //   const owner = new PublicKey(address)
  //   const nfts  = await this.metaplex.sdk.nfts().findAllByOwner({ owner })
  //   Map to NftItem[]
  //     mint:   nft.mintAddress.toBase58()
  //     name:   nft.name
  //     symbol: nft.symbol
  //
  // Cache result for CACHE_TTL.nfts seconds
  // ─────────────────────────────────────────────────────────────────────────
  async getNfts(address: string): Promise<NftItem[]> {
    if (!this.metaplex.isAvailable()) {
      this.logger.warn('Metaplex not available — cannot fetch NFTs');
      return [];
    }

    const key = CACHE_KEYS.nfts(address);
    const cached = await this.redis.get(key);

    if (cached) {
      return z.array(NftItemCacheSchema).parse(JSON.parse(cached));
    }

    const owner = new PublicKey(address);
    const allNfts = await this.metaplex.sdk.nfts().findAllByOwner({ owner });

    const nfts: NftItem[] = allNfts.map((nft: any) => ({
      mint: nft.mintAddress?.toBase58() ?? '',
      name: nft.name ?? '',
      symbol: nft.symbol ?? '',
      network: this.network,
    }));

    await this.redis.set(key, JSON.stringify(nfts), CACHE_TTL.nfts);
    return nfts;
  }
}
