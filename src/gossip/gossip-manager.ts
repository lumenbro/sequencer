/**
 * Gossip Manager
 *
 * Handles P2P communication between sequencers.
 * Supports multiple transport layers:
 * - TCP/WebSocket (online)
 * - Bluetooth LE (offline mesh)
 * - WiFi Direct (offline, higher bandwidth)
 */

import { EventEmitter } from 'events';
import {
    GossipMessage,
    GossipMessageType,
    PeerInfo,
    L2Transaction,
    TransactionBatch,
    ProvenBatch,
    SequencerConfig,
} from '../types';
import { createHash } from 'crypto';

/**
 * Transport interface - abstracts communication layer
 */
export interface Transport {
    name: string;
    start(): Promise<void>;
    stop(): Promise<void>;
    broadcast(message: GossipMessage): Promise<void>;
    send(peerId: string, message: GossipMessage): Promise<void>;
    getPeers(): PeerInfo[];
    on(event: string, handler: (...args: any[]) => void): void;
}

/**
 * In-memory transport for testing
 */
export class MemoryTransport extends EventEmitter implements Transport {
    name = 'memory';
    private static instances: Map<string, MemoryTransport> = new Map();
    private sequencerId: string;
    private peers: Map<string, PeerInfo> = new Map();

    constructor(sequencerId: string) {
        super();
        this.sequencerId = sequencerId;
        MemoryTransport.instances.set(sequencerId, this);
    }

    async start(): Promise<void> {
        // Discover other memory transports
        for (const [id, transport] of MemoryTransport.instances) {
            if (id !== this.sequencerId) {
                this.peers.set(id, {
                    peerId: id,
                    type: 'full',
                    connectionType: 'tcp',
                    address: 'memory://' + id,
                    lastSeen: Date.now(),
                    connected: true,
                });
            }
        }
    }

    async stop(): Promise<void> {
        MemoryTransport.instances.delete(this.sequencerId);
    }

    async broadcast(message: GossipMessage): Promise<void> {
        for (const [id, transport] of MemoryTransport.instances) {
            if (id !== this.sequencerId) {
                transport.emit('message', message);
            }
        }
    }

    async send(peerId: string, message: GossipMessage): Promise<void> {
        const transport = MemoryTransport.instances.get(peerId);
        if (transport) {
            transport.emit('message', message);
        }
    }

    getPeers(): PeerInfo[] {
        return Array.from(this.peers.values());
    }
}

/**
 * Bluetooth LE transport stub
 * Would be implemented with react-native-ble-plx on mobile
 */
export class BluetoothTransport extends EventEmitter implements Transport {
    name = 'bluetooth';
    private scanning = false;
    private peers: Map<string, PeerInfo> = new Map();

    constructor(private config: SequencerConfig) {
        super();
    }

    async start(): Promise<void> {
        console.log('[BLE] Starting Bluetooth transport...');
        // In real implementation:
        // 1. Request Bluetooth permissions
        // 2. Start advertising as a GATT peripheral
        // 3. Start scanning for other sequencers
        // 4. Handle connections
        this.scanning = true;
    }

    async stop(): Promise<void> {
        console.log('[BLE] Stopping Bluetooth transport');
        this.scanning = false;
    }

    async broadcast(message: GossipMessage): Promise<void> {
        // In real implementation:
        // 1. Serialize message (keep under BLE MTU, ~247 bytes)
        // 2. Chunk if necessary
        // 3. Write to all connected peers' characteristic
        for (const peer of this.peers.values()) {
            await this.send(peer.peerId, message);
        }
    }

    async send(peerId: string, message: GossipMessage): Promise<void> {
        const peer = this.peers.get(peerId);
        if (!peer) return;

        // In real implementation:
        // 1. Get GATT connection for peer
        // 2. Serialize message
        // 3. Write to characteristic
        console.log(`[BLE] Would send to ${peerId}: ${message.type}`);
    }

    getPeers(): PeerInfo[] {
        return Array.from(this.peers.values());
    }

    /**
     * Handle discovered BLE device
     */
    onDeviceDiscovered(device: { id: string; name?: string }): void {
        // Check if it's a sequencer (by service UUID)
        const peer: PeerInfo = {
            peerId: device.id,
            type: 'light', // Assume light until proven otherwise
            connectionType: 'bluetooth',
            address: device.id,
            lastSeen: Date.now(),
            connected: false,
        };
        this.peers.set(device.id, peer);
        this.emit('peer:discovered', peer);
    }
}

