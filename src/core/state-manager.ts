/**
 * State Manager
 *
 * Manages L2 state including:
 * - UTXO Merkle tree (state root)
 * - Nullifier Merkle tree
 * - State transitions
 */

import { EventEmitter } from 'events';
import { L2State, UTXO, L2Transaction } from '../types';

// Poseidon hash function (initialized lazily)
let poseidon: any;
let F: any;

async function initPoseidon() {
    if (!poseidon) {
        const circomlibjs = await import('circomlibjs');
        poseidon = await circomlibjs.buildPoseidon();
        F = poseidon.F;
    }
}

function hash(inputs: (string | bigint)[]): string {
    const h = poseidon(inputs.map(x => BigInt(x)));
    return F.toString(h);
}

/**
 * Sparse Merkle Tree implementation
 */
class SparseMerkleTree {
    private depth: number;
    private leaves: Map<number, string> = new Map();
    private zeroHashes: string[] = [];

    constructor(depth: number) {
        this.depth = depth;
    }

    async init(): Promise<void> {
        await initPoseidon();
        this.zeroHashes = this.computeZeroHashes();
    }

    private computeZeroHashes(): string[] {
        const zeros = ['0'];
        for (let i = 1; i <= this.depth; i++) {
            zeros[i] = hash([zeros[i - 1], zeros[i - 1]]);
        }
        return zeros;
    }

    getLeaf(index: number): string {
        return this.leaves.get(index) || '0';
    }

    setLeaf(index: number, value: string): void {
        this.leaves.set(index, value);
    }

    getRoot(): string {
        return this.computeNode(0, 0);
    }

    private computeNode(level: number, index: number): string {
        if (level === this.depth) {
            return this.getLeaf(index);
        }
        const left = this.computeNode(level + 1, index * 2);
        const right = this.computeNode(level + 1, index * 2 + 1);
        if (left === this.zeroHashes[this.depth - level - 1] &&
            right === this.zeroHashes[this.depth - level - 1]) {
            return this.zeroHashes[this.depth - level];
        }
        return hash([left, right]);
    }

    getProof(index: number): { pathElements: string[], pathIndices: number[] } {
        const pathElements: string[] = [];
        const pathIndices: number[] = [];
        let currentIndex = index;

        for (let level = this.depth - 1; level >= 0; level--) {
            const isRight = currentIndex % 2;
            const siblingIndex = isRight ? currentIndex - 1 : currentIndex + 1;
            pathIndices.push(isRight ? 1 : 0);
            pathElements.push(this.computeNode(level + 1, siblingIndex));
            currentIndex = Math.floor(currentIndex / 2);
        }
        return { pathElements, pathIndices };
    }

    /**
     * Export tree state for persistence
     */
    export(): { leaves: [number, string][] } {
        return {
            leaves: Array.from(this.leaves.entries())
        };
    }

    /**
     * Import tree state
     */
    import(data: { leaves: [number, string][] }): void {
        this.leaves = new Map(data.leaves);
    }
}

export class StateManager extends EventEmitter {
    private stateTree: SparseMerkleTree;
    private nullifierTree: SparseMerkleTree;
    private utxos: Map<string, UTXO> = new Map(); // commitment -> UTXO
    private utxoByIndex: Map<number, UTXO> = new Map(); // index -> UTXO
    private nullifiers: Set<string> = new Set();
    private nextUtxoIndex: number = 0;
    private initialized: boolean = false;

    private static MERKLE_DEPTH = 20; // Supports ~1M accounts

    constructor() {
        super();
        this.stateTree = new SparseMerkleTree(StateManager.MERKLE_DEPTH);
        this.nullifierTree = new SparseMerkleTree(StateManager.MERKLE_DEPTH);
    }

    /**
     * Initialize the state manager
     */
    async init(): Promise<void> {
        await initPoseidon();
        await this.stateTree.init();
        await this.nullifierTree.init();
        this.initialized = true;
        console.log('[StateManager] Initialized');
    }

