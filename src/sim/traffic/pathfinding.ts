import { type Id } from '../core/types';
import { MinHeap } from '../core/math';
import type { RoadGraph } from '../roads/graph';
import { lanePointAt, type Lane, type LaneNetwork } from './lanes';

export interface RoutePath {
  lanes: Id[];
  connectors: Id[];
  costSec: number;
  expansions: number;
  fromCache: boolean;
}

export type RouteStatus = 'ok' | 'unreachable' | 'budget_exhausted' | 'invalid';

export interface RouteResult {
  status: RouteStatus;
  path: RoutePath | null;
}

export interface RouteQuery {
  fromLane: Id;
  fromS: number;
  toLane: Id;
  toS: number;
  mask: number;
  avoidCongestion?: boolean;
}

interface QueuedRequest extends RouteQuery {
  seq: number;
  priority: number; // lower runs first (0 = emergency/stuck, 1 = transit/service, 2 = normal)
  tick: number;
  resolve: (r: RouteResult) => void;
}

export interface PathfinderStats {
  searches: number;
  cacheHits: number;
  failures: number;
  expansions: number;
  maxExpansionsSingle: number;
  queueHighWater: number;
  budgetDeferrals: number;
}

/**
 * Deterministic lane-level A* with:
 * - O(lanes) epoch-stamped scratch buffers (no per-query zero-fill),
 * - admissible Euclidean / max-speed heuristic,
 * - turn penalties, one-way & class masks, closure penalties,
 * - per-tick expansion budget with priority ordering,
 * - LRU cache keyed by network topology version + congestion epoch.
 */
export class Pathfinder {
  private gScore: Float64Array;
  private cameLane: Int32Array;
  private cameConn: Int32Array;
  private seenEpoch: Uint32Array;
  private closedEpoch: Uint32Array;
  private epoch = 1;
  private heap = new MinHeap(2048);
  private queue: QueuedRequest[] = [];
  private seq = 1;
  private cache = new Map<string, RoutePath>();
  private cacheEpoch = -1;
  readonly maxExpansionsPerSearch: number;
  readonly maxExpansionsPerTick: number;
  readonly cacheLimit: number;
  readonly stats: PathfinderStats = {
    searches: 0,
    cacheHits: 0,
    failures: 0,
    expansions: 0,
    maxExpansionsSingle: 0,
    queueHighWater: 0,
    budgetDeferrals: 0,
  };

  constructor(net: LaneNetwork, opts?: { maxExpansionsPerSearch?: number; maxExpansionsPerTick?: number; cacheLimit?: number }) {
    const n = Math.max(1, net.lanes.length);
    this.gScore = new Float64Array(n);
    this.cameLane = new Int32Array(n);
    this.cameConn = new Int32Array(n);
    this.seenEpoch = new Uint32Array(n);
    this.closedEpoch = new Uint32Array(n);
    this.maxExpansionsPerSearch = opts?.maxExpansionsPerSearch ?? 8000;
    this.maxExpansionsPerTick = opts?.maxExpansionsPerTick ?? 24000;
    this.cacheLimit = opts?.cacheLimit ?? 2048;
  }

  ensureNetwork(net: LaneNetwork): void {
    if (this.gScore.length < Math.max(1, net.lanes.length)) {
      const n = Math.max(1, net.lanes.length * 2);
      this.gScore = new Float64Array(n);
      this.cameLane = new Int32Array(n);
      this.cameConn = new Int32Array(n);
      this.seenEpoch = new Uint32Array(n);
      this.closedEpoch = new Uint32Array(n);
      this.epoch = 1;
    }
    this.cache.clear();
    this.cacheEpoch = -1;
    // Invalidate queued searches referencing old lane indices.
    if (this.queue.length) {
      const pending = this.queue.splice(0);
      for (const q of pending) q.resolve({ status: 'invalid', path: null });
    }
  }

  get queueLength(): number {
    return this.queue.length;
  }

  enqueue(q: RouteQuery & { priority?: number }, tick: number, resolve: (r: RouteResult) => void): number {
    const seq = this.seq++;
    this.queue.push({ ...q, priority: q.priority ?? 2, seq, tick, resolve });
    if (this.queue.length > this.stats.queueHighWater) this.stats.queueHighWater = this.queue.length;
    return seq;
  }