/**
 * Main Gossip Manager
 */
export class GossipManager extends EventEmitter {
    private config: SequencerConfig;
    private transports: Transport[] = [];
    private seenMessages: Set<string> = new Set();
    private peers: Map<string, PeerInfo> = new Map();
    private messageQueue: GossipMessage[] = [];

    // Message deduplication window (5 minutes)
    private readonly SEEN_MESSAGE_TTL = 5 * 60 * 1000;
    private cleanupInterval: NodeJS.Timeout | null = null;

    constructor(config: SequencerConfig) {
        super();
        this.config = config;
    }

    /**
     * Add a transport layer
     */
    addTransport(transport: Transport): void {
        this.transports.push(transport);

        // Forward events
        transport.on('message', (msg: GossipMessage) => {
            this.handleMessage(msg);
        });

        transport.on('peer:discovered', (peer: PeerInfo) => {
            this.handlePeerDiscovered(peer);
        });

        transport.on('peer:disconnected', (peerId: string) => {
            this.handlePeerDisconnected(peerId);
        });
    }

    /**
     * Start all transports
     */
    async start(): Promise<void> {
        console.log('[Gossip] Starting gossip manager...');

        for (const transport of this.transports) {
            await transport.start();
            console.log(`[Gossip] Started ${transport.name} transport`);
        }

        // Start cleanup interval
        this.cleanupInterval = setInterval(() => {
            this.cleanupSeenMessages();
        }, 60000); // Every minute

        // Announce ourselves
        await this.announceSelf();
    }

    /**
     * Stop all transports
     */
    async stop(): Promise<void> {
        if (this.cleanupInterval) {
            clearInterval(this.cleanupInterval);
        }

        for (const transport of this.transports) {
            await transport.stop();
        }

        console.log('[Gossip] Stopped');
    }

    /**
     * Broadcast a new transaction
     */
    async broadcastTransaction(tx: L2Transaction): Promise<void> {
        const message: GossipMessage = {
            type: GossipMessageType.NEW_TX,
            from: this.config.sequencerId,
            payload: tx,
            timestamp: Date.now(),
            ttl: 10, // Max 10 hops
        };

        await this.broadcast(message);
    }

    /**
     * Broadcast a new batch (unproven)
     */
    async broadcastBatch(batch: TransactionBatch): Promise<void> {
        const message: GossipMessage = {
            type: GossipMessageType.NEW_BATCH,
            from: this.config.sequencerId,
            payload: batch,
            timestamp: Date.now(),
            ttl: 5,
        };

        await this.broadcast(message);
    }

    /**
     * Broadcast a proven batch
     */
    async broadcastProvenBatch(batch: ProvenBatch): Promise<void> {
        const message: GossipMessage = {
            type: GossipMessageType.PROVEN_BATCH,
            from: this.config.sequencerId,
            payload: batch,
            timestamp: Date.now(),
            ttl: 5,
        };

        await this.broadcast(message);
    }

    /**
     * Request missing transactions from peers
     */
    async requestTransactions(txIds: string[]): Promise<void> {
        const message: GossipMessage = {
            type: GossipMessageType.REQUEST_TXS,
            from: this.config.sequencerId,
            payload: { txIds },
            timestamp: Date.now(),
            ttl: 3,
        };

        await this.broadcast(message);
    }

    /**
     * Sync state with peers
     */
    async syncState(stateRoot: string, nullifierRoot: string): Promise<void> {
        const message: GossipMessage = {
            type: GossipMessageType.STATE_SYNC,
            from: this.config.sequencerId,
            payload: { stateRoot, nullifierRoot },
            timestamp: Date.now(),
            ttl: 3,
        };

        await this.broadcast(message);
    }

    /**
     * Broadcast a message to all peers via all transports
     */
    private async broadcast(message: GossipMessage): Promise<void> {
        // Add message ID for deduplication
        const msgId = this.getMessageId(message);
        this.seenMessages.add(msgId);

        for (const transport of this.transports) {
            try {
                await transport.broadcast(message);
            } catch (error) {
                console.error(`[Gossip] Broadcast error on ${transport.name}:`, error);
            }
        }
    }

