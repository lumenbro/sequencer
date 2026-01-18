/**
 * Batch Builder
 *
 * Aggregates transactions into batches for proving.
 * Manages state transitions and Merkle tree updates.
 */

import { EventEmitter } from 'events';
import {
    L2Transaction,
    TransactionBatch,
    L2State,
    UTXO,
    SequencerConfig
} from '../types';
import { Mempool } from './mempool';
import { StateManager } from './state-manager';
import { createHash } from 'crypto';

export class BatchBuilder extends EventEmitter {
    private config: SequencerConfig;
    private mempool: Mempool;
    private stateManager: StateManager;
    private batchSequence: number = 0;
    private batchTimer: NodeJS.Timeout | null = null;
    private building: boolean = false;

    constructor(
        config: SequencerConfig,
        mempool: Mempool,
        stateManager: StateManager
    ) {
        super();
        this.config = config;
        this.mempool = mempool;
        this.stateManager = stateManager;

        // Listen for new transactions
        this.mempool.on('transaction', () => this.onNewTransaction());
    }

    /**
     * Start the batch builder
     */
    start(): void {
        console.log('[BatchBuilder] Started');
        this.scheduleBatch();
    }

    /**
     * Stop the batch builder
     */
    stop(): void {
        if (this.batchTimer) {
            clearTimeout(this.batchTimer);
            this.batchTimer = null;
        }
        console.log('[BatchBuilder] Stopped');
    }

    /**
     * Handle new transaction - check if we should build a batch
     */
    private onNewTransaction(): void {
        if (this.mempool.size() >= this.config.maxBatchSize) {
            this.buildBatch();
        }
    }

    /**
     * Schedule batch building after timeout
     */
    private scheduleBatch(): void {
        if (this.batchTimer) {
            clearTimeout(this.batchTimer);
        }

        this.batchTimer = setTimeout(() => {
            if (this.mempool.size() > 0) {
                this.buildBatch();
            }
            this.scheduleBatch();
        }, this.config.batchTimeoutMs);
    }

    /**
     * Build a batch from pending transactions
     */
    async buildBatch(): Promise<TransactionBatch | null> {
        if (this.building) {
            console.log('[BatchBuilder] Already building a batch');
            return null;
        }

        const txs = this.mempool.getForBatching(this.config.maxBatchSize);
        if (txs.length === 0) {
            return null;
        }

        this.building = true;
        console.log(`[BatchBuilder] Building batch with ${txs.length} transactions`);

        try {
            // Get current state
            const currentState = await this.stateManager.getState();

            // Validate all transactions
            const validTxs: L2Transaction[] = [];
            for (const tx of txs) {
                if (await this.validateTransaction(tx, currentState)) {
                    validTxs.push(tx);
                } else {
                    console.log(`[BatchBuilder] Invalid tx: ${tx.id}`);
                    this.mempool.remove(tx.id);
                }
            }

            if (validTxs.length === 0) {
                this.building = false;
                return null;
            }

            // Compute new state (without actually applying)
            const stateTransition = await this.stateManager.computeStateTransition(validTxs);

            // Create batch
            const batch: TransactionBatch = {
                batchId: this.generateBatchId(validTxs),
                sequence: ++this.batchSequence,
                transactions: validTxs,
                oldStateRoot: currentState.stateRoot,
                newStateRoot: stateTransition.newStateRoot,
                oldNullifierRoot: currentState.nullifierRoot,
                newNullifierRoot: stateTransition.newNullifierRoot,
                createdAt: Date.now(),
                sequencerId: this.config.sequencerId,
            };

            // Remove from mempool
            this.mempool.removeBatch(batch);

            // Emit batch created event
            this.emit('batch', batch);

            console.log(`[BatchBuilder] Created batch ${batch.batchId.substring(0, 16)}... with ${validTxs.length} txs`);

            this.building = false;
            return batch;

        } catch (error) {
            console.error('[BatchBuilder] Error building batch:', error);
            this.building = false;
            return null;
        }
    }

    /**
     * Validate a transaction against current state
     */
    private async validateTransaction(
        tx: L2Transaction,
        state: L2State
    ): Promise<boolean> {
        try {
            // 1. Check signature (simplified - would need actual BN254 verification)
            if (!tx.signature || !tx.signature.r || !tx.signature.s) {
                console.log(`[BatchBuilder] Missing signature for tx ${tx.id}`);
                return false;
            }

            // 2. Check input commitment exists and is unspent
            const utxo = await this.stateManager.getUTXO(tx.inputCommitment);
            if (!utxo) {
                console.log(`[BatchBuilder] UTXO not found: ${tx.inputCommitment}`);
                return false;
            }

            if (utxo.spent) {
                console.log(`[BatchBuilder] UTXO already spent: ${tx.inputCommitment}`);
                return false;
            }

            // 3. Check sender owns the UTXO
            if (utxo.ownerPubkey !== tx.senderPubkey) {
                console.log(`[BatchBuilder] Sender doesn't own UTXO`);
                return false;
            }

            // 4. Check sufficient balance
            if (BigInt(utxo.balance) < BigInt(tx.amount)) {
                console.log(`[BatchBuilder] Insufficient balance`);
                return false;
            }

            // 5. Check asset ID matches
            if (utxo.assetId !== tx.assetId) {
                console.log(`[BatchBuilder] Asset ID mismatch`);
                return false;
            }

            return true;

        } catch (error) {
            console.error(`[BatchBuilder] Validation error:`, error);
            return false;
        }
    }

    /**
     * Generate unique batch ID
     */
    private generateBatchId(txs: L2Transaction[]): string {
        const data = txs.map(t => t.id).join('') + Date.now().toString();
        return createHash('sha256').update(data).digest('hex');
    }

    /**
     * Get current batch sequence
     */
    getSequence(): number {
        return this.batchSequence;
    }

    /**
     * Set batch sequence (for sync)
     */
    setSequence(seq: number): void {
        this.batchSequence = seq;
    }
}