  cancelQueue(): void {
    const pending = this.queue.splice(0);
    for (const q of pending) q.resolve({ status: 'invalid', path: null });
  }

  processQueue(net: LaneNetwork, g: RoadGraph, tick: number): number {
    if (this.queue.length === 0) return 0;
    this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    let budget = this.maxExpansionsPerTick;
    let processed = 0;
    const epoch = Math.floor(tick / 80);
    if (epoch !== this.cacheEpoch) {
      this.cache.clear();
      this.cacheEpoch = epoch;
    }
    const defer: QueuedRequest[] = [];
    for (const req of this.queue) {
      if (budget < 400) {
        defer.push(req);
        this.stats.budgetDeferrals++;
        continue;
      }
      const limit = Math.min(this.maxExpansionsPerSearch, budget);
      const res = this.findRoute(net, g, req, limit, epoch);
      const used = res.path ? res.path.expansions : Math.min(limit, 200);
      budget -= Math.max(res.fromCache ? 0 : 25, used);
      req.resolve(res);
      processed++;
    }
    this.queue = defer;
    return processed;
  }

  findRoute(net: LaneNetwork, g: RoadGraph, q: RouteQuery, expansionLimit = this.maxExpansionsPerSearch, epoch = Math.floor(0)): RouteResult & { fromCache?: boolean } {
    const start = net.lanes[q.fromLane];
    const goal = net.lanes[q.toLane];
    if (!start || !goal || (start.mask & q.mask) === 0 || (goal.mask & q.mask) === 0) {
      this.stats.failures++;
      return { status: 'invalid', path: null };
    }

    const useCache = q.avoidCongestion !== false;
    const key = `${net.version}:${epoch}:${q.fromLane}:${Math.round(q.fromS / 8)}>${q.toLane}:${Math.round(q.toS / 8)}:${q.mask}`;
    if (useCache) {
      const hit = this.cache.get(key);
      if (hit) {
      this.stats.cacheHits++;
      // Refresh LRU position.
      this.cache.delete(key);
      this.cache.set(key, hit);
      return {
        status: 'ok',
        fromCache: true,
        path: { ...hit, lanes: hit.lanes.slice(), connectors: hit.connectors.slice(), fromCache: true },
      };
    }
    }

    if (start.id === goal.id) {
      const p: RoutePath = { lanes: [start.id], connectors: [], costSec: Math.abs(q.toS - q.fromS) / start.speedMps, expansions: 0, fromCache: false };
      this.putCache(key, p, useCache);
      return { status: 'ok', path: p };
    }

    this.ensureCapacity(net.lanes.length);
    this.epoch++;
    if (this.epoch >= 0xfffffffe) {
      this.seenEpoch.fill(0);
      this.closedEpoch.fill(0);
      this.epoch = 1;
    }
    const ep = this.epoch;
    this.heap.clear();
    this.stats.searches++;

    const goalEdge = g.edges.get(goal.edgeId)!;
    const goalPt = lanePointAt(goal, goalEdge, q.toS);
    const h = (lane: Lane, edge: RoadGraph['edges'] extends Map<Id, infer E> ? E : never): number => {
      const pt = lanePointAt(lane, edge, lane.stopS);
      return Math.hypot(pt.x - goalPt.x, pt.z - goalPt.z) / net.maxSpeedMps;
    };

    const startEdge = g.edges.get(start.edgeId)!;
    const startRemain = Math.max(0, (q.fromS <= start.stopS ? start.stopS : start.length) - q.fromS);
    const g0 = (startRemain / start.speedMps) * this.congestionMult(startEdge.congestion, q);
    this.gScore[start.id] = g0;
    this.seenEpoch[start.id] = ep;
    this.cameLane[start.id] = -1;
    this.cameConn[start.id] = -1;
    this.heap.push(start.id, g0 + h(start, startEdge));

    let expansions = 0;
    let found = false;
    let bestGoalCost = Infinity;

    while (this.heap.size > 0) {
      const top = this.heap.pop()!;
      const laneId = top.id;
      if (this.closedEpoch[laneId] === ep) continue;
      if (laneId === goal.id) {
        bestGoalCost = this.gScore[laneId] + Math.min(q.toS, goal.stopS) / goal.speedMps;
        found = true;
        break;
      }
      if (expansions >= expansionLimit) {
        this.stats.maxExpansionsSingle = Math.max(this.stats.maxExpansionsSingle, expansions);
        return { status: 'budget_exhausted', path: null };
      }
      this.closedEpoch[laneId] = ep;
      expansions++;

      const lane = net.lanes[laneId];
      const baseCost = this.gScore[laneId];
      for (const connId of lane.outgoing) {
        const conn = net.connectors[connId];
        if ((conn.mask & q.mask) === 0) continue;
        const next = net.lanes[conn.toLane];
        if ((next.mask & q.mask) === 0 || this.closedEpoch[next.id] === ep) continue;
        const nextEdge = g.edges.get(next.edgeId)!;
        const closure = this.closurePenalty(nextEdge.blockages.length > 0 ? nextEdge.blockages : [], next.dir);
        const travel =
          Math.max(0, next.stopS - next.startS) / next.speedMps +
          conn.length / Math.max(3, Math.min(lane.speedMps, next.speedMps)) +
          conn.penaltySec;
        const tentative =
          baseCost +
          travel * this.congestionMult(nextEdge.congestion, q) +
          closure;
        if (this.seenEpoch[next.id] !== ep || tentative < this.gScore[next.id] - 1e-6) {
          this.seenEpoch[next.id] = ep;
          this.gScore[next.id] = tentative;
          this.cameLane[next.id] = laneId;
          this.cameConn[next.id] = connId;
          this.heap.push(next.id, tentative + h(next, nextEdge));
        }
      }
    }

    this.stats.expansions += expansions;
    if (expansions > this.stats.maxExpansionsSingle) this.stats.maxExpansionsSingle = expansions;

    if (!found) {
      this.stats.failures++;
      return { status: 'unreachable', path: null };
    }

    const lanesRev: Id[] = [];
    const connsRev: Id[] = [];
    let cur: Id = goal.id;
    while (cur !== -1) {
      lanesRev.push(cur);
      const c: Id = this.cameConn[cur];
      if (c >= 0) connsRev.push(c);
      cur = this.cameLane[cur];
    }
    lanesRev.reverse();
    connsRev.reverse();
    const path: RoutePath = { lanes: lanesRev, connectors: connsRev, costSec: bestGoalCost, expansions, fromCache: false };
    this.putCache(key, path, useCache);
    return { status: 'ok', path: { ...path, lanes: path.lanes.slice(), connectors: path.connectors.slice() } };
  }