    /**
     * Get current L2 state
     */
    async getState(): Promise<L2State> {
        if (!this.initialized) await this.init();

        return {
            stateRoot: this.stateTree.getRoot(),
            nullifierRoot: this.nullifierTree.getRoot(),
            nextUtxoIndex: this.nextUtxoIndex,
            lastBatchSequence: 0, // TODO: track this
            l1BlockHeight: 0, // TODO: sync from L1
        };
    }

    /**
     * Get a UTXO by commitment
     */
    async getUTXO(commitment: string): Promise<UTXO | undefined> {
        return this.utxos.get(commitment);
    }

    /**
     * Get a UTXO by index
     */
    async getUTXOByIndex(index: number): Promise<UTXO | undefined> {
        return this.utxoByIndex.get(index);
    }

    /**
     * Add a UTXO (from deposit or transfer)
     */
    async addUTXO(
        ownerPubkey: string,
        balance: string,
        assetId: string,
        nonce: string
    ): Promise<UTXO> {
        if (!this.initialized) await this.init();

        const commitment = hash([ownerPubkey, balance, assetId, nonce]);
        const index = this.nextUtxoIndex++;

        const utxo: UTXO = {
            commitment,
            ownerPubkey,
            balance,
            assetId,
            nonce,
            index,
            spent: false,
        };

        this.utxos.set(commitment, utxo);
        this.utxoByIndex.set(index, utxo);
        this.stateTree.setLeaf(index, commitment);

        this.emit('utxo:added', utxo);
        return utxo;
    }

    /**
     * Mark a UTXO as spent and add nullifier
     */
    async spendUTXO(
        commitment: string,
        nullifier: string
    ): Promise<boolean> {
        const utxo = this.utxos.get(commitment);
        if (!utxo || utxo.spent) {
            return false;
        }

        // Check for double-spend
        if (this.nullifiers.has(nullifier)) {
            console.log('[StateManager] Double-spend detected!');
            return false;
        }

        // Mark as spent
        utxo.spent = true;
        this.nullifiers.add(nullifier);

        // Update nullifier tree (add at next available index)
        const nullifierIndex = this.nullifiers.size - 1;
        this.nullifierTree.setLeaf(nullifierIndex, nullifier);

        this.emit('utxo:spent', utxo, nullifier);
        return true;
    }

    /**
     * Check if a nullifier has been used
     */
    isNullifierUsed(nullifier: string): boolean {
        return this.nullifiers.has(nullifier);
    }

