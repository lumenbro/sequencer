/**
 * Core types for ZK L2 Sequencer
 */

// ============================================
// L2 TRANSACTION TYPES
// ============================================

/**
 * A signed L2 transfer request
 * Submitted by users to sequencers
 */
export interface L2Transaction {
    /** Unique transaction ID (hash of contents) */
    id: string;

    /** Transaction type */
    type: 'transfer' | 'withdrawal';

    /** Sender's L2 public key (BN254, decimal string) */
    senderPubkey: string;

    /** Recipient's L2 public key */
    recipientPubkey: string;

    /** Asset ID (0 = XLM, otherwise Poseidon(SAC_address)) */
    assetId: string;

    /** Amount in base units (stroops for XLM) */
    amount: string;

    /** Sender's UTXO commitment being spent */
    inputCommitment: string;

    /** Nonce for replay protection */
    nonce: string;

    /** Timestamp when created */
    timestamp: number;

    /** Signature over transaction hash (BN254 Schnorr or ECDSA) */
    signature: {
        r: string;
        s: string;
    };
}

/**
 * A withdrawal request (L2 -> L1)
 */
export interface WithdrawalRequest extends L2Transaction {
    type: 'withdrawal';

    /** L1 Stellar address to receive funds */
    l1Recipient: string;
}

// ============================================
// BATCH TYPES
// ============================================

/**
 * A batch of transactions ready for proving
 */
export interface TransactionBatch {
    /** Unique batch ID */
    batchId: string;

    /** Sequence number (monotonic per sequencer) */
    sequence: number;

    /** Transactions in this batch */
    transactions: L2Transaction[];

    /** State root before batch */
    oldStateRoot: string;

    /** State root after batch (computed) */
    newStateRoot: string;

    /** Nullifier root before batch */
    oldNullifierRoot: string;

    /** Nullifier root after batch */
    newNullifierRoot: string;

    /** Timestamp when batch was created */
    createdAt: number;

    /** Sequencer that created this batch */
    sequencerId: string;
}

/**
 * A proven batch ready for L1 submission
 */
export interface ProvenBatch extends TransactionBatch {
    /** Groth16 proof */
    proof: {
        pi_a: string[];
        pi_b: string[][];
        pi_c: string[];
        protocol: string;
        curve: string;
    };

    /** Public signals for verification */
    publicSignals: string[];

    /** Proof generation time (ms) */
    proofTime: number;
}

// ============================================
// GOSSIP TYPES
// ============================================

/**
 * Message types for gossip protocol
 */
export enum GossipMessageType {
    /** Announce new transaction */
    NEW_TX = 'NEW_TX',

    /** Announce new batch (unproven) */
    NEW_BATCH = 'NEW_BATCH',

    /** Announce proven batch */
    PROVEN_BATCH = 'PROVEN_BATCH',

    /** Request missing transactions */
    REQUEST_TXS = 'REQUEST_TXS',

    /** Response with transactions */
    TXS_RESPONSE = 'TXS_RESPONSE',

    /** Sync state roots */
    STATE_SYNC = 'STATE_SYNC',

    /** Peer discovery */
    PEER_ANNOUNCE = 'PEER_ANNOUNCE',
}

/**
 * A gossip message
 */
export interface GossipMessage {
    type: GossipMessageType;

    /** Sender's sequencer ID */
    from: string;

    /** Message payload */
    payload: any;

    /** Timestamp */
    timestamp: number;

    /** Signature for authenticity */
    signature?: string;

    /** TTL for relay (decremented each hop) */
    ttl: number;
}

// ============================================
// PEER TYPES
// ============================================

/**
 * Information about a peer sequencer
 */
export interface PeerInfo {
    /** Unique peer ID */
    peerId: string;

    /** Peer type */
    type: 'light' | 'full';

    /** Connection method */
    connectionType: 'tcp' | 'websocket' | 'bluetooth' | 'wifi-direct';

    /** Address for connection */
    address: string;

    /** Last seen timestamp */
    lastSeen: number;

    /** Current state root (for sync) */
    stateRoot?: string;

    /** Is this peer currently connected? */
    connected: boolean;
}

// ============================================
// SEQUENCER CONFIG
// ============================================

/**
 * Sequencer configuration
 */
export interface SequencerConfig {
    /** Sequencer mode */
    mode: 'light' | 'full';

    /** Unique sequencer ID */
    sequencerId: string;

    /** Network ID (testnet/mainnet) */
    networkId: 'testnet' | 'mainnet';

    /** Maximum transactions per batch */
    maxBatchSize: number;

    /** Batch timeout (ms) - create batch even if not full */
    batchTimeoutMs: number;

    /** Path to circuit files (full mode only) */
    circuitPath?: string;

    /** Path to proving key (full mode only) */
    zkeyPath?: string;

    /** Settlement contract ID on L1 */
    settlementContractId: string;

    /** Stellar account for L1 submission (full mode) */
    stellarSecret?: string;

    /** Gossip configuration */
    gossip: {
        /** Enable Bluetooth LE */
        enableBluetooth: boolean;

        /** Enable WiFi Direct */
        enableWifiDirect: boolean;

        /** TCP port for peer connections */
        tcpPort: number;

        /** WebSocket port */
        wsPort: number;

        /** Bootstrap peers */
        bootstrapPeers: string[];
    };

    /** Storage path */
    storagePath: string;
}

// ============================================
// STATE TYPES
// ============================================

/**
 * L2 state (Merkle tree of UTXOs)
 */
export interface L2State {
    /** Current state root */
    stateRoot: string;

    /** Current nullifier root */
    nullifierRoot: string;

    /** Next UTXO index */
    nextUtxoIndex: number;

    /** Last batch sequence processed */
    lastBatchSequence: number;

    /** Block height on L1 */
    l1BlockHeight: number;
}

/**
 * UTXO (Unspent Transaction Output)
 */
export interface UTXO {
    /** Commitment = Poseidon(ownerPubkey, balance, assetId, nonce) */
    commitment: string;

    /** Owner's public key */
    ownerPubkey: string;

    /** Balance */
    balance: string;

    /** Asset ID */
    assetId: string;

    /** Nonce */
    nonce: string;

    /** Index in state tree */
    index: number;

    /** Is this UTXO spent? */
    spent: boolean;
}
