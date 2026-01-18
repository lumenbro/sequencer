/**
 * Proof Generator
 *
 * Generates Groth16 proofs for settlement batches.
 * Supports multiple backends:
 * - snarkjs (Node.js, slower but universal)
 * - Mopro (Mobile, fast native proving)
 */

import { EventEmitter } from 'events';
import { TransactionBatch, ProvenBatch, SequencerConfig } from '../types';
import * as fs from 'fs';
import * as path from 'path';

// Prover backend interface
export interface ProverBackend {
    name: string;
    generateProof(
        circuitInput: any,
        wasmPath: string,
        zkeyPath: string
    ): Promise<{
        proof: any;
        publicSignals: string[];
    }>;
}

/**
 * snarkjs backend (Node.js)
 * Works everywhere but slower
 */
export class SnarkjsBackend implements ProverBackend {
    name = 'snarkjs';

    async generateProof(
        circuitInput: any,
        wasmPath: string,
        zkeyPath: string
    ): Promise<{ proof: any; publicSignals: string[] }> {
        const snarkjs = await import('snarkjs');

        // Generate witness
        const wtnsPath = `/tmp/witness_${Date.now()}.wtns`;
        await snarkjs.wtns.calculate(circuitInput, wasmPath, wtnsPath);

        // Generate proof
        const { proof, publicSignals } = await snarkjs.groth16.prove(
            zkeyPath,
            wtnsPath
        );

        // Cleanup
        try {
            fs.unlinkSync(wtnsPath);
        } catch (e) {
            // Ignore cleanup errors
        }

        return { proof, publicSignals };
    }
}

/**
 * Mopro backend (Mobile native)
 * Much faster but requires native bindings
 */
export class MoproBackend implements ProverBackend {
    name = 'mopro';
    private moproModule: any;

    constructor(moproModule?: any) {
        this.moproModule = moproModule;
    }

    async generateProof(
        circuitInput: any,
        _wasmPath: string, // Not used - Mopro has circuit compiled in
        zkeyPath: string
    ): Promise<{ proof: any; publicSignals: string[] }> {
        if (!this.moproModule) {
            throw new Error('Mopro module not initialized. Pass moproModule to constructor.');
        }

        // Mopro expects inputs as a map of field name -> string array
        const inputs: Record<string, string[]> = {};
        for (const [key, value] of Object.entries(circuitInput)) {
            if (Array.isArray(value)) {
                inputs[key] = value.map(v => v.toString());
            } else {
                inputs[key] = [(value as any).toString()];
            }
        }

        // Generate proof using Mopro native
        const result = await this.moproModule.generateCircomProof(
            path.basename(zkeyPath), // Mopro uses zkey name
            inputs
        );

        // Parse Mopro output format
        return {
            proof: JSON.parse(result.proof),
            publicSignals: JSON.parse(result.inputs),
        };
    }
}

/**
 * Main Prover class
 */
export class Prover extends EventEmitter {
    private config: SequencerConfig;
    private backend: ProverBackend;
    private circuitWasmPath: string;
    private zkeyPath: string;
    private proving: boolean = false;

    constructor(
        config: SequencerConfig,
        backend?: ProverBackend
    ) {
        super();
        this.config = config;

        // Default to snarkjs backend
        this.backend = backend || new SnarkjsBackend();

        // Set circuit paths
        this.circuitWasmPath = config.circuitPath
            ? path.join(config.circuitPath, 'settlement_js', 'settlement.wasm')
            : '';
        this.zkeyPath = config.zkeyPath || '';

        console.log(`[Prover] Initialized with ${this.backend.name} backend`);
    }

    /**
     * Set the prover backend
     */
    setBackend(backend: ProverBackend): void {
        this.backend = backend;
        console.log(`[Prover] Switched to ${this.backend.name} backend`);
    }

    /**
     * Check if circuit files exist
     */
    isReady(): boolean {
        if (!this.circuitWasmPath || !this.zkeyPath) {
            return false;
        }

        // For snarkjs, check files exist
        if (this.backend.name === 'snarkjs') {
            return fs.existsSync(this.circuitWasmPath) &&
                   fs.existsSync(this.zkeyPath);
        }

        // For Mopro, circuit is compiled in
        return true;
    }

    /**
     * Prove a batch
     */
    async proveBatch(batch: TransactionBatch): Promise<ProvenBatch | null> {
        if (this.proving) {
            console.log('[Prover] Already proving a batch');
            return null;
        }

        if (!this.isReady()) {
            console.log('[Prover] Not ready - missing circuit files');
            return null;
        }

        this.proving = true;
        const startTime = Date.now();

        console.log(`[Prover] Proving batch ${batch.batchId.substring(0, 16)}...`);
        this.emit('proving:start', batch);

        try {
            // Build circuit input from batch
            const circuitInput = this.buildCircuitInput(batch);

            // Generate proof
            const { proof, publicSignals } = await this.backend.generateProof(
                circuitInput,
                this.circuitWasmPath,
                this.zkeyPath
            );

            const proofTime = Date.now() - startTime;

            // Create proven batch
            const provenBatch: ProvenBatch = {
                ...batch,
                proof,
                publicSignals,
                proofTime,
            };

            console.log(`[Prover] Batch proven in ${proofTime}ms`);
            this.emit('proving:complete', provenBatch);

            this.proving = false;
            return provenBatch;

        } catch (error) {
            console.error('[Prover] Error proving batch:', error);
            this.emit('proving:error', error, batch);
            this.proving = false;
            return null;
        }
    }

    /**
     * Build circuit input from a batch
     * Maps batch data to the settlement circuit's expected format
     */
    private buildCircuitInput(batch: TransactionBatch): any {
        // This is a simplified version - real implementation would need
        // to match the settlement circuit's exact input format
        const input: any = {
            oldStateRoot: batch.oldStateRoot,
            newStateRoot: batch.newStateRoot,
            oldNullifierRoot: batch.oldNullifierRoot,
            newNullifierRoot: batch.newNullifierRoot,
            depositHash: '0', // TODO: compute from deposits
            depositCount: 0,
            transferCount: batch.transactions.length,
        };

        // Add transfer-specific inputs
        // These would need to be populated from the actual transactions
        // and state manager (Merkle proofs, etc.)

        // For each transfer slot (up to MAX_TRANSFERS)
        const MAX_TRANSFERS = 5; // Match circuit parameter
        for (let i = 0; i < MAX_TRANSFERS; i++) {
            const tx = batch.transactions[i];
            if (tx) {
                // Real implementation would populate these
                input[`transferEnabled_${i}`] = 1;
                input[`senderPrivkey_${i}`] = '0'; // Would need actual privkey for circuit
                // ... many more fields
            } else {
                input[`transferEnabled_${i}`] = 0;
            }
        }

        return input;
    }

    /**
     * Estimate proof time based on batch size
     */
    estimateProofTime(batch: TransactionBatch): number {
        // Rough estimates based on benchmarks
        const baseTime = this.backend.name === 'mopro' ? 500 : 5000;
        const perTxTime = this.backend.name === 'mopro' ? 50 : 500;

        return baseTime + (batch.transactions.length * perTxTime);
    }

    /**
     * Check if currently proving
     */
    isProving(): boolean {
        return this.proving;
    }
}