  private ensureCapacity(nLanes: number): void {
    if (nLanes <= this.gScore.length) return;
    const n = Math.max(nLanes, this.gScore.length * 2);
    this.gScore = new Float64Array(n);
    this.cameLane = new Int32Array(n);
    this.cameConn = new Int32Array(n);
    this.seenEpoch = new Uint32Array(n);
    this.closedEpoch = new Uint32Array(n);
    this.epoch = 1;
  }

  private congestionMult(congestion: number, q: RouteQuery): number {
    if (q.avoidCongestion === false) return 1;
    const c = Math.max(0, congestion);
    return 1 + Math.min(2.2, c * 1.7);
  }

  private closurePenalty(blocks: readonly { dir: 0 | 1; lane: number; s0: number; s1: number }[], dir: 0 | 1): number {
    let penalty = 0;
    for (const b of blocks) {
      if (b.dir === dir && b.lane < 0) penalty += 160;
      else if (b.dir === dir) penalty += 35;
    }
    return penalty;
  }

  private putCache(key: string, p: RoutePath, enabled: boolean): void {
    if (!enabled) return;
    this.cache.set(key, { ...p, lanes: p.lanes.slice(), connectors: p.connectors.slice() });
    if (this.cache.size > this.cacheLimit) {
      const first = this.cache.keys().next().value as string | undefined;
      if (first !== undefined) this.cache.delete(first);
    }
  }

  clearCache(): void {
    this.cache.clear();
  }
}