    /**
     * Handle incoming message
     */
    private handleMessage(message: GossipMessage): void {
        // Check if we've seen this message
        const msgId = this.getMessageId(message);
        if (this.seenMessages.has(msgId)) {
            return; // Already processed
        }
        this.seenMessages.add(msgId);

        // Check TTL
        if (message.ttl <= 0) {
            return; // Message expired
        }

        // Update peer last seen
        const peer = this.peers.get(message.from);
        if (peer) {
            peer.lastSeen = Date.now();
        }

        // Process based on type
        switch (message.type) {
            case GossipMessageType.NEW_TX:
                this.emit('transaction', message.payload as L2Transaction);
                break;

            case GossipMessageType.NEW_BATCH:
                this.emit('batch', message.payload as TransactionBatch);
                break;

            case GossipMessageType.PROVEN_BATCH:
                this.emit('proven-batch', message.payload as ProvenBatch);
                break;

            case GossipMessageType.REQUEST_TXS:
                this.emit('request-txs', message.payload.txIds, message.from);
                break;

            case GossipMessageType.TXS_RESPONSE:
                this.emit('txs-response', message.payload.transactions);
                break;

            case GossipMessageType.STATE_SYNC:
                this.emit('state-sync', message.payload, message.from);
                break;

            case GossipMessageType.PEER_ANNOUNCE:
                this.handlePeerAnnounce(message.payload);
                break;
        }

        // Relay to other peers (decrement TTL)
        if (message.ttl > 1) {
            const relayMessage = {
                ...message,
                ttl: message.ttl - 1,
            };
            this.relay(relayMessage);
        }
    }

    /**
     * Relay a message to other peers
     */
    private async relay(message: GossipMessage): Promise<void> {
        for (const transport of this.transports) {
            try {
                await transport.broadcast(message);
            } catch (error) {
                // Ignore relay errors
            }
        }
    }

    /**
     * Handle peer discovered
     */
    private handlePeerDiscovered(peer: PeerInfo): void {
        this.peers.set(peer.peerId, peer);
        this.emit('peer:discovered', peer);
        console.log(`[Gossip] Peer discovered: ${peer.peerId} (${peer.connectionType})`);
    }

    /**
     * Handle peer disconnected
     */
    private handlePeerDisconnected(peerId: string): void {
        const peer = this.peers.get(peerId);
        if (peer) {
            peer.connected = false;
            this.emit('peer:disconnected', peer);
        }
    }

    /**
     * Handle peer announce message
     */
    private handlePeerAnnounce(info: Partial<PeerInfo>): void {
        if (!info.peerId) return;

        const existing = this.peers.get(info.peerId);
        if (existing) {
            Object.assign(existing, info, { lastSeen: Date.now() });
        } else {
            this.peers.set(info.peerId, {
                peerId: info.peerId,
                type: info.type || 'light',
                connectionType: info.connectionType || 'tcp',
                address: info.address || '',
                lastSeen: Date.now(),
                stateRoot: info.stateRoot,
                connected: true,
            });
        }
    }

    /**
     * Announce ourselves to the network
     */
    private async announceSelf(): Promise<void> {
        const message: GossipMessage = {
            type: GossipMessageType.PEER_ANNOUNCE,
            from: this.config.sequencerId,
            payload: {
                peerId: this.config.sequencerId,
                type: this.config.mode,
                // Include state root when we have one
            },
            timestamp: Date.now(),
            ttl: 5,
        };

        await this.broadcast(message);
    }

    /**
     * Get message ID for deduplication
     */
    private getMessageId(message: GossipMessage): string {
        const data = `${message.from}:${message.type}:${message.timestamp}:${JSON.stringify(message.payload)}`;
        return createHash('sha256').update(data).digest('hex').substring(0, 16);
    }

    /**
     * Cleanup old seen messages
     */
    private cleanupSeenMessages(): void {
        // In a real implementation, we'd track timestamps per message
        // For now, just clear if too large
        if (this.seenMessages.size > 10000) {
            this.seenMessages.clear();
        }
    }

    /**
     * Get all known peers
     */
    getPeers(): PeerInfo[] {
        return Array.from(this.peers.values());
    }

    /**
     * Get connected peers
     */
    getConnectedPeers(): PeerInfo[] {
        return Array.from(this.peers.values()).filter(p => p.connected);
    }

    /**
     * Get peers with connectivity (for relaying to L1)
     */
    getOnlinePeers(): PeerInfo[] {
        return Array.from(this.peers.values()).filter(
            p => p.connected && p.type === 'full'
        );
    }
}