    /**
     * Compute state transition for a batch of transactions
     * Does NOT apply the changes - just computes what they would be
     */
    async computeStateTransition(txs: L2Transaction[]): Promise<{
        newStateRoot: string;
        newNullifierRoot: string;
        newUtxos: UTXO[];
        nullifiers: string[];
    }> {
        if (!this.initialized) await this.init();

        // Clone current state
        const tempStateTree = new SparseMerkleTree(StateManager.MERKLE_DEPTH);
        await tempStateTree.init();
        tempStateTree.import(this.stateTree.export());

        const tempNullifierTree = new SparseMerkleTree(StateManager.MERKLE_DEPTH);
        await tempNullifierTree.init();
        tempNullifierTree.import(this.nullifierTree.export());

        const newUtxos: UTXO[] = [];
        const newNullifiers: string[] = [];
        let tempNextIndex = this.nextUtxoIndex;
        let nullifierIndex = this.nullifiers.size;

        for (const tx of txs) {
            // Get sender's UTXO
            const senderUtxo = this.utxos.get(tx.inputCommitment);
            if (!senderUtxo) continue;

            // Compute nullifier
            // In real implementation: nullifier = Poseidon(privkey, commitment)
            // For now, use a placeholder
            const nullifier = hash([tx.senderPubkey, tx.inputCommitment, tx.nonce]);
            newNullifiers.push(nullifier);

            // Add to nullifier tree
            tempNullifierTree.setLeaf(nullifierIndex++, nullifier);

            // Create sender's new UTXO (change)
            const senderNewBalance = (BigInt(senderUtxo.balance) - BigInt(tx.amount)).toString();
            const senderNewNonce = (BigInt(senderUtxo.nonce) + 1n).toString();
            const senderNewCommitment = hash([
                tx.senderPubkey,
                senderNewBalance,
                tx.assetId,
                senderNewNonce
            ]);

            const senderNewUtxo: UTXO = {
                commitment: senderNewCommitment,
                ownerPubkey: tx.senderPubkey,
                balance: senderNewBalance,
                assetId: tx.assetId,
                nonce: senderNewNonce,
                index: tempNextIndex++,
                spent: false,
            };
            newUtxos.push(senderNewUtxo);
            tempStateTree.setLeaf(senderNewUtxo.index, senderNewCommitment);

            // Create recipient's new UTXO
            // For simplicity, assume recipient doesn't have existing UTXO
            // In real implementation, would need to find and update existing UTXO
            const recipientCommitment = hash([
                tx.recipientPubkey,
                tx.amount,
                tx.assetId,
                tempNextIndex.toString() // Use index as nonce for new UTXOs
            ]);

            const recipientUtxo: UTXO = {
                commitment: recipientCommitment,
                ownerPubkey: tx.recipientPubkey,
                balance: tx.amount,
                assetId: tx.assetId,
                nonce: tempNextIndex.toString(),
                index: tempNextIndex++,
                spent: false,
            };
            newUtxos.push(recipientUtxo);
            tempStateTree.setLeaf(recipientUtxo.index, recipientCommitment);
        }

        return {
            newStateRoot: tempStateTree.getRoot(),
            newNullifierRoot: tempNullifierTree.getRoot(),
            newUtxos,
            nullifiers: newNullifiers,
        };
    }

    /**
     * Apply a proven batch to the state
     */
    async applyBatch(
        batch: {
            transactions: L2Transaction[];
            newStateRoot: string;
            newNullifierRoot: string;
        }
    ): Promise<void> {
        // Compute and apply the state transition
        const transition = await this.computeStateTransition(batch.transactions);

        // Verify roots match
        if (transition.newStateRoot !== batch.newStateRoot) {
            throw new Error('State root mismatch');
        }
        if (transition.newNullifierRoot !== batch.newNullifierRoot) {
            throw new Error('Nullifier root mismatch');
        }

        // Apply changes
        for (const utxo of transition.newUtxos) {
            this.utxos.set(utxo.commitment, utxo);
            this.utxoByIndex.set(utxo.index, utxo);
            this.stateTree.setLeaf(utxo.index, utxo.commitment);
        }

        for (const nullifier of transition.nullifiers) {
            this.nullifiers.add(nullifier);
        }

        this.nextUtxoIndex += transition.newUtxos.length;

        this.emit('batch:applied', batch);
    }

    /**
     * Get Merkle proof for a UTXO
     */
    async getProof(utxoIndex: number): Promise<{
        pathElements: string[];
        pathIndices: number[];
    }> {
        return this.stateTree.getProof(utxoIndex);
    }

    /**
     * Export state for persistence
     */
    export(): {
        stateTree: { leaves: [number, string][] };
        nullifierTree: { leaves: [number, string][] };
        utxos: [string, UTXO][];
        nullifiers: string[];
        nextUtxoIndex: number;
    } {
        return {
            stateTree: this.stateTree.export(),
            nullifierTree: this.nullifierTree.export(),
            utxos: Array.from(this.utxos.entries()),
            nullifiers: Array.from(this.nullifiers),
            nextUtxoIndex: this.nextUtxoIndex,
        };
    }

    /**
     * Import state
     */
    async import(data: ReturnType<StateManager['export']>): Promise<void> {
        if (!this.initialized) await this.init();

        this.stateTree.import(data.stateTree);
        this.nullifierTree.import(data.nullifierTree);
        this.utxos = new Map(data.utxos);
        this.utxoByIndex = new Map(
            Array.from(this.utxos.values()).map(u => [u.index, u])
        );
        this.nullifiers = new Set(data.nullifiers);
        this.nextUtxoIndex = data.nextUtxoIndex;
    }
}
