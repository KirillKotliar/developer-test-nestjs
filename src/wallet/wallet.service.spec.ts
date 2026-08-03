import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { WalletService, CACHE_KEYS, CACHE_TTL } from './wallet.service';
import { RedisService } from '../redis/redis.service';
import { SolanaProvider } from '../blockchain/providers/solana.provider';
import { EvmProvider } from '../blockchain/providers/evm.provider';
import { Web3Provider } from '../blockchain/providers/web3.provider';
import { TonProvider } from '../blockchain/providers/ton.provider';
import { MoralisProvider } from '../blockchain/providers/moralis.provider';
import { MetaplexProvider } from '../blockchain/providers/metaplex.provider';
import { WALLET_BALANCE_CHANGED } from './events/wallet-balance-changed.event';
import { ZodError } from 'zod';

const TEST_ADDRESS = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';

const mockRedis = {
  get: jest.fn(),
  set: jest.fn(),
  hset: jest.fn(),
  hget: jest.fn(),
  hgetall: jest.fn(),
  lrange: jest.fn(),
  lpush: jest.fn(),
  ltrim: jest.fn(),
};

const mockSolana = {
  connection: {
    getBalance: jest.fn(),
    getSignaturesForAddress: jest.fn(),
    getParsedTransactions: jest.fn(),
  },
  symbol: 'SOL',
  decimals: 9,
};

const mockEvents = {
  emit: jest.fn(),
};

const mockConfig = {
  get: jest.fn((key: string, defaultVal?: string) => {
    if (key === 'NETWORK') return 'solana';
    return defaultVal;
  }),
};

const mockMoralis = {
  isAvailable: jest.fn().mockReturnValue(false),
  sdk: {},
};

const mockMetaplex = {
  isAvailable: jest.fn().mockReturnValue(false),
  sdk: {},
};

