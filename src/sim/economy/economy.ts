import {
  TICKS_PER_DAY,
  TICKS_PER_MONTH,
  TICKS_PER_YEAR,
  type ChallengeId,
  type Id,
  type ServiceDepartment,
} from '../core/types';
import { clamp, clamp01 } from '../core/math';
import {
  CHALLENGES,
  DEFAULT_SERVICE_BUDGETS,
  DEFAULT_TAX_RATES,
  INFRA_UPKEEP_FALLBACK,
  LOAN_TIERS,
  MILESTONES,
  MODE_CONFIGS,
  ROAD_ADDON_COST_PER_M,
  ROAD_DEFS,
  dollarsToCents,
  getBuildingDef,
  type ModeConfig,
  type TaxClass,
} from './economyCatalog';
import { INFRA_DEFS, type InfraManager } from '../utilities/infra';
import { CashLedger, type LedgerCategory } from '../core/events';
import { levelCapacityMult, type BuildingInstance, type BuildingManager } from '../buildings/manager';
import { isOperational, type UtilityTotals } from '../utilities/network';
import type { PopulationTotals } from '../citizens/population';
import type { RoadGraph } from '../roads/graph';

export type TaxRates = Record<'res' | 'com' | 'ind' | 'off', number>;

export interface LoanAccount {
  id: Id;
  tierIndex: number;
  principalCents: number;
  remainingCents: number;
  annualRatePct: number;
  monthsRemaining: number;
  monthlyPaymentCents: number;
  takenTick: number;
}

export interface MissionState {
  id: string;
  title: string;
  detail: string;
  target: number;
  progress: number;
  completed: boolean;
  rewardCents: number;
  claimedTick: number;
}

export interface EconomyEvent {
  kind: 'milestone' | 'loan' | 'mission' | 'monthly' | 'challenge';
  title: string;
  detail: string;
  amountCents?: number;
}

export interface MonthlySnapshot {
  tick: number;
  month: number;
  year: number;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
  balanceCents: number;
  population: number;
  breakdown: Record<string, number>;
}

export const CAREER_MISSIONS: Array<Omit<MissionState, 'progress' | 'completed' | 'claimedTick'>> = [
  { id: 'first_road', title: 'Lay the Foundation', detail: 'Build at least 160m of city streets.', target: 160, rewardCents: 2_500_00 },
  { id: 'first_zones', title: 'Room to Grow', detail: 'Designate 60 residential, commercial or industrial cells.', target: 60, rewardCents: 3_000_00 },
  { id: 'essential_utilities', title: 'Keep the Lights On', detail: 'Reach 80% powered and watered occupied buildings.', target: 80, rewardCents: 5_000_00 },
  { id: 'hamlet', title: 'A Real Community', detail: 'Welcome 80 residents (Hamlet milestone).', target: 80, rewardCents: 6_000_00 },
  { id: 'first_bus', title: 'Connected Neighborhoods', detail: 'Operate a bus line with at least 2 stops.', target: 2, rewardCents: 4_000_00 },
  { id: 'educate', title: 'Invest in People', detail: 'Enroll 15 citizens in schools.', target: 15, rewardCents: 7_500_00 },
  { id: 'balanced_books', title: 'Balanced Budget', detail: 'Finish a month with positive cashflow and ≥250 residents.', target: 1, rewardCents: 10_000_00 },
  { id: 'clean_city', title: 'Green & Livable', detail: 'Reach 1,500 residents with ≥65 average happiness.', target: 1500, rewardCents: 20_000_00 },
];

export class EconomySystem {
  readonly ledger: CashLedger;
  taxRates: TaxRates = { ...DEFAULT_TAX_RATES };
  serviceBudgets: Record<ServiceDepartment, number> = { ...DEFAULT_SERVICE_BUDGETS };
  readonly loans: LoanAccount[] = [];
  readonly missions: MissionState[] = [];
  readonly history: MonthlySnapshot[] = [];
  milestoneIndex = 0;
  lastMonthNetCents = 0;
  lastMonthIncomeCents = 0;
  lastMonthExpenseCents = 0;
  currentMonthStartTick = 0;
  parkingFeeCents = 150;
  exportsTonnesAccrued = 0;
  challenge: ChallengeId;
  challengeCompleted = false;
  challengeFailed = false;

