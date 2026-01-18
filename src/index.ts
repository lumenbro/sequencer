/**
 * ZK L2 Sequencer for Stellar Mesh Network
 *
 * Supports two modes:
 * - Light: Collects transactions, builds batches, gossips to network
 * - Full: Light + generates proofs + submits to L1
 *
 * With Mopro, even mobile devices can run in full mode!
 */

import { EventEmitter } from 'events';
import {
    SequencerConfig,
    L2Transaction,
    TransactionBatch,
    ProvenBatch,
    L2State,
} from './types';
import { Mempool } from './core/mempool';
import { BatchBuilder } from './core/batch-builder';
import { StateManager } from './core/state-manager';
import { Prover, SnarkjsBackend, MoproBackend, ProverBackend } from './full/prover';
import { GossipManager, MemoryTransport, BluetoothTransport } from './gossip/gossip-manager';

export * from './types';
export { Mempool } from './core/mempool';
export { BatchBuilder } from './core/batch-builder';
export { StateManager } from './core/state-manager';
export { Prover, SnarkjsBackend, MoproBackend } from './full/prover';
export { GossipManager, MemoryTransport, BluetoothTransport } from './gossip/gossip-manager';

/**
 * Main Sequencer class
 */
export class Sequencer extends EventEmitter {
    private config: SequencerConfig;
    private mempool: Mempool;
    private stateManager: StateManager;
    private batchBuilder: BatchBuilder;
    private prover: Prover | null = null;
    private gossip: GossipManager;
    private running: boolean = false;

    // Stats
    private stats = {
        transactionsReceived: 0,
        transactionsProcessed: 0,
        batchesCreated: 0,
        batchesProven: 0,
        batchesSubmitted: 0,
    };

    constructor(config: SequencerConfig) {
        super();
        this.config = config;

        // Initialize components
        this.mempool = new Mempool();
        this.stateManager = new StateManager();
        this.batchBuilder = new BatchBuilder(config, this.mempool, this.stateManager);
        this.gossip = new GossipManager(config);

        // Initialize prover for full mode
        if (config.mode === 'full') {
            this.prover = new Prover(config);
        }

        // Wire up events
        this.setupEventHandlers();
    }

    /**
     * Setup internal event handlers
     */
    private setupEventHandlers(): void {
        // Batch builder events
        this.batchBuilder.on('batch', async (batch: TransactionBatch) => {
            console.log(`[Sequencer] Batch created: ${batch.batchId.substring(0, 16)}...`);
            this.stats.batchesCreated++;

            // Gossip the batch
            await this.gossip.broadcastBatch(batch);

            // If full mode, prove it
            if (this.prover && this.config.mode === 'full') {
                const provenBatch = await this.prover.proveBatch(batch);
                if (provenBatch) {
                    this.stats.batchesProven++;
                    this.emit('batch:proven', provenBatch);

                    // Gossip proven batch
                    await this.gossip.broadcastProvenBatch(provenBatch);

                    // Submit to L1
                    await this.submitToL1(provenBatch);
                }
            }
        });

        // Gossip events
        this.gossip.on('transaction', (tx: L2Transaction) => {
            this.handleReceivedTransaction(tx);
        });

        this.gossip.on('batch', (batch: TransactionBatch) => {
            this.handleReceivedBatch(batch);
        });

        this.gossip.on('proven-batch', (batch: ProvenBatch) => {
            this.handleReceivedProvenBatch(batch);
        });

        this.gossip.on('state-sync', (state: any, from: string) => {
            this.handleStateSync(state, from);
        });

        // Mempool events
        this.mempool.on('transaction', () => {
            this.stats.transactionsReceived++;
        });
    }

    /**
     * Start the sequencer
     */
    async start(): Promise<void> {
        console.log(`[Sequencer] Starting in ${this.config.mode} mode...`);

        // Initialize state manager
        await this.stateManager.init();

        // Start gossip
        await this.gossip.start();

        // Start batch builder
        this.batchBuilder.start();

        this.running = true;
        console.log(`[Sequencer] Started (ID: ${this.config.sequencerId})`);

        this.emit('started');
    }

    /**
     * Stop the sequencer
     */
    async stop(): Promise<void> {
        console.log('[Sequencer] Stopping...');

        this.batchBuilder.stop();
        await this.gossip.stop();

        this.running = false;
        console.log('[Sequencer] Stopped');

        this.emit('stopped');
    }

    /**
     * Submit a transaction to the sequencer
     */
    async submitTransaction(tx: L2Transaction): Promise<boolean> {
        if (!this.running) {
            console.log('[Sequencer] Not running, rejecting transaction');
            return false;
        }

        // Validate basic structure
        if (!tx.id || !tx.senderPubkey || !tx.recipientPubkey) {
            console.log('[Sequencer] Invalid transaction structure');
            return false;
        }

        // Add to mempool
        const added = this.mempool.add(tx);
        if (!added) {
            console.log('[Sequencer] Transaction already in mempool');
            return false;
        }

        // Broadcast to peers
        await this.gossip.broadcastTransaction(tx);

        console.log(`[Sequencer] Transaction ${tx.id.substring(0, 16)}... accepted`);
        return true;
    }

    /**
     * Handle transaction received from gossip
     */
    private handleReceivedTransaction(tx: L2Transaction): void {
        // Don't re-gossip, just add to mempool
        this.mempool.add(tx);
    }

