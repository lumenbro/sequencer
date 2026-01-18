/**
 * Transaction Mempool
 *
 * Stores pending L2 transactions waiting to be batched.
 * Shared by both light and full sequencers.
 */

import { EventEmitter } from 'events';
import { L2Transaction, TransactionBatch } from '../types';

export class Mempool extends EventEmitter {
    /** Pending transactions by ID */
    private pending: Map<string, L2Transaction> = new Map();

    /** Transactions by sender pubkey (for nonce tracking) */
    private bySender: Map<string, L2Transaction[]> = new Map();

    /** Maximum mempool size */
    private maxSize: number;

    constructor(maxSize: number = 10000) {
        super();
        this.maxSize = maxSize;
    }

    /**
     * Add a transaction to the mempool
     * Returns true if added, false if duplicate or invalid
     */
    add(tx: L2Transaction): boolean {
        // Check for duplicate
        if (this.pending.has(tx.id)) {
            return false;
        }

        // Check mempool size
        if (this.pending.size >= this.maxSize) {
            this.emit('full');
            // Evict oldest transaction
            const oldest = this.pending.keys().next().value;
            if (oldest) this.remove(oldest);
        }

        // Add to pending
        this.pending.set(tx.id, tx);

        // Index by sender
        const senderTxs = this.bySender.get(tx.senderPubkey) || [];
        senderTxs.push(tx);
        this.bySender.set(tx.senderPubkey, senderTxs);

        this.emit('transaction', tx);
        return true;
    }

    /**
     * Remove a transaction from the mempool
     */
    remove(txId: string): boolean {
        const tx = this.pending.get(txId);
        if (!tx) return false;

        this.pending.delete(txId);

        // Remove from sender index
        const senderTxs = this.bySender.get(tx.senderPubkey);
        if (senderTxs) {
            const idx = senderTxs.findIndex(t => t.id === txId);
            if (idx !== -1) senderTxs.splice(idx, 1);
            if (senderTxs.length === 0) {
                this.bySender.delete(tx.senderPubkey);
            }
        }

        return true;
    }

    /**
     * Get a transaction by ID
     */
    get(txId: string): L2Transaction | undefined {
        return this.pending.get(txId);
    }

    /**
     * Check if transaction exists
     */
    has(txId: string): boolean {
        return this.pending.has(txId);
    }

    /**
     * Get transactions for a sender
     */
    getBySender(senderPubkey: string): L2Transaction[] {
        return this.bySender.get(senderPubkey) || [];
    }

    /**
     * Get all pending transactions
     */
    getAll(): L2Transaction[] {
        return Array.from(this.pending.values());
    }

    /**
     * Get transactions for batching (sorted by timestamp)
     */
    getForBatching(maxCount: number): L2Transaction[] {
        const txs = Array.from(this.pending.values());

        // Sort by timestamp (oldest first)
        txs.sort((a, b) => a.timestamp - b.timestamp);

        return txs.slice(0, maxCount);
    }

    /**
     * Remove transactions that are in a batch
     */
    removeBatch(batch: TransactionBatch): void {
        for (const tx of batch.transactions) {
            this.remove(tx.id);
        }
    }

    /**
     * Get mempool size
     */
    size(): number {
        return this.pending.size;
    }

    /**
     * Clear the mempool
     */
    clear(): void {
        this.pending.clear();
        this.bySender.clear();
    }

    /**
     * Get mempool stats
     */
    stats(): {
        size: number;
        uniqueSenders: number;
        oldestTx: number | null;
        newestTx: number | null;
    } {
        const txs = Array.from(this.pending.values());

        return {
            size: this.pending.size,
            uniqueSenders: this.bySender.size,
            oldestTx: txs.length > 0
                ? Math.min(...txs.map(t => t.timestamp))
                : null,
            newestTx: txs.length > 0
                ? Math.max(...txs.map(t => t.timestamp))
                : null,
        };
    }
}