  constructor(readonly mode: ModeConfig, startingBonusCents = 0, challenge: ChallengeId = 'none', missionsEnabled = mode.missions) {
    const ch = challenge !== 'none' ? CHALLENGES[challenge] : undefined;
    const startDollars = ch?.startingCash ?? mode.startingCash;
    this.ledger = new CashLedger(mode.unlimitedMoney ? 999_999_900 : dollarsToCents(startDollars) + startingBonusCents);
    this.challenge = challenge;
    if (missionsEnabled) {
      for (const m of CAREER_MISSIONS) this.missions.push({ ...m, progress: 0, completed: false, claimedTick: 0 });
    }
    if (ch && ch.startingLoan > 0) {
      const cents = dollarsToCents(ch.startingLoan);
      this.ledger.postImmediate(0, 'loan_received', cents, `${ch.name} resilience facility`);
      this.loans.push({
        id: -1, tierIndex: 0, principalCents: cents, remainingCents: cents, annualRatePct: 6.5,
        monthsRemaining: 36, monthlyPaymentCents: Math.round(cents / 36 + (cents * 0.065) / 12), takenTick: 0,
      });
    }
  }

  get balanceCents(): number {
    return this.mode.unlimitedMoney ? Math.max(this.ledger.balanceCents, 999_999_900) : this.ledger.balanceCents;
  }

  get totalDebtCents(): number {
    return this.loans.reduce((s, l) => s + l.remainingCents, 0);
  }

  canAfford(cents: number): boolean {
    if (this.mode.unlimitedMoney || this.mode.freeBuild || cents <= 0) return true;
    return this.ledger.balanceCents >= cents;
  }

  chargeConstruction(tick: number, costCents: number, refundCents: number, category: 'construction' | 'demolition' | 'landscaping' | 'repair', label: string, entityId?: Id): boolean {
    const netCost = Math.max(0, costCents - refundCents);
    if (netCost > 0 && !this.canAfford(netCost)) return false;
    if (this.mode.unlimitedMoney) return true;
    const buildCost = this.mode.freeBuild ? 0 : costCents;
    const net = refundCents - buildCost;
    if (net !== 0) this.ledger.postImmediate(tick, net < 0 ? category : 'demolition', net, label, entityId);
    return true;
  }

  grant(tick: number, cents: number, reason: string): void {
    if (cents > 0 && !this.mode.unlimitedMoney) this.ledger.postImmediate(tick, 'grant', cents, reason);
  }

  accrue(bucket: string, category: LedgerCategory, exactCents: number, reason: string, dept?: ServiceDepartment): void {
    if (this.mode.unlimitedMoney) return;
    this.ledger.accrue(bucket, category, exactCents, reason, dept);
  }

  /** Per-tick real economic flows from buildings, utilities, roads and population. */
  accrueTickFlows(opts: {
    tick: number;
    buildings: BuildingManager;
    roads: RoadGraph;
    infra: InfraManager;
    utilities: UtilityTotals;
    pop: PopulationTotals;
    transitUpkeepDollarsMonth: number;
    parkedVehicles: number;
    exportedTonnes?: number;
    taxRateFor?: (b: BuildingInstance, key: keyof TaxRates) => number;
    serviceBudgetFor?: (b: BuildingInstance, dept: ServiceDepartment) => number;
  }): void {
    if (this.mode.unlimitedMoney) return;
    const { tick, buildings, roads, infra, utilities, pop } = opts;
    const upkeepMult = this.mode.freeUpkeep ? 0 : this.mode.upkeepMult;
    const taxOfficeBonus = this.taxCollectionEfficiency(buildings);

    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (def.upkeep > 0 && upkeepMult > 0 && b.status !== 'rubble') {
        const dept = def.department ?? 'gov';
        const bud = clamp((opts.serviceBudgetFor?.(b, dept) ?? this.serviceBudgets[dept]) / 100, 0, 1.5);
        const activeFactor = b.status === 'constructing' ? 0.35 : b.status === 'abandoned' ? 0.2 : 1;
        const cents = (dollarsToCents(def.upkeep) / TICKS_PER_MONTH) * upkeepMult * bud * activeFactor * (b.level > 1 ? 1 + (b.level - 1) * 0.35 : 1);
        this.accrue(`up:b:${dept}`, 'upkeep_service', -cents, `${deptLabel(dept)} maintenance`, dept);
      }
      if (!isOperational(b) || def.taxClass === 'none' || def.baseTaxPerUnit <= 0) continue;
      const tc = def.taxClass;
      const rate = opts.taxRateFor?.(b, tc) ?? this.taxRates[tc];
      const m = levelCapacityMult(b.level);
      const units = def.residents > 0 ? b.occupancy : def.jobs.some((j) => j > 0) ? b.workers : 0;
      if (units <= 0) continue;
      // Tax compliance drops when utilities fail, crime is high or taxes exceed ~16%.
      const compliance = clamp01(0.96 * taxOfficeBonus - (b.powered ? 0 : 0.25) - b.crime * 0.2 - Math.max(0, rate - 16) * 0.035);
      const monthlyDollars = def.baseTaxPerUnit * (units / Math.max(1, def.residents > 0 ? def.residents * m : Math.max(1, def.jobs.reduce((s, j) => s + j, 0) * m))) * (rate / 10) * compliance;
      const cat: LedgerCategory = tc === 'res' ? 'tax_res' : tc === 'com' ? 'tax_com' : tc === 'ind' ? 'tax_ind' : 'tax_off';
      this.accrue(`tax:${tc}`, cat, dollarsToCents(monthlyDollars) / TICKS_PER_MONTH, `${taxLabel(tc)} tax`);
    }