describe('WalletService', () => {
  let service: WalletService;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WalletService,
        { provide: RedisService, useValue: mockRedis },
        { provide: SolanaProvider, useValue: mockSolana },
        { provide: EvmProvider, useValue: {} },
        { provide: Web3Provider, useValue: {} },
        { provide: TonProvider, useValue: {} },
        { provide: MoralisProvider, useValue: mockMoralis },
        { provide: MetaplexProvider, useValue: mockMetaplex },
        { provide: ConfigService, useValue: mockConfig },
        { provide: EventEmitter2, useValue: mockEvents },
      ],
    }).compile();

    service = module.get<WalletService>(WalletService);
  });

  describe('getBalance', () => {
    it('should fetch balance from Solana and cache it', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getBalance.mockResolvedValue(1_500_000_000);

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result).toEqual({
        address: TEST_ADDRESS,
        balance: '1.500000',
        symbol: 'SOL',
        network: 'solana',
        cached: false,
      });

      expect(mockSolana.connection.getBalance).toHaveBeenCalledTimes(1);
      expect(mockRedis.set).toHaveBeenCalledWith(
        CACHE_KEYS.balance(TEST_ADDRESS),
        expect.any(String),
        CACHE_TTL.balance,
      );
    });

    it('should return cached balance when available', async () => {
      const cachedData = {
        address: TEST_ADDRESS,
        balance: '2.000000',
        symbol: 'SOL',
        network: 'solana',
        cached: false,
      };
      mockRedis.get.mockResolvedValue(JSON.stringify(cachedData));

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.cached).toBe(true);
      expect(result.balance).toBe('2.000000');
      expect(mockSolana.connection.getBalance).not.toHaveBeenCalled();
    });

    it('should correctly format zero balance', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getBalance.mockResolvedValue(0);

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.balance).toBe('0.000000');
    });

    it('should correctly format very small balances (dust)', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getBalance.mockResolvedValue(1);

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.balance).toBe('0.000000');
    });

    it('should correctly format large balances', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getBalance.mockResolvedValue(999_999_999_999_999);

      const result = await service.getBalance(TEST_ADDRESS);

      expect(result.balance).toBe('999999.999999');
    });
  });

  describe('getTransactions', () => {
    const mockSignatures = [
      {
        signature: 'sig1abc',
        blockTime: 1700000000,
        err: null,
        memo: null,
        slot: 100,
      },
      {
        signature: 'sig2def',
        blockTime: 1700001000,
        err: { InstructionError: [0, 'Custom'] },
        memo: null,
        slot: 101,
      },
    ];

    const mockParsedTxs = [
      {
        transaction: {
          message: {
            instructions: [
              {
                parsed: {
                  type: 'transfer',
                  info: {
                    source: TEST_ADDRESS,
                    destination: 'RecipientAddress111',
                    lamports: 500_000_000,
                  },
                },
                program: 'system',
              },
            ],
          },
        },
      },
      null,
    ];

    it('should fetch and parse transactions from Solana', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getSignaturesForAddress.mockResolvedValue(
        mockSignatures,
      );
      mockSolana.connection.getParsedTransactions.mockResolvedValue(
        mockParsedTxs,
      );

      const result = await service.getTransactions(TEST_ADDRESS, 2);

      expect(result.cached).toBe(false);
      expect(result.network).toBe('solana');
      expect(result.address).toBe(TEST_ADDRESS);
      expect(result.transactions).toHaveLength(2);

      expect(result.transactions[0]).toEqual({
        hash: 'sig1abc',
        from: TEST_ADDRESS,
        to: 'RecipientAddress111',
        value: '0.500000',
        timestamp: 1700000000,
        status: 'success',
      });

      expect(result.transactions[1]).toEqual({
        hash: 'sig2def',
        from: TEST_ADDRESS,
        to: '',
        value: '0',
        timestamp: 1700001000,
        status: 'failed',
      });
    });

    it('should return cached transactions when available', async () => {
      const cachedData = {
        address: TEST_ADDRESS,
        transactions: [{ hash: 'cachedSig', from: TEST_ADDRESS, to: '', value: '0', timestamp: 0, status: 'success' }],
        network: 'solana',
        cached: false,
      };
      mockRedis.get.mockResolvedValue(JSON.stringify(cachedData));

      const result = await service.getTransactions(TEST_ADDRESS, 10);

      expect(result.cached).toBe(true);
      expect(mockSolana.connection.getSignaturesForAddress).not.toHaveBeenCalled();
    });

    it('should cache the result for 60 seconds', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getSignaturesForAddress.mockResolvedValue([]);
      mockSolana.connection.getParsedTransactions.mockResolvedValue([]);

      await service.getTransactions(TEST_ADDRESS, 5);

      expect(mockRedis.set).toHaveBeenCalledWith(
        CACHE_KEYS.transactions(TEST_ADDRESS, 5),
        expect.any(String),
        CACHE_TTL.transactions,
      );
    });

    it('should use default limit of 10', async () => {
      mockRedis.get.mockResolvedValue(null);
      mockSolana.connection.getSignaturesForAddress.mockResolvedValue([]);
      mockSolana.connection.getParsedTransactions.mockResolvedValue([]);

      await service.getTransactions(TEST_ADDRESS);

      expect(mockSolana.connection.getSignaturesForAddress).toHaveBeenCalledWith(
        expect.any(Object),
        { limit: 10 },
      );
    });
  });

  describe('watchWallet', () => {
    it('should save wallet to Redis watchlist', async () => {
      const dto = { address: TEST_ADDRESS, label: 'Test Wallet' };
      const now = Date.now();
      jest.spyOn(Date, 'now').mockReturnValue(now);

      const result = await service.watchWallet(dto);

      expect(result).toEqual({ success: true, address: TEST_ADDRESS });
      expect(mockRedis.hset).toHaveBeenCalledWith(
        CACHE_KEYS.watchlist,
        TEST_ADDRESS,
        JSON.stringify({ address: TEST_ADDRESS, label: 'Test Wallet', addedAt: now }),
      );

      jest.restoreAllMocks();
    });

    it('should handle wallet without label', async () => {
      const dto = { address: TEST_ADDRESS };

      const result = await service.watchWallet(dto);

      expect(result.success).toBe(true);
      expect(mockRedis.hset).toHaveBeenCalledTimes(1);
    });
  });

  describe('getWatchedWallets', () => {
    it('should return empty array when watchlist is empty', async () => {
      mockRedis.hgetall.mockResolvedValue({});

      const result = await service.getWatchedWallets();

      expect(result).toEqual([]);
    });

    it('should return watched wallets with current balances', async () => {
      const addedAt = 1700000000000;
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({
          address: TEST_ADDRESS,
          label: 'Test',
          addedAt,
        }),
      });
      mockRedis.get
        .mockResolvedValueOnce(null) // no cache for getBalance
        .mockResolvedValueOnce(null); // no previous balance for lastBalance
      mockSolana.connection.getBalance.mockResolvedValue(3_000_000_000);

      const result = await service.getWatchedWallets();

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        address: TEST_ADDRESS,
        label: 'Test',
        addedAt,
        balance: '3.000000',
        symbol: 'SOL',
      });
    });

    it('should emit balance changed event when balance differs from stored', async () => {
      const addedAt = 1700000000000;
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({
          address: TEST_ADDRESS,
          label: 'Test',
          addedAt,
        }),
      });
      mockRedis.get
        .mockResolvedValueOnce(null) // no cache for getBalance
        .mockResolvedValueOnce('1.000000'); // previous balance
      mockSolana.connection.getBalance.mockResolvedValue(2_000_000_000);

      await service.getWatchedWallets();

      expect(mockEvents.emit).toHaveBeenCalledWith(
        WALLET_BALANCE_CHANGED,
        expect.objectContaining({
          address: TEST_ADDRESS,
          network: 'solana',
          symbol: 'SOL',
          previousBalance: '1.000000',
          currentBalance: '2.000000',
        }),
      );
    });

    it('should NOT emit event when balance has not changed', async () => {
      const addedAt = 1700000000000;
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({
          address: TEST_ADDRESS,
          label: 'Test',
          addedAt,
        }),
      });
      mockRedis.get
        .mockResolvedValueOnce(null)       // no cache for getBalance
        .mockResolvedValueOnce('2.000000'); // same as current
      mockSolana.connection.getBalance.mockResolvedValue(2_000_000_000);

      await service.getWatchedWallets();

      expect(mockEvents.emit).not.toHaveBeenCalled();
    });

    it('should persist current balance in Redis after check', async () => {
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({
          address: TEST_ADDRESS,
          label: 'W',
          addedAt: 0,
        }),
      });
      mockRedis.get
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      mockSolana.connection.getBalance.mockResolvedValue(5_000_000_000);

      await service.getWatchedWallets();

      expect(mockRedis.set).toHaveBeenCalledWith(
        CACHE_KEYS.lastBalance(TEST_ADDRESS),
        '5.000000',
      );
    });
  });

  describe('getAlerts', () => {
    it('should return parsed alerts from Redis list', async () => {
      const alert1 = {
        address: TEST_ADDRESS,
        network: 'solana',
        symbol: 'SOL',
        previousBalance: '1.000000',
        currentBalance: '2.000000',
        detectedAt: 1700000000000,
      };
      const alert2 = {
        address: TEST_ADDRESS,
        network: 'solana',
        symbol: 'SOL',
        previousBalance: '2.000000',
        currentBalance: '3.000000',
        detectedAt: 1700001000000,
      };
      mockRedis.lrange.mockResolvedValue([
        JSON.stringify(alert1),
        JSON.stringify(alert2),
      ]);

      const result = await service.getAlerts();

      expect(result).toHaveLength(2);
      expect(result[0]).toEqual(alert1);
      expect(result[1]).toEqual(alert2);
      expect(mockRedis.lrange).toHaveBeenCalledWith(CACHE_KEYS.alerts, 0, -1);
    });

    it('should return empty array when no alerts exist', async () => {
      mockRedis.lrange.mockResolvedValue([]);

      const result = await service.getAlerts();

      expect(result).toEqual([]);
    });
  });

  describe('getTokenBalances', () => {
    it('should return empty array when Moralis is not available', async () => {
      mockMoralis.isAvailable.mockReturnValue(false);

      const result = await service.getTokenBalances(TEST_ADDRESS);

      expect(result).toEqual([]);
    });
  });

  describe('getNfts', () => {
    it('should return empty array when Metaplex is not available', async () => {
      mockMetaplex.isAvailable.mockReturnValue(false);

      const result = await service.getNfts(TEST_ADDRESS);

      expect(result).toEqual([]);
    });
  });

  describe('Zod validation of cached data', () => {
    it('should throw ZodError when cached balance has wrong shape', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify({ bad: 'data' }));

      await expect(service.getBalance(TEST_ADDRESS)).rejects.toThrow(ZodError);
    });

    it('should throw ZodError when cached balance has wrong type for field', async () => {
      mockRedis.get.mockResolvedValue(
        JSON.stringify({
          address: TEST_ADDRESS,
          balance: 12345,
          symbol: 'SOL',
          network: 'solana',
          cached: false,
        }),
      );

      await expect(service.getBalance(TEST_ADDRESS)).rejects.toThrow(ZodError);
    });

    it('should throw ZodError when cached transactions have wrong shape', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify({ transactions: 'not-array' }));

      await expect(service.getTransactions(TEST_ADDRESS)).rejects.toThrow(ZodError);
    });

    it('should throw ZodError when watchlist entry is malformed', async () => {
      mockRedis.hgetall.mockResolvedValue({
        [TEST_ADDRESS]: JSON.stringify({ address: TEST_ADDRESS }),
      });

      await expect(service.getWatchedWallets()).rejects.toThrow(ZodError);
    });

    it('should throw ZodError when alert entry is malformed', async () => {
      mockRedis.lrange.mockResolvedValue([JSON.stringify({ only: 'partial' })]);

      await expect(service.getAlerts()).rejects.toThrow(ZodError);
    });

    it('should throw on non-JSON cached value', async () => {
      mockRedis.get.mockResolvedValue('not-json-at-all');

      await expect(service.getBalance(TEST_ADDRESS)).rejects.toThrow();
    });
  });
});