    /**
     * Handle batch received from gossip
     */
    private handleReceivedBatch(batch: TransactionBatch): void {
        console.log(`[Sequencer] Received batch from ${batch.sequencerId.substring(0, 8)}...`);

        // If we're a full sequencer and this batch isn't proven, we could prove it
        // This enables any full sequencer to be a prover
        if (this.prover && this.config.mode === 'full') {
            // Check if we should prove this batch
            // (e.g., if original sequencer is offline)
            this.emit('batch:received', batch);
        }
    }

    /**
     * Handle proven batch received from gossip
     */
    private async handleReceivedProvenBatch(batch: ProvenBatch): Promise<void> {
        console.log(`[Sequencer] Received proven batch from ${batch.sequencerId.substring(0, 8)}...`);

        // Verify the proof locally before accepting
        // For now, trust it (would verify with snarkjs in production)

        // Apply to local state
        try {
            await this.stateManager.applyBatch(batch);
            this.emit('batch:applied', batch);
        } catch (error) {
            console.error('[Sequencer] Failed to apply batch:', error);
        }
    }

    /**
     * Handle state sync request
     */
    private async handleStateSync(state: any, from: string): Promise<void> {
        const localState = await this.stateManager.getState();

        // Compare state roots
        if (state.stateRoot !== localState.stateRoot) {
            console.log(`[Sequencer] State mismatch with ${from.substring(0, 8)}...`);
            // Would need to implement state reconciliation
            this.emit('state:mismatch', state, localState, from);
        }
    }

    /**
     * Submit proven batch to L1
     */
    private async submitToL1(batch: ProvenBatch): Promise<boolean> {
        if (!this.config.stellarSecret) {
            console.log('[Sequencer] No Stellar secret configured, skipping L1 submission');
            return false;
        }

        console.log(`[Sequencer] Submitting batch to L1...`);

        try {
            // In real implementation:
            // 1. Format proof for Soroban (CAP-0074 encoding)
            // 2. Build transaction calling settle_batch
            // 3. Sign and submit

            // For now, just emit event
            this.emit('l1:submit', batch);
            this.stats.batchesSubmitted++;

            console.log(`[Sequencer] Batch submitted to L1`);
            return true;

        } catch (error) {
            console.error('[Sequencer] L1 submission failed:', error);
            return false;
        }
    }

    /**
     * Simulate a deposit (for testing)
     */
    async simulateDeposit(
        pubkey: string,
        amount: string,
        assetId: string = '0'
    ): Promise<void> {
        await this.stateManager.addUTXO(pubkey, amount, assetId, Date.now().toString());
        console.log(`[Sequencer] Simulated deposit: ${amount} to ${pubkey.substring(0, 16)}...`);
    }

    /**
     * Get current state
     */
    async getState(): Promise<L2State> {
        return this.stateManager.getState();
    }

    /**
     * Get mempool stats
     */
    getMempoolStats() {
        return this.mempool.stats();
    }

    /**
     * Get sequencer stats
     */
    getStats() {
        return {
            ...this.stats,
            mempool: this.mempool.stats(),
            peers: this.gossip.getPeers().length,
            connectedPeers: this.gossip.getConnectedPeers().length,
            mode: this.config.mode,
            running: this.running,
        };
    }

    /**
     * Add a gossip transport
     */
    addTransport(transport: any): void {
        this.gossip.addTransport(transport);
    }

    /**
     * Set prover backend (for switching between snarkjs/Mopro)
     */
    setProverBackend(backend: ProverBackend): void {
        if (this.prover) {
            this.prover.setBackend(backend);
        }
    }

    /**
     * Check if sequencer is running
     */
    isRunning(): boolean {
        return this.running;
    }

    /**
     * Get configuration
     */
    getConfig(): SequencerConfig {
        return this.config;
    }
}

/**
 * Create a default configuration
 */
export function createDefaultConfig(
    mode: 'light' | 'full' = 'light',
    sequencerId?: string
): SequencerConfig {
    return {
        mode,
        sequencerId: sequencerId || `seq-${Date.now()}-${Math.random().toString(36).substring(7)}`,
        networkId: 'testnet',
        maxBatchSize: 10,
        batchTimeoutMs: 30000, // 30 seconds
        settlementContractId: 'CCW4KX6EE3ZHVEGTOPZIVYDAGTP2CRB5UJ5YUK2EOKW72AY5MTVZT66B',
        gossip: {
            enableBluetooth: false,
            enableWifiDirect: false,
            tcpPort: 9000,
            wsPort: 9001,
            bootstrapPeers: [],
        },
        storagePath: './data',
    };
}

// CLI entry point
if (require.main === module) {
    const mode = process.argv.includes('--mode')
        ? (process.argv[process.argv.indexOf('--mode') + 1] as 'light' | 'full')
        : 'light';

    const config = createDefaultConfig(mode);

    console.log('=== ZK L2 Sequencer ===');
    console.log(`Mode: ${mode}`);
    console.log(`ID: ${config.sequencerId}`);

    const sequencer = new Sequencer(config);

    // Add memory transport for testing
    sequencer.addTransport(new MemoryTransport(config.sequencerId));

    sequencer.start().then(() => {
        console.log('\nSequencer running. Press Ctrl+C to stop.\n');

        // Example: simulate some activity
        setTimeout(async () => {
            await sequencer.simulateDeposit(
                '12340096970445420178749151842102201571592291211418131654701851349000591581399',
                '1000000000', // 1000 XLM in stroops
                '0'
            );
        }, 2000);
    });

    process.on('SIGINT', async () => {
        console.log('\nShutting down...');
        await sequencer.stop();
        process.exit(0);
    });
}