    if (upkeepMult > 0) {
      let roadUpkeepDollars = 0;
      for (const e of roads.edges.values()) {
        const rd = ROAD_DEFS[e.roadClass];
        let perM = rd.upkeepPerMMonth;
        if (e.addons.trees) perM += ROAD_ADDON_COST_PER_M.trees * 0.03;
        if (e.addons.barrier) perM += ROAD_ADDON_COST_PER_M.barrier * 0.015;
        if (e.spans.some((sp) => sp.kind === 'bridge' || sp.kind === 'tunnel')) perM *= 1.35;
        roadUpkeepDollars += (e.length * perM) / TICKS_PER_MONTH;
      }
      if (roadUpkeepDollars > 0) this.accrue('up:roads', 'upkeep_roads', -dollarsToCents(roadUpkeepDollars) * upkeepMult, 'Road & bridge maintenance');

      let infraDollars = 0;
      for (const l of infra.lines.values()) infraDollars += (l.length * INFRA_DEFS[l.kind].upkeepPerMMonth) / TICKS_PER_MONTH;
      if (infraDollars > 0) this.accrue('up:infra', 'upkeep_roads', -dollarsToCents(infraDollars) * upkeepMult, 'Lines, pipes & track maintenance');
      if (opts.transitUpkeepDollarsMonth > 0) {
        this.accrue('up:transit', 'upkeep_service', (-dollarsToCents(opts.transitUpkeepDollarsMonth) / TICKS_PER_MONTH) * upkeepMult, 'Transit operations', 'transit');
      }
    }

    if (utilities.powerFuelCentsPerTick > 0 && upkeepMult > 0) {
      this.accrue('fuel', 'fuel', -utilities.powerFuelCentsPerTick * upkeepMult, 'Power plant fuel', 'power');
    }
    if (utilities.recyclingCentsPerTick > 0) {
      this.accrue('recycling', 'recycling', utilities.recyclingCentsPerTick, 'Recovered materials', 'waste');
    }
    if (opts.parkedVehicles > 0 && this.parkingFeeCents > 0) {
      const cents = (opts.parkedVehicles * this.parkingFeeCents) / TICKS_PER_DAY;
      this.accrue('parking', 'parking', cents, 'Parking fees', 'transit');
    }
    if (opts.exportedTonnes && opts.exportedTonnes > 0) {
      this.exportsTonnesAccrued += opts.exportedTonnes;
      this.accrue('export', 'export', opts.exportedTonnes * 9500, 'Freight & goods exports', 'transit');
    }
    void pop;
    void tick;
    void INFRA_UPKEEP_FALLBACK;
  }

  flushHourly(tick: number): void {
    this.ledger.flush(tick);
  }

  /** Monthly close: loans, milestone grants, challenge checks and history snapshot. */
  closeMonth(tick: number, pop: PopulationTotals, month: number, year: number): EconomyEvent[] {
    const events: EconomyEvent[] = [];
    this.ledger.flush(tick);
    const since = this.currentMonthStartTick;
    const breakdown = this.ledger.breakdownSince(since);
    let income = 0;
    let expense = 0;
    for (const v of Object.values(breakdown)) {
      if (v >= 0) income += v;
      else expense += -v;
    }

    if (!this.mode.unlimitedMoney) {
      for (let i = this.loans.length - 1; i >= 0; i--) {
        const l = this.loans[i];
        const interest = Math.round((l.remainingCents * (l.annualRatePct + this.mode.interestBonusPct)) / 100 / 12);
        const scheduled = Math.min(l.remainingCents + interest, l.monthlyPaymentCents);
        const principal = Math.max(0, scheduled - interest);
        if (interest > 0) this.ledger.postImmediate(tick, 'loan_interest', -interest, `Loan #${l.id} interest`);
        if (principal > 0) this.ledger.postImmediate(tick, 'loan_principal', -principal, `Loan #${l.id} principal`);
        l.remainingCents = Math.max(0, l.remainingCents - principal);
        l.monthsRemaining--;
        expense += scheduled;
        if (l.remainingCents <= 0 || l.monthsRemaining <= 0) {
          if (l.remainingCents > 0) {
            this.ledger.postImmediate(tick, 'loan_principal', -l.remainingCents, `Loan #${l.id} final settlement`);
            expense += l.remainingCents;
            l.remainingCents = 0;
          }
          this.loans.splice(i, 1);
          events.push({ kind: 'loan', title: 'Loan repaid', detail: `Loan #${l.id} has been fully repaid.` });
        }
      }
    }

    const net = income - expense;
    this.lastMonthNetCents = net;
    this.lastMonthIncomeCents = income;
    this.lastMonthExpenseCents = expense;
    this.history.push({
      tick, month, year, incomeCents: income, expenseCents: expense, netCents: net,
      balanceCents: this.balanceCents, population: pop.citizens, breakdown,
    });
    if (this.history.length > 36) this.history.shift();
    this.currentMonthStartTick = tick;

    // Milestones based on actual population.
    while (this.milestoneIndex + 1 < MILESTONES.length && pop.citizens >= MILESTONES[this.milestoneIndex + 1].population) {
      this.milestoneIndex++;
      const ms = MILESTONES[this.milestoneIndex];
      if (!this.mode.allUnlocked) this.grant(tick, dollarsToCents(ms.grant), `${ms.name} milestone grant`);
      events.push({
        kind: 'milestone',
        title: `Milestone reached: ${ms.name}`,
        detail: `Population ${pop.citizens.toLocaleString()} unlocked ${ms.unlocks.slice(0, 3).join(', ')}${this.mode.allUnlocked ? '.' : ` and a $${ms.grant.toLocaleString()} grant.`}`,
        amountCents: this.mode.allUnlocked ? 0 : dollarsToCents(ms.grant),
      });
    }

    if (this.challenge !== 'none' && !this.challengeCompleted && !this.challengeFailed) {
      const ch = CHALLENGES[this.challenge];
      const day = Math.floor(tick / TICKS_PER_DAY) + 1;
      const greenOk = ch.minGreenShare === undefined || (utilitiesGreenShareFromHistory(this.lastGreenShare) >= ch.minGreenShare);
      const polOk = ch.maxPollution === undefined || this.lastPollution <= ch.maxPollution;
      if (pop.citizens >= ch.targetPopulation && net >= dollarsToCents(ch.minMonthlyCashflow) && this.totalDebtCents <= dollarsToCents(ch.maxDebt) && greenOk && polOk) {
        this.challengeCompleted = true;
        events.push({ kind: 'challenge', title: `Challenge complete: ${ch.name}`, detail: 'All population, cashflow, debt and environmental targets met.' });
      } else if (day > ch.deadlineDays) {
        this.challengeFailed = true;
        events.push({ kind: 'challenge', title: `Challenge deadline passed: ${ch.name}`, detail: `Day ${ch.deadlineDays} passed before all targets were met. You can keep playing or retry.` });
      }
    }

    events.push({ kind: 'monthly', title: `Month ${month}, Year ${year} statement`, detail: `Income ${fmt(income)} · Expenses ${fmt(expense)} · Net ${fmt(net)}`, amountCents: net });
    return events;
  }

  lastGreenShare = 0;
  lastPollution = 0;

  evaluateMissions(opts: { tick: number; roadMeters: number; zonedCells: number; utilCoveragePct: number; pop: PopulationTotals; busStopsOnActiveLines: number }): EconomyEvent[] {
    const out: EconomyEvent[] = [];
    if (this.missions.length === 0) return out;
    for (const m of this.missions) {
      if (m.completed) continue;
      switch (m.id) {
        case 'first_road': m.progress = Math.min(m.target, Math.floor(opts.roadMeters)); break;
        case 'first_zones': m.progress = Math.min(m.target, opts.zonedCells); break;
        case 'essential_utilities': m.progress = Math.min(m.target, Math.floor(opts.pop.citizens >= 12 ? opts.utilCoveragePct : 0)); break;
        case 'hamlet': m.progress = Math.min(m.target, opts.pop.citizens); break;
        case 'first_bus': m.progress = Math.min(m.target, opts.busStopsOnActiveLines); break;
        case 'educate': m.progress = Math.min(m.target, opts.pop.enrolled); break;
        case 'balanced_books': m.progress = opts.pop.citizens >= 250 && this.lastMonthNetCents > 0 ? 1 : 0; break;
        case 'clean_city': m.progress = opts.pop.avgHappiness >= 65 ? Math.min(m.target, opts.pop.citizens) : 0; break;
      }
      if (m.progress >= m.target) {
        m.completed = true;
        m.claimedTick = opts.tick;
        this.grant(opts.tick, m.rewardCents, `Mission: ${m.title}`);
        out.push({ kind: 'mission', title: `Mission complete: ${m.title}`, detail: `Reward ${fmt(m.rewardCents)}. ${m.detail}`, amountCents: this.mode.unlimitedMoney ? 0 : m.rewardCents });
      }
    }
    return out;
  }

  availableLoanTiers(): Array<{ index: number; amountCents: number; annualRatePct: number; months: number; monthlyPaymentCents: number; allowed: boolean; reason?: string }> {
    return LOAN_TIERS.map((t, index) => {
      const amountCents = dollarsToCents(t.principal);
      const rate = t.annualRatePct + this.mode.interestBonusPct;
      const monthlyRate = rate / 100 / 12;
      const pay = Math.round((amountCents * monthlyRate) / Math.max(1e-6, 1 - Math.pow(1 + monthlyRate, -t.termMonths)));
      let allowed = !this.mode.unlimitedMoney && this.loans.length < 3;
      let reason: string | undefined;
      if (this.mode.unlimitedMoney) reason = 'Unlimited funds in Sandbox';
      else if (this.loans.length >= 3) reason = 'Maximum 3 active loans';
      else if (index === 2 && this.milestoneIndex < 3 && !this.mode.allUnlocked) { allowed = false; reason = 'Unlocks at Town milestone'; }
      return { index, amountCents, annualRatePct: rate, months: t.termMonths, monthlyPaymentCents: pay, allowed, reason };
    });
  }

  takeLoan(tierIndex: number, id: Id, tick: number): { ok: boolean; event?: EconomyEvent; error?: string } {
    const offer = this.availableLoanTiers()[tierIndex];
    if (!offer) return { ok: false, error: 'Unknown loan tier.' };
    if (!offer.allowed) return { ok: false, error: offer.reason ?? 'Loan unavailable.' };
    const t = LOAN_TIERS[tierIndex];
    this.ledger.postImmediate(tick, 'loan_received', offer.amountCents, `Loan #${id} disbursement`);
    this.loans.push({
      id, tierIndex, principalCents: offer.amountCents, remainingCents: offer.amountCents,
      annualRatePct: offer.annualRatePct, monthsRemaining: offer.months, monthlyPaymentCents: offer.monthlyPaymentCents, takenTick: tick,
    });
    return { ok: true, event: { kind: 'loan', title: `Borrowed ${fmt(offer.amountCents)}`, detail: `${offer.months} monthly payments of ${fmt(offer.monthlyPaymentCents)} at ${offer.annualRatePct.toFixed(2)}% APR.`, amountCents: offer.amountCents } };
  }

  repayLoanEarly(id: Id, tick: number): { ok: boolean; error?: string } {
    const idx = this.loans.findIndex((l) => l.id === id);
    if (idx < 0) return { ok: false, error: 'Loan not found.' };
    const l = this.loans[idx];
    if (this.ledger.balanceCents < l.remainingCents) return { ok: false, error: 'Insufficient cash to settle principal.' };
    this.ledger.postImmediate(tick, 'loan_principal', -l.remainingCents, `Early repayment loan #${id}`);
    this.loans.splice(idx, 1);
    return { ok: true };
  }

  private taxCollectionEfficiency(buildings: BuildingManager): number {
    let bonus = 0;
    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (def.service === 'tax' && isOperational(b) && b.powered) bonus += 0.04;
    }
    return clamp(1 + bonus, 1, 1.12);
  }

  monthlyProjectionCents(): { income: number; expense: number; net: number } {
    const elapsed = Math.max(1, 0);
    void elapsed;
    const b = this.ledger.breakdownSince(this.currentMonthStartTick);
    let inc = 0;
    let exp = 0;
    for (const [k, v] of Object.entries(b)) {
      if (k === 'construction' || k === 'demolition' || k === 'landscaping' || k === 'grant' || k === 'loan_received' || k === 'repair') continue;
      if (v >= 0) inc += v;
      else exp += -v;
    }
    return { income: inc, expense: exp, net: inc - exp };
  }

  serialize(): unknown {
    return {
      ledger: this.ledger.toJSON(),
      taxRates: this.taxRates,
      serviceBudgets: this.serviceBudgets,
      loans: this.loans,
      missions: this.missions,
      history: this.history,
      milestoneIndex: this.milestoneIndex,
      lastMonthNetCents: this.lastMonthNetCents,
      lastMonthIncomeCents: this.lastMonthIncomeCents,
      lastMonthExpenseCents: this.lastMonthExpenseCents,
      currentMonthStartTick: this.currentMonthStartTick,
      parkingFeeCents: this.parkingFeeCents,
      exportsTonnesAccrued: this.exportsTonnesAccrued,
      challenge: this.challenge,
      challengeCompleted: this.challengeCompleted,
      challengeFailed: this.challengeFailed,
      lastGreenShare: this.lastGreenShare,
      lastPollution: this.lastPollution,
    };
  }

  deserialize(raw: any): void {
    if (raw?.ledger) this.ledger.restore(raw.ledger);
    if (raw?.taxRates) this.taxRates = { ...DEFAULT_TAX_RATES, ...raw.taxRates };
    if (raw?.serviceBudgets) this.serviceBudgets = { ...DEFAULT_SERVICE_BUDGETS, ...raw.serviceBudgets };
    this.loans.length = 0;
    for (const l of raw?.loans ?? []) this.loans.push({ ...l });
    this.missions.length = 0;
    for (const m of raw?.missions ?? []) this.missions.push({ ...m });
    this.history.length = 0;
    for (const h of raw?.history ?? []) this.history.push({ ...h });
    this.milestoneIndex = raw?.milestoneIndex ?? 0;
    this.lastMonthNetCents = raw?.lastMonthNetCents ?? 0;
    this.lastMonthIncomeCents = raw?.lastMonthIncomeCents ?? 0;
    this.lastMonthExpenseCents = raw?.lastMonthExpenseCents ?? 0;
    this.currentMonthStartTick = raw?.currentMonthStartTick ?? 0;
    this.parkingFeeCents = raw?.parkingFeeCents ?? 150;
    this.exportsTonnesAccrued = raw?.exportsTonnesAccrued ?? 0;
    this.challenge = raw?.challenge ?? this.challenge;
    this.challengeCompleted = !!raw?.challengeCompleted;
    this.challengeFailed = !!raw?.challengeFailed;
    this.lastGreenShare = raw?.lastGreenShare ?? 0;
    this.lastPollution = raw?.lastPollution ?? 0;
  }
}

function deptLabel(d: ServiceDepartment): string {
  return d.charAt(0).toUpperCase() + d.slice(1);
}

function taxLabel(t: TaxClass): string {
  return t === 'res' ? 'Residential' : t === 'com' ? 'Commercial' : t === 'ind' ? 'Industrial' : 'Office';
}

export function fmt(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const v = Math.abs(cents) / 100;
  return `${sign}$${v >= 10000 ? Math.round(v).toLocaleString('en-US') : v.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

function utilitiesGreenShareFromHistory(v: number): number {
  return clamp01(v);
}

export { MODE_CONFIGS, TICKS_PER_YEAR };
